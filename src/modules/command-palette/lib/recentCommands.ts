import type { TerminalTaskEntry } from "@/modules/terminal/lib/terminalTaskStore";

export function filterRecentCommands(
  entries: readonly TerminalTaskEntry[],
  query: string,
  failuresOnly: boolean,
) {
  const search = query.trim().toLowerCase();
  return entries.filter((entry) => {
    if (entry.kind !== "command") return false;
    if (failuresOnly && (entry.exitCode == null || entry.exitCode === 0))
      return false;
    return (
      !search ||
      [entry.cmdline, entry.cwd, entry.tabTitle].some((value) =>
        value?.toLowerCase().includes(search),
      )
    );
  });
}
