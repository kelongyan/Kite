import { beforeEach, describe, expect, it, vi } from "vitest";
import { applyQuakePreference } from "./quake";

const { win, shortcuts } = vi.hoisted(() => ({
  win: {
    label: "main",
    onFocusChanged: vi.fn(),
    isVisible: vi.fn(),
    outerSize: vi.fn().mockResolvedValue({ height: 700 }),
    outerPosition: vi.fn().mockResolvedValue({ x: 100, y: 40 }),
    show: vi.fn(),
    hide: vi.fn(),
    setFocus: vi.fn(),
    setPosition: vi.fn(),
  },
  shortcuts: {
    register: vi.fn(),
    unregister: vi.fn(),
    isRegistered: vi.fn().mockResolvedValue(false),
  },
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => win,
  getAllWindows: async () => [win],
  currentMonitor: async () => ({ position: { y: 0 } }),
}));
vi.mock("@tauri-apps/plugin-global-shortcut", () => shortcuts);

describe("Quake hotkey", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    vi.clearAllMocks();
    win.isVisible.mockResolvedValue(true);
    await applyQuakePreference(true);
    return async () => {
      await applyQuakePreference(false);
      vi.unstubAllGlobals();
      vi.useRealTimers();
    };
  });

  it("toggles once per press and restores a reachable position after hiding", async () => {
    const handler = shortcuts.register.mock.calls[0][1];
    handler({ state: "Pressed" });
    await vi.runAllTimersAsync();
    win.isVisible.mockResolvedValue(false);
    handler({ state: "Released" });
    await vi.runAllTimersAsync();
    expect(win.hide).toHaveBeenCalledOnce();
    expect(win.show).not.toHaveBeenCalled();
    expect(win.setPosition).toHaveBeenLastCalledWith(
      expect.objectContaining({ x: 100, y: 40 }),
    );
    await applyQuakePreference(false);
    expect(win.show).toHaveBeenCalledOnce();
  });

  it("uses the focus payload and respects reduced motion", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    const focus = win.onFocusChanged.mock.calls[0][0];
    focus({ payload: true });
    await vi.runAllTimersAsync();
    expect(win.hide).not.toHaveBeenCalled();
    focus({ payload: false });
    await vi.runAllTimersAsync();
    expect(win.hide).toHaveBeenCalledOnce();
    expect(win.setPosition).not.toHaveBeenCalled();
  });

  it("rebinds a stale channel only in the primary window", async () => {
    await applyQuakePreference(false);
    vi.clearAllMocks();
    win.label = "main-2";
    try {
      await applyQuakePreference(true);
      expect(shortcuts.register).not.toHaveBeenCalled();
    } finally {
      win.label = "main";
    }
    shortcuts.isRegistered.mockResolvedValueOnce(true);
    await applyQuakePreference(true);
    expect(shortcuts.unregister).toHaveBeenCalledBefore(shortcuts.register);
  });
});
