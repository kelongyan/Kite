import { describe, expect, it } from "vitest";
import { parseOscActivity } from "./osc-handlers";

describe("OSC 9 and 777 notifications", () => {
  it("surfaces OSC 9 plain text and strips control characters", () => {
    expect(parseOscActivity(9, "build failed")).toEqual({
      kind: "bell",
      message: "build failed",
    });
    expect(parseOscActivity(9, "work\x7fdone")).toEqual({
      kind: "bell",
      message: "work done",
    });
  });

  it("ignores OSC 9;5", () => {
    expect(parseOscActivity(9, "5;42")).toBeNull();
  });

  it("surfaces OSC 777 notify title and body", () => {
    expect(parseOscActivity(777, "notify;Deploy;finished; ok")).toEqual({
      kind: "bell",
      message: "finished; ok",
    });
    expect(parseOscActivity(777, "notify;OnlyTitle")).toEqual({
      kind: "bell",
      message: "OnlyTitle",
    });
    expect(parseOscActivity(777, "progress;50")).toBeNull();
  });
});

describe("OSC 9;4 progress", () => {
  it.each([
    ["4;0;0", null],
    ["4;0", null],
    ["4;1;0", { state: "normal", percent: 0 }],
    ["4;2;42", { state: "error", percent: 42 }],
    ["4;3;100", { state: "indeterminate", percent: null }],
    ["4;3", { state: "indeterminate", percent: null }],
    ["4;4;100", { state: "paused", percent: 100 }],
  ])("decodes %s", (data, progress) => {
    expect(parseOscActivity(9, data)).toEqual({ kind: "progress", progress });
  });

  it.each([
    "4",
    "4;",
    "4;5;40",
    "4;1",
    "4;1;101",
    "4;2;-1",
    "4;3;0.5",
    "4;4;1;2",
    "4;1;NaN",
    " 4;1;0",
  ])("discards invalid progress %s", (data) =>
    expect(parseOscActivity(9, data)).toBeNull());

  it("keeps numbered plain text notifications", () => {
    expect(parseOscActivity(9, "4 files copied")).toEqual({
      kind: "bell",
      message: "4 files copied",
    });
  });
});
