# Kite 磨砂玻璃材质方案书

> 依据：[tern-reverse/04-glass-material.md](./tern-reverse/04-glass-material.md)（Tern 材质系统逆向报告）
> 定位：方案书，不是一比一复刻。取 Tern 的分层思想与参数规律，适配 Kite 的 Tauri 2 + WebView2 技术栈与现有 UI 结构。
> 状态：**已整体回退（2026-11-01，龙哥决定）**。阶段 0-2 曾实施并实机调优，实机诊断发现 WebView2 透明合成的两处硬限制（WebGL canvas 变不透明黑板、backdrop-filter 按 A=0 失效，见 §11.7），Windows 收敛为「浮层磨砂」后龙哥仍决定放弃该功能，全部代码已回退到玻璃落地前。本方案书与 [tern-reverse/](./tern-reverse/) 逆向报告作为研究记录保留：若未来 WebView2 修复透明合成（或做 macOS vibrancy），本文的分层设计、参数实测值与平台结论可直接复用。

## 1. 目标与范围

给 Kite 增加一个可开关的「磨砂玻璃」材质：

- 设置界面提供明确开关（实色 / 磨砂二选一），默认实色，用户手动开启。
- 开启后：应用内浮层（命令面板、菜单、弹层、对话框）呈现磨砂质感；在平台支持时，窗口背后的桌面也透出并被模糊。
- 关闭后必须与今天的效果完全一致（零回归）。
- 明确不做：Tern 的 Liquid 档（`analytic-lens` 私有折射滤镜）。标准 CSS 只能用 SVG displacement map 近似，成本高、还原度低，性价比差。未来有需要再立项。
- 明确不做：`ripple` 点击波纹（Tern 私有滤镜，且 Kite 动效契约禁止新增循环动画之外的复杂像素动画）。

## 2. 核心设计决策（与 Tern 的差异）

| 决策 | Tern 的做法 | Kite 的做法 | 理由 |
|---|---|---|---|
| 材质档位 | Glass / Liquid / Clear / Solid 四档 | Solid / Glass 两档 | 四档里 Liquid 无法忠实复刻，Clear 与 Glass 差异细微；两档清晰、好解释、好验收 |
| 折射 | 引擎级 `analytic-lens` | 不做 | 见上 |
| 桌面透出 | 自绘引擎内置 | Tauri `set_effects`（Windows Acrylic） | WebView2 的 `backdrop-filter` 只能模糊窗口内内容，透出桌面必须走系统合成器 |
| 降级 | `prefers-reduced-transparency` 换 token | 同样换 token，另加平台不支持时自动只保留浮层玻璃 | 平台差异是 Kite 特有的 |
| 终端表面 | 半透明页面直接透出桌面 | 同样做，但放在第二阶段并带性能开关 | xterm `allowTransparency` + WebGL 渲染器有额外开销，必须实测后决定默认行为 |

分层思想照搬 Tern（这是逆向报告里最值钱的结论）：玻璃不是一层 `backdrop-filter`，而是固定顺序的多层叠加：

```
L4  外阴影        现有 shadow 体系沿用
L3  hairline 环   box-shadow: 0 0 0 1px（不引入，浮层已有 border；仅新增玻璃态环色）
L2  内高光        inset 0 1px 0 var(--glass-hi)
L1  底材          现有 --background / --popover，玻璃态改 alpha
L0  背板模糊      backdrop-filter: blur + saturate
```

## 3. 总体架构

玻璃由两层独立机制组成，一个总开关同时控制：

1. **浮层玻璃（全平台）**：纯前端。对重叠于终端之上的表面施加 `backdrop-filter` 与半透明底色。WebView2 即 Chromium，`backdrop-filter` 原生支持，无兼容问题。
2. **桌面透出（按平台）**：Rust 侧调用 Tauri 2 的 `Window::set_effects`（2.0 起可用，本项目 2.12.5 已包含）。Windows 用 Acrylic（真实模糊桌面内容，Win10 1903+ 可用）；macOS 与 Linux 见第 7 节平台矩阵。

两层都关闭 = Solid，与现状逐像素一致。

## 4. Token 设计（globals.css）

原则：**默认 `:root` 一字不动**，全部玻璃值挂在 `html[data-material="glass"]` 选择器下。Solid 是当前值，玻璃态是增量覆盖。主题引擎 `applyTheme` 继续只管色相，材质只管 alpha，二者正交（逆向报告第 10 节的结论直接沿用）。

新增 token（初始值，实机调优后回写）：

```css
:root {
  /* 浮层玻璃参数：blur 档位成对递增的规律照搬 Tern（16/160、24/180、28/185） */
  --glass-blur-sm: blur(16px) saturate(160%);   /* 小浮层：tooltip、select */
  --glass-blur-md: blur(24px) saturate(180%);   /* 主力：菜单、popover、对话框 */
  --glass-blur-lg: blur(28px) saturate(185%);   /* 大浮层：命令面板 */
  --glass-hi: rgba(255, 255, 255, 0.05);        /* 内高光，暗色只能给 5% 白 */
  --glass-dim: rgb(0 0 0 / 30%);                /* 浮层后的压暗层 */
}

:root[data-material="glass"] {
  /* 页面与浮层底材 alpha。亮色不透一些（防灰雾），暗色透一些（玻璃感） */
  --background: oklch(from var(--background-base) l c h / 0.86);   /* light */
  --popover: oklch(from var(--popover-base) l c h / 0.88);
}

.dark[data-material="glass"],
[data-material="glass"].dark {
  --background: oklch(from var(--background-base) l c h / 0.72);
  --popover: oklch(from var(--popover-base) l c h / 0.8);
  --glass-hi: rgba(255, 255, 255, 0.05);
  --glass-dim: rgb(0 0 0 / 30%);
}
```

具体实现时以「base 色不动、派生 alpha」为准，避免亮暗两套字面值漂移；如果 `oklch(from ...)` 相对语法在 WebView2 有坑，退化为 `color-mix(in oklab, var(--background-base) 86%, transparent)`（逆向报告第 8 节的结论：叠层优先于再造 token）。

覆盖点（唯一需要逐个动的地方，清单固定，禁止扩散）：

| 表面 | 文件 | 处理 |
|---|---|---|
| 命令面板 | `src/modules/command-palette/CommandPalette.tsx` | `--glass-blur-lg` + popover alpha + 内高光 |
| 右键菜单 / popover / tooltip / select | `src/components/ui/`（popOver 类） | `--glass-blur-md` / `-sm` |
| 对话框 / alert | dialog 组件（`.kite-dialog-motion` 已有） | `--glass-blur-md` |
| 浮层遮罩 scrim | `.kite-overlay-motion` | `--glass-dim` + `blur(3px)` |
| 标签切换 HUD / toast | 对应模块 | `--glass-blur-md` |
| 自绘边框模式根容器 | globals.css `data-chrome="borderless"` 的 `#root` 背景 | 玻璃态改用带 alpha 的 `--background`（桌面透出的前提） |

**禁区**：xterm 画布、窗格几何、滚动条，一律不加 filter；禁区内清单与动效契约的措辞保持一致。

## 5. 前端改动点

### 5.1 偏好存储（`src/modules/settings/store.ts`）

- `Preferences` 新增 `material: "solid" | "glass"`，key `material`，默认 `"solid"`。用字符串枚举而非 boolean，给未来可能的第三档留位。
- 新增 `coerceMaterial()`（白名单校验，非法值回退 solid）与 `setMaterial()`，模式照抄 `coerceTerminalLinkActivation` / `setTerminalLinkActivation`。
- `onPreferencesChange` 的 key 映射表加一条。
- **不需要** bump `SETTINGS_VERSION`：新增 key 是向后兼容的（`get() ?? default`），现有迁移纪律只对改写存量值的场景生效。

### 5.2 材质应用（`src/modules/theme/`）

新增 `applyMaterial(material)`（放 theme 模块，与 `applyTheme` 相邻）：

- 写 `html[data-material]` 属性。
- 主窗口额外 `invoke("set_window_material", { enabled })`。
- 由 `usePreferencesStore.init()` 在启动时调用，`onPreferencesChange` 回调里对 `material` 键再次调用。
- 设置窗口（独立 webview）读同一份偏好，天然拿到同一属性；桌面透出由 Rust 命令遍历**全部** webview 窗口统一施加，两个窗口不会不同步。

## 6. Rust 后端改动（`src-tauri/`）

### 6.1 新命令 `set_window_material`

```rust
#[tauri::command]
fn set_window_material(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    for (_, window) in app.webview_windows() {
        if enabled {
            window.set_effects(EffectsBuilder::new().effect(Effect::Acrylic).build())
        } else {
            window.set_effects(())
        }
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}
```

要点：

- 遍历 `app.webview_windows()` 而不是只处理调用方窗口，保证主窗口和设置窗口同步（`PtyState` 一节「app 级状态要显式管理」的同款纪律）。
- 命令注册进 `lib.rs` 的 `invoke_handler`。`tauri.conf.json` 开着 `removeUnusedCommands: true`，但应用级命令只要 `build.rs` 没配 `app_manifest` 就不受影响（RULE.md 已确认），不要顺手加 `app_manifest`。
- 不需要新 capability 授权之外的配置；无需新增依赖（`set_effects` 在 tauri 本体内）。

### 6.2 启动时直读偏好

与 `restoreWindowState` 同一模式：`setup` 前直接解析 `kite-settings.json` 读 `material` 键，Glass 则在窗口 builder 上挂 `windowEffects: acrylic`。避免「先实色一闪再变玻璃」的白闪。解析失败一律按 solid 处理（用户 store 是外部文件，不信任它的形状）。

## 7. 平台矩阵与降级

| 平台 | 浮层玻璃 | 桌面透出 | 说明 |
|---|---|---|---|
| Windows 10 1903+ / Win11 | 有 | 圆角缺口结霜 | 页面与终端保持实色（§11.7 的 WebView2 限制），DWM Acrylic 只透出 `#root` 圆角外的少量缺口，随亮暗主题同步 |
| Windows 10 1809 及更早 | 有 | 无（自动） | 能力探测返回真实结果（直调 window-vibrancy），不支持时设置页提示「仅浮层磨砂」 |
| macOS | 有 | 暂缓 | 需要 `macOSPrivateApi` 与 vibrancy 材质选型，本机无验证手段，列为后续阶段；届时效果以 CI + 用户实机为准 |
| Linux | 有 | 无（自动） | Wayland/X11 无统一的窗口级模糊协议，Tauri 不暴露 KDE blur；桌面透出做不了就静默不做 |

降级规则汇总：

1. `prefers-reduced-transparency: reduce` 时，前端直接回写 `data-material="solid"`（media query 换 token 兜底 + JS 显式处理双保险），设置页开关旁提示「系统降低了透明度」。
2. 平台不支持桌面透出：浮层玻璃照常生效，设置页提示「当前系统不支持桌面透视，仅浮层磨砂」。
3. 用户随时一键回 Solid，状态在 `onPreferencesChange` 事件里跨窗口同步。

## 8. 设置界面 UI 设计

位置：`src/settings/sections/GeneralSection.tsx` 的「外观」组（缩放、主题附近），新增一行 `SettingRow`：

- 标题：`界面材质`（i18n key 加在 `src/modules/i18n/messages/zh-CN.ts` 的 general 段）。
- 控件：`Select`，两个选项 `实色` / `磨砂玻璃`。与该页现有控件（字体、字号）保持同构，不引入新组件形态；控件宽度 `h-7 w-36 text-[12px]` 对齐现有行。
- 辅助文案（`SettingRow` 的 description 槽）：一句动态提示，按优先级显示：
  1. 磨砂开启且平台不支持透出：「已启用浮层磨砂；当前系统不支持桌面透视」。
  2. 系统要求降低透明度：「系统已要求降低透明度，磨砂效果被关闭」。
  3. 默认：「浮层与窗口呈现磨砂质感，可能有额外性能开销」。
- 无障碍：控件用原生 `Select`（Radix），键盘可达；提示文案进 i18n，不只靠颜色传达状态。
- 不做实时预览、不做强度滑杆：两档 + 一个开关已经覆盖需求，参数调优靠我们实机定稿，不暴露给用户。

## 9. 实施阶段

每个阶段独立可验证、可交付；按 RULE.md，每轮改动验证通过后默认「编译打包」收尾。

### 阶段 0：Token 地基（纯 CSS，无行为变化）

- globals.css 增加第 4 节 token 与 `[data-material="glass"]` 覆盖块。
- 新增快照测试锁死：solid 态下 `--background` / `--popover` 的计算值与改动前一致。
- 验证：`pnpm test`、Playwright 起界面确认零视觉差异。

### 阶段 1：浮层玻璃 + 设置开关（全平台可用）

- store、applyMaterial、GeneralSection 开关、i18n（第 5、8 节）。
- 覆盖点逐个挂 `--glass-blur-*`。
- 验证：`pnpm lint && pnpm check-types && pnpm test`；Playwright + `work/mock-tauri.js` 验证开关往返、`data-material` 属性切换、命令面板/菜单磨砂；store 测试补 coerce 与默认值用例。
- 此阶段结束就是一个完整可交付的「浮层磨砂」。

### 阶段 2：桌面透出（Windows）

- Rust `set_window_material` 命令 + 启动直读（第 6 节）。
- `data-chrome="borderless"` 根容器背景改 alpha；xterm 侧 `allowTransparency: true` + `theme.background` 带 alpha，渲染路径重点实测 WebGL 渲染器（含 glyph atlas 与 CJK 回退字体在透明下的表现，architecture.md 已知坑点）。
- 平台探测与自动降级（第 7 节）。
- 验证：Rust `cargo nextest run --locked` + `clippy -D warnings`；**必须真机跑安装包**验证 Acrylic（Playwright 验证不了系统合成器），重点看拖动/缩放掉帧、白闪、多窗口同步。
- 若 WebGL 透明渲染开销不可接受：回退为「终端区域保持实色、仅 chrome 区域透出」，桌面透出降档交付，不硬上。

### 阶段 3：打磨与文档

- 内高光、hairline 环、暗色 brightness 压暗等细节按逆向报告第 5、7 节配方逐项过验收清单（第 10 节）。
- 同步文档：`docs/architecture.md`（新增 Material 小节）、`CLAUDE.md`、`tern-reverse/status.md`、本方案的初始参数回写实测值。
- macOS 透出另行立项。

## 10. 验收清单

- [ ] Solid 档下：任何元素无 `backdrop-filter`、`--background`/`--popover` 计算值与改动前一致（快照测试锁定）。
- [ ] Glass 档下：命令面板、右键菜单、对话框、tooltip 均呈磨砂；tooltip 用小档 blur，不出现「小浮层大模糊」。
- [ ] 暗色模式下浮层上沿内高光是 5% 白，不是纯白。
- [ ] 开关在设置窗口切换，主窗口与设置窗口同时生效（跨窗口 `kite://prefs-changed` 事件链路）。
- [ ] `prefers-reduced-transparency: reduce` 系统下自动回 Solid，设置页有提示。
- [ ] Windows 不支持 Acrylic 的版本上不报错、不黑窗，静默降级为浮层玻璃。
- [ ] 切换材质不产生动画（静态属性切换），不触碰 xterm 画布与窗格几何；`motionContract.test.ts` 通过。
- [ ] 启动时玻璃态无白闪（启动直读生效）。
- [ ] 阶段 2：拖动/缩放窗口掉帧可接受；xterm 文本在透明背景上可读性正常，选区/光标/下划线渲染无异常。
- [ ] 多窗口（主窗口 + 设置窗口 + Quake 窗口）材质一致。
- [ ] 新命令未破坏 `removeUnusedCommands` 行为，`knip` 无新增未用导出。

## 11. 风险与未知

1. **Acrylic 拖动性能**：Tauri 官方明确标注 Win10 1903+ / Win11 上拖动与缩放性能差。缓解：默认 Solid；若用户反馈强烈，评估 Win11 换 Mica（更省但只取壁纸色调，不是真模糊）作为第三选项。
2. **xterm WebGL 透明渲染（已实测为硬限制）**：WebView2 透明合成下 WebGL canvas 恒为不透明黑板——context 即使在创建时就带 `alpha: true` 也一样（桌面 Chrome 渲染同一页面正常，DOM 渲染器正常）。终端透明已整体停用，开关收敛在 `rendererPool.ts` 的 `isTerminalGlassActive()`（恒 false + 注释），运行时修复后改这一处即可恢复；allowTransparency 翻转时重建 WebGL 渲染器的机制已就位。
3. **白闪**：运行时 `set_effects` 晚于窗口显示会闪一下实色；已用启动直读规避，但需真机确认 Tauri issue #12854 提到的 visibility 时序问题。
4. **`oklch(from ...)` 相对色彩语法**：WebView2 (Chromium 119+) 支持，但与 Tailwind v4 的 token 链路组合未验证；备选 `color-mix` 已写入第 4 节。
5. **`set_effects` 的 Acrylic tint**：`WindowEffectsConfig.color` 在 Windows 上对 Acrylic 的着色行为文档含糊，先不传 tint，用前端 alpha 层控制色调。
6. **Quake 下拉窗**：若它复用同一 builder，玻璃会跟着生效；行为可接受，但阶段 2 真机验收要包含它。
7. **WebView2 透明合成链路限制（2026-11-01 实机诊断，build 156.0.4314.50 / Win11 26300）**：
   - **WebGL canvas 黑屏**：见风险 2。测量依据：终端中心像素 `(0,0,0)`，同页面在桌面 Chrome 的 canvas 读回为 `rgba(0,0,0,0)`。
   - **backdrop-filter 失效**：WebView2 背景色 A=0 时页面级 `backdrop-filter` 不工作，微软回复 by design（[WebView2Feedback#4945](https://github.com/MicrosoftEdge/WebView2Feedback/issues/4945)）；A=255 时正常。当前浮层是否受影响以装机观感为准，若确认失效，恢复方案是「webview 背景改不透明（`set_background_color`）+ `DWMWA_WINDOW_CORNER_PREFERENCE=ROUND` 系统圆角 + Windows 下 `#root` 圆角归零」，已验证 `set_background_color` API 可用。
   - **Runtime 145–154 透明回归**：Evengreen stable 145.x 起页面透明曾整体回归（[#5481](https://github.com/MicrosoftEdge/WebView2Feedback/issues/5481)），156 实测页面 alpha 链路正常。升级 WebView2 runtime 后需回归玻璃开关。
   - **多显示器**：DWM 背板在第二块屏上可能变不透明（[#119](https://github.com/tauri-apps/window-vibrancy/issues/119)），系统级问题，无法修复，只能文档化。
   - **能力探测为假**：tauri 的 `set_effects` 包装无条件返回 `Ok(())`（vibrancy 层吞掉真实结果），因此 `set_window_material` 直调 `window-vibrancy` 拿真实 `Result` 并把「页面可否半透明」与应用效果解耦上报（Windows 上效果照常施加给圆角缺口，但页面能力如实报 false）。

## 12. 参数记录（2026-11-01 实机一轮定稿，后续随装机反馈微调）

| 参数 | 初始值 | 实测定稿（v5） | 说明 |
|---|---|---|---|
| 页面 alpha（亮/暗） | 86% / 72% | 70% / 55%（Windows 下不生效：页面保持实色） | 保留 token，供 macOS 桌面透出落地时直接使用 |
| popover alpha（亮/暗） | 88% / 80% | 80% / 70% | 实机可读性与质感平衡值 |
| blur 档位 | 16/160、24/180、28/185 | 不变 | 照搬 Tern 的成对递增规律，实机观感成立 |
| scrim | blur(3px) + 30% 黑 | 不变 | |
| 内高光 L2 | 纯白(亮) / 5% 白(暗) | 亮 `rgba(255,255,255,.3)` / 暗 `rgba(255,255,255,.07)`，页面 120px、浮层 48px 渐隐 | 以 background-image 合成，不与浮层 ring 的 box-shadow 冲突；降级时随 `--glass-hi: transparent` 一并失效 |
