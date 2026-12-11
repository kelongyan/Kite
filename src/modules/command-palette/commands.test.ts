import { zhCN } from "@/modules/i18n/messages/zh-CN";
import { describe, expect, it, vi } from "vitest";
import {
  type CommandPaletteActionContext,
  createCommandItems,
} from "./commands";

const noop = () => {};

function context(
  overrides: Partial<CommandPaletteActionContext> = {},
): CommandPaletteActionContext {
  return {
    tabs: [],
    activeId: 0,
    openNewTab: noop,
    openNewWindow: noop,
    closeActiveTabOrPane: noop,
    reopenClosedTab: noop,
    hasClosedTab: false,
    splitPaneRight: noop,
    splitPaneDown: noop,
    toggleZoomPane: noop,
    equalizePanes: noop,
    openSettings: noop,
    openKeyboardShortcuts: noop,
    ...overrides,
  };
}

describe("createCommandItems", () => {
  it("uses localized command titles and disabled reasons", () => {
    const messages = zhCN.mainShell.commandPalette;
    const items = createCommandItems(context(), messages);

    const settings = items.find((item) => item.id === "settings.open");
    const splitRight = items.find((item) => item.id === "pane.splitRight");

    expect(settings?.title).toBe("打开设置");
    expect(settings?.keywords).toContain("偏好");
    expect(splitRight?.disabledReason).toBe("没有终端标签");
  });

  it("runs the new terminal tab action", () => {
    let opened = false;
    const items = createCommandItems(
      context({
        openNewTab: () => {
          opened = true;
        },
      }),
    );

    items.find((item) => item.id === "tab.new")?.run();

    expect(opened).toBe(true);
  });

  it("provides localized workspace and task commands", () => {
    const items = createCommandItems(context());

    expect(items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "workspace.save",
          title: "保存工作区模板",
        }),
        expect.objectContaining({
          id: "workspace.open",
          title: "打开工作区模板",
        }),
        expect.objectContaining({
          id: "terminal.recentCommands",
          title: "最近命令",
        }),
        expect.objectContaining({
          id: "terminal.backgroundTasks",
          title: "后台任务",
        }),
      ]),
    );
  });

  it("enables reopening a closed tab only when one is available", () => {
    const reopenClosedTab = vi.fn();
    const unavailable = createCommandItems(context()).find(
      (item) => item.id === "tab.reopenClosed",
    );
    const available = createCommandItems(
      context({ hasClosedTab: true, reopenClosedTab }),
    ).find((item) => item.id === "tab.reopenClosed");

    expect(unavailable).toMatchObject({
      disabledReason: "没有已关闭的标签",
      shortcutId: "tab.reopenClosed",
    });
    expect(available?.disabledReason).toBeUndefined();
    available?.run();
    expect(reopenClosedTab).toHaveBeenCalledOnce();
  });
});
