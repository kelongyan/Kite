# Kite Agent 感知方案书

- 日期:2026-10-25
- 状态:待审核
- 基线:2.0.0,分支 `main`,提交 `9817fb1`
- 审核方式:逐项点名批准,例如"批准 A 全部"或"批准 A-1、B-2"

工作量标记:S 半天内,M 1 到 2 天,L 3 天以上(按 AI 辅助实施估算)。

## 1. 背景与目标

### 1.1 起因

对两个同类产品做了调研:

- **Seedmux**(闭源,原生 macOS,订阅制):让 agent 可见可控。标签显示 agent 状态,审批弹窗进 macOS 刘海,每个 pane 跑在 tmux 里扛住 ⌘Q。
- **MonoCode**(MIT,Tauri 2 + React,与本项目同栈):不做终端,直接驱动 11 家 agent CLI 的原生协议(`claude` 的 stream-json、`codex` 的 app-server JSON-RPC、`opencode serve`、ACP),把输出归一成约 30 种结构化事件(`message.delta`、`tool.started`、`approval.requested`、`agent.step`、`turn.metrics` 等),再渲染成 GUI。

两者代表两条路:Seedmux 是终端的**旁观者**,MonoCode 是 agent 的**驱动者**。

### 1.2 Kite 的定位与取舍

**两条路都不原样走。**

- 走 Seedmux:需要原生 macOS 与刘海,而 Kite 是跨平台 Tauri,做不到也不该做。
- 走 MonoCode:需要放弃终端形态,并为 11 家 provider 各写协议适配器,与 `docs/architecture.md` 的"终端优先""轻量"直接冲突,工程量以月计。

**Kite 有一个两者都没有的现成资产:OSC 133 已经完整实现。**

`osc-handlers.ts` 已解析 `A/B/C/D` 四种提示符边界,`onLeafCommandState` 已能准确知道命令何时开始与结束。这是零成本、跨平台、跨 agent 的感知基础。Seedmux 靠自己造轮子才拿到,MonoCode 靠换掉整个终端才拿到。

### 1.3 方案目标

在**不放弃终端形态、不引入外部依赖、不破坏现有安全边界**的前提下,让 Kite 具备 agent 感知能力:

1. 看得出哪个 pane 在跑哪个 agent、它是在工作还是在等你。
2. 多个 agent 同时等待时,能排序告诉你先看谁。
3. 遵守标准的 CLI 能自动显示进度,无需逐个适配。
4. 命令耗时可查,长短任务一视同仁。
5. 关闭标签时,能区分"Claude 正在工作"与"有进程在跑"。

### 1.4 非目标

明确不做,理由见第 6 节:

- 驱动 agent 协议(MonoCode 路线)
- 刘海 UI
- agent 编队 / `/operator` 式控制面
- tmux 会话托管
- 解析屏幕内容推断 agent 状态

### 1.5 设计原则

沿用 `docs/architecture.md`:

- 渲染池、PTY 派发、shell 集成这些承重路径不动,新逻辑放进纯函数模块。
- OSC 7 的信任边界保持不变:命令运行期间的输出不可信。新增的 OSC 9;4 与 OSC 133 载荷同样按不可信处理,只做展示,不驱动进程。
- 不新增 Rust 依赖。
- 动效只用 `--dur-*`、`--ease-*` 与既有 `.kite-*` 动效类,不新增原始毫秒值与贝塞尔字面量。
- 前端路径统一正斜杠,新增 cwd 比较沿用现有归一化。

## 2. 现状盘点

### 2.1 已经具备、本次直接复用的能力

| 能力 | 位置 | 复用方式 |
|---|---|---|
| OSC 133 A/B/C/D 解析 | `osc-handlers.ts` `registerPromptTracker` | 扩展回调载荷,带出命令文本与时间戳 |
| 命令边界状态机 | `useTerminalSession.ts` `onLeafCommandState` | 作为 agent 状态机的输入之一 |
| 命令完成通知 | `terminalNotifications.ts` | 扩展文案,带上 agent 名与耗时 |
| 标签活动圆点 | `tabActivityStore.ts` + `TabBar.tsx` | 扩展为多状态指示 |
| 前台进程检测 | `pty_has_foreground_process` / `pty_has_foreground_job` | 从返回 `bool` 改为返回进程信息 |
| 关闭守卫 | `useTabCloseGuards` + `CloseDialogs` | 文案按 agent 区分 |
| 标签栏布局 | `TabBar.tsx`,标签 `h-7`,图标 `size-14`,圆点 `size-1.5` | 新指示器沿用同一节奏 |

### 2.2 shell 集成现状(决定了哪些能力可以做到)

`C` 标记的载荷各 shell 不一致:

| shell | C 载荷 | 说明 |
|---|---|---|
| zsh | `133;C;<cmd>` | `preexec` 带完整命令,截断 256 字符 |
| fish | `133;C;<cmd>` | `fish_preexec` 同样带命令 |
| PowerShell | `133;C;<cmd>` | 自己构造,带命令 |
| bash | `133;C` | `PS0` 无法拿到命令文本 |

`D` 标记:`zsh`、`bash`、`fish`、PowerShell 都带退出码。

**结论:命令文本在 zsh/fish/PowerShell 上可得,bash 上不可得。** 凡依赖命令文本的功能,在 bash 上必须有降级路径,不能假设一定存在。

### 2.3 缺口

- 前台进程检测只返回布尔值,拿不到进程名,无法识别 agent。
- OSC 9 处理器明确跳过了 `5;`(Windows Terminal 进度序列),进度能力完全缺失。
- 命令耗时没有任何记录。
- 标签只有"有输出"一种活动状态。

## 3. A 组:核心能力

### A-1 Agent 会话卡(Agent Presence)

#### 目标

标签上直接看出:pane 里跑的是哪个 agent、它在工作还是等你。

#### 后端改动

`src-tauri/src/modules/pty/mod.rs`:

现有 `pty_has_foreground_process` 返回 `bool`,新增一个查询前台进程信息的命令,**不改动原命令**(渲染池休眠判定仍用原命令,避免牵动承重路径):

```rust
#[derive(serde::Serialize)]
pub struct ForegroundProcess {
    /// 可执行文件名,小写,不带扩展名。例:"claude"、"codex"、"node"。
    pub name: String,
    /// 进程 PID。
    pub pid: u32,
    /// 完整 argv[0] 路径,用于同名不同来源的区分。
    pub path: Option<String>,
}
```

平台实现:

- **Unix**:`process_group_leader()` 已能拿到前台进程组首进程 PID(已核实 `portable-pty 0.9` 的 `MasterPty` trait 提供该方法,Kite 现有代码也已在用)。用它取进程名:Linux 读 `/proc/<pid>/comm`,macOS 走 `libc::proc_name`。二者都是既有、无新依赖的路径。
- **Windows**:没有 tcgetpgrp 等价物。沿用现有 `windows_job_or_children` 的思路,通过 `CreateToolhelp32Snapshot` 遍历进程取 Job Object 内的最深子进程。`PROCESSENTRY32.szExeFile` 已可直接拿到可执行文件名,且 `Win32_System_Diagnostics_ToolHelp` feature 在 `Cargo.toml` 中已启用,**不需要新增依赖**。这条路径**精度低于 Unix**,文档与 UI 都要如实说明,不能假装它是真正的前台判断。

新增命令:

```
pty_foreground_process(id: u32) -> Result<Option<ForegroundProcess>, String>
```

**注意**:本命令只读取进程元信息,不产生任何副作用,也不接受调用方提供的路径参数,因此不扩大 IPC 攻击面。

#### 前端改动

新增 `src/modules/agent/` 模块,全部为纯逻辑:

```
src/modules/agent/
├── agentRegistry.ts      # agent 识别表
├── agentState.ts         # 状态机(纯函数)
├── agentState.test.ts
├── agentPresenceStore.ts # 按 leafId 存放当前状态
└── index.ts
```

识别表为纯数据,便于测试与扩展:

```ts
export type AgentId = "claude" | "codex" | "opencode" | "grok" | "cursor" | "gemini";

export type AgentProfile = {
  id: AgentId;
  label: string;
  /** 可执行文件名匹配,已小写化。 */
  executables: readonly string[];
  /** 需要额外校验 argv[0] 的路径片段,用于排除同名 shim。 */
  pathHints?: readonly string[];
};
```

首版收录 Claude Code、Codex、OpenCode、Grok、Cursor、Gemini CLI。识别失败一律降级为"普通命令",不猜测。

状态机(纯函数,输入全部来自已有信号):

```ts
export type AgentPhase = "idle" | "working" | "waiting";

export type AgentObservation = {
  foreground: ForegroundProcess | null;
  commandRunning: boolean;   // 来自 OSC 133 C..D
  lastOutputAt: number;      // 最后一次 PTY 输出时间戳
  now: number;
};
```

判定规则:

| 条件 | 状态 |
|---|---|
| 无前台子进程,或前台进程不匹配任何 agent | `idle`(不显示) |
| 前台进程匹配 agent 且 `commandRunning` | `working` |
| 前台进程匹配 agent 且输出静止超过阈值 | `waiting` |

`waiting` 的阈值取 `AGENT_IDLE_HINT_MS = 8000`,作为常量导出以便测试与后续调参。

**这是本方案最重要的一个设计判断**:用"agent 在跑 + 输出静止"推断"它在等人",而不是解析屏幕文字去认审批弹窗。理由:

- 屏幕解析极度脆弱,agent 改一次输出格式就崩。
- 静止判定是跨 agent、跨版本、跨平台的,不依赖任何私有协议。
- 误判代价低:最坏情况是多亮一个提示点,不会阻断任何操作。

已知误判场景,需在实现时接受并在文档中记录:agent 思考很久而无输出时会被判为 `waiting`。缓解手段是把阈值取得足够大(8 秒),并在 UI 上用较弱的视觉权重表示 `waiting`。

#### 轮询策略

前台进程查询是 IPC,不能按帧调用。策略:

- 仅在 `commandRunning` 为真期间轮询,间隔 `AGENT_POLL_MS = 1000`。
- 命令结束(OSC 133 D)立即停止轮询,状态回到 `idle`。
- 标签隐藏时降低到 `AGENT_POLL_HIDDEN_MS = 4000`,避免后台标签持续打 IPC。
- 同一 leaf 的查询做 in-flight 去重,上一发未回来不再发。

#### 涉及文件

- 新增 `src-tauri/src/modules/pty/mod.rs` 中一个命令与两个平台辅助函数
- 新增 `src/modules/agent/` 整个模块
- 修改 `useTerminalSession.ts`:在命令状态回调里驱动 agent 状态机
- 修改 `src-tauri/src/lib.rs`:注册新命令
- 新增测试:`agentRegistry.test.ts`、`agentState.test.ts`;Rust 侧为进程名归一化与匹配补测试

#### 工作量与风险

M。风险:中。Windows 侧前台判定精度不足是已知限制,需在 UI 上诚实表达(见 5.3)。

### A-2 注意力队列(Attention Queue)

#### 目标

多个 agent 同时等着你时,明确告诉你先看谁。Seedmux 的刘海和 MonoCode 的通知都只做"提醒",不做"排序"。这是本方案的差异化点。

#### 设计

新增 `src/modules/agent/attentionQueue.ts`,纯函数 + store:

```ts
export type AttentionEntry = {
  leafId: number;
  tabId: number;
  agentId: AgentId;
  /** 进入 waiting 的时间戳。 */
  since: number;
  /** 用户是否已经跳到过这个 pane。 */
  acknowledged: boolean;
  cwd: string;
};
```

排序键(可按用户偏好切换,首版固定为 `waitingSince`):

```
priority = acknowledged 升序
         → waitingSince 升序(等得久的在前)
         → tabId 升序(稳定序)
```

`acknowledged` 在用户切到该 tab 或聚焦该 pane 时置真,面板里以弱化样式呈现。

#### UI 载体

不新开窗口、不加侧栏(违反"无侧栏"设计)。改为:

- **Header 右侧一个计数徽标**,仅在有未确认项时出现,点击打开命令面板的"等待中"页。
- **命令面板新增 `agents` 子页**,与现有 `themes`、`shells` 子页同构(复用 `CommandItem` 与分组标题),列出等待项:agent 名、项目目录、等待时长、Enter 直达。

复用现有 `CommandPalette` 的子页机制,不新增浮层组件。

#### 涉及文件

- 新增 `src/modules/agent/attentionQueue.ts` + 测试
- 修改 `src/modules/command-palette/CommandPalette.tsx` 增加子页
- 修改 `src/modules/command-palette/commands.ts` 增加入口命令
- 修改 `src/modules/header/Header.tsx` 增加徽标
- 修改 `zh-CN.ts` 增加词条

#### 工作量与风险

M。风险:低。

## 4. B 组:标准协议收益

### B-1 OSC 9;4 进度条

#### 背景

`OSC 9;4;<state>;<progress>` 是 Windows Terminal 定义的进度序列,已被 cargo、npm、以及多个 agent CLI 采用。**Kite 现在就踩在门口**:`registerOscNotificationHandler` 里已经明确识别并跳过 `5;` 前缀,说明这条通道是通的,只是没有消费进度。

#### 协议

```
ESC ] 9 ; 4 ; 0 ; 0 BEL    清除
ESC ] 9 ; 4 ; 1 ; <n> BEL  确定进度,n 为 0-100
ESC ] 9 ; 4 ; 2 ; <n> BEL  暂停(带进度)
ESC ] 9 ; 4 ; 3 ; 0 BEL    不确定进度(转圈/流光)
ESC ] 9 ; 4 ; 4 ; <n> BEL  错误(带进度)
```

#### 实现

在 `osc-handlers.ts` 新增:

```ts
export type OscProgressState = "clear" | "normal" | "paused" | "indeterminate" | "error";

export type OscProgress = {
  state: OscProgressState;
  /** 仅 normal/paused/error 有值,0-100。 */
  percent: number | null;
};

/** 解析 OSC 9;4 载荷。非法输入返回 null,调用方按不可信处理。 */
export function parseOscProgress(data: string): OscProgress | null;
```

要点:

- 必须校验 `percent` 为 0-100 的整数,越界或非数字一律拒绝。
- 现有 OSC 9 通知处理器的判定顺序要调整:先试 `9;4`,再试 `9;5`(仍跳过),最后按通知文本处理。
- **现状风险(已核实)**:`osc-handlers.test.ts` 目前**完全没有 OSC 9 的测试用例**,只有 OSC 52、OSC 10、OSC 11。也就是说这次要动的判定顺序完全没有回归网。因此 B-1 的第一步必须是**先补 OSC 9 现有行为的测试**,再改顺序,而不是改完再补。
- 进度只做展示,不驱动任何进程或状态。

#### UI

标签栏的进度表达,三选一(需目检后定,方案推荐第 1 种):

1. **标签底部一条 2px 进度线**,`bg-primary`,用 `transform: scaleX()` 驱动,不动布局。符合"只动 transform/opacity"的约束。
2. 沿用圆点位,用颜色深浅表达不确定进度。
3. 标签内嵌迷你环形进度。

不确定进度(`state=3`)用一条底部来回平移的短线段。**可复用 `.kite-tab-terminal-resolving` 的既有做法**:它已经是一个 `::after` 伪元素,定位在标签底部(`bottom: 2px`,`left/right: 0.5rem`,`height: 1px`),用 `linear-gradient` 加 `color-mix` 生成一段渐变。新动画应沿用这个位置与 1px 高度,只把静态渐变换成 `transform: translateX()` 的短线段,并在 `prefers-reduced-motion` 下静止。

注意:现有 `.kite-tab-terminal-resolving` 的扫描动画本身也需要确认它在 reduced-motion 下的行为(globals.css 里 reduced-motion 块覆盖了哪些类要先读清楚),新动画不得绕过该机制。

#### 涉及文件

- `osc-handlers.ts` 新增解析与注册,调整 OSC 9 判定顺序
- 新增 `oscProgress.test.ts`
- 新增 `src/modules/agent/progressStore.ts`
- `TabBar.tsx` 渲染进度指示

#### 工作量与风险

S。风险:低。主要风险是 OSC 9 判定顺序改动可能回归既有通知,必须补测试守住。

### B-2 命令账本与耗时

#### 目标

不依赖任何 agent 协议,拿到底层遥测。`claude` 与 `make build` 一视同仁,这是"终端优先"哲学的正面体现。

#### 数据来源

`OSC 133 C` 到 `OSC 133 D` 的时间差,加 `D` 携带的退出码,加 `C` 携带的命令文本。

**经核实**:四个 shell 脚本的 `D` 都带退出码(zsh/bash 用 `$_kite_ret`,fish 用 `__kite_status`,PowerShell 用 `$lec`),`zsh`/`fish`/PowerShell 的 `C` 带命令文本。**但前端目前完全没有解析这些载荷**:`registerPromptTracker` 只用 `data.startsWith("D")` 判别类型,退出码与命令文本被直接丢弃。B-2 的一部分工作就是把已经送到前端的这些数据接住,不需要改任何 shell 脚本。

#### 记录

```ts
export type CommandRecord = {
  leafId: number;
  /** 命令文本;bash 上不可得,为 null。 */
  command: string | null;
  cwd: string;
  startedAt: number;
  durationMs: number;
  exitCode: number | null;
  /** 识别到的 agent;普通命令为 null。 */
  agentId: AgentId | null;
};
```

存储:内存环形缓冲,容量 `COMMAND_LOG_CAP = 200`,**不落盘**,不跨启动保留。理由:这是诊断与展示用途,持久化会引入隐私问题(命令内容)且无必要。

#### 用途

1. **标签显示运行时长**:命令运行中显示 `2m14s`,每秒更新一次(用 `setInterval` 对齐整秒,不用 rAF)。
2. **命令面板"最近命令"子页**:按时长降序列出最慢的 10 条,带退出码与 cwd。
3. **完成通知带耗时**:`命令已完成 · 2m14s`。

#### 涉及文件

- 新增 `src/modules/agent/commandLog.ts` + 测试
- 修改 `osc-handlers.ts` 的 `registerPromptTracker` 回调,带出 `C` 的命令文本与时间戳
- 修改 `useTerminalSession.ts` 记录
- 修改 `TabBar.tsx` 显示时长
- 修改 `terminalNotifications.ts` 文案

#### 工作量与风险

M。风险:低。

## 5. C 组:体验收口

### C-1 关闭守卫区分 agent

现状 `useTabCloseGuards` 已有"有进程正在运行"的确认,但不区分是什么进程。

改动:

- **需要先扩展状态结构**。`useTabCloseGuards` 目前 `pendingTerminalCloseTab` 只存一个 `number`(tab id),不携带任何进程信息。改为存 `{ tabId, agentId | null }`,才能让对话框按 agent 分支渲染。这是 C-1 的主要工作量,不是文案改动。
- 标签关闭时,若前台进程匹配 agent,确认文案改为 `Claude Code 正在运行`,并在描述里说明关闭会终止它。
- 普通命令维持原文案。
- 不新增"阻止关闭"的强制逻辑,仍以用户确认为准。
- 多个 pane 都跑 agent 时,取第一个识别到的;不为此新增多 agent 汇总 UI。

涉及:`useTabCloseGuards.ts`(状态结构)、`CloseDialogs.tsx`、`App.tsx`(传参)、`zh-CN.ts`。

工作量:S。风险:低。

### C-2 会话存活提示(对 Seedmux 的轻量回应)

Seedmux 用 tmux 让进程活着。Kite 不引入 tmux,但可以**诚实告知**:

现状已经满足(有确认弹窗),本条只是把 A-1 的识别结果接进 C-1 的文案,不额外增加机制。**若 C-1 落地,本条视为已完成**,不重复实现。

工作量:0(并入 C-1)。风险:无。

## 6. 明确不做及理由

| 项目 | 理由 |
|---|---|
| 驱动 agent 协议(MonoCode 路线) | 需 11 家适配器与协议版本追踪,与"轻量"冲突,且意味着放弃终端形态 |
| 刘海 UI | macOS 独占,Kite 跨平台 |
| agent 编队 / `/operator` 式控制面 | 需本地 CLI 与回环 socket,冲击"webview 不触网、后端薄"的安全边界 |
| tmux 会话托管 | 强依赖外部二进制,Windows 无对应物 |
| 屏幕内容解析推断审批 | 极度脆弱,agent 输出格式一变即失效,且把不可信的终端输出提升为控制信号,违反 OSC 7 已确立的信任模型 |
| 命令内容持久化 | 命令文本含敏感信息,落盘收益低风险高 |

## 7. UI 设计规范

新增 UI 必须与现有设计系统同步,不新造样式。以下为逐处约束。

### 7.1 全局约束

- 复用 `src/components/ui/` 的 shadcn 组件(hugeicons、radix-luma、mist)。
- 动效只用 `--dur-instant/fast/base/slow` 与 `--ease-premium/soft/exit`,不写原始毫秒值与贝塞尔字面量。
- 只动 `transform`、`opacity`、颜色。进度条用 `scaleX`,不 width;指示器用 translate,不用 margin。
- `prefers-reduced-motion` 已全局处理,新动画不得绕过。
- 不引入无限动画,终端光标与快捷键录制点之外不得新增循环。
- 中文文案进 `zh-CN.ts`,不硬编码。

### 7.2 标签栏指示器

标签高度 `h-7`,图标 `size-14`,现有活动圆点 `size-1.5`、位于图标右上 `-end-[3px] -top-0.5`。新增指示器必须沿用这一节奏:

| 状态 | 表达 | 说明 |
|---|---|---|
| `idle` | 无 | 不占位,不改变现有观感 |
| `working` | 图标原点位换成 agent 名首字母徽标,或保留圆点改用次要色 | 二选一,目检定 |
| `waiting` | 圆点改用 `bg-primary` 并加一圈极淡的 `ring-primary/25` | 与现有活动圆点同尺寸,靠颜色与 ring 区分,不放大 |
| 进度 `normal` | 标签底部 2px 线,`scaleX(percent/100)` | 不占布局,`origin-left` |
| 进度 `indeterminate` | 同上位置,一段 30% 宽度短线段来回平移 | 复用扫描线语言,`prefers-reduced-motion` 下静止为中段 |
| 进度 `error` | 底部线改用 `bg-destructive` | 保留 100% 宽度,不清零 |

运行时长文本:必须比标签标题略小才能在 `h-7` 里不挤压标题。标签标题用 `text-xs`(12px),时长用 `text-[10px]` 加 `tabular-nums`、`text-muted-foreground`,放在标签标题右侧、关闭按钮左侧。**这是标签栏内唯一一处非 `text-xs` 的字号**,理由是不放大标签、不截断标题;交付时需目检确认它读起来仍与整体协调。紧凑模式(`compact`)下隐藏,避免挤压。

### 7.3 Header 注意力徽标

- 位置:设置按钮左侧,只在与设置按钮之间留现有 `gap-2`。
- 尺寸:`size-7` 与相邻图标按钮一致,圆角 `rounded-md`。
- 视觉:默认 `text-muted-foreground`;有未确认项时 `text-primary` + 右上 `size-1.5` 计数点。
- 计数超过 9 显示 `9+`。
- 无等待项时**不渲染**,不占位。
- 悬停 `hover:bg-accent hover:text-foreground`,与 `Header.tsx` 现有按钮完全一致。

### 7.4 命令面板子页

复用现有子页机制(与 `themes`、`shells` 同构):

- 页面标题用 `messages.headings.agents`。
- 每项:左侧 agent 图标(`text-muted-foreground`),中间 agent 名 + 项目目录(截断),右侧等待时长(`tabular-nums`,`text-muted-foreground`)。
- 已有 `acknowledged` 的项整体 `opacity-60`。
- 空态复用 `StatusItem`,文案 `没有正在等待的 agent`。
- 键盘行为与现有子页一致:Backspace 空查询返回上级,Esc 返回,Enter 直达 pane。

### 7.5 关闭确认文案

复用现有 `CloseDialogs` 与 `alert-dialog`:

- 标题:`关闭 Claude Code?`
- 描述:`Claude Code 正在这个标签中运行。关闭会终止它。`
- 按钮:`仍要关闭` / `取消`
- 未识别到 agent 时完全维持现有文案,不改变任何现有行为。

### 7.6 状态颜色

不新增颜色 token。全部从现有语义色取:

- `working`:`text-muted-foreground` / `bg-muted-foreground`
- `waiting`:`bg-primary` + `ring-primary/25`
- `progress`:`bg-primary`
- `error`:`bg-destructive`

### 7.7 逐状态目检清单

每处新 UI 交付前必须逐项检查,未过不得交付:

- 默认态、悬停态、聚焦态、禁用态
- 空态(无 agent、无等待项、无命令记录)
- 溢出(长目录名、长命令、计数 9+、20 个等待项)
- 键盘可达(Tab 顺序、Enter/Esc、焦点可见)
- 明暗两套主题 × 至少 3 套内置主题
- `prefers-reduced-motion` 开启
- 紧凑模式(窗口宽度 < 700px)

## 8. 实施批次

按依赖关系排序,每批独立可交付、可回滚。

### 批次一:地基(A-1 + B-2)

A-1 是后续所有 agent 能力的地基,B-2 与它共享 OSC 133 的回调扩展,同批做可避免二次改动 `registerPromptTracker`。

交付物:前台进程查询命令、agent 识别与状态机、标签状态指示、命令账本与时长显示。

### 批次二:标准协议(B-1)

依赖批次一的进度存储位置,但技术独立。重点是 OSC 9 判定顺序改动必须配测试。

### 批次三:注意力收口(A-2 + C-1)

A-2 依赖批次一的 `agentPresenceStore`;C-1 依赖 A-1 的识别结果。

### 批次四:文档同步

更新 `docs/architecture.md`:新增 agent 感知章节、新的 IPC 命令、OSC 9;4 支持、前台进程检测的平台差异。

## 9. 验证与交付

每批验证:

```sh
pnpm lint && pnpm check-types && pnpm test && pnpm build && pnpm size && pnpm knip

cd src-tauri
cargo fmt --all --check
cargo check --all-targets --locked
cargo clippy --all-targets --locked -- -D warnings
cargo test --locked
```

交互类改动用 Playwright 配合 `work/mock-tauri.js` 验证(mock 需补 `pty_foreground_process` 与 OSC 9;4 的注入能力)。

按 `RULE.md` 打包规则:每批改动验证通过后执行 `pnpm tauri build`,把 NSIS exe 复制到桌面。提交推送仍需明确口令。

## 10. 风险与限制

| 风险 | 影响 | 缓解 |
|---|---|---|
| Windows 前台进程判定精度不足 | 可能显示"更深层子进程"而非真正的终端前台进程 | UI 上不声称是前台;识别失败即降级为无状态;在 `docs/architecture.md` 记录差异 |
| `waiting` 依赖静默判定 | agent 长时间思考会被误判为等待 | 阈值取 8 秒;`waiting` 用较弱视觉权重;可后续调参 |
| bash 无命令文本 | 命令账本在 bash 上缺命令名 | 允许 `command: null`,UI 显示「未知」;不假设文本一定存在 |
| OSC 9 判定顺序改动 | 可能回归既有铃声/通知 | 现有测试**完全没有** OSC 9 覆盖,须先补测试再改顺序;`9;5` 仍然跳过 |
| agent 识别误判 | 同名可执行文件被当成 agent | 识别表支持 `pathHints`;识别失败一律降级,不猜 |
| 轮询增加 IPC | 多标签下 IPC 频率上升 | 仅在命令运行期轮询;隐藏标签降频;in-flight 去重 |

## 11. 与现有文档的关系

- `docs/architecture.md`:本方案落地后需同步新增 agent 感知章节。方案实施前该文件保持现状,不预先写入未实现的能力。
- `CLAUDE.md` / `AGENTS.md`:仅在能力落地后补一行摘要,不提前写。
