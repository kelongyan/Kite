# Tern 迁移工作状态与交接

记录基于 Tern 逆向成果在 Kite 里做过的迁移：哪些完成了、哪些回退了、哪些值得继续。配套的逆向证据在同目录报告里，入口见 [README](./README.md)。

## 一、已完成：标签页体验迁移（提交 75e4330，已推送）

把 Tern 的标签页体验搬进 Kite。分三批做完，全部合在一个提交里。

### 状态机（核心语义，改动时保持一致）

每个标签的状态由其叶子的 OSC 133 事件推导，TabBar 上按优先级取一个显示：

| 状态 | 触发 | 显示 |
|---|---|---|
| `working` | OSC 133 C 到 D 窗口内 | 蓝点呼吸 + 标签文字扫光 + 标题变为命令行全文（shell 上报的 cmdline） |
| `failed` | 命令结束时该标签在后台，退出码非 0 | 红点常亮 |
| `done` | 命令结束时该标签在后台，退出码为 0 | 绿点常亮（`--ok` token，Tern 同款色值） |
| `bell` | 终端响铃 | 蓝点单次脉冲（0.9s 后自动清除，store 里 setTimeout） |
| 未读输出 | 后台标签有输出、无命令状态 | 常亮小点（原有行为保留） |

关键规则：**命令在激活中的标签里结束不落点**（用户正看着，无需提示）；切换到某标签即清除其 done/failed/bell（看到即已读）。`waiting` 状态（Tern 有，红点，表示前台进程等输入）**未做**，需要前台进程输入检测。

### 数据管线

shell 集成脚本本来就在发 `OSC 133;D;<退出码>` 和 `133;C;<cmdline>`（zsh/fish/PowerShell），旧前端把载荷扔了。现在：

- `src/modules/terminal/lib/osc-handlers.ts`：`parseCommandStart` / `parseCommandEnd` 解析载荷，`registerPromptTracker` 回调带 `CommandMarkerInfo`
- `src/modules/terminal/lib/useTerminalSession.ts`：记录命令开始时间、上报 `{running, exitCode, cmdline, durationMs}`
- `src/modules/tabs/lib/tabActivityStore.ts`：`leafStates: Map<leafId, LeafCommandState>`，zustand，保持"无变化返回原引用"（测试锁定，防 PTY chunk 级重渲染）
- `src/app/App.tsx`：活动总线消费端 + 激活切换时清除 + 通知文案（`命令 · exit N · 耗时`，`formatCommandDuration`）
- bash 的 C 标记没有 cmdline（bashrc.bash 注释明确拒绝 DEBUG trap，尊重原决策，不要去改）

### 视觉与动画

- 状态点：`TabBar.tsx` icon 右上角；扫光 `.kite-tab-label-shimmer`（`tnTabShimmer` 同参数：2.4s steps(24)，渐变 text-clip）
- 切换方向动画：`TerminalStack.tsx` 给新可见层挂 `kite-stage-in-next/prev`，380ms `--dur-switch`，from-only keyframes；160ms 内连切跳过；`animationend` + 700ms 兜底清除
- 8 色标记：`Tab.colorTag`（8 个 Tern light-dark 色值在 globals.css `--tab-c-*`），右键菜单颜色子菜单（`ContextMenuSub` 为本次在 `components/ui/context-menu.tsx` 新增封装），激活染色 `color-mix 14%`，sessionLayout 持久化（白名单校验）
- 宽度自适应：标签随内容伸缩，label 上限 220px（compact 140px），无宽度动画；溢出渐隐的 RO 同时监听内容层
- 家目录标签显示 `~`（`TERMINAL_HOME_LABEL`）

### 动效契约例外（已写入 docs/architecture.md）

切换动画动的是窗格包裹层 transform/opacity（合成器路径，内容随容器整体移动），不触碰 xterm 画布内部；`motionContract.test.ts` 锁定了 `--dur-switch` 和三个新 class。

## 二、已回退：主题迁移（revert 5004fb8）

Tern 的 102 个主题曾全部迁入 Kite（86 个配对主题 + Tern 化基线 + 平铺选择器），用户看过实际效果后决定回退，revert 干净。**逆向成果全部有效**（[03 报告](./03-theme-system.md)），只是产品决定不做。

如果要重启，可复用资产（`F:\Kite\work\`，gitignored）：

- `extract-tern-themes.mjs`：一键从 tern.exe 重新生成全部主题 TS + 注册表（含 dark/light 配对、NAME_OVERRIDES 名字映射、27 键映射规则）
- `tern-themes-raw.json` / `tern-themes-mapped.json`：Tern 原始数据与映射结果

注意：重启时 `RETIRED_BUILTIN_THEME_IDS`（`src/modules/theme/types.ts`）的回退链语义必须保留；迁移过的旧提交 `d8aa44b` 可直接 `git show` 参考实现。

## 三、未完成 / 可继续方向（按 Tern 特性清单）

逆向已确认存在、迁移未做的特性，做之前先查对应报告：

1. **通知收件箱**（02 报告 + 实机）：Tern 的 "Needs attention" 铃铛中心，按工作区分组，条目 = 命令 · 退出码 · 耗时，支持跳转窗格/忽略/清除。Kite 现在是 toast + 系统通知（上一轮已把文案带上退出码和耗时）。收件箱是独立新功能，成本一天级。
2. **waiting 状态**：前台进程等输入时标签红点。需要检测前台进程的 stdin 等待状态，后端能力要新做。
3. **垂直标签列表 / rail 布局**（`tabs.css` 1266029 起）：Tern 支持横向 bar、左侧 rail、浮动岛、tiles 四种布局，rail 模式标签是双行（主行 + 完整路径 mono 11px）。Kite 只有横向 bar；做 rail 是大改（布局系统），做双行副行只是样式。
4. **磨砂玻璃材质**（[04 报告](./04-glass-material.md)）：Material 收敛为 Solid / Glass 两档 + 设置开关（不做 Liquid 折射），方案与实施记录见 `docs/glass-material-plan.md`。阶段 0-2 已实施：token 地基、浮层玻璃、设置开关、Windows Acrylic 桌面透出、终端表面透明、reduced-transparency 降级；交付验证（真机 Acrylic + 编译打包）进行中。
5. **tabswipe 切换浮标**（`tabswipe.css` 1265760）：切换时浮现目标标签的胶囊浮标（34px、blur 24px、accent 就绪态）。Kite 已有 Ctrl+Tab MRU HUD，功能重叠，选型时二选一。
6. **命令耗时徽标**：Tern 在提示符里显示上次命令耗时（实机确认 `44s` 橙色徽标）。这属于 native prompt 体系（Tern 的提示符是自绘的），Kite 走 shell integration 实现的话是 PS1/PSReadLine 层的改造，和标签页无关。
7. **每标签 vCPU/RAM 限制**：Tern 右键菜单有滑杆。需要 Rust 侧 Job Object / cgroups 能力，纯前端做不了。

## 四、注意事项与坑（跨会话有效）

- **OSC 语义**：OSC 7（cwd）在命令运行中必须忽略（防命令输出伪造 cwd），`osc-handlers.ts` 的 inCommand 门逻辑被测试锁定，别动。OSC 133 D 缺退出码时按"会话被拆"处理，不算完成。
- **tabActivityStore 纪律**：Set/Map 无变化必须返回原引用，`tabActivityStore.test.ts` 锁定；违反会导致 PTY chunk 级全条重渲染。
- **动效**：新动画一律走 globals.css 的 token，禁止组件内裸时长（motionContract 测试会挂）；循环动画只允许 cursor、录制点、running 点、扫光四个。
- **mock 夹具两个坑**（Playwright + `work/mock-tauri.js` 验证 PTY 状态时必踩）：`__ptySend` 在第二个 PTY 打开后被劫持，要按 channel id 自建静态 sender；Tauri Channel 按 index 顺序投递，注入的 seq 必须从 0 起，否则静默丢弃。另外命令必须"先切走再结束"才会落 done/failed 点。
- **构建**：GNU rustc 随机 0xc0000409，`node work/build-until-ok.mjs` 重试即可（Defender 排除已加）。实测经常第一遍就过。
- **Tern 二进制更新**：报告结论绑定 SHA-256 `29f1703d...`，若 Tern 升级，旧结论（尤其是行号索引和主题清单）要重新核对。
- **本目录的局限**：02 报告的组件语义（如 `.tt` 各子元素归属）是命名推断，已在实机验证的部分以本文为准；报告内其余 unknowns 各文末有明确列表。
