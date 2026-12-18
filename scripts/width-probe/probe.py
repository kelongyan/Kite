"""Compare a private Windows console with Kite's installed xterm and Windows provider.

From the checkout (Windows CPython 3.10+, Node and the project's pnpm dependencies):
  python -B scripts/width-probe/probe.py
  python -B scripts/width-probe/probe.py --conpty-dir "<signed DLL + EXE directory>"
  python -B scripts/width-probe/probe.py --package Microsoft.Windows.Console.ConPTY.1.25.261109001.nupkg --profile openconsole-graphemes
  python -B scripts/width-probe/probe.py --conpty-dir DIR --measurement console --profile openconsole-console --powershell PATH_TO_PWSH
  python -B scripts/width-probe/probe.py --distro Ubuntu --json

--distro combines with either backend. The distro needs /bin/sh, wslpath and
access to the Windows temp directory via DrvFs. No guest installation or login
shell is used. Exit 0 = all wire replays match, 1 = wire difference (including
byte-identical streams with different native grids), 2 = incomplete run.
--capture-only emits raw native cells and VT for modes without a Kite provider.
"""

import argparse
import base64
import hashlib
import json
import os
import platform
import re
import secrets
import subprocess
import sys
import sysconfig
import tempfile
import threading
import time
import zipfile
from contextlib import contextmanager, ExitStack
from pathlib import Path

if sys.platform != "win32":
    print("This probe needs Windows ConPTY.", file=sys.stderr)
    sys.exit(2)
import winreg
import winpty


SCRIPT = Path(__file__).resolve()
SYSTEM = Path(os.environ["SystemRoot"]) / "System32"
WSL = SYSTEM / "wsl.exe"
COLS, ROWS = 12, 4
FLAGS = 7  # portable-pty 0.9.0: inherit cursor, resize quirk, Win32 input
# Microsoft.Windows.Console.ConPTY inc/conpty.h, independent of xterm's profile.
GLYPH_WIDTH = {"default": 0x18, "graphemes": 0x08, "wcswidth": 0x10, "console": 0x18}
TIMEOUT = 40
WARNING = "\u26a0\ufe0f"
TECH = "\U0001f469\u200d\U0001f4bb"
WARN_EDGE = ["." * 11 + WARNING[0], WARNING[1:] + "Z"]
TECH_EDGE = ["." * 10 + TECH[0], TECH[1:] + "Z"]
# Expected complete grapheme strings in the simple A...Z fixtures. The native
# Win32 grid distinguishes these groupings from the separate-scalar layout.
WORDS = {
    "warning": [WARNING], "technologist": [TECH], "combining": ["e\u0301"],
    "single-ri": ["\U0001f1e8"], "flag-plus-one": ["\U0001f1e8\U0001f1f3", "\U0001f1ec"],
    "skin-tone": ["\U0001f44d\U0001f3fd"], "keycap": ["1\ufe0f\u20e3"],
    "emoji-14": ["\U0001fae0"], "emoji-16": ["\U0001fae9"], "emoji-17": ["\U0001faea"],
}
CASES = {
    "ascii-cjk": ["A\u5b57Z"],
    "ascii-wrap-overwrite": ["." * 11 + "ABZ", "\x1b[2DX\bY"],
    **{name: ["A" + "".join(word) + "Z"] for name, word in WORDS.items()},
    "warning-wrap": ["".join(WARN_EDGE)],
    "warning-wrap-split": WARN_EDGE,
    "warning-overwrite": [*WARN_EDGE, "\x1b[2DX\bY"],
    "warning-overwrite-whole": ["".join(WARN_EDGE), "\x1b[2DX\bY"],
    "technologist-wrap": ["".join(TECH_EDGE)],
    "technologist-wrap-split": TECH_EDGE,
    "technologist-overwrite": [*TECH_EDGE, "\x1b[3DX\bY"],
    "technologist-overwrite-whole": ["".join(TECH_EDGE), "\x1b[3DX\bY"],
    "combining-after-sgr": ["Ae\x1b[0m\u0301Z"],
    "warning-after-sgr": ["A\u26a0\x1b[31m\ufe0fZ"],
    "combining-after-cub": ["Abc\x1b[D\u0301Z"],
    "combining-after-gap": ["Ae\x1b[6G\u0301Z"],
    "warning-sgr-at-margin": ["." * 11 + "\u26a0\x1b[0m\ufe0fZ"],
    # Agent CLIs draw these in their pinned footer/prompt frames (Claude Code,
    # Codex, opencode): the two triangles lead the bypass hint, the angled
    # bracket is the prompt caret, and the round-corner pair frames a box.
    "agent-hint": ["\u23f5\u23f5byZ"],
    "agent-prompt": ["\u276fZ"],
    "box-frame": ["\u256d\u2500\u256e\u2570\u256fZ"],
}


def glyph_variants(name):
    # ReadConsoleOutputW returns U+FFFD for every multi-WCHAR cell. Identify
    # the fixture's surviving text using the independent native lead cells,
    # including ASCII overwrite markers. The checker rejects an ambiguous fit.
    if name == "combining-after-cub":
        return [list("Ab\u0301Z"), ["A", "b\u0301", "Z"]]
    if name == "combining-after-gap":
        return [list("Ae\u0301Z"), ["A", "e", " \u0301", "Z"]]
    word = WORDS.get({"combining-after-sgr": "combining", "warning-after-sgr": "warning"}.get(name, name))
    if word:
        return [["A", *word, "Z"], list("A" + "".join(word) + "Z")]
    if name.startswith("warning-"):
        if "overwrite" in name:
            return [[WARNING[0], "Y", "Z"], ["Y", "Z"]]
        return [[WARNING, "Z"], [*WARNING, "Z"]]
    if name.startswith("technologist-"):
        if "overwrite" in name:
            return [[TECH, "Y"], [TECH[0], "Y", "Z"], [*TECH[:2], "Y", "Z"]]
        return [[TECH, "Z"], [TECH[0], TECH[1:], "Z"], [*TECH, "Z"]]
    return []

# argv carries the program and payload. Only printable evidence and the fixture
# travel through the PTY. A consumed OSC, echoed command or a bare wsl.exe
# exit cannot stand in for a guest executing and writing to its Linux TTY.
GUEST = r'''set -eu
test "$(uname -s)" = Linux && test -t 0 && test -t 1 && test "$WSL_DISTRO_NAME" = "$1" || exit 41
dir=$(wslpath -u "$2")
nonce=$3
shift 3
for chunk do printf '%b' "$chunk"; done
printf '%s\n' "$nonce" "$WSL_DISTRO_NAME" "$(uname -r)" > "$dir/guest.tmp"
mv "$dir/guest.tmp" "$dir/guest"
i=0
while test ! -f "$dir/release"; do
    test -d "$dir" && test "$i" -lt 600 || exit 42
    sleep 0.1
    i=$((i + 1))
done
'''


def powershell_writer(exe, directory):
    # Run the stock shell on this HPCON. A separate attached process reads the
    # native grid. No stdout redirection, P/Invoke or fixture-specific writes.
    script = r'''
$ErrorActionPreference = 'Stop'
if ([Console]::IsOutputRedirected -or [Console]::IsInputRedirected) { exit 41 }
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
function Invoke-WidthProbe {
    $spec = Get-Content -Raw -LiteralPath (Join-Path $dir input) | ConvertFrom-Json
    foreach ($part in $spec.chunks) { [Console]::Write([string]$part) }
    [IO.File]::WriteAllLines((Join-Path $dir 'shell.tmp'), [string[]]@($spec.nonce, $PID, $PSVersionTable.PSVersion))
    [IO.File]::Move((Join-Path $dir 'shell.tmp'), (Join-Path $dir shell))
    while (!(Test-Path -LiteralPath (Join-Path $dir release))) { Start-Sleep -Milliseconds 25 }
    exit 0
}
[IO.File]::WriteAllText((Join-Path $dir 'shell-ready'), '')
'''
    literal = str(directory).replace("'", "''")
    command = base64.b64encode((f"$dir = '{literal}'\n" + script).encode("utf-16le")).decode("ascii")
    return [exe, "-NoLogo", "-NoProfile", "-NoExit", "-EncodedCommand", command]


def wait_for(predicate, description):
    end = time.monotonic() + TIMEOUT
    while time.monotonic() < end:
        value = predicate()
        if value:
            return value
        time.sleep(0.01)
    raise TimeoutError(description)


def observe(directory):
    spec = json.loads((directory / "input").read_text())
    nonce, chunks = spec["nonce"], spec["chunks"]
    with ExitStack() as owned:
        output = os.open("CONOUT$", os.O_RDWR | os.O_BINARY)
        owned.callback(os.close, output)
        screen = winpty.Screen(output)
        if spec["powershell"]:
            wait_for((directory / "shell-ready").exists, "shell did not attach to its TTY")
            screen.enable_utf8_vt()
            (directory / "ready").touch()
            wait_for((directory / "shell").exists, "shell did not finish its writes")
        elif not spec["distro"]:
            screen.enable_utf8_vt()
            for chunk in chunks:
                data = chunk.encode("utf-8")
                if os.write(output, data) != len(data):
                    raise IOError("short console write")
        else:
            wait_for((directory / "guest").exists, "guest did not attest to its Linux TTY")

        def completed_grid():
            sample = screen.snapshot(COLS, ROWS)
            cells = sample["cells"]
            witness = "".join(chr(unit) for unit, _ in cells[2]).rstrip()
            last = ord(chunks[-1][-1])
            if witness == nonce and any(unit == last for row in cells[:2] for unit, _ in row):
                return sample

        # Keep the producer attached until both the live grid and its VT frame
        # have arrived. The title fences the frame before any teardown output.
        grid = wait_for(completed_grid, "native grid lacks the nonce or final character")
        (directory / "native").write_text(json.dumps(grid))
        wait_for((directory / "painted").exists, "missing live VT paint")
        winpty.set_title("kite-width-" + nonce)
        wait_for((directory / "release").exists, "missing VT title fence")


@contextmanager
def capture(dll, directory, nonce, last, read_size, flags):
    fence = re.compile(rb"\x1b\](?:0|2);kite-width-" + nonce.encode() + rb"(?:\x07|\x1b\\)")
    wire = bytearray()
    read_ends = []
    failures = []
    pump = None
    try:
        with winpty.pseudoconsole(dll, COLS, ROWS, flags) as (hpc, reader, writer):
            pipe = os.fdopen(os.dup(reader), "rb", buffering=0)

            def drain():
                # Reply to the startup queries only. The measured cursor is
                # always read independently from GetConsoleScreenBufferInfo.
                replies = {b"\x1b[6n": b"\x1b[1;1R", b"\x1b[c": b"\x1b[?1;2c"}
                try:
                    with pipe:
                        while data := pipe.read(read_size):
                            wire.extend(data)
                            read_ends.append(len(wire))
                            for query in list(replies):
                                if query in wire:
                                    os.write(writer, replies.pop(query))
                            if nonce.encode() in wire and last.encode() in wire:
                                (directory / "painted").touch()
                            if fence.search(wire):
                                (directory / "release").touch()
                except OSError as exc:
                    failures.append(exc)

            pump = threading.Thread(target=drain, daemon=True)
            pump.start()
            yield hpc, wire, read_ends, writer
    finally:
        if pump:
            pump.join(5)
            if pump.is_alive() or failures:
                raise RuntimeError(f"incomplete VT pipe read: {failures}")
    end = fence.search(wire)
    if not end:
        raise RuntimeError("missing VT title fence")
    del wire[end.start():]
    read_ends[:] = [offset for offset in read_ends if offset < len(wire)] + [len(wire)]


def measure(name, dll, host, distro, directory, nonce, read_size, flags, powershell):
    prefix = f"\x1b[2J\x1b[3;1H{nonce}\x1b[H"
    chunks = [prefix, *CASES[name]]
    (directory / "input").write_text(json.dumps(dict(nonce=nonce, chunks=chunks, distro=distro, powershell=bool(powershell))))
    before = winpty.console_children()
    with capture(dll, directory, nonce, chunks[-1][-1], read_size, flags) as (hpc, wire, read_ends, writer):
        children = winpty.console_children() - before
        if len(children) != 1:
            raise RuntimeError(f"{name}: could not identify one new console host: {children}")
        actual_host = winpty.console_host(children.pop())
        if not os.path.samefile(actual_host["path"], host):
            raise RuntimeError(f"{name}: requested {host}, observed {actual_host}")
        with ExitStack() as clients:
            observer = clients.enter_context(winpty.attached_process(
                hpc, [sys.executable, "-B", SCRIPT, "--observe", directory]))
            guest = None
            shell = None
            if distro:
                escaped = ["".join(f"\\0{b:03o}" for b in s.encode()) for s in chunks]
                guest = clients.enter_context(winpty.attached_process(hpc, [
                    WSL, "-d", distro, "--exec", "/bin/sh", "-c", GUEST,
                    "kite-width", distro, directory, nonce, *escaped]))
            elif powershell:
                shell = clients.enter_context(winpty.attached_process(hpc, powershell_writer(powershell, directory)))

            shell_command_sent = False

            def completed_clients():
                nonlocal shell_command_sent
                if shell and not shell_command_sent and (directory / "ready").exists():
                    os.write(writer, b"Invoke-WidthProbe\r")
                    shell_command_sent = True
                guest_code = winpty.exit_code(guest) if guest else 0
                if guest_code not in (None, 0):
                    raise RuntimeError(f"{name}: wsl.exe exited {guest_code}")
                shell_code = winpty.exit_code(shell) if shell else 0
                if shell_code not in (None, 0):
                    raise RuntimeError(f"{name}: PowerShell exited {shell_code}; VT={bytes(wire[-400:])!r}")
                observer_code = winpty.exit_code(observer)
                if observer_code not in (None, 0):
                    error = directory / "error"
                    detail = error.read_text(encoding="utf-8") if error.exists() else "observer failed to start"
                    raise RuntimeError(f"{name}: {detail}; VT={bytes(wire[-400:])!r}")
                return guest_code == 0 and shell_code == 0 and observer_code == 0

            wait_for(completed_clients, f"{name}: timed out waiting for the live grid and VT capture")
    native = json.loads((directory / "native").read_text())
    native["host"] = actual_host
    identity = None
    shell_identity = None
    if distro:
        proof = (directory / "guest").read_text(encoding="utf-8").splitlines()
        if len(proof) != 3 or proof[:2] != [nonce, distro] or not proof[2]:
            raise RuntimeError(f"{name}: incomplete WSL guest identity")
        identity = {"distro": proof[1], "kernel": proof[2], "pid": guest.pid}
    if powershell:
        proof = (directory / "shell").read_text(encoding="utf-8-sig").splitlines()
        if len(proof) != 3 or proof[:2] != [nonce, str(shell.pid)] or not proof[2]:
            raise RuntimeError(f"{name}: incomplete PowerShell writer identity")
        shell_identity = {"path": str(powershell), "pid": shell.pid, "version": proof[2]}
    start = wire.find(prefix.encode())  # Only exact attribution when the prefix is forwarded verbatim.
    return {"name": name, "nonce": nonce, "chunks": chunks, "native": native, "guest": identity, "shell": shell_identity,
            "wire": base64.b64encode(wire).decode("ascii"), "readEnds": read_ends,
            "startup": wire[:start].decode("latin-1") if start >= 0 else None,
            "glyphVariants": glyph_variants(name)}


def registered_distro(name):
    result = subprocess.run([WSL, "--list", "--quiet"], capture_output=True, timeout=15)
    def decode(raw):
        encoding = "utf-16le" if b"\0" in raw or raw.startswith(b"\xff\xfe") else "utf-8"
        return raw.decode(encoding, errors="replace").lstrip("\ufeff").strip()
    if result.returncode:
        raise RuntimeError(f"wsl.exe --list --quiet exited {result.returncode}: "
                           f"{decode(result.stderr) or decode(result.stdout)}")
    for entry in decode(result.stdout).splitlines():
        if entry.strip().casefold() == name.casefold():
            return entry.strip()
    raise RuntimeError(f"WSL distro {name!r} is not registered")


def binary_info(paths):
    literals = ",".join("'" + str(path).replace("'", "''") + "'" for path in paths)
    code = f"""$ErrorActionPreference='Stop'; $env:PSModulePath=Join-Path $PSHOME Modules;
    [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);
    @({literals}) | ForEach-Object {{ $f=Get-Item -LiteralPath $_; $s=Get-AuthenticodeSignature -LiteralPath $_;
    [pscustomobject]@{{path=$f.FullName; version=$f.VersionInfo.FileVersion; signature=$s.Status.ToString();
    signer=$s.SignerCertificate.Subject; sha256=(Get-FileHash -LiteralPath $_).Hash}} }} | ConvertTo-Json -Compress"""
    proc = subprocess.run([SYSTEM / "WindowsPowerShell/v1.0/powershell.exe", "-NoProfile", "-NonInteractive",
                           "-Command", code], capture_output=True, timeout=60)
    if proc.returncode:
        raise RuntimeError(proc.stderr.decode("utf-8", errors="replace").strip())
    return json.loads(proc.stdout.decode("utf-8-sig"))


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--conpty-dir", type=Path, help="directory with Microsoft's matching conpty.dll and OpenConsole.exe")
    source.add_argument("--package", type=Path, help="extract a local Microsoft.Windows.Console.ConPTY NuGet to temp")
    writer = parser.add_mutually_exclusive_group()
    writer.add_argument("--distro", help="run the writer inside this registered WSL distro")
    writer.add_argument("--powershell", type=Path, help="use this PowerShell executable as the attached console writer")
    parser.add_argument("--measurement", choices=GLYPH_WIDTH, default="default",
    help="external ConPTY text measurement passed to CreatePseudoConsole (default matches Kite's console-cell flag)")
    parser.add_argument("--profile", choices=("conpty-console", "openconsole-graphemes", "openconsole-console"), default="conpty-console",
                        help="Kite provider under test, independent of the selected console binary")
    parser.add_argument("--read-size", type=int, default=65536, metavar="BYTES",
                        help="size of each Windows pipe read (use 1 to reproduce byte-identical read boundaries)")
    parser.add_argument("--json", action="store_true", help="include full cells, VT bytes and process identities")
    parser.add_argument("--capture-only", action="store_true", help="emit the raw JSON capture without scoring a renderer")
    args = parser.parse_args()
    if not 1 <= args.read_size <= 65536:
        parser.error("--read-size must be between 1 and 65536")
    if args.measurement != "default" and not (args.package or args.conpty_dir):
        parser.error("--measurement requires an external ConPTY DLL and host")
    flags = FLAGS | GLYPH_WIDTH[args.measurement]
    powershell = args.powershell.resolve(strict=True) if args.powershell else None
    distro = registered_distro(args.distro) if args.distro is not None else None
    with tempfile.TemporaryDirectory(prefix="kite-width-") as tmp:
        root = Path(tmp).resolve()  # Give wslpath the long Windows path.
        pair = args.conpty_dir
        package_hash = None
        if args.package:
            pair = root
            arch = {"win-amd64": "x64", "win-arm64": "arm64", "win32": "x86"}[sysconfig.get_platform()]
            package_hash = hashlib.sha256(args.package.read_bytes()).hexdigest()
            with zipfile.ZipFile(args.package) as archive:
                for entry in [f"runtimes/win-{arch}/native/conpty.dll", f"build/native/runtimes/{arch}/OpenConsole.exe"]:
                    (pair / Path(entry).name).write_bytes(archive.read(entry))
        dll, host = (pair.resolve() / "conpty.dll", pair.resolve() / "OpenConsole.exe") if pair else (
            SYSTEM / "kernel32.dll", SYSTEM / "conhost.exe")
        binaries = binary_info([dll, host])
        if pair and not all(b["signature"] == "Valid" and "CN=Microsoft Corporation," in (b["signer"] or "")
                            for b in binaries):
            raise RuntimeError("the supplied back end needs two valid Microsoft signatures")
        if pair and binaries[0]["version"] != binaries[1]["version"]:
            raise RuntimeError("conpty.dll and OpenConsole.exe have different file versions")
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\Windows NT\CurrentVersion") as key:
            os_build = ".".join(str(winreg.QueryValueEx(key, n)[0]) for n in ("CurrentBuildNumber", "UBR"))
        report = dict(os=os_build, architecture=platform.machine(), flags=flags, measurement=args.measurement,
                      powershell=str(powershell) if powershell else None, binaries=binaries, profile=args.profile,
                      readSize=args.read_size, packageSha256=package_hash, distro=distro, cols=COLS, rows=ROWS, cases=[])
        witnesses = {}
        for name in CASES:
            directory = root / name
            directory.mkdir()
            # Same logical bytes get the same witness, but separate HPCONs,
            # guest attestations and title fences. Compare the entire raw VT.
            nonce = witnesses.setdefault("".join(CASES[name]), "k" + secrets.token_hex(4))
            report["cases"].append(measure(name, dll, host, distro, directory, nonce, args.read_size, flags, powershell))
        if args.capture_only:
            print(json.dumps(report))
            return 0
        cmd = ["node", str(SCRIPT.with_name("xterm.mjs"))]
        if args.json:
            cmd.append("--json")
        return subprocess.run(cmd, input=json.dumps(report).encode(), timeout=45).returncode


if __name__ == "__main__":
    if sys.argv[1:2] == ["--observe"]:
        directory = Path(sys.argv[2])
        try:
            observe(directory)
        except Exception as exc:
            (directory / "error").write_text(repr(exc), encoding="utf-8")
            sys.exit(2)
    else:
        try:
            sys.exit(main())
        except (OSError, RuntimeError, subprocess.SubprocessError, ValueError, KeyError, zipfile.BadZipFile) as exc:
            print(f"Incomplete width probe: {exc}", file=sys.stderr)
            sys.exit(2)
