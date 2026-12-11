# Tern 逆向研究与迁移交接

对 Tern 终端（stencil.so 出品，`D:\Tern\tern.exe`）的逆向分析成果，以及基于它的 Kite 功能迁移状态。**新会话从这里接手**：先读本文和 [`status.md`](./status.md)，再按需查报告。

## 快速状态

| 工作流 | 状态 | 位置 |
|---|---|---|
| 标签页体验迁移（四态状态点、扫光、运行标题、方向切换动画、8 色标记、宽度自适应、家目录 `~`） | **已完成**，提交 `75e4330` 已推送 | [`status.md`](./status.md) |
| 主题迁移（86 内置主题） | **已按用户决定回退**（revert `5004fb8`），可复用资产保留 | [`status.md`](./status.md) |
| 磨砂玻璃材质 | 逆向完成；已立项待实施，方案见 Kite `docs/glass-material-plan.md` | [`04-glass-material.md`](./04-glass-material.md) |

## 报告导读

| 文件 | 内容 | 适合谁 |
|---|---|---|
| [`01-binary-and-security.md`](./01-binary-and-security.md) | 打包形态、段布局、技术栈判定（HTML/CSS 自绘渲染 + Luau 插件 + web 构建）、网络端点、加固清单 | 想知道"这是什么、安不安全" |
| [`02-ui-design.md`](./02-ui-design.md) | UI 技术栈、263 个 keyframes 分类、标签页切换动画逐层拆解、组件体系（`tsw-`/`deck`/`tabs`/`layouts` 四份 CSS）、字体与图标 | 做 UI/交互 |
| [`03-theme-system.md`](./03-theme-system.md) | 主题三层模型、647 条 token 真实色值、主题 JSON schema、102 个内置主题清单、无障碍降级 | 做主题/设计 token |
| [`04-glass-material.md`](./04-glass-material.md) | 质感 6 层模型、Material 四档、液态玻璃折射、ripple、降级与性能 | 做磨砂玻璃/浮层质感 |
| [`status.md`](./status.md) | **迁移工作状态、已完成清单、可继续方向、注意事项** | 交接（先读这个） |

> 报告主体是静态逆向（未运行目标的二进制取证）。02 报告的标签页部分后来做过实机运行验证，运行时行为结论以 [`status.md`](./status.md) 为准。

## Tern 参考信息

- 二进制：`D:\Tern\tern.exe`，Tern 0.1.0，209,967,104 B，SHA-256 `29f1703d2a82b6227b76fbcf330a3f4e5add12c3d2e4df36ee57173a0967d6cc`，构建时间 2026-10-29 15:55:35Z（COFF）。**若 Tern 更新过，先重新核对 SHA-256 再引用报告结论。**
- 字符串库：`F:\rea\work\tern-scratch\strings.txt`（22 MB 可打印字符串，一行一条）。内嵌 CSS 的区段行号索引：`layouts.css` 1263741 起（横向标签条 `.tt` 在 1263954 附近）、`tabswipe.css` 1265760、`deck.css` 1265851、`tabs.css` 1266029。**strings.txt 只增不删，行号索引跨会话有效。**
- `assets/`：Tern 原始图标 6 档（PE `.rsrc` 直接提取）、647 条主题 token 候选集、`extract-blocks.mjs`（从 exe 提取连续文本块，写死 `D:/Tern/tern.exe`，换目标改一行）。

## REA MCP 注意事项（本机 Windows）

- REA（reverse-engineer-anything）在本机**没有深度反编译 provider**（Ghidra/IDA/Hopper 未配置）：`binary_session` 只能做轻量检查，`search_strings`、`inspect_binary_layout`、`search_procedures` 等不可用或 Linux-only。
- PE 结构取证走自写脚本 + `python -I`：报告 01 的"证据与复现"节记录了方法（DOS 头、段表、数据目录、LoadConfig、资源树）。原 tern-scratch 的 pe_headers.py 等脚本搬运时遗失，需要重跑时按报告 01 的方法重建（或装 pefile）。
- REA 偶发 "Connection closed"，重试即可恢复。
- 字符串/正则检索 22 MB 文本时，ugrep 有复杂度上限（bounded quantifier 过大就报错），用小窗口分段检索，或 grep 定位行号后按行读取。

## 工作交接注意事项（跨会话有效）

1. **Kite 项目约定优先**：动手前先读根目录 `CLAUDE.md` 和 `docs/architecture.md`。硬规则：代码/注释/提交/文档禁用 em dash 与 emoji；包管理只用 pnpm；动效必须走 motion token（`src/styles/motionContract.test.ts` 锁定）；`fonts.css`、`src/lib/fonts.ts` 不许碰。
2. **构建**：本机 GNU rustc 随机崩溃（0xc0000409），用 `node work/build-until-ok.mjs` 重试（cargo 保留成功产物，进度累积）；Defender 排除已加（`D:\rustup`、`F:\Kite\src-tauri\target`、`D:\cargo`）。
3. **验证**：`pnpm lint`、`pnpm check-types`、`pnpm test`；UI 改动用 Playwright + `work/mock-tauri.js`（Tauri mock）。mock 夹具有两个已知坑：`__ptySend` 在第二个 PTY 打开后会被劫持（按 channel id 自建静态 sender）；Tauri Channel 按 index 顺序投递（seq 必须从 0 起，否则静默丢弃）。
4. **可复用脚本**（`F:\Kite\work\`，已 gitignore）：`extract-tern-themes.mjs`（一键从 tern.exe 生成 86 主题 + 平铺注册表）、`mock-tauri.js`、`build-until-ok.mjs`。
5. **文档内交叉链接**均为同目录相对链接，整个目录可随意挪动。
