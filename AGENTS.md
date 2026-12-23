# MD Reader

Windows 11 本地 Markdown 阅读编辑器：Tauri 2（系统 WebView2）+ React + Milkdown。规格 `docs/superpowers/specs/`，实施计划 `docs/superpowers/plans/`（按任务推进，任务 3 起有速度与往返关口），实测记录 `docs/perf.md`、`docs/roundtrip-report.md`。

## 命令

- Rust 不在 PATH 上时先设好环境；本机的具体路径写在 `AGENTS.local.md`（不入库），有这个文件就先读它。
- `bun run test`：单元测试（Node）
- `bun run test:browser`：浏览器测试（系统 Edge，往返与分段打开）
- `bun run test:perf`：内核测速；`VITE_PERF=1 bunx vitest run --project browser tests/sidebar-anim.browser.test.tsx`：侧栏动画帧耗时
- `VITE_PERF=1 bunx vitest run --project browser tests/docperf.browser.test.tsx`：带文档状态的打开、打字、保存耗时
- `bun run shots`：Edge 截图到 `work/shots/`
- `bunx tsc --noEmit`；`cargo test`（在 `src-tauri/`）
- `bun tauri build --no-bundle`：发布版 `src-tauri/target/release/app.exe`
- 冷启动：`node work/coldstart.mjs 7`（未入库）
- 启动逐帧检查：`powershell -NoProfile -ExecutionPolicy Bypass -File scripts/startup-frames.ps1`，输出到 `work/startup-frames/`，确认第一帧就在最终位置且内容完整。用单独标识的构建时加 `-Identifier local.mdreader.test`，否则 `-Maximized` 不起作用。
- 真实窗口截图：`powershell -NoProfile -ExecutionPolicy Bypass -File scripts/real-shots.ps1`，输出到 `work/real-shots/`。会在屏幕上弹出几次窗口；MD Reader 正在运行时会拒绝执行。
- WebView2 进程被冻住或退出时的表现：先用单独的应用标识构建（写一个内容为 `{"identifier":"local.mdreader.test"}` 的 json，`bun tauri build --no-bundle --config <该文件>`），把得到的 `app.exe` 另存一份，再运行 `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/frozen-webview.ps1 -Exe <该 exe>`。单独的标识保证不碰正在使用的 MD Reader；测完要用正式标识重新构建一次。带 `MDR_NO_FOCUS` 启动的窗口只要到过前面就算 FAIL；`-Case background`（在后台自动恢复时不到前面来）要单独跑，它会像用户那样把窗口切到前面几次。
- 窗口位置（显示器不在了、贴边、最大化后最小化、还原）：用同一个单独标识的 `app.exe` 运行 `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/window-place.ps1 -Exe <该 exe>`，每种情况一行 PASS 或 FAIL。
- 随机编辑：`SEED=5000 COUNT=3000 bunx vitest run --project unit tests/random-edits.test.ts`，随机文档反复编辑、保存、重新打开，核对没动过的字符一个不变；改动保存相关的代码后换几组种子多跑一些。

## 调试用环境变量（不设置时无作用）

`MDR_PERF_LOG`、`MDR_PERF_T0`、`MDR_PERF_EXIT`（启动计时）、`MDR_SELFTEST`（真实窗口自检：内容安全策略、图片来源、保存往返、带版本核对的写入、命令互不阻塞、关机询问、导航拦截；值是报告文件的路径，写完即退出）、`MDR_THEME`（`light`、`dark` 或 `file:<主题文件名>`）、`MDR_THEMES_DIR`（换掉用户主题目录）、`MDR_SIDEBAR`（截图时固定外观，不写入用户设置）。`MDR_NO_FOCUS=1`：显示窗口时不抢焦点，所有自动启动应用的脚本都要设。`MDR_SESSION_KEY`：会话（根文件夹/当前文档/最近打开/展开目录）和侧栏收起状态存 localStorage；设名字改用 `mdr.session.<名字>`、`mdr.sidebarCollapsed.<名字>`，设 `off` 不读不写；自动启动应用的脚本都设 `harness`，绝不能碰用户自己的会话。自动测试只打开 `work/harness/` 里的副本，不直接打开 `tests/fixtures/` 里的文件。

## 约定

- 包管理用 Bun，依赖固定版本，且发布满 7 天。
- 应用不联网，靠内容安全策略强制。
- 界面文案用中文。
- 颜色与字体只通过 `src/themes/*.css` 里的 `--mdr-*` 变量取。
- 临时文件放 `work/`；用户真实文件的副本只放 `tests/fixtures/local/`。两者都不入库。
