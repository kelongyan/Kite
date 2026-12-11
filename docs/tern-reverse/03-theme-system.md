# Tern 主题系统规格（逆向提取 · 开发参考）

> 目标：`D:\Tern\tern.exe`（Tern 0.1.0，Stencil 出品，SHA-256 `29f1703d…67d6cc`）
> 方法：静态二进制取证（内嵌样式表 + 内嵌 Rust `///` 配置注释），**未运行目标**
> 用途：为自研主题系统提供一套可落地的参照规格
> 关联文档：[`02-ui-design.md`](./02-ui-design.md)（动效/标签页切换）、[`01-binary-and-security.md`](./01-binary-and-security.md)

---

## 1. 三层模型（这是整套系统最关键的设计）

```
┌─────────────────────────────────────────────────────────────┐
│ L1 材质层  Material = glass | clear | solid                 │
│    决定"表面是半透明玻璃还是实色"，含 blur(u8)、不透明度     │
├─────────────────────────────────────────────────────────────┤
│ L2 主题层  ThemePref = system | light | dark                │
│    theme_light: Option<String> / theme_dark: Option<String> │
│    → 明暗各自绑定一个具名主题，可不同配色方案                │
├─────────────────────────────────────────────────────────────┤
│ L3 令牌层  CSS 自定义属性（647 条唯一定义）                  │
│    两层令牌：① 语义层 --page/--ink/--accent/--ansi*          │
│               ② 派生层 从语义层用 rgb(from …)/oklch(from …)  │
│    light-dark(a, b) 把明暗两态写进同一个 token               │
└─────────────────────────────────────────────────────────────┘
```

**为什么这样分层**：材质与配色正交。用户切换"玻璃/实色"不影响主题；切换主题不影响材质。绝大多数同类产品把"背景透明度"塞进主题里，导致每套主题都要重复声明一遍透明度。

---

## 2. 令牌总表（值均来自二进制原文）

### 2.1 表面与层级

| Token | Light | Dark | 用途 |
|---|---|---|---|
| `--page` | `#efefec` | `#08080a` | 窗口底 |
| `--panel` | `#fbfbfa` | `#0f0f12` | 侧栏/面板 |
| `--card` | `#ffffff` | `#161619` | 卡片 |
| `--raise` | `#f4f4f2` | `#1d1d21` | 抬升面（按钮/分段底） |
| `--code-bg` | `#f8f8f6` | `#0c0c0d` | 代码块 |
| `--pop-bg` | `#fff` | `#232327` | 弹层/菜单 |
| `--fog` | `#f3f4f7` | `#0f0f12` | 雾面（弱化层） |
| `--tbl-head` | — | — | 表头 |
| `--well` / `--well-line` | — | — | 凹陷容器与其描边 |
| `--chip-bg` | `rgba(27,28,48,.055)` | `rgba(255,255,255,.07)` | chip 底 |
| `--grid-dot` | `rgba(40,50,90,.10)` | `rgba(255,255,255,.065)` | 画布网格点 |
| `--glass-hi` | `#fff` | `rgba(255,255,255,.05)` | 玻璃顶部内高光（`inset 0 1px 0`） |
| `--dim` | `rgba(244,244,241,.5)` | `rgba(0,0,0,.55)` | 遮罩 |
| `--ov-face` | `var(--tv-bg, var(--panel))` 等 | 同 | overlay 面板面 |
| `--sel` | — | — | 选区/选中行 |

### 2.2 文字与线（两套并行，这点很重要）

| 语义实色 | Light | Dark | 透明派生 | 用途 |
|---|---|---|---|---|
| `--ink` / `--t1` | `#1b1c20` | `#ededed` | — | 一级文字 |
| `--t2` | `#55575f` | `#a1a1a1` | `--ink2: rgb(from var(--ink) r g b/66%)` | 二级 |
| `--t3` | `#6a6c74` | `#8a8a92` | `--ink3: …/44%` | 三级 |
| `--t4` | `#b3b5bb` | `#55555c` | `--ink4: …/14%` | 四级/占位 |
| `--l1` | `rgba(24,26,44,.06)` | `rgba(255,255,255,.07)` | `rgb(from var(--ink) r g b/6%)` | 最细分隔线 |
| `--l2` | `rgba(24,26,44,.09)` | `rgba(255,255,255,.10)` | `…/9%` | 常规描边 |
| `--l3` | `rgba(24,26,44,.14)` | `rgba(255,255,255,.15)` | `…/14%` | 强调描边 |
| `--l4` | `rgba(24,26,44,.22)` | `rgba(255,255,255,.24)` | `…/22%` | 分隔线 |

**观察**：`--t*` 是实色（可被主题覆盖），`--ink*` 是从 `--ink` 派生的透明度阶梯。二者并存 = 「想改整体色相就覆盖 `--ink`，想要绝对对比就覆盖 `--t*`」。

### 2.3 强调、状态、渐变

| Token | Light | Dark | 备注 |
|---|---|---|---|
| `--accent` | `#3d6fff` | `#5a8cff` | 品牌蓝，暗态提亮 |
| `--accent-ink` | `#2448c4` | `#9dbcff` | 强调上的文字 |
| `--accent-fill` | `#2f63f0` | `#2a5fe0` | 强调填充 |
| `--a1` | `#44cfff` | 同 | 渐变起点（青） |
| `--a2` | `#3b6cff` | 同 | 渐变终点（蓝） |
| `--grad` | `linear-gradient(135deg, var(--a1), var(--a2))` | 同 | 渐变面 |
| `--grad-ink` | `#05070b` | 同 | 渐变上的文字 |
| `--rail` | `rgb(96,120,178)` | `rgb(110,150,255)` | 焦点条/轨道 |
| `--ok` / `--ok-fill` | `#2fae74` / — | `#3ecf8e` / — | 成功 |
| `--bad` / `--bad-fill` | `#e5484d` / `#bf3038` | `#ff6166` / `#b52c35` | 错误 |
| `--warn` | — | — | 警告 |
| `--live` / `--live-fill` | `#a86af4` / `#7540bd` | 同 / `#6d37b5` | **agent/直播态（紫）**，与 accent 蓝区分 |
| `--lane-0…--lane-9` | — | — | 10 条 lane 配色（多会话/多 agent） |
| `--mt` | `var(--accent)` 等 | | 仪表色；另有 `oklch(from var(--ok) l c calc(h + (1 - var(--sf-meter,0)) * 110))` —— **色相随进度旋转** |
| `--pb-tone` | `var(--accent|--ok|--bad|--warn|--t3|--t4)` | | 进度条色调 |

> `--mt` 那行是全篇技巧最高的地方：用 CSS Color 5 的 `oklch(from …)` + 相对色相，让仪表从绿平滑过渡到蓝，不需要定义中间色。

### 2.4 终端视图与 ANSI

| Token | Light | Dark |
|---|---|---|
| `--tv-bg` | `#fcfcfb` | `#0b0b0c` |
| `--tv-fg` | `#1f2126` | `#e4e4e7` |
| `--tv-cur` | `#2b2d33` | `#e4e4e7` |
| `--tv-cur-ink` | `#fcfcfb` | `#0b0b0c` |
| `--tv-sel` | `rgb(from var(--accent) r g b/20%)` | 同（从强调派生） |
| `--tv-hit` | `rgba(245,177,61,.78)` | `rgba(245,177,61,.6)` |
| `--tv-m1/--tv-m2/--tv-m3` | 命中/标记/次要标记（从 `--accent`/`--live` 派生） | 同 |
| `--tv-font` | `var(--mono)` | 同 |

16 色（明 / 暗）：

```
ansi0  #1f2126 / #50525a    ansi8  #80838c / #7a7c85
ansi1  #cf3a3f / #ff6166    ansi9  #e5484d / #ff8a8e
ansi2  #1d8a5a / #3ecf8e    ansi10 #2fae74 / #6fe3b0
ansi3  #a86a00 / #f5b13d    ansi11 #c98a0b / #ffd27a
ansi4  #2f5fe0 / #5b8dff    ansi12 #3d6fff / #8fb6ff
ansi5  #8a4fd8 / #b98cff    ansi13 #a86af4 / #d2b3ff
ansi6  #0f7f93 / #35c7e6    ansi14 #16a3c4 / #7fdcf0
ansi7  #6f727b / #c9cad0    ansi15 #9ea1a8 / #f7f7f8
```

注意 `ansi3`（黄）`#a86a00 → #f5b13d`、`ansi6`（青）`#0f7f93 → #35c7e6`：暗色不是提亮，是**换了一个色相/亮度上更适配暗底的色**。

### 2.5 材质与滤镜

| Token | 值 | 场景 |
|---|---|---|
| `--glass-hi` | `#fff` / `rgba(255,255,255,.05)` | 玻璃 1px 内高光 |
| `--modal-filter` | 暗：`blur(14px) saturate(170%) brightness(0.82)`<br>亮：`blur(14px) saturate(200%) brightness(1.02)` | 模态背板 |
| `--modal-dim` | `rgb(from var(--tn-page) r g b/20%)` / `rgb(0 0 0/30%)` | 模态遮罩 |
| `--modal-dim-filter` | `blur(3px)` / `none` | 模态后景虚化 |
| `--cv-glow` | `none`（可开） | 取色器光晕 |
| 实际声明 | `-webkit-backdrop-filter: blur(24px) saturate(180%)` | 面板玻璃 |

### 2.6 字体、圆角、尺寸

| Token | 值 |
|---|---|
| `--mono` | `'Ioskeley Mono Term', ui-monospace, 'SF Mono', SFMono-Regular, Menlo, monospace` |
| `--sans` | `'Geist', -apple-system, 'SF Pro Text', system-ui, sans-serif` |
| `--hand` | `'Excalifont', 'Bradley Hand', 'Segoe Print', cursive` |
| `--r-card` | `6px` / `12px` |
| `--r-chip` | `6px` |
| `--r-ctl` | `8px` |
| `--r-panel` | `16px` |
| `--ov-r` | `6 / 10 / 16 / 20px`（按 overlay 尺寸分档） |
| `--cell` | `7 / 8 / 10 / 11 / 13px`（密度档） |
| `--cn-fs` | `10px / 12px / var(--sf-fs)`（控制台字号） |
| `--tn-zoom` | 默认 `1`，参与布局：`calc(2px * var(--tn-zoom, 1))` |
| `--ease` / `--out` | `cubic-bezier(0.2,0.7,0.2,1)` / `cubic-bezier(0.16,1,0.3,1)` |

---

## 3. 主题文件 schema（**可复制的核心抽象**）

二进制里内置主题的实际结构是 **`name` + `vars` + 语义键** 三段式：

```json
{
  "name": "dark-catppuccin",
  "vars": {
    "rosewater": "#f5e0dc",
    "flamingo": "#f2cdcd",
    "pink": "#f5c2e7",
    "mauve": "#cba6f7",
    "red": "#f38ba8",
    "maroon": "#eba0ac",
    "peach": "#fab387",
    "yellow": "#f9e2af",
    "green": "#a6e3a1",
    "teal": "#94e2d5",
    "sky": "#89dceb",
    "sapphire": "#74c7ec",
    "blue": "#89b4fa",
    "lavender": "#b4befe",
    "text": "#cdd6f4",
    "subtext1": "#bac2de",
    "subtext0": "#a6adc8",
    "overlay2": "#9399b2",
    "overlay1": "#7f849c",
    "overlay0": "#6c7086",
    "surface2": "#585b70",
    "surface1": "#45475a",
    "surface0": "#313244",
    "base": "#1e1e2e",
    "mantle": "#181825",
    "crust": "#11111b"
  },
  "background": "base",
  "foreground": "text",
  "cardBg": "surface0",
  "selectedBg": "surface1",
  "border": "surface1",
  "borderMuted": "surface0",
  "toolErrorBg": "glass",
  "toolPendingBg": "glass",
  "toolSuccessBg": "glass",
  "userMessageBg": "glass",
  "statusLineBg": "glass",
  "widget": "glass"
}
```

要点（**这是本文档最值得抄的三条设计**）：

1. **`vars` 是原始色板**（Catppuccin 的 26 个命名色），语义键**只引用 var 名**（`"base"`、`"text"`）。换一套 palette 不用重写语义映射。
2. **语义键的值可以是效果关键字而非颜色**：`"glass"` 表示"这里要毛玻璃效果，底色取 `glass` 定义的基色"。二进制里同时存在 `"glass": "#1a1816"` 这样的实体值——**效果引用与颜色值共用一个命名空间**。
3. 语义键集合（观察到的）：`background`、`foreground`、`border`、`borderMuted`、`cardBg`、`selectedBg`、`statusLineBg`、`toolErrorBg`、`toolPendingBg`、`toolSuccessBg`、`userMessageBg`、`widget`、`glass`。这套命名明显是**面向 agent/chat UI 的**（tool 态、user message、status line），不是通用组件库命名。

---

## 4. 内置主题：102 个具名主题

从 `"name": "…"` 提取。【10-31 修正】初版记 111 个，其中 `bare` `ipython` `python` `linear` 为**误报**（分别是 Rust 测试里的 MCP 服务器名与内嵌 Jupyter 源码里的语言名），不是主题；真实主题对象共 **102 个**（每个都含 `vars`/`colors`/`export`/`terminal.ansi` 完整数据，已全量提取验证）：

**基础**：`dark` `light`

**材质/矿物系（16，多为浅色低饱和）**：`alabaster` `amethyst` `anthracite` `basalt` `birch` `graphite` `limestone` `mahogany` `marble` `obsidian` `onyx` `pearl` `porcelain` `quartz` `sandstone` `titanium`

**暗色系（45）**：`dark-abyss` `dark-arctic` `dark-aurora` `dark-catppuccin` `dark-cavern` `dark-celestial` `dark-copper` `dark-cosmos` `dark-cyberpunk` `dark-dracula` `dark-eclipse` `dark-ember` `dark-equinox` `dark-forest` `dark-github` `dark-gruvbox` `dark-lavender` `dark-lunar` `dark-midnight` `dark-monochrome` `dark-monokai` `dark-nebula` `dark-neon-noir` `dark-nord` `dark-ocean` `dark-one` `dark-poimandres` `dark-rainforest` `dark-reef` `dark-retro` `dark-rose-pine` `dark-sakura` `dark-slate` `dark-solarized` `dark-solstice` `dark-starfall` `dark-sunset` `dark-swamp` `dark-synthwave` `dark-taiga` `dark-terminal` `dark-tokyo-night` `dark-tundra` `dark-twilight` `dark-volcanic`

**亮色系（39）**：`light-arctic` `light-aurora-day` `light-canyon` `light-catppuccin` `light-cirrus` `light-coral` `light-cyberpunk` `light-dawn` `light-dunes` `light-eucalyptus` `light-forest` `light-frost` `light-github` `light-glacier` `light-gruvbox` `light-haze` `light-honeycomb` `light-lagoon` `light-lavender` `light-meadow` `light-mint` `light-monochrome` `light-ocean` `light-one` `light-opal` `light-orchard` `light-paper` `light-poimandres` `light-prism` `light-retro` `light-sand` `light-savanna` `light-solarized` `light-soleil` `light-sunset` `light-synthwave` `light-tokyo-night` `light-wetland` `light-zenith`

**观察**：命名规约是 `dark-<preset>` / `light-<preset>`，同一 preset 有成对的明暗版本（catppuccin、gruvbox、github、one、poimandres、retro、solarized、sunset、synthwave、tokyo-night…）。**这套命名本身就是可用性设计**：用户切明暗时能找到"同一个主题的另一个模式"。

---

## 5. 明暗与外观切换

| 机制 | 证据 | 说明 |
|---|---|---|
| `light-dark(a, b)` | 几乎所有颜色 token | 一个 token 内嵌两态；由 `color-scheme` 决定 |
| `color-scheme: light dark` / `dark` / `light` | 3 处显式声明 | 系统级明暗协商 |
| `data-theme='dark'` 162 处 / `'light'` 4 处 | 组件级覆盖 | **只用于微调**（阴影、发光、半透明层），不承载主配色 |
| `ThemePref` 枚举 | `pub theme: ThemePref` | `system / light / dark` 三态，UI 文案：*"Appearance: follow the system, or always light or dark"* |
| `theme_light` / `theme_dark` | `Option<String>` 两个字段 | **明暗各自绑定具名主题**，可不对称（如亮用 `light-paper`、暗用 `dark-cosmos`） |
| 悬停预览 | *"Hover a theme to try it on the whole window"* | 指针移到主题卡片即**整窗实时应用**，移开回滚；有专门的回滚逻辑（变更日志提到 "Appearance getting stuck…" 已修复） |

**切换实现推断**：`data-theme` 属性 + `color-scheme` 双写，`light-dark()` 自动跟随；JS 只需要改一个属性，不必遍历重设 token。

---

## 6. 材质（Material）

> 质感层的完整实现（`backdrop-filter` 全档位、`analytic-lens` 液态玻璃折射、高光/环/阴影配方）见 [`04-glass-material.md`](./04-glass-material.md)。本节只保留与主题 token 耦合的部分。

Rust 侧枚举 `Material`，三值（来自 `///` 注释与自动化接口）：

| 变体 | 注释原文 | 语义 |
|---|---|---|
| `Glass` | *"Ghostty's glass: the same translucent page and panel over the desktop"* | 页面与面板都半透明，透出桌面（**明确对标 Ghostty**） |
| `Clear` | *"The default blur radius (pt) of [`Material::Clear`], a touch under the…"*；`pub blur: u8` | 更轻的模糊 + 默认背景不透明度（%） |
| `Solid` | *"Solid system colors: opaque kit surfaces paint over the material."* | 实色，不使用 blur |

- 自动化接口用词：`style glass|clear|solid`。
- 渲染声明：`backdrop-filter: blur(24px) saturate(180%)`；模态另用 `--modal-filter`（`blur(14px) saturate(170%) brightness(0.82)`）。
- 玻璃高光用一行 `inset 0 1px 0 var(--glass-hi)` 统一实现，而不是给每个卡片写渐变。
- 变更日志提到 *"Glass, blurs and animation cost CPU time"* → 材质被明确定位为**性能开销项**，与动画同级。

---

## 7. 无障碍与降级（**四条媒体查询，全部原文**）

```css
/* 1. 降低动效 */
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: 0s !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0s !important;
  }
}

/* 2. 降低透明度 → 半透明表面退化为实色 */
@media (prefers-reduced-transparency: reduce) {
  :root {
    --page: light-dark(#efefec, #08080a) !important;
    --panel: light-dark(#fbfbfa, #0f0f12) !important;
    --pop-bg: light-dark(#fff, #232327) !important;
  }
}

/* 3. 提高对比度 → 文字与描边全部拉到高对比 */
@media (prefers-contrast: more) {
  :root {
    --t1: light-dark(#000, #fff) !important;
    --t2: light-dark(#303030, #ddd) !important;
    --t3: light-dark(#505050, #bbb) !important;
    --t4: light-dark(#606060, #aaa) !important;
    --l1: light-dark(rgba(0,0,0,.35), rgba(255,255,255,.30)) !important;
    --l2: light-dark(rgba(0,0,0,.45), rgba(255,255,255,.40)) !important;
    --l3: light-dark(rgba(0,0,0,.60), rgba(255,255,255,.55)) !important;
  }
}
```

第 4 条是**业务级**主题修正（不是无障碍）：`Contrast` 枚举 + 注释 *"Automatic contrast correction: programs' text colors that read too…"*、*"On light themes, where TUIs designed for dark backgrounds wash out."*、*"Never: colors as the program sent them."*

→ **终端应用特有需求**：程序发来的 ANSI 颜色在浅色主题上可能"看不清"，主题系统需要一层**自动对比度修正策略**（可选：永不修正 / 仅在浅色主题修正 / 总是修正）。这是通用主题系统里没有的一层，做终端/日志类产品时值得照抄。

---

## 8. 配置字段（Rust schema 观察，`///` 注释来自二进制内嵌文档）

| 字段 | 类型 | 含义 |
|---|---|---|
| `theme` | `ThemePref` | system / light / dark |
| `theme_dark` | `Option<String>` | 暗色使用的主题名 |
| `theme_light` | `Option<String>` | 亮色使用的主题名 |
| `blur` | `u8` | 模糊强度（pt），另有 `Settings::blur` 上限注释 |
| `palette` | `Palette` / `Option<Palette>` | 调色板覆盖（在主题之上再改） |
| `omp_dir` | `String` | 读取 **omp** 的 `config.yml` 主题选择与 `themes/` 目录（`~` 展开） |
| `font_family` / `font_family_bold` / `font_family_bold_italic` | `String` | 等宽族（含粗/粗斜） |
| `font_weight` | `u16` | 字重 |
| `program_icons` | `BTreeMap<String, String>` | 程序→图标覆盖，优先级：plugin `tern.chrome.program_icon` > 命令名 > key > session 自带 |
| `system_title_bar` | `bool` | Linux/Windows：系统画标题栏（否则自绘 CSD） |
| `system_traffic_lights` | `bool` | macOS：系统红绿灯放在标签栏内 |
| `pane_headers` | `PaneHeaders` | 面板头显示策略 |
| `tabs` | `TabOrientation` | 标签栏位置（含左侧竖排 "Arc" 形态） |

**主题文件位置**：`crate::themes::Source::find` —— 说明主题来自多个 source（内置 + 用户目录 + omp 共享目录）。二进制字符串可见 `/themes/`、`themes.json`、`theme.css`。

---

## 9. 落地骨架（可直接搬到自己项目）

### 9.1 CSS 层

```css
:root {
  color-scheme: light dark;

  /* 语义层：一个 token 两种状态 */
  --page:    light-dark(#efefec, #08080a);
  --panel:   light-dark(#fbfbfa, #0f0f12);
  --card:    light-dark(#ffffff, #161619);
  --ink:     light-dark(#1b1c20, #ededed);
  --t2:      light-dark(#55575f, #a1a1a1);
  --accent:  light-dark(#3d6fff, #5a8cff);
  --ok:      light-dark(#2fae74, #3ecf8e);
  --bad:     light-dark(#e5484d, #ff6166);

  /* 派生层：不重复写颜色 */
  --ink2:  rgb(from var(--ink) r g b / 66%);
  --l1:    rgb(from var(--ink) r g b / 6%);
  --sel:   rgb(from var(--accent) r g b / 20%);

  /* 材质层 */
  --glass-hi: light-dark(#fff, rgba(255,255,255,.05));
  --glass-blur: 24px;

  /* 动效 */
  --ease: cubic-bezier(0.2, 0.7, 0.2, 1);
  --out:  cubic-bezier(0.16, 1, 0.3, 1);
}

/* 用户主题接管：只覆盖 --tn-* 这一层 */
[data-theme='custom'] {
  --page: var(--user-page);
  --ink:  var(--user-fg);
}

/* 材质 */
.surface-glass {
  background: color-mix(in oklab, var(--panel) 80%, transparent);
  backdrop-filter: blur(var(--glass-blur)) saturate(180%);
  box-shadow: inset 0 1px 0 var(--glass-hi);
}
```

### 9.2 主题 JSON（推荐格式）

```json
{
  "name": "my-dark",
  "variant": "dark",
  "vars": { "base": "#08080a", "fg": "#ededed", "brand": "#5a8cff" },
  "colors": {
    "page": "base",
    "panel": "base",
    "ink": "fg",
    "accent": "brand",
    "toolErrorBg": "glass",
    "glass": "#111114"
  },
  "material": { "style": "glass", "blur": 24, "backgroundOpacity": 80 }
}
```

渲染时：`colors` 的值若匹配 `vars` 键 → 取色；若为 `glass` → 该处渲染玻璃层并把 `glass` 值作为基色；否则当作 hex。

### 9.3 加载与切换（伪代码）

```ts
type ThemePref = "system" | "light" | "dark";

function applyAppearance(pref: ThemePref, light: string, dark: string) {
  const resolved = pref === "system"
    ? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")
    : pref;
  document.documentElement.dataset.theme = resolved;   // 组件级覆盖用
  document.documentElement.style.colorScheme = resolved; // light-dark() 生效
  loadTheme(resolved === "dark" ? dark : light);        // 明暗各绑一个主题名
}

// 悬停预览：进 = 应用，出 = 回到已提交的主题（不要直接改状态）
let committed = current;
function preview(name: string) { apply(name); }
function endPreview() { apply(committed); }
function commit(name: string) { committed = name; apply(name); }
```

### 9.4 落地顺序建议

1. 先定 **语义 token 名**（page/panel/card/raise/ink/t1–t4/l1–l4/accent/ok/bad/warn），不要先定颜色。
2. 用 `light-dark()` 一次写两态，立刻拿到"系统跟随"。
3. 派生层只用 `rgb(from …)` / `oklch(from …)`，禁止复制粘贴近似色。
4. 材质独立成 `Material`，与主题解耦。
5. 主题文件从第一天就设计成 `vars + 语义引用`，否则 100 套主题会失控。
6. 四条媒体查询（motion / transparency / contrast / color-scheme）在写第一个组件时就加上。

---

## 10. 验收清单（照这个测）

- [ ] 切换 `system → light → dark`，无闪烁、无残留色（重点查半透明层与阴影）。
- [ ] 只覆盖 `--ink`，所有 `--ink2/3/4`、`--l1/2/3/4` 同步变化（派生层生效）。
- [ ] 只覆盖 `--accent`，选中态、焦点条、进度条、ANSI 蓝同步变化。
- [ ] `prefers-reduced-transparency: reduce` 下无毛玻璃、无半透明叠色。
- [ ] `prefers-contrast: more` 下四阶文字与三条描边都达到目标对比。
- [ ] `prefers-reduced-motion: reduce` 下无动画（含 shimmer、扫光）。
- [ ] 用户主题导入后，`--tn-*` 覆盖层生效而内置 `light-dark()` 兜底不回弹。
- [ ] 明暗绑定不同主题名时，两侧 token 互不污染。
- [ ] 缩放（终端字号/`--tn-zoom`）变化后间距、圆角、图标同步。
- [ ] 主题悬停预览反复进出不留脏状态。

---

## 11. 证据与限制

**证据来源**
- 647 条唯一 CSS 变量定义（`assets/theme-token-candidates.txt`，由 `assets/extract-blocks.mjs` 从 `tern.exe` 提取的 6.7 MB 连续文本块中 grep 得到）。
- 111 个主题名与一处完整主题对象（`dark-catppuccin`，含 26 个 `vars`）来自内嵌 JSON 原文。
- `Material` / `ThemePref` / `Contrast` / 配置字段与 `///` 注释来自二进制内嵌的 Rust 文档注释（含 `crate::themes::Source::find` 等路径）。
- 四条媒体查询、`light-dark()`、`rgb(from …)`、`oklch(from …)` 均为样式表原文。
- PE 侧证据见 [`01-binary-and-security.md`](./01-binary-and-security.md)；图标见 `assets/icon-*.png`。

**限制 / 未知**
1. 未运行目标：**实际渲染效果、色差、对比度实测值均未验证**（`prefers-contrast` 的目标对比度未知）。
2. `themes.json` 的完整 schema 未取到（只取到单条主题对象与语义键集合），字段可选性/默认值未知。
3. `Material` 三档的具体默认参数（blur pt、opacity %）只见到注释片段，未取到完整常量。
4. `Palette`（`pub palette: Palette`）结构与覆盖粒度未知。
5. `--tn-*` 覆盖层与内置 `light-dark()` 的**具体优先级链**（哪一层 `!important` 胜出）未逐条验证。
6. `omp` 共享主题的目录布局与 `config.yml` 字段未取证。
7. 111 个主题的实际色值只抽样了 catppuccin 一套；其余主题的 `vars` 未逐一提取。
