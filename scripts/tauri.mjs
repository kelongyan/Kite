import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);
const cli = require("@tauri-apps/cli");
const args = process.argv.slice(2);

/**
 * Rust on Windows defaults to the MSVC toolchain, but a machine can have no
 * Visual Studio C++ tools installed (and MSYS2's coreutils `link.exe` shadowing
 * the linker makes the linker step fail with "link: extra operand"). When
 * vswhere finds no MSVC toolchain, fall back to the installed GNU toolchain so
 * `pnpm tauri build` / `pnpm tauri dev` still work. Machines with MSVC are
 * unaffected.
 */
function ensureUsableRustToolchain() {
  if (process.platform !== "win32" || process.env.RUSTUP_TOOLCHAIN) return;
  const programFilesX86 =
    process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
  const vswhere = path.join(
    programFilesX86,
    "Microsoft Visual Studio",
    "Installer",
    "vswhere.exe",
  );
  if (existsSync(vswhere)) {
    try {
      const msvc = execFileSync(
        vswhere,
        [
          "-latest",
          "-products",
          "*",
          "-requires",
          "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
          "-property",
          "installationPath",
        ],
        { encoding: "utf8" },
      ).trim();
      if (msvc) return;
    } catch {}
  }

  try {
    const gnu = execFileSync("rustup", ["toolchain", "list"], {
      encoding: "utf8",
    })
      .split(/\r?\n/)
      .map((line) => line.replace(/\s*\(.*\)\s*$/, "").trim())
      .find((line) => /^stable-.*-windows-gnu$/.test(line));
    if (!gnu) return;
    process.env.RUSTUP_TOOLCHAIN = gnu;
    console.log(`[tauri] MSVC toolchain not found; building with ${gnu}`);
  } catch {}
}

if (args[0] === "dev") {
  const separator = args.indexOf("--");
  const insertAt = separator === -1 ? args.length : separator;
  args.splice(
    insertAt,
    0,
    "--config",
    JSON.stringify({
      productName: "Kite Dev",
      identifier: "app.kelongyan.kite.dev",
    }),
  );
}

ensureUsableRustToolchain();

try {
  await cli.run(args, "pnpm tauri");
} catch (error) {
  cli.logError(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
