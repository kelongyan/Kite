import type { TerminalTaskEntry } from "@/modules/terminal/lib/terminalTaskStore";
import { describe, expect, it } from "vitest";
import { filterRecentCommands } from "./recentCommands";

const tab = { tabId: 1, leafId: 2, tabTitle: "发布", at: 0 };
const entries: readonly TerminalTaskEntry[] = [
  { ...tab, id: 1, kind: "command", cmdline: "git STATUS", exitCode: 0 },
  { ...tab, id: 2, kind: "command", cwd: "F:/Kite", exitCode: 1 },
  { ...tab, id: 3, kind: "command", cmdline: "git show" },
  { ...tab, id: 4, kind: "command", exitCode: null },
  { ...tab, id: 5, kind: "notification", message: "Kite" },
];

describe("filterRecentCommands", () => {
  it("searches commands, working directories and tab titles without dropping missing fields", () => {
    expect(filterRecentCommands(entries, "  git status ", false)).toEqual([
      entries[0],
    ]);
    expect(filterRecentCommands(entries, "f:/kite", false)).toEqual([
      entries[1],
    ]);
    expect(filterRecentCommands(entries, "发布", false)).toEqual(
      entries.slice(0, 4),
    );
  });

  it("keeps only known nonzero exit codes when filtering for failures", () => {
    expect(filterRecentCommands(entries, "", true)).toEqual([entries[1]]);
    expect(filterRecentCommands(entries, "git", true)).toEqual([]);
  });
});
