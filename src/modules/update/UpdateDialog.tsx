import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { ScrollArea } from "@/components/ui/scroll-area";
import { cn } from "@/lib/utils";
import { useMessages } from "@/modules/i18n";
import {
  AlertCircleIcon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  CloudDownloadIcon,
  Download04Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useEffect, useId, useRef, useState } from "react";
import { parseReleaseNotes } from "./releaseNotes";
import {
  downloadUpdate,
  formatBytes,
  launchInstallerAndExit,
  normalizeError,
  type UpdateCheckResult,
  type UpdateDownloadEvent,
  type UpdateDownloadResult,
} from "./update";
import { dismissUpdatePrompt } from "./updatePrompt";

type Installer = Extract<UpdateDownloadResult, { status: "ready" }>;
type Phase =
  | "available"
  | "connecting"
  | "downloading"
  | "verifying"
  | "cancelling"
  | "ready"
  | "installing"
  | "cancelled"
  | "error";
type Failure = "download" | "install" | null;
type Progress = {
  downloadedBytes: number;
  totalBytes: number;
  speedBps: number;
};

function versionLabel(value: string): string {
  if (!value || value === "—") return "—";
  return value.startsWith("v") || value.startsWith("V") ? value : `v${value}`;
}

export function UpdateDialog({
  open,
  info,
  currentVersion,
  onClose,
}: {
  open: boolean;
  info: UpdateCheckResult | null;
  currentVersion: string;
  onClose: () => void;
}) {
  const messages = useMessages().settings.about.update.dialog;
  const [phase, setPhase] = useState<Phase>("available");
  const [progress, setProgress] = useState<Progress | null>(null);
  const [installer, setInstaller] = useState<Installer | null>(null);
  const [failure, setFailure] = useState<Failure>(null);
  const [error, setError] = useState<string | null>(null);
  const [notesOpen, setNotesOpen] = useState(true);
  const operation = useRef<AbortController | null>(null);
  const notesId = useId();

  useEffect(() => {
    setPhase("available");
    setProgress(null);
    setInstaller(null);
    setFailure(null);
    setError(null);
    return () => {
      operation.current?.abort();
      operation.current = null;
    };
  }, []);

  if (!info) return null;
  const updateInfo = info;

  const canInstallInApp = Boolean(updateInfo.download_url && updateInfo.sha256);
  const transferring =
    phase === "connecting" ||
    phase === "downloading" ||
    phase === "verifying" ||
    phase === "cancelling";
  const busy = transferring || phase === "installing";
  const canClose = !busy;
  const total = progress?.totalBytes ?? 0;
  const percentage =
    phase === "downloading" && total > 0
      ? Math.min(100, ((progress?.downloadedBytes ?? 0) / total) * 100)
      : phase === "verifying" || phase === "ready"
        ? 100
        : undefined;

  // Closing the dialog (either button) silences this version for today so the
  // silent startup check does not pop the same prompt again.
  function requestClose() {
    if (updateInfo.latest) dismissUpdatePrompt(updateInfo.latest);
    onClose();
  }

  async function openReleasePage() {
    try {
      setError(null);
      await openUrl(updateInfo.release_page);
    } catch (reason) {
      setError(normalizeError(reason));
    }
  }

  async function startDownload() {
    if (!updateInfo.download_url || !updateInfo.sha256 || operation.current)
      return;
    const controller = new AbortController();
    operation.current = controller;
    setPhase("connecting");
    setProgress(null);
    setInstaller(null);
    setFailure(null);
    setError(null);
    try {
      const result = await downloadUpdate(
        updateInfo.download_url,
        updateInfo.sha256,
        controller.signal,
        (event: UpdateDownloadEvent) => {
          if (event.phase === "connecting") {
            setPhase("connecting");
          } else if (event.phase === "downloading") {
            setPhase("downloading");
            setProgress({
              downloadedBytes: event.downloadedBytes,
              totalBytes: event.totalBytes,
              speedBps: event.speedBps,
            });
          } else {
            setPhase("verifying");
          }
        },
      );
      if (result.status === "ready") {
        setInstaller(result);
        setPhase("ready");
      } else {
        setPhase("cancelled");
      }
    } catch (reason) {
      setFailure("download");
      setError(normalizeError(reason));
      setPhase("error");
    } finally {
      operation.current = null;
    }
  }

  function cancelDownload() {
    if (!operation.current || operation.current.signal.aborted) return;
    setPhase("cancelling");
    operation.current.abort();
  }

  async function installUpdate() {
    if (!installer || operation.current) return;
    setPhase("installing");
    setFailure(null);
    setError(null);
    try {
      await launchInstallerAndExit(installer.installerPath);
      requestClose();
    } catch (reason) {
      setFailure("install");
      setError(normalizeError(reason));
      setPhase("error");
    }
  }

  const statusLabel = (() => {
    if (!canInstallInApp && phase === "available") return messages.noInstaller;
    switch (phase) {
      case "connecting":
        return messages.connecting;
      case "downloading":
        return messages.downloading;
      case "verifying":
        return messages.verifying;
      case "cancelling":
        return messages.cancelling;
      case "ready":
        return messages.ready;
      case "installing":
        return messages.installing;
      case "cancelled":
        return messages.cancelled;
      case "error":
        return failure === "install"
          ? messages.installFailed
          : messages.downloadFailed;
      default:
        return messages.available;
    }
  })();

  const statusDetail = (() => {
    if (!canInstallInApp && phase === "available") {
      return messages.noInstallerDetail;
    }
    switch (phase) {
      case "connecting":
        return updateInfo.source === "gitee" ? messages.gitee : messages.github;
      case "downloading":
        if (!progress) return messages.availableDetail;
        return progress.totalBytes > 0
          ? `${formatBytes(progress.downloadedBytes)} / ${formatBytes(progress.totalBytes)}${
              progress.speedBps > 0
                ? ` · ${formatBytes(progress.speedBps)}/s`
                : ""
            }`
          : `${formatBytes(progress.downloadedBytes)}${
              progress.speedBps > 0
                ? ` · ${formatBytes(progress.speedBps)}/s`
                : ""
            }`;
      case "verifying":
        return updateInfo.sha256
          ? `SHA256 ${updateInfo.sha256.slice(0, 12)}…`
          : messages.availableDetail;
      case "cancelling":
        return messages.cancellingDetail;
      case "ready":
        return installer?.verified
          ? messages.readyDetail
          : messages.availableDetail;
      case "installing":
        return messages.readyDetail;
      case "cancelled":
        return messages.cancelledDetail;
      case "error":
        return failure === "install"
          ? messages.installFailedDetail
          : messages.downloadFailedDetail;
      default:
        return messages.availableDetail;
    }
  })();

  const primaryLabel = !canInstallInApp
    ? messages.openReleasePage
    : phase === "ready" || (phase === "error" && failure === "install")
      ? messages.install
      : phase === "installing"
        ? messages.installing
        : phase === "error"
          ? messages.retryDownload
          : messages.download;

  function primaryAction() {
    if (!canInstallInApp) {
      void openReleasePage();
      return;
    }
    if (phase === "ready" || (phase === "error" && failure === "install")) {
      void installUpdate();
      return;
    }
    void startDownload();
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && canClose) requestClose();
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="flex max-h-[calc(100vh-2rem)] flex-col gap-0 overflow-hidden rounded-3xl p-0 sm:max-w-[560px]"
        onEscapeKeyDown={(event) => {
          if (!canClose) event.preventDefault();
        }}
        onInteractOutside={(event) => event.preventDefault()}
      >
        <header className="flex shrink-0 items-start gap-3 border-b border-border/60 px-5 py-4">
          <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-secondary text-secondary-foreground">
            <HugeiconsIcon
              icon={CloudDownloadIcon}
              size={20}
              strokeWidth={1.75}
            />
          </div>
          <div className="min-w-0 flex-1">
            <DialogTitle className="text-[15px]">{messages.title}</DialogTitle>
            <DialogDescription className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[12px]">
              <span className="font-mono">
                {versionLabel(currentVersion || "—")}
              </span>
              <HugeiconsIcon
                icon={ArrowRight01Icon}
                size={12}
                strokeWidth={1.75}
                className="shrink-0"
              />
              <span className="truncate font-mono font-semibold text-primary">
                {versionLabel(updateInfo.latest ?? "—")}
              </span>
            </DialogDescription>
          </div>
          <Button
            variant="ghost"
            size="icon-sm"
            disabled={!canClose}
            aria-label={messages.close}
            onClick={requestClose}
          >
            <HugeiconsIcon icon={Cancel01Icon} strokeWidth={1.75} />
          </Button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          <div
            className="rounded-xl border border-border/60 bg-muted/30 p-3.5"
            data-phase={phase}
          >
            <div className="flex items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-2">
                {phase === "ready" && installer?.verified ? (
                  <HugeiconsIcon
                    icon={CheckmarkCircle02Icon}
                    size={14}
                    strokeWidth={1.75}
                    className="kite-verified-pop shrink-0 text-[var(--ok)]"
                  />
                ) : phase === "error" ? (
                  <HugeiconsIcon
                    icon={AlertCircleIcon}
                    size={14}
                    strokeWidth={1.75}
                    className="shrink-0 text-destructive"
                  />
                ) : (
                  <HugeiconsIcon
                    icon={CloudDownloadIcon}
                    size={14}
                    strokeWidth={1.75}
                    className="shrink-0 text-muted-foreground"
                  />
                )}
                <span
                  role="status"
                  aria-live="polite"
                  className="truncate text-[12px] font-medium"
                >
                  {statusLabel}
                </span>
              </div>
              {percentage !== undefined && (
                <span className="font-mono text-[11px] text-muted-foreground">
                  {Math.floor(percentage)}%
                </span>
              )}
            </div>

            <div
              className="mt-3 h-1.5 overflow-hidden rounded-full bg-border/60"
              role="progressbar"
              aria-label={statusLabel}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={
                percentage === undefined ? undefined : Math.floor(percentage)
              }
            >
              {(phase === "downloading" ||
                phase === "verifying" ||
                phase === "ready" ||
                phase === "installing") && (
                <div
                  className="h-full origin-left rounded-full bg-primary transition-transform duration-[var(--dur-fast)] ease-[var(--ease-soft)]"
                  style={{
                    transform: `scaleX(${
                      phase === "downloading"
                        ? (percentage ?? 0) / 100
                        : phase === "verifying" ||
                            phase === "ready" ||
                            phase === "installing"
                          ? 1
                          : 0
                    })`,
                  }}
                />
              )}
            </div>

            <div className="mt-2 text-[11px] text-muted-foreground">
              {statusDetail}
            </div>
            {error && (
              <details className="mt-2 text-[11px] text-destructive">
                <summary className="cursor-pointer select-none">
                  {messages.detail}
                </summary>
                <p className="mt-1 break-words font-mono text-[10.5px]">
                  {error}
                </p>
              </details>
            )}
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-full bg-secondary px-2 py-1 text-[10.5px] font-medium text-secondary-foreground">
              <span className="size-1.5 rounded-full bg-[var(--ok)]" />
              {updateInfo.source === "gitee" ? messages.gitee : messages.github}
            </span>
            {updateInfo.sha256 && (
              <span className="font-mono text-[10.5px] text-muted-foreground">
                SHA256 · {updateInfo.sha256.slice(0, 8)}
              </span>
            )}
          </div>

          <section className="mt-4">
            <button
              type="button"
              aria-expanded={notesOpen}
              aria-controls={notesId}
              className="flex items-center gap-1 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase transition-colors duration-[var(--dur-fast)] ease-[var(--ease-soft)] hover:text-foreground"
              onClick={() => setNotesOpen((open) => !open)}
            >
              <HugeiconsIcon
                icon={ArrowDown01Icon}
                size={12}
                strokeWidth={2}
                className={cn(
                  "transition-transform duration-[var(--dur-fast)] ease-[var(--ease-soft)]",
                  notesOpen && "rotate-180",
                )}
              />
              {messages.notes}
            </button>
            <div
              id={notesId}
              className="kite-reveal mt-2"
              data-state={notesOpen ? "open" : "closed"}
            >
              <div>
                <ScrollArea className="h-36 rounded-xl border border-border/60 bg-background/50">
                  {updateInfo.notes ? (
                    <ReleaseNotesContent markdown={updateInfo.notes} />
                  ) : (
                    <p className="p-3 text-[11.5px] text-muted-foreground">
                      {messages.noNotes}
                    </p>
                  )}
                </ScrollArea>
              </div>
            </div>
          </section>
        </div>

        <footer className="flex shrink-0 items-center justify-between gap-3 border-t border-border/60 px-5 py-3">
          {canInstallInApp ? (
            <Button
              variant="link"
              size="sm"
              className="h-auto px-0 text-[11.5px] text-muted-foreground"
              disabled={busy}
              onClick={() => void openReleasePage()}
            >
              {messages.openReleasePage}
            </Button>
          ) : (
            <span />
          )}
          <div className="flex items-center gap-2">
            {transferring ? (
              <Button
                variant="outline"
                size="sm"
                disabled={phase === "cancelling"}
                onClick={cancelDownload}
              >
                {messages.cancel}
              </Button>
            ) : (
              <>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!canClose}
                  onClick={requestClose}
                >
                  {messages.later}
                </Button>
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={primaryAction}
                  className="gap-1.5"
                >
                  {phase !== "ready" &&
                    phase !== "installing" &&
                    !(phase === "error" && failure === "install") && (
                      <HugeiconsIcon
                        icon={Download04Icon}
                        size={13}
                        strokeWidth={1.75}
                      />
                    )}
                  {primaryLabel}
                </Button>
              </>
            )}
          </div>
        </footer>
      </DialogContent>
    </Dialog>
  );
}

function ReleaseNotesContent({ markdown }: { markdown: string }) {
  const noNotes = useMessages().settings.about.update.dialog.noNotes;
  const blocks = parseReleaseNotes(markdown);
  if (blocks.length === 0) {
    return <p className="p-3 text-[11.5px] text-muted-foreground">{noNotes}</p>;
  }
  return (
    <div className="flex flex-col gap-2.5 p-3 text-[11.5px] leading-relaxed select-text">
      {blocks.map((block, index) => {
        const key = `${block.kind}-${index}`;
        if (block.kind === "heading") {
          return (
            <h3 key={key} className="font-semibold text-foreground">
              {block.text}
            </h3>
          );
        }
        if (block.kind === "list") {
          return (
            <ul
              key={key}
              className="list-disc space-y-1 pl-4 text-muted-foreground marker:text-border"
            >
              {block.items.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          );
        }
        return (
          <p key={key} className="text-muted-foreground">
            {block.text}
          </p>
        );
      })}
    </div>
  );
}
