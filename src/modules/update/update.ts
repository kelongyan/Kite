import { Channel, invoke } from "@tauri-apps/api/core";

type UpdateSource = "gitee" | "github";

export interface UpdateCheckResult {
  latest: string | null;
  notes: string | null;
  download_url: string | null;
  sha256: string | null;
  release_page: string;
  source: UpdateSource;
}

export type UpdateDownloadEvent =
  | { phase: "connecting" }
  | {
      phase: "downloading";
      downloadedBytes: number;
      totalBytes: number;
      speedBps: number;
    }
  | { phase: "verifying" };

export type UpdateDownloadResult =
  | { status: "ready"; installerPath: string; verified: boolean }
  | { status: "cancelled" };

let nextDownloadRequestId = 0;

export function checkForUpdate(): Promise<UpdateCheckResult> {
  return invoke<UpdateCheckResult>("check_for_update");
}

export async function downloadUpdate(
  url: string,
  expectedSha256: string | null,
  signal: AbortSignal,
  onProgress: (event: UpdateDownloadEvent) => void,
): Promise<UpdateDownloadResult> {
  if (signal.aborted) return { status: "cancelled" };

  const requestId = ++nextDownloadRequestId;
  const channel = new Channel<UpdateDownloadEvent>();
  let registered = false;
  let cancelSent = false;
  let finished = false;

  const cancel = () => {
    if (!registered || cancelSent) return;
    cancelSent = true;
    void invoke("cancel_update_download", { requestId }).catch(() => {
      // The active command will still resolve with its cancellation result.
    });
  };

  channel.onmessage = (event) => {
    if (finished) return;
    registered = true;
    if (signal.aborted) {
      cancel();
      return;
    }
    onProgress(event);
  };
  signal.addEventListener("abort", cancel, { once: true });

  try {
    const result = await invoke<UpdateDownloadResult>("download_update_file", {
      requestId,
      url,
      expectedSha256,
      onProgress: channel,
    });
    // An abort can race a download that already finished; the cancel must win
    // so a closed or cancelled dialog never reports the file as ready.
    if (signal.aborted) return { status: "cancelled" };
    return result;
  } catch (error) {
    if (signal.aborted) return { status: "cancelled" };
    throw error;
  } finally {
    finished = true;
    signal.removeEventListener("abort", cancel);
  }
}

export function launchInstallerAndExit(installerPath: string): Promise<void> {
  return invoke("launch_installer_and_exit", { installerPath });
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const index = Math.min(
    units.length - 1,
    Math.floor(Math.log(bytes) / Math.log(1024)),
  );
  const value = bytes / 1024 ** index;
  return `${value >= 100 || index === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[index]}`;
}

export function normalizeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
