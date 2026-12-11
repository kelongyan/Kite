export type TerminalProgress = {
  state: "normal" | "error" | "indeterminate" | "paused";
  percent: number | null;
};

type TerminalSessionActivity = {
  kind: "bell" | "commandFinished" | "commandState" | "output";
  /** Optional human text for bell-driven notifications (OSC 9 / 777). */
  message?: string;
  /** True while the leaf is inside its OSC 133 C..D window. */
  running?: boolean;
  /** The shell-reported command line, when known. */
  cmdline?: string;
  /** Exit status, with null when a completion marker omitted it. */
  exitCode?: number | null;
  /** Only for `commandFinished`: elapsed milliseconds between C and D. */
  durationMs?: number;
  /** Only for `commandFinished`: cwd at the command's start, when known. */
  cwd?: string;
};

/** Leaf-level events consumed by the app's notifications and tab indicators. */
export type TerminalActivity = { leafId: number } & (
  | TerminalSessionActivity
  | { kind: "progress"; progress: TerminalProgress | null }
);

type TerminalActivityListener = (activity: TerminalActivity) => void;

const listeners = new Set<TerminalActivityListener>();

export function emitTerminalActivity(activity: TerminalActivity): void {
  for (const listener of listeners) listener(activity);
}

export function onTerminalActivity(
  listener: TerminalActivityListener,
): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
