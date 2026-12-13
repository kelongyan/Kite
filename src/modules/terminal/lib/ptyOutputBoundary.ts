// A renderer snapshot contains cells and modes, but no partial parser state.
export function completePtyOutputLength(bytes: Uint8Array): number {
  let end = bytes.length;
  let lead = end - 1;
  while (lead >= 0 && end - lead <= 4 && (bytes[lead] & 0xc0) === 0x80) lead--;
  if (lead >= 0) {
    const byte = bytes[lead];
    if (byte >= 0xc2 && byte <= 0xf4) {
      const length = byte < 0xe0 ? 2 : byte < 0xf0 ? 3 : 4;
      if (end - lead < length) end = lead;
    }
  }
  if (!end) return 0;
  // A trailing ESC may be the first half of a string terminator.
  const trailingEscape = bytes[end - 1] === 0x1b;
  const stringStart = unfinishedStringStart(
    bytes,
    trailingEscape ? end - 1 : end,
  );
  if (stringStart !== -1) return stringStart;
  if (trailingEscape) return end - 1;

  // CSI parameter/intermediate bytes end at 0x3f. Limit lookbehind so a
  // flood of digits or spaces can never accumulate an unbounded prefix.
  const limit = Math.max(0, end - 512);
  let start = end;
  while (start > limit && bytes[start - 1] >= 0x20 && bytes[start - 1] <= 0x3f)
    start--;
  if (bytes[start - 1] === 0x1b && bytes[start] <= 0x2f) {
    // ESC intermediates, for example the character set selector ESC ( B.
    let i = start;
    while (i < end && bytes[i] <= 0x2f) i++;
    if (i === end) return start - 1;
  }
  if (
    start >= 2 &&
    ((bytes[start - 2] === 0x1b && bytes[start - 1] === 0x5b) ||
      (bytes[start - 2] === 0xc2 && bytes[start - 1] === 0x9b))
  )
    return start - 2;
  return end;
}

// Only the last introducer can still be open. Bound the retained payload
// like the live OSC observer, including when the terminator never arrives.
function unfinishedStringStart(bytes: Uint8Array, end: number): number {
  const limit = Math.max(0, end - 16 * 1024);
  let bell = false;
  for (let i = end - 1; i >= limit; i--) {
    const byte = bytes[i];
    if (byte === 0x18 || byte === 0x1a) break;
    if (byte === 0x07) bell = true;
    if (byte !== 0x1b && byte !== 0xc2) continue;
    const next = bytes[i + 1];
    if (byte === 0xc2 && (next < 0x80 || next > 0x9f)) continue;
    const code = byte === 0x1b ? next : next - 0x40;
    if (code === 0x5d && !bell) return i; // OSC
    if (code === 0x50 || code === 0x58 || code === 0x5e || code === 0x5f)
      return i; // DCS, SOS, PM, APC
    break;
  }
  return -1;
}
