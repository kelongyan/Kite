import { beforeEach, describe, expect, it } from "vitest";
import { useTerminalTaskStore } from "./terminalTaskStore";

const location = { tabId: 1, leafId: 2, tabTitle: "Kite", cwd: "F:/Kite" };
const state = useTerminalTaskStore.getState;

describe("terminal task lists", () => {
  beforeEach(() => {
    useTerminalTaskStore.setState({ recentCommands: [], backgroundTasks: [] });
  });

  it("records foreground commands and shares background commands between lists", () => {
    state().record({ ...location, kind: "command", exitCode: 0 }, false);
    state().record(
      { ...location, kind: "command", exitCode: 2, durationMs: 1270 },
      true,
    );
    state().record({ ...location, kind: "notification" }, false);
    state().record({ ...location, kind: "notification", message: "Done" }, true);

    expect(state().recentCommands).toHaveLength(2);
    expect(state().backgroundTasks.map((task) => task.kind)).toEqual([
      "notification",
      "command",
    ]);
    expect(state().backgroundTasks[1]).toBe(state().recentCommands[0]);
    expect(state().recentCommands[0]).toMatchObject({
      ...location,
      exitCode: 2,
      durationMs: 1270,
    });
  });

  it("bounds both lists and keeps newest entries first", () => {
    for (let exitCode = 0; exitCode < 201; exitCode++) {
      state().record({ ...location, kind: "command", exitCode }, true);
    }
    expect(state().recentCommands).toHaveLength(200);
    expect(state().backgroundTasks).toHaveLength(100);
    expect(state().backgroundTasks[0]).toMatchObject({ exitCode: 200 });
    expect(state().backgroundTasks[99]).toMatchObject({ exitCode: 101 });
  });
});
