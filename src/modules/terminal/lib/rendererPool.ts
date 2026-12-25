import { resolveFontFamily } from "@/lib/fonts";
import { IS_WINDOWS } from "@/lib/platform";
import { usePreferencesStore } from "@/modules/settings/preferences";
import { buildTerminalTheme } from "@/styles/terminalTheme";
import { openUrl } from "@tauri-apps/plugin-opener";
import { FitAddon } from "@xterm/addon-fit";
import { SerializeAddon } from "@xterm/addon-serialize";
import { SearchAddon, type ISearchOptions } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { type FontWeight, Terminal } from "@xterm/xterm";
import { bindConptyDomWidths } from "./conptyDomWidths";
import { shouldCursorBlink } from "./cursorBlink";
import {
  computeTerminalCursorOverlayBox,
  getTerminalCursorRenderStrategy,
  resolveTerminalNativeCursorShape,
  resolveTerminalNativeCursorWidth,
  resolveTerminalCursorViewportPosition,
  shouldShowTerminalCursorOverlay,
  type TerminalCursorAnimation,
  type TerminalCursorOverlayBox,
  type TerminalCursorShape,
  type TerminalCursorWidth,
  terminalCursorMaskColor,
} from "./cursorStyle";
import {
  shouldAnimateTerminalCursorMotion,
  shouldSuppressCursorMotionForInput,
  TERMINAL_CURSOR_MOTION_INTENT_MS,
  TERMINAL_CURSOR_MOTION_SUPPRESS_MS,
  TERMINAL_CURSOR_MOTION_TRANSITION_MS,
  isSameTerminalCursorGrid,
  type TerminalCursorGridPosition,
  type TerminalCursorSmoothCaretAnimation,
} from "./cursorMotion";
import {
  type ImeCursor,
  resolveTerminalImeAnchorCursor,
  setTerminalImeCompositionActive,
  syncTerminalImeAnchor,
} from "./imeAnchor";
import {
  terminalDeleteSequence,
  terminalLineNavigationSequence,
  terminalWordNavigationSequence,
} from "./keymap";
import { isSafeLinkUri, shouldActivateLink } from "./linkPolicy";
import { formatOscColorReply } from "./osc-handlers";
import { configureTerminalUnicode, type TerminalUnicodeProfile } from "./terminalUnicode";
import type { PtyInput } from "./ptyInput";
import { usePasteGuardStore } from "./pasteGuardStore";
import {
  countPasteLines,
  pastePreview,
  shouldConfirmPaste,
  trimSelectionForCopy,
} from "./clipboardPolicy";
import {
  isNoopSynchronizedOutputFrame,
  shouldDropNoopSynchronizedOutput,
} from "./synchronizedOutput";
import {
  readTerminalClipboard,
  writeTerminalClipboard,
} from "./terminalClipboard";
import {
  bindRightClickSuppression,
  bindTerminalMouseInput,
  serializeTerminalMouseEncoding,
  terminalMouseEncoding,
} from "./terminalMouse";
import {
  bindWheelDiagnostics,
  traceTerminalWheel,
  wheelDiagnosticsEnabled,
} from "./wheelDiagnostics";
import type { SearchDecorationColors } from "./searchColors";

const POOL_MAX_SIZE = 5;
const FIT_DEBOUNCE_MS = 8;
const PTY_RESIZE_DEBOUNCE_MS = 256;
const SNAPSHOT_SCROLLBACK_CAP = 5_000;

export type SlotAdapter = {
  resolveLeaf(leafId: number): LeafBridge | null;
  evictLeaf(leafId: number): void;
  isLeafFocused(leafId: number): boolean;
  isLeafBusy(leafId: number): boolean;
  isLeafVisible(leafId: number): boolean;
  storeSnapshot(leafId: number, out: SerializeOutput): void;
};

type LeafBridge = {
  writeToPty(data: PtyInput): void;
  resizePty(cols: number, rows: number): void;
  // Force a SIGWINCH on the underlying PTY at the given dims. Implemented
  // as a +1 row / restore bump because the Linux kernel suppresses winsize
  // ioctls that don't actually change the size. Used to make alt-screen
  // TUIs repaint from scratch after they were dormant.
  kickPty(cols: number, rows: number): void;
};

export type Slot = {
  readonly id: number;
  readonly term: Terminal;
  readonly fitAddon: FitAddon;
  readonly serializeAddon: SerializeAddon;
  readonly searchAddon: SearchAddon;
  readonly host: HTMLDivElement;
  webglAddon: WebglAddon | null;
  removeContextLossListener: (() => void) | null;
  disposeConptyDomWidths?: () => void;
  webglCanvases: HTMLCanvasElement[];
  currentLeafId: number | null;
  pendingTerminalWrites: number;
  binding: number;
  restoring: boolean;
  drainingForEviction: boolean;
  // A write callback can leave the VT parser mid-sequence. A parsed no-op
  // frame establishes a safe boundary before later identical frames are dropped.
  noopSynchronizedOutputPrimed: boolean;
  // Leaf whose buffer this slot still holds intact after release; serialized
  // only if another leaf steals the slot.
  retainedLeafId: number | null;
  parked: boolean;
  oscDisposers: (() => void)[];
  inputDisposers: (() => void)[];
  observer: ResizeObserver | null;
  fitTimer: ReturnType<typeof setTimeout> | null;
  ptyTimer: ReturnType<typeof setTimeout> | null;
  webglReapTimer: ReturnType<typeof setTimeout> | null;
  slotReapTimer: ReturnType<typeof setTimeout> | null;
  pendingReveal: {
    dispose: () => void;
    deadline: ReturnType<typeof setTimeout>;
  } | null;
  imeRaf: number | null;
  imeTimer: ReturnType<typeof setTimeout> | null;
  imeComposing: boolean;
  imeCompositionCursor: ImeCursor | null;
  imeDisposers: (() => void)[];
  cursorOverlay: HTMLDivElement | null;
  cursorOverlayVisual: HTMLDivElement | null;
  cursorOverlayMask: HTMLDivElement | null;
  cursorOverlayRaf: number | null;
  cursorOverlayMotionTimer: ReturnType<typeof setTimeout> | null;
  cursorDisposers: (() => void)[];
  cursorMotionIntentUntil: number;
  cursorMotionSuppressUntil: number;
  cursorMotionTransitionUntil: number;
  cursorOverlayLastGrid: TerminalCursorGridPosition | null;
  maskedCursor: { cursor: XtermColor; cursorAccent: XtermColor } | null;
  customCursorColor: boolean;
  lastCols: number;
  lastRows: number;
  lastW: number;
  lastH: number;
  lastUsedAt: number;
};

const slots: Slot[] = [];
let recyclerEl: HTMLDivElement | null = null;
let adapter: SlotAdapter | null = null;

let windowActive =
  typeof document === "undefined" || (!document.hidden && document.hasFocus());
let windowActivityBound = false;
const initialPreferences = usePreferencesStore.getState();
let cursorShape: TerminalCursorShape = initialPreferences.terminalCursorShape;
let cursorAnimation: TerminalCursorAnimation =
  initialPreferences.terminalCursorAnimation;
let cursorWidth: TerminalCursorWidth = initialPreferences.terminalCursorWidth;
let cursorSmoothCaretAnimation: TerminalCursorSmoothCaretAnimation =
  initialPreferences.terminalCursorSmoothCaretAnimation;
let reducedMotion =
  typeof window !== "undefined" &&
  typeof window.matchMedia === "function" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;
let reducedMotionBound = false;

function bindWindowActivityListeners(): void {
  if (windowActivityBound || typeof window === "undefined") return;
  windowActivityBound = true;
  const sync = () => setWindowActive(!document.hidden && document.hasFocus());
  window.addEventListener("focus", sync);
  window.addEventListener("blur", sync);
  document.addEventListener("visibilitychange", sync);
}

function bindReducedMotionListener(): void {
  if (
    reducedMotionBound ||
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function"
  ) {
    return;
  }
  reducedMotionBound = true;
  const query = window.matchMedia("(prefers-reduced-motion: reduce)");
  const sync = () => {
    reducedMotion = query.matches;
    for (const slot of slots) {
      resetSlotCursorMotion(slot);
      scheduleSlotCursorOverlaySync(slot);
    }
  };
  query.addEventListener("change", sync);
  reducedMotion = query.matches;
}

function setWindowActive(active: boolean): void {
  if (windowActive === active) return;
  windowActive = active;
  for (const slot of slots) {
    if (slot.currentLeafId === null) continue;
    applyCursorRenderingOnSlot(
      slot,
      adapter?.isLeafFocused(slot.currentLeafId) ?? false,
    );
  }
}

export function configureRendererPool(a: SlotAdapter): void {
  adapter = a;
  bindWheelDiagnostics();
  bindWindowActivityListeners();
  bindReducedMotionListener();
}

export function poolSize(): number {
  return slots.length;
}

export type PoolSlotStat = {
  id: number;
  leafId: number | null;
  retainedLeafId: number | null;
  parked: boolean;
  cols: number;
  rows: number;
  bufferLines: number;
  webgl: boolean;
  canvases: number;
};

export function poolSlotStats(): PoolSlotStat[] {
  return slots.map((s) => ({
    id: s.id,
    leafId: s.currentLeafId,
    retainedLeafId: s.retainedLeafId,
    parked: s.parked,
    cols: s.term.cols,
    rows: s.term.rows,
    bufferLines: s.term.buffer.active.length,
    webgl: !!s.webglAddon,
    canvases: s.webglCanvases.length,
  }));
}

// Bracketed paste via xterm, so an app that enabled it (Claude Code) treats a
// dropped path as a real paste while a plain shell gets the literal text.
export function pasteIntoLeaf(leafId: number, text: string): boolean {
  const slot = slots.find((s) => s.currentLeafId === leafId);
  if (!slot) return false;
  slot.term.paste(text);
  return true;
}

function copySlotSelection(slot: Slot, options?: { silent?: boolean }): boolean {
  if (!slot.term.hasSelection()) return false;
  const selection = slot.term.getSelection();
  if (!selection) return false;
  const text = trimSelectionForCopy(
    selection,
    usePreferencesStore.getState().terminalTrimCopyWhitespace,
  );
  void writeTerminalClipboard(text);
  if (!options?.silent) {
    slot.term.element?.dispatchEvent(
      new CustomEvent("terminal:copied", { bubbles: true }),
    );
  }
  return true;
}

const COPY_ON_SELECT_DEBOUNCE_MS = 150;
let copyOnSelectTimer: number | null = null;

export function leafHasSelection(leafId: number): boolean {
  const slot = slots.find((s) => s.currentLeafId === leafId);
  return !!slot?.term.hasSelection();
}

export function copyLeafSelection(leafId: number): boolean {
  const slot = slots.find((s) => s.currentLeafId === leafId);
  return slot ? copySlotSelection(slot) : false;
}

export function clearLeafTerminal(leafId: number): boolean {
  const slot = slots.find((s) => s.currentLeafId === leafId);
  if (!slot) return false;
  slot.term.clear();
  return true;
}

// Single-line pastes beyond this size stop at the confirmation dialog (any
// multiline paste does regardless) when the paste guard preference is on.
const PASTE_CONFIRM_MAX_CHARS = 2048;

export function requestLeafPaste(leafId: number): void {
  const slot = slots.find((s) => s.currentLeafId === leafId);
  if (slot) requestSlotPaste(slot);
}

function requestSlotPaste(slot: Slot): void {
  const targetLeafId = slot.currentLeafId;
  if (targetLeafId === null) return;
  void readTerminalClipboard().then((text) => {
    if (text && slot.currentLeafId === targetLeafId) {
      deliverLeafPaste(targetLeafId, text);
    }
  });
}

/** Paste into a leaf, routing through the confirmation dialog when guarded. */
function deliverLeafPaste(leafId: number, text: string): void {
  const reason = usePreferencesStore.getState().terminalPasteGuard
    ? shouldConfirmPaste(text, {
        multiline: true,
        maxChars: PASTE_CONFIRM_MAX_CHARS,
      })
    : null;
  if (reason) {
    usePasteGuardStore.getState().request({
      leafId,
      text,
      reason,
      lines: countPasteLines(text),
      chars: text.length,
      preview: pastePreview(text),
    });
    return;
  }
  pasteIntoLeaf(leafId, text);
}

export type LeafSearchOptions = {
  direction: 1 | -1;
  caseSensitive: boolean;
  incremental?: boolean;
  decorations?: SearchDecorationColors;
};

export function searchLeaf(
  leafId: number,
  query: string,
  options: LeafSearchOptions,
): boolean {
  const slot = slots.find((s) => s.currentLeafId === leafId);
  if (!slot) return false;
  const searchOptions: ISearchOptions = {
    caseSensitive: options.caseSensitive,
    incremental: options.incremental,
    ...(options.decorations && { decorations: options.decorations }),
  };
  try {
    return options.direction === 1
      ? slot.searchAddon.findNext(query, searchOptions)
      : slot.searchAddon.findPrevious(query, searchOptions);
  } catch (e) {
    console.warn("[kite] terminal search failed:", e);
    return false;
  }
}

export function clearLeafSearch(leafId: number): void {
  const slot = slots.find((s) => s.currentLeafId === leafId);
  if (!slot) return;
  try {
    slot.searchAddon.clearActiveDecoration();
    slot.searchAddon.clearDecorations();
  } catch {}
}

type LeafSearchResultsListener = (
  leafId: number,
  event: { resultIndex: number; resultCount: number },
) => void;
const leafSearchResultsListeners = new Set<LeafSearchResultsListener>();

/** Fires for the leaf that owns the slot whose search results changed. */
export function onLeafSearchResults(
  listener: LeafSearchResultsListener,
): () => void {
  leafSearchResultsListeners.add(listener);
  return () => leafSearchResultsListeners.delete(listener);
}

function notifyLeafSearchResults(
  leafId: number,
  event: { resultIndex: number; resultCount: number },
): void {
  for (const listener of leafSearchResultsListeners) listener(leafId, event);
}

export function writeToSlot(slot: Slot, data: string | Uint8Array): void {
  const alternateScreen = isAltScreen(slot);
  const synchronizedOutputActive = slot.term.modes.synchronizedOutputMode;
  const noopSynchronizedOutput =
    alternateScreen &&
    !synchronizedOutputActive &&
    isNoopSynchronizedOutputFrame(data);
  if (
    shouldDropNoopSynchronizedOutput(data, {
      alternateScreen,
      synchronizedOutputActive,
      pendingTerminalWrites: slot.pendingTerminalWrites,
      noopSynchronizedOutputPrimed: slot.noopSynchronizedOutputPrimed,
    })
  ) {
    return;
  }
  slot.noopSynchronizedOutputPrimed = false;
  let settled = false;
  const settleWrite = (parsed: boolean) => {
    if (settled) return;
    settled = true;
    slot.pendingTerminalWrites -= 1;
    if (
      parsed &&
      noopSynchronizedOutput &&
      slot.pendingTerminalWrites === 0 &&
      isAltScreen(slot) &&
      !slot.term.modes.synchronizedOutputMode
    ) {
      slot.noopSynchronizedOutputPrimed = true;
    }
  };
  slot.pendingTerminalWrites += 1;
  try {
    slot.term.write(data, () => settleWrite(true));
  } catch (error) {
    settleWrite(false);
    throw error;
  }
}

function getRecycler(): HTMLDivElement {
  if (recyclerEl?.isConnected) return recyclerEl;
  const el = document.createElement("div");
  el.setAttribute("data-kite-recycler", "");
  el.style.cssText =
    "position:fixed;left:-99999px;top:-99999px;width:1024px;height:768px;overflow:hidden;pointer-events:none;contain:strict;";
  document.body.appendChild(el);
  recyclerEl = el;
  return el;
}

function termOptions() {
  const prefs = usePreferencesStore.getState();
  return {
    fontFamily: resolveFontFamily(
      prefs.terminalFontFamily,
      prefs.terminalCjkFontFamily,
    ),
    fontWeight: prefs.terminalFontWeight as FontWeight,
    letterSpacing: prefs.terminalLetterSpacing,
    fontSize: Math.max(4, Math.round(prefs.terminalFontSize * prefs.zoomLevel)),
    theme: buildTerminalTheme(),
    cursorBlink: false,
    cursorStyle: resolveTerminalNativeCursorShape(
      prefs.terminalCursorAnimation,
      prefs.terminalCursorShape,
    ),
    cursorWidth: resolveTerminalNativeCursorWidth(
      prefs.terminalCursorAnimation,
      prefs.terminalCursorWidth,
    ),
    cursorInactiveStyle:
      getTerminalCursorRenderStrategy(prefs.terminalCursorAnimation) ===
      "overlay"
        ? ("none" as const)
        : ("outline" as const),
    scrollback: prefs.terminalScrollback,
    allowProposedApi: true,
    minimumContrastRatio: 1,
  };
}

export function applyLeafTextMeasurement(leafId: number, profile: TerminalUnicodeProfile): void {
  const slot = getLiveSlotForLeaf(leafId);
  if (slot) configureTerminalUnicode(slot.term, IS_WINDOWS, profile);
}

function createSlot(): Slot {
  const term = new Terminal(termOptions());
  const fitAddon = new FitAddon();
  const serializeAddon = new SerializeAddon();
  const searchAddon = new SearchAddon();
  term.loadAddon(fitAddon);
  term.loadAddon(serializeAddon);
  term.loadAddon(searchAddon);

  const host = document.createElement("div");
  host.style.cssText = "position:relative;width:100%;height:100%;";
  host.setAttribute("data-kite-slot", String(slots.length));
  getRecycler().appendChild(host);

  // xterm hands the link activate callback a stale event (the last mousemove),
  // so modifier state is captured from a real pointerdown instead.
  let linkModifierHeld = false;
  const onPointerDown = (e: PointerEvent) => {
    linkModifierHeld = e.ctrlKey || e.metaKey;
  };
  host.addEventListener("pointerdown", onPointerDown, true);
  // The 0.12 addon pairing with xterm 6 loses the built-in hover affordance,
  // so hover/leave drive our own pointer cursor on the host.
  term.loadAddon(
    new WebLinksAddon(
      (_event, uri) => {
        const prefs = usePreferencesStore.getState();
        if (!shouldActivateLink(linkModifierHeld, prefs.terminalLinkActivation))
          return;
        // The handler runs on untrusted terminal output; only opener-safe
        // schemes ever reach the OS.
        if (!isSafeLinkUri(uri)) return;
        openUrl(uri).catch(console.error);
      },
      {
        hover: () => host.classList.add("kite-link-hover"),
        leave: () => host.classList.remove("kite-link-hover"),
      },
    ),
  );

  term.open(host);

  const slot: Slot = {
    id: slots.length,
    term,
    fitAddon,
    serializeAddon,
    searchAddon,
    host,
    webglAddon: null,
    removeContextLossListener: null,
    webglCanvases: [],
    currentLeafId: null,
    pendingTerminalWrites: 0,
    binding: 0,
    restoring: false,
    drainingForEviction: false,
    noopSynchronizedOutputPrimed: false,
    retainedLeafId: null,
    parked: false,
    oscDisposers: [],
    inputDisposers: [],
    observer: null,
    fitTimer: null,
    ptyTimer: null,
    webglReapTimer: null,
    slotReapTimer: null,
    pendingReveal: null,
    imeRaf: null,
    imeTimer: null,
    imeComposing: false,
    imeCompositionCursor: null,
    imeDisposers: [],
    cursorOverlay: null,
    cursorOverlayVisual: null,
    cursorOverlayMask: null,
    cursorOverlayRaf: null,
    cursorOverlayMotionTimer: null,
    cursorDisposers: [],
    cursorMotionIntentUntil: 0,
    cursorMotionSuppressUntil: 0,
    cursorMotionTransitionUntil: 0,
    cursorOverlayLastGrid: null,
    maskedCursor: null,
    customCursorColor: false,
    lastCols: term.cols,
    lastRows: term.rows,
    lastW: 0,
    lastH: 0,
    lastUsedAt: 0,
  };

  term.attachCustomKeyEventHandler((event) => {
    // During IME composition the browser is assembling a multi-keystroke
    // character (Chinese pinyin → hanzi, Korean jamo → syllable, etc.).
    // Raw keydown events — including the Enter that commits a candidate —
    // must NOT be forwarded to the PTY; xterm will receive the final
    // composed string through its own compositionend handler instead.
    // keyCode 229 ("Process") is what Chromium reports for every key
    // pressed inside an active IME session when isComposing is not yet set.
    if (event.isComposing || event.keyCode === 229) return false;

    const leafId = slot.currentLeafId;
    if (leafId === null) return false;
    const bridge = adapter?.resolveLeaf(leafId);
    if (!bridge) return true;
    const lineNavigation = terminalLineNavigationSequence(event, {
      isMac: IS_MAC,
    });
    if (lineNavigation) {
      event.preventDefault();
      if (event.type === "keydown") {
        markSlotCursorMotionIntent(slot);
        bridge.writeToPty(lineNavigation);
      }
      return false;
    }
    const wordNavigation = terminalWordNavigationSequence(event);
    if (wordNavigation) {
      event.preventDefault();
      if (event.type === "keydown") {
        markSlotCursorMotionIntent(slot);
        bridge.writeToPty(wordNavigation);
      }
      return false;
    }
    const deleteSeq = terminalDeleteSequence(event, { isMac: IS_MAC });
    if (deleteSeq) {
      event.preventDefault();
      if (event.type === "keydown") {
        markSlotCursorMotionIntent(slot);
        bridge.writeToPty(deleteSeq);
      }
      return false;
    }
    if (isShiftEnter(event)) {
      event.preventDefault();
      if (event.type === "keydown") {
        markSlotCursorMotionIntent(slot);
        bridge.writeToPty("\x1b\r");
      }
      return false;
    }
    if (isTerminalCopy(event)) {
      if (event.type === "keydown") copySlotSelection(slot);
      event.preventDefault();
      return false;
    }
    if (isTerminalSmartCopy(event)) {
      // Ctrl+C with a selection → copy; without a selection → SIGINT passes through.
      if (event.type === "keydown" && copySlotSelection(slot)) {
        event.preventDefault();
        return false;
      }
      return true;
    }
    if (isTerminalPaste(event)) {
      if (event.type === "keydown") requestSlotPaste(slot);
      event.preventDefault();
      return false;
    }
    if (event.type === "keydown" && isSmoothCaretIntentKey(event)) {
      markSlotCursorMotionIntent(slot);
    }
    return true;
  });

  term.onData((data) => {
    // The parser can answer a device query after its leaf has been parked.
    const leafId = slot.currentLeafId ?? slot.retainedLeafId;
    if (leafId === null) return;
    if (shouldSuppressCursorMotionForInput(data)) {
      suppressSlotCursorMotion(slot);
    }
    adapter?.resolveLeaf(leafId)?.writeToPty(data);
  });

  slot.inputDisposers.push(
    bindTerminalMouseInput(
      term,
      (data) => {
        const leafId = slot.currentLeafId;
        if (leafId === null) return false;
        const bridge = adapter?.resolveLeaf(leafId);
        if (!bridge) return false;
        bridge.writeToPty(data);
        return true;
      },
      (event, forwarded) => {
        if (!wheelDiagnosticsEnabled()) return;
        traceTerminalWheel("handler", {
          slotId: slot.id,
          leafId: slot.currentLeafId,
          deltaY: event.deltaY,
          deltaMode: event.deltaMode,
          tracking: term.modes.mouseTrackingMode,
          encoding: terminalMouseEncoding(term),
          forwarded,
        });
      },
    ),
  );

  // Copy-on-select mirrors the selection into the clipboard without the
  // copied bubble: the user never issued an explicit copy command. Trailing
  // debounce because onSelectionChange fires on every drag frame, and a
  // single drag would otherwise flood the system clipboard history.
  slot.inputDisposers.push(
    term.onSelectionChange(() => {
      if (!usePreferencesStore.getState().terminalCopyOnSelect) return;
      if (copyOnSelectTimer !== null) clearTimeout(copyOnSelectTimer);
      copyOnSelectTimer = window.setTimeout(() => {
        copyOnSelectTimer = null;
        copySlotSelection(slot, { silent: true });
      }, COPY_ON_SELECT_DEBOUNCE_MS);
    }).dispose,
    searchAddon.onDidChangeResults((event) => {
      const leafId = slot.currentLeafId;
      if (leafId !== null) notifyLeafSearchResults(leafId, event);
    }).dispose,
    bindRightClickSuppression(
      host,
      () => usePreferencesStore.getState().terminalRightClickPaste,
    ),
    () => host.removeEventListener("pointerdown", onPointerDown, true),
    () => {
      if (copyOnSelectTimer !== null) {
        clearTimeout(copyOnSelectTimer);
        copyOnSelectTimer = null;
      }
    },
  );

  bindSlotImeAnchorSync(slot);
  bindSlotCursorControlInterceptors(slot);
  bindSlotCursorOverlaySync(slot);
  if (IS_WINDOWS) {
    slot.disposeConptyDomWidths = bindConptyDomWidths(
      term,
      () => slot.currentLeafId !== null && !slot.parked && !slot.webglAddon,
    );
  }
  slots.push(slot);
  return slot;
}

type PickResult = { slot: Slot; previousLeafId: number | null };
function isAltScreen(s: Slot): boolean {
  try {
    return s.term.buffer.active.type === "alternate";
  } catch {
    return false;
  }
}

function evictionScore(s: Slot): number {
  const leafId = s.currentLeafId;
  const visible = leafId !== null && (adapter?.isLeafVisible(leafId) ?? false);
  const busy = leafId !== null && (adapter?.isLeafBusy(leafId) ?? false);
  const focused = leafId !== null && (adapter?.isLeafFocused(leafId) ?? false);
  return (
    (visible ? 1000 : 0) +
    (isAltScreen(s) ? 100 : 0) +
    (busy ? 80 : 0) +
    (focused ? 10 : 0) +
    s.lastUsedAt / 1e12
  );
}

function pickSlotFor(leafId: number): PickResult {
  const retainedOwn = slots.find(
    (s) => s.currentLeafId === null && s.retainedLeafId === leafId,
  );
  if (retainedOwn) return { slot: retainedOwn, previousLeafId: null };

  const clean = slots.find(
    (s) => s.currentLeafId === null && s.retainedLeafId === null,
  );
  if (clean) return { slot: clean, previousLeafId: null };
  if (slots.length < POOL_MAX_SIZE)
    return { slot: createSlot(), previousLeafId: null };

  // Retained buffers are cheaper to lose than bound ones: serialize, no evict.
  let retained: Slot | null = null;
  for (const s of slots) {
    if (s.currentLeafId !== null) continue;
    if (!retained || s.lastUsedAt < retained.lastUsedAt) retained = s;
  }
  if (retained) return { slot: retained, previousLeafId: null };

  let best: Slot | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const s of slots) {
    if (s.currentLeafId === leafId) return { slot: s, previousLeafId: null };
    const score = evictionScore(s);
    if (score < bestScore) {
      bestScore = score;
      best = s;
    }
  }
  if (!best) throw new Error("No renderer slot available");
  const chosen = best;
  return { slot: chosen, previousLeafId: chosen.currentLeafId };
}

export type AcquireParams = {
  textMeasurement: TerminalUnicodeProfile;
  leafId: number;
  container: HTMLDivElement;
  snapshot: string | null;
  drainRing: (write: (bytes: Uint8Array) => void) => boolean;
  shellExited: boolean;
  cols: number;
  rows: number;
  registerOsc: (term: Terminal) => (() => void)[];
};

export function acquireSlot(params: AcquireParams): Slot | null {
  const existing = slots.find((s) => s.currentLeafId === params.leafId);
  if (existing) {
    rewireSlot(existing, params);
    return existing;
  }

  const pick = pickSlotFor(params.leafId);
  if (pick.previousLeafId !== null) {
    adapter?.evictLeaf(pick.previousLeafId);
  }
  if (
    pick.slot.currentLeafId !== null &&
    pick.slot.currentLeafId !== params.leafId
  ) {
    detachSlotFromLeaf(pick.slot, false);
  }
  // Leave in-flight writes with their original parser and handlers. New PTY
  // output goes into the old leaf's ring until the next acquisition attempt.
  if (
    pick.slot.retainedLeafId !== params.leafId &&
    (pick.slot.pendingTerminalWrites > 0 || pick.slot.restoring)
  ) {
    pick.slot.drainingForEviction = true;
    return null;
  }
  if (
    pick.slot.retainedLeafId !== null &&
    pick.slot.retainedLeafId !== params.leafId
  ) {
    adapter?.storeSnapshot(pick.slot.retainedLeafId, serializeSlot(pick.slot));
    discardRetention(pick.slot);
  }
  bindSlot(pick.slot, params);
  return pick.slot;
}

function discardRetention(slot: Slot): void {
  slot.retainedLeafId = null;
  for (const d of slot.oscDisposers) {
    try {
      d();
    } catch {}
  }
  slot.oscDisposers = [];
}

function bindSlot(slot: Slot, p: AcquireParams): void {
  const binding = ++slot.binding;
  const fast = slot.retainedLeafId === p.leafId;
  const stale =
    !slot.webglAddon ||
    slot.parked ||
    performance.now() - slot.lastUsedAt > SLOT_STALE_MS;
  const hadWebgl = !!slot.webglAddon;
  slot.retainedLeafId = null;
  slot.currentLeafId = p.leafId;
  slot.drainingForEviction = false;
  slot.lastUsedAt = performance.now();

  cancelPendingUnhide(slot);
  cancelWebglReap(slot);
  cancelSlotReap(slot);
  unparkSlotHost(slot);
  if (!fast) {
    slot.host.style.visibility = "hidden";
    if (hadWebgl) disposeSlotWebgl(slot);
  }

  if (slot.host.parentNode !== p.container) {
    p.container.appendChild(slot.host);
  }

  slot.term.options.disableStdin = p.shellExited;
  configureTerminalUnicode(slot.term, IS_WINDOWS, p.textMeasurement);

  if (!fast) {
    setSlotNativeCursorSuppressed(slot, false);
    slot.customCursorColor = false;
    slot.term.options.theme = buildTerminalTheme();
    slot.term.clear();
    slot.term.reset();
    slot.noopSynchronizedOutputPrimed = false;
    resetSlotCursorVisibility(slot);

    if (
      p.cols > 0 &&
      p.rows > 0 &&
      (slot.term.cols !== p.cols || slot.term.rows !== p.rows)
    ) {
      slot.term.resize(p.cols, p.rows);
    }

    for (const dispose of slot.oscDisposers) dispose();
    slot.oscDisposers = p.registerOsc(slot.term);
    // A public xterm reset leaves cursor visibility intact. A fresh shell
    // starts visible; a snapshot supplies its own DEC visibility and style.
    writeToSlot(slot, p.snapshot || "\x1b[?25h");
  }

  let buffered = false;
  const overflow = p.drainRing((bytes) => {
    buffered = true;
    writeToSlot(slot, bytes);
  });
  slot.lastCols = p.cols;
  slot.lastRows = p.rows;
  setupResizeObserver(slot, p);
  const finishBind = () => {
    if (slot.binding !== binding) return;
    slot.restoring = false;
    if (slot.currentLeafId !== p.leafId || slot.parked) return;
    // Measure using the renderer that will actually paint the first frame.
    if (!attachWebgl(slot)) refitSlot(slot);
    applyCursorRenderingOnSlot(slot, adapter?.isLeafFocused(p.leafId) ?? false);
    if (overflow && !p.shellExited && isAltScreen(slot)) {
      adapter?.resolveLeaf(p.leafId)?.kickPty(slot.term.cols, slot.term.rows);
    }
    if (slot.host.style.visibility === "hidden") {
      revealAfterPaint(slot);
    } else {
      if (stale) {
        slot.term.refresh(0, slot.term.rows - 1);
      }
      if (adapter?.isLeafFocused(p.leafId)) slot.term.focus();
    }
  };
  if (slot.restoring || buffered || (!fast && p.snapshot)) {
    // Cursor-addressed output belongs to the grid size at the checkpoint.
    // Resize only once both the saved buffer and its subsequent writes parse.
    slot.restoring = true;
    slot.term.write("", finishBind);
  } else {
    finishBind();
  }
}

function revealAfterPaint(slot: Slot): void {
  // Parser completion alone cannot show that the canvas belongs to the new
  // leaf. xterm fires onRender after drawing, in the same frame as the paint.
  cancelPendingUnhide(slot);
  const finish = () => {
    cancelPendingUnhide(slot);
    slot.host.style.visibility = "";
    scheduleSlotImeAnchorSync(slot);
    scheduleSlotCursorOverlaySync(slot);
    const leafId = slot.currentLeafId;
    if (leafId !== null && adapter?.isLeafFocused(leafId)) slot.term.focus();
  };
  const render = slot.term.onRender(finish);
  const deadline = setTimeout(finish, 120);
  slot.pendingReveal = { dispose: render.dispose, deadline };
  slot.term.refresh(0, slot.term.rows - 1);
}

function cancelPendingUnhide(slot: Slot): void {
  if (!slot.pendingReveal) return;
  slot.pendingReveal.dispose();
  clearTimeout(slot.pendingReveal.deadline);
  slot.pendingReveal = null;
}

function bindSlotImeAnchorSync(slot: Slot): void {
  const textarea = slot.term.textarea;
  if (!textarea) return;

  const syncNow = () => syncSlotImeAnchor(slot);
  const syncAfterXterm = () => {
    syncSlotImeAnchor(slot);
    scheduleSlotImeAnchorPostTick(slot);
    scheduleSlotImeAnchorSync(slot);
  };
  const syncOnImeKey = (event: KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229) syncAfterXterm();
  };
  // Freeze the TUI's logical cursor for the composition. xterm keeps writing
  // the PTY cursor into inline styles, while the CSS pin keeps WebView2's IME
  // anchor on this locked cell until composition ends.
  const onCompositionBegin = () => {
    slot.imeComposing = true;
    slot.imeCompositionCursor = resolveTerminalImeAnchorCursor(slot.term);
    setTerminalImeCompositionActive(slot.term, true);
    syncSlotImeAnchor(slot);
  };
  const onCompositionFinish = () => {
    const wasComposing = slot.imeComposing;
    resetSlotImeComposition(slot);
    if (wasComposing) markSlotCursorMotionIntent(slot);
    scheduleSlotImeAnchorSync(slot);
  };
  const syncSoon = () => {
    if (!slot.imeComposing) scheduleSlotImeAnchorSync(slot);
  };
  textarea.addEventListener("compositionstart", onCompositionBegin, true);
  textarea.addEventListener("compositionend", onCompositionFinish);
  textarea.addEventListener("compositionstart", syncAfterXterm);
  textarea.addEventListener("compositionupdate", syncNow, true);
  textarea.addEventListener("compositionupdate", syncAfterXterm);
  textarea.addEventListener("focus", syncNow);
  textarea.addEventListener("blur", onCompositionFinish);
  textarea.addEventListener("keydown", syncOnImeKey, true);
  const cursorMoveDisposable = slot.term.onCursorMove(syncSoon);
  const writeParsedDisposable = slot.term.onWriteParsed(syncSoon);
  const scrollDisposable = slot.term.onScroll(syncSoon);

  slot.imeDisposers.push(
    () =>
      textarea.removeEventListener(
        "compositionstart",
        onCompositionBegin,
        true,
      ),
    () => textarea.removeEventListener("compositionend", onCompositionFinish),
    () => textarea.removeEventListener("compositionstart", syncAfterXterm),
    () => textarea.removeEventListener("compositionupdate", syncNow, true),
    () => textarea.removeEventListener("compositionupdate", syncAfterXterm),
    () => textarea.removeEventListener("focus", syncNow),
    () => textarea.removeEventListener("blur", onCompositionFinish),
    () => textarea.removeEventListener("keydown", syncOnImeKey, true),
    () => cursorMoveDisposable.dispose(),
    () => writeParsedDisposable.dispose(),
    () => scrollDisposable.dispose(),
  );
}

function syncSlotImeAnchor(slot: Slot): void {
  if (slot.currentLeafId === null || slot.parked) return;
  syncTerminalImeAnchor(slot.term, slot.imeCompositionCursor);
}

function resetSlotImeComposition(slot: Slot): void {
  slot.imeComposing = false;
  slot.imeCompositionCursor = null;
  setTerminalImeCompositionActive(slot.term, false);
}

function scheduleSlotImeAnchorSync(slot: Slot): void {
  if (slot.imeRaf !== null || slot.currentLeafId === null || slot.parked)
    return;
  if (typeof requestAnimationFrame !== "function") {
    syncSlotImeAnchor(slot);
    return;
  }
  slot.imeRaf = requestAnimationFrame(() => {
    slot.imeRaf = null;
    syncSlotImeAnchor(slot);
  });
}

function scheduleSlotImeAnchorPostTick(slot: Slot): void {
  if (slot.currentLeafId === null || slot.parked) return;
  if (slot.imeTimer !== null) clearTimeout(slot.imeTimer);
  slot.imeTimer = setTimeout(() => {
    slot.imeTimer = null;
    syncSlotImeAnchor(slot);
    scheduleSlotImeAnchorSync(slot);
  }, 0);
}

function cancelSlotImeAnchorSync(slot: Slot): void {
  if (slot.imeRaf !== null) {
    cancelAnimationFrame(slot.imeRaf);
    slot.imeRaf = null;
  }
  if (slot.imeTimer !== null) {
    clearTimeout(slot.imeTimer);
    slot.imeTimer = null;
  }
}

function bindSlotCursorControlInterceptors(slot: Slot): void {
  const setColor = slot.term.parser.registerOscHandler(12, (data) => {
    if (data === "?" && slot.maskedCursor) {
      const leaf = slot.currentLeafId ?? slot.retainedLeafId;
      if (leaf !== null) {
        adapter
          ?.resolveLeaf(leaf)
          ?.writeToPty(formatOscColorReply(12, slot.maskedCursor.cursor.css));
      }
      return true;
    }
    if (data !== "?") {
      setSlotNativeCursorSuppressed(slot, false);
      slot.customCursorColor = true;
    }
    return false;
  });
  const resetColor = slot.term.parser.registerOscHandler(112, () => {
    setSlotNativeCursorSuppressed(slot, false);
    slot.customCursorColor = false;
    return false;
  });
  // xterm 6 answers DECRQSS from the preference even after parsing DECSCUSR.
  const queryStyle = slot.term.parser.registerDcsHandler(
    { intermediates: "$", final: "q" },
    (data) => {
      const style = explicitCursorStyle(slot.term);
      const leaf = slot.currentLeafId ?? slot.retainedLeafId;
      if (data !== " q" || style === undefined || leaf === null) return false;
      adapter?.resolveLeaf(leaf)?.writeToPty(`\x1bP1$r${style} q\x1b\\`);
      return true;
    },
  );
  slot.cursorDisposers.push(
    () => setColor.dispose(),
    () => resetColor.dispose(),
    () => queryStyle.dispose(),
  );
}

function bindSlotCursorOverlaySync(slot: Slot): void {
  const syncSoon = () => scheduleSlotCursorOverlaySync(slot);
  const renderDisposable = slot.term.onRender(syncSoon);
  const writeParsedDisposable = slot.term.onWriteParsed(syncSoon);
  const scrollDisposable = slot.term.onScroll(() => {
    resetSlotCursorMotion(slot);
    scheduleSlotCursorOverlaySync(slot);
  });
  slot.cursorDisposers.push(
    () => renderDisposable.dispose(),
    () => writeParsedDisposable.dispose(),
    () => scrollDisposable.dispose(),
  );
}

function syncSlotCursorOverlay(slot: Slot): void {
  const strategy = getTerminalCursorRenderStrategy(cursorAnimation);
  const overlayStrategy =
    strategy === "overlay" && !cursorModes(slot.term)?.cursorStyle;
  const hasOwner = slot.currentLeafId !== null || slot.retainedLeafId !== null;
  const inactiveStyle = overlayStrategy ? "none" : "outline";
  if (slot.term.options.cursorInactiveStyle !== inactiveStyle) {
    slot.term.options.cursorInactiveStyle = inactiveStyle;
  }
  setSlotNativeCursorSuppressed(slot, overlayStrategy && hasOwner);

  if (!overlayStrategy || !hasOwner) {
    hideSlotCursorOverlay(slot);
    return;
  }

  const leafId = slot.currentLeafId;
  const focused = leafId !== null && (adapter?.isLeafFocused(leafId) ?? false);
  if (
    !shouldShowTerminalCursorOverlay({
      strategy,
      hasOwner,
      hasLiveLeaf: leafId !== null,
      parked: slot.parked,
      windowActive,
      cursorVisible: !isXtermCursorHidden(slot.term),
      hostVisible: slot.host.style.visibility !== "hidden",
    })
  ) {
    hideSlotCursorOverlay(slot);
    return;
  }

  const now = cursorNow();
  const explicitMotion = now <= slot.cursorMotionIntentUntil;
  const suppressedMotion = now <= slot.cursorMotionSuppressUntil;
  const alternateScreen = isAltScreen(slot);
  const visualCursor = resolveSlotVisualCursor(slot);
  if (!visualCursor) {
    hideSlotCursorOverlay(slot);
    return;
  }

  const screen = slot.term.element?.querySelector<HTMLElement>(".xterm-screen");
  if (!screen?.isConnected) {
    hideSlotCursorOverlay(slot);
    return;
  }

  const screenWidth = dimensionFromStyleOrRect(screen, "width");
  const screenHeight = dimensionFromStyleOrRect(screen, "height");
  const box = computeTerminalCursorOverlayBox({
    shape: cursorShape,
    cursorWidth,
    cols: slot.term.cols,
    rows: slot.term.rows,
    cursorX: visualCursor.cursorX,
    cursorY: visualCursor.cursorY,
    screenWidth,
    screenHeight,
  });
  if (!box) {
    hideSlotCursorOverlay(slot);
    return;
  }

  const nextGrid = {
    cursorX: visualCursor.cursorX,
    cursorY: visualCursor.cursorY,
  };
  const sameGrid = isSameTerminalCursorGrid(
    slot.cursorOverlayLastGrid,
    nextGrid,
  );
  const animateMotion = shouldAnimateTerminalCursorMotion({
    preference: cursorSmoothCaretAnimation,
    previous: slot.cursorOverlayLastGrid,
    next: nextGrid,
    explicit: explicitMotion,
    alternateScreen,
    composing: slot.imeComposing,
    reducedMotion,
    suppressed: suppressedMotion,
  });
  if (animateMotion) {
    slot.cursorMotionTransitionUntil =
      now + TERMINAL_CURSOR_MOTION_TRANSITION_MS;
    scheduleSlotCursorOverlayMotionEnd(slot);
  }
  const useMotionClass =
    focused &&
    (animateMotion || (sameGrid && now <= slot.cursorMotionTransitionUntil));

  syncSlotCursorOverlayMask(
    slot,
    screen,
    visualCursor.maskColor
      ? computeTerminalCursorOverlayBox({
          shape: "block",
          cursorWidth,
          cols: slot.term.cols,
          rows: slot.term.rows,
          cursorX: visualCursor.cursorX,
          cursorY: visualCursor.cursorY,
          screenWidth,
          screenHeight,
        })
      : null,
    visualCursor.maskColor,
  );
  const overlay = ensureSlotCursorOverlay(slot, screen);
  const visual = ensureSlotCursorOverlayVisual(slot, overlay);
  setOverlayStyle(
    visual.style,
    "background",
    slot.maskedCursor?.cursor.css ?? "var(--terminal-cursor)",
  );
  const overlayClassName = [
    "kite-terminal-cursor-overlay",
    useMotionClass ? "kite-terminal-cursor-overlay-motion" : "",
  ]
    .filter(Boolean)
    .join(" ");
  const visualClassName = [
    "kite-terminal-cursor-overlay-visual",
    `kite-terminal-cursor-overlay-${cursorAnimation}`,
    `kite-terminal-cursor-overlay-${cursorShape}`,
    focused ? "" : "kite-terminal-cursor-overlay-inactive",
  ]
    .filter(Boolean)
    .join(" ");
  if (overlay.className !== overlayClassName) {
    overlay.className = overlayClassName;
  }
  if (visual.className !== visualClassName) visual.className = visualClassName;
  setOverlayStyle(overlay.style, "display", "block");
  setOverlayStyle(overlay.style, "left", "0px");
  setOverlayStyle(overlay.style, "top", "0px");
  setOverlayStyle(
    overlay.style,
    "transform",
    `translate3d(${box.left}px, ${box.top}px, 0)`,
  );
  setOverlayStyle(overlay.style, "width", `${box.width}px`);
  setOverlayStyle(overlay.style, "height", `${box.height}px`);
  setOverlayStyle(
    overlay.style,
    "willChange",
    useMotionClass ? "transform" : "",
  );
  slot.cursorOverlayLastGrid = nextGrid;
}

type SlotVisualCursor = {
  cursorX: number;
  cursorY: number;
  maskColor: string | null;
};

function resolveSlotVisualCursor(slot: Slot): SlotVisualCursor | null {
  const buffer = slot.term.buffer.active;
  const cursor = resolveTerminalCursorViewportPosition({
    cols: slot.term.cols,
    rows: slot.term.rows,
    cursorX: buffer.cursorX,
    cursorY: buffer.cursorY,
    baseY: buffer.baseY,
    viewportY: buffer.viewportY,
  });
  return cursor ? slotVisualCursor(slot, cursor.cursorX, cursor.cursorY) : null;
}

function slotVisualCursor(
  slot: Slot,
  cursorX: number,
  cursorY: number,
): SlotVisualCursor {
  const x = Math.max(0, Math.min(slot.term.cols - 1, Math.trunc(cursorX)));
  const y = Math.max(0, Math.min(slot.term.rows - 1, Math.trunc(cursorY)));
  const buffer = slot.term.buffer.active;
  const cell = buffer.getLine(buffer.viewportY + y)?.getCell(x);
  return {
    cursorX: x,
    cursorY: y,
    maskColor: terminalCursorMaskColor(cell, (index) =>
      xtermPaletteColor(slot.term, index),
    ),
  };
}

function setOverlayStyle(
  style: CSSStyleDeclaration,
  property:
    | "background"
    | "display"
    | "left"
    | "top"
    | "transform"
    | "width"
    | "height"
    | "willChange",
  value: string,
): void {
  if (style[property] !== value) style[property] = value;
}

function scheduleSlotCursorOverlaySync(slot: Slot): void {
  if (slot.cursorOverlayRaf !== null) return;
  if (typeof requestAnimationFrame !== "function") {
    syncSlotCursorOverlay(slot);
    return;
  }
  slot.cursorOverlayRaf = requestAnimationFrame(() => {
    slot.cursorOverlayRaf = null;
    syncSlotCursorOverlay(slot);
  });
}

function cancelSlotCursorOverlaySync(slot: Slot): void {
  if (slot.cursorOverlayRaf === null) return;
  cancelAnimationFrame(slot.cursorOverlayRaf);
  slot.cursorOverlayRaf = null;
}

function ensureSlotCursorOverlay(
  slot: Slot,
  screen: HTMLElement,
): HTMLDivElement {
  let overlay = slot.cursorOverlay;
  if (!overlay) {
    overlay = document.createElement("div");
    overlay.setAttribute("aria-hidden", "true");
    slot.cursorOverlay = overlay;
  }
  if (overlay.parentElement !== screen) screen.appendChild(overlay);
  return overlay;
}

function ensureSlotCursorOverlayVisual(
  slot: Slot,
  overlay: HTMLDivElement,
): HTMLDivElement {
  let visual = slot.cursorOverlayVisual;
  if (!visual) {
    visual = document.createElement("div");
    slot.cursorOverlayVisual = visual;
  }
  if (visual.parentElement !== overlay) overlay.appendChild(visual);
  return visual;
}

function syncSlotCursorOverlayMask(
  slot: Slot,
  screen: HTMLElement,
  box: TerminalCursorOverlayBox | null,
  color: string | null,
): void {
  if (!box || !color) {
    hideSlotCursorOverlayMask(slot);
    return;
  }
  let mask = slot.cursorOverlayMask;
  if (!mask) {
    mask = document.createElement("div");
    mask.setAttribute("aria-hidden", "true");
    slot.cursorOverlayMask = mask;
  }
  if (mask.className !== "kite-terminal-cursor-overlay-mask") {
    mask.className = "kite-terminal-cursor-overlay-mask";
  }
  if (mask.parentElement !== screen) screen.appendChild(mask);
  setOverlayStyle(mask.style, "background", color);
  setOverlayStyle(mask.style, "display", "block");
  setOverlayStyle(mask.style, "left", "0px");
  setOverlayStyle(mask.style, "top", "0px");
  setOverlayStyle(
    mask.style,
    "transform",
    `translate3d(${box.left}px, ${box.top}px, 0)`,
  );
  setOverlayStyle(mask.style, "width", `${box.width}px`);
  setOverlayStyle(mask.style, "height", `${box.height}px`);
}

function hideSlotCursorOverlayMask(slot: Slot): void {
  if (slot.cursorOverlayMask) slot.cursorOverlayMask.style.display = "none";
}

function hideSlotCursorOverlay(slot: Slot): void {
  cancelSlotCursorOverlayMotionEnd(slot);
  if (slot.cursorOverlay) {
    slot.cursorOverlay.style.display = "none";
    slot.cursorOverlay.style.willChange = "";
  }
  slot.cursorOverlayLastGrid = null;
  hideSlotCursorOverlayMask(slot);
}

function disposeSlotCursorOverlay(slot: Slot): void {
  cancelSlotCursorOverlaySync(slot);
  cancelSlotCursorOverlayMotionEnd(slot);
  slot.cursorOverlay?.remove();
  slot.cursorOverlay = null;
  slot.cursorOverlayVisual = null;
  slot.cursorOverlayMask?.remove();
  slot.cursorOverlayMask = null;
}

function scheduleSlotCursorOverlayMotionEnd(slot: Slot): void {
  cancelSlotCursorOverlayMotionEnd(slot);
  slot.cursorOverlayMotionTimer = setTimeout(() => {
    slot.cursorOverlayMotionTimer = null;
    slot.cursorMotionTransitionUntil = 0;
    scheduleSlotCursorOverlaySync(slot);
  }, TERMINAL_CURSOR_MOTION_TRANSITION_MS);
}

function cancelSlotCursorOverlayMotionEnd(slot: Slot): void {
  if (slot.cursorOverlayMotionTimer === null) return;
  clearTimeout(slot.cursorOverlayMotionTimer);
  slot.cursorOverlayMotionTimer = null;
}

function cursorNow(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function markSlotCursorMotionIntent(slot: Slot): void {
  slot.cursorMotionIntentUntil = cursorNow() + TERMINAL_CURSOR_MOTION_INTENT_MS;
}

function suppressSlotCursorMotion(slot: Slot): void {
  slot.cursorMotionSuppressUntil =
    cursorNow() + TERMINAL_CURSOR_MOTION_SUPPRESS_MS;
}

function resetSlotCursorMotion(slot: Slot): void {
  cancelSlotCursorOverlayMotionEnd(slot);
  slot.cursorOverlayLastGrid = null;
  slot.cursorMotionIntentUntil = 0;
  slot.cursorMotionSuppressUntil =
    cursorNow() + TERMINAL_CURSOR_MOTION_SUPPRESS_MS;
  slot.cursorMotionTransitionUntil = 0;
}

export function resetSlotCursorVisibility(slot: Slot): void {
  resetSlotCursorMotion(slot);
  scheduleSlotCursorOverlaySync(slot);
}

function setSlotNativeCursorSuppressed(slot: Slot, suppressed: boolean): void {
  if (suppressed === !!slot.maskedCursor) return;
  const theme = (slot.term as TerminalCursorInternals)._core?._themeService;
  if (!theme) return;
  const saved = slot.maskedCursor;
  slot.maskedCursor = suppressed
    ? { cursor: theme.colors.cursor, cursorAccent: theme.colors.cursorAccent }
    : null;
  slot.host.classList.toggle("kite-terminal-overlay-cursor-active", suppressed);
  // WebGL draws its cursor on the text canvas. Change just its two colors so
  // handing rendering back to the application preserves the live ANSI palette.
  theme.modifyColors((colors) => {
    colors.cursor = saved?.cursor ?? colors.background;
    colors.cursorAccent = saved?.cursorAccent ?? colors.background;
  });
}

type XtermColor = { css: string; rgba: number };
type CursorColors = {
  background: XtermColor;
  cursor: XtermColor;
  cursorAccent: XtermColor;
};

type TerminalCursorInternals = Terminal & {
  _core?: {
    coreService?: {
      decPrivateModes?: {
        cursorBlink?: boolean;
        cursorStyle?: "bar" | "block" | "underline";
      };
      isCursorHidden?: boolean;
    };
    _themeService?: {
      colors: CursorColors & { ansi?: { css?: string }[] };
      modifyColors: (update: (colors: CursorColors) => void) => void;
    };
  };
};

function isXtermCursorHidden(term: Terminal): boolean {
  return (
    (term as TerminalCursorInternals)._core?.coreService?.isCursorHidden ===
    true
  );
}

function cursorModes(term: Terminal) {
  return (term as TerminalCursorInternals)._core?.coreService?.decPrivateModes;
}

function explicitCursorStyle(term: Terminal): number | undefined {
  const modes = cursorModes(term);
  if (!modes?.cursorStyle) return undefined;
  const steady = { block: 2, underline: 4, bar: 6 }[modes.cursorStyle];
  return steady - (modes.cursorBlink ? 1 : 0);
}

export function serializeCursorModes(term: Terminal): string {
  const visibility = isXtermCursorHidden(term) ? "\x1b[?25l" : "\x1b[?25h";
  const style = explicitCursorStyle(term);
  return style === undefined ? visibility : `${visibility}\x1b[${style} q`;
}

function xtermPaletteColor(term: Terminal, index: number): string | null {
  return (
    (term as TerminalCursorInternals)._core?._themeService?.colors?.ansi?.[
      index
    ]?.css ?? null
  );
}

function dimensionFromStyleOrRect(
  element: HTMLElement,
  property: "width" | "height",
): number {
  const styled = Number.parseFloat(element.style[property]);
  if (Number.isFinite(styled) && styled > 0) return styled;
  const rect = element.getBoundingClientRect();
  return property === "width" ? rect.width : rect.height;
}

function rewireSlot(slot: Slot, p: AcquireParams): void {
  slot.lastUsedAt = performance.now();
  unparkSlotHost(slot);
  if (slot.host.parentNode !== p.container) {
    p.container.appendChild(slot.host);
  }
  setupResizeObserver(slot, p);
  refitSlot(slot);
  applyCursorRenderingOnSlot(slot, adapter?.isLeafFocused(p.leafId) ?? false);
}

function setupResizeObserver(slot: Slot, p: AcquireParams): void {
  slot.observer?.disconnect();
  if (slot.fitTimer) clearTimeout(slot.fitTimer);
  if (slot.ptyTimer) clearTimeout(slot.ptyTimer);
  slot.fitTimer = null;
  slot.ptyTimer = null;

  const container = p.container;
  const flushPty = () => {
    slot.ptyTimer = null;
    if (slot.currentLeafId !== p.leafId) return;
    syncPtyDimensions(slot);
  };

  slot.observer = new ResizeObserver(() => {
    if (slot.parked || slot.restoring) return;
    if (slot.fitTimer) clearTimeout(slot.fitTimer);
    slot.fitTimer = setTimeout(() => {
      slot.fitTimer = null;
      if (slot.currentLeafId !== p.leafId || slot.parked || slot.restoring)
        return;
      const w = container.clientWidth;
      const h = container.clientHeight;
      if (w === slot.lastW && h === slot.lastH) return;
      slot.lastW = w;
      slot.lastH = h;
      slot.fitAddon.fit();
      syncSlotImeAnchor(slot);
      resetSlotCursorMotion(slot);
      scheduleSlotCursorOverlaySync(slot);
      if (slot.ptyTimer) clearTimeout(slot.ptyTimer);
      slot.ptyTimer = setTimeout(flushPty, PTY_RESIZE_DEBOUNCE_MS);
    }, FIT_DEBOUNCE_MS);
  });
  slot.observer.observe(container);
}

type SerializeOutput = {
  snapshot: string | null;
  cols: number;
  rows: number;
};

export type ReleaseOutput = { cols: number; rows: number };

export function releaseSlot(leafId: number): ReleaseOutput | null {
  const slot = slots.find((s) => s.currentLeafId === leafId);
  if (!slot) return null;
  if (!slot.restoring) syncPtyDimensions(slot);
  detachSlotFromLeaf(slot, true);
  return { cols: slot.term.cols, rows: slot.term.rows };
}

function serializeSlot(slot: Slot): SerializeOutput {
  let snapshot: string | null = null;
  try {
    const cap = Math.min(
      SNAPSHOT_SCROLLBACK_CAP,
      usePreferencesStore.getState().terminalScrollback,
    );
    snapshot =
      slot.serializeAddon.serialize({ scrollback: cap }) +
      serializeTerminalMouseEncoding(slot.term) +
      serializeCursorModes(slot.term);
    const color =
      slot.maskedCursor?.cursor ??
      (slot.term as TerminalCursorInternals)._core?._themeService?.colors
        .cursor;
    if (slot.customCursorColor && color)
      snapshot += formatOscColorReply(12, color.css);
  } catch (e) {
    console.warn("[kite] serialize failed:", e);
  }
  return {
    snapshot,
    cols: slot.term.cols,
    rows: slot.term.rows,
  };
}

function detachSlotFromLeaf(slot: Slot, retain: boolean): void {
  if (retain && slot.currentLeafId !== null) {
    slot.retainedLeafId = slot.currentLeafId;
    parkSlotHost(slot);
  } else {
    discardRetention(slot);
    unparkSlotHost(slot);
    if (slot.host.parentNode !== getRecycler()) {
      getRecycler().appendChild(slot.host);
    }
  }

  slot.observer?.disconnect();
  slot.observer = null;
  if (slot.fitTimer) clearTimeout(slot.fitTimer);
  if (slot.ptyTimer) clearTimeout(slot.ptyTimer);
  slot.fitTimer = null;
  slot.ptyTimer = null;

  cancelPendingUnhide(slot);
  cancelSlotImeAnchorSync(slot);
  resetSlotImeComposition(slot);
  cancelSlotCursorOverlaySync(slot);
  disposeSlotCursorOverlay(slot);

  slot.currentLeafId = null;
  syncSlotCursorOverlay(slot);
  slot.lastUsedAt = performance.now();
  scheduleWebglReap(slot);
  scheduleSlotReap(slot);
}

// display:none makes xterm's IntersectionObserver pause rendering while the
// buffer keeps parsing writes; visibility:hidden would not (geometry remains).
function parkSlotHost(slot: Slot): void {
  if (slot.parked) return;
  slot.parked = true;
  // A bind that parked on the same tick may still have unhide frames queued;
  // letting them run would attach WebGL to a display:none host.
  cancelPendingUnhide(slot);
  applyCursorRenderingOnSlot(slot, false);
  hideSlotCursorOverlay(slot);
  slot.host.style.display = "none";
}

function unparkSlotHost(slot: Slot): void {
  if (!slot.parked) return;
  slot.parked = false;
  slot.host.style.display = "";
  scheduleSlotCursorOverlaySync(slot);
}

function scheduleWebglReap(slot: Slot): void {
  cancelWebglReap(slot);
  if (!slot.webglAddon) return;
  slot.webglReapTimer = setTimeout(() => {
    slot.webglReapTimer = null;
    if (slot.currentLeafId === null || slot.parked) {
      disposeSlotWebgl(slot);
      slot.lastW = -1;
    }
  }, WEBGL_REAP_GRACE_MS);
}

function cancelWebglReap(slot: Slot): void {
  if (slot.webglReapTimer !== null) {
    clearTimeout(slot.webglReapTimer);
    slot.webglReapTimer = null;
  }
}

function scheduleSlotReap(slot: Slot): void {
  cancelSlotReap(slot);
  slot.slotReapTimer = setTimeout(() => {
    slot.slotReapTimer = null;
    reapIdleSlot(slot);
  }, SLOT_REAP_GRACE_MS);
}

function cancelSlotReap(slot: Slot): void {
  if (slot.slotReapTimer !== null) {
    clearTimeout(slot.slotReapTimer);
    slot.slotReapTimer = null;
  }
}

function reapIdleSlot(slot: Slot): void {
  if (slot.currentLeafId !== null) return;
  const idle = slots.filter((s) => s.currentLeafId === null);
  if (idle.length <= IDLE_SLOTS_KEEP_WARM) return;
  idle.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
  const surplus = idle.slice(0, idle.length - IDLE_SLOTS_KEEP_WARM);
  if (!surplus.includes(slot)) return;
  if (slot.pendingTerminalWrites || slot.restoring) {
    scheduleSlotReap(slot);
    return;
  }
  if (slot.retainedLeafId !== null) {
    adapter?.storeSnapshot(slot.retainedLeafId, serializeSlot(slot));
  }
  disposeSlot(slot);
}

function disposeSlot(slot: Slot): void {
  slot.disposeConptyDomWidths?.();
  slot.binding++;
  slot.currentLeafId = null;
  slot.retainedLeafId = null;
  cancelSlotReap(slot);
  cancelWebglReap(slot);
  cancelPendingUnhide(slot);
  cancelSlotImeAnchorSync(slot);
  resetSlotImeComposition(slot);
  cancelSlotCursorOverlaySync(slot);
  if (slot.fitTimer) clearTimeout(slot.fitTimer);
  if (slot.ptyTimer) clearTimeout(slot.ptyTimer);
  slot.fitTimer = null;
  slot.ptyTimer = null;
  slot.observer?.disconnect();
  slot.observer = null;
  for (const d of slot.oscDisposers) {
    try {
      d();
    } catch {}
  }
  slot.oscDisposers = [];
  for (const d of slot.inputDisposers) d();
  slot.inputDisposers = [];
  for (const d of slot.imeDisposers) {
    try {
      d();
    } catch {}
  }
  slot.imeDisposers = [];
  for (const d of slot.cursorDisposers) {
    try {
      d();
    } catch {}
  }
  slot.cursorDisposers = [];
  setSlotNativeCursorSuppressed(slot, false);
  disposeSlotCursorOverlay(slot);
  disposeSlotWebgl(slot);
  try {
    slot.term.dispose();
  } catch (e) {
    console.warn("[kite] slot dispose failed:", e);
  }
  slot.host.remove();
  const i = slots.indexOf(slot);
  if (i >= 0) slots.splice(i, 1);
}

const WEBGL_RECOVERY_DELAY_MS = 250;
// Below this a re-shown slot is fresh enough to trust; above it, repaint on
// unhide to defeat silent GPU/context staleness.
const SLOT_STALE_MS = 10_000;
const WEBGL_REAP_GRACE_MS = 30_000;
const SLOT_REAP_GRACE_MS = 45_000;
const IDLE_SLOTS_KEEP_WARM = 1;

function attachWebgl(slot: Slot): boolean {
  if (slot.webglAddon || slot.parked || !slot.term.element) return false;
  if (!usePreferencesStore.getState().terminalWebglEnabled) return false;
  const elem = slot.term.element;
  const before = new Set<HTMLCanvasElement>(
    elem.querySelectorAll<HTMLCanvasElement>("canvas"),
  );
  try {
    const webgl = new WebglAddon();
    const recover = () => {
      if (slot.webglAddon !== webgl) return;
      const binding = slot.binding;
      disposeSlotWebgl(slot);
      refitSlot(slot);
      if (slot.currentLeafId === null || slot.parked) return;
      slot.term.refresh(0, slot.term.rows - 1);
      // Recovery: WebKit may transiently lose contexts on sleep/wake or GPU
      // reset; without re-attach the slot would silently fall back to DOM
      // forever. Defer past WebKit's reset window before retrying.
      setTimeout(() => {
        if (slot.binding !== binding || slot.webglAddon || slot.currentLeafId === null || slot.parked)
          return;
        if (!usePreferencesStore.getState().terminalWebglEnabled) return;
        attachWebgl(slot);
        if (slot.webglAddon) {
          try {
            slot.term.refresh(0, slot.term.rows - 1);
          } catch {}
        }
      }, WEBGL_RECOVERY_DELAY_MS);
    };
    webgl.onContextLoss(recover);
    slot.term.loadAddon(webgl);
    const after = elem.querySelectorAll<HTMLCanvasElement>("canvas");
    const added: HTMLCanvasElement[] = [];
    for (const c of after) if (!before.has(c)) added.push(c);
    slot.webglAddon = webgl;
    slot.webglCanvases = added;
    // The addon waits three seconds for driver recovery. Keep the live grid
    // visible through DOM rendering while the GPU is unavailable.
    const lost = () => queueMicrotask(recover);
    for (const canvas of added) canvas.addEventListener("webglcontextlost", lost);
    slot.removeContextLossListener = () => {
      for (const canvas of added) canvas.removeEventListener("webglcontextlost", lost);
    };
    refitSlot(slot);
    return true;
  } catch (e) {
    console.warn("[kite-webgl] unavailable:", e);
    return false;
  }
}

function disposeSlotWebgl(slot: Slot): void {
  if (!slot.webglAddon) return;
  const addon = slot.webglAddon;
  slot.webglAddon = null;
  slot.removeContextLossListener?.();
  slot.removeContextLossListener = null;
  for (const canvas of slot.webglCanvases) releaseCanvasContext(canvas);
  slot.webglCanvases = [];
  try {
    addon.dispose();
  } catch (e) {
    console.warn("[kite-webgl] dispose failed:", e);
  }
  try {
    const r = (
      addon as unknown as { _renderer?: Record<string, unknown> | null }
    )._renderer;
    if (r) {
      r._canvas = null;
      r._gl = null;
      r._charAtlas = null;
      r._atlas = null;
    }
    (
      addon as unknown as { _renderer?: unknown; _renderService?: unknown }
    )._renderer = null;
    (
      addon as unknown as { _renderer?: unknown; _renderService?: unknown }
    )._renderService = null;
  } catch {}
}

function releaseCanvasContext(canvas: HTMLCanvasElement): void {
  let gl: WebGL2RenderingContext | WebGLRenderingContext | null = null;
  try {
    gl = canvas.getContext("webgl2") as WebGL2RenderingContext | null;
  } catch {}
  if (!gl) {
    try {
      gl = canvas.getContext("webgl") as WebGLRenderingContext | null;
    } catch {}
  }
  if (gl) {
    try {
      const ext = gl.getExtension("WEBGL_lose_context");
      if (ext && !gl.isContextLost()) ext.loseContext();
    } catch {}
  }
  try {
    canvas.width = 0;
    canvas.height = 0;
  } catch {}
}

export function applyWebglPreference(enabled: boolean): void {
  for (const slot of slots) {
    if (enabled) {
      if (slot.currentLeafId !== null && !slot.parked && !slot.webglAddon) {
        attachWebgl(slot);
        if (slot.webglAddon) {
          try {
            slot.term.refresh(0, slot.term.rows - 1);
          } catch {}
        }
      }
      scheduleSlotCursorOverlaySync(slot);
    } else if (slot.webglAddon) {
      cancelWebglReap(slot);
      disposeSlotWebgl(slot);
      refitSlot(slot);
    }
  }
}

// Parked and retained slots can't be measured (display:none); poison lastW
// so the refit happens on unpark/rebind instead.
function refitSlot(slot: Slot): void {
  if (slot.parked || slot.currentLeafId === null || slot.restoring) {
    slot.lastW = -1;
    return;
  }
  slot.fitAddon.fit();
  syncSlotImeAnchor(slot);
  resetSlotCursorMotion(slot);
  scheduleSlotCursorOverlaySync(slot);
  slot.lastW = slot.host.parentElement?.clientWidth ?? -1;
  slot.lastH = slot.host.parentElement?.clientHeight ?? -1;
  syncPtyDimensions(slot);
}

function syncPtyDimensions(slot: Slot): void {
  if (slot.currentLeafId === null) return;
  if (slot.lastCols === slot.term.cols && slot.lastRows === slot.term.rows)
    return;
  slot.lastCols = slot.term.cols;
  slot.lastRows = slot.term.rows;
  adapter
    ?.resolveLeaf(slot.currentLeafId)
    ?.resizePty(slot.term.cols, slot.term.rows);
}

export function applyFontSize(size: number): void {
  for (const slot of slots) {
    if (slot.term.options.fontSize === size) continue;
    slot.term.options.fontSize = size;
    refitSlot(slot);
  }
}

export function applyLetterSpacing(spacing: number): void {
  for (const slot of slots) {
    if (slot.term.options.letterSpacing === spacing) continue;
    slot.term.options.letterSpacing = spacing;
    refitSlot(slot);
  }
}

export function applyFontFamily(
  codeFontFamily: string,
  cjkFontFamily: string,
): void {
  const resolved = resolveFontFamily(codeFontFamily, cjkFontFamily);
  for (const slot of slots) {
    if (slot.term.options.fontFamily === resolved) continue;
    slot.term.options.fontFamily = resolved;
    refitSlot(slot);
  }
}

export function applyFontWeight(weight: string): void {
  for (const slot of slots) {
    if (slot.term.options.fontWeight === (weight as FontWeight)) continue;
    slot.term.options.fontWeight = weight as FontWeight;
    // A different weight is a different set of glyph advances: re-measure the
    // grid and rebuild the WebGL atlas so it does not serve stale glyphs.
    slot.webglAddon?.clearTextureAtlas();
    refitSlot(slot);
    scheduleSlotImeAnchorSync(slot);
    scheduleSlotCursorOverlaySync(slot);
  }
}

export function applyScrollback(value: number): void {
  for (const slot of slots) {
    if (slot.term.options.scrollback === value) continue;
    slot.term.options.scrollback = value;
  }
}

export function applyTheme(): void {
  const theme = buildTerminalTheme();
  for (const slot of slots) {
    setSlotNativeCursorSuppressed(slot, false);
    slot.customCursorColor = false;
    slot.term.options.theme = theme;
    scheduleSlotImeAnchorSync(slot);
    scheduleSlotCursorOverlaySync(slot);
  }
}

export function focusSlot(leafId: number): void {
  const slot = slots.find((s) => s.currentLeafId === leafId);
  if (!slot) return;
  syncSlotImeAnchor(slot);
  scheduleSlotCursorOverlaySync(slot);
  slot.term.focus();
}

export function setSlotFocused(leafId: number, focused: boolean): void {
  const slot = slots.find((s) => s.currentLeafId === leafId);
  if (!slot) return;
  applyCursorRenderingOnSlot(slot, focused);
}

export function applyCursorPreferences(
  shape: TerminalCursorShape,
  animation: TerminalCursorAnimation,
  width: TerminalCursorWidth,
  smoothCaretAnimation: TerminalCursorSmoothCaretAnimation,
): void {
  const nativeShape = resolveTerminalNativeCursorShape(animation, shape);
  const nativeWidth = resolveTerminalNativeCursorWidth(animation, width);
  cursorShape = shape;
  cursorAnimation = animation;
  cursorWidth = width;
  cursorSmoothCaretAnimation = smoothCaretAnimation;
  for (const slot of slots) {
    if (slot.term.options.cursorStyle !== nativeShape) {
      slot.term.options.cursorStyle = nativeShape;
    }
    if (slot.term.options.cursorWidth !== nativeWidth) {
      slot.term.options.cursorWidth = nativeWidth;
    }
    resetSlotCursorMotion(slot);
    applyCursorRenderingOnSlot(
      slot,
      slot.currentLeafId !== null
        ? (adapter?.isLeafFocused(slot.currentLeafId) ?? false)
        : false,
    );
  }
}

function applyCursorRenderingOnSlot(slot: Slot, focused: boolean): void {
  const overlayStrategy =
    getTerminalCursorRenderStrategy(cursorAnimation) === "overlay";
  const desiredBlink =
    !overlayStrategy &&
    shouldCursorBlink(cursorAnimation, windowActive, focused);
  if (slot.term.options.cursorBlink !== desiredBlink) {
    slot.term.options.cursorBlink = desiredBlink;
  }
  syncSlotCursorOverlay(slot);
}

export function getSlotForLeaf(leafId: number): Slot | null {
  return slots.find((s) => s.currentLeafId === leafId) ?? null;
}

export function isLeafAltScreen(leafId: number): boolean {
  const slot = slots.find((s) => s.currentLeafId === leafId);
  return slot ? isAltScreen(slot) : false;
}

export function parkLeafSlot(leafId: number): void {
  const slot = slots.find((s) => s.currentLeafId === leafId);
  if (!slot) return;
  parkSlotHost(slot);
  scheduleWebglReap(slot);
}

export function refreshLeafSlot(leafId: number): void {
  const slot = slots.find((s) => s.currentLeafId === leafId);
  if (!slot) return;
  cancelWebglReap(slot);
  unparkSlotHost(slot);
  if (!slot.restoring && slot.host.style.visibility === "hidden") revealAfterPaint(slot);
  if (usePreferencesStore.getState().terminalWebglEnabled && !slot.webglAddon) {
    attachWebgl(slot);
  }
  // The observer skips parked slots; catch up on container resizes here.
  const container = slot.host.parentElement;
  if (
    !slot.restoring &&
    container &&
    (container.clientWidth !== slot.lastW ||
      container.clientHeight !== slot.lastH)
  ) {
    slot.lastW = container.clientWidth;
    slot.lastH = container.clientHeight;
    slot.fitAddon.fit();
    syncPtyDimensions(slot);
  }
  try {
    slot.term.refresh(0, slot.term.rows - 1);
  } catch {}
  scheduleSlotImeAnchorSync(slot);
  scheduleSlotCursorOverlaySync(slot);
}

export function disposeLeafSlot(leafId: number): void {
  const slot = slots.find(
    (s) => s.currentLeafId === leafId || s.retainedLeafId === leafId,
  );
  if (slot) disposeSlot(slot);
}

export function discardRetainedSlot(leafId: number): void {
  const slot = slots.find(
    (s) => s.currentLeafId === null && s.retainedLeafId === leafId,
  );
  if (!slot) return;
  discardRetention(slot);
  slot.term.clear();
  slot.term.reset();
  slot.noopSynchronizedOutputPrimed = false;
  resetSlotCursorVisibility(slot);
}

export function getLiveSlotForLeaf(leafId: number): Slot | null {
  return (
    slots.find(
      (s) =>
        !s.drainingForEviction &&
        (s.currentLeafId === leafId || s.retainedLeafId === leafId),
    ) ?? null
  );
}

const IS_MAC =
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad/.test(navigator.userAgent);

function isTerminalCopy(e: KeyboardEvent): boolean {
  return (
    !IS_MAC &&
    e.ctrlKey &&
    e.shiftKey &&
    !e.altKey &&
    !e.metaKey &&
    (e.code === "KeyC" || e.key === "c" || e.key === "C")
  );
}

function isTerminalPaste(e: KeyboardEvent): boolean {
  // Ctrl+V or Ctrl+Shift+V (Windows convention); Shift variant kept for
  // terminals that assign a meaning to bare Ctrl+V (e.g. literal-next).
  return (
    !IS_MAC &&
    e.ctrlKey &&
    !e.altKey &&
    !e.metaKey &&
    (e.code === "KeyV" || e.key === "v" || e.key === "V")
  );
}

// Ctrl+C without Shift: copy when text is selected, otherwise let xterm
// forward SIGINT to the PTY (smart-copy, à la Windows Terminal).
function isTerminalSmartCopy(e: KeyboardEvent): boolean {
  return (
    !IS_MAC &&
    e.ctrlKey &&
    !e.shiftKey &&
    !e.altKey &&
    !e.metaKey &&
    (e.code === "KeyC" || e.key === "c" || e.key === "C")
  );
}

function isShiftEnter(e: KeyboardEvent): boolean {
  return (
    e.key === "Enter" && e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey
  );
}

function isSmoothCaretIntentKey(e: KeyboardEvent): boolean {
  if (e.altKey || e.metaKey || isTerminalCopy(e) || isTerminalPaste(e)) {
    return false;
  }
  const key = e.key;
  if (
    key === "ArrowLeft" ||
    key === "ArrowRight" ||
    key === "ArrowUp" ||
    key === "ArrowDown" ||
    key === "Backspace" ||
    key === "Delete" ||
    key === "Enter" ||
    key === "Home" ||
    key === "End" ||
    key === "Tab"
  ) {
    return true;
  }
  return key.length === 1 && !e.ctrlKey;
}
