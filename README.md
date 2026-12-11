# opencode-paste-attachment

在 OpenCode TUI 里直接粘贴**文件管理器里复制的文件**，把它们作为真正的附件放进 prompt，而不是把路径当普通文字粘进去。

- 在 Dolphin / Nautilus / Finder / 资源管理器里复制一个或多个文件，回到 OpenCode，按 `Ctrl+V`。
- 图片 / PDF 走 OpenCode 原生图片粘贴通道，显示为 `[Image 1]` 之类的附件 chip。
- 其他文件（Markdown、代码、文本、压缩包等）通过 `@` 文件选择器变成文件附件 chip。
- 剪贴板里不是文件列表时（普通文本、截图位图），自动回退到 OpenCode 自带的 `prompt.paste`，行为不变。

## 安装

```sh
git clone https://github.com/lovesion/opencode-paste-attachment.git ~/opencode-paste-attachment
```

在 `~/.config/opencode/cli.json`（或 `$XDG_CONFIG_HOME/opencode/cli.json`）的 `plugins` 里加入本目录：

```json
{
  "$schema": "https://opencode.ai/v2/cli.json",
  "plugins": [
    {
      "package": "~/opencode-paste-attachment"
    }
  ]
}
```

保存后配置会热加载。也可以把包发布到 npm 后写包名。

如果希望服务端也加载一个空的占位插件（通常不需要），可以把同一个包写进 `opencode.json` 的 `plugins`；TUI 部分会自动从服务端的插件列表加载。

## 使用

1. 在文件管理器里选中文件，按 `Ctrl+C`。
2. 回到 OpenCode TUI 的输入框，按 `Ctrl+V`。
3. 文件会以附件 chip 的形式出现在 prompt 里，正常发送即可。

支持一次粘贴多个文件。

## 工作方式

| 剪贴板内容 | 行为 |
| --- | --- |
| `text/uri-list` 或 GNOME `x-special/gnome-copied-files` 文件列表 | 读取本地路径并按文件类型处理 |
| 普通文本 / `image/png` 位图 | 回退到 OpenCode 自带的粘贴 |
| 项目外的文件 | 复制到 `<项目>/.opencode/attachments/`，再用 `@` 附件引用 |
| 项目内但被 `.gitignore` 忽略的文件 | 同样复制到缓存目录，确保文件索引能找到 |
| 项目内的目录 | 直接 `@` 引用目录（OpenCode 会列出目录内容） |
| 项目外的目录、超过 20 MiB 的文件 | 保留为普通路径文本，并给出提示 |

复制到缓存的文件会写进 `.git/info/exclude`，所以不会出现在 `git status` 里，但文件索引仍然能看到它们（这样 `@` 选择器才能自动选中）。

## 配置

在 `cli.json` 的插件条目里传 `options`：

```json
{
  "plugins": [
    {
      "package": "~/opencode-paste-attachment",
      "options": {
        "keybind": "ctrl+v",
        "cacheDir": ".opencode/attachments",
        "maxBytes": 20971520,
        "autocompleteTimeout": 5000,
        "debug": false
      }
    }
  ]
}
```

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `keybind` | `"ctrl+v"` | 触发文件粘贴的按键；普通文本/图片仍走内置粘贴 |
| `cacheDir` | `".opencode/attachments"` | 项目外文件的缓存目录（相对项目根目录） |
| `maxBytes` | `20971520` | 复制到缓存的单文件上限，默认 20 MiB（OpenCode 附件上限） |
| `autocompleteTimeout` | `5000` | 等待 `@` 文件选择器解析的最长时间（毫秒） |
| `debug` | `false` | 追加日志到 `/tmp/opencode-paste-attachment.log` |

## 平台支持

- **Linux / Wayland**：`wl-paste`（推荐，优先使用）
- **Linux / X11**：`xclip`，没有时尝试 `xsel`
- **macOS**：`osascript` 读取 Finder 文件 URL
- **Windows**：PowerShell `System.Windows.Forms.Clipboard.GetFileDropList()`

对应的命令行工具需要存在于 `PATH` 中。工具不可用时插件会自动回退到 OpenCode 内置粘贴，不会报错打断输入。

## 限制

- 缓存复制的文件会一直保留，便于稍后发送；目前不会自动清理，可以手动删除 `.opencode/attachments/`。
- 项目外目录不支持直接附件化（OpenCode 的 `@` 索引只覆盖当前项目）；会保留为路径文本。
- 连接远程 OpenCode 服务时，本地文件路径对服务端不可见；图片/PDF 仍可用内嵌 data URL 发送，其他文件需要在本机服务上使用。
- 文件选择器依赖 OpenCode 的文件索引，新建的缓存文件可能需要几百毫秒才能被索引；插件会自动重试。
- 文件名里的空格、`#`、`@` 等字符会在复制到缓存时替换为 `_`，以保证 `@` 引用可用。

## 开发

```sh
npm install
npx tsc --noEmit
```

TUI 入口是 `src/tui.ts`，服务端占位入口是 `src/index.ts`。
