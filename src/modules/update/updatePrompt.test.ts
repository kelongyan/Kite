import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dismissUpdatePrompt, shouldShowUpdatePrompt } from "./updatePrompt";

const values = new Map<string, string>();

const TODAY = "2026-12-18";
const TOMORROW = "2026-12-19";

beforeEach(() => {
  values.clear();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("update prompt dismissal", () => {
  it("shows the prompt when nothing was dismissed", () => {
    expect(shouldShowUpdatePrompt("2.0.5", TODAY)).toBe(true);
  });

  it("hides the prompt for the same version on the same day", () => {
    dismissUpdatePrompt("2.0.5", TODAY);
    expect(shouldShowUpdatePrompt("2.0.5", TODAY)).toBe(false);
  });

  it("shows the prompt again the next day", () => {
    dismissUpdatePrompt("2.0.5", TODAY);
    expect(shouldShowUpdatePrompt("2.0.5", TOMORROW)).toBe(true);
  });

  it("shows the prompt when a newer version appears", () => {
    dismissUpdatePrompt("2.0.5", TODAY);
    expect(shouldShowUpdatePrompt("2.1.0", TODAY)).toBe(true);
  });

  it("survives a corrupted record", () => {
    values.set("kite-update-dismissed", "not json");
    expect(shouldShowUpdatePrompt("2.0.5", TODAY)).toBe(true);
  });

  it("shows the prompt when storage is unavailable", () => {
    vi.stubGlobal("localStorage", undefined);
    expect(shouldShowUpdatePrompt("2.0.5", TODAY)).toBe(true);
    dismissUpdatePrompt("2.0.5", TODAY);
  });
});
