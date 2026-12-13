import { Terminal } from "@xterm/xterm";
import { describe, expect, it } from "vitest";
import { completePtyOutputLength } from "./ptyOutputBoundary";

const encode = (text: string) => new TextEncoder().encode(text);

describe("PTY output across a renderer change", () => {
  it.each([
    "\x1b[?1049l",
    "\x1b[?25l",
    "\x1b[4 q",
    "\u009b?1049h",
    "\x1b(B",
    "\x1b]2;构建中\x07",
    "\x1b]7;file:///work\x1b\\",
    "\x9d2;title\x9c",
    "\x1bP$q q\x1b\\",
    "中",
    "👩",
  ])("keeps every partial prefix of %j with its leaf", (sequence) => {
    const bytes = encode(`old${sequence}`);
    for (let cut = 3; cut < bytes.length; cut++) {
      expect(completePtyOutputLength(bytes.subarray(0, cut))).toBe(3);
    }
    expect(completePtyOutputLength(bytes)).toBe(bytes.length);
  });

  it("keeps split title text off the replacement renderer's grid", async () => {
    const term = new Terminal({ allowProposedApi: true });
    try {
      const prefix = "previous\x1b]2;build ";
      const cut = completePtyOutputLength(encode(prefix));
      const bytes = encode(`${prefix}output\x1b\\prompt`);
      await new Promise<void>((done) => term.write(bytes.subarray(cut), done));
      expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe(
        "prompt",
      );
    } finally {
      term.dispose();
    }
  });

  it("forwards ordinary output and bounds unfinished parameters", () => {
    for (const text of [
      "",
      "ASCII 123",
      "中🙂",
      "\x1b]7;file:///tmp\x07",
      "\x1b]2;title\x07done",
      "\x1b]2;cancelled\x18prompt",
      "\x1bP$q q\x1b\\reply",
      "\x1b(0line\x1b(B",
      `\x1b]2;${"x".repeat(16_384)}`,
      `\x1b[${"1".repeat(2048)}`,
    ]) {
      const bytes = encode(text);
      expect(completePtyOutputLength(bytes)).toBe(bytes.length);
    }
  });
});
