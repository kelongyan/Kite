import type { Tab } from "./useTabs";

export const TERMINAL_DEFAULT_TITLE = "Terminal";
// The shell-standard tilde for the home directory (Tern shows it the same way).
export const TERMINAL_HOME_LABEL = "~";

export type TabLabelOptions = {
  home?: string | null;
  homeResolved?: boolean;
  /**
   * The running command's line, when the shell reported one. While a command
   * runs it takes over the label (Tern behaviour); everything else resumes
   * once it finishes. Only the display label honors this — the rename input
   * and the drag ghost keep showing the path.
   */
  runningCmdline?: string;
};

/**
 * The label shown on a tab. A running command line wins outright; otherwise
 * terminal tabs prefer a user-set custom name, then fall back to the last
 * segment of the cwd. While home is still resolving, terminals stay on the
 * neutral default so startup never flashes a real folder name before the
 * workspace is ready.
 */
export function labelFor(t: Tab, options: TabLabelOptions = {}): string {
  if (options.runningCmdline)
    return displayCommandName(options.runningCmdline);
  if (t.customTitle) return t.customTitle;
  if (!t.cwd || options.homeResolved === false) {
    return terminalFallbackTitle(t.title);
  }
  if (options.home && isSameDisplayPath(t.cwd, options.home)) {
    return TERMINAL_HOME_LABEL;
  }
  const parts = t.cwd.split(/[\\/]/).filter(Boolean);
  const normalized = normalizePathForCompare(t.cwd);
  if (isRootPath(normalized)) return normalized === "/" ? "/" : `${normalized}/`;
  if (parts.length) return parts[parts.length - 1];
  return terminalFallbackTitle(t.title);
}

const AGENT_COMMAND_LABELS = [
  ["claude", "Claude"],
  ["codex", "Codex"],
  ["opencode", "OpenCode"],
] as const;

function displayCommandName(cmdline: string): string {
  for (const [command, label] of AGENT_COMMAND_LABELS) {
    if (
      cmdline.toLowerCase().startsWith(command) &&
      (cmdline.length === command.length ||
        /\s/.test(cmdline.charAt(command.length)))
    ) {
      return label + cmdline.slice(command.length);
    }
  }
  return cmdline;
}

function terminalFallbackTitle(title: string): string {
  const trimmed = title.trim();
  return trimmed && trimmed.toLowerCase() !== "shell"
    ? trimmed
    : TERMINAL_DEFAULT_TITLE;
}

/**
 * Tab-bar label for a terminal tab: the full cwd with the home directory
 * collapsed to `~`. Custom titles still win.
 */
export function pathLabelFor(
  t: Tab,
  options: TabLabelOptions = {},
): string {
  if (t.customTitle) return t.customTitle;
  if (!t.cwd || options.homeResolved === false) {
    return terminalFallbackTitle(t.title);
  }
  return displayPath(t.cwd, options.home);
}

export function displayPath(cwd: string, home?: string | null): string {
  const path = normalizeDisplayPath(cwd);
  if (!home) return path;
  const homePath = normalizeDisplayPath(home);
  if (!homePath) return path;

  const caseInsensitive =
    /^[A-Za-z]:/.test(path) || /^[A-Za-z]:/.test(homePath);
  const left = caseInsensitive ? path.toLowerCase() : path;
  const right = caseInsensitive ? homePath.toLowerCase() : homePath;

  if (left === right) return "~";
  if (right === "/") return path === "/" ? "~" : `~${path}`;
  const prefix = right.endsWith("/") ? right : `${right}/`;
  if (left.startsWith(prefix)) {
    const rest = path.slice(homePath.length);
    return rest.startsWith("/") ? `~${rest}` : `~/${rest}`;
  }
  return path;
}

export function isTerminalLabelResolving(
  t: Tab,
  options: TabLabelOptions = {},
): boolean {
  return t.kind === "terminal" && !t.customTitle && (!t.cwd || options.homeResolved === false);
}

export function isSameDisplayPath(a: string, b: string): boolean {
  const left = normalizePathForCompare(a);
  const right = normalizePathForCompare(b);
  const caseInsensitive = /^[A-Za-z]:/.test(left) || /^[A-Za-z]:/.test(right);
  return caseInsensitive
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function normalizePathForCompare(path: string): string {
  let normalized = path.trim().replace(/\\/g, "/");
  if (/^\/[A-Za-z]:/.test(normalized)) normalized = normalized.slice(1);
  normalized = normalized.replace(/\/+$/, "");
  if (!normalized && path.trim().startsWith("/")) return "/";
  return normalized;
}

function normalizeDisplayPath(path: string): string {
  const trimmed = path.trim();
  let normalized = trimmed.replace(/\\/g, "/");
  if (/^\/[A-Za-z]:/.test(normalized)) normalized = normalized.slice(1);
  const stripped = normalized.replace(/\/+$/, "");
  if (!stripped) return trimmed.startsWith("/") ? "/" : "";
  if (/^[A-Za-z]:$/.test(stripped)) return `${stripped}/`;
  return stripped;
}

function isRootPath(path: string): boolean {
  return path === "/" || /^[A-Za-z]:$/.test(path);
}
