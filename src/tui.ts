import { Plugin } from "@opencode/plugin/tui"
import { randomUUID } from "node:crypto"
import { appendFileSync } from "node:fs"
import { appendFile, copyFile, mkdir, readFile, stat } from "node:fs/promises"
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { pathToFileURL } from "node:url"
import { readClipboardFilePaths } from "./clipboard"

type Options = {
  /** Key that attaches files from the clipboard instead of pasting text. Default: "ctrl+v". */
  keybind?: string
  /** Directory, relative to the project, for files copied from outside it. Default: ".opencode/attachments". */
  cacheDir?: string
  /** Largest file copied into the cache, in bytes. Default: 20 MiB, OpenCode's attachment limit. */
  maxBytes?: number
  /** How long to wait for the file picker before leaving an @reference as text. Default: 5000 ms. */
  autocompleteTimeout?: number
  /** Append diagnostics to /tmp/opencode-paste-attachment.log. Default: false. */
  debug?: boolean
}

/** Extensions OpenCode can turn into a prompt attachment natively. */
const NATIVE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".pdf"])

/** OpenCode's per-attachment limit. */
const DEFAULT_MAX_BYTES = 20 * 1024 * 1024

const DEBUG_FILE = "/tmp/opencode-paste-attachment.log"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function randomSuffix() {
  return randomUUID().slice(0, 8)
}

/** Keeps a file name usable inside an `@` token and on every platform. */
function sanitizeNamePart(value: string) {
  return value
    .replace(/[^\p{L}\p{N}._-]+/gu, "_")
    .replace(/^[._-]+|[._-]+$/g, "")
}

export default Plugin.define({
  id: "opencode-paste-attachment",
  setup(context) {
    const options = (context.options ?? {}) as Options
    const debug = options.debug === true
    const keybind =
      typeof options.keybind === "string" && options.keybind.trim().length > 0 ? options.keybind.trim() : "ctrl+v"
    const cacheDir = options.cacheDir?.trim() || ".opencode/attachments"
    const maxBytes =
      typeof options.maxBytes === "number" && Number.isFinite(options.maxBytes) && options.maxBytes > 0
        ? Math.floor(options.maxBytes)
        : DEFAULT_MAX_BYTES
    const autocompleteTimeout =
      typeof options.autocompleteTimeout === "number" &&
      Number.isFinite(options.autocompleteTimeout) &&
      options.autocompleteTimeout > 0
        ? Math.floor(options.autocompleteTimeout)
        : 5000

    const log = (message: string) => {
      if (!debug) return
      try {
        appendFileSync(DEBUG_FILE, `${new Date().toISOString()} ${message}\n`)
      } catch {}
    }

    const toast = (message: string, variant: "info" | "success" | "warning" | "error" = "info") => {
      try {
        context.ui.toast.show({ message, variant })
      } catch (error) {
        log(`toast failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    const projectDirectory = () => context.location?.directory ?? context.data.location.default().directory

    /** The prompt is a TextareaRenderable; dialogs and forms focus other things (or another mode). */
    const promptFocused = () => {
      try {
        const focused = context.renderer.currentFocusedRenderable as
          | (Record<string, unknown> & { plainText?: unknown; insertText?: unknown; extmarks?: unknown })
          | null
        return Boolean(
          focused &&
            typeof focused.plainText === "string" &&
            typeof focused.insertText === "function" &&
            focused.extmarks,
        )
      } catch {
        return false
      }
    }

    const active = () =>
      promptFocused() && ["base", "autocomplete"].includes(context.keymap.mode.current())

    /**
     * The TUI has no plugin API for inserting a prompt attachment. Its own
     * paste handler already turns file paths and file URLs into attachment
     * chips, so feed it a synthetic bracketed-paste event.
     */
    const paste = (text: string) => {
      if (context.renderer.isDestroyed) {
        log("renderer already destroyed")
        return false
      }
      if (!promptFocused()) {
        log("prompt is no longer focused")
        return false
      }
      const keyInput = context.renderer.keyInput as unknown as {
        emit?: (event: string, value: unknown) => void
      }
      if (typeof keyInput.emit !== "function") {
        log("renderer.keyInput.emit is unavailable")
        return false
      }
      const event = {
        type: "paste",
        bytes: new TextEncoder().encode(text),
        metadata: { kind: "text" },
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() {
          this.defaultPrevented = true
        },
        stopPropagation() {
          this.propagationStopped = true
        },
      }
      try {
        keyInput.emit("paste", event)
        return true
      } catch (error) {
        log(`paste emit failed: ${error instanceof Error ? error.message : String(error)}`)
        return false
      }
    }

    /** A mention only opens the picker at a word boundary. */
    const mentionPrefix = () => {
      try {
        const focused = context.renderer.currentFocusedRenderable as
          | (Record<string, unknown> & { plainText?: unknown; cursorOffset?: unknown })
          | null
        if (!focused || typeof focused.plainText !== "string" || typeof focused.cursorOffset !== "number") return ""
        if (focused.cursorOffset <= 0) return ""
        const before = focused.plainText[focused.cursorOffset - 1]
        return before && !/\s/.test(before) ? " " : ""
      } catch {
        return ""
      }
    }

    /** Keeps text after the cursor from becoming part of the mention query. */
    const moveToEndForMention = () => {
      try {
        const focused = context.renderer.currentFocusedRenderable as
          | (Record<string, unknown> & { plainText?: unknown; cursorOffset?: unknown; gotoBufferEnd?: unknown })
          | null
        if (
          !focused ||
          typeof focused.plainText !== "string" ||
          typeof focused.cursorOffset !== "number" ||
          typeof focused.gotoBufferEnd !== "function"
        ) {
          return
        }
        if (focused.cursorOffset < focused.plainText.length) {
          focused.gotoBufferEnd()
          log("moved cursor to the prompt end for an @ mention")
        }
      } catch {}
    }

    const fallbackPaste = () => {
      try {
        context.keymap.dispatch("prompt.paste")
      } catch (error) {
        log(`built-in paste failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    const info = async (file: string) => {
      try {
        return await stat(file)
      } catch {
        return undefined
      }
    }

    /** A project-relative, `@`-safe query. Undefined for files outside the project or with unusable names. */
    const mentionQuery = (file: string) => {
      const root = projectDirectory()
      const rel = relative(root, resolve(file))
      if (!rel || rel.startsWith("..") || isAbsolute(rel)) return undefined
      const query = rel.split(sep).join("/")
      if (!query || /[\s#@\u0000-\u001f]/.test(query)) return undefined
      return query
    }

    /**
     * Asks the same file index the `@` picker uses whether it can find this
     * exact path. Files outside the project, or inside a gitignored directory,
     * are not indexed and have to be copied in first. A copied file can take a
     * moment to appear in the index, so callers can ask for retries.
     */
    const indexed = async (query: string, type: "file" | "directory", attempts = 1) => {
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        try {
          const result = await context.client.file.find({
            query,
            limit: 20,
            location: { directory: projectDirectory() },
          })
          const found = result.data.some(
            (entry) => entry.type === type && entry.path.replace(/\/$/, "") === query.replace(/\/$/, ""),
          )
          if (found) {
            log(`indexed(${type} ${query}) = true (attempt ${attempt + 1})`)
            return true
          }
        } catch (error) {
          log(`file.find(${query}) failed: ${error instanceof Error ? error.message : String(error)}`)
        }
        if (attempt + 1 < attempts) await sleep(100)
      }
      log(`indexed(${type} ${query}) = false`)
      return false
    }

    /** Keeps copied attachments out of `git status`, while the file index still sees them. */
    const excludeFromGit = async (entry: string) => {
      try {
        const git = join(projectDirectory(), ".git")
        if (!(await stat(git)).isDirectory()) return
        const file = join(git, "info", "exclude")
        const current = await readFile(file, "utf8").catch(() => "")
        if (current.split(/\r?\n/).includes(entry)) return
        await mkdir(join(git, "info"), { recursive: true })
        await appendFile(file, `${current && !current.endsWith("\n") ? "\n" : ""}${entry}\n`)
      } catch (error) {
        log(`git exclude update failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    const copyIntoProject = async (file: string) => {
      const fileInfo = await info(file)
      if (!fileInfo?.isFile() || fileInfo.size > maxBytes) return undefined
      const root = resolve(projectDirectory(), cacheDir)
      const relativeRoot = relative(projectDirectory(), root)
      if (relativeRoot.startsWith("..") || isAbsolute(relativeRoot)) {
        log(`cacheDir is outside the project: ${root}`)
        return undefined
      }
      try {
        await mkdir(root, { recursive: true })
      } catch (error) {
        log(`cache directory failed: ${error instanceof Error ? error.message : String(error)}`)
        return undefined
      }
      if (relativeRoot) {
        await excludeFromGit(`${relativeRoot.split(sep).join("/")}/`)
      }
      const original = basename(file)
      const extension = extname(original)
      const stem = sanitizeNamePart(original.slice(0, original.length - extension.length)) || "file"
      const suffix = extension.replace(/[^\p{L}\p{N}._-]+/gu, "_")
      const target = join(root, `${stem}-${randomSuffix()}${suffix}`)
      try {
        await copyFile(file, target)
        return target
      } catch (error) {
        log(`copy failed (${file}): ${error instanceof Error ? error.message : String(error)}`)
        return undefined
      }
    }

    /** Chooses the query that will make the `@` picker attach this file. */
    const prepareMention = async (file: string) => {
      const fileInfo = await info(file)
      if (!fileInfo) return undefined
      if (fileInfo.isDirectory()) {
        const query = mentionQuery(file)
        return query && (await indexed(query, "directory")) ? query : undefined
      }
      if (!fileInfo.isFile() || fileInfo.size > maxBytes) return undefined
      const query = mentionQuery(file)
      if (query && (await indexed(query, "file"))) return query
      const copied = await copyIntoProject(file)
      if (!copied) return undefined
      const copiedQuery = mentionQuery(copied)
      if (copiedQuery && (await indexed(copiedQuery, "file", 15))) return copiedQuery
      return undefined
    }

    /**
     * Pastes `@query`, lets the file picker resolve it, and selects the first
     * result. Retrying the select covers the picker's asynchronous search.
     * Returns "timeout" when the text was inserted but the picker never
     * resolved, so the caller leaves the reference for the user.
     */
    const mention = async (query: string): Promise<"selected" | "timeout" | "failed"> => {
      if (context.keymap.mode.current() === "autocomplete") {
        try {
          context.keymap.dispatch("prompt.autocomplete.hide")
        } catch {}
      }
      moveToEndForMention()
      if (!paste(`${mentionPrefix()}@${query}`)) return "failed"
      log(`mention start @${query} (mode=${context.keymap.mode.current()})`)
      const deadline = Date.now() + autocompleteTimeout
      let seen = false
      while (Date.now() < deadline) {
        const mode = context.keymap.mode.current()
        if (mode === "autocomplete") {
          seen = true
          try {
            context.keymap.dispatch("prompt.autocomplete.select")
          } catch (error) {
            log(`autocomplete select failed: ${error instanceof Error ? error.message : String(error)}`)
          }
          await sleep(20)
          if (context.keymap.mode.current() !== "autocomplete") {
            log(`mention selected @${query}`)
            return "selected"
          }
        } else if (seen) {
          log(`mention selected @${query}`)
          return "selected"
        }
        await sleep(40)
      }
      if (context.keymap.mode.current() === "autocomplete") {
        try {
          context.keymap.dispatch("prompt.autocomplete.hide")
        } catch {}
      }
      log(`autocomplete timed out for @${query}`)
      return "timeout"
    }

    let busy = false

    const pasteClipboardFiles = async () => {
      if (busy) {
        toast("Already attaching clipboard files", "info")
        return
      }
      busy = true
      try {
        const files = await readClipboardFilePaths(log)
        log(`clipboard files: ${files.length > 0 ? files.join(" | ") : "(none)"}`)
        if (files.length === 0) {
          fallbackPaste()
          return
        }

        const native: string[] = []
        const generic: string[] = []
        const text: string[] = []
        const seen = new Set<string>()
        for (const file of files) {
          if (seen.has(file)) continue
          seen.add(file)
          const fileInfo = await info(file)
          if (!fileInfo || (!fileInfo.isFile() && !fileInfo.isDirectory())) {
            text.push(file)
            continue
          }
          if (fileInfo.isDirectory()) {
            generic.push(file)
            continue
          }
          if (fileInfo.size > maxBytes) {
            text.push(file)
            continue
          }
          if (NATIVE_EXTENSIONS.has(extname(file).toLowerCase())) native.push(file)
          else generic.push(file)
        }

        let attached = 0
        let left = 0
        if (native.length > 0) {
          // OpenCode's paste handler reads these and creates image/PDF chips.
          paste(native.map((file) => pathToFileURL(file).href).join("\n"))
          attached += native.length
        }

        for (const file of generic) {
          const query = await prepareMention(file)
          if (!query) {
            text.push(file)
            continue
          }
          const result = await mention(query)
          if (result === "selected") attached += 1
          else if (result === "timeout") left += 1
          else text.push(file)
        }

        if (text.length > 0) {
          // Leave a usable path behind instead of silently dropping the file.
          paste(text.join("\n"))
        }

        if (attached > 0 || left > 0 || text.length > 0) {
          const notes: string[] = []
          if (attached > 0) notes.push(`${attached} attached`)
          if (left > 0) notes.push(`${left} left as @ reference${left === 1 ? "" : "s"}`)
          if (text.length > 0) {
            notes.push(
              `${text.length} left as text (${text
                .map((file) => basename(file))
                .join(", ")})`,
            )
          }
          toast(notes.join("; "), left > 0 || text.length > 0 ? "warning" : "success")
        }
      } catch (error) {
        log(`paste failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
        toast("Could not read clipboard files", "error")
      } finally {
        busy = false
      }
    }

    context.keymap.layer(() => ({
      mode: "global",
      priority: 100,
      enabled: active,
      commands: [
        {
          id: "paste-attachment.paste",
          title: "Attach clipboard files",
          group: "Prompt",
          description: "Paste files copied in a file manager as prompt attachments",
          bind: keybind,
          enabled: active,
          run: (_input, event) => {
            if (!active()) return false
            event?.preventDefault()
            event?.stopPropagation()
            void pasteClipboardFiles()
          },
        },
      ],
    }))

    log(`ready (keybind=${keybind}, cacheDir=${cacheDir}, maxBytes=${maxBytes})`)
  },
})
