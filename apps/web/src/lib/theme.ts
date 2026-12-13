import { useSyncExternalStore } from "react";
import {
  THEME_COLORS,
  THEME_DEFAULT,
  THEME_KEY,
  parseTheme,
  resolveTheme,
  type ResolvedTheme,
  type ThemePreference,
} from "@localboard/shared/theme";
import { readStorage } from "./browser-storage";
import { desktopBridge } from "./desktop";
import { set } from "../state/store";

const DARK_MEDIA = "(prefers-color-scheme: dark)";
const listeners = new Set<() => void>();
let current: ThemePreference = readStoredTheme();
let installed = false;

function readStoredTheme(): ThemePreference {
  return parseTheme(readStorage(THEME_KEY));
}

function systemPrefersDark(win: Pick<Window, "matchMedia"> | undefined = globalThis.window): boolean {
  return typeof win?.matchMedia === "function" ? win.matchMedia(DARK_MEDIA).matches : false;
}

/** Applies the resolved theme (`light` or `dark`) onto `<html data-theme>` and `<meta name="theme-color">`. */
export function applyTheme(
  pref: ThemePreference,
  doc: Document | undefined = globalThis.document,
  systemDark = systemPrefersDark(),
): ResolvedTheme {
  const resolved = resolveTheme(pref, systemDark);
  if (doc?.documentElement) {
    doc.documentElement.dataset.theme = resolved;
    for (const meta of doc.head?.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]') ?? [])
      meta.content = THEME_COLORS[resolved];
    if (doc === globalThis.document) void desktopBridge?.setTheme?.(resolved).catch(() => {});
  }
  return resolved;
}

function notify() {
  for (const listener of listeners) listener();
}

export function getThemePreference(): ThemePreference {
  return current;
}

/** Updates the stored theme preference, applies it immediately, and notifies subscribers. */
export function setThemePreference(pref: ThemePreference) {
  current = pref;
  try {
    localStorage.setItem(THEME_KEY, pref);
  } catch {
    set({ perf: "Could not save preferences in this browser" });
  }
  applyTheme(pref);
  notify();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** Reads and subscribes to the active interface theme preference. */
export function useThemePreference(): [ThemePreference, (pref: ThemePreference) => void] {
  const pref = useSyncExternalStore(subscribe, getThemePreference, () => THEME_DEFAULT);
  return [pref, setThemePreference];
}

/**
 * Syncs `data-theme` on boot and listens for OS color-scheme changes (when set to `system`) and cross-tab storage
 * updates. Returns a cleanup function for tests.
 */
export function installTheme(
  win: (Pick<Window, "matchMedia" | "addEventListener" | "removeEventListener">) | undefined = globalThis.window,
  doc: Document | undefined = globalThis.document,
): () => void {
  current = readStoredTheme();
  applyTheme(current, doc, systemPrefersDark(win));
  if (installed || !win) return () => {};
  installed = true;

  const media = typeof win.matchMedia === "function" ? win.matchMedia(DARK_MEDIA) : null;
  const onMediaChange = () => {
    if (current === "system") applyTheme(current, doc, media?.matches ?? false);
  };
  const onStorage = (event: Event) => {
    if ((event as StorageEvent).key !== THEME_KEY) return;
    current = readStoredTheme();
    applyTheme(current, doc, systemPrefersDark(win));
    notify();
  };
  media?.addEventListener("change", onMediaChange);
  win.addEventListener("storage", onStorage);
  return () => {
    installed = false;
    media?.removeEventListener("change", onMediaChange);
    win.removeEventListener("storage", onStorage);
  };
}
