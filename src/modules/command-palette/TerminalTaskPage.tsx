import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { useMessages } from "@/modules/i18n";
import type { TerminalTaskEntry } from "@/modules/terminal/lib/terminalTaskStore";
import { type KeyboardEventHandler, useId, useState } from "react";
import { filterRecentCommands } from "./lib/recentCommands";
import { PalettePageHeader } from "./PalettePageHeader";

type Props = {
  page: "recent" | "background";
  entries: readonly TerminalTaskEntry[];
  canJumpToTask: (entry: TerminalTaskEntry) => boolean;
  onJumpToTask: (entry: TerminalTaskEntry) => void;
  onBack: () => void;
  onSearchKeyDown: KeyboardEventHandler<HTMLInputElement>;
};

export function TerminalTaskPage({
  page,
  entries,
  canJumpToTask,
  onJumpToTask,
  onBack,
  onSearchKeyDown,
}: Props) {
  const { commands, tasks } = useMessages().mainShell.commandPalette;
  const [query, setQuery] = useState("");
  const [failuresOnly, setFailuresOnly] = useState(false);
  const switchId = useId();
  const recent = page === "recent";
  const title = recent
    ? commands.recentCommands.title
    : commands.backgroundTasks.title;
  const visible = recent
    ? filterRecentCommands(entries, query, failuresOnly)
    : entries;
  const empty = !recent
    ? tasks.noBackgroundTasks
    : entries.length
      ? tasks.noMatchingCommands
      : tasks.noRecentCommands;

  return (
    <div className="kite-command-page-in flex min-h-0 min-w-0 flex-col p-1">
      <PalettePageHeader title={title} onBack={onBack} focusBack={!recent} />
      {recent ? (
        <div className="flex flex-wrap items-center gap-2 px-2 py-2">
          <Input
            autoFocus
            type="text"
            className="min-w-0 flex-1 basis-40 text-[13px]"
            placeholder={tasks.search}
            aria-label={tasks.search}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={onSearchKeyDown}
          />
          <label
            htmlFor={switchId}
            className="flex shrink-0 items-center gap-2 px-1 text-xs"
          >
            <Switch
              id={switchId}
              size="sm"
              checked={failuresOnly}
              onCheckedChange={setFailuresOnly}
            />
            {tasks.failuresOnly}
          </label>
        </div>
      ) : null}
      {visible.length === 0 ? (
        <p role="status" className="px-3 py-3 text-xs text-muted-foreground">
          {empty}
        </p>
      ) : (
        <ul
          aria-label={title}
          className="max-h-[420px] min-h-0 min-w-0 space-y-1 overflow-y-auto p-1 [scrollbar-width:thin]"
        >
          {visible.map((entry) => {
            const paneOpen = canJumpToTask(entry);
            return (
              <li key={entry.id} className="min-w-0">
                {!recent && paneOpen ? (
                  <Button
                    type="button"
                    variant="ghost"
                    className="h-auto w-full flex-col items-stretch gap-1 px-2.5 py-1.5 text-left whitespace-normal"
                    onClick={() => onJumpToTask(entry)}
                  >
                    <TaskSummary entry={entry} paneStatus={tasks.jumpToPane} />
                  </Button>
                ) : (
                  <div className="select-text space-y-1 px-2.5 py-1.5">
                    <TaskSummary
                      entry={entry}
                      paneStatus={paneOpen ? undefined : tasks.paneClosed}
                    />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function TaskSummary({
  entry,
  paneStatus,
}: {
  entry: TerminalTaskEntry;
  paneStatus?: string;
}) {
  const { tasks } = useMessages().mainShell.commandPalette;
  const command = entry.kind === "command" ? entry : null;
  const durationMs = command?.durationMs;
  const duration =
    durationMs == null
      ? tasks.unknown
      : durationMs < 1000
        ? tasks.milliseconds(Math.round(durationMs))
        : tasks.seconds(Number((durationMs / 1000).toFixed(1)));
  const failed = command?.exitCode != null && command.exitCode !== 0;

  return (
    <>
      {entry.kind === "command" ? (
        <code
          className={cn(
            "block min-w-0 wrap-anywhere whitespace-pre-wrap text-[12.5px]",
            !entry.cmdline && "text-muted-foreground",
          )}
        >
          {entry.cmdline || tasks.commandMissing}
        </code>
      ) : (
        <span className="block min-w-0 wrap-anywhere text-[12.5px]">
          {entry.message || tasks.notification}
        </span>
      )}
      <span className="flex min-w-0 flex-wrap gap-x-3 gap-y-0.5 text-xs font-normal text-muted-foreground">
        <span className="min-w-0 wrap-anywhere">{entry.tabTitle}</span>
        {command ? <span>{tasks.duration(duration)}</span> : null}
        {command ? (
          <span className={failed ? "text-destructive" : undefined}>
            {tasks.exitCode(command.exitCode ?? tasks.unknown)}
          </span>
        ) : null}
        {paneStatus ? <span>{paneStatus}</span> : null}
      </span>
      <span className="block min-w-0 wrap-anywhere text-xs font-normal text-muted-foreground">
        {tasks.cwd(entry.cwd || tasks.unknown)}
      </span>
    </>
  );
}
