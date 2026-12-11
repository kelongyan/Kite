import { Terminal } from "@xterm/xterm";
import { expect, it, onTestFinished } from "vitest";
import { completePtyOutputLength } from "./ptyOutputBoundary";
import {
  configureTerminalUnicode,
  type TerminalUnicodeProfile,
} from "./terminalUnicode";

function terminal(isWindows = true, profile?: TerminalUnicodeProfile) {
  const term = new Terminal({ allowProposedApi: true, cols: 12, rows: 3 });
  onTestFinished(() => term.dispose());
  configureTerminalUnicode(term, isWindows, profile);
  return term;
}

function write(term: Terminal, data: string | Uint8Array): Promise<void> {
  return new Promise((resolve) => term.write(data, resolve));
}

// Marker offsets measured with ReadConsoleOutputW on a private system ConPTY.
it.each([
  ["ASCII", 5],
  ["字", 2],
  ["\u26a0", 1],
  ["\u26a0\ufe0f", 2],
  ["\u{1f469}\u200d\u{1f4bb}", 5],
  ["\u{1fae0}", 2],
  ["\u{1fae9}", 1],
  ["\u{1f1e8}", 2],
  ["e\u0301", 2],
  ["\u{1d11e}", 1],
] as const)("matches the ConPTY cells for %s", async (text, width) => {
  const term = terminal();
  await write(term, `A${text}Z`);
  const buffer = term.buffer.active;
  const marker = buffer.getLine(0)?.getCell(1 + width);
  expect(marker?.getChars()).toBe("Z");
  expect(buffer.cursorX).toBe(2 + width);
});

const graphemes = "openconsole-graphemes";
const warning = "\u26a0\ufe0f";
const technologist = "\u{1f469}\u200d\u{1f4bb}";

// Native coordinates are one-based.
function cell(term: Terminal, row: number, column: number) {
  const c = term.buffer.active.getLine(row - 1)?.getCell(column - 1);
  return [c?.getChars(), c?.getWidth()];
}

it.each([
  [warning, 2],
  [technologist, 2],
  ["e\u0301", 1],
  ["1\ufe0f\u20e3", 2],
  ["\u{1f44d}\u{1f3fd}", 2],
  ["\u{1f1e8}", 1],
  ["\u{1f1e8}\u{1f1f3}", 2],
  ["\u{1fae0}", 2],
  ["\u{1fa89}", 2],
  ["\u{1fa8f}", 2],
  ["\u{1fabe}", 2],
  ["\u{1fac6}", 2],
  ["\u{1fadc}", 2],
  ["\u{1fadf}", 2],
  ["\u{1fae9}", 2],
  ["\u{1faea}", 1],
] as const)("matches the OpenConsole 1.25 native cell for %s", async (text, width) => {
  const term = terminal(true, graphemes);
  await write(term, `A${text}Z`);
  expect(cell(term, 1, 2)).toEqual([text, width]);
  expect(cell(term, 1, width + 2)).toEqual(["Z", 1]);
  expect(term.buffer.active.cursorX).toBe(width + 2);
});

it("activates ordered metadata on an existing slot and restores scalar behavior on reuse", async () => {
  const term = terminal();
  expect(term.unicode.activeVersion).toBe("conpty-console");
  configureTerminalUnicode(term, true, graphemes);
  configureTerminalUnicode(term, true, graphemes);
  await write(term, `A${technologist}Z`);
  expect(cell(term, 1, 2)).toEqual([technologist, 2]);
  expect(cell(term, 1, 4)).toEqual(["Z", 1]);

  term.reset();
  configureTerminalUnicode(term, true);
  await write(term, `A${technologist}Z`);
  expect(cell(term, 1, 4)).toEqual(["\u200d", 1]);
  expect(cell(term, 1, 7)).toEqual(["Z", 1]);

  configureTerminalUnicode(term, false, graphemes);
  expect(term.unicode.activeVersion).toBe("11");
});

it("uses the external host's scalar widths only for its negotiated console mode", async () => {
  const term = terminal(true, graphemes);
  configureTerminalUnicode(term, true, "openconsole-console");
  // OpenConsole 1.25, flags 0x1f: narrow RI/VS16/combining mark, wide
  // Unicode 16 trigram and emoji. The leading letter pins the first column.
  await write(term, "A\u{1f1e8}\ufe0f\u302a\u2630\u{1fae9}Z");
  expect(cell(term, 1, 2)).toEqual(["\u{1f1e8}", 1]);
  expect(cell(term, 1, 3)).toEqual(["\ufe0f", 1]);
  expect(cell(term, 1, 4)).toEqual(["\u302a", 1]);
  expect(cell(term, 1, 5)).toEqual(["\u2630", 2]);
  expect(cell(term, 1, 7)).toEqual(["\u{1fae9}", 2]);
  expect(cell(term, 1, 9)).toEqual(["Z", 1]);

  term.reset();
  configureTerminalUnicode(term, true, graphemes);
  await write(term, `A${technologist}Z`);
  expect(cell(term, 1, 2)).toEqual([technologist, 2]);
  expect(cell(term, 1, 4)).toEqual(["Z", 1]);
});

it.each([false, true])("replays the negotiated native margin and overwrite grids, split %s", async (split) => {
  const term = terminal(true, "openconsole-console");
  for (const [prefix, lead, tail, move, marker, cursor] of [
    [11, "\u26a0", "\ufe0f", 2, 2, 2],
    [10, "\u{1f469}", "\u200d\u{1f4bb}", 3, 4, 3],
  ] as const) {
    term.reset();
    const first = ".".repeat(prefix) + lead;
    if (split) {
      await write(term, first);
      await write(term, `${tail}Z`);
    } else {
      await write(term, `${first}${tail}Z`);
    }
    expect(cell(term, 1, prefix + 1)[0]).toBe(lead);
    expect(cell(term, 2, 1)).toEqual([tail[0], 1]);
    expect(cell(term, 2, marker)).toEqual(["Z", 1]);
    await write(term, `\x1b[${move}DX\bY`);
    expect(cell(term, 2, cursor - 1)).toEqual(["Y", 1]);
    expect(cell(term, 2, marker)).toEqual(["Z", 1]);
    expect([term.buffer.active.cursorY + 1, term.buffer.active.cursorX + 1]).toEqual([2, cursor]);
  }
});

// OpenConsole forwarded the same VT for whole and split source writes. The
// native probe reports the conflicting split grids even when read one byte
// at a time. This regression fixes the deterministic whole-grapheme reading.
it.each([
  1, 128,
])("replays the same wrapping and overwrite at wire read size %i", async (size) => {
  for (const [prefix, glyph, back] of [
    [11, warning, 2],
    [10, technologist, 3],
  ] as const) {
    const term = terminal(true, graphemes);
    const bytes = new TextEncoder().encode(`${".".repeat(prefix)}${glyph}Z`);
    let delivered = 0;
    for (let pos = 0; pos < bytes.length; pos += size) {
      const pending = bytes.subarray(delivered, pos + size);
      const ready = completePtyOutputLength(pending);
      if (ready) await write(term, pending.subarray(0, ready));
      delivered += ready;
    }
    expect(delivered).toBe(bytes.length);
    const isWarning = glyph === warning;
    expect(cell(term, 1, prefix + 1)).toEqual(
      isWarning ? ["", 1] : [technologist, 2],
    );
    if (isWarning) expect(cell(term, 2, 1)).toEqual([warning, 2]);
    expect(cell(term, 2, isWarning ? 3 : 1)).toEqual(["Z", 1]);
    await write(term, `\x1b[${back}DX\bY`);
    expect(term.buffer.active.getLine(1)?.translateToString(true)).toBe(
      isWarning ? " YZ" : "Y",
    );
    expect([term.buffer.active.cursorY, term.buffer.active.cursorX]).toEqual([
      1,
      isWarning ? 2 : 1,
    ]);
  }
});

it("resumes a widening cluster across SGR using the preceding cell", async () => {
  const term = terminal(true, graphemes);
  await write(term, "A\u26a0\x1b[31m\ufe0fZ");
  expect(cell(term, 1, 2)).toEqual([warning, 2]);
  expect(cell(term, 1, 4)).toEqual(["Z", 1]);
  expect(term.buffer.active.getLine(0)?.getCell(3)?.getFgColor()).toBe(1);
  term.reset();
  await write(term, `${".".repeat(11)}\u26a0\x1b[0m\ufe0fZ`);
  expect(cell(term, 1, 12)).toEqual(["\u26a0", 1]);
  expect(cell(term, 2, 1)).toEqual(["\ufe0f", 2]);
  expect(cell(term, 2, 3)).toEqual(["Z", 1]);
});

it("combines at the new cursor destination after movement, including an erased space", async () => {
  const term = terminal(true, graphemes);
  await write(term, "Abc\x1b[D\u0301Z\x1b[6G\u0301!");
  expect(cell(term, 1, 2)).toEqual(["b\u0301", 1]);
  expect(cell(term, 1, 3)).toEqual(["Z", 1]);
  expect(cell(term, 1, 5)).toEqual([" \u0301", 1]);
  expect(cell(term, 1, 6)).toEqual(["!", 1]);
});

it("wraps a selector independently and overwrites its cell on cursor return", async () => {
  const term = terminal();
  await write(term, `${".".repeat(11)}\u26a0`);
  await write(term, "\ufe0fZ");
  const buffer = term.buffer.active;
  expect([buffer.cursorX, buffer.cursorY]).toEqual([2, 1]);
  expect(buffer.getLine(1)?.translateToString(true)).toBe("\ufe0fZ");
  await write(term, "\x1b[2DX\bY");
  expect(buffer.getLine(0)?.getCell(11)?.getChars()).toBe("\u26a0");
  expect(buffer.getLine(1)?.translateToString(true)).toBe("YZ");
  expect([buffer.cursorX, buffer.cursorY]).toEqual([1, 1]);
});

it("keeps the Unicode 11 combining behavior for Unix PTYs", async () => {
  const term = terminal(false);
  await write(term, "Ae\u0301Z");
  expect(term.unicode.activeVersion).toBe("11");
  expect(term.buffer.active.getLine(0)?.getCell(2)?.getChars()).toBe("Z");
});
