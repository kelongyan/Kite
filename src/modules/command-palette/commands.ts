import { type Messages, zhCN } from "@/modules/i18n/messages/zh-CN";
import { MAX_PANES_PER_TAB, type Tab } from "@/modules/tabs";
import { leafIds } from "@/modules/terminal";
import {
  ArrowReloadHorizontalIcon,
  Cancel01Icon,
  Clock01Icon,
  FloppyDiskIcon,
  FolderOpenIcon,
  Grid2X2Icon,
  KeyboardIcon,
  LayoutTwoColumnIcon,
  LayoutTwoRowIcon,
  Maximize02Icon,
  PaintBoardIcon,
  Settings01Icon,
  Task01Icon,
  TerminalIcon,
  WindowsNewIcon,
} from "@hugeicons/core-free-icons";
import type { PaletteItem } from "./types";

type CommandPaletteMessages = Messages["mainShell"]["commandPalette"];
type CommandMessageKey = keyof CommandPaletteMessages["commands"];

export const COMMAND_GROUPS = ["General", "Tabs", "Panes"] as const;

export type CommandPaletteActionContext = {
  tabs: Tab[];
  activeId: number;
  openNewTab: () => void;
  openNewWindow: () => void;
  closeActiveTabOrPane: () => void;
  reopenClosedTab: () => void;
  hasClosedTab: boolean;
  splitPaneRight: () => void;
  splitPaneDown: () => void;
  toggleZoomPane: () => void;
  equalizePanes: () => void;
  openSettings: () => void;
  openKeyboardShortcuts: () => void;
};

const noop = () => {};

function unique(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

export function createCommandItems(
  ctx: CommandPaletteActionContext,
  messages: CommandPaletteMessages = zhCN.mainShell.commandPalette,
): PaletteItem[] {
  const activeTab = ctx.tabs.find((tab) => tab.id === ctx.activeId);
  const activeTerminalTab = activeTab?.kind === "terminal" ? activeTab : null;
  const activePaneCount = activeTerminalTab
    ? leafIds(activeTerminalTab.paneTree).length
    : 0;
  const onlyOneTab = ctx.tabs.length < 2;
  const splitDisabled = !activeTerminalTab
    ? messages.disabled.noTerminalTab
    : activePaneCount >= MAX_PANES_PER_TAB
      ? messages.disabled.paneLimit
      : undefined;
  const closeDisabled =
    onlyOneTab && activePaneCount < 2 ? messages.disabled.lastTab : undefined;
  const singlePaneDisabled =
    !activeTerminalTab || activePaneCount < 2
      ? messages.disabled.singlePane
      : undefined;

  const command = (key: CommandMessageKey) => {
    const localized = messages.commands[key];
    return {
      title: localized.title,
      keywords: unique([localized.title, ...localized.keywords]),
    };
  };

  const item = (
    key: CommandMessageKey,
    groupKey: (typeof COMMAND_GROUPS)[number],
  ) => ({
    ...command(key),
    groupKey,
    group: messages.groups[groupKey],
  });

  return [
    {
      id: "settings.open",
      ...item("openSettings", "General"),
      icon: Settings01Icon,
      shortcutId: "settings.open",
      run: ctx.openSettings,
    },
    {
      id: "theme.pick",
      ...item("changeTheme", "General"),
      icon: PaintBoardIcon,
      run: noop,
    },
    {
      id: "shortcuts.open",
      ...item("keyboardShortcuts", "General"),
      icon: KeyboardIcon,
      run: ctx.openKeyboardShortcuts,
    },

    {
      id: "window.new",
      ...item("newWindow", "General"),
      icon: WindowsNewIcon,
      shortcutId: "window.new",
      run: ctx.openNewWindow,
    },
    {
      id: "workspace.save",
      ...item("saveWorkspace", "General"),
      icon: FloppyDiskIcon,
      run: noop,
    },
    {
      id: "workspace.open",
      ...item("openWorkspace", "General"),
      icon: FolderOpenIcon,
      run: noop,
    },
    {
      id: "terminal.recentCommands",
      ...item("recentCommands", "General"),
      icon: Clock01Icon,
      run: noop,
    },
    {
      id: "terminal.backgroundTasks",
      ...item("backgroundTasks", "General"),
      icon: Task01Icon,
      run: noop,
    },
    {
      id: "tab.new",
      ...item("newTerminal", "Tabs"),
      icon: TerminalIcon,
      shortcutId: "tab.new",
      run: ctx.openNewTab,
    },
    {
      id: "tab.close",
      ...item("closeTabOrPane", "Tabs"),
      icon: Cancel01Icon,
      shortcutId: "tab.close",
      disabledReason: closeDisabled,
      run: ctx.closeActiveTabOrPane,
    },
    {
      id: "tab.reopenClosed",
      ...item("reopenClosedTab", "Tabs"),
      icon: ArrowReloadHorizontalIcon,
      shortcutId: "tab.reopenClosed",
      disabledReason: ctx.hasClosedTab
        ? undefined
        : messages.disabled.noClosedTab,
      run: ctx.reopenClosedTab,
    },
    {
      id: "pane.splitRight",
      ...item("splitPaneRight", "Panes"),
      icon: LayoutTwoColumnIcon,
      shortcutId: "pane.splitRight",
      disabledReason: splitDisabled,
      run: ctx.splitPaneRight,
    },
    {
      id: "pane.splitDown",
      ...item("splitPaneDown", "Panes"),
      icon: LayoutTwoRowIcon,
      shortcutId: "pane.splitDown",
      disabledReason: splitDisabled,
      run: ctx.splitPaneDown,
    },
    {
      id: "pane.zoom",
      ...item("toggleZoomPane", "Panes"),
      icon: Maximize02Icon,
      shortcutId: "pane.toggleZoom",
      disabledReason: singlePaneDisabled,
      run: ctx.toggleZoomPane,
    },
    {
      id: "pane.equalize",
      ...item("equalizePanes", "Panes"),
      icon: Grid2X2Icon,
      disabledReason: singlePaneDisabled,
      run: ctx.equalizePanes,
    },
    {
      id: "tab.newWithShell",
      ...item("newTerminalWithShell", "Tabs"),
      icon: TerminalIcon,
      run: noop,
    },
  ];
}
