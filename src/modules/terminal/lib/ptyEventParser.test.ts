import { describe, expect, it } from "vitest";
import { PtyEventParser, type PtyOutputControl } from "./ptyEventParser";

const encode = (text: string) => new TextEncoder().encode(text);

function setup() {
  const events: PtyOutputControl[] = [];
  const parser = new PtyEventParser((event) => {
    events.push(event);
  });
  return { parser, events };
}

describe("PtyEventParser", () => {
  it("captures UTF-8 payloads, BEL and split ST across single-byte chunks", () => {
    const { parser, events } = setup();
    const bytes = encode(
      "\x1b[1m普通输出🧪\x07\x1b]133;C;echo 构建🚀\x1b\\" +
        "\x1b]7;file:///临时\x07\x9d777;notify;任务;完成\x9c",
    );
    for (let i = 0; i < bytes.length; i++)
      parser.write(bytes.subarray(i, i + 1));
    expect(events).toEqual([
      { kind: "bell" },
      { kind: "osc", code: 133, data: "C;echo 构建🚀" },
      { kind: "osc", code: 7, data: "file:///临时" },
      { kind: "osc", code: 777, data: "notify;任务;完成" },
    ]);
  });

  it("skips other OSCs and embedded control strings without ringing", () => {
    const { parser, events } = setup();
    parser.write(
      encode("\x1b]2;title\x07\x1b]bad;unknown\x07\x1b]52;c;SGVsbG8=\x07"),
    );
    parser.write(encode("\x1bPtmux;\x1b\x1b]9;notice\x07\x1b\x1b\\\x07\x1b"));
    parser.write(encode("\\\x1b_ignore\x07\x1b\\\x07"));
    expect(events).toEqual([{ kind: "bell" }]);
  });

  it("skips oversized OSC data through its terminator and resumes", () => {
    const { parser, events } = setup();
    parser.write(encode(`\x1b]9;${"x".repeat(16_384)}`));
    parser.write(encode("more\x07\x1b]9;ready\x07\x07"));
    expect(events).toEqual([
      { kind: "osc", code: 9, data: "ready" },
      { kind: "bell" },
    ]);
  });

  it("requires a valid terminator for OSC and recovers after cancellation", () => {
    const { parser, events } = setup();
    parser.write(encode("\x1b]133;D;1\x1b"));
    expect(events).toEqual([]);
    parser.write(
      encode("[1m\x1b]9;canceled\x18\x1bPignored\x1a\x1b]9;ready\x1b\\"),
    );
    expect(events).toEqual([{ kind: "osc", code: 9, data: "ready" }]);
  });

  it("observes only screen and cursor changes in complete private mode sequences", () => {
    const changes: [number, boolean][] = [];
    const parser = new PtyEventParser({
      setMode: (mode, enabled) => changes.push([mode, enabled]),
    });
    const bytes = encode(
      "\x1b[25h\x1b[>25;1049l\x1b[?25;1049$p\x1b[?47\x18h" +
      "\x9b?001;0025;1048;1049:1h\x1b[?7;1047;25l\x1b[!p\x1bc",
    );
    for (const byte of bytes) parser.write(Uint8Array.of(byte));
    expect(changes).toEqual([
      [25, true], [1049, true], [1047, false], [25, false],
      [25, true], // DECSTR
      [47, false], [25, true], // RIS
    ]);
  });

  it("keeps the live event callback independent of mode observation", () => {
    const { parser, events } = setup();
    parser.write(encode("\x1b[?25;1049h\x07\x9b?25l\x1bc\x1b]9;ready\x07"));
    expect(events).toEqual([
      { kind: "bell" },
      { kind: "osc", code: 9, data: "ready" },
    ]);
  });
});
