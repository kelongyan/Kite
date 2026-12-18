import { describe, expect, it } from "vitest";
import { formatBytes, normalizeError } from "./update";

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
});
