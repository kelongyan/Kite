import { describe, expect, it } from "vitest";

import {
  coerceTerminalCursorSmoothCaretAnimation,
  isSameTerminalCursorGrid,
  shouldAnimateTerminalCursorMotion,
  shouldSuppressCursorMotionForInput,
} from "./cursorMotion";

describe("terminal cursor motion", () => {
  const base = {
    preference: "explicit" as const,
    previous: { cursorX: 2, cursorY: 1 },
    next: { cursorX: 3, cursorY: 1 },
    explicit: true,
    alternateScreen: false,
    composing: false,
    reducedMotion: false,
    suppressed: false,
  };

  it("keeps supported smooth caret animation preferences", () => {
    expect(coerceTerminalCursorSmoothCaretAnimation("off")).toBe("off");
    expect(coerceTerminalCursorSmoothCaretAnimation("explicit")).toBe(
      "explicit",
    );
    expect(coerceTerminalCursorSmoothCaretAnimation("on")).toBe("on");
    expect(coerceTerminalCursorSmoothCaretAnimation("always")).toBe("explicit");
  });

  it("animates explicit small cursor moves", () => {
    expect(shouldAnimateTerminalCursorMotion(base)).toBe(true);
  });

  it("does not animate without an explicit move in explicit mode", () => {
    expect(
      shouldAnimateTerminalCursorMotion({ ...base, explicit: false }),
    ).toBe(false);
  });

  it("allows automatic small moves outside alt-screen when enabled", () => {
    expect(
      shouldAnimateTerminalCursorMotion({
        ...base,
        preference: "on",
        explicit: false,
      }),
    ).toBe(true);
  });

  it("does not automatically animate alt-screen redraws", () => {
    expect(
      shouldAnimateTerminalCursorMotion({
        ...base,
        preference: "on",
        explicit: false,
        alternateScreen: true,
      }),
    ).toBe(false);
  });

  it("does not animate unsafe movement contexts", () => {
    expect(
      shouldAnimateTerminalCursorMotion({ ...base, preference: "off" }),
    ).toBe(false);
    expect(shouldAnimateTerminalCursorMotion({ ...base, previous: null })).toBe(
      false,
    );
    expect(
      shouldAnimateTerminalCursorMotion({ ...base, composing: true }),
    ).toBe(false);
    expect(
      shouldAnimateTerminalCursorMotion({ ...base, reducedMotion: true }),
    ).toBe(false);
    expect(
      shouldAnimateTerminalCursorMotion({ ...base, suppressed: true }),
    ).toBe(false);
  });

  it("does not animate large cursor jumps", () => {
    expect(
      shouldAnimateTerminalCursorMotion({
        ...base,
        next: { cursorX: 10, cursorY: 1 },
      }),
    ).toBe(false);
    expect(
      shouldAnimateTerminalCursorMotion({
        ...base,
        next: { cursorX: 3, cursorY: 4 },
      }),
    ).toBe(false);
  });

  it("suppresses movement for large or bracketed paste input", () => {
    expect(shouldSuppressCursorMotionForInput("abc")).toBe(false);
    expect(shouldSuppressCursorMotionForInput("abcdefghi")).toBe(true);
    expect(shouldSuppressCursorMotionForInput("a\nb")).toBe(true);
    expect(shouldSuppressCursorMotionForInput("\x1b[200~pasted\x1b[201~")).toBe(
      true,
    );
  });

  const pos = (cursorX: number, cursorY: number) => ({ cursorX, cursorY });

  it("compares grid positions", () => {
    expect(isSameTerminalCursorGrid(null, pos(1, 1))).toBe(false);
    expect(isSameTerminalCursorGrid(pos(1, 1), pos(1, 1))).toBe(true);
    expect(isSameTerminalCursorGrid(pos(1, 1), pos(1, 2))).toBe(false);
  });
});
