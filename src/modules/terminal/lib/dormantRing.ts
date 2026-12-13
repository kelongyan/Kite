import { PtyEventParser } from "./ptyEventParser";

const DEFAULT_BYTE_CAP = 1024 * 1024;
const DEFAULT_BLOCK_SIZE = 16 * 1024;
const enc = new TextEncoder();
const EMPTY_BLOCK = new Uint8Array();

// No \x1bc here: a full reset would erase the snapshot restored just before
// the drain, scrollback included.
const OVERFLOW_NOTICE = enc.encode(
  "\r\n\x1b[0m\x1b[2m[kite: some output was dropped while this tab was hidden]\x1b[0m\r\n",
);

const LF = 0x0a;

/**
 * Byte buffer for PTY output while a leaf has no renderer slot. Chunks are
 * coalesced into fixed-size blocks (capacity bound by bytes, not chunk
 * count); on overflow the oldest blocks are dropped and drain() resumes from
 * the next line boundary instead of resetting the terminal.
 */
export class DormantRing {
  private blocks: Uint8Array[] = [];
  private head = 0;
  private tailLen = 0;
  private total = 0;
  private discarded?: PtyEventParser;
  private droppedThroughNewline = false;
  private screen = "";
  private cursor = "";

  constructor(
    private readonly byteCap = DEFAULT_BYTE_CAP,
    private readonly blockSize = DEFAULT_BLOCK_SIZE,
  ) {}

  push(bytes: Uint8Array): void {
    let offset = 0;
    while (offset < bytes.length) {
      let tail = this.blocks[this.blocks.length - 1];
      if (!tail || this.tailLen === tail.length) {
        tail = new Uint8Array(Math.min(this.blockSize, this.byteCap));
        this.blocks.push(tail);
        this.tailLen = 0;
      }
      const n = Math.min(tail.length - this.tailLen, bytes.length - offset);
      tail.set(bytes.subarray(offset, offset + n), this.tailLen);
      this.tailLen += n;
      this.total += n;
      offset += n;

      if (this.total > this.byteCap) {
        this.discarded ??= new PtyEventParser({
          setMode: (mode, enabled) => {
            const sequence = `\x1b[?${mode}${enabled ? "h" : "l"}`;
            if (mode === 25) this.cursor = sequence;
            else this.screen = sequence;
          },
        });
        const dropped = this.blocks[this.head];
        this.droppedThroughNewline = dropped[dropped.length - 1] === LF;
        this.discarded.write(dropped);
        this.total -= dropped.length;
        this.blocks[this.head++] = EMPTY_BLOCK;
        if (this.head > 16 && this.head > this.blocks.length / 2) {
          this.blocks = this.blocks.slice(this.head);
          this.head = 0;
        }
      }
    }
  }

  drain(write: (bytes: Uint8Array) => void): boolean {
    const last = this.blocks.length - 1;
    if (last < 0) return false;
    this.blocks[last] = this.blocks[last].subarray(0, this.tailLen);
    const discarded = this.discarded;
    let first = this.head;
    let skip = 0;
    if (discarded) {
      // The line fragment skipped after eviction can contain mode changes too.
      if (!this.droppedThroughNewline)
        skip = this.blocks[first].indexOf(LF) + 1;
      discarded.write(this.blocks[first].subarray(0, skip));
      for (; first <= last; first++) {
        const block = this.blocks[first];
        skip += discarded.consumeContinuation(block.subarray(skip));
        if (skip < block.length) break;
        skip = 0;
      }
      // Unknown modes belong to the snapshot. Put the notice on the same
      // screen as the first surviving output, preserving normal scrollback.
      const modes = this.screen + this.cursor;
      if (modes) write(enc.encode(modes));
      write(OVERFLOW_NOTICE);
      if (first > last) discarded.resume(write);
    }
    for (let i = first; i <= last; i++) {
      write(this.blocks[i].subarray(i === first ? skip : 0));
    }
    this.blocks = [];
    this.head = 0;
    this.tailLen = 0;
    this.total = 0;
    this.discarded = undefined;
    this.screen = "";
    this.cursor = "";
    return discarded !== undefined;
  }

  byteLength(): number {
    return this.total;
  }
}
