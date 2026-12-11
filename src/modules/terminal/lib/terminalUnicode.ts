import {
  GRAPHEME_BREAK_MASK,
  GRAPHEME_BREAK_Regional_Indicator,
  getInfo,
  infoToWidth,
  shouldJoin,
} from "@xterm/addon-unicode-graphemes/src/third-party/UnicodeProperties";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import type { IUnicodeVersionProvider, Terminal } from "@xterm/xterm";

// The 83 Emoji_Presentation scalars missing from the addon's wide table that
// system ConPTY 10.0.26100.10248 measured as two cells. Newer WebViews also
// classify e.g. U+1FAE9 as emoji, while this console still gives it one cell.
const conptyWideEmojiRanges = [
  [0x1f1e6, 0x1f1ff],
  [0x1f6dc, 0x1f6df],
  [0x1f7f0, 0x1f7f0],
  [0x1f979, 0x1f979],
  [0x1f9cc, 0x1f9cc],
  [0x1fa75, 0x1fa77],
  [0x1fa7b, 0x1fa7c],
  [0x1fa87, 0x1fa88],
  [0x1faa9, 0x1faaf],
  [0x1fab7, 0x1fabd],
  [0x1fabf, 0x1fabf],
  [0x1fac3, 0x1fac5],
  [0x1face, 0x1facf],
  [0x1fad7, 0x1fadb],
  [0x1fae0, 0x1fae8],
  [0x1faf0, 0x1faf8],
] as const;

function conptyWidth(codepoint: number): 0 | 1 | 2 {
  if (codepoint < 0x7f) return codepoint < 0x20 ? 0 : 1;
  if (codepoint < 0xa0) return 0;
  // Use the pinned addon's scalar width table. System ConPTY gives even
  // variation selectors, combining marks and ZWJ individually addressable cells.
  const width = infoToWidth(getInfo(codepoint));
  if (
    width === 1 &&
    codepoint >= 0x1f1e6 &&
    codepoint <= 0x1faf8 &&
    conptyWideEmojiRanges.some(([lo, hi]) => lo <= codepoint && codepoint <= hi)
  ) {
    return 2;
  }
  return width;
}

const conptyUnicode: IUnicodeVersionProvider = {
  version: "conpty-console",
  wcwidth: conptyWidth,
  // xterm 6 stores the join flag in bit 0 and the width in bits 1 and 2.
  charProperties: (codepoint) => conptyWidth(codepoint) << 1,
};

// Of the 97 Emoji_Presentation scalars (Unicode 17) narrow in the pinned
// table, OpenConsole 1.25.2611.09001 widens 64. Relative to the system
// profile that is seven additions, with the 26 single regional indicators
// narrow. A joined pair of indicators still occupies two columns.
const openConsoleWide = new Set([
  0x1fa89, 0x1fa8f, 0x1fabe, 0x1fac6, 0x1fadc, 0x1fadf, 0x1fae9,
]);

function openConsoleWidth(codepoint: number): 0 | 1 | 2 {
  if (codepoint >= 0x1f1e6 && codepoint <= 0x1f1ff) return 1;
  if (openConsoleWide.has(codepoint)) return 2;
  return conptyWidth(codepoint);
}

function graphemeWidth(codepoint: number): 0 | 1 | 2 {
  return codepoint === 0xfe0f ? 2 : openConsoleWidth(codepoint);
}

// Remaining differences between the pinned scalar table and OpenConsole
// 1.25's Unicode 16 table (CodepointWidthDetector::_graphemeNextConsole).
// ROW::Write gives even a zero-width standalone scalar one addressable cell.
const openConsoleScalarRanges = [
  [0x2630, 0x2637, 2],
  [0x268a, 0x268f, 2],
  [0x2ffc, 0x2fff, 2],
  [0x302a, 0x302d, 1],
  [0x3099, 0x309a, 1],
  [0x31e4, 0x31e5, 2],
  [0x31ef, 0x31ef, 2],
  [0x4dc0, 0x4dff, 2],
  [0x16fe4, 0x16fe4, 1],
  [0x18cff, 0x18cff, 2],
  [0x1aff0, 0x1aff3, 2],
  [0x1aff5, 0x1affb, 2],
  [0x1affd, 0x1affe, 2],
  [0x1b11f, 0x1b122, 2],
  [0x1b132, 0x1b132, 2],
  [0x1b155, 0x1b155, 2],
  [0x1d300, 0x1d356, 2],
  [0x1d360, 0x1d376, 2],
] as const;

function openConsoleScalarWidth(codepoint: number): 0 | 1 | 2 {
  if (codepoint >= 0x2630 && codepoint <= 0x1d376) {
    for (const [low, high, width] of openConsoleScalarRanges) {
      if (codepoint < low) break;
      if (codepoint <= high) return width;
    }
  }
  return openConsoleWidth(codepoint);
}

const openConsoleGraphemes: IUnicodeVersionProvider = {
  version: "openconsole-graphemes",
  wcwidth: graphemeWidth,
  charProperties(codepoint, preceding) {
    // Same break table and joining rules as the pinned UnicodeGraphemesAddon.
    // Keep its break state above xterm's width and join bits.
    if (codepoint >= 0x20 && codepoint < 0x7f && preceding >> 3 === 0) {
      return 1 << 1;
    }
    const info = getInfo(codepoint);
    const state = preceding ? shouldJoin(preceding >> 3, info) : info;
    const join = preceding !== 0 && state > 0;
    let width = graphemeWidth(codepoint);
    if (join) {
      const previousWidth = (preceding >> 1) & 3;
      const regionalPair =
        (info & GRAPHEME_BREAK_MASK) === GRAPHEME_BREAK_Regional_Indicator;
      if (previousWidth === 2 || regionalPair) width = 2;
    }
    return ((state & GRAPHEME_BREAK_MASK) << 3) | (width << 1) | Number(join);
  },
};

const windowsProviders = {
  "conpty-console": conptyUnicode,
  "openconsole-graphemes": openConsoleGraphemes,
  // Only for a PTY created with PSEUDOCONSOLE_GLYPH_WIDTH_CONSOLE.
  "openconsole-console": {
    version: "openconsole-console",
    wcwidth: openConsoleScalarWidth,
    charProperties: (codepoint) => openConsoleScalarWidth(codepoint) << 1,
  },
} satisfies Record<string, IUnicodeVersionProvider>;

export type TerminalUnicodeProfile = keyof typeof windowsProviders;

// xterm 6 clears precedingJoinState on CSI/BS and then reads it at the start
// of InputHandler.print. The provider alone cannot supply the previous width
// at that point. OpenConsole resumes from the cell to the left of the cursor.
interface XtermPrintHandler {
  _parser: { precedingJoinState: number };
  _activeBuffer: {
    x: number;
    y: number;
    ybase: number;
    lines: {
      get(y: number): {
        getString(x: number): string;
        getWidth(x: number): number;
        addCodepointToCell(x: number, code: number, width: number): void;
      };
    };
  };
  print(data: Uint32Array, start: number, end: number): void;
}

function resumeGrapheme(input: XtermPrintHandler, cols: number, next: number) {
  const { x, y, ybase, lines } = input._activeBuffer;
  if (x === 0 || x >= cols) return; // A pending wrap starts a new row after a control.
  const line = lines.get(ybase + y);
  const index = line.getWidth(x - 1) === 0 ? x - 2 : x - 1;
  if (index < 0) return;
  const width = line.getWidth(index);
  if (index + width !== x) return;
  const text = line.getString(index);
  // Only the last break kind and the cell width survive in our provider's
  // state. A joined RI pair has consumed its pairing opportunity.
  const tail = text.charCodeAt(text.length - 1);
  const last = text.length - (tail >= 0xdc00 && tail <= 0xdfff ? 2 : 1);
  let kind = getInfo(text.codePointAt(last) ?? 0x20) & GRAPHEME_BREAK_MASK;
  if (kind === GRAPHEME_BREAK_Regional_Indicator && last > 0) kind = 0;
  const previous = (kind << 3) | (width << 1);
  if (!(openConsoleGraphemes.charProperties(next, previous) & 1)) return;
  // An erased Win32 cell contributes a literal space to the new cluster.
  if (!text) line.addCodepointToCell(index, 0x20, 1);
  input._parser.precedingJoinState = previous;
}

const restorePrint = new WeakMap<Terminal, () => void>();

function configureGraphemePrint(term: Terminal, enabled: boolean) {
  if (!enabled) {
    restorePrint.get(term)?.();
    restorePrint.delete(term);
    return;
  }
  if (restorePrint.has(term)) return;
  const { _core } = term as unknown as {
    _core: { _inputHandler: XtermPrintHandler };
  };
  const input = _core._inputHandler;
  const print = input.print;
  input._parser.precedingJoinState = 0;
  input.print = function (data, start, end) {
    if (start < end && this._parser.precedingJoinState === 0) {
      resumeGrapheme(this, term.cols, data[start]);
    }
    print.call(this, data, start, end);
  };
  restorePrint.set(term, () => {
    input.print = print;
    input._parser.precedingJoinState = 0;
  });
}

export function configureTerminalUnicode(
  term: Terminal,
  isWindows: boolean,
  profile: TerminalUnicodeProfile = "conpty-console",
) {
  configureGraphemePrint(
    term,
    isWindows && profile === "openconsole-graphemes",
  );
  const unicode = term.unicode;
  if (isWindows) {
    const provider = windowsProviders[profile];
    if (!unicode.versions.includes(provider.version))
      unicode.register(provider);
    unicode.activeVersion = provider.version;
  } else {
    if (!unicode.versions.includes("11")) term.loadAddon(new Unicode11Addon());
    unicode.activeVersion = "11";
  }
}
