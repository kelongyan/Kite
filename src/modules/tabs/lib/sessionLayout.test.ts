import { describe, expect, it } from "vitest";
import type { Tab } from "./useTabs";
import {
  buildTabsFromLayout,
  parseSessionLayout,
  serializeSessionLayout,
  type SessionLayout,
} from "./sessionLayout";

function makeTab(overrides: Partial<Tab> & { id: number }): Tab {
  return {
    kind: "terminal",
    title: "Kite",
    paneTree: { kind: "leaf", id: overrides.id + 1000 },
    activeLeafId: overrides.id + 1000,
    ...overrides,
  } as Tab;
}

describe("parseSessionLayout", () => {
  it("accepts a valid layout", () => {
    const layout: SessionLayout = {
      version: 1,
      activeTabIndex: 1,
      tabs: [
        { paneTree: { kind: "leaf", cwd: "F:/a" }, activeLeafIndex: 0 },
        {
          shell: "wsl:Ubuntu",
          paneTree: {
            kind: "split",
            dir: "row",
            children: [
              { kind: "leaf", cwd: "F:/b" },
              { kind: "leaf", cwd: "F:/c", shell: "wsl:Ubuntu" },
            ],
          },
          activeLeafIndex: 1,
        },
      ],
    };
    expect(parseSessionLayout(layout)).toEqual(layout);
  });

  it("rejects garbage and out-of-range indexes", () => {
    expect(parseSessionLayout(null)).toBeNull();
    expect(parseSessionLayout({ version: 2, tabs: [] })).toBeNull();
    expect(parseSessionLayout({ version: 1, tabs: "x" })).toBeNull();
    const badSplit = parseSessionLayout({
      version: 1,
      tabs: [{ paneTree: { kind: "split", dir: "row", children: [] }, activeLeafIndex: 0 }],
    });
    expect(badSplit).toBeNull();
    const clamped = parseSessionLayout({
      version: 1,
      tabs: [{ paneTree: { kind: "leaf" }, activeLeafIndex: 9 }],
    });
    expect(clamped?.tabs[0]?.activeLeafIndex).toBe(0);
  });

  it("skips oversized panes and preserves the selected surviving tab", () => {
    const leaf = { kind: "leaf" };
    const split = { kind: "split", dir: "row", children: [leaf, leaf] };
    const parsed = parseSessionLayout({
      version: 1,
      activeTabIndex: 2,
      tabs: [
        { paneTree: { ...split, children: [leaf, null] } },
        { paneTree: { ...split, children: [split, split, leaf] } },
        { paneTree: { ...split, children: [split, split] }, customTitle: "selected" },
        { paneTree: leaf },
      ],
    });
    expect(parsed?.tabs).toHaveLength(2);
    expect(parsed?.activeTabIndex).toBe(0);
    expect(parsed?.tabs[0]?.customTitle).toBe("selected");
  });

  it("remaps the selected tab after a broken entry and rejects fractional indexes", () => {
    const tabs = [null, { paneTree: { kind: "leaf" } }, { paneTree: { kind: "leaf" } }];
    expect(parseSessionLayout({ version: 1, tabs, activeTabIndex: 2 })?.activeTabIndex).toBe(1);
    expect(parseSessionLayout({ version: 1, tabs, activeTabIndex: 0.5 })?.activeTabIndex).toBe(0);
  });

  it("keeps a whitelisted color tag and drops unknown ones", () => {
    const kept = parseSessionLayout({
      version: 1,
      tabs: [
        { paneTree: { kind: "leaf" }, activeLeafIndex: 0, colorTag: "teal" },
      ],
    });
    expect(kept?.tabs[0]?.colorTag).toBe("teal");

    const dropped = parseSessionLayout({
      version: 1,
      tabs: [
        { paneTree: { kind: "leaf" }, activeLeafIndex: 0, colorTag: "beige" },
      ],
    });
    expect(dropped?.tabs[0]).not.toHaveProperty("colorTag");
  });
});

describe("serializeSessionLayout", () => {
  it("keeps a valid active index when the selected tab exceeds the save limit", () => {
    const tabs = Array.from({ length: 21 }, (_, i) => makeTab({ id: i + 1 }));
    const layout = serializeSessionLayout(tabs, 21);
    expect(layout?.tabs).toHaveLength(20);
    expect(parseSessionLayout(layout)).toEqual(layout);
  });
  it("captures tree, cwd, shell and active index", () => {
    const tabs = [
      makeTab({ id: 5, cwd: "F:/a" }),
      makeTab({
        id: 9,
        cwd: "F:/b",
        shell: "wsl:Ubuntu",
        customTitle: "build",
        colorTag: "purple",
        paneTree: {
          kind: "split",
          id: 50,
          dir: "col",
          children: [
            { kind: "leaf", id: 11, cwd: "F:/b", shell: "wsl:Ubuntu" },
            { kind: "leaf", id: 12, cwd: "F:/c", shell: "wsl:Ubuntu" },
          ],
        },
        activeLeafId: 12,
      }),
    ];
    const layout = serializeSessionLayout(tabs, 9);
    expect(layout?.activeTabIndex).toBe(1);
    expect(layout?.tabs[0]?.cwd).toBe("F:/a");
    expect(layout?.tabs[1]?.shell).toBe("wsl:Ubuntu");
    expect(layout?.tabs[1]?.customTitle).toBe("build");
    expect(layout?.tabs[1]?.colorTag).toBe("purple");
    expect(layout?.tabs[1]?.activeLeafIndex).toBe(1);
    const pane = layout?.tabs[1]?.paneTree;
    expect(pane?.kind).toBe("split");
    if (pane?.kind !== "split") return;
    expect(pane.children[1]).toEqual({
      kind: "leaf",
      cwd: "F:/c",
      shell: "wsl:Ubuntu",
    });
  });

  it("captures resolved cwd and shell per leaf and keeps unresolved fields", () => {
    const tab = makeTab({
      id: 5,
      paneTree: {
        kind: "split",
        id: 10,
        dir: "col",
        children: [
          { kind: "leaf", id: 11, cwd: "F:/a", shell: "pwsh" },
          { kind: "leaf", id: 12, cwd: "F:/b" },
        ],
      },
      activeLeafId: 12,
    });

    const layout = serializeSessionLayout([tab], tab.id, (leaf, owner) => {
      expect(owner).toBe(tab);
      return leaf.id === 11 ? { cwd: "F:/live" } : { shell: "bash" };
    });

    expect(layout?.tabs[0]).toEqual({
      paneTree: {
        kind: "split",
        dir: "col",
        children: [
          { kind: "leaf", cwd: "F:/live", shell: "pwsh" },
          { kind: "leaf", cwd: "F:/b", shell: "bash" },
        ],
      },
      activeLeafIndex: 1,
    });
  });
});

describe("buildTabsFromLayout", () => {
  it("uses the selected leaf's actual directory ahead of an outdated tab label", () => {
    let next = 3;
    const { tabs } = buildTabsFromLayout({
      version: 1,
      activeTabIndex: 0,
      tabs: [{ cwd: "F:/old", activeLeafIndex: 0, paneTree: { kind: "leaf", cwd: "F:/current" } }],
    }, () => next++);
    expect(tabs[0].cwd).toBe("F:/current");
  });

  it("round-trips an explicit automatic shell and an unspecified shell", () => {
    const tab = makeTab({
      id: 5,
      paneTree: {
        kind: "split",
        id: 10,
        dir: "row",
        children: [
          { kind: "leaf", id: 11, shell: "" },
          { kind: "leaf", id: 12 },
          { kind: "leaf", id: 13, shell: "pwsh" },
        ],
      },
      activeLeafId: 11,
    });
    const expectedTree = {
      kind: "split",
      dir: "row",
      children: [
        { kind: "leaf", shell: "" },
        { kind: "leaf" },
        { kind: "leaf", shell: "" },
      ],
    };

    const snapshot = serializeSessionLayout([tab], tab.id, (leaf) =>
      leaf.id === 13 ? { shell: "" } : {},
    );
    expect(snapshot?.tabs[0]?.paneTree).toStrictEqual(expectedTree);

    const layout = parseSessionLayout(JSON.parse(JSON.stringify(snapshot)));
    if (!layout) throw new Error("fixture layout must parse");
    expect(layout).toStrictEqual(snapshot);

    let next = 100;
    const { tabs } = buildTabsFromLayout(layout, () => next++);
    expect(tabs[0].paneTree).toStrictEqual({
      ...expectedTree,
      id: expect.any(Number),
      children: expectedTree.children.map((leaf) => ({
        ...leaf,
        id: expect.any(Number),
      })),
    });
  });

  it("rebuilds cold tabs with fresh ids and preserved cwd/shell", () => {
    let next = 100;
    const allocId = () => next++;
    const layout = parseSessionLayout({
      version: 1,
      activeTabIndex: 0,
      tabs: [
        {
          shell: "wsl:Ubuntu",
          customTitle: "dev",
          paneTree: {
            kind: "split",
            dir: "row",
            children: [
              { kind: "leaf", cwd: "F:/b", shell: "wsl:Ubuntu" },
              { kind: "leaf", cwd: "F:/c" },
            ],
          },
          activeLeafIndex: 1,
        },
      ],
    });
    if (!layout) throw new Error("fixture layout must parse");
    const built = buildTabsFromLayout(layout, allocId);
    expect(built.tabs).toHaveLength(1);
    const tab = built.tabs[0];
    expect(tab.cold).toBe(true);
    expect(tab.customTitle).toBe("dev");
    expect(tab.shell).toBe("wsl:Ubuntu");
    expect(tab.cwd).toBe("F:/c");
    expect(tab.paneTree.kind).toBe("split");
    const leaves = tab.paneTree.kind === "split" ? tab.paneTree.children : [];
    expect(leaves[0]).toMatchObject({ kind: "leaf", cwd: "F:/b", shell: "wsl:Ubuntu" });
    expect(tab.activeLeafId).toBe(leaves[1].id);
    expect(built.activeId).toBe(tab.id);
    // ids never collide with the pre-seeded initial tab (1/2).
    const ids = [tab.id, leaves[0].id, leaves[1].id];
    expect(new Set(ids).size).toBe(ids.length);
  });
});
