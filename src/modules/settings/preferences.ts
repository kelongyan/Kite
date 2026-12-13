import { create } from "zustand";
import {
  DEFAULT_PREFERENCES,
  loadPreferences,
  onPreferencesChange,
  type Preferences,
} from "./store";

type State = Preferences & {
  hydrated: boolean;
  /** Subscribe & hydrate. Idempotent — safe to call from multiple windows. */
  init: () => Promise<void>;
};

let initPromise: Promise<void> | null = null;

export const usePreferencesStore = create<State>((set) => ({
  ...DEFAULT_PREFERENCES,
  hydrated: false,
  init: () => {
    if (initPromise) return initPromise;
    initPromise = (async () => {
      let unsubscribe: (() => void) | undefined;
      let pending: Partial<Preferences> | null = {};
      try {
        unsubscribe = await onPreferencesChange((key, value) => {
          const change = { [key]: value } as Partial<Preferences>;
          if (pending) Object.assign(pending, change);
          else set(change);
        });
        const prefs = await loadPreferences();
        const initial = { ...prefs, ...pending, hydrated: true };
        pending = null;
        set(initial);
      } catch (e) {
        initPromise = null;
        unsubscribe?.();
        throw e;
      }
    })();
    return initPromise;
  },
}));
