// A renderer snapshot contains cells and modes. Keep an unfinished UTF-8
// character or CSI in the session so a replacement renderer gets it whole.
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
  if (bytes[end - 1] === 0x1b) return end - 1;

  // CSI parameter/intermediate bytes end at 0x3f. Limit lookbehind so a
  // flood of digits or spaces can never accumulate an unbounded prefix.
  const limit = Math.max(0, end - 512);
  let start = end;
  while (start > limit && bytes[start - 1] >= 0x20 && bytes[start - 1] <= 0x3f)
    start--;
  if (
    start >= 2 &&
    ((bytes[start - 2] === 0x1b && bytes[start - 1] === 0x5b) ||
      (bytes[start - 2] === 0xc2 && bytes[start - 1] === 0x9b))
  )
    return start - 2;
  return end;
}
