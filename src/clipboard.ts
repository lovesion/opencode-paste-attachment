import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { delimiter } from "node:path"
import { fileURLToPath } from "node:url"

export type ClipboardDebug = (message: string) => void

/** Looks up an executable on PATH, or checks an absolute path directly. */
export function hasCommand(command: string): boolean {
  if (command.includes("/")) return existsSync(command)
  const search = (process.env.PATH ?? "").split(delimiter).filter(Boolean)
  return search.some((directory) => existsSync(`${directory}/${command}`))
}

function exec(command: string, args: string[], timeoutMs = 2000): Promise<string | undefined> {
  return new Promise((done) => {
    try {
      execFile(
        command,
        args,
        { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" },
        (error, stdout) => {
          if (error) {
            done(undefined)
            return
          }
          done(stdout)
        },
      )
    } catch {
      done(undefined)
    }
  })
}

/** Decodes one `text/uri-list`-style line into a local path. */
function fileUriToPath(value: string): string | undefined {
  if (!value.toLowerCase().startsWith("file:")) return undefined
  try {
    const url = new URL(value)
    if (url.protocol !== "file:") return undefined
    if (url.hostname && url.hostname !== "localhost") return undefined
    return fileURLToPath(url)
  } catch {
    return undefined
  }
}

/**
 * Parses RFC 2483 `text/uri-list` and GNOME's
 * `x-special/gnome-copied-files` payloads. Both carry one URI per line;
 * GNOME's adds a `copy`/`cut` header and both allow `#` comments.
 */
export function parseUriList(raw: string): string[] {
  const seen = new Set<string>()
  const files: string[] = []
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith("#") || line === "copy" || line === "cut") continue
    const file = fileUriToPath(line)
    if (!file || seen.has(file)) continue
    seen.add(file)
    files.push(file)
  }
  return files
}

/**
 * Some apps only advertise a `text/plain` flavor even though the clipboard
 * holds a URI list. Accept it only when every meaningful line is a file URI,
 * so ordinary text that happens to mention a file is left alone.
 */
export function parsePlainUriList(raw: string): string[] {
  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  const meaningful = lines.filter((line) => !line.startsWith("#") && line !== "copy" && line !== "cut")
  if (meaningful.length === 0) return []
  if (!meaningful.every((line) => line.toLowerCase().startsWith("file:"))) return []
  return parseUriList(meaningful.join("\n"))
}

async function readWayland(debug: ClipboardDebug): Promise<string[]> {
  const typesRaw = await exec("wl-paste", ["--list-types"])
  if (typesRaw === undefined) return []
  const types = new Set(typesRaw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))
  debug(`wayland clipboard types: ${[...types].join(", ")}`)

  for (const type of ["text/uri-list", "x-special/gnome-copied-files"]) {
    if (!types.has(type)) continue
    const raw = await exec("wl-paste", ["--no-newline", "--type", type])
    const files = parseUriList(raw ?? "")
    if (files.length > 0) return files
  }

  if (types.has("text/plain")) {
    const raw = await exec("wl-paste", ["--no-newline", "--type", "text/plain"])
    const files = parsePlainUriList(raw ?? "")
    if (files.length > 0) return files
  }
  return []
}

async function readX11(debug: ClipboardDebug): Promise<string[]> {
  if (hasCommand("xclip")) {
    const targets = await exec("xclip", ["-selection", "clipboard", "-t", "TARGETS", "-o"])
    debug(`x11 clipboard targets: ${(targets ?? "").replace(/\s+/g, " ").trim()}`)
    if (targets?.split(/\s+/).includes("text/uri-list")) {
      const raw = await exec("xclip", ["-selection", "clipboard", "-t", "text/uri-list", "-o"])
      const files = parseUriList(raw ?? "")
      if (files.length > 0) return files
    }
    const plain = await exec("xclip", ["-selection", "clipboard", "-o"])
    const files = parsePlainUriList(plain ?? "")
    if (files.length > 0) return files
  }

  if (hasCommand("xsel")) {
    const plain = await exec("xsel", ["--clipboard", "--output"])
    return parsePlainUriList(plain ?? "")
  }
  return []
}

async function readMac(debug: ClipboardDebug): Promise<string[]> {
  // A file copied in Finder is on the pasteboard as a furl (file URL). The
  // coercion below accepts both one alias and a list of aliases.
  const script = `try
  set theItems to the clipboard as {«class furl»}
  set theOutput to ""
  repeat with theItem in theItems
    set theOutput to theOutput & POSIX path of theItem & linefeed
  end repeat
  return theOutput
on error
  return ""
end try`
  const raw = await exec("osascript", ["-e", script], 3000)
  debug(`mac clipboard: ${raw === undefined ? "unavailable" : `${raw.length} chars`}`)
  if (!raw) return []
  const seen = new Set<string>()
  const files: string[] = []
  for (const line of raw.split(/\r?\n/)) {
    const file = line.trim()
    if (!file || seen.has(file)) continue
    seen.add(file)
    files.push(file)
  }
  return files
}

async function readWindows(debug: ClipboardDebug): Promise<string[]> {
  const shell = hasCommand("pwsh") ? "pwsh" : "powershell.exe"
  const command = [
    "Add-Type -AssemblyName System.Windows.Forms",
    "[System.Windows.Forms.Clipboard]::GetFileDropList() | ForEach-Object { $_.ToString() }",
  ].join("; ")
  const raw = await exec(shell, ["-NoProfile", "-STA", "-Command", command], 3000)
  debug(`windows clipboard: ${raw === undefined ? "unavailable" : `${raw.length} chars`}`)
  if (!raw) return []
  const seen = new Set<string>()
  const files: string[] = []
  for (const line of raw.split(/\r?\n/)) {
    const file = line.trim()
    if (!file || seen.has(file)) continue
    seen.add(file)
    files.push(file)
  }
  return files
}

/**
 * Reads local file paths from the system clipboard. Returns an empty list
 * when the clipboard has no file list; the caller then falls back to
 * OpenCode's own paste handling (text and images).
 */
export async function readClipboardFilePaths(debug: ClipboardDebug = () => {}): Promise<string[]> {
  try {
    if (process.platform === "linux") {
      if ((process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === "wayland") && hasCommand("wl-paste")) {
        const files = await readWayland(debug)
        if (files.length > 0) return files
      }
      return await readX11(debug)
    }
    if (process.platform === "darwin") return await readMac(debug)
    if (process.platform === "win32") return await readWindows(debug)
    return []
  } catch (error) {
    debug(`clipboard read failed: ${error instanceof Error ? error.message : String(error)}`)
    return []
  }
}
