# Tern 桌面端 UI 设计逆向报告

> 目标：`D:\Tern\tern.exe`（Tern 0.1.0，Stencil 出品）
> SHA-256：`29f1703d2a82b6227b76fbcf330a3f4e5add12c3d2e4df36ee57173a0967d6cc`
> 方法：静态二进制取证（REA MCP + 连续文本块提取），**未启动目标**
> 生成时间：2026-10-30 · 本地临时目录分析，非官方文档
> 关联：[`01-binary-and-security.md`](./01-binary-and-security.md)（打包/加固/网络）、[`03-theme-system.md`](./03-theme-system.md)（主题 token/材质/切换）
>
> **【10-31 实机补充】**本文写于未运行目标的阶段。此后标签页部分已实机运行验证（状态点颜色/动画、运行标题、右键菜单、通知收件箱、44s 命令耗时徽标），运行时结论与迁移落地状态见 [`status.md`](./status.md)；文中"方法与边界"一节的"没有运行 Tern"以该注记为准。

---

## 0. 一览

| 维度 | 结论 |
|---|---|
| UI 技术栈 | **HTML + CSS** 驱动，交给自研 GPU 渲染后端；不是纯 Rust 立即模式 GUI，也不是 Electron/WebView2 |
| CSS 引擎 | 支持 `@keyframes`、`transition`、`light-dark()`、relative color `rgb(from …)`、`@media (prefers-reduced-motion/transparency)`，并扩展了 `-stencil-*` 私有属性 |
| 主题 | 单一 token 用 `light-dark()` 同时定义明暗；`color-scheme` + `data-theme` 切换；支持悬停全局预览、内置主题、用户主题覆盖、`themes.json` 导出 |
| 色板 | 语义层 10 级（page/panel/card/raise/code-bg/ink/t1–t4/accent/ok/bad）+ 终端 ANSI 16 色，全部给出明暗两值 |
| 动画规模 | **263 个唯一 `@keyframes`**，487 处 `animation:`、700 处 `transition:` 声明 |
| 缓动 | `--out: cubic-bezier(0.16,1,0.3,1)`（easeOutExpo 近似）、`--ease: cubic-bezier(0.2,0.7,0.2,1)` |
| 标签页切换 | 方向感知：`.tsw-in-next` / `.tsw-in-prev` → `translateX(±24px)` + `opacity 0→1`，**380 ms**，`--out` 曲线 |
| 无障碍 | 全局 `prefers-reduced-motion` 归零动画；`prefers-reduced-transparency` 降级为实色 |
| 字体 | IoskeleyMono（终端）、Geist Variable（UI）、Excalifont（手绘）、Nerd Fonts 图标字体 |
| 图标 | 深色 squircle + 白色燕鸥双翼 + 一条基线横杠，6 档尺寸（16/24/32/48/64/256） |

---

## 1. 方法与边界

**做过的**：PE 结构、导入/导出/资源/证书/加载配置检查（REA，10 条 Evidence）；从 `tern.exe` 提取 1537 个 ≥400 字节的连续可打印块（共 6.7 MB）后做样式表级检索；从 `.rsrc` 提取全部图标位图。

**没做的**：**没有运行 Tern**。所有"动画时长/曲线/类名"都是内嵌样式表原文，属于**观察**；"为什么这样设计""组件如何组合"属于**推断**，文中逐条标注。

**已知误解风险**：二进制里内嵌了第三方内容（Mermaid、Luau、resvg、Vulkan/wgpu 枚举字符串），部分 `theme*`、`animation*`、`layer*` 字样来自这些依赖，不能算作 Tern 自身 UI。本报告只采纳带 Tern 前缀或与 Tern 类名同块的规则。

---

## 2. UI 技术栈

| 证据 | 含义 |
|---|---|
| 内嵌 `self.html` + `theme.css` / `motion.css` / `palette.css` / `shell.css` / `sidebar.css` / `doc.css` / `fonts.css` | UI 由 HTML + 一组模块化 CSS 构成，**动效单独一个 `motion.css`** |
| `wasm.wasm` 内嵌 | **【已修正 10-31】0 个内嵌 WASM 模块**（`\0asm` 魔数扫描为 0）；实际存在的是 **wasm-bindgen 生成的 JS 胶水**，指向 web 构建产物 `stencil_tern_web_bg.wasm`（`pkg/` 路径 + preload fetch）——见下一条 |
| 私有 CSS 属性 `-stencil-text-effect` / `-stencil-text-blur` / `-stencil-text-stagger` / `-stencil-text-duration` / `-stencil-progress` / `-stencil-time` / `-stencil-descendant-animation-delay` | 自绘引擎在标准 CSS 之外扩展了**文本动效 DSL** 与**时间/进度驱动**属性 |
| 字符串 `CSS animation is not part of the resvg-safe contract` | SVG 栅格化走 resvg；CSS 动画由自有管线负责，二者有明确边界 |
| `__mlua_require` / `Luau::Compile` / `Luau::CodeGen` / `LuauBytecodeBuilder` | 内嵌 **Luau**（Roblox 的 Lua 方言）+ mlua 绑定；**【10-31 已定职责】插件脚本语言**（`.luau`/`.lua` 插件 + `tern.d.luau` luau-lsp 定义文件），见 [`01-binary-and-security.md`](./01-binary-and-security.md) §4.1 |
| `stencil_window::web::mount(canvas, args)` 导出 + WebGPU（"No WebGPU, or the app does not boot"） | **【10-31 补】同一套 UI 有 web 构建**：wasm-bindgen 导出 `mount`，WebGPU 在 canvas 上渲染；Tern Remote 走 HTTP 向浏览器/移动端提供同一 UI |
| `prefers-reduced-motion` / `prefers-reduced-transparency` / `light-dark()` / `rgb(from …)` | CSS 前沿特性用得比多数 Electron 应用还新 |

**推断**：这是一个"用 Web 技术写界面、用原生 GPU 合成"的混合架构——CSS 是事实上的设计系统载体，但渲染不走浏览器。

---

## 3. 内嵌资源与文件清单（观察）

```
self.html            UI 入口
theme.css            主题 token
palette.css          颜色面板 / 取色器
motion.css           动画与无障碍降级（集中管理）
shell.css            外壳（rails / stage / pane）
sidebar.css          侧栏
doc.css              文档 / notebook 视图
fonts.css            字体声明
config.js / config.json / settings.json / tern.json   配置层
themes.json          主题包（存在 `themesjson` 字符串）
pkg/stencil_tern_web_bg.wasm    web 构建产物（wasm 本体未内嵌，胶水 JS 内嵌）
IoskeleyMonoTerm-Regular.woff2 / -Medium.woff2
GeistVariable.woff2 / Excalifont-Regular.woff2
```

**【10-31 补】字体实际形态**：二进制内嵌 **8 个 OTTO（CFF OTF）头**、42 张 PNG，**0 个 woff2/woff 魔数**——桌面端内嵌的是 OTF 版字体，`.woff2` 是 CSS 引用的 web 构建资源路径。

---

## 4. 主题系统

### 4.1 切换机制

```css
/* 组件级：暗色下的微调，162 处 */
[data-theme='dark'] .tn-pane::before { … }
[data-theme='dark'] .mode-seg .mthumb { … }
```

- 明暗由 **`color-scheme` + `light-dark()`** 承担，`data-theme` 主要用于**组件级微调**（阴影、发光、半透明层），而不是维护两份色表。
- 观察到的分布：`data-theme='dark'` 162 处，`data-theme='light'` 4 处 → **暗色是覆盖态，亮色是基础态**。
- 外观三态（系统/亮/暗）来自 UI 文案：*"Appearance: follow the system, or always light or dark"*。

### 4.2 语义色板（**原文色值**）

| Token | Light | Dark | 用途 |
|---|---|---|---|
| `--page` | `#efefec` | `#08080a` | 窗口底（暖灰 / 近黑，非纯白纯黑） |
| `--panel` | `#fbfbfa` | `#0f0f12` | 侧栏/面板 |
| `--card` | `#ffffff` | `#161619` | 卡片 |
| `--raise` | `#f4f4f2` | `#1d1d21` | 抬升面（按钮底、分段控件） |
| `--code-bg` | `#f8f8f6` | `#0c0c0d` | 代码块（比 page 更暗/更亮一档） |
| `--pop-bg` | `#fff` | `#232327` | 弹层 |
| `--ink` / `--t1` | `#1b1c20` | `#ededed` | 一级文字 |
| `--t2` | `#55575f` | `#a1a1a1` | 二级文字 |
| `--t3` | `#6a6c74` | `#8a8a92` | 三级文字 |
| `--t4` | `#b3b5bb` | `#55555c` | 四级/占位 |
| `--accent` | `#3d6fff` | `#5a8cff` | 品牌蓝（暗色提亮） |
| `--accent-ink` | `#2448c4` | `#9dbcff` | 强调文字 |
| `--accent-fill` | `#2f63f0` | `#2a5fe0` | 强调填充 |
| `--ok` | `#2fae74` | `#3ecf8e` | 成功 |
| `--bad` | `#e5484d` | `#ff6166` | 错误 |
| `--rail` | `rgb(96,120,178)` | `rgb(110,150,255)` | 轨道/焦点条 |

设计取向：亮色底不是 `#fff`（用 `#efefec` 压暖、降低眩光），暗色底也不是 `#000`（`#08080a`），文字对比走 4 级灰阶而不是「主/次」两级。

### 4.3 终端 ANSI 16 色（原文）

| | Light | Dark |
|---|---|---|
| ansi0 | `#1f2126` | `#50525a` |
| ansi1 | `#cf3a3f` | `#ff6166` |
| ansi2 | `#1d8a5a` | `#3ecf8e` |
| ansi3 | `#a86a00` | `#f5b13d` |
| ansi4 | `#2f5fe0` | `#5b8dff` |
| ansi5 | `#8a4fd8` | `#b98cff` |
| ansi6 | `#0f7f93` | `#35c7e6` |
| ansi7 | `#6f727b` | `#c9cad0` |
| ansi8 | `#80838c` | `#7a7c85` |
| ansi9 | `#e5484d` | `#ff8a8e` |
| ansi10 | `#2fae74` | `#6fe3b0` |
| ansi11 | `#c98a0b` | `#ffd27a` |
| ansi12 | `#3d6fff` | `#8fb6ff` |
| ansi13 | `#a86af4` | `#d2b3ff` |
| ansi14 | `#16a3c4` | `#7fdcf0` |
| ansi15 | `#9ea1a8` | `#f7f7f8` |

暗色不是在亮色基础上简单提亮，而是**重新调色**（ansi3 `#a86a00 → #f5b13d`、ansi6 `#0f7f93 → #35c7e6`），保证暗底上的可读性——这是终端主题的常见做法，但两个模式同时维护 16 色说明其"主题=产品级资产"。

### 4.4 派生与降级（这套系统最讲究的地方）

```css
/* 半透明表面从"当前底色"派生，而不是写死白色 */
--panel: light-dark(rgba(251,251,250,.8), rgba(0,0,0,.6));
--page: var(--tn-page);                                   /* 用户主题接管 */
--page: rgb(from var(--tn-page) r g b / var(--tn-page-a)); /* CSS Color 5 relative color */
--panel: rgb(from var(--tv-bg) r g b / var(--tn-panel-a));
```

- `--tn-page` / `--tv-bg` / `--tn-pop` 是**用户主题可覆盖层**，内置 `light-dark()` 是默认层：导入自定义主题后 `--page` 直接变成 `var(--tn-page)`。
- `--tn-page-a` / `--tn-panel-a` 是 alpha 通道 token，把「毛玻璃透明度」也纳入主题可调范围。
- 透明降级：

```css
@media (prefers-reduced-transparency: reduce) {
  :root {
    --page: light-dark(#efefec, #08080a) !important;
    --panel: light-dark(#fbfbfa, #0f0f12) !important;
    --pop-bg: light-dark(#fff, #232327) !important;
  }
}
```

### 4.5 主题相关 UX（来自 UI 文案，观察）

- *"Hover a theme to try it on the whole window"* → **悬停即全局实时预览**（不是缩略图预览）。
- *"Added bundled themes with a theme picker, light…"* → 内置主题 + 选择器。
- *"File icon themes"* → 图标主题独立于配色主题。
- *"Lane colors for light and dark themes."* → 语义色（lane）也进主题。
- *"Appearance getting stuck after moving the pointer from one theme to another"*（变更日志）→ 确认预览是**指针驱动的即时应用**，且有状态回滚逻辑。
- `--tn-zoom`（141 处 `var(--tn-zoom, 1)`）：终端字号缩放系数参与布局计算，例如
  `gap: calc(2px * var(--tn-zoom, 1))`、`max(10px, calc(var(--tn-home-clear) / var(--tn-zoom, 1)))`
  → **UI 的间距/图标/岛状元素随终端缩放联动**，不是独立缩放。

---

## 5. 动效体系

### 5.1 缓动 token

```css
--ease: cubic-bezier(0.2, 0.7, 0.2, 1);   /* 通用过渡 */
--out:  cubic-bezier(0.16, 1, 0.3, 1);    /* 入场/切换（近似 easeOutExpo） */
```

只有两个缓动 token，说明作者刻意收敛动效语言：**入场用 `--out`（快出慢停），状态变化用 `--ease`**。

### 5.2 时长档位（观察到的实际值）

| 场景 | 时长 |
|---|---|
| 标签页切换 | `0.38s` |
| 文本动效 | `320ms` / `360ms` |
| 时间驱动序列（`-stencil-time`） | `0s` / `0.7s` / `1.1s` / `1.4s` / `1.6s` / `9.6s` |
| 其余 | 分散在 90–400ms（未逐一枚举） |

### 5.3 263 个 `@keyframes` 的命名空间分布

| 前缀 | 数量 | 归属（推断） |
|---|---|---|
| `tn-*` | 59 | 终端视图：`tnFocusIn/Out`、`tnBell`、`tnRing`、`tnRipBell/Drop`、`tnPipTab(R)`、`tnTabShimmer`、`tnWaitSk/In`、`tnZoomLap`、`tnTileGloss`、`tnHdIn/Fade/Skel/Spin`、`tnGate*`、`tnPqIn/Pop`、`tnQlIn/Up` |
| `pf-*` | 21 | Preferences 设置页：`pfIn`、`pfPop`、`pfPush`、`pfSheet`、`pfCaret`、`pfDot` |
| `mdl-*` | 20 | Modal / Markdown 块：`mdlIn`、`mdlFade`、`mdlShake`、`mdlSpin`、`mdlErr`、`mdImgWait` |
| `omp-*` | 22+ | Agent/onboarding：`omp-welcome-s0/s1/s2/slide/tip/trace/fill/rise`、`omp-act-*`（in/out/fade/grow/pop/ring/resolve/unresolve/swap-a/swap-b/blur-in）、`omp-confetti`、`omp-rainbow`、`omp-comet`、`omp-reader-droplet`、`omp-ring-sweep` |
| `row*` | 14 | 列表行：`rowIn`、`rowGlow` |
| `ed-*` | 14 | 编辑器：`edHunk`、`edFind`、`edDiag`、`edImgIn/Pop/Sk`、`edFlash`、`edSave` |
| `sq-*` | 10 | 队列/任务：`sqIn`、`sqPopIn`、`sqJobIn`、`sqJobSweep`、`sqPulse`、`sqSk` |
| `dk-*` | 9 | Dock：`dkFrom0/Col1/Col2/Row1/Row2`、`dkInCol/InRow`、`dkOutCol/OutRow` |
| `cv-*` | 9 | 取色器：`cvPalIn/Out/Pop/Rise/Fly`、`cvMiniIn`、`cvRise` |
| `cy-*` | 8 | 循环态：`cyOrbit`、`cyPulse`、`cyDrift`、`cyTick` |
| `tv-*` | 6 | 终端视图：`tv-caret-fade`、`tvFlashA/B`、`tvCopiedA/B`、`tvBack` |
| 其它 | — | `cmdkIn`（命令面板）、`toastIn`、`popIn`、`fadeIn`、`bump`、`dotPing`、`gbArriveBack/Fwd`（前进后退）、`vtIn`（view transition）、`cn-blink`、`crBarsUp`/`crumbsIn`、`ki*`、`kg*`、`kd*`、`nb*` |

这个命名空间密度说明：**动效不是"给几个关键交互加动效"，而是每个功能域都有一套**（dock、取色器、队列、编辑器、模态、引导）。

### 5.4 文本动效子系统（`-stencil-text-*`）

```css
-stencil-text-effect: none | numeric | reveal;
-stencil-text-duration: 320ms | 360ms;
-stencil-text-stagger: 0.03;      /* 逐字延迟系数 */
-stencil-text-blur: 1.5px … 4px;
-stencil-text-offset: 0px 6px;
-stencil-text-scale: 0.96 0.96;
-stencil-progress: 0 | 1;
-stencil-time: 0s | 0.7s | 1.1s | 1.4s | 1.6s | 9.6s;
-stencil-descendant-animation-delay: …;
```

解读：
- `effect: reveal` = 逐字揭示（配合 stagger/blur/offset/scale）；
- `effect: numeric` = **数字滚动/翻牌**（终端里负责计数、计时、图表数字）；
- `-stencil-progress` / `-stencil-time` = 引擎把动画进度或时间轴注入 CSS，页面可以据此驱动（滚动进度、播放头、字幕 Karaoke）。
- `stagger: 0.03` + `duration 320–360ms` 是很克制的手感：20 个字符的标题总时长约 0.32 + 19×0.03 ≈ 0.89s。

### 5.5 无障碍降级（`motion.css` 原文）

```css
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: 0s !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0s !important;
  }
}
```

一刀切归零（而不是逐条重写"静态替代"），实现成本低、覆盖彻底；代价是关掉动效后某些**依赖动画传达的状态变化**（如 shimmer 表示加载）需要另有静态提示。

---

## 6. 标签页切换动画（重点）

### 6.1 触发方式：两个互斥状态类

```css
&.tsw-in-next { animation: tswInNext 0.38s var(--out); }
&.tsw-in-prev { animation: tswInPrev 0.38s var(--out); }
```

- 标签容器上挂 `.tsw-in-next` 或 `.tsw-in-prev`，由切换方向决定 → **方向感知**，不是统一的淡入。
- `.tsw-*` 结构元素：`.tsw-b`（背景）、`.tsw-f`（前景/填充）、`.tsw-chip`、`.tsw-t`（标题）、`.tsw-back`、`.tsw-go`、`.tsw-dk`（dock 关联）——说明切换时**整块"标签页纸片"一起移动**，而非只淡入内容。

### 6.2 Keyframes 原文

```css
@keyframes tswInNext {
  from { opacity: 0; transform: translateX(24px); }
}
@keyframes tswInPrev {
  from { opacity: 0; transform: translateX(-24px); }
}
```

只有 `from` 帧，`to` 缺省 = 回到元素自身当前样式。这是个很实用的写法：**结束态由布局决定**，避免动画与 CSS 变量/尺寸变化打架。

### 6.3 时序

```
切换目标 = next（向右）                     切换目标 = prev（向左）
┌────────────────────────┐                 ┌────────────────────────┐
│ t=0    opacity 0       │                 │ t=0    opacity 0       │
│        x = +24px       │                 │        x = -24px       │
│ t=380  opacity 1       │                 │ t=380  opacity 1       │
│        x = 0           │                 │        x = 0           │
│ curve  easeOutExpo     │                 │ curve  easeOutExpo     │
└────────────────────────┘                 └────────────────────────┘
位移 24px ≈ 一个字符宽度量级；总时长 380ms；无缩放、无旋转、无 3D
```

### 6.4 配套的两组动效

```css
@keyframes tnTabShimmer {          /* 标签高亮扫光 */
  0%        { background-position: 130% 0; }
  50%, 100% { background-position: -30% 0; }
}
```

- 一次自右向左的**扫光**（130% → -30%），后半程保持，所以看起来是"扫一下就停"，不是循环呼吸。
- 另有 `tnPipTab` / `tnPipTabR`（PIP/画中画模式下的 tab 收放，R = reverse）——同一交互在 PIP 布局下换了一套动画而不是复用位移。

### 6.5 设计分析

**做得好的**：
1. **方向即空间**：next 从右、prev 从左，与标签排列顺序一致，用户建立"标签是一排卡片，视图在窗口里左右滑动"的心智模型。
2. **只动一个新来的**：旧标签不参与动画（没有交叉淡入），避免了双层渲染和"两个页面同时动"的廉价感，也省 GPU。
3. **24px 是"暗示"而非"飞行"**：位移约等于 1–2 个字符宽，不会把视线拉走；配合 380ms 的 easeOutExpo，观感是"迅速贴上来然后停稳"。
4. **单帧 `from` + 无 `to`**：结束态跟随真实布局，主题/缩放（`--tn-zoom`）改变时不会错位。
5. **`opacity` + `transform` 只有这两个属性**：不触发重排，交给合成器；这对自绘 GPU 后端同样友好。
6. **`prefers-reduced-motion` 全局归零**，这条动画自动被覆盖，无需单独处理。

**值得商榷的**：
- `.tsw-in-next/prev` 是**一次性状态类**，必须由 JS 在动画结束后移除，否则再次切到同一方向不会重放（常见坑）。
- 380ms 对键盘重度用户（`Ctrl+Tab` 连按）偏长：连续切换时后一次动画会打断前一次，产生"抽动"。若是我，会给"快速连续切换"加一个降级（缩到 120–160ms 或纯淡入）。
- 只有位移没有尺寸/层级过渡，标签数量很多时方向感可能不够（用户可能不记得"下一个"是左还是右）。

### 6.6 复刻片段（可直接用）

```css
:root {
  --out: cubic-bezier(0.16, 1, 0.3, 1);
  --tab-switch-duration: 380ms;
  --tab-switch-shift: 24px;
}

.tab-view.tsw-in-next { animation: tswInNext var(--tab-switch-duration) var(--out); }
.tab-view.tsw-in-prev { animation: tswInPrev var(--tab-switch-duration) var(--out); }

@keyframes tswInNext { from { opacity: 0; transform: translateX(var(--tab-switch-shift)); } }
@keyframes tswInPrev { from { opacity: 0; transform: translateX(calc(var(--tab-switch-shift) * -1)); } }

@media (prefers-reduced-motion: reduce) {
  .tab-view.tsw-in-next, .tab-view.tsw-in-prev { animation: none; }
}
```

配套 JS（一次性类，务必清理）：

```js
function switchTab(el, dir /* 1 | -1 */) {
  el.classList.remove("tsw-in-next", "tsw-in-prev");
  void el.offsetWidth;                       // 强制回流，保证重放
  el.classList.add(dir > 0 ? "tsw-in-next" : "tsw-in-prev");
  el.addEventListener("animationend", () => {
    el.classList.remove("tsw-in-next", "tsw-in-prev");
  }, { once: true });
}
```

---

## 7. 其它值得注意的动效

| 场景 | 证据 | 设计点 |
|---|---|---|
| **焦点条交接** | `tnFocusIn` / `tnFocusOut` + 变更日志 *"Added animated focus stripe handoff between panes"* | 焦点在 pane 之间"滑过去"而不是熄灭再亮，减少视线跳跃 |
| **Dock 面板** | `dkFrom0/Col1/Col2/Row1/Row2`、`dkInCol/InRow`、`dkOutCol/OutRow` | 按**插入方向**（列/行）区分入场动画，面板从它出现的那条边推出 |
| **前进/后退** | `gbArriveBack` / `gbArriveFwd` | 导航方向感（与 tab 切换同一套设计语言） |
| **终端光标** | `tv-caret-fade`、`cn-blink` | 光标是**渐隐**而不是硬闪，减少边缘闪烁疲劳 |
| **新输出提示** | `tvFlashA/B`、`tvCopiedA/B`、`tnRipBell/Drop` | 用"波纹/闪光"表示事件，替代弹窗 |
| **加载骨架** | `tnWaitSk`、`tnHdSkel`、`sqSk`、`edSk`、`kiSpin`、`mdlSpin`、`sqJobSweep` | 骨架屏 + 扫光，而不是 spinner |
| **Agent 工作态** | `sf-work-arrive`、`sf-indet`、`sf-flame`、`sf-ember`、`omp-comet`、`omp-ring-sweep` | agent 在"思考/干活"时有持续的低强度动效 |
| **引导** | `omp-welcome-s0/s1/s2`、`omp-welcome-slide/trace/fill/rise/tip`、`omp-confetti`、`omp-rainbow` | onboarding 是一段编排序列（多阶段，非单条动画） |
| **队列/任务** | `sqJobIn`、`sqJobSweep`、`kdCard`、`kdBar`、`kiAiIn` | 任务卡有进入 + 扫光 + 进度条三件套 |

---

## 8. 组件与布局体系（类名前缀，观察）

| 前缀 | 最高频类 | 归属（推断） |
|---|---|---|
| `sf-` | `sf-chat-console`(798)、`sf-chat-spine`(642)、`sf-chat-reader`(421)、`sf-row`、`sf-prefs`、`sf-col`、`sf-main`、`sf-picker`、`sf-list`、`sf-overlay`、`sf-tool`、`sf-card`、`sf-editor`、`sf-caret`、`sf-meter` | Shell/Agent 面：**聊天有 console / spine / reader 三种呈现形态** |
| `tn-` | `tn-pane`(103)、`tn-stage`(51)、`tn-body`(42)、`tn-glow`、`tn-glow-bloom` | 终端视图 |
| `pf-` | `pf-row`(81)、`pf-nav`(76)、`pf-lbl`(39)、`pf-seg`、`pf-sheet` | 偏好设置 |
| `pk-` | `pk-row`(68)、`pk-pv-slot`(55)、`pk-btn`(50)、`pk-sheet`、`pk-shimmer` | 命令面板 / 选择器 |
| `mdl-` | `mdlIn` 等 20 条动画 | 模态与 Markdown 块 |
| `tsw-` | `tsw-b`/`tsw-f`/`tsw-chip`/`tsw-t`/`tsw-back`/`tsw-go`/`tsw-dk` | 标签条与切换 |
| `nav-` / `doc-` / `gb-` / `mode-seg` / `icon-btn` | `nav-row`(131)、`nav-head`(80)、`doc-meta`(49)、`gb-surface`(45) | 侧栏导航、文档视图、玻璃面、明暗分段控件 |

`data-role` 载荷（观察）：`omp.app.seg`、`omp.editor`、`omp.editor.*`、`omp.user` → 组件用 `data-role` 做**语义锚点**，CSS 按角色选择，而不是靠层级或哈希类名。这是个很值得抄的做法（样式与 DOM 结构解耦）。

---

## 9. 排版与字体

| 字体 | 用途（推断） |
|---|---|
| **IoskeleyMono**（Regular / Medium；CSS 引用 woff2，二进制内嵌为 OTF/CFF） | 终端主字体；名字像是 Iosevka 家族 + Berkeley 风格度量，等宽 |
| **Geist Variable** | UI 无衬线（可变态字重） |
| **Excalifont** | 手绘风（画布/白板/批注） |
| Nerd Fonts / JetBrains Mono / Berkeley Mono / SIL OFL 串 | 图标字形与备选等宽字体；OFL 许可文本内嵌 |

排版相关观察：`fontSize`、`fontFamily`、`lineHeight` 与 `--tn-zoom` 联动（终端缩放会带动 UI 尺寸）。

---

## 10. 图标与视觉语言

从 `.rsrc` 提取的 6 档图标（`assets/`）：

![Tern 256px 图标](./assets/icon-256.png)

- **形态**：squircle（超椭圆圆角）深色底 + 白色**燕鸥双翼**剪影 + 下方一条**圆角横杠**（推断：终端光标/基线，也是"海面/跑道"的意象）。
- **配色**：近黑底（对应主题 `--page` dark `#08080a`）+ 纯白图形，无渐变、无描边、无阴影，纯剪影。
- **小尺寸降级**：16/32 px 版本里，双翼简化为更粗的整体轮廓，横杠保留——**优先保住"翼 + 杠"这两个可识别元素**，牺牲羽毛细节。
- **一致性**：图标语言（单色剪影 + 一条横线）与 UI 里大量使用 `--t1…--t4` 灰阶、细描边、低饱和强调色的取向一致。

![Tern 32px 图标](./assets/icon-32.png)

---

## 11. 设计要点总结

**值得借鉴（8 条）**

1. **`light-dark()` 单 token 双态**：一套变量同时描述明暗，主题维护量减半；比 `[data-theme]` 双表好维护。
2. **半透明从底色派生**（`rgb(from var(--tn-page) r g b / alpha)`），而不是硬编码白色半透明——主题一换，毛玻璃自动正确。
3. **只有两个缓动 token**（`--ease` / `--out`），动效语言高度收敛；入场统一走 `--out`。
4. **方向感知过渡**（tab、导航、dock 面板）：用同一套"从哪来往哪去"的原型，用户无需学习。
5. **`@keyframes` 只写 `from`**：结束态交给布局，避免与主题/缩放变量冲突。
6. **动效集中在 `motion.css`**，并用一条 `prefers-reduced-motion` 全局归零——比逐组件处理可靠。
7. **`data-role` 语义锚点** + 前缀命名空间（`sf-/tn-/pf-/pk-/tsw-`），样式与 DOM 结构解耦，动效可枚举、可审计。
8. **文本动效 DSL**（`-stencil-text-effect: reveal|numeric` + stagger/blur/offset/scale）：把"逐字动效"变成声明式的，而不是每个组件手写 keyframes。

**需要注意（4 条）**

1. **一次性状态类**（`.tsw-in-next`）依赖外部移除，容易漏；建议封装成组件 API。
2. **380ms 对连续键盘切换偏慢**，需要"快速连续操作降级"。
3. **`prefers-reduced-motion` 一刀切 0s**：`shimmer`/扫光类"用动画表达状态"的语义会丢失，需补静态替代。
4. **UI 是 HTML/CSS 但渲染自研**：CSS 特性用了 `light-dark()`、relative color 这类较新语法，说明自研 CSS 引擎覆盖面很广；这套做法的长期成本（CSS 语义一致性、无障碍树、输入法）比 Electron 高，收益是性能与功耗（变更日志反复提到 CPU/GPU 与动画流畅度、macOS 掉帧修复）。

---

## 12. 证据与复现

**REA Evidence（本会话已保留，会话已关闭）**

| 操作 | Evidence ID | 用途 |
|---|---|---|
| `inspect_pe_resources` | `ev_4cb0db4b…b67da5dc` | 图标 6 档 payload 的偏移与 SHA-256（提取图标的依据） |
| `inspect_pe_load_config` | `ev_0a79033b…fdb87c88` | TLS/GS/CFG（与 UI 无关，见上一份报告） |

**样式表复现命令**

```bash
# 1) 提取 ≥400 字节的连续可打印块（1537 块 / 6.7 MB）
node -e '…'   # 见本报告第 1 节的提取脚本逻辑
# 2) 主题
grep -aoE '\-\-(page|panel|ink|t1|accent)[[:space:]]*:[^;]{0,64}' blocks.txt | sort -u
# 3) 动画清单
grep -aoE '@keyframes[[:space:]]+[A-Za-z0-9_-]+' blocks.txt | awk '{print $2}' | sort -u
# 4) 标签页切换
grep -a -A6 'animation: tswInNext' blocks.txt
# 5) 无障碍
grep -a -A10 '@media (prefers-reduced-motion' blocks.txt
```

**图标提取**：偏移 `209547664/528`、`209548192/810`、`209549008/1061`、`209550072/1566`、`209551640/2127`、`209553768/10902`（均为 PNG，已存 `assets/`）。

**限制**

- 仅静态证据：**没有观察实际渲染效果、帧率、打断行为**；"观感"结论属推断。
- 内嵌样式表可能被裁剪/拼接（块提取有边界），未逐条核对全部 263 个 keyframes 的 `animation-*` 使用点。
- 组件语义（`.tsw-b` = background 等）是命名推断，不是源码确认。
- 主题是否为「一套 token 双态」还是「每主题一份文件」，取决于 `themes.json` 的实际内容；本报告只确认了默认主题的实现方式。

---

## 13. 未知（明确列出）

1. 263 个 keyframes 中每个的**实际时长/曲线**（只抽样到 tab 与文本动效）。
2. ~~`themes.json` 的 schema、内置主题数量与名称~~ → **已由 03 解决**：111 个具名主题（[03-theme-system.md](./03-theme-system.md) §4）；完整 schema 字段可选性仍未知（03 §8）。
3. ~~Luau 在 UI 中的实际职责~~ → **已解决（10-31 复核）**：插件脚本语言（`.luau`/`.lua` 插件 + luau-lsp 类型定义），见 [01-binary-and-security.md](./01-binary-and-security.md) §4.1。
4. 自绘引擎对 CSS 的支持边界（哪些选择器/属性不支持）。
5. 连续快速切换 tab 时的打断策略（代码里可能有节流，未取证）。
6. 主题悬停预览的节流/防抖实现。
