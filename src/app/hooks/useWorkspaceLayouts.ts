import { useMessages } from "@/modules/i18n";
import { usePreferencesStore } from "@/modules/settings/preferences";
import {
  buildTabsFromLayout,
  serializeSessionLayout,
  type SessionLayout,
} from "@/modules/tabs/lib/sessionLayout";
import { nextActiveTab, type Tab } from "@/modules/tabs/lib/useTabs";
import { saveWorkspaceTemplate } from "@/modules/tabs/lib/workspaceTemplates";
import { getLeafShellAndCwd } from "@/modules/terminal/lib/useTerminalSession";
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";

const CLOSED_TAB_LIMIT = 20;

type Options = {
  tabs: Tab[];
  tabsRef: RefObject<Tab[]>;
  activeIdRef: RefObject<number>;
  home: string | null;
  allocId: () => number;
  appendTabs: (tabs: Tab[], activeId: number) => void;
  closeTab: (id: number) => void;
};

export function useWorkspaceLayouts({
  tabs,
  tabsRef,
  activeIdRef,
  home,
  allocId,
  appendTabs,
  closeTab,
}: Options) {
  const messages = useMessages().mainShell.commandPalette.workspace;
  const pendingCloses = useRef(new Map<number, SessionLayout>());
  const closedTabs = useRef<SessionLayout[]>([]);
  const [hasClosedTab, setHasClosedTab] = useState(false);

  const captureLayout = useCallback(
    (source: Tab[], activeId: number) => {
      const defaultShell = usePreferencesStore.getState().terminalShell;
      return serializeSessionLayout(source, activeId, (leaf) => {
        const session = getLeafShellAndCwd(leaf.id);
        return {
          cwd: session.cwd ?? leaf.cwd ?? home ?? undefined,
          shell:
            session.shell === undefined
              ? leaf.shell ?? defaultShell
              : session.shell ?? "",
        };
      });
    },
    [home],
  );

  const saveWorkspace = useCallback(
    async (name: string) => {
      const workspace = tabsRef.current;
      const layout = captureLayout(workspace, activeIdRef.current);
      if (!layout || layout.tabs.length !== workspace.length) {
        throw new Error(messages.tooManyTabs);
      }
      try {
        await saveWorkspaceTemplate(name, layout);
      } catch {
        throw new Error(messages.saveFailed);
      }
    },
    [
      activeIdRef,
      captureLayout,
      messages.saveFailed,
      messages.tooManyTabs,
      tabsRef,
    ],
  );

  const openWorkspace = useCallback(
    (layout: SessionLayout) => {
      const rebuilt = buildTabsFromLayout(layout, allocId);
      appendTabs(rebuilt.tabs, rebuilt.activeId);
    },
    [allocId, appendTabs],
  );

  const closeTabWithSnapshot = useCallback(
    (id: number) => {
      const current = tabsRef.current;
      const tab = current.find((item) => item.id === id);
      if (!tab || nextActiveTab(current, id) === null) return;
      if (pendingCloses.current.has(id)) return;
      const layout = captureLayout([tab], id);
      if (layout) pendingCloses.current.set(id, layout);
      closeTab(id);
    },
    [captureLayout, closeTab, tabsRef],
  );

  useEffect(() => {
    if (pendingCloses.current.size === 0) return;
    // A batched close can leave one requested tab open as the last tab.
    for (const [id, layout] of pendingCloses.current) {
      if (!tabs.some((tab) => tab.id === id)) closedTabs.current.push(layout);
    }
    pendingCloses.current.clear();
    if (closedTabs.current.length > CLOSED_TAB_LIMIT) {
      closedTabs.current = closedTabs.current.slice(-CLOSED_TAB_LIMIT);
    }
    setHasClosedTab(closedTabs.current.length > 0);
  }, [tabs]);

  const reopenClosedTab = useCallback(() => {
    const layout = closedTabs.current.pop();
    if (!layout) return;
    setHasClosedTab(closedTabs.current.length > 0);
    openWorkspace(layout);
  }, [openWorkspace]);

  return {
    captureLayout,
    saveWorkspace,
    openWorkspace,
    closeTabWithSnapshot,
    reopenClosedTab,
    hasClosedTab,
  };
}
