import { create } from "zustand";

type TerminalTask = {
  tabId: number;
  leafId: number;
  tabTitle: string;
  cwd?: string;
} & (
  | {
      kind: "command";
      cmdline?: string;
      exitCode?: number | null;
      durationMs?: number;
    }
  | { kind: "notification"; message?: string }
);

export type TerminalTaskEntry = TerminalTask & { id: number; at: number };

type TerminalTaskState = {
  recentCommands: readonly TerminalTaskEntry[];
  backgroundTasks: readonly TerminalTaskEntry[];
  record: (task: TerminalTask, background: boolean) => void;
};

const RECENT_COMMAND_LIMIT = 200;
const BACKGROUND_TASK_LIMIT = 100;
let nextTaskId = 1;

export const useTerminalTaskStore = create<TerminalTaskState>((set) => ({
  recentCommands: [],
  backgroundTasks: [],
  record: (task, background) => {
    if (task.kind === "notification" && !background) return;
    const entry = { ...task, id: nextTaskId++, at: Date.now() };
    set((state) => ({
      recentCommands:
        task.kind === "command"
          ? [entry, ...state.recentCommands.slice(0, RECENT_COMMAND_LIMIT - 1)]
          : state.recentCommands,
      backgroundTasks: background
        ? [entry, ...state.backgroundTasks.slice(0, BACKGROUND_TASK_LIMIT - 1)]
        : state.backgroundTasks,
    }));
  },
}));
