/**
 * Linear's "Interface theme" preference (`X3.interfaceAndTheme.interfaceTheme` in startup-entry.Dt5YDWdY.js):
 * System preference (default), Light, or Dark.
 */
export type ThemePreference = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";

/** Unscoped browser key so index.html's inline head script reads it before first paint. */
export const THEME_KEY = "lira:theme";
export const THEME_DEFAULT: ThemePreference = "system";

export const THEME_LABEL = {
  name: "Interface theme",
  description: "Select or customize your interface color scheme",
} as const;

export const THEME_OPTIONS = [
  { value: "system", name: "System preference" },
  { value: "light", name: "Light" },
  { value: "dark", name: "Dark" },
] as const satisfies readonly { value: ThemePreference; name: string }[];

export const THEME_COLORS: Record<ResolvedTheme, string> = {
  light: "#FFFFFF",
  dark: "#0B0B0E",
};

/** Parses a stored theme preference; accepts plain or JSON-quoted values, defaulting unknown input to `system`. */
export function parseTheme(raw: unknown): ThemePreference {
  const value =
    typeof raw === "string" && raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
  return value === "light" || value === "dark" || value === "system" ? value : THEME_DEFAULT;
}

/** Resolves a theme preference against the current OS dark-mode media query. */
export function resolveTheme(pref: ThemePreference, systemDark: boolean): ResolvedTheme {
  return pref === "system" ? (systemDark ? "dark" : "light") : pref;
}
