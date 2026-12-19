import { invoke } from "@tauri-apps/api/core";
import { describe, expect, it, vi } from "vitest";
import { downloadUpdate, formatBytes, normalizeError } from "./update";

vi.mock("@tauri-apps/api/core", () => ({
  Channel: class {
    onmessage: ((event: unknown) => void) | null = null;
  },
  invoke: vi.fn(),
}));

describe("update client helpers", () => {
  it("formats download sizes for progress and speed", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(900)).toBe("900 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(8 * 1024 * 1024)).toBe("8.0 MB");
    expect(formatBytes(150 * 1024 * 1024)).toBe("150 MB");
  });

  it("normalizes errors for display", () => {
    expect(normalizeError(new Error("network failed"))).toBe("network failed");
    expect(normalizeError("plain failure")).toBe("plain failure");
  });

  it("reports cancellation when the abort races a finished download", async () => {
    let settle: (value: unknown) => void = () => {};
    const pending = new Promise<unknown>((resolve) => {
      settle = resolve;
    });
    vi.mocked(invoke).mockReturnValueOnce(pending as never);

    const controller = new AbortController();
    const download = downloadUpdate(
      "https://gitee.com/yankelong/Kite/releases/download/v2.0.0/Kite_2.0.0_x64-setup.exe",
      "a".repeat(64),
      controller.signal,
      () => {},
    );

    controller.abort();
    settle({ status: "ready", installerPath: "C:/tmp/Kite.exe", verified: true });

    await expect(download).resolves.toEqual({ status: "cancelled" });
  });
});
