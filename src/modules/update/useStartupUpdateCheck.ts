import { getVersion } from "@tauri-apps/api/app";
import { useCallback, useEffect, useState } from "react";
import { checkForUpdate, type UpdateCheckResult } from "./update";
import { shouldShowUpdatePrompt } from "./updatePrompt";

// Let the first paint and the tab warm-up finish before the one silent check,
// so a slow network never competes with startup.
const STARTUP_CHECK_DELAY_MS = 3000;

type StartupUpdate = {
  /** Non-null once a newer version was found and the prompt is due. */
  info: UpdateCheckResult | null;
  /** Current app version, fetched alongside the result. */
  currentVersion: string;
  open: boolean;
  close: () => void;
};

/**
 * One silent update check per app launch. Failures stay invisible; the manual
 * check in settings is the fallback path. Enable it from the "main" window
 * only, or every secondary window would pop its own dialog.
 */
export function useStartupUpdateCheck(enabled: boolean): StartupUpdate {
  const [found, setFound] = useState<{
    info: UpdateCheckResult;
    currentVersion: string;
  } | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void checkForUpdate()
        .then(async (info) => {
          if (cancelled || !info.latest) return;
          if (!shouldShowUpdatePrompt(info.latest)) return;
          const currentVersion = await getVersion().catch(() => "");
          if (cancelled) return;
          setFound({ info, currentVersion });
          setOpen(true);
        })
        .catch((error) => {
          console.warn("[kite] startup update check failed:", error);
        });
    }, STARTUP_CHECK_DELAY_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [enabled]);

  const close = useCallback(() => setOpen(false), []);

  return {
    info: found?.info ?? null,
    currentVersion: found?.currentVersion ?? "",
    open,
    close,
  };
}
