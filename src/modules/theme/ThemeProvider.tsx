import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { usePreferencesStore } from "@/modules/settings/preferences";
import {
  setTheme as persistTheme,
  setThemeId as persistThemeId,
  type ThemePref,
} from "@/modules/settings/store";
import { applyTheme, clearTheme } from "./applyTheme";
import { listCustomThemes, onCustomThemesChange } from "./customThemes";
import { getBuiltinTheme, getDefaultTheme } from "./themes";
import { DEFAULT_THEME_ID, normalizeThemeId, type Theme } from "./types";

export type { Theme };

type ThemeProviderProps = {
  children: React.ReactNode;
  defaultMode?: ThemePref;
};

type ThemeProviderState = {
  mode: ThemePref;
  resolvedMode: "dark" | "light";
  themeId: string;
  customThemes: Theme[];
  setMode: (mode: ThemePref) => void;
  setThemeId: (id: string) => void;
  /** Apply a theme transiently without persisting; null reverts to committed. */
  previewThemeId: (id: string | null) => void;
};

const ThemeProviderContext = createContext<ThemeProviderState | null>(null);

const FAST_PATH_KEY = "kite-ui-theme-shadow";
const FAST_PATH_THEME_ID = "kite-ui-theme-id-shadow";
const LEGACY_FAST_PATH_KEY = "terax-ui-theme-shadow";
const LEGACY_FAST_PATH_THEME_ID = "terax-ui-theme-id-shadow";

function readFastMode(fallback: ThemePref): ThemePref {
  if (typeof window === "undefined") return fallback;
  const v =
    window.localStorage.getItem(FAST_PATH_KEY) ??
    window.localStorage.getItem(LEGACY_FAST_PATH_KEY);
  return v === "dark" || v === "light" || v === "system" ? v : fallback;
}

function writeFastMode(t: ThemePref): void {
  try {
    window.localStorage.setItem(FAST_PATH_KEY, t);
  } catch {
    /* ignore */
  }
}

function readFastThemeId(): string {
  if (typeof window === "undefined") return DEFAULT_THEME_ID;
  return normalizeThemeId(
    window.localStorage.getItem(FAST_PATH_THEME_ID) ??
      window.localStorage.getItem(LEGACY_FAST_PATH_THEME_ID) ??
      DEFAULT_THEME_ID,
  );
}

function writeFastThemeId(id: string): void {
  try {
    window.localStorage.setItem(FAST_PATH_THEME_ID, id);
  } catch {
    /* ignore */
  }
}

function resolveTheme(id: string, custom: Theme[]): Theme {
  return (
    custom.find((t) => t.id === id) ?? getBuiltinTheme(id) ?? getDefaultTheme()
  );
}

export function ThemeProvider({
  children,
  defaultMode = "system",
}: ThemeProviderProps) {
  const [fastMode, setFastMode] = useState(() => readFastMode(defaultMode));
  const [fastId, setFastId] = useState(readFastThemeId);
  const mode = usePreferencesStore((s) => (s.hydrated ? s.theme : fastMode));
  const themeId = usePreferencesStore((s) => (s.hydrated ? s.themeId : fastId));
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [customThemes, setCustomThemes] = useState<Theme[]>([]);
  const [systemDark, setSystemDark] = useState<boolean>(() =>
    typeof window === "undefined"
      ? true
      : window.matchMedia("(prefers-color-scheme: dark)").matches,
  );

  useEffect(() => {
    void usePreferencesStore.getState().init().catch((error) => {
      console.error("Theme preferences hydration failed:", error);
    });
  }, []);

  useEffect(() => {
    writeFastMode(mode);
    writeFastThemeId(themeId);
  }, [mode, themeId]);

  useEffect(() => {
    let alive = true;
    let revision = 0;
    const refresh = async () => {
      const request = ++revision;
      try {
        const list = await listCustomThemes();
        if (alive && request === revision) setCustomThemes(list);
      } catch (error) {
        console.error("Custom themes load failed:", error);
      }
    };
    const unlisten = onCustomThemesChange(refresh).catch((error) => {
      console.error("Custom themes subscription failed:", error);
    });
    void unlisten.then(() => {
      if (alive) void refresh();
    });
    return () => {
      alive = false;
      void unlisten.then((stop) => stop?.());
    };
  }, []);

  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  const resolvedMode: "dark" | "light" =
    mode === "system" ? (systemDark ? "dark" : "light") : mode;
  const effectiveId = previewId ?? themeId;

  // Theme swaps are intentionally instant: CSS variables and the xterm theme
  // do not update in the same frame. Disable color transitions for two frames
  // so the chrome snaps with the terminal instead of crossfading partially.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-run the swap guard when the theme inputs change.
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.themeSwapping = "true";
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        delete root.dataset.themeSwapping;
      });
    });
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      delete root.dataset.themeSwapping;
    };
  }, [resolvedMode, effectiveId, customThemes]);

  useEffect(() => {
    const root = document.documentElement;
    root.classList.remove("light", "dark");
    root.classList.add(resolvedMode);
  }, [resolvedMode]);

  useEffect(() => {
    if (effectiveId === DEFAULT_THEME_ID) {
      clearTheme();
      return;
    }
    applyTheme(resolveTheme(effectiveId, customThemes), resolvedMode);
  }, [effectiveId, resolvedMode, customThemes]);

  const setMode = useCallback((next: ThemePref) => {
    setFastMode(next);
    usePreferencesStore.setState({ theme: next });
    void persistTheme(next);
  }, []);

  const setThemeId = useCallback((id: string) => {
    const normalizedId = normalizeThemeId(id);
    setPreviewId(null);
    setFastId(normalizedId);
    usePreferencesStore.setState({ themeId: normalizedId });
    void persistThemeId(normalizedId);
  }, []);

  const previewThemeId = useCallback((id: string | null) => {
    setPreviewId(id);
  }, []);

  const value = useMemo<ThemeProviderState>(
    () => ({
      mode,
      resolvedMode,
      themeId,
      customThemes,
      setMode,
      setThemeId,
      previewThemeId,
    }),
    [
      mode,
      resolvedMode,
      themeId,
      customThemes,
      setMode,
      setThemeId,
      previewThemeId,
    ],
  );

  return (
    <ThemeProviderContext.Provider value={value}>
      {children}
    </ThemeProviderContext.Provider>
  );
}

export function useTheme(): ThemeProviderState {
  const ctx = useContext(ThemeProviderContext);
  if (!ctx) throw new Error("useTheme must be used within a <ThemeProvider>");
  return ctx;
}
