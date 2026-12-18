// Per-version, per-day dismissal memory for the startup update prompt:
// closing the dialog silences that version for the rest of the natural day,
// so the silent check never nags twice in a session day. A newer version or
// the next day restores the prompt. Manual checks from settings always show
// the dialog regardless of this record.

const KEY = "kite-update-dismissed";

type DismissedRecord = {
  version: string;
  date: string;
};

function todayKey(): string {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${month}-${day}`;
}

export function shouldShowUpdatePrompt(
  latestVersion: string,
  today: string = todayKey(),
): boolean {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return true;
    const record = JSON.parse(raw) as Partial<DismissedRecord>;
    return !(record.version === latestVersion && record.date === today);
  } catch {
    // Unreadable state must not suppress the prompt.
    return true;
  }
}

export function dismissUpdatePrompt(
  version: string,
  today: string = todayKey(),
): void {
  try {
    const record: DismissedRecord = { version, date: today };
    localStorage.setItem(KEY, JSON.stringify(record));
  } catch {
    // Storage can fail (quota, read-only profile); the prompt simply returns.
  }
}
