import { Button } from "@/components/ui/button";
import {
  Command,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { Input } from "@/components/ui/input";
import { useMessages } from "@/modules/i18n";
import type { SessionLayout } from "@/modules/tabs/lib/sessionLayout";
import {
  listWorkspaceTemplates,
  WORKSPACE_TEMPLATE_NAME_MAX_LENGTH,
  type WorkspaceTemplate,
} from "@/modules/tabs/lib/workspaceTemplates";
import { FolderOpenIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import {
  type FormEvent,
  type KeyboardEventHandler,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { PalettePageHeader } from "./PalettePageHeader";

type Props = {
  paletteOpen: boolean;
  onBack: () => void;
  onDone: () => void;
} & (
  | { mode: "save"; onSaveWorkspace: (name: string) => Promise<void> }
  | {
      mode: "open";
      onOpenWorkspace: (layout: SessionLayout) => void;
      onSearchKeyDown: KeyboardEventHandler<HTMLInputElement>;
    }
);

type TemplateLoad =
  | { status: "loading" | "failed" }
  | { status: "ready"; templates: WorkspaceTemplate[] };

export function WorkspaceTemplatePage(props: Props) {
  const { paletteOpen, onBack, onDone } = props;
  const { commands, workspace } = useMessages().mainShell.commandPalette;
  const [load, setLoad] = useState<TemplateLoad>({ status: "loading" });

  useEffect(() => {
    if (!paletteOpen || load.status !== "loading") return;
    let cancelled = false;
    void listWorkspaceTemplates().then(
      (templates) => {
        if (!cancelled) setLoad({ status: "ready", templates });
      },
      () => {
        if (!cancelled) setLoad({ status: "failed" });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [paletteOpen, load.status]);

  const title =
    props.mode === "save"
      ? commands.saveWorkspace.title
      : commands.openWorkspace.title;
  const templates = load.status === "ready" ? load.templates : null;

  return (
    <div className="kite-command-page-in flex min-h-0 min-w-0 flex-col overflow-y-auto">
      <PalettePageHeader title={title} onBack={onBack} />
      {props.mode === "save" ? (
        <WorkspaceSaveForm
          paletteOpen={paletteOpen}
          templates={templates}
          onSave={props.onSaveWorkspace}
          onDone={onDone}
        />
      ) : (
        <WorkspaceOpenList
          templates={templates}
          onOpen={props.onOpenWorkspace}
          onDone={onDone}
          onSearchKeyDown={props.onSearchKeyDown}
        />
      )}
      {load.status === "loading" ? (
        <p role="status" className="px-3 py-2 text-xs text-muted-foreground">
          {workspace.loading}
        </p>
      ) : load.status === "failed" ? (
        <div className="flex flex-wrap items-center gap-2 px-3 pb-3">
          <p role="alert" className="text-xs text-destructive">
            {workspace.loadFailed}
          </p>
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => setLoad({ status: "loading" })}
          >
            {workspace.retry}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function WorkspaceSaveForm({
  paletteOpen,
  templates,
  onSave,
  onDone,
}: {
  paletteOpen: boolean;
  templates: readonly WorkspaceTemplate[] | null;
  onSave: (name: string) => Promise<void>;
  onDone: () => void;
}) {
  const { commands, workspace } = useMessages().mainShell.commandPalette;
  const fieldId = useId();
  const noteId = useId();
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const pendingSave = useRef<symbol | null>(null);

  useLayoutEffect(() => {
    if (!paletteOpen) pendingSave.current = null;
    return () => {
      pendingSave.current = null;
    };
  }, [paletteOpen]);

  const trimmedName = name.trim();
  const isUpdate = templates?.some((template) => template.name === trimmedName);
  const canSave = paletteOpen && templates !== null && !!trimmedName && !saving;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSave || pendingSave.current) return;

    const request = Symbol();
    pendingSave.current = request;
    setError("");
    setSaving(true);
    try {
      await onSave(trimmedName);
      if (pendingSave.current === request) onDone();
    } catch (error) {
      if (pendingSave.current === request) {
        setError(
          error instanceof Error && error.message
            ? error.message
            : workspace.saveFailed,
        );
      }
    } finally {
      if (pendingSave.current === request) {
        pendingSave.current = null;
        setSaving(false);
      }
    }
  }

  return (
    <form
      aria-label={commands.saveWorkspace.title}
      onSubmit={submit}
      className="grid min-w-0 gap-2 px-3 py-3"
    >
      <label htmlFor={fieldId} className="text-xs font-medium">
        {workspace.name}
      </label>
      <Input
        autoFocus
        id={fieldId}
        value={name}
        type="text"
        required
        maxLength={WORKSPACE_TEMPLATE_NAME_MAX_LENGTH}
        readOnly={saving}
        aria-describedby={isUpdate ? noteId : undefined}
        onChange={(event) => {
          setName(event.target.value);
          setError("");
        }}
      />
      {isUpdate ? (
        <p id={noteId} role="status" className="text-xs text-muted-foreground">
          {workspace.existingName}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="wrap-anywhere text-xs text-destructive">
          {error}
        </p>
      ) : null}
      <Button
        type="submit"
        size="sm"
        disabled={!canSave}
        className="justify-self-end"
      >
        {saving
          ? workspace.saving
          : isUpdate
            ? workspace.update
            : workspace.save}
      </Button>
    </form>
  );
}

function WorkspaceOpenList({
  templates,
  onOpen,
  onDone,
  onSearchKeyDown,
}: {
  templates: readonly WorkspaceTemplate[] | null;
  onOpen: (layout: SessionLayout) => void;
  onDone: () => void;
  onSearchKeyDown: KeyboardEventHandler<HTMLInputElement>;
}) {
  const { commands, workspace } = useMessages().mainShell.commandPalette;
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  const search = query.trim().toLowerCase();
  const matches =
    templates?.filter(({ name }) => name.toLowerCase().includes(search)) ?? [];

  function openTemplate(layout: SessionLayout) {
    try {
      onOpen(layout);
      onDone();
    } catch (error) {
      setError(
        error instanceof Error && error.message
          ? error.message
          : workspace.openFailed,
      );
    }
  }

  return (
    <Command
      label={workspace.search}
      shouldFilter={false}
      loop
      className="min-h-0 min-w-0 shrink overflow-visible"
    >
      <CommandInput
        autoFocus
        value={query}
        onValueChange={(value) => {
          setQuery(value);
          setError("");
        }}
        onKeyDown={onSearchKeyDown}
        placeholder={workspace.search}
      />
      <CommandList
        label={commands.openWorkspace.title}
        className="max-h-[420px] min-h-0 px-1 pt-1"
      >
        {matches.map(({ name, layout }) => (
          <CommandItem
            key={name}
            value={`workspace-template:${name}`}
            onSelect={() => openTemplate(layout)}
            className="min-w-0 text-[12.5px]"
          >
            <HugeiconsIcon
              icon={FolderOpenIcon}
              strokeWidth={1.75}
              className="text-muted-foreground"
            />
            <span className="min-w-0 wrap-anywhere">{name}</span>
          </CommandItem>
        ))}
      </CommandList>
      {templates && matches.length === 0 ? (
        <p role="status" className="px-2 py-2 text-xs text-muted-foreground">
          {templates.length === 0 ? workspace.empty : workspace.noMatches}
        </p>
      ) : null}
      {error ? (
        <p
          role="alert"
          className="wrap-anywhere px-2 py-2 text-xs text-destructive"
        >
          {error}
        </p>
      ) : null}
    </Command>
  );
}
