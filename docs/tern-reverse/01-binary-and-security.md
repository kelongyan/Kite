# Tern 二进制与安全基线（静态分析）

> 目标：`D:\Tern\tern.exe` + 同目录 5 个文件
> SHA-256：`29f1703d2a82b6227b76fbcf330a3f4e5add12c3d2e4df36ee57173a0967d6cc`（209,967,104 字节）
> 方法：REA MCP 静态检查（PE 资源/导入/导出/证书/TLS+LoadConfig/artifact 图）+ 字节级读取。**未执行目标**，未做伪代码级反编译（本机 Windows 无 Ghidra/IDA 引擎）。
> 复核：2026-10-31 REA 二次分析（同 SHA-256），核对段表/导入/导出/LoadConfig，补齐 Luau 职责、tern.com 深析与 web 构建判定（见 §4.1 与各节【复核】标注）。
> 关联：[`02-ui-design.md`](./02-ui-design.md)（UI/动效）、[`03-theme-system.md`](./03-theme-system.md)（主题）

---

## 1. 结论摘要

1. **身份**：**Stencil（stencil.so）出品的 Tern**，自报 `Tern/0.1.0`，官方页 `https://stencil.so/tern`；COFF 时间戳 **2026-10-29 15:55:35Z**，安装于 10-30（Inno Setup）。
2. **形态**：单个 200 MiB Rust PE32+（GUI 子系统），**全部字节都是合法 PE 段，overlay = 0**；另带 console 子系统 launcher（`tern.com`）与 Windows Terminal 同源的 `OpenConsole.exe` + `conpty.dll`。
3. **技术栈**：Rust + 自研 GPU 渲染 + HTML/CSS 界面 + Luau 脚本引擎；**不是** Electron / Node SEA / Bun / Deno / Tauri / WebView2（无 `WebView2Loader`、无 JS 运行时符号）。
4. **安全要点**：**未签名**（无 Authenticode 表）、**无版本资源**、**无 manifest**；有 GS cookie / TLS 回调 / ASLR+DEP；CFG 只有链接器标记，**`DllCharacteristics` 未置 `GUARD_CF`**。自动更新走 `build.stencil.so`，云执行走 `cloud.stencil.so` / `e2b.internal`，p2p 会话走 iroh。

---

## 2. 安装形态

| 文件 | 大小 | PE 子系统 | 判断 |
|---|---|---|---|
| `tern.exe` | 209,967,104 B | GUI (2) | 主程序，Rust 单体 |
| `tern.com` | 339,968 B | **Console (3)** | CLI launcher（`TERN_CONSOLE_LAUNCHER`）；Rust 编写，内嵌 348 B MANIFEST（`consoleAllocationPolicy=detached`） |
| `OpenConsole.exe` | 1,066,296 B | GUI (2) | Windows Terminal 的 ConPTY 宿主（含 `.didat` 延迟导入） |
| `conpty.dll` | 109,920 B | — | ConPTY 实现 |
| `unins000.exe` / `.dat` | 4.4 MB | GUI | Inno Setup 卸载器 |

目录总 206 MB / 6 个文件，无配置/缓存/子目录（状态在 `TERN_CONFIG_DIR`）。

**【复核】tern.com 深析**（REA inspect_pe_imports + 手工解析，10-31）：
- 构建 2026-10-29T15:45:49Z，比主程序早 10 分钟；image base 同为 `0x140000000`。
- 仅导入 3 个 DLL / 112 个函数：`kernel32`（105）、`ntdll`（4，含 `NtCreateNamedPipeFile`/`NtOpenFile`/`NtWriteFile`）、`api-ms-win-core-synch-l1-2-0`（3，`WaitOnAddress` 系列）——`NtCreateNamedPipeFile` 表明它不是纯转发：子进程 stdio 走命名管道（Rust std `child_pipe.rs` 流程）。
- 行为：解析自身路径 → 启动兄弟 `tern.exe` 子进程（`CreateProcessW` + `RUST_MIN_STACK` 遵循），`CreateMutexA` 单实例互斥，`AssignProcessToJobObject`/`SetInformationJobObject` 管生命周期，异步读写（`ReadFileEx`/`WriteFileEx` + `WaitOnAddress`）转发控制台 IO。
- MANIFEST 内容：`<consoleAllocationPolicy ...>detached</consoleAllocationPolicy>`（`SMI/2024` 命名空间，Win11 24H2+ 特性）——抑制控制台窗口分配，双击/Run 对话框启动不闪黑框。
- 有 `.tls` 目录但 **0 个回调**（与主程序 2 个不同）；LoadConfig 与主程序同 profile（见 §6）。

---

## 3. 二进制结构

| 段 | 虚拟大小 | 文件大小 | 说明 |
|---|---|---|---|
| `.text` | 135,033,750 | **128.78 MB** | 代码 |
| `.rdata` | 69,544,396 | **66.32 MB** | 只读数据：内嵌字体/前端资源/常量 |
| `.data` | 277,656 | 221,184 B | 可写数据（GS cookie `0x14c350480` 所在）【复核补】 |
| `.pdata` | 4,740,756 | 4.52 MB | 异常展开表（Rust/MSVC unwinding 特征） |
| `.gfids` | 140 | 512 B | CFG 函数 ID 段 |
| `.tls` | 4,225 | 4,608 B | TLS 目录（2 个回调） |
| `_RDATA` | 500 | 512 B | 链接器内部数据段【复核补】 |
| `.rsrc` | 17,504 | 17,920 B | 仅图标（6 PNG） |
| `.reloc` | 401,576 | 401,920 B | 重定位 |

共 **9 个段**（image base `0x140000000`）。`overlayBytes = 0` → **不存在"PE 壳 + 尾部打包"**。

**【复核】`.rdata` 内容修正**：
- 内嵌字体为 **OTF/CFF 形态（8 个 `OTTO` 头）**，CSS 引用的 `.woff2` 路径（`packages/ui/fonts/*.woff2`）是 web 构建资源——二进制内 **0 个 woff2/woff 魔数**。
- 字体名引用：`Ioskeley`（146 处，主力）、`Iosevka`（36）、`Geist`（37）、`Excalifont`（34）、`Nerd`（20）；另内嵌 **42 张 PNG**。
- **0 个内嵌 WASM 模块**（`\0asm` 魔数扫描为 0）；wasm 相关字符串是 wasm-bindgen 生成的 JS 胶水，指向 web 构建产物 `stencil_tern_web_bg.wasm`（见 §4.1）。

---

## 4. 技术栈判定

| 观察 | 含义 | 置信度 |
|---|---|---|
| 导出表 161 项，全部 `onig_*` / `Onig*` / `onigenc_*` | 静态链接 Oniguruma（正则）并整体导出 | observed |
| 无 `WebView2Loader` / `msedgewebview2` / `electron.asar` / `node:internal` / Bun/Deno 标记 | 排除 Electron、Node SEA、Bun、Deno、Tauri | observed（否定性） |
| `/rustc/`、`rust_panic`、`Self::Tern`、`view::Tern::render` | Rust 实现 + 名为 `Tern` 的渲染视图 | inferred（强） |
| 导入 `d3d11`/`dxgi`/`opengl32`/`dwrite` + wgpu/Vulkan 风格枚举 | GPU 自绘渲染 | inferred（强） |
| `__mlua_require`、`Luau::Compile`、`Luau::CodeGen`、`Luau::BytecodeBuilder` | 内嵌 **Luau**（mlua 绑定）；**【复核已定职责】插件脚本语言**（见 §4.1） | observed |
| 内嵌 `self.html`、`theme.css`、`motion.css`、`shell.css` 等 | UI 由 HTML+CSS 驱动 | observed |
| `wgpu_hal::dx12`、`WGPU_BACKEND`（dx12/vulkan）、`d3d11`/`dxgi` 导入 | GPU 渲染走 **wgpu**（DX12/Vulkan 后端）【复核补】 | observed |
| wasm-bindgen 胶水 + `stencil_window::web::mount`、`stencil_tern_web_bg.wasm` 引用 | 同一套 UI 有 **web 构建**（WebGPU canvas 渲染），Tern Remote 走 HTTP 提供【复核补】 | observed |

### 4.1 架构面（**10-31 复核补充**）

**完整 CLI 面**（内嵌帮助文本原文，`tern.com`/`tern.exe` 共用）：

```
tern ls [--json]            sessions, tabs and blocks    tern inspect [--json]       panes and clients
tern new session|tab        会话/标签页                   tern split BLOCK right|down 分栏
tern run BLOCK COMMAND...   键入并回车                    tern move BLOCK             跨栏/跨 tab 移动
tern pip/dock BLOCK         画中画与回坞                  tern rename/focus/close     重命名/聚焦/关闭
tern kill session           终止会话                      tern wait BLOCK             等 exit|prompt|idle
tern keep-open BLOCK on|off                              tern send BLOCK keys|text|paste|mouse   键鼠注入
tern capture BLOCK          [--html|--ansi|--surfaces]   tern process BLOCK [--json]
tern events [--filter]      JSON lines                   tern open PATH[:LINE[:COL]]
tern db PATH|--project      [--sql|--table|--import-csv] SQLite 直查
tern browser JSON           浏览器自动化操作              tern restart [--json]
tern plugin list|install|remove|link|unlink|reload|dir|types   插件管理
                            每个动词还接受 [--json] [--window KEY]
```

**核心模型**：session → tab → block 三层；每个 block 可被键鼠注入（`send`）、捕获（`capture --html/--ansi`）、等待（`wait --until exit|prompt|idle`）——这是**给 agent 用的可编程终端**，CLI 面与 REA 的 block/浏览器自动化语义同构。

**Luau 插件系统（unknown 已解决）**：
- 插件是 **`.luau` 或 `.lua` 文件**，从 git URL 或目录安装（`tern plugin install SRC [--force]`）。
- `tern.d.luau` = "`tern` 模块的类型定义（luau-lsp definition file）"，`tern plugin types DIR` 生成；类型分 `host.luau`（daemon 侧）与 `window.luau`（UI 侧）。
- 插件 API 面：environment（`tern.getenv`）、filesystem、processes、network、window actions；`TERN_PLUGIN_DATA` 指向插件数据目录。
- Luau 引擎为 mlua 绑定的内嵌 Luau（`Luau::Compile`/`Luau::CodeGen`），运行中 GC 时 VM 挂起（"Luau VM is suspended while GC is running"）。

**守护进程与 socket 分层**：`TERN_DAEMON_SOCKET` / `TERN_PANE_SOCKET` / `TERN_WINDOW_SOCKET` 三层命名管道 socket；`TERN_CONSOLE_LAUNCHER` 指向 tern.com；`TERN_EXE` 定位主程序。

**更新流程**（环境变量侧写）：`TERN_CLOUD_BUILD_SHA` + `TERN_CLOUD_BUILD_URL_ARM/X64`（分架构构建）+ `TERN_RESTARTED_TO_UPDATE`/`TERN_RESTARTED_FROM`（重启更新恢复会话）。【再修正 10-31 晚】二进制内**存在更新签名检查字符串**（"Couldn't check the update's signature: …" / "The update isn't signed…"）——更新包有签名校验路径，具体算法与签名者未取证（§7 首条风险的"签名未知"部分收窄为"机制存在、细节未取证"）。

**AI 配置**：`TERN_AI_API_KEY` / `TERN_AI_ENDPOINT` / `TERN_AI_MODEL` / `TERN_AUTH_URL`；另有 `TERN_WSL_INTEGRATION`、`TERN_REMOTE_DIR`、`TERN_LENSES`（见 04 质感透镜）、`TERN_COMPLETE` 等。

---

## 5. 网络与外部端点（字面量）

**【复核补】** `pkg/stencil_tern_web_bg.wasm`（preload `fetch` + `crossorigin`）与 `.../packages/ui/fonts/*.woff2` —— web 构建资源路径，Tern Remote 通过 HTTP 向浏览器/移动端提供同一 UI（wasm 本体未内嵌于 tern.exe，`pkg/` 目录部署或运行时拉取，未取证）。

| 端点 | 用途（推断） |
|---|---|
| `https://stencil.so/tern` | 产品主页 |
| `https://auth.stencil.so` | 登录/授权 |
| `https://build.stencil.so` | 自动更新与移动端分发 |
| `https://cloud.stencil.so` | 云端机器（会话与工作区） |
| `https://iroh.stencil.so` + `/pkarr` | iroh P2P（QUIC + pkarr 发现），Hosts/会话共享 |
| `https://mcp.linear.app` | 预置 MCP 集成样例 |
| `https://v4.ident.me` | 公网 IP 查询 |
| `e2b.internal` | E2B 云沙箱内部域名 |

`www.w3.org` / `schemas.xmlsoap.org` / `mimessniff.spec.whatwg.org` 等仅作解析器命名空间常量，非网络调用。

---

## 6. 安全与加固

| 项 | 观察 | 含义 |
|---|---|---|
| Authenticode | `IMAGE_DIRECTORY_ENTRY_SECURITY` 缺失 | 未签名 → SmartScreen 拦截、发行者不可验证、更新包来源无法用签名确认 |
| GS cookie | `0x14c350480`（`.data`） | 已启用 |
| CFG | `GuardFlags=0x100`（CF_INSTRUMENTED），`guard_cf_function_table=0x0`、`count=0`；`.gfids` 仅 512 B；**`DllCharacteristics=0x8160` 未含 `GUARD_CF`** | 只有链接器标记，无可校验函数表，加载器不会启用 CFG → **不能视为实际生效的缓解** |
| ASLR / DEP | `DYNAMIC_BASE` + `HIGH_ENTROPY_VA` + `NX_COMPAT` + `TERMINAL_SERVER_AWARE` | 现代缓解已开 |
| TLS 回调 | 2 个（`.text` RVA `0x7d02a10` / `0x7d02a20`） | 有加载前原生代码路径（常见运行时初始化，非恶意证据） |
| 版本/清单资源 | `RT_VERSION`、`RT_MANIFEST` 均缺失 | 文件属性无版本；DPI/权限声明走运行期 API（推断） |
| 卸载器 | Inno Setup，未签名 | 卸载路径无来源验证 |

**【复核补】tern.com 与主程序同一加固 profile**：GS cookie `0x140050140`、`GuardFlags=0x100`、函数表 0 项、`DllCharacteristics=0x8160`、无 Authenticode——但它**有 MANIFEST**（348 B，`consoleAllocationPolicy=detached`），主程序无。

**权限面（导入表推断）**：`dbghelp`（崩溃栈）、`uiautomationcore`（无障碍/UI 自动化）、`setupapi`（设备枚举）、`pdh` + `powrprof`（性能/电源）、`wtsapi32`（会话信息）、`crypt32`/`bcrypt`（TLS/凭据）、`ws2_32`/`iphlpapi`（网络）。【复核补】导入函数总数 **601 个**（33 DLL）；tern.com 仅 112 个（3 DLL）。

---

## 7. 风险清单

| 级别 | 风险 | 依据 |
|---|---|---|
| **高** | 未签名的**自动更新通道**（`build.stencil.so`，"Restart to Update installs one at once"）；更新包签名/回滚保护/传输校验未知 | observed / unknown |
| **高** | **代码与凭据外流路径**：`cloud.stencil.so` 接走工作区（"uncommitted changes included"），`e2b.internal` 为沙箱域名；默认是否启用未知 | observed / unknown |
| **中** | **P2P 入站面**：iroh 用于 Hosts 与"Share sessions"，是否默认监听、绑定范围未知 | observed / unknown |
| **中** | 会话共享语义（只读窗口 vs 完整 shell）未知 | observed / unknown |
| **中** | 无版本资源 + 无签名 → 企业环境难以用标准策略识别版本（除哈希规则） | observed |
| **低** | 自带 ConPTY（与系统 conhost 并行），需跟自身 CVE 节奏 | observed |
| **低** | 内嵌 OFL 字体，分发需随附许可文本（安装目录未见 LICENSE） | observed |
| **低** | 版本 0.1.0，无公司/版权资源 | observed |

---

## 8. 明确未知

- 运行时行为（是否真的启动 p2p 监听、是否默认上传 worktree、是否遥测）——**未执行观察**。
- 更新完整性与降级保护机制。【复核补】存在更新签名检查字符串（见 §4.1），算法与签名者未取证；`TERN_CLOUD_BUILD_SHA` 暗示按构建 SHA 校验。
- ~~Luau 的实际职责~~ → **已解决（10-31 复核）**：插件脚本语言，见 §4.1。
- web 构建的 `.wasm` 本体不在 tern.exe 内（0 个 wasm 魔数），部署方式未知。
- 无伪代码级结论（无 deep provider）。

---

## 9. Evidence 索引（REA，会话已关闭）

| Evidence ID | 操作 | 置信度 |
|---|---|---|
| `ev_1825355d0de4…fa43514` | inspect_pe_imports（33 DLL） | observed |
| `ev_10826fe0efb1…9cf6663` | inspect_native_exports（161，全 Oniguruma） | observed |
| `ev_4cb0db4be4da…b67da5dc` | inspect_pe_resources（6 图标 + 组图标；无 VERSIONINFO/MANIFEST） | observed |
| `ev_2c7cd5ac2c83…f0ed8f3` | inspect_pe_certificates（无签名表） | observed |
| `ev_0a79033b7a12…fdb87c88` | inspect_pe_load_config（TLS 2 回调 / GS / CFG 标记） | observed |
| `ev_cb2898154787…c2226f61` / `ev_4352c55c241e…0037cbf` | inspect_artifact + summary | observed / derived |
| `ev_c4949b38b615…f8c4161` | 导出名视图（161 行） | derived |
| `ev_bbb3aa5d1a36…eaac62b` | inventory_artifact | observed |

**【10-31 复核会话新增】**：
| Evidence ID | 操作 | 置信度 |
|---|---|---|
| `ev_207e933f2b67…92d0f4` | inspect_native_exports（161，覆盖完整、0 异常） | derived |
| `ev_c10e8d99dc80…0756eec` | inspect_pe_imports（tern.com：3 DLL / 112 函数） | observed |

辅助证据（字节级读取，可复现）：段表（9 段）、`DllCharacteristics=0x8160`、COFF 时间戳、LoadConfig（GS `0x14c350480` / GuardFlags=0x100 / 函数表 0 项）、TLS 回调 2 个、tern.com 全套（MANIFEST/导入/TLS/LoadConfig）。脚本在 `F:\rea\work\tern-scratch\`（pe_headers.py / pe_dirs.py / pe_cfg_rsrc.py / strings.txt）。

---

## 10. 建议的下一步（需授权）

1. **动态网络验证**：在隔离网络启动一次，观察是否连 `iroh.stencil.so` / `auth.stencil.so`、是否监听入站。
2. **更新通道取证**：抓 `build.stencil.so` 清单，确认签名与降级策略。
3. **云执行边界**：确认上传内容是 diff 还是整仓 + 环境变量。
4. **函数级分析**（需装 Ghidra）：重点 iroh 监听与 update 校验分支。
