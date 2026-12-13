import { PhysicalPosition } from "@tauri-apps/api/dpi";
import {
  currentMonitor,
  getAllWindows,
  getCurrentWindow,
} from "@tauri-apps/api/window";

/**
 * Quake-style global toggle. The hotkey is registered system-wide (Win+`),
 * so it must keep working while the window is hidden — the handler runs in
 * this webview, which stays alive when hidden.
 *
 * Window-level slide animation: a native window has no CSS surface, so the
 * y position interpolates over frames (the transform/opacity-only Motion rule
 * is about DOM content; moving the OS window is the closest equivalent).
 */
const SLIDE_MS = 180;
const TICK_MS = 16;
const HOTKEY = "Super+Backquote";

let enabled = false;
let registered = false;
let animating = false;
let unlistenBlur: (() => void) | undefined;
let registration = Promise.resolve();

export function applyQuakePreference(enable: boolean): Promise<void> {
  if (getCurrentWindow().label !== "main" || enable === enabled)
    return registration;
  enabled = enable;
  registration = registration.then(syncRegistration).catch((error) => {
    if (enabled === enable) enabled = registered;
    console.warn("[kite] quake hotkey setup failed:", error);
  });
  return registration;
}

async function syncRegistration(): Promise<void> {
  if (registered === enabled) return;
  const { register, unregister, isRegistered } = await import(
    "@tauri-apps/plugin-global-shortcut"
  );
  if (enabled) {
    // A registration left by a webview reload points at the old JS channel.
    if (await isRegistered(HOTKEY)) await unregister(HOTKEY);
    await register(HOTKEY, ({ state }) => {
      if (state === "Pressed") void toggleQuakeWindow();
    });
    registered = true;
    unlistenBlur = await getCurrentWindow().onFocusChanged(({ payload }) => {
      if (!payload) void toggleQuakeWindow(true);
    });
  } else if (registered) {
    await unregister(HOTKEY);
    registered = false;
    unlistenBlur?.();
    unlistenBlur = undefined;
    const win = getCurrentWindow();
    if (!(await win.isVisible())) await win.show();
  }
}

type QuakeGeometry = {
  x: number;
  y: number;
  topY: number;
  height: number;
};

async function quakeGeometry(): Promise<QuakeGeometry | null> {
  const win = getCurrentWindow();
  const [size, pos, monitor] = await Promise.all([
    win.outerSize().catch(() => null),
    win.outerPosition().catch(() => null),
    currentMonitor().catch(() => null),
  ]);
  if (!size || !pos || !monitor) return null;
  return { x: pos.x, y: pos.y, topY: monitor.position.y, height: size.height };
}

async function toggleQuakeWindow(blur = false): Promise<void> {
  if (!enabled || animating) return;
  animating = true;
  try {
    // The settings dialog is owned by main. Hiding its owner hides the dialog too.
    if (blur && (await getAllWindows()).some((w) => w.label === "settings"))
      return;
    const win = getCurrentWindow();
    const visible = await win.isVisible();
    if (blur && !visible) return;
    const geo = matchMedia("(prefers-reduced-motion: reduce)").matches
      ? null
      : await quakeGeometry();
    if (!enabled) return;
    if (visible) {
      try {
        if (geo) await slide(geo.x, geo.y, geo.topY - geo.height);
        if (enabled) await win.hide();
      } finally {
        // The window-state plugin persists the position even when hidden.
        if (geo) await win.setPosition(new PhysicalPosition(geo.x, geo.y));
        if (!enabled) await win.show();
      }
    } else {
      if (geo) {
        try {
          await win.setPosition(
            new PhysicalPosition(geo.x, geo.topY - geo.height),
          );
          await win.show();
          await slide(geo.x, geo.topY - geo.height, geo.topY);
        } catch (error) {
          await win.setPosition(new PhysicalPosition(geo.x, geo.y));
          throw error;
        }
      } else {
        await win.show();
      }
      await win.setFocus();
    }
  } catch (error) {
    console.warn("[kite] quake window transition failed:", error);
  } finally {
    animating = false;
  }
}

async function slide(x: number, fromY: number, toY: number): Promise<void> {
  const win = getCurrentWindow();
  const steps = Math.max(1, Math.round(SLIDE_MS / TICK_MS));
  for (let i = 1; i <= steps; i++) {
    // easeOutCubic keeps the pull-down snappy with a soft landing.
    const t = i / steps;
    const eased = 1 - (1 - t) ** 3;
    await win.setPosition(
      new PhysicalPosition(x, Math.round(fromY + (toY - fromY) * eased)),
    );
    await new Promise((r) => setTimeout(r, TICK_MS));
  }
}
