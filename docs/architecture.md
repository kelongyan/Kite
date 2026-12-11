# Architecture

The living architecture reference for Kite. Read it before making changes and
keep it aligned with structural changes. Coding assistants pick it up through
`.coderabbit.yaml`'s knowledge base and their own instruction-file discovery;
no application code reads this file.

All project documentation lives under `docs/`. `README.md`, `AGENTS.md`, and
`CLAUDE.md` stay at the repository root because tooling looks for them there.

## Project

Kite is an open-source, lightweight, cross-platform terminal emulator.

- Desktop runtime: Tauri 2
- Backend: Rust 2021, `portable-pty`
- Frontend: React 19, TypeScript, Vite, xterm.js
- Package manager: pnpm only
- Bundle id: `app.kelongyan.kite`
- Platforms: macOS, Linux, Windows

Common gates:

```text
pnpm lint
pnpm check-types
pnpm test
pnpm build
pnpm analyze:eager
pnpm size
pnpm knip

cd src-tauri
cargo fmt --all --check
cargo check --all-targets --locked
cargo clippy --all-targets --locked -- -D warnings
cargo nextest run --locked
```

## Quality Bar

- Correctness: handle edge cases, failures, and concurrent access.
- Performance: avoid unnecessary IPC, renders, memory, and dependencies.
- Security: validate IPC, filesystem, and process boundaries.
- UI/UX: keep every state polished, accessible, and platform appropriate.
- Architecture: put new logic in pure, dependency-light functions and keep
  Tauri commands and React components thin.

Changes to terminal spawning, launch-directory resolution, or the IPC surface
need tests that lock the relevant invariant.

## Conventions

- Comments explain why, not what. Prefer self-explanatory code.
- Do not use em dashes or emojis in code, comments, commits, or docs.
- Frontend imports across modules use `@/...`.
- Use pnpm, never npm, npx, or yarn.
- Normalize cross-platform paths at boundaries. Frontend canonical paths use
  forward slashes and path splitting must accept both `/` and `\`.

## Process Boundary

Rust under `src-tauri/` owns operating-system access. The webview does not
touch shells, processes, or the local filesystem directly. Calls go
through commands registered in `src-tauri/src/lib.rs`; streaming uses Tauri
channels and events.

Backend command groups:

- `pty::*`: open, write, resize, close, foreground-process and foreground-job
  checks, shell list, and `pty_reap_for_label` (reaps the calling window's
  sessions; the label comes from the injected window, never from an argument).
- `list_fonts`: enumerates installed font families with monospace / CJK
  flags (GDI on Windows, CoreText on macOS, fc-list on Linux).
- `get_launch_dir`: drains the CLI launch directory on first read.
- `open_new_window`: opens a secondary `main-N` window at the active cwd.
- `open_settings_window`: creates or focuses the separate settings webview.
- `check_for_update`: queries the GitHub Releases API (the CSP blocks outbound
  requests, so this cannot live in the webview).

Do not add a command only to expose an internal helper.

Treat the enforced boundary as: the CSP, the capability allowlist, and
`sanitize_shell_override` (a shell override must match an enumerated shell). A
process spawned in the PTY is unconstrained by design.

## PTY And Shell Integration

PTY sessions are managed by `PtyState` and `portable-pty`. Shell bootstrap
scripts live in `src-tauri/src/modules/pty/scripts/` and emit:

- OSC 7 for cwd tracking.
- OSC 133 A/B/C/D for prompt and command boundaries.

Each PTY's live output is observed before it reaches the renderer pool. The
observer tracks cwd, command boundaries, bells, OSC 9/777 notifications, and
OSC 9;4 progress. This keeps timestamps and notifications current when a pane
has lost its renderer slot. The renderer still receives the full byte stream,
and replaying buffered output does not generate another activity event.

One flusher sends each PTY's bytes in order and finishes before its exit
notification. On Windows, ConPTY can forward the synchronized-output end
marker before the text that repaints an erased row. When a short batch
contains only erase and cursor/style controls and a sync frame just ended,
the flusher can wait up to 40 ms for the replacement bytes. A printable byte,
a terminal query, or EOF releases the batch immediately. Ordinary output
uses the existing 4 ms coalescing window.

Platform rules:

- Unix shells use injected zsh, bash, or fish initialization.
- Windows prefers `pwsh.exe`, then `powershell.exe`, then `cmd.exe`. Git Bash is
  offered when a Git for Windows install is found.
- Windows cwd values are normalized before ConPTY spawn.
- `CONPTY_LIFECYCLE_LOCK` serializes ConPTY create and close on Windows.
  Removing it lets overlapping pseudoconsole lifecycle calls corrupt a new
  console so its shell never pumps output.
- Each Windows session uses a Job Object with kill-on-close so child process
  trees do not survive Kite unexpectedly.
- Generated init scripts are written atomically under
  `~/.cache/kite/shell-integration/`.
- The shell inherits `COLORFGBG` for the launch theme. PowerShell keeps its
  console colors and command lookup callbacks when an agent starts. The
  system ConPTY can consume OSC 10/11 queries internally. Applications that
  require an OSC reply may need their own light theme selection.
- `da_filter` forwards DA1/DA2 to xterm.js, which answers them on the normal
  input path, and answers a single startup cursor-position query inline because
  a shell may query before any renderer slot exists to reply. Pre-answering
  DA1/DA2 from Rust left a stray reply in the shell's input queue at startup,
  and PowerShell's PSReadLine consumed the user's first key together with it.

React 19 Strict Mode mounts effects twice in development. The session record
lives in a module map keyed by leaf id and the first mount's attach is skipped
by a `cancelled` flag, so the double mount does not open a second PTY.

## Frontend

There are two Vite entry points:

- `src/main.tsx`: main workspace.
- `src/settings/main.tsx`: separate settings window.

`src/app/App.tsx` coordinates modules. Feature logic belongs in
`src/modules/<area>/`. Module barrels should expose only consumers' actual
public surface.

The only tab kind is `terminal`.

Tabs are not persisted across launches by default; every start opens one tab at
the launch directory. New tabs open at home rather than inheriting the active
tab's cwd. Optional session restore (settings, off by default) reopens the last
saved layout — tab/pane structure, cwd and shell per leaf, custom titles — as
fresh PTYs; buffer contents are never replayed. An explicit launch directory
skips the restore.

The command palette can save the current layout as a named workspace template
and append a saved layout as new tabs. Templates use a separate local store.
`Mod+Shift+T` reopens the most recently closed tab as fresh PTYs from a
window-local stack of layouts.

Recent commands and background tasks are bounded, in-memory lists per window.
Command records capture the starting cwd, elapsed time, and the command text
and exit status supplied by shell integration. The background list also
includes terminal notifications and can focus the source pane. Tab progress
comes from the focused pane of that tab when it reports progress, or the first
reporting pane in tree order.

Mounted tabs remain alive while inactive so PTYs keep their state. Terminal tabs
contain a pane tree, at most four panes per tab. `PaneNode` splits hold an
n-ary `children` array: splitting along an existing split's direction appends a
sibling instead of nesting, which keeps resize handles aligned.

### Modules

- `terminal`: xterm sessions, split panes, renderer pool, OSC.
- `tabs`: tab source of truth, switcher, pane-aware close behavior. Tabs are
  content-sized like Tern: no fixed width, the label caps at 220px (140px in
  the compact header) where the fade mask and hover marquee take over, and no
  width animation. The tab bar shows per-leaf command state rolled up
  to one status: `working` (inside
  the leaf's OSC 133 C..D window: breathing dot, sweeping tab label, and the
  label shows the command line the shell reported), then `failed` or `done`
  when a command finished while its tab was in the background (exit status
  comes from the OSC 133 D payload; the dot clears when the tab is activated),
  a transient bell pulse, and finally the unread-output dot. Tabs may carry a
  color mark (`colorTag`) shown as a dot and an active-tab tint; session
  restore persists it.
- `theme`: built-in/custom themes.
- `settings`, `shortcuts`, `command-palette`: preferences and commands.
- `header`, `i18n`: application chrome.

There is no file explorer, sidebar, or statusbar. The window is the header plus
the terminal surface.

`i18n` currently ships one locale, `zh-CN`, with no locale switching.
`usePreferencesStore.init()` is what hydrates preferences from disk and
subscribes to cross-window changes.

## Terminal Rendering

`rendererPool.ts` maintains at most five renderer slots, shared across all tabs,
so cross-tab eviction is normal. Hidden leaves may keep a parked live grid, keep
a released-but-retained buffer, or fall back to a 1 MiB dormant ring that
buffers output for leaves with no bound renderer.

Fit the visible grid after loading or releasing WebGL. DOM and WebGL can
measure the same font differently. Send the resulting columns and rows to the
PTY only when they change. A cold bind restores output at its saved grid size
before fitting the new container. Drain outstanding writes to their original
leaf before transferring a slot, and replay buffered bytes in order, including
alternate-screen exits and the shell prompt that follows them.

Windows uses the cell widths of the active PTY backend. On the system ConPTY,
a variation selector, combining mark or zero-width joiner can have its own
addressable cell. Kite creates Windows pseudoconsoles with Microsoft's console
cell-width flag (`0x18`). The verified Microsoft ConPTY/OpenConsole
1.25.2611.9001 backend reports `openconsole-console`, while the system backend
reports `conpty-console`. Rust sends that profile as the first message on the
data channel and the leaf retains it through renderer eviction. Unix PTYs use
the Unicode 11 provider. `scripts/width-probe/probe.py` compares real cursor
positions and overwrites against xterm, including the WSL launch path with
`--distro`. The manual Windows terminal cell widths workflow can exercise a
second Windows image and WSL on a hosted runner.

On the Windows console profile, Chromium can collapse a standalone variation
selector or joiner in the DOM renderer. Reserve its measured grid advance so
following text paints at the reported column. For the external host, the
native buffer can distinguish two writes at the right margin even when they
produce identical VT bytes. The console-width flag removes those collisions
in the verified backend; the probe still reports any regression.

Do not reset a terminal when the dormant ring overflows: the overflow notice
carries no `ESC c` precisely because a reset would erase the snapshot replayed
just before the drain. Avoid reading layout from parked `display:none` slots.
Cursor styling is shared between xterm native rendering and the overlay
implementation. DECTCEM controls cursor visibility even over inverse cells.
An explicit DECSCUSR shape gives rendering to xterm until the application
resets it. Cursor inference remains available to position the IME candidate
window. Cold snapshots include application cursor visibility and shape.

Mouse encoding is saved alongside SerializeAddon output by `terminalMouse.ts`,
since the addon only saves the tracking mode. That module also forwards SGR
wheel events during DOM capture and subscribes to xterm's `onBinary` for legacy
mouse reports. On the alternate screen with no wheel reporting it maps wheel
notches to PageUp/PageDown, because xterm's own fallback would send arrow keys
that TUI agents treat as input history. PTY input accepts text or raw bytes;
pending startup input keeps mixed input in order within a byte cap. Optional
`VITE_KITE_WHEEL_DEBUG=true` diagnostics log wheel metadata only, never keyboard
or paste contents.

When a WebGL context is lost, Kite immediately drops the addon and repaints the
same xterm buffer with the DOM renderer. It does not wait for xterm's three
second context-loss notification or replace the PTY session. Rebind and unpark
reveal a hidden host only after xterm reports a completed render, so a cached
or half-rendered canvas is never shown.

## Motion

Motion tokens live in `src/styles/globals.css`:

- Durations: `--dur-instant` 80ms, `--dur-fast` 160ms, `--dur-base` 240ms,
  `--dur-slow` 320ms.
- Curves: `--ease-premium` for entrances, `--ease-soft` for state changes,
  `--ease-exit` (accelerating) for exits so leaving never lingers.
- Tailwind's default transition duration and timing function point at
  `--dur-fast` and `--ease-soft`.

Overlay primitives share classes instead of raw `duration-100` or
`zoom-in-95`:

- `.kite-overlay-motion` for scrims.
- `.kite-dialog-motion`, with `.kite-dialog-motion-alert` for alert dialogs.
- `.kite-command-motion` for the command palette.
- `.kite-popover-motion` for tooltips, selects, context menus, and popovers.
  It handles Radix Tooltip's `delayed-open` and `instant-open` states.

Rules:

- Animate transform, opacity, and colors only. The tab pill's width is one
  layout exception, and the tab-strip edge fades (mask-image) are another.
- Never animate terminal content, xterm canvases, PTY output, pane geometry,
  or theme switching. The one sanctioned exception is the tab-switch stage
  entrance (`kite-stage-in-next/prev` in `TerminalStack`): it animates only
  the pane wrapper's transform, so the compositor moves the surface as a whole
  without fading already painted content to transparency. Switches less than
  160ms apart skip the animation entirely.
- No infinite loops except the terminal cursor, the shortcut recording dot,
  the background-tab running dot, and the working-tab label sweep
  (`kite-tab-shimmer`, which marks "a command is running in this tab" and
  clears with the state).
- `prefers-reduced-motion` is handled globally; the cursor overlay is kept
  visible explicitly.
- Cursor motion uses `--dur-cursor` (64ms) for both the CSS glide and the JS
  motion window. Overlay pulses run at 1.3s with a 0.6 floor. Tab switching
  uses `--dur-switch` (380ms) with `--ease-premium`. An unfocused visible
  pane keeps a static 0.45 overlay cursor instead of disappearing.
- Use the tokens. Do not add raw millisecond values or cubic-bezier literals
  outside `globals.css`.

## Themes

The app theme engine is custom, not `next-themes`. `ThemeProvider` and
`applyTheme` write CSS variables. The 86 built-ins are ported from the Tern
terminal (stencil.so) and live under `src/modules/theme/themes/`; each module
was generated by `work/extract-tern-themes.mjs` from Tern's embedded theme
data, pairing Tern's `dark-<preset>` and `light-<preset>` entries into one
theme with both variants when both exist. `kite-default` has empty variants so
it clears overrides back to the `globals.css` baseline, which mirrors Tern's
default palette (warm gray page, ink text, brand blue) including per-mode
terminal ANSI defaults. `ThemesSection` renders one flat grid, default first,
then alphabetical by display name. Themes may ship a light
variant, a dark variant, or both. Custom themes are validated before use and
imported through a plain HTML file input.

Removing a built-in id is a breaking change for a stored selection, so retired
ids are listed in `RETIRED_BUILTIN_THEME_IDS` (`types.ts`) and
`normalizeThemeId` maps them back to the default. Add an id there whenever a
theme is dropped; never remove one that still ships, or it becomes
unselectable.

Legacy `terax-*` store keys and theme ids are read only as migration fallbacks.
New state is written under `kite-*` names. `.terax-theme` remains a supported
legacy import extension.

## UI

- Tailwind CSS v4 configuration lives in `src/styles/globals.css`.
- shadcn/ui uses `components.json`, radix-luma, mist, and Hugeicons.
- `src/components/ui/` is linted and included in dead-code scans.
- Use `cn()` from `@/lib/utils`.
- Layout resizing uses `react-resizable-panels`.
- Arbitrary URLs are not embedded in the webview.

## Windows And Bundling

- macOS uses overlay title bars and native traffic lights.
- Linux and Windows use transparent, undecorated windows plus React controls.
- The NSIS installer is per-user and uses `webviewInstallMode: skip`: the
  WebView2 bootstrapper is not downloaded or embedded, because that fetch
  targets a host the build network cannot reach. Windows 10 1803+ and Windows 11
  ship WebView2, so the runtime is already present.
- Window geometry is restored by `tauri-plugin-window-state`, gated on the
  `restoreWindowState` preference. The backend reads that key straight off disk
  before the builder runs, because the plugin restores during window-ready,
  before `setup` could read it through IPC.
- Update artifacts are disabled and releases are published manually.
- The CSP allows Tauri IPC and local development connections. It does not
  allow arbitrary WebView network connections or frames.

## Known Gotchas

- `tab.cwd` originates from OSC 7 and uses forward slashes. Rust filesystem
  callers must accept or normalize both separators on Windows.
- `homeDir()` returns backslashes on Windows; normalize at the frontend
  boundary so cwd comparisons stay stable.
- xterm WebGL uses a fixed glyph atlas. CJK fallback fonts can misalign; users
  can disable WebGL or choose a monospaced CJK font.
- OSC 7 is honored only between commands. Command stdout is untrusted, so a
  remote shell or `cat` of a hostile file cannot move the tracked cwd.
- **`PtyState` is app-wide, not per window.** Secondary windows share one
  session map, so any command that reaps sessions must be scoped to the calling
  window. `pty_reap_for_label` takes its label from the injected
  `tauri::WebviewWindow`, never from an argument: a caller-supplied label would
  let one webview kill every terminal in the process.
- Rust tests live in `#[cfg(test)]` modules next to the code; there is no
  `src-tauri/tests/` directory, and no Tauri runtime is needed.
