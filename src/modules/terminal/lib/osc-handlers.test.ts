import type { Terminal } from "@xterm/xterm";
import { describe, expect, it, vi } from "vitest";
import {
  formatOscColorReply,
  parseCommandMarker,
  parseOsc7,
  registerOsc52ClipboardHandler,
  registerThemeQueryHandler,
} from "./osc-handlers";

// git-bash path mapping is Windows-only; exercise that branch.
vi.mock("@/lib/platform", () => ({ IS_WINDOWS: true }));

type OscHandler = (data: string) => boolean | Promise<boolean>;

function makeFakeTerm() {
  const handlers = new Map<number, OscHandler>();
  const term = {
    parser: {
      registerOscHandler(code: number, handler: OscHandler) {
        handlers.set(code, handler);
        return { dispose: () => handlers.delete(code) };
      },
    },
  } as unknown as Terminal;
  return { term, handlers };
}

async function flushClipboardQueue() {
  await Promise.resolve();
}

describe("OSC 7 cwd payload", () => {
  it.each([
    ["file://host/home/me/project", "/home/me/project"],
    ["file://host/home/me/%E6%B5%8B%E8%AF%95", "/home/me/测试"],
    ["file:///c/Users/me/project", "C:/Users/me/project"],
    ["file:///C:/Users/me/project", "C:/Users/me/project"],
    ["https://host/somewhere", null],
  ])("parses %s", (data, cwd) => {
    expect(parseOsc7(data)).toBe(cwd);
  });
});

describe("OSC 133 command marker", () => {
  it.each([
    ["A", { kind: "prompt" }],
    ["B", { kind: "input" }],
    ["C;printf '构建;继续'", { kind: "start", cmdline: "printf '构建;继续'" }],
    ["C", { kind: "start" }],
    ["D;0", { kind: "end", exitCode: 0 }],
    ["D;-21", { kind: "end", exitCode: -21 }],
    ["D", { kind: "end", exitCode: null }],
    ["D;", null],
    ["D;1.5", null],
    ["D;not-a-number", null],
    ["D;9007199254740992", null],
    ["Done;0", null],
  ])("parses %s", (data, marker) => {
    expect(parseCommandMarker(data)).toEqual(marker);
  });
});

describe("OSC 52 clipboard handler", () => {
  it("writes decoded clipboard payloads", async () => {
    const { term, handlers } = makeFakeTerm();
    const writeClipboard = vi.fn();
    registerOsc52ClipboardHandler(term, writeClipboard);

    const result = handlers.get(52)?.("c;SGVsbG8=");
    await flushClipboardQueue();

    expect(result).toBe(true);
    expect(writeClipboard).toHaveBeenCalledWith("Hello");
  });

  it("decodes UTF-8 payloads", async () => {
    const { term, handlers } = makeFakeTerm();
    const writeClipboard = vi.fn();
    registerOsc52ClipboardHandler(term, writeClipboard);

    handlers.get(52)?.("c;8J+YgCBtZXJoYWJh");
    await flushClipboardQueue();

    expect(writeClipboard).toHaveBeenCalledWith("😀 merhaba");
  });

  it("does not block the parser on clipboard writes", async () => {
    const { term, handlers } = makeFakeTerm();
    const writeClipboard = vi.fn(() => new Promise<void>(() => {}));
    registerOsc52ClipboardHandler(term, writeClipboard);

    const result = handlers.get(52)?.("c;SGVsbG8=");

    expect(result).toBe(true);
    expect(writeClipboard).not.toHaveBeenCalled();
    await flushClipboardQueue();
    expect(writeClipboard).toHaveBeenCalledWith("Hello");
  });

  it("ignores primary-selection-only payloads", async () => {
    const { term, handlers } = makeFakeTerm();
    const writeClipboard = vi.fn();
    registerOsc52ClipboardHandler(term, writeClipboard);

    await handlers.get(52)?.("p;SGVsbG8=");
    await flushClipboardQueue();

    expect(writeClipboard).not.toHaveBeenCalled();
  });

  it("ignores clipboard queries and malformed payloads", async () => {
    const { term, handlers } = makeFakeTerm();
    const writeClipboard = vi.fn();
    registerOsc52ClipboardHandler(term, writeClipboard);

    await handlers.get(52)?.("c;?");
    await handlers.get(52)?.("c;not base64!");
    await handlers.get(52)?.("s;SGVsbG8=");
    await flushClipboardQueue();

    expect(writeClipboard).not.toHaveBeenCalled();
  });

  it("ignores oversized payloads", async () => {
    const { term, handlers } = makeFakeTerm();
    const writeClipboard = vi.fn();
    registerOsc52ClipboardHandler(term, writeClipboard);

    await handlers.get(52)?.(`c;${"A".repeat(1_398_110)}`);
    await flushClipboardQueue();

    expect(writeClipboard).not.toHaveBeenCalled();
  });
});

describe("OSC 10/11 theme query handler", () => {
  it("formats cursor color replies without exposing the suppressed color", () => {
    expect(formatOscColorReply(12, "rgb(248, 248, 242)")).toBe(
      "\x1b]12;rgb:f8f8/f8f8/f2f2\x1b\\",
    );
  });

  it("answers foreground and background color queries", () => {
    const { term, handlers } = makeFakeTerm();
    const writeToPty = vi.fn();
    registerThemeQueryHandler(term, writeToPty, () => ({
      foreground: "rgb(35, 37, 41)",
      background: "rgb(255, 255, 255)",
    }));

    expect(handlers.get(10)?.("?")).toBe(true);
    expect(handlers.get(11)?.("?")).toBe(true);

    expect(writeToPty).toHaveBeenNthCalledWith(
      1,
      "\x1b]10;rgb:2323/2525/2929\x1b\\",
    );
    expect(writeToPty).toHaveBeenNthCalledWith(
      2,
      "\x1b]11;rgb:ffff/ffff/ffff\x1b\\",
    );
  });

  it("answers hex and oklch color queries", () => {
    const { term, handlers } = makeFakeTerm();
    const writeToPty = vi.fn();
    registerThemeQueryHandler(term, writeToPty, () => ({
      foreground: "#232529",
      background: "oklch(1 0 0)",
    }));

    handlers.get(10)?.("?");
    handlers.get(11)?.("?");

    expect(writeToPty).toHaveBeenNthCalledWith(
      1,
      "\x1b]10;rgb:2323/2525/2929\x1b\\",
    );
    expect(writeToPty).toHaveBeenNthCalledWith(
      2,
      "\x1b]11;rgb:ffff/ffff/ffff\x1b\\",
    );
  });

  it("ignores non-query OSC 10/11 payloads", () => {
    const { term, handlers } = makeFakeTerm();
    const writeToPty = vi.fn();
    registerThemeQueryHandler(term, writeToPty, () => ({
      foreground: "rgb(35, 37, 41)",
      background: "rgb(255, 255, 255)",
    }));

    expect(handlers.get(11)?.("#000000")).toBe(false);

    expect(writeToPty).not.toHaveBeenCalled();
  });
});
