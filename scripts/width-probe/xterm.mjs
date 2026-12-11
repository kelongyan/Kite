import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(import.meta.url);

async function render(configure, { cols, rows, profile }, chunks, fromDefault = false) {
  const { Terminal } = require("@xterm/xterm");
  const term = new Terminal({ cols, rows, allowProposedApi: true });
  try {
    if (fromDefault) configure(term, true);
    configure(term, true, profile);
    if (term.unicode.activeVersion !== profile) throw new Error(`Could not activate ${profile}`);
    for (const chunk of chunks) term.write(chunk);
    await new Promise((resolve) => term.write("", resolve));
    const buffer = term.buffer.active;
    const cells = Array.from({ length: rows }, (_, y) => {
      const line = buffer.getLine(buffer.baseY + y);
      return Array.from({ length: cols }, (_, x) => {
        const cell = line.getCell(x);
        const width = cell.getWidth();
        return [cell.getChars() || (width ? " " : ""), width];
      });
    });
    return { provider: term.unicode.activeVersion, cursor: [buffer.cursorY + 1, buffer.cursorX + 1], cells };
  } finally {
    term.dispose();
  }
}

function nativeView({ native, name, glyphVariants }) {
  const ink = native.cells.slice(0, 2).flat().filter(([unit, lvb]) => lvb !== 2 && unit !== 32 && unit !== 46);
  let glyphs = [];
  if (glyphVariants.length || ink.some(([unit]) => unit === 0xfffd)) {
    // Win32 reports U+FFFD for every multi-WCHAR lead. Select the fixture's
    // complete glyphs by its observed layout before consulting either xterm.
    const fits = glyphVariants.filter((v) => v.length === ink.length && v.every((text, i) =>
      (text.length === 1 ? text.charCodeAt(0) : 0xfffd) === ink[i][0]));
    if (new Set(fits.map((v) => JSON.stringify(v))).size !== 1) {
      throw new Error(`${name}: native WCHAR grid cannot identify a unique fixture layout`);
    }
    glyphs = fits[0];
  }
  let next = 0;
  const cells = native.cells.map((row, y) => row.map(([unit, lvb], x) => {
    if (lvb === 2) {
      if (row[x - 1]?.[1] !== 1 || row[x - 1][0] !== unit) throw new Error(`${name}: invalid LVB pair`);
      return ["", 0];
    }
    const text = y < 2 && glyphs.length && unit !== 32 && unit !== 46 ? glyphs[next++] : String.fromCharCode(unit);
    return [text, lvb === 1 ? 2 : 1];
  }));
  return { cursor: native.cursor, cells };
}

function differences(reference, cursor, cells) {
  const diff = [];
  if (String(reference.cursor) !== String(cursor)) {
    diff.push({ cursor: { reference: reference.cursor, observed: cursor } });
  }
  for (const [y, row] of reference.cells.entries()) {
    for (const [x, [value, width]] of row.entries()) {
      const observed = cells[y][x];
      if (value !== observed[0] || width !== observed[1]) {
        diff.push({ at: [y + 1, x + 1], reference: [value, width], observed });
      }
    }
  }
  return diff;
}

function markers(cells) {
  const found = [];
  for (const [y, row] of cells.slice(0, 2).entries()) {
    row.forEach(([value], x) => {
      const c = typeof value === "number" ? String.fromCharCode(value) : value;
      if (["X", "Y", "Z"].includes(c)) found.push(`${c}@${y + 1},${x + 1}`);
    });
  }
  return found.join(" ");
}

function wireCollisions(cases) {
  const collisions = [];
  const seen = new Map();
  for (const sample of cases) {
    const first = seen.get(sample.wire); // byte equality, including startup and the printable witness
    if (!first) {
      seen.set(sample.wire, sample);
    } else if (differences(first.native, sample.native.cursor, sample.native.cells).length) {
      collisions.push({
        cases: [first.name, sample.name],
        sha256: createHash("sha256").update(Buffer.from(sample.wire, "base64")).digest("hex"),
        identicalReads: String(first.readEnds) === String(sample.readEnds),
      });
    }
  }
  return collisions;
}

async function main() {
  const report = JSON.parse(readFileSync(0, "utf8"));
  const { createServer } = await import("vite");
  // Transform the production TS module and its pinned TS dependency in memory.
  const vite = await createServer({
    root, configFile: false, envDir: false,
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    ssr: { noExternal: ["@xterm/addon-unicode-graphemes"] },
  });
  try {
    const { configureTerminalUnicode } = await vite.ssrLoadModule("/src/modules/terminal/lib/terminalUnicode.ts");
    const { completePtyOutputLength } = await vite.ssrLoadModule("/src/modules/terminal/lib/ptyOutputBoundary.ts");
    const results = [];
    for (const sample of report.cases) {
      const reference = nativeView(sample);
      const bytes = Buffer.from(sample.wire, "base64");
      let start = 0;
      const reads = sample.readEnds.map((end) => {
        if (end <= start || end > bytes.length) throw new Error(`${sample.name}: invalid pipe read`);
        const part = bytes.subarray(start, end);
        start = end;
        return part;
      });
      if (start !== bytes.length) throw new Error(`${sample.name}: truncated pipe reads`);
      // deliverPtyBytes keeps incomplete UTF-8/CSI in the session. Preserve
      // every byte and the original order, including the bytes in the tail.
      const writes = [];
      let delivered = 0;
      for (const end of sample.readEnds) {
        const ready = completePtyOutputLength(bytes.subarray(delivered, end));
        if (ready) writes.push(bytes.subarray(delivered, delivered + ready));
        delivered += ready;
      }
      if (!Buffer.concat(writes).equals(bytes)) throw new Error(`${sample.name}: incomplete Kite ingress`);
      const source = await render(configureTerminalUnicode, report, sample.chunks);
      const wire = await render(configureTerminalUnicode, report, writes);
      const rawXterm = await render(configureTerminalUnicode, report, reads);
      // Exercise an existing default slot receiving ordered profile metadata
      // before its first write as well as a new slot created with the profile.
      const coalesced = await render(configureTerminalUnicode, report, [bytes], true);
      for (const view of [wire, coalesced]) {
        if (view.cells[2].map(([chars]) => chars).join("").trimEnd() !== sample.nonce) {
          throw new Error(`${sample.name}: missing printable witness in xterm`);
        }
      }
      // A lost cursor-return command is a transport failure on an all-ASCII row.
      if (sample.name === "ascii-wrap-overwrite") {
        for (const view of [reference, wire, coalesced]) {
          if (String(view.cursor) !== "2,2" || markers(view.cells) !== "Y@2,1 Z@2,2") {
            throw new Error("ASCII wrap/CSI/BS control did not produce YZ at row 2, columns 1 and 2");
          }
        }
      }
      const sourceDiff = differences(reference, source.cursor, source.cells);
      const wireDiff = differences(reference, wire.cursor, wire.cells);
      const coalescedDiff = differences(reference, coalesced.cursor, coalesced.cells);
      const rawXtermDiff = differences(reference, rawXterm.cursor, rawXterm.cells);
      results.push({ ...sample, nativeView: reference, source, wireView: wire, sourceDiff, wireDiff, coalescedDiff, rawXtermDiff,
        match: !wireDiff.length && !coalescedDiff.length });
    }
    report.xterm = require("@xterm/xterm/package.json").version;
    report.provider = results[0].source.provider;
    report.coordinates = "1-based [row, column]";
    report.cases = results;
    report.wireCollisions = wireCollisions(results);
    report.startupSequences = [...new Set(results.map((r) => r.startup).filter((s) => s !== null))];
    const matches = results.filter((r) => r.match).length;
    if (process.argv.includes("--json")) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      const host = report.binaries[1];
      console.log(`Windows ${report.os} ${report.architecture}, ${basename(host.path)} ${host.version}, ` +
        `CreatePseudoConsole flags 0x${report.flags.toString(16)}, xterm ${report.xterm} ${report.provider}, ` +
        `${report.distro || report.powershell || "Win32 writer"}, ${report.cols}x${report.rows}`);
      console.log("Positions are row,column, starting at 1. Each entry shows the final cursor and surviving markers.");
      for (const r of results) {
        const brief = (view) => `${view.cursor} ${markers(view.cells)}`;
        const cell = r.wireDiff.find((diff) => diff.at);
        const detail = cell ? ` | cell ${cell.at} [text,width] ${JSON.stringify(cell.reference)} vs ${JSON.stringify(cell.observed)}` : "";
        console.log(`${r.match ? "MATCH" : "DIFF "} ${r.name.padEnd(23)} native ${brief(r.native)} | ` +
          `source ${brief(r.source)} | wire ${brief(r.wireView)}${detail}`);
      }
      console.log(`${matches}/${results.length} wire replays match native cursor, characters and columns in both read shapes.`);
      console.log(`Bare xterm without Kite ingress: ${results.filter((r) => !r.rawXtermDiff.length).length}/${results.length}.`);
      for (const prefix of report.startupSequences) console.log(`Before the exact fixture prefix: ${JSON.stringify(prefix)}`);
      for (const pair of report.wireCollisions) console.log(`Identical VT, different native grids: ${pair.cases.join(" / ")} ${pair.sha256} (identical read boundaries: ${pair.identicalReads})`);
    }
    return matches === results.length ? 0 : 1;
  } finally {
    await vite.close();
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error("Incomplete xterm comparison:", error);
  process.exitCode = 2;
}
