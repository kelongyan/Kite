<div align="center">
  <img src="public/logo.png" width="144" height="144" alt="Kite logo" />

  <h1>Kite</h1>

  <p><strong>轻量开源的桌面终端模拟器</strong></p>
  <p>终端优先、Windows 官方维护，其他平台可自行源码编译。</p>

  <p>
    <a href="https://github.com/kelongyan/Kite/releases/latest">
      <img src="https://img.shields.io/github/v/release/kelongyan/Kite?label=release&color=2563eb" alt="release" />
    </a>
    <a href="LICENSE">
      <img src="https://img.shields.io/badge/license-Apache--2.0-green" alt="license" />
    </a>
    <img src="https://img.shields.io/badge/platform-Windows%20official-lightgrey" alt="platform" />
    <img src="https://img.shields.io/badge/Tauri-2.x-24c8db" alt="Tauri 2" />
  </p>

  <p>
    <a href="https://github.com/kelongyan/Kite/releases/latest">下载安装包</a>
    ·
    <a href="https://gitee.com/yankelong/Kite/releases/latest">Gitee 镜像</a>
    ·
    <a href="https://github.com/kelongyan/Kite">查看源码</a>
    ·
    <a href="https://github.com/kelongyan/Kite/issues">反馈问题</a>
  </p>
</div>

---

Kite 是一个基于 Tauri 2、Rust、React 和 TypeScript 构建的开源桌面终端模拟器。它提供多标签、分屏的原生终端体验，界面只有标签栏和终端。

项目当前的定位是一个终端优先的高性能桌面终端模拟器。你可以继续使用熟悉的 shell 和本地工具，在统一轻量的工作环境中高效工作。

官方只维护和发布 Windows 版本。macOS 与 Linux 不提供官方安装包或兼容性承诺，需要自行从源码构建。

## 核心能力

- **原生终端体验**：基于 `portable-pty` 与 xterm.js，支持多标签、分屏（每标签最多 4 个）、WebGL 渲染、链接识别、真彩色和后台输出。
- **Shell 集成**：OSC 7 目录跟踪与 OSC 133 提示符边界，支持 zsh、bash、fish、PowerShell、cmd、Git Bash 与 WSL 发行版。
- **主题与字体**：15 套内置主题（深浅双变体）与自定义主题导入，可按偏好切换工作台视觉风格。

界面语言目前仅提供简体中文。

## 适合谁

- 日常大量使用终端和 CLI 工具的开发者。
- 想要一个轻快、支持多标签和分屏的纯终端模拟器的 Windows 用户。

## 安装

最新版本可从任一渠道下载：

- [GitHub Releases](https://github.com/kelongyan/Kite/releases/latest)
- [Gitee Releases](https://gitee.com/yankelong/Kite/releases/latest)

GitHub 是源仓库，Gitee 是国内镜像。两个渠道使用相同 tag、安装包和 SHA256。

官方安装包为 Windows x64 NSIS。首次启动时如果看到 SmartScreen 提示，这是因为安装包未进行商业代码签名。可以点击“更多信息”，再选择“仍要运行”。

macOS 和 Linux 用户请拉取源码自行编译。应用内“检查更新”优先从 Gitee 下载安装包，校验 SHA256 后启动安装程序，安装时 Kite 会退出；Gitee 不可用时回退 GitHub。

## 从源码运行

**环境要求**

- Node.js 22 或更高版本（CI/Release 当前使用 Node.js 24）
- pnpm 11.x
- Rust stable
- Tauri 2 平台依赖，参考 [Tauri prerequisites](https://tauri.app/start/prerequisites/)

**开发模式**

```sh
pnpm install
pnpm tauri dev
```

**生产构建**

```sh
pnpm tauri build
```

在 Windows 上，官方构建目标固定为 NSIS x64 安装包。macOS/Linux 的 bundle 配置不再由本项目维护，源码构建者可按所在平台自行调整 Tauri 配置。

**常用检查**

```sh
pnpm check-types
pnpm test
pnpm lint

cd src-tauri
cargo nextest run --locked
cargo clippy --all-targets --locked -- -D warnings
```

## 技术栈

- **桌面框架**：Tauri 2
- **后端核心**：Rust、`portable-pty`
- **前端框架**：React 19、TypeScript、Vite
- **终端渲染**：xterm.js、WebGL addon
- **界面与状态**：Tailwind CSS v4、shadcn/ui、Zustand
- **质量工具**：Biome、Vitest、cargo nextest、Cargo clippy

## 许可证

Kite 使用 [Apache License 2.0](LICENSE) 开源许可。

## 致谢

Kite 最初 fork 自 Crynta 的 Terax AI 项目：[crynta/terax-ai](https://github.com/crynta/terax-ai)。感谢原作者和社区为这个开源基础所做的工作，也感谢所有后续参与改进、反馈和测试的朋友。
