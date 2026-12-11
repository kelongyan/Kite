const BEL = "\x07";
const ESC = "\x1b";
const ST = "\x9c";
const CAN = "\x18";
const SUB = "\x1a";

const GROUND_CONTROL = /[\x07\x1b\x90\x98\x9b\x9d-\x9f]/g;
const OSC_CONTROL = /[\x00-\x1f\x80-\x9f]/g;
const STRING_CONTROL = /[\x18\x1a\x1b\x9c]/g;
const OSC_DELIMITER = /[\x07\x18\x1a\x1b\x9c]/g;
const CSI_CONTROL = /[^\x20-\x3f]/g;
const CAPTURED_OSC = /^0*(7|9|133|777);/;
const MAX_OSC_LENGTH = 16 * 1024;
const MAX_CSI_LENGTH = 256;

type State =
  | "ground"
  | "escape"
  | "csi"
  | "osc"
  | "oscEscape"
  | "string"
  | "stringEscape";

export type PtyOutputControl =
  | { kind: "bell" }
  | { kind: "osc"; code: number; data: string };

type ModeObserver = { setMode(mode: 25 | 47 | 1047 | 1049, enabled: boolean): void };

/** Observe control sequences on the live UTF-8 stream without changing its bytes. */
export class PtyEventParser {
  private readonly decoder = new TextDecoder();
  private state: State = "ground";
  private osc: string | null = null;
  private stringEndsAtBell = false;
  private csi: string | null = null;
  private escIntermediates = "";
  private readonly lastBytes?: Uint8Array;
  private readonly emit?: (control: PtyOutputControl) => void;
  private readonly modes?: ModeObserver;

  constructor(observer: ((control: PtyOutputControl) => void) | ModeObserver) {
    if (typeof observer === "function") this.emit = observer;
    else {
      this.modes = observer;
      this.lastBytes = new Uint8Array(3);
    }
  }

  write(bytes: Uint8Array): void {
    // A drain may hand an unfinished control back to xterm mid-codepoint.
    if (this.lastBytes && bytes.length) {
      const tail = bytes.subarray(-3);
      this.lastBytes.copyWithin(0, tail.length);
      this.lastBytes.set(tail, 3 - tail.length);
    }
    const text = this.decoder.decode(bytes, { stream: true });
    let offset = 0;
    while (offset < text.length) {
      if (
        this.state === "escape" ||
        this.state === "oscEscape" ||
        this.state === "stringEscape"
      ) {
        this.consumeEscape(text[offset++]);
        continue;
      }

      let pattern = GROUND_CONTROL;
      if (this.state === "osc") pattern = OSC_CONTROL;
      if (this.state === "string")
        pattern = this.stringEndsAtBell ? OSC_DELIMITER : STRING_CONTROL;
      if (this.state === "csi") pattern = CSI_CONTROL;
      pattern.lastIndex = offset;
      const next = pattern.exec(text);
      const end = next?.index ?? text.length;
      if (this.state === "osc" && this.osc !== null && end > offset) {
        // Keep skipping through the terminator after the capture limit. A
        // BEL ending an oversized OSC must still be consumed as a delimiter.
        this.osc =
          this.osc.length + end - offset <= MAX_OSC_LENGTH
            ? this.osc + text.slice(offset, end)
            : null;
      }
      if (this.state === "csi" && this.csi !== null && end > offset) {
        this.csi = this.csi.length + end - offset <= MAX_CSI_LENGTH
          ? this.csi + text.slice(offset, end)
          : null;
      }
      if (!next) break;
      this.consumeControl(next[0]);
      offset = end + 1;
    }
  }

  /** Finish a sequence cut by eviction before the renderer takes over at ground. */
  consumeContinuation(bytes: Uint8Array): number {
    let end = 0;
    while (end < bytes.length) {
      const start = end;
      if ((bytes[end] & 0xc0) === 0x80) {
        // A UTF-8 C1 introducer or terminator can straddle the cut too.
        do end++; while (end < bytes.length && (bytes[end] & 0xc0) === 0x80);
      } else if (this.state === "ground") {
        break;
      } else if ((this.state === "csi" || this.state === "escape") && bytes[end] === 0x1b) {
        // A fresh ESC cancels the clipped sequence. Replay it in full.
        this.state = "ground";
        break;
      } else if (this.state === "string") {
        while (end < bytes.length && bytes[end] >= 0x20 && bytes[end] !== 0xc2) end++;
      } else if (this.state === "csi") {
        while (end < bytes.length && bytes[end] >= 0x20 && bytes[end] <= 0x3f) end++;
      }
      if (end === start) end++;
      this.write(bytes.subarray(start, end));
    }
    return end;
  }

  /** The retained tail can itself end before a clipped sequence terminates. */
  private get continuation(): string {
    if (this.state === "escape") return ESC + this.escIntermediates;
    if (this.state === "csi") return `${ESC}[${this.csi ?? "??"}`;
    if (this.state === "string" || this.state === "stringEscape") {
      // Discarded OSC/DCS headers and payloads must never dispatch on replay.
      const ignored = this.stringEndsAtBell ? `${ESC}]x` : `${ESC}_`;
      return this.state === "stringEscape" ? ignored + ESC : ignored;
    }
    return "";
  }

  resume(write: (bytes: Uint8Array) => void): void {
    const pending = this.continuation;
    if (pending) write(new TextEncoder().encode(pending));
    const tail = this.lastBytes;
    if (!tail) return;
    // TextDecoder can still own the first 1..3 bytes of a UTF-8 character.
    let i = tail.length - 1;
    while (i >= 0 && (tail[i] & 0xc0) === 0x80) i--;
    const lead = tail[i];
    if (lead >= 0xc2 && lead <= 0xf4) {
      const width = lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
      if (tail.length - i < width) write(tail.subarray(i));
    }
  }

  private consumeControl(char: string): void {
    if (this.state === "csi") {
      if (char >= "@" && char <= "~") {
        this.finishCsi(char);
      } else if (char === ESC || char === CAN || char === SUB || char >= "\x80") {
        this.consumeGround(char);
      }
      return;
    }
    if (this.state === "string") {
      this.state = char === ESC ? "stringEscape" : "ground";
      return;
    }
    if (this.state === "osc") {
      if (char === ST || char === BEL) {
        this.finishOsc();
      } else if (char === ESC) {
        this.state = "oscEscape";
      } else if (char === CAN || char === SUB || char >= "\x80") {
        this.osc = null;
        this.consumeGround(char);
      }
      return;
    }
    this.consumeGround(char);
  }

  private consumeEscape(char: string): void {
    if (this.state === "stringEscape") {
      // DCS can wrap other sequences with doubled ESCs (e.g. tmux). Stay
      // inside the string until its own ST or cancellation.
      this.state =
        char === "\\" || char === ST || char === CAN || char === SUB || (this.stringEndsAtBell && char === BEL)
          ? "ground"
          : "string";
      return;
    }
    if (this.state === "oscEscape") {
      if (char === "\\") {
        this.finishOsc();
        return;
      }
      this.osc = null;
      this.state = "escape";
    }

    if (this.modes && char >= " " && char <= "/") {
      this.escIntermediates = (this.escIntermediates + char).slice(-2);
      return;
    }
    if (this.escIntermediates && char >= "0" && char <= "~") {
      this.state = "ground";
      return;
    }

    if (char === "]") this.startOsc();
    else if ("PX^_".includes(char)) this.startString(false);
    else if (char === "[" && this.modes) this.startCsi();
    else if (char === "c" && this.modes) {
      this.state = "ground";
      this.modes.setMode(47, false);
      this.modes.setMode(25, true);
    } else if (char === BEL) this.emit?.({ kind: "bell" });
    else if (char === ESC || char === CAN || char === SUB || (char >= " " && char !== "\x7f")) {
      this.consumeGround(char);
    }
  }

  private consumeGround(char: string): void {
    this.state = "ground";
    if (char === ESC) {
      this.state = "escape";
      this.escIntermediates = "";
    }
    else if (char === "\x9b" && this.modes) this.startCsi();
    else if (char === "\x9d") this.startOsc();
    else if ("\x90\x98\x9e\x9f".includes(char)) this.startString(false);
    else if (char === BEL) this.emit?.({ kind: "bell" });
  }

  private startCsi(): void {
    this.state = "csi";
    this.csi = "";
  }

  private finishCsi(final: string): void {
    const body = this.csi;
    this.state = "ground";
    this.csi = null;
    if (body === null) return;
    if (final === "p" && /^[\d:;]*!$/.test(body)) {
      this.modes?.setMode(25, true); // DECSTR leaves the active screen alone.
    } else if ((final === "h" || final === "l") && /^\?[\d:;]*$/.test(body)) {
      // xterm accepts up to 32 parameters and ignores their subparameters here.
      for (const param of body.slice(1).split(";", 32)) {
        const mode = Number.parseInt(param, 10);
        if (mode === 25 || mode === 47 || mode === 1047 || mode === 1049)
          this.modes?.setMode(mode, final === "h");
      }
    }
  }

  private startString(endsAtBell: boolean): void {
    this.state = "string";
    this.stringEndsAtBell = endsAtBell;
  }

  private startOsc(): void {
    if (this.modes) {
      this.startString(true);
      return;
    }
    this.state = "osc";
    this.osc = "";
  }

  private finishOsc(): void {
    const osc = this.osc;
    this.state = "ground";
    this.osc = null;
    if (osc === null) return;
    const prefix = CAPTURED_OSC.exec(osc);
    if (prefix) {
      this.emit?.({
        kind: "osc",
        code: Number(prefix[1]),
        data: osc.slice(prefix[0].length),
      });
    }
  }
}
