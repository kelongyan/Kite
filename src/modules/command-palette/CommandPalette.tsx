import {
  Command,
  CommandDialog,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandShortcut,
} from "@/components/ui/command";
import { ScrollArea } from "@/components/ui/scroll-area";
import { useMessages } from "@/modules/i18n";
import { usePreferencesStore } from "@/modules/settings/preferences";
import {
  getBindingTokens,
  type KeyBinding,
  SHORTCUTS,
  type ShortcutId,
} from "@/modules/shortcuts";
import type { SessionLayout } from "@/modules/tabs/lib/sessionLayout";
import type { ShellChoice } from "@/modules/terminal/lib/shells";
import type { TerminalTaskEntry } from "@/modules/terminal/lib/terminalTaskStore";
import { listBuiltinThemes, useTheme } from "@/modules/theme";
import {
  AlertCircleIcon,
  ArrowTurnBackwardIcon,
  CommandIcon,
  ComputerTerminal02Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";
import { COMMAND_GROUPS } from "./commands";
import { fuzzyBest } from "./lib/fuzzy";
import { mruRank, mruSnapshot, recordUse } from "./lib/mru";
import { TerminalTaskPage } from "./TerminalTaskPage";
import type { PaletteItem } from "./types";
import { WorkspaceTemplatePage } from "./WorkspaceTemplatePage";

type Props = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  commandItems: PaletteItem[];
  /** Enumerated shells for the "new terminal" sub-page. */
  shellChoices: ShellChoice[];
  onNewTerminalWithShell: (shell: ShellChoice) => void;
  onSaveWorkspace: (name: string) => Promise<void>;
  onOpenWorkspace: (layout: SessionLayout) => void;
  recentCommands: readonly TerminalTaskEntry[];
  backgroundTasks: readonly TerminalTaskEntry[];
  canJumpToTask: (entry: TerminalTaskEntry) => boolean;
  onJumpToTask: (entry: TerminalTaskEntry) => void;
};

type SubPage =
  | "theme.pick"
  | "tab.newWithShell"
  | "workspace.save"
  | "workspace.open"
  | "terminal.recentCommands"
  | "terminal.backgroundTasks";

const SHORTCUTS_BY_ID = new Map(SHORTCUTS.map((s) => [s.id, s]));
const THEME_PREVIEW_DELAY_MS = 140;

export function CommandPalette({
  open,
  onOpenChange,
  commandItems,
  shellChoices,
  onNewTerminalWithShell,
  onSaveWorkspace,
  onOpenWorkspace,
  recentCommands,
  backgroundTasks,
  canJumpToTask,
  onJumpToTask,
}: Props) {
  const messages = useMessages().mainShell.commandPalette;
  const [query, setQuery] = useState("");
  const [value, setValue] = useState("");
  const [page, setPage] = useState<"root" | SubPage>("root");
  const userShortcuts = usePreferencesStore((s) => s.shortcuts);
  const { themeId, customThemes, setThemeId, previewThemeId } = useTheme();

  const inThemes = page === "theme.pick";
  const inShells = page === "tab.newWithShell";
  const themeFilter = inThemes ? query.trim() : "";
  const shellFilter = inShells ? query.trim() : "";

  const mru = useMemo(() => (open ? mruSnapshot() : {}), [open]);

  const rankedCommands = useMemo(() => {
    if (page !== "root") return [];
    return rankCommands(commandItems, query.trim(), mru);
  }, [commandItems, query, page, mru]);

  const themes = useMemo(() => {
    if (!inThemes) return [];
    const all = [...listBuiltinThemes(), ...customThemes];
    const q = themeFilter.toLowerCase();
    if (!q) return all;
    return all
      .map((t) => ({ t, s: fuzzyBest(q, [t.name, t.id]) }))
      .filter((x) => x.s !== null)
      .sort((a, b) => (b.s ?? 0) - (a.s ?? 0))
      .map((x) => x.t);
  }, [inThemes, themeFilter, customThemes]);

  const shells = useMemo(() => {
    if (!inShells) return [];
    const q = shellFilter.toLowerCase();
    if (!q) return shellChoices;
    return shellChoices
      .map((t) => ({ t, s: fuzzyBest(q, [t.name, t.path]) }))
      .filter((x) => x.s !== null)
      .sort((a, b) => (b.s ?? 0) - (a.s ?? 0))
      .map((x) => x.t);
  }, [inShells, shellFilter, shellChoices]);

  const resetPalette = useCallback(() => {
    setQuery("");
    setValue("");
    setPage("root");
    previewThemeId(null);
  }, [previewThemeId]);

  const closePalette = useCallback(() => onOpenChange(false), [onOpenChange]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setValue("");
    setPage("root");
  }, [open]);

  useEffect(() => {
    if (!inThemes || !value.startsWith("theme:")) return;
    const id = value.slice("theme:".length);
    if (id === "back") return;
    const handle = window.setTimeout(
      () => previewThemeId(id),
      THEME_PREVIEW_DELAY_MS,
    );
    return () => window.clearTimeout(handle);
  }, [value, inThemes, previewThemeId]);

  const runAfterClose = useCallback(
    (fn: () => void) => {
      closePalette();
      window.setTimeout(fn, 0);
    },
    [closePalette],
  );

  const runCommand = useCallback(
    (item: PaletteItem) => {
      if (item.disabledReason) return;
      switch (item.id) {
        case "theme.pick":
        case "tab.newWithShell":
        case "workspace.save":
        case "workspace.open":
        case "terminal.recentCommands":
        case "terminal.backgroundTasks":
          setQuery("");
          setValue("");
          setPage(item.id);
          return;
        default:
          recordUse(item.id);
          runAfterClose(item.run);
      }
    },
    [runAfterClose],
  );

  const commitTheme = useCallback(
    (id: string) => {
      setThemeId(id);
      closePalette();
    },
    [setThemeId, closePalette],
  );

  function onSearchKeyDown(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (
      page !== "root" &&
      event.key === "Backspace" &&
      !event.nativeEvent.isComposing &&
      event.keyCode !== 229 &&
      event.currentTarget.value === ""
    ) {
      event.preventDefault();
      resetPalette();
    }
  }

  function onEscapeKeyDown(event: KeyboardEvent) {
    if (event.isComposing || event.keyCode === 229) {
      event.preventDefault();
    } else if (page !== "root") {
      event.preventDefault();
      resetPalette();
    }
  }

  const placeholder = inThemes
    ? messages.placeholders.themes
    : inShells
      ? messages.placeholders.shells
      : messages.placeholders.commands;

  let content: ReactNode;
  if (page === "workspace.save") {
    content = (
      <WorkspaceTemplatePage
        key={page}
        mode="save"
        paletteOpen={open}
        onBack={resetPalette}
        onDone={closePalette}
        onSaveWorkspace={onSaveWorkspace}
      />
    );
  } else if (page === "workspace.open") {
    content = (
      <WorkspaceTemplatePage
        key={page}
        mode="open"
        paletteOpen={open}
        onBack={resetPalette}
        onDone={closePalette}
        onOpenWorkspace={onOpenWorkspace}
        onSearchKeyDown={onSearchKeyDown}
      />
    );
  } else if (
    page === "terminal.recentCommands" ||
    page === "terminal.backgroundTasks"
  ) {
    const recent = page === "terminal.recentCommands";
    content = (
      <TerminalTaskPage
        key={page}
        page={recent ? "recent" : "background"}
        entries={recent ? recentCommands : backgroundTasks}
        canJumpToTask={canJumpToTask}
        onJumpToTask={(entry) => {
          if (canJumpToTask(entry)) runAfterClose(() => onJumpToTask(entry));
        }}
        onBack={resetPalette}
        onSearchKeyDown={onSearchKeyDown}
      />
    );
  } else {
    content = (
      <Command
        key={page}
        label={placeholder}
        shouldFilter={false}
        loop
        value={value}
        onValueChange={setValue}
        className="min-h-0 min-w-0"
      >
        <CommandInput
          value={query}
          onValueChange={setQuery}
          onKeyDown={onSearchKeyDown}
          placeholder={placeholder}
          autoFocus
        />
        <ScrollArea className="min-h-0 max-h-[420px] overflow-hidden">
          <CommandList
            label={placeholder}
            className="kite-command-page-in max-h-none overflow-visible pr-3"
          >
            {inShells ? (
              <CommandGroup heading={messages.headings.shells}>
                <CommandItem
                  value="shell:back"
                  onSelect={resetPalette}
                  className="text-[12.5px]"
                >
                  <HugeiconsIcon
                    icon={ArrowTurnBackwardIcon}
                    size={14}
                    strokeWidth={1.75}
                  />
                  <span>{messages.back}</span>
                </CommandItem>
                {shells.map((shell) => (
                  <CommandItem
                    key={shell.path}
                    value={`shell:${shell.path}`}
                    onSelect={() =>
                      runAfterClose(() => onNewTerminalWithShell(shell))
                    }
                    className="text-[12.5px]"
                  >
                    <HugeiconsIcon
                      icon={ComputerTerminal02Icon}
                      size={14}
                      strokeWidth={1.75}
                      className="text-muted-foreground"
                    />
                    <span className="truncate">{shell.name}</span>
                  </CommandItem>
                ))}
                {shells.length === 0 ? (
                  <StatusItem label={messages.status.noShells} />
                ) : null}
              </CommandGroup>
            ) : inThemes ? (
              <CommandGroup heading={messages.headings.themes}>
                <CommandItem
                  value="theme:back"
                  onSelect={resetPalette}
                  className="text-[12.5px]"
                >
                  <HugeiconsIcon
                    icon={ArrowTurnBackwardIcon}
                    size={14}
                    strokeWidth={1.75}
                  />
                  <span>{messages.back}</span>
                </CommandItem>
                {themes.map((t) => (
                  <CommandItem
                    key={t.id}
                    value={`theme:${t.id}`}
                    onSelect={() => commitTheme(t.id)}
                    className="text-[12.5px]"
                  >
                    <span className="truncate">{t.name}</span>
                    {t.id === themeId ? (
                      <HugeiconsIcon
                        icon={Tick02Icon}
                        size={14}
                        strokeWidth={2}
                        className="ml-auto text-muted-foreground"
                      />
                    ) : null}
                  </CommandItem>
                ))}
                {themes.length === 0 ? (
                  <StatusItem label={messages.status.noThemes} />
                ) : null}
              </CommandGroup>
            ) : rankedCommands.length === 0 ? (
              <EmptyHint />
            ) : (
              COMMAND_GROUPS.map((group) => {
                const rows = rankedCommands.filter((a) => a.groupKey === group);
                if (rows.length === 0) return null;
                return (
                  <CommandGroup key={group} heading={messages.groups[group]}>
                    {rows.map((item) => (
                      <ActionItem
                        key={item.id}
                        item={item}
                        shortcutLabel={formatShortcut(
                          item.shortcutId,
                          userShortcuts,
                        )}
                        onRun={() => runCommand(item)}
                      />
                    ))}
                  </CommandGroup>
                );
              })
            )}
          </CommandList>
        </ScrollArea>
      </Command>
    );
  }

  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
      onCloseAutoFocus={resetPalette}
      onEscapeKeyDown={onEscapeKeyDown}
      title={messages.title}
      description={messages.description}
      className="top-1/2 max-h-[calc(100dvh-32px)] w-[min(500px,calc(100vw-32px))] max-w-none -translate-y-1/2 grid-rows-[minmax(0,1fr)] sm:max-w-none"
    >
      {content}
    </CommandDialog>
  );
}

function rankCommands(
  items: PaletteItem[],
  term: string,
  mru: Record<string, number>,
): PaletteItem[] {
  if (!term) {
    return [...items].sort((a, b) => mruRank(mru, b.id) - mruRank(mru, a.id));
  }
  const scored: { item: PaletteItem; s: number }[] = [];
  for (const item of items) {
    const s = fuzzyBest(term, [
      item.title,
      item.group,
      ...(item.keywords ?? []),
    ]);
    if (s !== null) scored.push({ item, s });
  }
  scored.sort(
    (a, b) => b.s - a.s || mruRank(mru, b.item.id) - mruRank(mru, a.item.id),
  );
  return scored.map((x) => x.item);
}

function ActionItem({
  item,
  shortcutLabel,
  onRun,
}: {
  item: PaletteItem;
  shortcutLabel: string | null;
  onRun: () => void;
}) {
  const rightLabel = item.disabledReason ?? shortcutLabel;
  return (
    <CommandItem
      value={`cmd:${item.id}`}
      disabled={!!item.disabledReason}
      onSelect={onRun}
      className="text-[12.5px]"
    >
      {item.icon ? (
        <HugeiconsIcon
          icon={item.icon}
          size={14}
          strokeWidth={1.75}
          className="text-muted-foreground"
        />
      ) : null}
      <span className="truncate">{item.title}</span>
      {rightLabel ? (
        <CommandShortcut
          className={item.disabledReason ? "normal-case tracking-normal" : ""}
        >
          {rightLabel}
        </CommandShortcut>
      ) : null}
    </CommandItem>
  );
}

function StatusItem({
  label,
  tone = "muted",
}: {
  label: string;
  tone?: "muted" | "error";
}) {
  return (
    <CommandItem
      value={`status:${label}`}
      disabled
      className="text-[12.5px] font-normal"
    >
      {tone === "error" ? (
        <HugeiconsIcon
          icon={AlertCircleIcon}
          size={14}
          strokeWidth={1.75}
          className="text-destructive"
        />
      ) : null}
      <span
        className={
          tone === "error" ? "text-destructive" : "text-muted-foreground"
        }
      >
        {label}
      </span>
    </CommandItem>
  );
}

function EmptyHint() {
  const messages = useMessages().mainShell.commandPalette.status;
  return (
    <div className="flex flex-col items-center gap-2 px-4 py-10 text-center text-sm text-muted-foreground">
      <HugeiconsIcon icon={CommandIcon} size={18} strokeWidth={1.5} />
      <span>{messages.noCommandsFound}</span>
    </div>
  );
}

function formatShortcut(
  shortcutId: ShortcutId | undefined,
  userShortcuts: Record<ShortcutId, KeyBinding[]>,
): string | null {
  if (!shortcutId) return null;
  const shortcut = SHORTCUTS_BY_ID.get(shortcutId);
  const bindings = userShortcuts[shortcutId] ?? shortcut?.defaultBindings;
  const tokens = getBindingTokens(bindings?.[0]);
  return tokens.length ? tokens.join(" ") : null;
}
