# AGENTS.md - Kite

> 最后核对：2026-12-25。当前开发版本：`2.0.7`。
>
> 本文件维护 Kite 的架构、关键不变量和验证要求。执行提交、推送、构建或发布前再读 `RULE.md`。代码和测试是行为的最终事实来源。

## 1. 项目范围

Kite 是轻量、终端优先的开源桌面终端模拟器。官方只维护和发布 Windows 版本。macOS 与 Linux 不提供官方安装包或兼容性承诺，用户需要自行从源码编译。

- 桌面框架：Tauri 2
- 后端：Rust 2021、`portable-pty`
- 前端：React 19、TypeScript、Vite、xterm.js
- 样式：Tailwind CSS 4、shadcn/ui、Hugeicons
- 状态：Zustand
- 包管理器：只使用 pnpm
- Bundle ID：`app.kelongyan.kite`

产品定位是终端，不是 IDE。现有界面只有标签栏、Header 和终端工作区，没有文件树、侧栏、编辑器、Markdown 预览、Git 面板、SFTP、块终端或状态栏。新增功能必须保持终端优先和安装包轻量。

## 2. 文档职责

- `README.md`：安装、用户功能、源码开发和发布入口。
- 本文件：唯一开发架构与约定手册。
- `CLAUDE.md`：短入口，只指向本文件和 `RULE.md`。
- `RULE.md`：提交、推送、构建、Release 和渠道同步的唯一流程说明。
- `docs/` 只用于用户明确要求的临时方案和调研，已 gitignore，不进入产品。

结构性变化必须同步更新本文件。不要在根目录增加新的路线图、架构副本或一次性说明。

## 3. 常用命令

```powershell
pnpm install
pnpm dev
pnpm tauri dev
pnpm check-types
pnpm lint
pnpm test
pnpm build
pnpm size
pnpm knip
```

完整前端门禁按 CI 顺序运行：

```powershell
pnpm lint
pnpm check-types
pnpm test
pnpm build
pnpm size
pnpm knip
```

Rust 命令在 `src-tauri/` 运行：

```powershell
cargo fmt --all --check
cargo check --all-targets --locked
cargo clippy --all-targets --locked -- -D warnings
cargo nextest run --locked
```

没有 `cargo-nextest` 时可用 `cargo test --locked`，CI 仍以 nextest 为准。

## 4. 启动入口与目录

前端有两个 Vite 入口：

- `index.html` -> `src/main.tsx` -> `src/app/App.tsx`：主终端窗口。
- `settings.html` -> `src/settings/main.tsx`：独立设置窗口。

核心目录：

```text
src/
  app/                应用协调层
  modules/terminal/   xterm、PTY 桥、分屏、renderer pool
  modules/tabs/       标签、pane tree、会话恢复、标签状态
  modules/theme/      主题引擎与内置主题
  modules/settings/   设置状态与类型
  modules/shortcuts/  快捷键注册表
  modules/i18n/       简体中文文案
  components/ui/      shadcn/ui
  settings/           独立设置窗口

src-tauri/src/
  modules/pty/        PTY 生命周期、shell 集成、ConPTY
  modules/fonts/      系统字体枚举
  modules/update/     更新检查
  lib.rs              Tauri 命令注册与启动
```

## 5. 进程边界与 IPC

Webview 不直接访问 shell、进程或文件系统。所有 OS 能力通过 `src-tauri/src/lib.rs` 注册的 Tauri command 提供。

后端命令组：

- `pty_*`：打开、写入、缩放、关闭 PTY，查询前台进程，列出 shell，按窗口回收会话。
- `list_fonts`：按平台枚举系统字体族和等宽/CJK 标志。
- `get_launch_dir`：首次读取并消费 CLI 启动目录。
- `open_new_window`：在指定工作目录创建新的主窗口。
- `open_settings_window`：创建或聚焦独立设置窗口。
- `check_for_update`：检查 Gitee 与 GitHub Releases，返回版本、更新说明、安装包、SHA256 和发布页。
- `download_update_file`：通过 Rust 网络栈流式下载安装包，支持进度与取消。
- `cancel_update_download`：取消当前更新下载。
- `launch_installer_and_exit`：校验安装包位于更新临时目录后启动 NSIS，并退出 Kite。

新增 command 必须同时完成：

1. 在对应 Rust 模块实现，保持薄命令层。
2. 在 `lib.rs` 的 `invoke_handler!` 注册。
3. 在 `src-tauri/capabilities/` 授权需要的调用。
4. 更新前端调用方和测试。

实际安全边界由 CSP、capability allowlist 和 `sanitize_shell_override` 组成。shell override 必须命中枚举值。PTY 内启动的进程本身按设计不受 Kite 约束。

`removeUnusedCommands` 当前为 true。不要添加 build.rs `app_manifest`，否则 capability 未显式授权的应用命令可能被裁剪。

## 6. PTY 与 Shell 集成

PTY 会话由全局 `PtyState` 和 `portable-pty` 管理，所有窗口共享同一个 session map。

- `pty_reap_for_label` 必须从注入的 `tauri::WebviewWindow` 取得调用窗口标签，绝不接受调用方传入标签，否则一个窗口可以杀掉其他窗口的 shell。
- Windows 的 `CONPTY_LIFECYCLE_LOCK` 同时串行化 ConPTY create 和 close，不能删除。
- Windows 每个 session 使用 kill-on-close Job Object。`Session` 字段顺序有约束，`_job` 必须在 `master` 之前析构。
- Windows 使用 `vendor/portable-pty` 本地补丁请求 console-cell 字宽（`0x18`）。不要换回未打补丁的 registry 版本。
- shell 集成脚本位于 `src-tauri/src/modules/pty/scripts/`，发送 OSC 7 和 OSC 133 A/B/C/D。
- 生成的脚本原子写入 `~/.cache/kite/shell-integration/`。
- OSC 7 只在命令间处理。命令输出不可信，`inCommand` 时必须忽略 cwd 变更。
- Windows `pty_has_foreground_job` 只能近似判断子进程存在，不能宣称为真正的前台任务。
- `COLORFGBG` 会传给新 shell，供支持该提示的 TUI 选择浅色主题。

路径规则：

- `tab.cwd` 来自 OSC 7，前端规范形式使用 `/`。
- Windows 的 `homeDir()` 可能返回 `\`。
- 所有跨平台路径比较都要同时接受 `/` 与 `\`，并在边界归一化。

React 19 Strict Mode 会双挂载 effect。终端 session 记录在模块级 `Map`，第一次 attach 由 `cancelled` 标志跳过，不能移除这层保护。

## 7. 标签、Pane Tree 与会话恢复

当前只有一种标签：`terminal`。

- 每个标签最多 4 个 pane。
- Split node 使用 n-ary `children` 数组。同方向继续拆分时追加 sibling，不嵌套固定二叉结构。
- 标签默认冷启动，首次激活并解析 launch cwd 后才启动 PTY。
- 背景标签保持挂载，PTY 继续运行。
- 新标签默认从 home 打开，不继承当前标签 cwd。
- 默认不恢复跨启动会话。可选恢复只重建标签/pane、cwd、shell 和自定义标题，不重放缓冲内容。
- 显式 CLI launch directory 会跳过会话恢复。
- 命名工作区模板和最近关闭标签都由 command palette 管理，关闭标签恢复为新的 PTY。

标签状态由 OSC 133 推导并聚合：

- `working`：命令正在运行，显示呼吸点、标签扫光和命令文本。
- `failed` / `done`：后台标签命令结束，激活标签即清除。
- `bell`：短暂铃铛提示。
- 无命令状态时显示未读输出点。

`OSC 9;4` 进度、最近命令和后台任务都在 PTY 观察层更新，renderer 被回收不影响状态。列表必须有界。

## 8. 终端渲染与输出顺序

`rendererPool` 全局最多 5 个 renderer slot，跨所有标签共享。跨标签回收和重新绑定是正常路径。

必须保持：

- 每个 PTY 只有一个有序 flusher，退出通知必须在剩余输出之后完成。
- Windows ConPTY 同步输出结束标记之后可能在短批次里继续补发擦除重绘。只在纯擦除/光标控制批次的 40ms 窗口内等待，出现 printable、query 或 EOF 时立即释放。
- renderer slot 转移前，把在途写入排空到原 leaf。
- 冷绑定先按保存网格恢复快照和缓冲，再按新容器尺寸 fit，并把列行变化同步给 PTY。
- WebGL 丢失时立即切 DOM renderer，复用同一 xterm buffer，不等待 xterm 的三秒提示，也不重建 PTY。
- 隐藏 pane 不读取 `display:none` 布局。
- dormant ring 溢出提示不能带 `ESC c`，否则会把已准备重放的快照清掉。
- 鼠标跟踪模式之外的 SGR / SGR_PIXELS 编码由 `terminalMouse.ts` 随快照保存。
- `onBinary` 鼠标报告按原始字节发送，不能再做 UTF-8 编码。
- 开启右键直接粘贴时，右键按下不能转发给启用鼠标上报的应用：粘贴由终端负责，同一个右键再让 TUI 收到鼠标事件会重复插入。
- 未启用滚轮跟踪的 alternate screen 将滚轮映射到 PageUp/PageDown，避免 TUI 把方向键当输入历史。
- `VITE_KITE_WHEEL_DEBUG=true` 只允许记录鼠标元信息，禁止记录键盘和粘贴内容。

Windows 系统 ConPTY 和已验证的 OpenConsole 后端使用不同的 xterm 字宽 profile。字宽探针位于 `scripts/width-probe/probe.py`，需要同时覆盖原生终端与 WSL。

## 9. 主题、字体与视觉

主题引擎是项目自定义实现，不使用 `next-themes`。

- 当前提供 15 套内置主题和自定义主题导入，主题可以只有亮色或只有暗色变体。
- `kite-default` 清除主题覆盖并回到 `globals.css` 基线。
- 删除内置主题 id 时必须加入 `RETIRED_BUILTIN_THEME_IDS`，让旧选择回退。
- `terax-*` store key 和主题 id 只作旧版迁移读取，新状态写入 `kite-*`。
- `.terax-theme` 仍是兼容导入扩展名。

字体规则：

- 自带字体使用独立族名 `Kite Mono` / `Kite Sans SC` / `Kite Mono Symbols`，避免 `@font-face` 遮蔽系统同名族。
- WebView2 的 `local()` 不能可靠匹配系统字体，不要恢复此类探测。
- 系统字体由 Rust `list_fonts` 枚举。字体显示名不一定是 CSS family name。
- 自带符号面必须覆盖 TUI 与 agent CLI 的固定字形集合：U+2500-259F 制表符和块元素、U+2800-28FF Braille 转轮、U+23B8-23BF（含工具输出沟 `⎿`）、U+23F4-23FA（含 `⏵`/`⏺`）、U+25A0-25FF、U+2713-273D（spinner 星形）、U+276C-2771（含提示符 `❯`），以及 Nerd Font PUA 图标 U+E000-F8FF、U+F0000-FFFFD（pi-open-tui 底栏图标与运行时符号）。`Kite Mono Symbols` 由 Fira Code symbols2、Cascadia Code braille、Noto Sans Symbols、Noto Sans Symbols 2 和 `src/assets/fonts/kite-mono-nerd-symbols-400-normal.woff2`（JetBrains Mono Nerd Font 3.4.0 的 PUA 子集）分段 `@font-face` 组成，改动范围前先跑 `src/lib/fonts.test.ts` 的覆盖契约测试。
- 带 `unicode-range` 的 `document.fonts.load()` 必须传入落在该 range 内的探测字符。

动效 token 位于 `src/styles/globals.css`：

- Durations：`--dur-instant`、`--dur-fast`、`--dur-base`、`--dur-slow`。
- Curves：`--ease-premium`、`--ease-soft`、`--ease-exit`。
- 只动画 transform、opacity 和颜色。
- 禁止动画 xterm 内容、PTY 输出、pane geometry 和主题切换。
- 除终端光标、快捷键录制点、后台运行点、工作标签扫光外，不增加无限循环。
- 全局尊重 `prefers-reduced-motion`。

UI 只使用语义 token 和现有动画 utility，不在组件里堆裸毫秒值或 cubic-bezier。

## 10. 窗口、平台与构建

- Windows 是唯一官方发布平台，使用透明无边框窗口与 React 标题栏控件。
- macOS/Linux 的源码仍保留部分平台适配，但发布包、签名和系统集成不在维护范围内。
- `tauri.windows.conf.json` / `tauri.linux.conf.json` 的 `app.windows` 是整组替换。修改平台窗口时必须写全所有需要字段，不能只写差异。
- 窗口位置恢复由 `tauri-plugin-window-state` 完成，并由 `restoreWindowState` 设置门控。Rust 在 builder 启动前直接读取 `kite-settings.json`，因为插件在 window-ready 时早于 `setup` 恢复几何。
- 本地 Windows 打包只生成 NSIS exe，`webviewInstallMode = "skip"` 是有意配置。
- GitHub Release 只构建 Windows NSIS x64 安装包。不得重新加入 macOS/Linux 官方资产、AppImage 修复、Apple 签名或 Nix 二进制包装。
- 更新安装器未启用，`createUpdaterArtifacts = false`。应用内更新由 Kite 自己的 Rust 下载器完成：优先 Gitee，GitHub 兜底，安装包必须带 SHA256 才开放应用内安装。

## 11. 发布渠道

- GitHub 是源仓库和主要 Release 渠道。
- Gitee 是代码与 Release 的单向镜像，服务国内下载。
- GitHub Actions 在所有平台构建完成后统一补 SHA256、写入精简发布说明并把 draft 发布。
- Release 说明来自 annotated tag 中由最近 commit 归纳的摘要，不直接堆砌原始 commit。
- GitHub Release 完成后，由维护者在 Windows 本地运行 `scripts/sync-to-gitee.ps1` 同步代码、tag 和安装包到 Gitee。本地凭据保存在 gitignored 的 `.gitee-token`。
- 应用内更新检查同时查询 Gitee 与 GitHub，按语义版本选择较新结果。同版本下优先完整资产，再由 Gitee 优先于 GitHub；下载与安装不跳转浏览器。
- 主窗口启动后静默检查一次（延迟 3 秒，失败静默）；发现新版本自动弹窗，关闭后同版本当天不再自动弹出，手动检查不受免打扰影响。

完整流程见 `RULE.md`。

## 12. 验证矩阵

| 改动 | 最低验证 |
| --- | --- |
| 文档/Release 配置 | 格式、YAML 语法、版本和链接检查 |
| TS/React | `pnpm lint`、`pnpm check-types`、`pnpm test`、`pnpm build` |
| 依赖/包体 | `pnpm analyze:eager`、`pnpm size`、`pnpm knip` |
| Rust | `cargo fmt --all --check`、`cargo check --all-targets --locked`、`cargo clippy --all-targets --locked -- -D warnings`、`cargo nextest run --locked` |
| Windows PTY/ConPTY | Windows 原生测试 + `scripts/width-probe/probe.py` + 实机终端冒烟 |
| UI/标签/主题 | Playwright 或 `pnpm tauri dev` 交互验证，覆盖明暗、缩放和 reduced motion |
| Release | Windows CI 全绿、NSIS 与 SHA256 完整、GitHub + Gitee、更新检查可用 |

以下改动必须补或扩展测试：

- PTY spawn、写入、关闭和窗口回收。
- launch directory 解析。
- IPC command surface。
- tab/pane tree 变换、cwd 继承、OSC 和 prompt 解析。
- 更新版本比较与发布源选择。
- 更新安装包解析、下载取消、SHA256 校验与安装路径约束。

UI 外观本身不强制新增单元测试，但 Windows 交互、状态和终端回归需要 Playwright 或实机覆盖。

## 13. 编码与提交约定

- Biome 负责 TypeScript 格式与 lint，2 空格、双引号、尾逗号、80 列。
- 类型导入必须使用 `import type` / `export type`。
- TS 跨模块导入使用 `@/...`。
- Rust 保持 `edition = "2021"`。
- 不使用 em dash 或 emoji，不写解释代码表面行为的注释。
- 新依赖需要说明不可替代性和包体/RAM 影响。
- 修复或新增功能完成并验证后，默认创建本地 commit。
- 不自动推送，不提前升级版本。推送和 Release 只响应用户明确口令，细节见 `RULE.md`。

## 14. 完成标准

1. 功能从正常入口可用，失败路径能恢复。
2. 官方 Windows 路径完整可用，源码中的其他平台分支不会被误称为受支持发行版。
3. PTY、renderer、tab 和 IPC 的关键不变量未被破坏。
4. 相关测试、构建、包体和 Rust 门禁通过。
5. README、本文件和 `RULE.md` 没有过期信息。
6. 无关 WIP、工具缓存和本地文档没有进入提交或发布包。
