import type { Terminal } from "@xterm/xterm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openPty } from "./pty-bridge";
import {
  acquireSlot,
  applyLeafTextMeasurement,
  configureRendererPool,
  getLiveSlotForLeaf,
  getSlotForLeaf,
  parkLeafSlot,
  releaseSlot,
  type Slot,
} from "./rendererPool";
import { onTerminalActivity, type TerminalActivity } from "./terminalActivity";
import {
  disposeSession,
  getLeafShellAndCwd,
  useTerminalSession,
} from "./useTerminalSession";

type Effect = () => undefined | (() => void);

const { effects, preferences } = vi.hoisted(() => ({
  effects: [] as Effect[],
  preferences: { terminalShell: "", terminalFontSize: 14, zoomLevel: 1 },
}));

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useEffect: (effect: Effect) => {
    effects.push(effect);
  },
  useState: (init: () => boolean) => [init(), vi.fn()],
  useRef: (current: unknown) => ({ current }),
  useMemo: (fn: () => unknown) => fn(),
  useCallback: (fn: unknown) => fn,
}));
vi.mock("@/lib/fonts", () => ({ ensureMonoFontsLoaded: async () => {} }));
vi.mock("@/modules/settings/preferences", () => ({
  usePreferencesStore: Object.assign(
    (select: (state: typeof preferences) => unknown) => select(preferences),
    { getState: () => preferences },
  ),
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn().mockResolvedValue(false),
}));
vi.mock("./pty-bridge", () => ({ openPty: vi.fn() }));
vi.mock("./rendererPool");

const leafId = 31;
const adapter = vi.mocked(configureRendererPool).mock.calls[0][0];
const slot = {
  term: {
    options: {},
    clear: vi.fn(),
    reset: vi.fn(),
    parser: { registerOscHandler: vi.fn(() => ({ dispose: vi.fn() })) },
  },
};
const activity: TerminalActivity[] = [];
const replayed: Uint8Array[] = [];
const onCwd = vi.fn();
const onExit = vi.fn();
const container = { current: {} as HTMLDivElement };
const pty = { id: 123, write: vi.fn(), close: vi.fn(), resize: vi.fn() };
const encode = (text: string) => new TextEncoder().encode(text);
let unsubscribe: () => void;

function renderSession(visible: boolean, shell?: string, remount = false) {
  // biome-ignore lint/correctness/useHookAtTopLevel: React hooks are mocked to drive session effects without a DOM.
  useTerminalSession({
    leafId,
    visible,
    initialCwd: "/initial",
    shell,
    themeMode: "dark",
    container,
    onCwd,
    onExit,
  });
  const mount = remount || !vi.mocked(openPty).mock.calls.length;
  const pending = effects.splice(0);
  if (mount) {
    const detach = pending.shift()?.();
    for (const effect of pending) effect();
    return detach;
  }
  pending.pop()?.(); // Only the visibility effect changed.
}

function send(text: string, openAttempt = 0) {
  vi.mocked(openPty).mock.calls[openAttempt][2].onData(encode(text));
}

describe("live PTY terminal activity", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    vi.stubGlobal("document", { fonts: { ready: Promise.resolve() } });
    vi.stubGlobal("requestAnimationFrame", (retry: () => void) =>
      setTimeout(retry, 16),
    );
    vi.stubGlobal("cancelAnimationFrame", clearTimeout);
    vi.mocked(openPty).mockReset().mockResolvedValue(pty);
    preferences.terminalShell = "";
    activity.length = 0;
    replayed.length = 0;
    let currentSlot: Slot | null = null;
    vi.mocked(getSlotForLeaf).mockImplementation(() => currentSlot);
    vi.mocked(getLiveSlotForLeaf).mockImplementation(() => currentSlot);
    vi.mocked(acquireSlot).mockImplementation((params) => {
      params.registerOsc(slot.term as unknown as Terminal);
      params.drainRing((bytes) => {
        replayed.push(bytes);
      });
      currentSlot = slot as unknown as Slot;
      return currentSlot;
    });
    vi.mocked(releaseSlot).mockImplementation(() => {
      currentSlot = null;
      return null;
    });
    unsubscribe = onTerminalActivity((event) => {
      if (event.kind !== "output") activity.push(event);
    });
  });

  afterEach(() => {
    unsubscribe();
    disposeSession(leafId);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("keeps incoming bytes with the waiting leaf until a slot can change owners", async () => {
    vi.mocked(acquireSlot).mockReturnValueOnce(null);
    renderSession(true);
    await vi.advanceTimersByTimeAsync(0);
    send("old\x1b[?104");
    send("9l\r\nshell> ");
    expect(replayed).toEqual([]);
    await vi.advanceTimersByTimeAsync(17);
    const text = replayed.map(bytes => new TextDecoder().decode(bytes));
    expect(text).toEqual(["old\x1b[?1049l\r\nshell> "]);
    expect(openPty).toHaveBeenCalledOnce();
  });

  it("retries a draining slot for a hidden running command and parks it", async () => {
    renderSession(true);
    await vi.advanceTimersByTimeAsync(0);
    renderSession(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(getLiveSlotForLeaf(leafId)).toBeNull();
    vi.mocked(acquireSlot).mockReturnValueOnce(null);
    vi.mocked(parkLeafSlot).mockClear();

    const output = "\x1b]133;C;build\x07\x1b[6n";
    send(output);
    await vi.advanceTimersByTimeAsync(17);
    expect(replayed).toEqual([encode(output)]);
    expect(getLiveSlotForLeaf(leafId)).toBe(slot);
    expect(parkLeafSlot).toHaveBeenCalledOnce();
    expect(openPty).toHaveBeenCalledOnce();
  });

  it("stops waiting for a hidden slot when the command finishes", async () => {
    renderSession(false);
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(acquireSlot).mockReturnValueOnce(null);
    send("\x1b]133;C;build\x07");
    await vi.advanceTimersByTimeAsync(1);
    send("\x1b]133;D;0\x07");
    await vi.advanceTimersByTimeAsync(16);
    expect(acquireSlot).toHaveBeenCalledOnce();
    expect(parkLeafSlot).not.toHaveBeenCalled();
    expect(replayed).toEqual([]);
  });

  it("restores the PTY's negotiated text width before replaying its cold output", async () => {
    renderSession(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.mocked(acquireSlot).mock.lastCall?.[0].textMeasurement).toBe("conpty-console");
    vi.mocked(openPty).mock.calls[0][2].onTextMeasurement?.("openconsole-graphemes");
    expect(applyLeafTextMeasurement).toHaveBeenCalledWith(leafId, "openconsole-graphemes");
    renderSession(false);
    adapter.evictLeaf(leafId);
    send("A👩‍💻Z");
    renderSession(true);
    expect(vi.mocked(acquireSlot).mock.lastCall?.[0].textMeasurement).toBe("openconsole-graphemes");
    expect(replayed.map(bytes => new TextDecoder().decode(bytes)).join("")).toBe("A👩‍💻Z");
  });

  it("reports background command activity after eviction and renders its ring once", async () => {
    preferences.terminalShell = "pwsh.exe";
    renderSession(true);
    expect(getLeafShellAndCwd(leafId).shell).toBeUndefined();
    await vi.advanceTimersByTimeAsync(0);
    preferences.terminalShell = "bash";
    expect(getLeafShellAndCwd(leafId).shell).toBe("pwsh.exe");
    send("\x1b]7;file:///work/start\x07");

    renderSession(false);
    adapter.evictLeaf(leafId);
    send("\x1b]133;B\x07\x1b]7;file:///ignored-before-c\x07");
    expect(activity).toEqual([]);
    send("\x1b]133;C;build 项目\x1b");
    expect(activity).toEqual([]);
    send("\\");
    expect(activity).toEqual([
      { leafId, kind: "commandState", running: true, cmdline: "build 项目" },
    ]);
    await vi.advanceTimersByTimeAsync(750);
    expect(parkLeafSlot).toHaveBeenCalledTimes(2);
    adapter.evictLeaf(leafId);
    expect(getLiveSlotForLeaf(leafId)).toBeNull();

    send(
      "\x1b]7;file:///ignored-during-c\x07\x1b]9;4;2;35\x07\x1b]9;4;1;bad\x07",
    );
    send("\x1b]9;4;4;55\x1b\\\x1b]777;notify;构建;出错\x07\x07");
    send("\x1b]133;D;7\x1b\\\x1b]7;file:///work/end\x07\x1b]133;A\x07");
    expect(activity.slice(1)).toEqual([
      { leafId, kind: "progress", progress: { state: "error", percent: 35 } },
      { leafId, kind: "progress", progress: { state: "paused", percent: 55 } },
      { leafId, kind: "bell", message: "出错" },
      { leafId, kind: "bell" },
      { leafId, kind: "commandState", running: false, exitCode: 7 },
      {
        leafId,
        kind: "commandFinished",
        exitCode: 7,
        cmdline: "build 项目",
        cwd: "/work/start",
        durationMs: 750,
      },
      { leafId, kind: "progress", progress: null },
    ]);
    expect(onCwd.mock.calls).toEqual([["/work/start"], ["/work/end"]]);

    const liveEvents = activity.slice();
    renderSession(true);
    const rendered = replayed
      .map((bytes) => new TextDecoder().decode(bytes))
      .join("");
    expect(rendered).toContain("\x1b]133;D;7\x1b\\\x1b]7;file:///work/end\x07");
    expect(activity).toEqual(liveEvents);
    expect(slot.term.parser.registerOscHandler.mock.calls.slice(-3)).toEqual([
      [10, expect.any(Function)],
      [11, expect.any(Function)],
      [52, expect.any(Function)],
    ]);
  });

  it("clears incomplete commands on A and shell exit and ignores late bytes", async () => {
    renderSession(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(getLeafShellAndCwd(leafId).shell).toBeNull();

    send("\x1b]133;D;0\x07\x1b]133;B\x07\x1b]133;D;0\x07");
    expect(activity).toEqual([]);
    send(
      "\x1b]133;C;interrupted\x07\x1b]133;D;bad\x07\x1b]7;file:///ignored\x07",
    );
    send("\x1b]133;A\x07\x1b]133;D;0\x07");
    expect(onCwd).not.toHaveBeenCalled();
    expect(activity.slice(-1)).toEqual([
      { leafId, kind: "commandState", running: false },
    ]);
    expect(
      activity.filter((event) => event.kind === "commandFinished"),
    ).toEqual([]);

    // Bash reports C with no command line. The spawn cwd is known even
    // before the first OSC 7.
    send("\x1b]133;C\x07\x1b]133;D;0\x07");
    expect(activity.slice(-1)).toEqual([
      {
        leafId,
        kind: "commandFinished",
        exitCode: 0,
        cwd: "/initial",
        durationMs: 0,
      },
    ]);

    send("\x1b]133;C;exit\x07\x1b]9;4;3\x07\x1b]133;D;0\x1b");
    vi.mocked(openPty).mock.calls[0][2].onExit?.(0);
    expect(activity.slice(-2)).toEqual([
      { leafId, kind: "commandState", running: false },
      { leafId, kind: "progress", progress: null },
    ]);
    expect(onExit).toHaveBeenCalledWith(0);
    const liveEvents = activity.slice();
    send("\\\x07");
    expect(activity).toEqual(liveEvents);
  });

  it("records the elapsed time when D has no exit status", async () => {
    renderSession(true);
    await vi.advanceTimersByTimeAsync(0);
    send("\x1b]133;C;build\x07\x1b]133;D;\x07");
    expect(activity).toEqual([
      { leafId, kind: "commandState", running: true, cmdline: "build" },
    ]);
    await vi.advanceTimersByTimeAsync(42);
    send("\x1b]133;D\x07\x1b]133;D;0\x07\x1b]133;A\x07");
    expect(activity.slice(1)).toEqual([
      { leafId, kind: "commandState", running: false, exitCode: null },
      {
        leafId,
        kind: "commandFinished",
        exitCode: null,
        cmdline: "build",
        cwd: "/initial",
        durationMs: 42,
      },
    ]);
  });

  it("syncs cwd after a hidden remount and preserves per-leaf automatic shell selection", async () => {
    preferences.terminalShell = "pwsh.exe";
    const detach = renderSession(false, "");
    await vi.advanceTimersByTimeAsync(0);
    expect(openPty).toHaveBeenCalledWith(
      80,
      24,
      expect.any(Object),
      "/initial",
      "",
      "dark",
    );
    expect(getLeafShellAndCwd(leafId).shell).toBeNull();

    detach?.();
    send("\x1b]7;file:///while-detached\x07");
    expect(onCwd).not.toHaveBeenCalled();
    expect(getLeafShellAndCwd(leafId)).toEqual({
      cwd: "/while-detached",
      shell: null,
    });
    renderSession(false, "", true);
    await vi.advanceTimersByTimeAsync(0);
    expect(onCwd).toHaveBeenCalledExactlyOnceWith("/while-detached");
    expect(acquireSlot).not.toHaveBeenCalled();
    expect(openPty).toHaveBeenCalledTimes(1);
  });

  it("gives a hidden command time to render its final prompt before releasing the slot", async () => {
    renderSession(true);
    await vi.advanceTimersByTimeAsync(0);
    send("\x1b]133;C;build\x07");
    renderSession(false);
    expect(parkLeafSlot).toHaveBeenCalledOnce();
    expect(releaseSlot).not.toHaveBeenCalled();

    send("\x1b]9;4;1;20\x07\x1b]9;4;0\x07\x1b]133;D;0\x07");
    expect(activity.filter((event) => event.kind === "progress")).toEqual([
      { leafId, kind: "progress", progress: { state: "normal", percent: 20 } },
      { leafId, kind: "progress", progress: null },
    ]);
    await vi.advanceTimersByTimeAsync(299);
    expect(releaseSlot).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(releaseSlot).toHaveBeenCalledWith(leafId);
  });

  it("starts a fresh stream when Enter retries a failed spawn", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const error = new Error("failed to spawn shell");
    vi.mocked(openPty)
      .mockImplementationOnce(async (_cols, _rows, handlers) => {
        handlers.onData(
          encode("\x1b]133;C;stale\x07\x1b]9;4;1;30\x07\x1b]133;D;1\x1b"),
        );
        throw error;
      })
      .mockRejectedValueOnce(error);
    renderSession(true, "fish");
    await vi.advanceTimersByTimeAsync(250);
    expect(getLeafShellAndCwd(leafId).shell).toBeUndefined();
    expect(activity.slice(-2)).toEqual([
      { leafId, kind: "commandState", running: false },
      { leafId, kind: "progress", progress: null },
    ]);

    activity.length = 0;
    adapter.resolveLeaf(leafId)?.writeToPty("\r");
    await vi.advanceTimersByTimeAsync(0);
    expect(openPty).toHaveBeenCalledTimes(3);
    expect(getLeafShellAndCwd(leafId).shell).toBe("fish");
    send("\\\x07");
    send("\x1b]133;D;1\x07\x1b]133;C;fresh\x07\x1b]133;D;0\x07", 2);
    expect(activity).toEqual([
      { leafId, kind: "commandState", running: true, cmdline: "fresh" },
      { leafId, kind: "commandState", running: false, exitCode: 0 },
      {
        leafId,
        kind: "commandFinished",
        exitCode: 0,
        cmdline: "fresh",
        cwd: "/initial",
        durationMs: 0,
      },
    ]);
  });
});
