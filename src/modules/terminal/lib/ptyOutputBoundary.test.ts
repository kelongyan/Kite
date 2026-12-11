import { describe, expect, it } from "vitest";
import { completePtyOutputLength } from "./ptyOutputBoundary";

const encode = (text: string) => new TextEncoder().encode(text);

describe("PTY output across a renderer change", () => {
  it.each([
    "\x1b[?1049l",
    "\x1b[?25l",
    "\x1b[4 q",
    "\u009b?1049h",
    "中",
    "👩",
  ])("keeps every partial prefix of %j with its leaf", (sequence) => {
    const bytes = encode(`old${sequence}`);
    for (let cut = 3; cut < bytes.length; cut++) {
      expect(completePtyOutputLength(bytes.subarray(0, cut))).toBe(3);
    }
    expect(completePtyOutputLength(bytes)).toBe(bytes.length);
  });

  it("forwards ordinary output and bounds unfinished parameters", () => {
    for (const text of [
      "",
      "ASCII 123",
      "中🙂",
      "\x1b]7;file:///tmp\x07",
      `\x1b[${"1".repeat(2048)}`,
    ]) {
      const bytes = encode(text);
      expect(completePtyOutputLength(bytes)).toBe(bytes.length);
    }
  });
});
