import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionLayout } from "./sessionLayout";

const { cachedStores, persistedStores, beforeSave } = vi.hoisted(() => ({
  cachedStores: new Map<string, Map<string, unknown>>(),
  persistedStores: new Map<string, Map<string, unknown>>(),
  beforeSave: vi.fn<(path: string) => Promise<void>>(),
}));

vi.mock("@/modules/terminal/lib/useTerminalSession", () => ({
  disposeSession: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-store", () => ({
  LazyStore: class {
    constructor(private readonly path: string) {}

    private get cache() {
      let cache = cachedStores.get(this.path);
      if (!cache) {
        cache = new Map(persistedStores.get(this.path));
        cachedStores.set(this.path, cache);
      }
      return cache;
    }

    async entries() {
      return [...this.cache];
    }

    async get(key: string) {
      return this.cache.get(key);
    }

    async set(key: string, value: unknown) {
      this.cache.set(key, value);
    }

    async delete(key: string) {
      return this.cache.delete(key);
    }

    async save() {
      await beforeSave(this.path);
      persistedStores.set(this.path, new Map(this.cache));
    }
  },
}));

const TEMPLATES_PATH = "kite-workspace-templates.json";

const buildLayout: SessionLayout = {
  version: 1,
  activeTabIndex: 1,
  tabs: [
    { paneTree: { kind: "leaf", cwd: "F:/work" }, activeLeafIndex: 0 },
    {
      customTitle: "Build logs",
      activeLeafIndex: 1,
      paneTree: {
        kind: "split",
        dir: "row",
        children: [
          { kind: "leaf", cwd: "F:/work/build", shell: "pwsh" },
          { kind: "leaf", cwd: "/var/log", shell: "wsl:Ubuntu" },
        ],
      },
    },
  ],
};

const docsLayout: SessionLayout = {
  version: 1,
  activeTabIndex: 0,
  tabs: [{ paneTree: { kind: "leaf", cwd: "F:/docs" }, activeLeafIndex: 0 }],
};

// Separate module instances model separate webviews sharing a native cache.
function loadWindow() {
  vi.resetModules();
  return import("./workspaceTemplates");
}

function mockSharedWebLocks() {
  const queues = new Map<string, Promise<void>>();
  vi.stubGlobal("navigator", {
    locks: {
      request(name: string, operation: () => Promise<unknown>) {
        const result = (queues.get(name) ?? Promise.resolve()).then(operation);
        queues.set(
          name,
          result.then(
            () => undefined,
            () => undefined,
          ),
        );
        return result;
      },
    },
  });
}

describe("workspace templates", () => {
  beforeEach(() => {
    cachedStores.clear();
    persistedStores.clear();
    beforeSave.mockReset().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("stores templates separately from the last session and replaces only the trimmed name", async () => {
    const templates = await loadWindow();
    const { loadSessionLayout, saveSessionLayout } = await import(
      "@/modules/settings/store"
    );

    expect(await templates.listWorkspaceTemplates()).toEqual([]);
    await saveSessionLayout(docsLayout);
    await templates.saveWorkspaceTemplate("  Build\t", buildLayout);
    await templates.saveWorkspaceTemplate("Docs", docsLayout);
    await templates.saveWorkspaceTemplate("Build", docsLayout);
    expect(await loadSessionLayout()).toEqual(docsLayout);
    await saveSessionLayout(buildLayout);

    cachedStores.clear();
    expect(await loadSessionLayout()).toEqual(buildLayout);
    expect(await templates.listWorkspaceTemplates()).toEqual([
      { name: "Build", layout: docsLayout },
      { name: "Docs", layout: docsLayout },
    ]);
  });

  it("validates the trimmed name and rejects an unusable layout before writing", async () => {
    const {
      listWorkspaceTemplates,
      saveWorkspaceTemplate,
      WORKSPACE_TEMPLATE_NAME_MAX_LENGTH,
    } = await loadWindow();
    const maxName = "a".repeat(WORKSPACE_TEMPLATE_NAME_MAX_LENGTH);
    await expect(saveWorkspaceTemplate(" \t", buildLayout)).rejects.toThrow(
      "Invalid workspace template name",
    );
    await expect(
      saveWorkspaceTemplate(`${maxName}a`, buildLayout),
    ).rejects.toThrow("Invalid workspace template name");
    await expect(
      saveWorkspaceTemplate("Build", { ...buildLayout, tabs: [] }),
    ).rejects.toThrow("Invalid workspace template layout");
    expect(beforeSave).not.toHaveBeenCalled();

    await saveWorkspaceTemplate(` ${maxName} `, buildLayout);
    expect(await listWorkspaceTemplates()).toEqual([
      { name: maxName, layout: buildLayout },
    ]);
  });

  it("skips malformed entries and validates each layout independently", async () => {
    persistedStores.set(
      TEMPLATES_PATH,
      new Map<string, unknown>([
        ["", buildLayout],
        [" Docs ", buildLayout],
        ["Empty", null],
        ["Future", { ...buildLayout, version: 2 }],
        ["Docs", { ...docsLayout, activeTabIndex: 99, buffer: "ignored" }],
      ]),
    );
    const { listWorkspaceTemplates } = await loadWindow();

    expect(await listWorkspaceTemplates()).toEqual([
      { name: "Docs", layout: docsLayout },
    ]);
    expect(beforeSave).not.toHaveBeenCalled();
  });

  it("preserves distinct names during simultaneous same-window and cross-window saves", async () => {
    const first = await loadWindow();
    const second = await loadWindow();
    await Promise.all([
      first.saveWorkspaceTemplate("Build", buildLayout),
      first.saveWorkspaceTemplate("Docs", docsLayout),
      second.saveWorkspaceTemplate("Tests", buildLayout),
    ]);

    cachedStores.clear();
    expect(await second.listWorkspaceTemplates()).toEqual([
      { name: "Build", layout: buildLayout },
      { name: "Docs", layout: docsLayout },
      { name: "Tests", layout: buildLayout },
    ]);
  });

  it("rolls back a failed overwrite before another window reads or saves", async () => {
    mockSharedWebLocks();
    const first = await loadWindow();
    const second = await loadWindow();
    await first.saveWorkspaceTemplate("Build", buildLayout);
    beforeSave.mockClear();

    const diskError = new Error("disk full");
    let rejectWrite: (error: Error) => void = () => undefined;
    beforeSave.mockImplementationOnce(
      () =>
        new Promise<void>((_, reject) => {
          rejectWrite = reject;
        }),
    );
    const failure = expect(
      first.saveWorkspaceTemplate("Build", docsLayout),
    ).rejects.toBe(diskError);
    await vi.waitFor(() => expect(beforeSave).toHaveBeenCalledTimes(1));
    const listed = second.listWorkspaceTemplates();
    const queuedSave = second.saveWorkspaceTemplate("Docs", docsLayout);
    rejectWrite(diskError);

    await failure;
    expect(await listed).toEqual([{ name: "Build", layout: buildLayout }]);
    await queuedSave;
    cachedStores.clear();
    expect(await second.listWorkspaceTemplates()).toEqual([
      { name: "Build", layout: buildLayout },
      { name: "Docs", layout: docsLayout },
    ]);
  });

  it("restores the last persisted layout when a failed write damages the file", async () => {
    const { listWorkspaceTemplates, saveWorkspaceTemplate } =
      await loadWindow();
    await saveWorkspaceTemplate("Build", buildLayout);
    const diskError = new Error("partial write");
    beforeSave.mockImplementationOnce(async (path) => {
      persistedStores.delete(path);
      throw diskError;
    });

    await expect(saveWorkspaceTemplate("Build", docsLayout)).rejects.toBe(
      diskError,
    );
    cachedStores.clear();
    expect(await listWorkspaceTemplates()).toEqual([
      { name: "Build", layout: buildLayout },
    ]);
  });

  it("removes a failed new entry from the cache and allows a retry after disk recovery", async () => {
    const { listWorkspaceTemplates, saveWorkspaceTemplate } =
      await loadWindow();
    const diskError = new Error("disk read-only");
    beforeSave
      .mockRejectedValueOnce(diskError)
      .mockRejectedValueOnce(diskError);
    vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(saveWorkspaceTemplate("Build", buildLayout)).rejects.toBe(
      diskError,
    );
    expect(await listWorkspaceTemplates()).toEqual([]);
    await saveWorkspaceTemplate("Build", buildLayout);
    cachedStores.clear();
    expect(await listWorkspaceTemplates()).toEqual([
      { name: "Build", layout: buildLayout },
    ]);
  });
});
