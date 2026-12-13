import { Terminal } from "@xterm/xterm";
import { describe, expect, it } from "vitest";
import { DormantRing } from "./dormantRing";

const enc = new TextEncoder();

function drainToString(ring: DormantRing): string {
  const parts: Uint8Array[] = [];
  ring.drain((b) => parts.push(b));
  return Buffer.concat(parts).toString("utf8");
}

// One-byte blocks place the cut exactly between these two byte strings.
function cutBefore(prefix: string, tail: string): DormantRing {
  const ring = new DormantRing(enc.encode(tail).length, 1);
  ring.push(enc.encode(prefix + tail));
  return ring;
}

describe("DormantRing", () => {
  it("replays pushed bytes in order", () => {
    const ring = new DormantRing(64, 16);
    ring.push(enc.encode("hello "));
    ring.push(enc.encode("world"));
    expect(ring.byteLength()).toBe(11);
    expect(drainToString(ring)).toBe("hello world");
    expect(ring.byteLength()).toBe(0);
  });

  it("coalesces many tiny chunks without premature overflow", () => {
    const ring = new DormantRing(4096, 64);
    for (let i = 0; i < 1000; i++) ring.push(enc.encode("ab"));
    expect(ring.byteLength()).toBe(2000);
    expect(drainToString(ring)).toBe("ab".repeat(1000));
  });

  it("splits a chunk across block boundaries losslessly", () => {
    const ring = new DormantRing(1024, 8);
    const payload = "0123456789".repeat(5);
    ring.push(enc.encode(payload));
    expect(drainToString(ring)).toBe(payload);
  });

  it("drops oldest blocks on overflow and keeps the tail", () => {
    const ring = new DormantRing(32, 8);
    ring.push(enc.encode("AAAAAAAA"));
    ring.push(enc.encode("BBBBBBBB"));
    ring.push(enc.encode("CCCCCCCC"));
    ring.push(enc.encode("DDDDDDDD"));
    ring.push(enc.encode("EEEE\nFFFF"));
    const out = drainToString(ring);
    expect(out).toContain("FFFF");
    expect(out).not.toContain("AAAA");
  });

  it("never emits a terminal reset on overflow", () => {
    const ring = new DormantRing(16, 8);
    ring.push(enc.encode("x".repeat(100)));
    const out = drainToString(ring);
    expect(out).not.toContain("\x1bc");
    expect(out).toContain("dropped");
  });

  it("resyncs the tail to the next line boundary after overflow", () => {
    const ring = new DormantRing(16, 8);
    ring.push(enc.encode("AAAAAAAA"));
    ring.push(enc.encode("garbage\nclean line"));
    const out = drainToString(ring);
    const afterNotice = out.slice(out.indexOf("\x1b[0m\r\n") + 6);
    expect(afterNotice).toBe("clean line");
  });

  it("keeps the first complete line when eviction ends on a newline", () => {
    const ring = new DormantRing(16, 8);
    ring.push(enc.encode("dropped\nfirst\r\nsecond\r\n"));
    expect(drainToString(ring)).toMatch(/first\r\nsecond\r\n$/);
  });

  it("skips the partial line inside the first surviving block", () => {
    const ring = new DormantRing(24, 8);
    ring.push(enc.encode("12345678"));
    ring.push(enc.encode("abc\ndefg"));
    ring.push(enc.encode("99999999QQQQ"));
    const out = drainToString(ring);
    const afterNotice = out.slice(out.indexOf("\x1b[0m\r\n") + 6);
    expect(afterNotice).toBe("defg99999999QQQQ");
  });

  it("replays the first block as-is when it contains no LF", () => {
    const ring = new DormantRing(16, 8);
    ring.push(enc.encode("AAAAAAAA"));
    ring.push(enc.encode("BBBBBBBBCCCCCCCC"));
    const out = drainToString(ring);
    expect(out.endsWith("BBBBBBBBCCCCCCCC")).toBe(true);
  });

  it("does not emit a notice without overflow", () => {
    const ring = new DormantRing(1024, 16);
    ring.push(enc.encode("just some output"));
    expect(drainToString(ring)).toBe("just some output");
  });

  it("is reusable after drain", () => {
    const ring = new DormantRing(32, 8);
    ring.push(enc.encode("x".repeat(100)));
    drainToString(ring);
    ring.push(enc.encode("fresh"));
    expect(drainToString(ring)).toBe("fresh");
  });

  it("handles a single push far larger than the cap", () => {
    const ring = new DormantRing(32, 8);
    const big = `${"y".repeat(500)}\n${"tail".repeat(4)}`;
    ring.push(enc.encode(big));
    const out = drainToString(ring);
    expect(out).toContain("tail");
    expect(ring.byteLength()).toBe(0);
  });

  it("reports loss only for the drain that overflowed the 1 MiB cap", () => {
    const cap = 1024 * 1024;
    const full = new Uint8Array(cap).fill(0x78);
    const ring = new DormantRing();
    const ignore = () => {};
    ring.push(full);
    expect(ring.byteLength()).toBe(cap);
    expect(ring.drain(ignore)).toBe(false);
    ring.push(full);
    ring.push(enc.encode("!"));
    expect(ring.byteLength()).toBeLessThanOrEqual(cap);
    expect(ring.drain(ignore)).toBe(true);
    expect(ring.drain(ignore)).toBe(false);
  });

  it("restores the last dropped changes including the skipped line fragment", () => {
    const ring = new DormantRing(32, 16);
    ring.push(enc.encode("\x1b[?1049;25h".padEnd(16, "x")));
    ring.push(enc.encode("\x1b[?1;25l\nframe".padEnd(16, ".")));
    ring.push(enc.encode("\x1b[?1049lprompt"));
    const out = drainToString(ring);
    expect(out.startsWith("\x1b[?1049h\x1b[?25l\r\n")).toBe(true);
    expect(out.endsWith("frame..\x1b[?1049lprompt")).toBe(true);

    ring.push(enc.encode("x".repeat(40)));
    expect(drainToString(ring)).not.toContain("\x1b[?");
  });

  it("finishes a split screen switch at every byte boundary, including UTF-8 CSI", () => {
    const bytes = enc.encode("\x9b?1;25;1047l");
    const tail = enc.encode("shell🧪");
    for (let cut = 1; cut <= bytes.length; cut++) {
      const ring = new DormantRing(bytes.length - cut + tail.length, 1);
      for (const byte of bytes) ring.push(Uint8Array.of(byte));
      ring.push(tail);
      const out = drainToString(ring);
      expect(out.startsWith("\x1b[?1047l\x1b[?25l\r\n")).toBe(true);
      expect(out.endsWith("\x1b[0m\r\nshell🧪")).toBe(true);
    }
  });

  it.each([
    ["OSC", "\x1b]9;", "\x07"],
    ["DCS", "\x1bPtmux;", "\x1b\\"],
    ["APC", "\x9f", "\x9c"],
    ["PM", "\x1b^", "\x18"],
    ["SOS", "\x1bX", "\x1a"],
  ])("skips clipped %s payloads through their terminator", (_, start, end) => {
    const ring = cutBefore(
      `\x1b[?25l${start}prefix\x1bc`,
      `\n\x1b[?1049;25h\x9b?47h${end}visible`,
    );
    const out = drainToString(ring);
    expect(out.startsWith("\x1b[?25l\r\n")).toBe(true);
    expect(out.endsWith("\x1b[0m\r\nvisible")).toBe(true);
    expect(out).not.toContain("\x1bc");
  });

  it("keeps an unfinished mode sequence for the next live write", () => {
    const out = drainToString(cutBefore("\x1b[?10", "49"));
    expect(out.endsWith("\x1b[0m\r\n\x1b[?1049")).toBe(true);
  });

  it("keeps the snapshot history while xterm enters and exits the alternate screen", async () => {
    const term = new Terminal({ cols: 80, rows: 3, allowProposedApi: true });
    const write = (text: string) => new Promise<void>((done) => term.write(text, done));
    const replies: string[] = [];
    term.onData((data) => replies.push(data));
    try {
      await write("saved history\r\nline 2\r\nline 3\r\nshell");
      const savedLength = term.buffer.normal.length;
      expect(savedLength).toBeGreaterThan(term.rows);

      const alt = cutBefore("\x1b[?47h\x1b[?25l", "TUI");
      expect(alt.drain((bytes) => term.write(bytes))).toBe(true);
      await write("\x1b[?25$p");
      expect(replies.pop()).toBe("\x1b[?25;2$y");
      expect(term.buffer.active.type).toBe("alternate");
      expect(term.buffer.normal.length).toBe(savedLength);
      expect(term.buffer.active.getLine(term.buffer.active.cursorY)?.translateToString(true)).toBe("TUI");

      // The real RIS straddles eviction. Restoring its two modes must not clear history.
      const main = cutBefore("\x1b", "cprompt");
      expect(main.drain((bytes) => term.write(bytes))).toBe(true);
      await write("\x1b[?25$p");
      expect(replies.pop()).toBe("\x1b[?25;1$y");
      expect(term.buffer.active.type).toBe("normal");
      expect(term.buffer.normal.getLine(0)?.translateToString(true)).toBe("saved history");
      const current = term.buffer.normal.baseY + term.buffer.normal.cursorY;
      expect(term.buffer.normal.getLine(current)?.translateToString(true)).toBe("prompt");
    } finally {
      term.dispose();
    }
  });
});
