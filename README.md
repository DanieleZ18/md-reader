# MD Reader

一个轻快的 Windows 11 本地 Markdown 阅读编辑器。打开 `.md` 就是排版好的文档，像 Word 一样点哪改哪，保存回去仍是标准 Markdown，并且没改动的地方一个字节都不变。

A fast, local Markdown reader and WYSIWYG editor for Windows 11 that keeps unedited parts of your files byte-for-byte intact.

![浅色主题](docs/images/light.png)

## 特点

- **所见即所得**：看不到 `#`、`*`、`|` 这些符号，直接在排版好的文档里编辑。
- **不改坏文件**：只看不改不会写盘；保存时只写进你改动的那几个字，其余内容（包括同一段里的反斜杠、列表符号，以及换行符、BOM、YAML 头）逐字节保留；编辑器无法原样保留的文件自动改用源码方式打开。
- **不覆盖外部修改**：没改过的文件被其他程序修改后自动重载；改过的文件会提示你选择，保存前也会再核对一次磁盘。
- **快**：冷启动约 0.7 秒，200KB 的大文件首屏约 30 毫秒画出，最近用过的文档切回不重建。
- **文件切换顺手**：侧栏文件夹树、已打开列表、`Ctrl+P` 按文件名模糊查找，启动时恢复上次的文件夹和文件。
- **顺滑**：侧栏、面板和文档切换的动画由合成线程自己画，页面忙的时候也不停顿；系统里关了动画，这里也不动。
- **主题可自定义**：自带天青、青灯、朱批（各有浅深两套）、纸张和 Apple 浅深共九套主题；一个主题就是一个 CSS 文件，放进主题文件夹即可使用，保存后即时生效。
- **随窗口缩放**：窗口变宽时字号和栏宽一起放大，每行字数基本不变。
- **完全本地**：不联网、无遥测，网络请求由内容安全策略一律拦截；网络图片只显示占位。
- **体积小**：基于 Tauri 2，使用 Windows 自带的 WebView2，安装包约 4MB。

![最大化时的深色主题](docs/images/dark-wide.png)

## 安装

到 [Releases](https://github.com/DanieleZ18/md-reader/releases) 下载 `MD-Reader_x.y.z_x64-setup.exe` 运行即可，按当前用户安装，不需要管理员权限，会登记 `.md` 和 `.markdown` 的文件关联。

安装包没有代码签名，Windows 可能提示「Windows 已保护你的电脑」，点「更多信息」再点「仍要运行」。

需要 Windows 11。

## 快捷键

| 快捷键 | 作用 |
|---|---|
| `Ctrl+O` / `Ctrl+Shift+O` | 打开文件 / 打开文件夹 |
| `Ctrl+N` / `Ctrl+S` | 新建 / 保存 |
| `Ctrl+P` | 按文件名快速打开 |
| `Ctrl+F` | 查找（`回车`、`Shift+回车` 跳转） |
| `Ctrl+\` | 收起或展开侧栏 |
| `Ctrl+,` | 设置 |
| `Ctrl+点击` | 打开链接（网页用系统浏览器，本地 `.md` 在应用内打开） |

## 自己做主题

在设置里点「打开主题文件夹」，里面的 `template.css` 列出了全部可用的变量和说明；也可以点「复制为新主题」，从当前主题复制一份再改。主题只能是样式，引用网络地址会被拒绝。

![设置面板](docs/images/settings.png)

## 从源码构建

需要 [Bun](https://bun.sh)、[Rust](https://rustup.rs) 和 Visual Studio 的 C++ 生成工具。

```sh
bun install
bun tauri dev                 # 开发模式
bun tauri build               # 发布版与 NSIS 安装包
bun run test                  # 单元测试
bun run test:browser          # 浏览器测试（使用系统 Edge）
```

设计与实现记录在 `docs/`：规格、实施计划、往返测试报告和性能实测。

## 技术栈

[Tauri 2](https://tauri.app)、React、TypeScript、[Milkdown](https://milkdown.dev)（ProseMirror）、remark。

## 许可

[MIT](LICENSE)
