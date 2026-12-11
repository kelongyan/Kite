# Tern 磨砂玻璃与材质系统（质感层逆向）

> 目标：`D:\Tern\tern.exe`（Tern 0.1.0，Stencil 出品，SHA-256 `29f1703d…67d6cc`）
> 方法：静态二进制取证（内嵌样式表 + SVG 资源 + Rust `///` 注释），**未运行目标**
> 定位：主题（[`03-theme-system.md`](./03-theme-system.md)）负责"颜色"，本文负责"表面质感"，二者正交
> 关联：[`01-binary-and-security.md`](./01-binary-and-security.md)、[`02-ui-design.md`](./02-ui-design.md)

---

## 1. 结论先行：质感是 6 层叠出来的

Tern 的玻璃不是一个 `backdrop-filter` 完事，而是**固定顺序的 6 层**。这个分层比任何单个参数都重要：

```
L5  特殊折射      analytic-lens(20px, -18px -20px -23px, 2.5px)   ← 液态玻璃才有
L4  外阴影/浮起   box-shadow 0 1px 2px light-dark(16%, 55%)        ← 明暗权重不同
L3  环/描边       box-shadow 0 0 0 1px light-dark(--l1, --l2)      ← 用阴影画边，不占布局
L2  内高光        inset 0 1px 0 var(--glass-hi)                    ← 上沿 1px 反光（128 处）
L1  底材          --panel / --pop-bg（半透明，明暗不同 alpha）      ← 来自主题 token
L0  背板模糊      backdrop-filter: blur(24px) saturate(180%)        ← 定档位，见第 3 节
```

**关键取舍**：L3 用 `box-shadow: 0 0 0 1px` 而不是 `border`，因为 inset/outset 阴影不参与盒模型——玻璃面板里有大量 1px 分割线、1px 焦点环，用 border 会让每层都位移 1px 并触发布局。

---

## 2. 材质枚举（Material）

Rust 侧字段：`pub material: Material`、`pub blur: u8`。`Material::` 出现在 4 处，`///` 注释给出语义：

| 变体 | 注释原文（二进制内嵌） | 实现（观察） |
|---|---|---|
| `Glass` | *"Ghostty's glass: the same translucent page and panel over the desktop"* | `backdrop-filter: blur(24px) saturate(180%)` + 半透明 `--page/--panel` |
| `Liquid` | *"Liquid Glass: translucent page and panel over the window's…"*；变更日志 *"Liquid Glass and Solid windows drag smoothly"* | `analytic-lens(...) saturate(1.3) brightness(0.9x)`（第 4 节） |
| `Clear` | *"The default blur radius (pt) of [`Material::Clear`], a touch under the…"* | 较小 blur + 默认背景不透明度（"How much of the terminal's background covers the desktop through…"） |
| `Solid` | *"Solid system colors: opaque kit surfaces paint over the material."* | 无 `backdrop-filter`（`none !important` 9 处） |

另有 *"Every material, in the picker's order."* → 材质在 UI 里是有序选择器；自动化接口用词 `style glass|clear|solid`。

> 注意 `Liquid` 与 `Glass` 的差别不是模糊强度，而是**是否做折射位移**。这是 Apple Liquid Glass 与普通磨砂的分界线。

---

## 3. `backdrop-filter` 全档位（原文计数）

| 值 | 出现 | 场景（推断） |
|---|---|---|
| `blur(24px) saturate(180%)` | **62** | 主力：侧栏/面板/弹层 |
| `none` | 34（+9 `!important`） | 实色材质 / 降级 |
| `var(--modal-filter)` | 18 | 模态背板（明暗两套，见第 7 节） |
| `var(--modal-dim-filter)` | 17 | 模态后景虚化 |
| `blur(32px) saturate(190%)` | 3 | 最大浮层 |
| `blur(28px) saturate(185%)` | 3 | 大浮层 |
| `var(--ov-frost)` | 2 | overlay 磨砂，token = `blur(14px)` 或 `none` |
| `blur(16px) saturate(160%)` | 2 | 小浮层/工具条 |
| `analytic-lens(…) blur(4px) saturate(180%)` | 2 | 液态玻璃（第 4 节） |
| `blur(3px)` | 1 | 极轻遮罩 |

**设计规律**：模糊半径与饱和提升**成对递增**（16/160 → 24/180 → 28/185 → 32/190），饱和度永远 +16 到 +20 点。不是随手写 `blur(20px)`。

---

## 4. 私有滤镜函数（这是全文最重要的发现）

样式表里出现三个**标准 CSS 不存在**的滤镜函数——说明自绘引擎在 `filter` / `backdrop-filter` 之外扩展了函数：

### 4.1 `analytic-lens(半径, 位移三值, 边缘)` —— 液态玻璃折射

三档实测值：

```css
/* 小 */
backdrop-filter: analytic-lens(10px,  -8px  -9px -11px, 1.5px) saturate(1.3) brightness(0.92);
/* 中 */
backdrop-filter: analytic-lens(14px, -12px -14px -16px, 2px)   saturate(1.3) brightness(0.9);
/* 大 */
backdrop-filter: analytic-lens(20px, -18px -20px -23px, 2.5px) saturate(1.3) brightness(0.92);
```

参数解读（**推断**，基于参数形态与 Apple Liquid Glass 的公开实现思路）：

| 位置 | 含义 |
|---|---|
| 第 1 参数 `10/14/20px` | 透镜半径（面板圆角/边缘厚度） |
| 第 2 参数 `-8 -9 -11` 三值 | 边缘三段的**采样位移向量**（沿 x/y/z 或三条边的折射偏移），值随半径等比放大（-8:-9:-11 ≈ -12:-14:-16 ≈ -18:-20:-23） |
| 第 3 参数 `1.5/2/2.5px` | 边缘带宽/法线过渡长度（specular 带宽度） |
| 外挂 `saturate(1.3) brightness(0.9x)` | 折射后的颜色校正：提饱和 30%、压暗 8–10% |

**趋势**：半径 ↑、位移 ↑、边缘带 ↑、brightness 略回升（0.92→0.90→0.92）——即大面板不要压得太暗。

### 4.2 `ripple(中心 x y, 偏移, ?, ?, 时长)` —— 点击波纹

```css
filter: ripple(var(--tn-rx) var(--tn-ry), 0px, 22, 3.5, 620);
filter: ripple(var(--tn-rx) var(--tn-ry), 0px, 30, 5,   480);
filter: ripple(var(--tn-rx) var(--tn-ry), 3px, 30, 5,   480);
filter: ripple(var(--tn-rx) var(--tn-ry), 4px, 22, 3.5, 620);
```

- 中心来自 `--tn-rx` / `--tn-ry`（点击点坐标，运行时注入）。
- 后三个参数成对出现：`(22, 3.5, 620)` 与 `(30, 5, 480)` → 推断为「影响半径 px、强度、时长 ms」。
- 有静默态（0px / 3px / 4px 偏移）→ 波纹起始偏移。

### 4.3 `monochrome(currentColor 1 1px)` —— 单色化

```css
filter: monochrome(currentColor 1 1px);
```

配合 `crate::view::monochrome` 路径与 `--lc`（lane color）出现 → 推断用于**单色主题/去色模式**（终端里把彩色输出压成单色，同时保留字形形状强度）。参数 `(颜色, 强度, 阈值?)`。

> 这三条是 `filter` 属性上的函数，**不是** `backdrop-filter` 独有；`ripple` 出现在 `filter:` 上说明它作用于元素自身像素（点击反馈层），而 `analytic-lens` 出现在 `backdrop-filter:` 上说明它作用于背景。

---

## 5. 高光与描边（只用两招，但量很大）

### 5.1 顶部内高光：`--glass-hi`

```css
box-shadow: inset 0 1px 0 var(--glass-hi);   /* 128 处；`--glass-hi` 共 136 处引用 */
```

- `--glass-hi`: 亮色 `#fff`，暗色 `rgba(255,255,255,.05)`。
- 亮色用纯白 1px 模拟"上沿受光"，暗色用 5% 白——**暗色不能给纯白高光**，否则边缘会出现脏灰。
- 这条与模糊是**解耦的**：Solid 材质可以保留内高光（"opaque kit surfaces paint over the material"）。

### 5.2 方向性 1px 边（用阴影画线）

```css
box-shadow: inset 0 -1px 0 var(--l1);    /* 底边 */
box-shadow: inset -1px 0 0 var(--l1);    /* 左边 */
box-shadow: -1px -1px 0 var(--l1);       /* 外扩 1px 左上 */
box-shadow: 0 -1px 0 var(--l2);
```

→ 分割线/描边全部走 `inset` 阴影，写一次不占位。这是该 UI 布局稳定的原因之一。

### 5.3 环（ring）—— 焦点与选中

```css
box-shadow: 0 0 0 1px light-dark(var(--l1), var(--l2));   /* 常态 hairline */
box-shadow: 0 0 0 1.5px rgb(from var(--accent) r g b/55%);  /* 强调 */
box-shadow: 0 0 0 3px color-mix(in srgb, var(--live) 18%, transparent);  /* 焦点光晕（18/20/22%） */
box-shadow: 0 0 0 6px color-mix(in srgb, var(--bad) 5%, transparent);    /* 错误柔光 */
box-shadow: 0 0 0 10px rgb(from var(--accent) r g b/2%);                 /* 超大柔光 */
```

**规律**：环宽 1 / 1.5 / 3 / 6 / 10px 对应不透明度 100% / 55% / 18–22% / 5% / 2%——宽度越大越淡，保持视觉能量守恒。

### 5.4 顶部 sheen 渐变

```css
background: linear-gradient(180deg, rgba(255,255,255,.95), var(--l1) 140px, var(--l1));
```

浮层顶部 140px 内从 95% 白渐到描边色 → **"纸/玻璃上沿发亮"**。另有 36px 版本（小浮层）。

---

## 6. 阴影与浮起

| 值 | 用途 |
|---|---|
| `box-shadow: 0 1px 2px light-dark(rgb(0 0 0/16%), rgb(0 0 0/55%))` | 常态浮起：**暗色阴影重 3.4 倍**（暗底需要更强分离） |
| `box-shadow: 0 1px 3px rgba(0,0,0,.22)` / `.6` | 更明显的卡片 |
| `filter: drop-shadow(0 6px 18px rgba(0,0,0,.14)) drop-shadow(0 1px 2px rgba(0,0,0,.2))` | 双层投影：近距离小阴影给"贴合感"，远距离大阴影给"高度" |
| `filter: drop-shadow(0 1px 0 var(--pk-lift))` | picker 的 1px 抬升线 |
| `filter: drop-shadow(0 0 6px rgb(from var(--accent) r g b/55%))` | 发光（强调元素） |

**要点**：`drop-shadow` 用于**矢量/带 alpha 的图形**（图标、播放器控件），`box-shadow` 用于矩形面板。混用会重复投资源。

---

## 7. 遮罩、虚化与降级

| Token | 亮 | 暗 |
|---|---|---|
| `--modal-filter` | `blur(14px) saturate(200%) brightness(1.02)` | `blur(14px) saturate(170%) brightness(0.82)` |
| `--modal-dim` | `rgb(from var(--tn-page) r g b/20%)` | `rgb(0 0 0/30%)` |
| `--modal-dim-filter` | `blur(3px)` 或 `none` | 同 |
| `--ov-frost` | `blur(14px)` 或 `none` | 同 |

**明暗处理方式相反**：亮色要 `brightness(1.02)`（提亮，避免灰雾），暗色要 `brightness(0.82)`（压暗，避免背景抢戏）。饱和度也是 200% vs 170%——亮色需要更饱和才不像"脏玻璃"。

降级路径：
```css
backdrop-filter: none !important;   /* 9 处，Solid 材质 / 不支持时 */
@media (prefers-reduced-transparency: reduce) {
  :root { --page: light-dark(#efefec,#08080a) !important; --panel: … ; --pop-bg: … ; }
}
```
→ **降级是"换 token"而不是"加 class"**：token 一变，所有消费它的玻璃层自动变实色。

---

## 8. 叠加与混合

| 手法 | 原文 | 作用 |
|---|---|---|
| `color-mix(in srgb, var(--live) 18%, transparent)` | 多处 | 从语义色生成柔光（比写 rgba 更"跟主题走"） |
| `linear-gradient(rgba(255,255,255,.018), rgba(255,255,255,.018)), var(--sp-panel)` | 面板 | **1.8% 白叠加**做极轻提亮（不是改 token，而是叠一层） |
| `linear-gradient(rgba(255,255,255,.09), rgba(255,255,255,.09))` | 同上，更强 | 悬停/激活态的提亮 |
| `linear-gradient(rgba(255,255,255,.55), rgba(255,255,255,.55)), var(--sp-panel)` | 亮色高亮 | 亮色底上的"白雾" |
| `mix-blend-mode: multiply` | SVG 内部 | 插画阴影 |
| `background-blend-mode` | 未见 | — |

**思路**：表面质感优先用「叠一层低 alpha 白/黑」而不是"再造一个 token"。所以变量总数没有爆炸。

---

## 9. 另一层：内嵌 SVG 插画的"边缘光 + 中心光"

UI 面板之外，图标/装饰插画用了自己的光感方案（68 次引用）：

```svg
<linearGradient id="rim">…</linearGradient>            <!-- 边缘光 -->
<radialGradient id="light">
  <stop offset="0" stop-color="#fff" stop-opacity=".11"/>
  <stop offset="1" stop-color="#fff" stop-opacity="0"/>
</radialGradient>                                       <!-- 中心柔光 -->
```

用法：
```svg
<path stroke="url(#rim)" stroke-width=".7"/>    <!-- 细描边：图标轮廓反光 -->
<path stroke="url(#rim)" stroke-width="30"/>    <!-- 粗描边：大范围柔光边 -->
<rect fill="url(#light)"/>                      <!-- 径向光斑 -->
```

另有 Figma 导出的高斯模糊：`feGaussianBlur stdDeviation="17.9054" / 29.7694 / 19.5544`（`effect1_foregroundBlur_4703_…` 命名），以及 `url(#ink)`、`url(#heat)`、`url(#gold)`、`url(#shell)`、`url(#wall)` 等一次性渐变。

> 这一层与主题无关（SVG 内固化颜色），属于**图标资产**，主题切换不会改变它。做设计系统时要把"资产质感"和"界面质感"分开管理，否则主题一换图标就突兀。

---

## 10. 主题 × 材质如何协作（正交点）

```css
/* 主题给"基色"，材质给"alpha" */
--page:  rgb(from var(--tn-page)  r g b / var(--tn-page-a));
--panel: rgb(from var(--tv-bg)    r g b / var(--tn-panel-a));

/* 默认（内置主题）直接写死 alpha：80% / 60% */
--panel: light-dark(rgba(251,251,250,.8), rgba(0,0,0,.6));
--pop-bg: light-dark(rgba(255,255,255,.82), rgba(35,35,39,.98));
```

- `--tn-page-a` / `--tn-panel-a` 是**运行时注入的 alpha token**（`rgb(from … / var(--tn-page-a))`），说明材质设置会改写 alpha 而不改基色。
- 未在样式表中找到这两个 token 的字面定义 → **推断由 JS/配置写入**（对应 `Settings` 里的透明度项）。
- 因此灰阶链路是：`用户主题基色` → `材质 alpha` → `rgb(from …)` 合成 → `backdrop-filter` → `inset 高光`。

---

## 11. 性能与实测证据

| 证据 | 含义 |
|---|---|
| 变更日志 *"Glass, blurs and animation cost CPU time. On Linux, install Mesa's Vulkan driver…"* | 玻璃被明确定位为**性能开销项**，与动画同级 |
| *"Liquid Glass and Solid windows drag smoothly"* | 曾是问题（窗口拖动掉帧），说明 `analytic-lens` 比 `blur` 更贵 |
| *"Fixed picker meters replaying their fill animation on every update"* | 浮层内动画有专门优化 |
| blur 档位与尺寸挂钩（16/24/28/32） | 小面板不用大模糊——分级控制 GPU 成本 |
| `backdrop-filter: none !important` ×9 | 存在"关掉模糊"的开关（材质=Solid，或平台不支持） |

---

## 12. 可落地配方

### A. 磨砂面板（Ghostty 风，最稳）

```css
.panel {
  background: color-mix(in oklab, var(--panel) 80%, transparent);
  backdrop-filter: blur(24px) saturate(180%);
  -webkit-backdrop-filter: blur(24px) saturate(180%);
  border-radius: 16px;
  box-shadow:
    inset 0 1px 0 var(--glass-hi),          /* 上沿高光 */
    0 0 0 1px rgb(from var(--ink) r g b / 9%), /* hairline 环 */
    0 1px 2px light-dark(rgb(0 0 0 / 16%), rgb(0 0 0 / 55%));
}
```

### B. 液态玻璃（标准 CSS 近似）

私有 `analytic-lens` 无法直接复用，用 SVG displacement map 近似（Chrome/Safari 支持 `backdrop-filter: url(#…)` 的浏览器有限，生产环境建议直接降级为 A）：

```html
<svg width="0" height="0">
  <filter id="lens" x="-20%" y="-20%" width="140%" height="140%">
    <feImage href="#rim-gradient" result="rim"/>
    <feDisplacementMap in="SourceGraphic" in2="rim" scale="18"
                       xChannelSelector="R" yChannelSelector="G"/>
  </filter>
</svg>
```
```css
.lens {
  backdrop-filter: url(#lens) blur(4px) saturate(180%) brightness(0.92);
}
```

> 若要真正复刻 Tern 的效果，需要引擎级支持（在合成阶段对背景做按法线的采样位移），CSS 层面只能近似。

### C. 实色降级

```css
@media (prefers-reduced-transparency: reduce) {
  :root { --page: #efefec; --panel: #fbfbfa; --pop-bg: #fff; }
  .panel { backdrop-filter: none; background: var(--panel); }
}
```

---

## 13. 验收清单

- [ ] Solid 材质下无任何 `backdrop-filter` 残留（含 `--modal-filter`）。
- [ ] `prefers-reduced-transparency: reduce` 时面板不透出桌面、无叠色发灰。
- [ ] 暗色下内高光不是纯白（用 5% 白），否则边缘发脏。
- [ ] hairline 环用 `box-shadow: 0 0 0 1px` 而非 `border`，布局零位移。
- [ ] 大浮层与小浮层的 blur/饱和度成对递增，不出现"小面板大模糊"。
- [ ] 焦点环宽度与不透明度反向（1px/100% ↔ 10px/2%）。
- [ ] 模态在明暗下用不同 `brightness`（1.02 / 0.82）。
- [ ] 主题只改基色时，玻璃整体色相跟随（因为 alpha 与合成走 `rgb(from …)`）。
- [ ] Liquid 材质在窗口拖动/缩放时无掉帧；否则退回 Glass。
- [ ] 图标/插画的 SVG 光感不随主题变化（资产与界面质感分离）。

---

## 14. 证据与未知

**证据**
- 全部数值为内嵌样式表原文；计数来自 `blocks.txt`（`assets/extract-blocks.mjs` 提取，6.7 MB）。
- `Material` 四档语义来自二进制内嵌 Rust `///` 注释（含 *"Ghostty's glass"*、*"Liquid Glass"*、*"Solid system colors"*）。
- `analytic-lens` / `ripple` / `monochrome` 为样式表原文函数，非标准 CSS。
- SVG 光感来自内嵌 SVG 资产（`radialGradient id="light"`、`stroke="url(#rim)"`）。

**未知 / 限制**
1. `analytic-lens` 三个参数的**精确语义**是推断（按参数形态与 Liquid Glass 公开思路）；引擎实现不可见。
2. `ripple` 后三个参数（22/3.5/620 vs 30/5/480）的字段含义未确认。
3. `monochrome()` 的完整参数语义未知。
4. `--tn-page-a` / `--tn-panel-a` 的字面定义未取到（推断由配置写入）。
5. `Material::Clear` 的默认 blur 值、背景不透明度百分比只见到注释片段，未取到常量。
6. 未实测性能：`analytic-lens` 与 `blur(24px)` 的相对开销、掉帧阈值均未知。
7. 各档 `backdrop-filter` 与具体组件的对应关系是推断（按数值分组，未逐一追踪选择器）。
