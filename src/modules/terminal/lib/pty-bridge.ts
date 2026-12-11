import { Channel, invoke } from "@tauri-apps/api/core";
import { encodePtyInput, type PtyInput } from "./ptyInput";
import type { TerminalUnicodeProfile } from "./terminalUnicode";
import {
  traceTerminalWheel,
  wheelDiagnosticsEnabled,
  wheelReportDirection,
} from "./wheelDiagnostics";

export type PtyHandlers = {
  onData: (bytes: Uint8Array) => void;
  onTextMeasurement?: (profile: TerminalUnicodeProfile) => void;
  onExit?: (code: number) => void;
};

export type PtySession = {
  id: number;
  write: (data: PtyInput) => Promise<void>;
  resize: (cols: number, rows: number) => Promise<void>;
  close: () => Promise<void>;
};

export type TerminalThemeMode = "light" | "dark";

export async function openPty(
  cols: number,
  rows: number,
  handlers: PtyHandlers,
  cwd?: string,
  shell?: string,
  themeMode?: TerminalThemeMode,
): Promise<PtySession> {
  // The requested width header precedes all raw bytes on this same channel.
  const onData = new Channel<ArrayBuffer | { textMeasurement: string }>();
  const onExit = new Channel<number>();

  let released = false;
  const noop = () => {};
  const releaseHandlers = () => {
    if (released) return;
    released = true;
    onData.onmessage = noop;
    onExit.onmessage = noop;
  };

  onData.onmessage = (message) => {
    if ("textMeasurement" in message) {
      const profile = message.textMeasurement;
      if (
        profile === "conpty-console" ||
        profile === "openconsole-graphemes" ||
        profile === "openconsole-console"
      ) {
        handlers.onTextMeasurement?.(profile);
      }
      return;
    }
    handlers.onData(new Uint8Array(message));
  };
  onExit.onmessage = (code) => {
    handlers.onExit?.(code);
    releaseHandlers();
  };

  const id = await invoke<number>("pty_open", {
    cols,
    rows,
    cwd: cwd ?? null,
    shell: shell ?? null,
    themeMode: themeMode ?? null,
    reportTextMeasurement: !!handlers.onTextMeasurement,
    onData,
    onExit,
  });

  let closed = false;
  const headers = { "x-pty-id": String(id) };

  return {
    id,
    // Raw bytes + id header: no JSON round-trip on the per-keystroke path.
    write: (data) => {
      const bytes = encodePtyInput(data);
      const direction = wheelDiagnosticsEnabled()
        ? wheelReportDirection(bytes)
        : null;
      if (direction) traceTerminalWheel("pty-write", { ptyId: id, direction });
      const writing = invoke<void>("pty_write", bytes, { headers });
      if (!direction) return writing;
      return writing.then(
        () => traceTerminalWheel("pty-written", { ptyId: id, direction }),
        (error) => {
          traceTerminalWheel("pty-error", { ptyId: id, direction });
          throw error;
        },
      );
    },
    resize: (c, r) => invoke("pty_resize", { id, cols: c, rows: r }),
    close: async () => {
      if (closed) return;
      closed = true;
      try {
        await invoke("pty_close", { id });
      } finally {
        releaseHandlers();
      }
    },
  };
}
