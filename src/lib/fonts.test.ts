import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  findUnavailableFonts,
  isFontAvailable,
  resolveFontFamily,
  splitLegacyFontFamily,
} from "./fonts";

const FALLBACK =
  '"Kite Sans SC", "Sarasa Mono SC", "Sarasa Term SC", "Source Han Mono SC", "Source Han Sans SC", "LXGW WenKai Mono", "LXGW WenKai", "Noto Sans Mono CJK SC", "Noto Serif CJK SC", "Noto Sans SC", "Noto Serif SC", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei Mono", "Microsoft YaHei", "Microsoft YaHei UI", "DengXian", "SimHei", "SimSun", "FangSong", "KaiTi", "NSimSun", "SFMono-Regular", "Menlo", monospace';
const DEFAULT_STACK = `"Kite Mono", "Kite Mono Symbols", ${FALLBACK}`;

function withoutFallbackFamilies(...families: string[]): string {
  const removed = new Set(families.map((family) => family.toLowerCase()));
  return FALLBACK.split(", ")
    .filter((family) => !removed.has(family.replace(/"/g, "").toLowerCase()))
    .join(", ");
}

describe("resolveFontFamily", () => {
  it("uses the bundled mono font before explicit CJK fallbacks", () => {
    expect(resolveFontFamily("JetBrainsMono Nerd Font", "Microsoft YaHei")).toBe(
      `"JetBrainsMono Nerd Font", "Kite Mono", "Kite Mono Symbols", "Microsoft YaHei", ${withoutFallbackFamilies("Microsoft YaHei")}`,
    );
  });

  it("uses the bundled mono font before automatic CJK fallbacks", () => {
    expect(resolveFontFamily("Fira Code", "")).toBe(
      `"Fira Code", "Kite Mono", "Kite Mono Symbols", ${FALLBACK}`,
    );
  });

  it("cleans quotes and trims both font inputs", () => {
    expect(resolveFontFamily('  "Fira Code"  ', " 'SimSun' ")).toBe(
      `"Fira Code", "Kite Mono", "Kite Mono Symbols", "SimSun", ${withoutFallbackFamilies("SimSun")}`,
    );
  });

  it("accepts comma-separated advanced stacks and removes duplicates", () => {
    expect(resolveFontFamily("Foo, monospace", "Microsoft YaHei")).toBe(
      `"Foo", monospace, "Kite Mono", "Kite Mono Symbols", "Microsoft YaHei", ${FALLBACK.replace(
        ", \"Microsoft YaHei\"",
        "",
      ).replace(", monospace", "")}`,
    );
  });

  it("strips stray internal quotes to avoid malformed tokens", () => {
    expect(resolveFontFamily('Foo"Bar', "")).toBe(
      `"FooBar", "Kite Mono", "Kite Mono Symbols", ${FALLBACK}`,
    );
  });

  it("uses the default stack for empty code input", () => {
    expect(resolveFontFamily("", "")).toBe(DEFAULT_STACK);
    expect(resolveFontFamily("   ", "   ")).toBe(DEFAULT_STACK);
  });

  it("places the bundled symbol face right after the bundled mono font", () => {
    // The box-drawing face must follow the code font (a system font the user
    // picked still wins for the glyphs it covers) and precede the CJK
    // fallbacks, so a frame character never resolves against a CJK face.
    const stack = resolveFontFamily("", "");
    expect(stack.indexOf('"Kite Mono Symbols"')).toBeGreaterThan(
      stack.indexOf('"Kite Mono"'),
    );
    expect(stack.indexOf('"Kite Mono Symbols"')).toBeLessThan(
      stack.indexOf('"Kite Sans SC"'),
    );
  });
});

describe("resolveFontFamily fallback filtering", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // The bundled family always matches (document.fonts lists the @font-face),
  // every other candidate measures as the baseline, i.e. not installed.
  // The candidate cache keys on the live document, so each stub re-probes.
  function stubOnlyBundledInstalled() {
    const blankCanvas = { measureText: () => ({ width: 100 }), font: "" };
    vi.stubGlobal("document", {
      fonts: [{ family: '"Kite Sans SC"' }],
      createElement: () => ({ getContext: () => blankCanvas }),
    });
  }

  it("keeps only candidates the availability probe matches", () => {
    stubOnlyBundledInstalled();
    expect(resolveFontFamily("", "")).toBe(
      '"Kite Mono", "Kite Mono Symbols", "Kite Sans SC", "SFMono-Regular", "Menlo", monospace',
    );
  });

  it("keeps the full chain when the probe matches nothing at all", () => {
    // jsdom-like: no @font-face list, canvas measures every family as the
    // baseline. The chain must not collapse to nothing.
    vi.stubGlobal("document", {
      fonts: [],
      createElement: () => ({
        getContext: () => ({ measureText: () => ({ width: 100 }), font: "" }),
      }),
    });
    expect(resolveFontFamily("Fira Code", "")).toBe(
      `"Fira Code", "Kite Mono", "Kite Mono Symbols", ${FALLBACK}`,
    );
  });
});

describe("splitLegacyFontFamily", () => {
  it("keeps a single code font and enables automatic CJK fallback", () => {
    expect(splitLegacyFontFamily("Fira Code")).toEqual({
      codeFontFamily: "Fira Code",
      cjkFontFamily: "",
    });
  });

  it("splits the former recommended font stack", () => {
    expect(
      splitLegacyFontFamily("JetBrains Mono, 'Microsoft YaHei', monospace"),
    ).toEqual({
      codeFontFamily: "JetBrains Mono",
      cjkFontFamily: "Microsoft YaHei",
    });
  });

  it("preserves an ambiguous advanced stack without losing data", () => {
    expect(splitLegacyFontFamily("Foo, Bar, monospace")).toEqual({
      codeFontFamily: "Foo, Bar, monospace",
      cjkFontFamily: "",
    });
    expect(
      splitLegacyFontFamily("Foo, Bar, 'Microsoft YaHei', monospace"),
    ).toEqual({
      codeFontFamily: "Foo, Bar, 'Microsoft YaHei', monospace",
      cjkFontFamily: "",
    });
  });

  it("normalizes empty and retired default values", () => {
    expect(splitLegacyFontFamily("")).toEqual({
      codeFontFamily: "Kite Mono",
      cjkFontFamily: "",
    });
    expect(splitLegacyFontFamily("Monaco")).toEqual({
      codeFontFamily: "Kite Mono",
      cjkFontFamily: "",
    });
  });
});

describe("isFontAvailable", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubDocument(fontFamilies: string[], canvasContext: unknown) {
    vi.stubGlobal("document", {
      fonts: fontFamilies.map((family) => ({ family })),
      createElement: () => ({ getContext: () => canvasContext }),
    });
  }

  // Every baseline measures the same width, so a canvas probe reports "missing".
  const blankCanvas = { measureText: () => ({ width: 100 }), font: "" };

  it("treats a family the app bundles via @font-face as available", () => {
    // The declared face shadows the system install, so a canvas probe measures
    // the (possibly unloaded) web font and wrongly reports it missing.
    stubDocument(['"Kite Mono"', "Inter Variable"], blankCanvas);

    expect(isFontAvailable("Kite Mono")).toBe(true);
    expect(isFontAvailable("  'kite mono'  ")).toBe(true);
    expect(isFontAvailable("Inter Variable")).toBe(true);
  });

  it("does not claim a family that is neither bundled nor installed", () => {
    stubDocument(['"Kite Mono"'], blankCanvas);

    expect(isFontAvailable("Definitely Not A Real Font XYZ")).toBe(false);
  });

  it("treats generic and empty families as available", () => {
    expect(isFontAvailable("")).toBe(true);
    expect(isFontAvailable("monospace")).toBe(true);
  });
});

describe("findUnavailableFonts", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubMissingProbe() {
    vi.stubGlobal("document", {
      fonts: [],
      createElement: () => ({
        getContext: () => ({ measureText: () => ({ width: 100 }), font: "" }),
      }),
    });
  }

  it("reports only the families the probe cannot match", () => {
    stubMissingProbe();
    expect(findUnavailableFonts("LXGW WenKai Regular, Def Not Real XYZ")).toEqual(
      ["LXGW WenKai Regular", "Def Not Real XYZ"],
    );
  });

  it("keeps generic families and ignores separators and quotes", () => {
    stubMissingProbe();
    expect(findUnavailableFonts(" 'Fira Code' ,, monospace ")).toEqual([
      "Fira Code",
    ]);
  });

  it("returns nothing for an empty value", () => {
    stubMissingProbe();
    expect(findUnavailableFonts("")).toEqual([]);
  });
});

describe("ensureMonoFontsLoaded weight handling", () => {
  afterEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
  });

  function stubFontLoader() {
    const loaded: string[] = [];
    const probes: (string | undefined)[] = [];
    vi.stubGlobal("document", {
      fonts: {
        load: (spec: string, text?: string) => {
          loaded.push(spec);
          probes.push(text);
          return Promise.resolve();
        },
      },
    });
    return { loaded, probes };
  }

  it("loads the preference weight alongside the base pair", async () => {
    const { loaded } = stubFontLoader();
    const { ensureMonoFontsLoaded } = await import("./fonts");
    await ensureMonoFontsLoaded("500");
    expect(loaded).toContain('500 14px "Kite Mono"');
    expect(loaded).toContain('500 14px "Kite Sans SC"');
    expect(loaded).toContain('400 14px "Kite Mono"');
  });

  it("loads the symbol face for every bundled weight", async () => {
    // The box-drawing face has to be settled before the terminal measures its
    // first cell, or frame characters fall back and the grid is mismeasured.
    const { loaded } = stubFontLoader();
    const { ensureMonoFontsLoaded } = await import("./fonts");
    await ensureMonoFontsLoaded("400");
    expect(loaded).toContain('400 14px "Kite Mono Symbols"');
    expect(loaded).toContain('700 14px "Kite Mono Symbols"');
  });

  it("probes the symbol face with a character inside its unicode-range", async () => {
    // document.fonts.load() probes with a space by default. The symbol faces
    // are range-restricted and do not cover U+0020, so the default probe
    // matches nothing and the files are never fetched. The probe string
    // carries one character from every declared range (Fira box drawing,
    // Cascadia braille, Noto Symbols 2, Noto Symbols, Nerd Font BMP PUA and
    // Nerd Font supplementary PUA) so a single call settles all of them.
    const { probes } = stubFontLoader();
    const { ensureMonoFontsLoaded } = await import("./fonts");
    await ensureMonoFontsLoaded("400");
    const symbolProbe = "\u2500\u280b\u23f5\u23bf\ue718\u{f04c5}";
    const symbolIndex = probes.indexOf(symbolProbe);
    expect(symbolIndex).toBeGreaterThanOrEqual(0);
    expect(probes.filter((text) => text === symbolProbe).length).toBe(2);
  });

  it("maps bold to 700 and normal to 400", async () => {
    const { loaded } = stubFontLoader();
    const { ensureMonoFontsLoaded } = await import("./fonts");
    await ensureMonoFontsLoaded("bold");
    expect(loaded).toContain('700 14px "Kite Mono"');
    expect(loaded).not.toContain('bold 14px "Kite Mono"');
    await ensureMonoFontsLoaded("normal");
    expect(loaded).toContain('400 14px "Kite Mono"');
  });
});

describe("bundled symbol coverage contract", () => {
  // Glyphs the primary agent CLIs (Claude Code, Codex, opencode) draw into
  // their pinned frames: box drawing and blocks, braille spinners, the
  // bypass triangles, the tool gutter mark, star spinners, geometric
  // bullets, and the prompt angle bracket. Nerd Font PUA codepoints cover
  // pi-open-tui footer icons and runtime symbols. Every one must be
  // declared inside a bundled "Kite Mono Symbols" face, or it silently
  // resolves against a system font whose advance does not match the
  // terminal cell.
  const REQUIRED_GLYPHS = [
    0x2500, 0x256d, 0x2588, 0x2594, 0x23b8, 0x23bf, 0x23f5, 0x23fa,
    0x2722, 0x2733, 0x2736, 0x273b, 0x273d, 0x276f, 0x25b6, 0x25c8,
    0x25cf, 0x2800, 0x280b, 0x28ff,
    // pi-open-tui Nerd Font footer icons: folder, server, tag, git branch,
    // clock, check, reorder, code, lightbulb, upload, download, database,
    // cost, speed (plane 15), hourglass, warning, plug.
    0xf07c, 0xf233, 0xf02b, 0xf418, 0xf017, 0xf00c, 0xf0c9, 0xf121,
    0xf0eb, 0xf093, 0xf019, 0xf1c0, 0xf155, 0xf04c5, 0xf252, 0xf071,
    0xf1e6,
    // pi-open-tui runtime icons: nodejs, rust, go, python, ruby, java,
    // cpp, c, swift, kotlin, deno, bun, php, haskell, julia, lua, elixir,
    // erlang, gleam, crystal, dart, nim, zig, ocaml, clojure, scala, perl,
    // r, elm, haxe, vagrant, terraform, and the generic terminal fallback.
    0xe718, 0xe7a8, 0xe626, 0xe73c, 0xe739, 0xe256, 0xe61d, 0xe61e,
    0xe755, 0xe634, 0xe7fb, 0xe76f, 0xe73d, 0xe777, 0xe624, 0xe620,
    0xe62b, 0xe7b1, 0xe6b4, 0xe62f, 0xe7c0, 0xe677, 0xe6a9, 0xe67a,
    0xe76a, 0xe747, 0xe769, 0xe68a, 0xe62c, 0xe7b7, 0xe21a, 0xe1a5,
    0xf120,
  ];

  const cssPath = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../styles/fonts.css",
  );
  const css = readFileSync(cssPath, "utf8");
  const symbolFaces =
    css
      .match(/@font-face\s*\{[^}]*\}/g)
      ?.filter((block) => /font-family:\s*'Kite Mono Symbols'/.test(block)) ??
    [];

  const declaredRanges = symbolFaces.flatMap((block) => {
    const match = block.match(/unicode-range:\s*([^;]+);/);
    if (!match) return [];
    return match[1]
      .split(",")
      .map((token) => token.trim().replace("U+", ""))
      .map((token) => {
        const [lo, hi] = token.split("-");
        const start = Number.parseInt(lo, 16);
        const end = hi ? Number.parseInt(hi, 16) : start;
        return [start, end] as const;
      });
  });

  it("declares every agent-CLI glyph inside the bundled symbol faces", () => {
    for (const codepoint of REQUIRED_GLYPHS) {
      expect(
        declaredRanges.some(([lo, hi]) => lo <= codepoint && codepoint <= hi),
        `U+${codepoint.toString(16).toUpperCase()} is not covered by a Kite Mono Symbols face`,
      ).toBe(true);
    }
  });

  it("references bundled font files that exist on disk", () => {
    expect(symbolFaces.length).toBeGreaterThan(0);
    for (const block of symbolFaces) {
      const source = block.match(/url\('([^']+)'\)/)?.[1];
      expect(source, "symbol face without a url() source").toBeTruthy();
      const filePath = source?.startsWith(".")
        ? resolve(dirname(cssPath), source)
        : resolve(dirname(cssPath), "../../node_modules", source ?? "");
      expect(existsSync(filePath), `${source} is missing`).toBe(true);
    }
  });
});
