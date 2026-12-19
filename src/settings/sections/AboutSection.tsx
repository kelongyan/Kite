import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useMessages } from "@/modules/i18n";
import { UpdateDialog } from "@/modules/update/UpdateDialog";
import {
  checkForUpdate,
  normalizeError,
  type UpdateCheckResult,
} from "@/modules/update/update";
import {
  AlertCircleIcon,
  CheckmarkCircle02Icon,
  CloudDownloadIcon,
  GithubIcon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { getName, getVersion } from "@tauri-apps/api/app";
import { openUrl } from "@tauri-apps/plugin-opener";
import { arch, platform } from "@tauri-apps/plugin-os";
import { useEffect, useState } from "react";
import { SectionHeader } from "../components/SectionHeader";

const REPO_URL = "https://github.com/kelongyan/Kite";

type UpdateState =
  | { phase: "idle" }
  | { phase: "checking" }
  | { phase: "upToDate" }
  | { phase: "available"; info: UpdateCheckResult }
  | { phase: "failed"; message: string };

const PLATFORM_LABEL: Record<string, string> = {
  macos: "macOS",
  windows: "Windows",
  linux: "Linux",
  ios: "iOS",
  android: "Android",
  freebsd: "FreeBSD",
};

export function AboutSection() {
  const messages = useMessages();
  const aboutMessages = messages.settings.about;
  const updateMessages = aboutMessages.update;
  const [version, setVersion] = useState("");
  const [name, setName] = useState("Kite");
  const [build, setBuild] = useState("");
  const [update, setUpdate] = useState<UpdateState>({ phase: "idle" });
  const [dialogOpen, setDialogOpen] = useState(false);

  useEffect(() => {
    void getVersion().then(setVersion);
    void getName().then(setName);
    try {
      const p = platform();
      const a = arch();
      const platformLabel = PLATFORM_LABEL[p] ?? p;
      setBuild(`${platformLabel} · ${a}`);
    } catch {
      setBuild("");
    }
  }, []);

  async function handleCheckForUpdate() {
    if (update.phase === "checking") return;
    setUpdate({ phase: "checking" });
    try {
      const result = await checkForUpdate();
      if (result.latest) {
        setUpdate({ phase: "available", info: result });
        setDialogOpen(true);
      } else {
        setUpdate({ phase: "upToDate" });
      }
    } catch (error) {
      setUpdate({ phase: "failed", message: normalizeError(error) });
    }
  }

  const updateInfo = update.phase === "available" ? update.info : null;
  const checking = update.phase === "checking";
  const available = update.phase === "available";

  return (
    <div className="flex flex-col gap-5">
      <SectionHeader title={aboutMessages.title} />

      <div className="flex items-center gap-4 rounded-xl border border-border/60 bg-card/60 p-4">
        <img src="/logo.png" alt="" className="size-12" draggable={false} />
        <div className="flex min-w-0 flex-col">
          <span className="text-[15px] font-semibold tracking-tight">
            {name}
          </span>
          <span className="mt-1 font-mono text-[11px] text-muted-foreground select-text">
            v{version || "—"}
          </span>
        </div>
      </div>

      <dl className="grid grid-cols-[110px_1fr] gap-y-2.5 text-[12px]">
        <dt className="text-muted-foreground">{aboutMessages.build}</dt>
        <dd className="font-mono text-[11.5px] select-text">{build || "—"}</dd>

        <dt className="text-muted-foreground">{aboutMessages.bundleId}</dt>
        <dd className="font-mono text-[11.5px] select-text">
          app.kelongyan.kite
        </dd>

        <dt className="text-muted-foreground">{aboutMessages.license}</dt>
        <dd>Apache 2.0</dd>

        <dt className="text-muted-foreground">{aboutMessages.sourceCode}</dt>
        <dd>
          <button
            type="button"
            onClick={() => void openUrl(REPO_URL)}
            className="inline-flex items-center gap-1.5 rounded-md text-[12px] underline-offset-2 hover:text-foreground hover:underline"
          >
            <HugeiconsIcon icon={GithubIcon} size={12} strokeWidth={1.75} />
            github.com/kelongyan/Kite
          </button>
        </dd>
      </dl>

      <section className="flex flex-col gap-2">
        <h2 className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
          {updateMessages.title}
        </h2>
        <div
          className={cn(
            "flex items-center gap-3 rounded-xl border px-4 py-3 transition-colors duration-[var(--dur-fast)] ease-[var(--ease-soft)]",
            available
              ? "border-primary/30 bg-primary/[0.03]"
              : "border-border/60 bg-card/60",
          )}
        >
          <div
            className={cn(
              "flex size-9 shrink-0 items-center justify-center rounded-lg",
              available
                ? "bg-primary text-primary-foreground"
                : "bg-secondary text-secondary-foreground",
            )}
          >
            <HugeiconsIcon
              icon={CloudDownloadIcon}
              size={17}
              strokeWidth={1.75}
            />
          </div>
          <div className="min-w-0 flex-1" aria-live="polite">
            <div className="truncate text-[13px] font-semibold">
              {available
                ? updateMessages.available(update.info.latest ?? "")
                : updateMessages.cardTitle}
            </div>
            {update.phase === "upToDate" && (
              <div className="mt-0.5 flex items-center gap-1.5 text-[11.5px] text-muted-foreground">
                <HugeiconsIcon
                  icon={CheckmarkCircle02Icon}
                  size={12}
                  strokeWidth={1.75}
                  className="shrink-0 text-[var(--ok)]"
                />
                {updateMessages.upToDate}
              </div>
            )}
            {updateInfo && (!updateInfo.download_url || !updateInfo.sha256) && (
              <div className="mt-0.5 text-[11.5px] text-muted-foreground">
                {updateMessages.dialog.noInstallerDetail}
              </div>
            )}
            {update.phase === "failed" && (
              <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[11.5px] text-destructive">
                <HugeiconsIcon
                  icon={AlertCircleIcon}
                  size={12}
                  strokeWidth={1.75}
                  className="shrink-0"
                />
                <span className="shrink-0">{updateMessages.failed}</span>
                <details className="min-w-0">
                  <summary className="cursor-pointer select-none underline-offset-2 hover:underline">
                    {updateMessages.errorDetails}
                  </summary>
                  <p className="mt-1 break-words font-mono text-[10.5px]">
                    {update.message}
                  </p>
                </details>
              </div>
            )}
          </div>
          <Button
            variant={available ? "default" : "outline"}
            size="sm"
            disabled={checking}
            onClick={() => {
              if (available) {
                setDialogOpen(true);
              } else {
                void handleCheckForUpdate();
              }
            }}
          >
            {checking
              ? updateMessages.checking
              : available
                ? updateMessages.view
                : update.phase === "failed"
                  ? updateMessages.retry
                  : updateMessages.check}
          </Button>
        </div>
      </section>

      <div className="flex gap-2">
        <Button
          variant="outline"
          size="sm"
          onClick={() => void openUrl(REPO_URL)}
          className="gap-1.5"
        >
          <HugeiconsIcon icon={GithubIcon} size={12} strokeWidth={1.75} />
          {aboutMessages.actions.viewOnGitHub}
        </Button>
        <Button
          variant="outline"
          size="sm"
          onClick={() => void openUrl(`${REPO_URL}/issues/new`)}
        >
          {aboutMessages.actions.reportIssue}
        </Button>
      </div>

      <UpdateDialog
        key={updateInfo?.latest ?? "no-update"}
        open={dialogOpen}
        info={updateInfo}
        currentVersion={version}
        onClose={() => setDialogOpen(false)}
      />
    </div>
  );
}
