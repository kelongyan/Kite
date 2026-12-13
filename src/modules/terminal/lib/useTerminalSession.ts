import { ensureMonoFontsLoaded } from "@/lib/fonts";
import { usePreferencesStore } from "@/modules/settings/preferences";
import { buildTerminalTheme } from "@/styles/terminalTheme";
import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DormantRing } from "./dormantRing";
import {
  parseCommandMarker,
  parseOsc7,
  parseOscActivity,
  registerOsc52ClipboardHandler,
  registerThemeQueryHandler,
} from "./osc-handlers";
import { openPty, type PtySession, type TerminalThemeMode } from "./pty-bridge";
import { PtyEventParser, type PtyOutputControl } from "./ptyEventParser";
import { completePtyOutputLength } from "./ptyOutputBoundary";
import { PendingPtyInput, type PtyInput } from "./ptyInput";
import {
  acquireSlot,
  applyCursorPreferences,
  applyFontFamily,
  applyFontSize,
  applyFontWeight,
  applyLetterSpacing,
  applyTheme as applyPoolTheme,
  applyScrollback,
  applyWebglPreference,
  configureRendererPool,
  discardRetainedSlot,
  disposeLeafSlot,
  applyLeafTextMeasurement,
  focusSlot,
  getLiveSlotForLeaf,
  getSlotForLeaf,
  isLeafAltScreen,
  parkLeafSlot,
  poolSize,
  poolSlotStats,
  refreshLeafSlot,
  releaseSlot,
  resetSlotCursorVisibility,
  setSlotFocused,
  writeToSlot,
} from "./rendererPool";
import { emitTerminalActivity } from "./terminalActivity";
import type { TerminalUnicodeProfile } from "./terminalUnicode";

type Callbacks = {
  onExit?: (code: number) => void;
  onCwd?: (cwd: string) => void;
  onFirstData?: () => void;
};

type RunningCommand = {
  startedAt: number;
  cwd?: string;
  cmdline?: string;
};

type Session = {
  textMeasurement: TerminalUnicodeProfile;
  pty: PtySession | null;
  ptyOpening: boolean;
  initialCwd: string | undefined;
  /** Per-leaf shell choice (an enumerated shell id, e.g. "wsl:Ubuntu"). */
  shell: string | undefined;
  requestedShell: string | null | undefined;
  spawnCwd: string | undefined;
  lastCwd: string | null;
  pendingExit: number | null;
  shellExited: boolean;
  callbacks: Callbacks;
  visibleNow: boolean;
  focusedNow: boolean;
  disposed: boolean;
  ready: Promise<void>;
  cols: number;
  rows: number;
  container: HTMLDivElement | null;
  snapshot: string | null;
  dormantRing: DormantRing;
  pendingInput: PendingPtyInput;
  pendingOutput: Uint8Array | null;
  hasSlot: boolean;
  themeMode: TerminalThemeMode;
  bindRetry: number | null;
  outputParser: PtyEventParser | null;
  // OSC 133 B closes the cwd gate before C signals actual execution.
  inCommand: boolean;
  command: RunningCommand | null;
  hasProgress: boolean;
  hiddenReleaseTimer: ReturnType<typeof setTimeout> | null;
  started: boolean;
  spawnFailed: boolean;
};

const sessions = new Map<number, Session>();

/** The current directory and startup shell, even if the pane is detached. */
export function getLeafShellAndCwd(leafId: number) {
  const session = sessions.get(leafId);
  return {
    cwd: session?.lastCwd ?? session?.spawnCwd,
    shell: session?.requestedShell,
  };
}

function writeToSession(leafId: number, data: PtyInput): boolean {
  const s = sessions.get(leafId);
  if (!s || s.shellExited) return false;
  if (s.pty) {
    void s.pty.write(data).catch(() => {
      console.warn("[kite] PTY input failed for leaf", leafId);
    });
    return true;
  }
  return s.pendingInput.push(data);
}

/**
 * Clear the scrollback and screen of the currently focused terminal, keeping
 * the active prompt line — macOS Terminal's ⌘K behaviour. Returns false when no
 * focused terminal slot is bound (e.g. focus is in the editor).
 */
export function clearFocusedTerminal(): boolean {
  for (const [leafId, s] of sessions) {
    if (!s.visibleNow || !s.focusedNow) continue;
    const slot = getSlotForLeaf(leafId);
    if (!slot) continue;
    slot.term.clear();
    return true;
  }
  return false;
}

function leafBusy(s: Session): boolean {
  return s.command !== null;
}

function endLeafCommand(
  leafId: number,
  s: Session,
  exitCode?: number | null,
): boolean {
  const command = s.command;
  if (command === null) return false;
  s.command = null;
  const durationMs = Math.round(performance.now() - command.startedAt);
  emitTerminalActivity({
    leafId,
    kind: "commandState",
    running: false,
    ...(exitCode !== undefined && { exitCode }),
  });
  if (exitCode !== undefined) {
    emitTerminalActivity({
      leafId,
      kind: "commandFinished",
      exitCode,
      durationMs,
      ...(command.cmdline && { cmdline: command.cmdline }),
      ...(command.cwd && { cwd: command.cwd }),
    });
  }
  return true;
}

function clearProgress(leafId: number, s: Session): void {
  if (!s.hasProgress) return;
  s.hasProgress = false;
  emitTerminalActivity({ leafId, kind: "progress", progress: null });
}

function clearPtyActivity(leafId: number, s: Session): void {
  s.outputParser = null;
  s.inCommand = false;
  endLeafCommand(leafId, s);
  clearProgress(leafId, s);
}

const HIDDEN_RELEASE_DELAY_MS = 300;

// A parked hidden leaf went idle: give the post-command prompt a moment to
// render into the live buffer, then hand the slot back to the pool.
function scheduleHiddenRelease(leafId: number, s: Session): void {
  if (s.visibleNow || !s.hasSlot) return;
  cancelHiddenRelease(s);
  s.hiddenReleaseTimer = setTimeout(() => {
    s.hiddenReleaseTimer = null;
    if (s.disposed || s.visibleNow || !s.hasSlot) return;
    if (isLeafAltScreen(leafId) || leafBusy(s)) return;
    unbindLeafFromSlot(leafId, s);
  }, HIDDEN_RELEASE_DELAY_MS);
}

function cancelHiddenRelease(s: Session): void {
  if (s.hiddenReleaseTimer !== null) {
    clearTimeout(s.hiddenReleaseTimer);
    s.hiddenReleaseTimer = null;
  }
}

async function releaseIfIdle(leafId: number, s: Session): Promise<void> {
  const busy = await leafHasForegroundJob(leafId);
  if (busy || s.disposed || s.visibleNow || !s.hasSlot) return;
  if (isLeafAltScreen(leafId) || leafBusy(s)) return;
  unbindLeafFromSlot(leafId, s);
}

async function leafHasForegroundJob(leafId: number): Promise<boolean> {
  const s = sessions.get(leafId);
  if (!s?.pty || s.shellExited) return false;
  try {
    return await invoke<boolean>("pty_has_foreground_job", { id: s.pty.id });
  } catch (e) {
    console.error("[kite] pty_has_foreground_job failed for leaf", leafId, e);
    return false;
  }
}

function startLeafCommand(leafId: number, s: Session, cmdline?: string): void {
  if (s.command !== null) return;
  const command = {
    startedAt: performance.now(),
    cwd: s.lastCwd ?? s.spawnCwd,
    cmdline,
  };
  s.command = command;
  emitTerminalActivity({
    leafId,
    kind: "commandState",
    running: true,
    ...(cmdline && { cmdline }),
  });
  cancelHiddenRelease(s);
  // Rebind a hidden running leaf on the next tick, after the live chunk
  // reaches its retained slot or the dormant ring.
  if (!s.visibleNow && !s.hasSlot && s.container && !s.disposed) {
    setTimeout(() => {
      if (s.disposed || s.visibleNow || s.hasSlot || !s.container) return;
      if (s.command !== command) return;
      bindLeafToSlot(leafId, s);
    }, 0);
  }
}

function onPtyOutputControl(
  leafId: number,
  s: Session,
  control: PtyOutputControl,
): void {
  if (control.kind === "bell") {
    emitTerminalActivity({ leafId, kind: "bell" });
    return;
  }
  switch (control.code) {
    case 7: {
      // OSC 7 from a running command can come from untrusted output.
      if (s.inCommand) return;
      const cwd = parseOsc7(control.data);
      if (cwd && cwd !== s.lastCwd) {
        s.lastCwd = cwd;
        s.callbacks.onCwd?.(cwd);
      }
      return;
    }
    case 133: {
      const marker = parseCommandMarker(control.data);
      if (marker === null) return;
      if (marker.kind === "input" || marker.kind === "start") {
        s.inCommand = true;
        if (marker.kind === "start") {
          startLeafCommand(leafId, s, marker.cmdline);
        }
      } else {
        s.inCommand = false;
        const exitCode = marker.kind === "end" ? marker.exitCode : undefined;
        if (endLeafCommand(leafId, s, exitCode)) {
          scheduleHiddenRelease(leafId, s);
        }
        clearProgress(leafId, s);
      }
      return;
    }
    case 9:
    case 777: {
      const activity = parseOscActivity(control.code, control.data);
      if (activity === null) return;
      if (activity.kind === "progress") {
        s.hasProgress = activity.progress !== null;
      }
      emitTerminalActivity({ leafId, ...activity });
    }
  }
}

configureRendererPool({
  resolveLeaf(leafId) {
    const s = sessions.get(leafId);
    if (!s) return null;
    return {
      writeToPty: (data) => {
        // Shell spawn failed (bad cwd, missing binary): Enter retries.
        if (s.spawnFailed) {
          if (typeof data === "string" && data.includes("\r")) {
            void respawnSession(leafId);
          }
          return;
        }
        writeToSession(leafId, data);
      },
      resizePty: (cols, rows) => {
        s.cols = cols;
        s.rows = rows;
        s.pty?.resize(cols, rows);
      },
      kickPty: (cols, rows) => {
        const pty = s.pty;
        if (!pty || cols <= 0 || rows <= 0) return;
        // Linux only emits SIGWINCH when the winsize ioctl actually
        // changes dims, so bump +1 row then restore. The TUI receives
        // (possibly two) SIGWINCHes and repaints from scratch.
        pty
          .resize(cols, rows + 1)
          .then(() => {
            if (s.pty === pty) return pty.resize(s.cols, s.rows);
          })
          .catch((e) => console.warn("[kite] kickPty failed:", e));
      },
    };
  },
  evictLeaf(leafId) {
    const s = sessions.get(leafId);
    if (!s) return;
    unbindLeafFromSlot(leafId, s);
  },
  isLeafFocused(leafId) {
    const s = sessions.get(leafId);
    return !!s && s.visibleNow && s.focusedNow;
  },
  isLeafBusy(leafId) {
    const s = sessions.get(leafId);
    return !!s && leafBusy(s);
  },
  isLeafVisible(leafId) {
    return sessions.get(leafId)?.visibleNow ?? false;
  },
  storeSnapshot(leafId, out) {
    const s = sessions.get(leafId);
    if (!s) return;
    s.snapshot = out.snapshot;
    if (out.cols > 0) s.cols = out.cols;
    if (out.rows > 0) s.rows = out.rows;
  },
});

function ensureSession(
  leafId: number,
  initialCwd?: string,
  themeMode: TerminalThemeMode = "dark",
  shell?: string,
): Session {
  const existing = sessions.get(leafId);
  if (existing) return existing;

  const session: Session = {
    textMeasurement: "conpty-console",
    pty: null,
    ptyOpening: false,
    initialCwd,
    shell,
    requestedShell: undefined,
    spawnCwd: undefined,
    lastCwd: null,
    pendingExit: null,
    shellExited: false,
    callbacks: {},
    visibleNow: false,
    focusedNow: false,
    disposed: false,
    ready: Promise.resolve(),
    cols: 0,
    rows: 0,
    container: null,
    snapshot: null,
    dormantRing: new DormantRing(),
    pendingInput: new PendingPtyInput(),
    pendingOutput: null,
    hasSlot: false,
    themeMode,
    bindRetry: null,
    outputParser: null,
    inCommand: false,
    command: null,
    hasProgress: false,
    hiddenReleaseTimer: null,
    started: false,
    spawnFailed: false,
  };
  sessions.set(leafId, session);

  session.ready = (async () => {
    await ensureMonoFontsLoaded();
    await document.fonts.ready;
  })();

  return session;
}

function deliverPtyBytes(leafId: number, s: Session, bytes: Uint8Array): void {
  if (!s.started) {
    s.started = true;
    s.callbacks.onFirstData?.();
  }
  emitTerminalActivity({ leafId, kind: "output" });
  // This is the live ingress. Slot writes also handle snapshots and dormant
  // ring replay, which already had their activity collected here.
  s.outputParser?.write(bytes);
  if (s.disposed) return;
  if (s.pendingOutput) {
    const joined = new Uint8Array(s.pendingOutput.length + bytes.length);
    joined.set(s.pendingOutput);
    joined.set(bytes, s.pendingOutput.length);
    bytes = joined;
  }
  const end = completePtyOutputLength(bytes);
  s.pendingOutput = end < bytes.length ? bytes.slice(end) : null;
  if (end === 0) return;
  if (s.pendingOutput) bytes = bytes.subarray(0, end);
  // Retained slots keep parsing live (render paused); the ring is only for
  // leaves whose buffer was stolen or never bound.
  const slot = getLiveSlotForLeaf(leafId);
  if (slot) writeToSlot(slot, bytes);
  else s.dormantRing.push(bytes);
}

const SPAWN_RETRY_DELAY_MS = 250;

async function openPtyWithRetry(
  leafId: number,
  s: Session,
  cwd: string | undefined,
): Promise<PtySession | null> {
  try {
    return await openPtyForSession(leafId, s, cwd);
  } catch (e) {
    console.error("[kite] openPty failed, retrying once:", e);
    await new Promise((r) => setTimeout(r, SPAWN_RETRY_DELAY_MS));
    if (s.disposed) throw e;
    return openPtyForSession(leafId, s, cwd);
  }
}

// Spawn failure must not flow through onExit: handleLeafExit closes the pane
// (or respawns the last one, which would loop). Show the error in the pane
// and let Enter retry instead of leaving a dead black grid.
function surfaceSpawnFailure(leafId: number, s: Session, e: unknown): void {
  console.error("[kite] shell spawn failed:", e);
  s.shellExited = true;
  s.spawnFailed = true;
  const detail = String(e)
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .slice(0, 300);
  deliverPtyBytes(
    leafId,
    s,
    new TextEncoder().encode(
      `\r\n\x1b[31m[kite] failed to start shell: ${detail}\x1b[0m\r\n\x1b[2mpress Enter to retry\x1b[0m\r\n`,
    ),
  );
}

async function openPtyForSession(
  leafId: number,
  s: Session,
  cwd: string | undefined,
): Promise<PtySession | null> {
  const startCols = s.cols > 0 ? s.cols : 80;
  const startRows = s.rows > 0 ? s.rows : 24;
  const shell =
    s.shell ?? (usePreferencesStore.getState().terminalShell || undefined);
  const requestedShell = shell || null;
  const parser = new PtyEventParser((control) => {
    if (s.outputParser === parser) onPtyOutputControl(leafId, s, control);
  });
  s.outputParser = parser;
  s.pendingOutput = null;
  s.spawnCwd = cwd;
  s.lastCwd = null;

  let pty: PtySession;
  try {
    pty = await openPty(
      startCols,
      startRows,
      {
        onTextMeasurement: (profile) => {
          if (s.outputParser !== parser) return;
          s.textMeasurement = profile;
          applyLeafTextMeasurement(leafId, profile);
        },
        onData: (bytes) => {
          if (s.outputParser !== parser) return;
          if (s.requestedShell === undefined) s.requestedShell = requestedShell;
          deliverPtyBytes(leafId, s, bytes);
        },
        onExit: (code) => {
          if (s.outputParser !== parser) return;
          s.requestedShell = requestedShell;
          s.shellExited = true;
          s.pty = null;
          s.pendingInput.clear();
          clearPtyActivity(leafId, s);
          const slot = getSlotForLeaf(leafId);
          if (slot) slot.term.options.disableStdin = true;
          scheduleHiddenRelease(leafId, s);
          if (s.callbacks.onExit) s.callbacks.onExit(code);
          else s.pendingExit = code;
        },
      },
      cwd,
      shell,
      s.themeMode,
    );
  } catch (error) {
    if (s.outputParser !== parser) return null;
    s.requestedShell = undefined;
    clearPtyActivity(leafId, s);
    throw error;
  }
  if (s.outputParser !== parser) {
    void pty.close();
    return null;
  }
  s.requestedShell = requestedShell;
  s.pty = pty;
  // Only resize if the bound dims changed during the spawn: a same-size
  // ResizePseudoConsole during conhost warmup is a known ConPTY trigger for
  // a console that never renders (blank tab).
  if (
    s.cols > 0 &&
    s.rows > 0 &&
    (s.cols !== startCols || s.rows !== startRows)
  ) {
    void pty.resize(s.cols, s.rows);
  }
  return pty;
}

function bindLeafToSlot(leafId: number, s: Session): void {
  if (!s.container || s.bindRetry !== null) return;
  const slot = acquireSlot({
    leafId,
    textMeasurement: s.textMeasurement,
    container: s.container,
    snapshot: s.snapshot,
    drainRing: (write) => s.dormantRing.drain(write),
    // Keep stdin alive after a spawn failure so Enter can trigger the retry.
    shellExited: s.shellExited && !s.spawnFailed,
    cols: s.cols,
    rows: s.rows,
    registerOsc: (term) => {
      const theme = registerThemeQueryHandler(
        term,
        (data) => {
          writeToSession(leafId, data);
        },
        () => {
          const theme = buildTerminalTheme();
          return {
            foreground: theme.foreground ?? "rgb(0, 0, 0)",
            background: theme.background ?? "rgb(0, 0, 0)",
          };
        },
      );
      const osc52 = registerOsc52ClipboardHandler(term);
      return [osc52, theme];
    },
  });
  if (!slot) {
    s.bindRetry = requestAnimationFrame(() => {
      s.bindRetry = null;
      if (!s.disposed && !s.hasSlot && (s.visibleNow || leafBusy(s))) {
        bindLeafToSlot(leafId, s);
      }
    });
    return;
  }
  s.snapshot = null;
  s.hasSlot = true;
  if (!s.visibleNow) parkLeafSlot(leafId);
}

function unbindLeafFromSlot(leafId: number, s: Session): void {
  if (!s.hasSlot) return;
  const out = releaseSlot(leafId);
  if (out) {
    if (out.cols > 0) s.cols = out.cols;
    if (out.rows > 0) s.rows = out.rows;
  }
  s.hasSlot = false;
}

function attachSession(
  leafId: number,
  container: HTMLDivElement,
  callbacks: Callbacks,
): void {
  const s = sessions.get(leafId);
  if (!s || s.disposed) return;
  s.callbacks = callbacks;
  s.container = container;
  if (s.started) callbacks.onFirstData?.();

  if (s.visibleNow) bindLeafToSlot(leafId, s);
  if (s.lastCwd !== null) callbacks.onCwd?.(s.lastCwd);
  if (s.pendingExit !== null) {
    const code = s.pendingExit;
    s.pendingExit = null;
    callbacks.onExit?.(code);
  }

  if (!s.pty && !s.ptyOpening && !s.shellExited) {
    s.ptyOpening = true;
    openPtyWithRetry(leafId, s, s.initialCwd)
      .then((pty) => {
        s.ptyOpening = false;
        if (!pty) return;
        if (s.pty !== pty || s.disposed || s.shellExited) {
          pty.close();
          return;
        }
        const pendingInput = s.pendingInput.drain();
        if (pendingInput) writeToSession(leafId, pendingInput);
      })
      .catch((e) => {
        s.ptyOpening = false;
        if (!s.disposed) surfaceSpawnFailure(leafId, s, e);
      });
  }
}

function detachSession(leafId: number): void {
  const s = sessions.get(leafId);
  if (!s) return;
  unbindLeafFromSlot(leafId, s);
  s.callbacks = {};
  s.container = null;
}

async function respawnSession(leafId: number, cwd?: string): Promise<void> {
  const s = sessions.get(leafId);
  if (!s || s.disposed) return;
  clearPtyActivity(leafId, s);
  s.requestedShell = undefined;
  s.pty?.close();
  s.pty = null;
  s.snapshot = null;
  s.dormantRing = new DormantRing();
  s.shellExited = false;
  s.pendingExit = null;
  s.pendingInput.clear();
  s.spawnFailed = false;
  cancelHiddenRelease(s);

  const slot = getSlotForLeaf(leafId);
  if (slot) {
    slot.term.options.disableStdin = false;
    slot.term.clear();
    writeToSlot(slot, "\x1bc\x1b[?25h");
    resetSlotCursorVisibility(slot);
  } else {
    discardRetainedSlot(leafId);
  }

  s.ptyOpening = true;
  let pty: PtySession | null;
  try {
    pty = await openPtyWithRetry(leafId, s, cwd ?? s.initialCwd);
  } catch (e) {
    s.ptyOpening = false;
    if (!s.disposed) surfaceSpawnFailure(leafId, s, e);
    return;
  }
  s.ptyOpening = false;
  if (!pty) return;
  if (s.pty !== pty || s.disposed || s.shellExited) {
    pty.close();
    return;
  }
  const pendingInput = s.pendingInput.drain();
  if (pendingInput) writeToSession(leafId, pendingInput);
}

export async function leafHasForegroundProcess(
  leafId: number,
): Promise<boolean> {
  const s = sessions.get(leafId);
  if (!s?.pty || s.shellExited) return false;
  try {
    const result = await invoke<boolean>("pty_has_foreground_process", {
      id: s.pty.id,
    });
    return result;
  } catch (e) {
    console.error(
      "[kite] pty_has_foreground_process failed for leaf",
      leafId,
      e,
    );
    return false;
  }
}

export function disposeSession(leafId: number): void {
  const s = sessions.get(leafId);
  if (!s) return;
  s.disposed = true;
  if (s.bindRetry !== null) cancelAnimationFrame(s.bindRetry);
  clearPtyActivity(leafId, s);
  cancelHiddenRelease(s);
  disposeLeafSlot(leafId);
  s.hasSlot = false;
  s.snapshot = null;
  s.pty?.close();
  s.pty = null;
  s.pendingInput.clear();
  sessions.delete(leafId);
}

type Options = {
  leafId: number;
  container: React.RefObject<HTMLDivElement | null>;
  visible: boolean;
  focused?: boolean;
  initialCwd?: string;
  /** Enumerated shell id for this leaf; undefined = global preference. */
  shell?: string;
  themeMode: TerminalThemeMode;
  onExit?: (code: number) => void;
  onCwd?: (cwd: string) => void;
};

export function useTerminalSession({
  leafId,
  container,
  visible,
  focused = true,
  initialCwd,
  shell,
  themeMode,
  onExit,
  onCwd,
}: Options) {
  const cbRef = useRef({ onExit, onCwd });
  cbRef.current = { onExit, onCwd };

  // initialCwd seeds the first PTY spawn only. It must NOT be an effect dep:
  // OSC 7 updates the leaf cwd on every `cd`, and re-running the bind effect
  // would detach/rebind the renderer slot on each cd. Same for the shell.
  const initialCwdRef = useRef(initialCwd);
  initialCwdRef.current = initialCwd;
  const initialShellRef = useRef(shell);
  initialShellRef.current = shell;
  const themeModeRef = useRef(themeMode);
  themeModeRef.current = themeMode;
  const [started, setStarted] = useState(
    () => sessions.get(leafId)?.started ?? false,
  );

  useEffect(() => {
    let cancelled = false;
    const s = ensureSession(
      leafId,
      initialCwdRef.current,
      themeModeRef.current,
      initialShellRef.current,
    );
    s.ready.then(() => {
      if (cancelled || s.disposed) return;
      const node = container.current;
      if (!node) return;
      attachSession(leafId, node, {
        onExit: (c) => cbRef.current.onExit?.(c),
        onCwd: (c) => cbRef.current.onCwd?.(c),
        onFirstData: () => setStarted(true),
      });
      if (s.visibleNow && s.focusedNow) focusSlot(leafId);
    });
    return () => {
      cancelled = true;
      detachSession(leafId);
    };
  }, [leafId, container]);

  useEffect(() => {
    const s = ensureSession(leafId, initialCwdRef.current, themeMode);
    s.themeMode = themeMode;
  }, [leafId, themeMode]);

  const fontSize = usePreferencesStore((p) => p.terminalFontSize);
  const zoomLevel = usePreferencesStore((p) => p.zoomLevel);
  useEffect(() => {
    applyFontSize(Math.max(4, Math.round(fontSize * zoomLevel)));
  }, [fontSize, zoomLevel]);

  const fontFamily = usePreferencesStore((p) => p.terminalFontFamily);
  const cjkFontFamily = usePreferencesStore((p) => p.terminalCjkFontFamily);
  useEffect(() => {
    applyFontFamily(fontFamily, cjkFontFamily);
  }, [fontFamily, cjkFontFamily]);

  const fontWeight = usePreferencesStore((p) => p.terminalFontWeight);
  useEffect(() => {
    void ensureMonoFontsLoaded(fontWeight).then(() => {
      applyFontWeight(fontWeight);
    });
  }, [fontWeight]);

  const letterSpacing = usePreferencesStore((p) => p.terminalLetterSpacing);
  useEffect(() => {
    applyLetterSpacing(letterSpacing);
  }, [letterSpacing]);

  const scrollback = usePreferencesStore((p) => p.terminalScrollback);
  useEffect(() => {
    applyScrollback(scrollback);
  }, [scrollback]);

  const webglPref = usePreferencesStore((p) => p.terminalWebglEnabled);
  useEffect(() => {
    applyWebglPreference(webglPref);
  }, [webglPref]);

  const cursorShape = usePreferencesStore((p) => p.terminalCursorShape);
  const cursorAnimation = usePreferencesStore((p) => p.terminalCursorAnimation);
  const cursorWidth = usePreferencesStore((p) => p.terminalCursorWidth);
  const cursorSmoothCaretAnimation = usePreferencesStore(
    (p) => p.terminalCursorSmoothCaretAnimation,
  );
  useEffect(() => {
    applyCursorPreferences(
      cursorShape,
      cursorAnimation,
      cursorWidth,
      cursorSmoothCaretAnimation,
    );
  }, [cursorShape, cursorAnimation, cursorWidth, cursorSmoothCaretAnimation]);

  useEffect(() => {
    const s = sessions.get(leafId);
    if (!s) return;
    s.visibleNow = visible;
    s.focusedNow = focused;
    if (visible) {
      cancelHiddenRelease(s);
      if (s.container && !s.hasSlot) bindLeafToSlot(leafId, s);
      else if (s.hasSlot) refreshLeafSlot(leafId);
      setSlotFocused(leafId, focused);
      if (focused) focusSlot(leafId);
    } else if (s.hasSlot) {
      // Always park first (keeps the grid live, pauses rendering); release
      // only after confirming nothing owns the terminal. Sync signals (OSC
      // 133) short-circuits; the async foreground-process check
      // covers shells without integration.
      parkLeafSlot(leafId);
      if (!isLeafAltScreen(leafId) && !leafBusy(s)) {
        void releaseIfIdle(leafId, s);
      }
    }
  }, [leafId, visible, focused]);

  const write = useCallback(
    (data: string) => {
      writeToSession(leafId, data);
    },
    [leafId],
  );

  const focus = useCallback(() => focusSlot(leafId), [leafId]);

  const getBuffer = useCallback(
    (maxLines = 200): string | null => {
      const s = sessions.get(leafId);
      if (!s) return null;
      const slot = getLiveSlotForLeaf(leafId);
      if (slot) {
        const buf = slot.term.buffer.active;
        const total = buf.length;
        const lines: string[] = [];
        const start = Math.max(0, total - maxLines);
        for (let i = start; i < total; i++) {
          lines.push(buf.getLine(i)?.translateToString(true) ?? "");
        }
        while (lines.length && lines[lines.length - 1] === "") lines.pop();
        return lines.join("\n");
      }
      if (!s.snapshot) return "";
      const plain = stripAnsi(s.snapshot);
      const lines = plain.split(/\r?\n/);
      const tail = lines.slice(-maxLines);
      while (tail.length && tail[tail.length - 1] === "") tail.pop();
      return tail.join("\n");
    },
    [leafId],
  );

  const getSelection = useCallback((): string | null => {
    const slot = getSlotForLeaf(leafId);
    const sel = slot?.term.getSelection() ?? "";
    return sel.length > 0 ? sel : null;
  }, [leafId]);

  const applyTheme = useCallback(() => {
    applyPoolTheme();
  }, []);

  const getSelectionAnchor = useCallback((): {
    x: number;
    y: number;
  } | null => {
    const s = sessions.get(leafId);
    if (!s) return null;
    const slot = getLiveSlotForLeaf(leafId) ?? getSlotForLeaf(leafId);
    if (!slot) return null;
    const pos = slot.term.getSelectionPosition();
    if (!pos) return null;
    const screen = slot.term.element?.querySelector<HTMLElement>(
      ".xterm-screen",
    );
    if (!screen) return null;
    const rect = screen.getBoundingClientRect();
    const cols = slot.term.cols;
    const rows = slot.term.rows;
    if (cols <= 0 || rows <= 0) return null;
    const row = pos.end.y - slot.term.buffer.active.viewportY;
    if (row < 0 || row >= rows) return null;
    return {
      x: rect.left + (pos.end.x + 0.5) * (rect.width / cols),
      y: rect.top + (row + 1) * (rect.height / rows),
    };
  }, [leafId]);

  return useMemo(
    () => ({
      write,
      focus,
      getBuffer,
      getSelection,
      applyTheme,
      started,
      getSelectionAnchor,
    }),
    [
      write,
      focus,
      getBuffer,
      getSelection,
      applyTheme,
      started,
      getSelectionAnchor,
    ],
  );
}

const ANSI_RE =
  /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][AB012]|\x1b[78=>]|\x1bc|\x1b[NOP\]X^_]/g;

function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, "");
}

function terminalDebugStats() {
  const liveSessions = [...sessions.entries()].map(([leafId, s]) => ({
    leafId,
    pty: !!s.pty,
    visible: s.visibleNow,
    focused: s.focusedNow,
    hasSlot: s.hasSlot,
    ringBytes: s.dormantRing.byteLength(),
    snapshotLen: s.snapshot?.length ?? 0,
    shellExited: s.shellExited,
  }));
  const ringTotal = liveSessions.reduce((n, s) => n + s.ringBytes, 0);
  const snapshotTotal = liveSessions.reduce((n, s) => n + s.snapshotLen, 0);
  const slots = poolSlotStats();
  return {
    poolSize: poolSize(),
    webglContexts: slots.filter((s) => s.webgl).length,
    idleSlots: slots.filter((s) => s.leafId === null).length,
    slots,
    sessionCount: liveSessions.length,
    sessions: liveSessions,
    ringBytesTotal: ringTotal,
    snapshotCharsTotal: snapshotTotal,
    domCanvases: document.querySelectorAll("canvas").length,
    domScreens: document.querySelectorAll(".xterm-screen").length,
    domRows: document.querySelectorAll(".xterm-rows > div").length,
    jsHeapBytes:
      (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory
        ?.usedJSHeapSize ?? null,
  };
}

if (import.meta.env?.DEV && typeof window !== "undefined") {
  (window as unknown as { __kiteTerm?: unknown }).__kiteTerm =
    terminalDebugStats;
}
