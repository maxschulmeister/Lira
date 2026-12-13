// Adapted from pingdotgg/t3code@2306a1f2 apps/desktop/src/window/DesktopWindow.ts
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type Bounds = { x: number; y: number; width: number; height: number };
export type WindowState = { bounds?: Bounds; maximized: boolean; theme?: "light" | "dark"; route?: string };

export const DEFAULT_WINDOW_SIZE = { width: 1280, height: 850 } as const;
export const MIN_WINDOW_SIZE = { width: 640, height: 420 } as const;
export const BOUNDS_PERSIST_DEBOUNCE_MS = 500;
// A window snapped to a display edge can be reported 1px past that edge.
const EDGE_TOLERANCE_PX = 1;

export function fitsDisplay(window: Bounds, display: Bounds): boolean {
  return (
    window.x >= display.x - EDGE_TOLERANCE_PX &&
    window.y >= display.y - EDGE_TOLERANCE_PX &&
    window.x + window.width <= display.x + display.width + EDGE_TOLERANCE_PX &&
    window.y + window.height <= display.y + display.height + EDGE_TOLERANCE_PX
  );
}

/** Saved bounds only when they fit a display connected now; otherwise the default size, centered by Electron. */
export function initialBounds(saved: Bounds | undefined, displays: readonly Bounds[]): Bounds | Pick<Bounds, "width" | "height"> {
  if (saved && displays.some((display) => fitsDisplay(saved, display))) return saved;
  const primary = displays[0];
  if (!primary || (primary.width >= DEFAULT_WINDOW_SIZE.width && primary.height >= DEFAULT_WINDOW_SIZE.height)) {
    return DEFAULT_WINDOW_SIZE;
  }
  return {
    width: Math.max(MIN_WINDOW_SIZE.width, Math.min(primary.width, DEFAULT_WINDOW_SIZE.width)),
    height: Math.max(MIN_WINDOW_SIZE.height, Math.min(primary.height, DEFAULT_WINDOW_SIZE.height)),
  };
}

export function normalizeBounds(value: unknown): Bounds | undefined {
  if (!value || typeof value !== "object") return;
  const { x, y, width, height } = value as Record<string, unknown>;
  if (![x, y, width, height].every((n) => typeof n === "number" && Number.isFinite(n))) return;
  const bounds = { x: Math.round(x as number), y: Math.round(y as number), width: Math.round(width as number), height: Math.round(height as number) };
  return bounds.width >= MIN_WINDOW_SIZE.width && bounds.height >= MIN_WINDOW_SIZE.height ? bounds : undefined;
}

export function parseWindowState(text: string): WindowState {
  try {
    const value = JSON.parse(text) as Record<string, unknown>;
    const theme = value.theme === "light" || value.theme === "dark" ? value.theme : undefined;
    const route = typeof value.route === "string" && value.route.startsWith("/") && !value.route.startsWith("//")
      ? value.route
      : undefined;
    return {
      bounds: normalizeBounds(value.bounds),
      maximized: value.maximized === true,
      ...(theme ? { theme } : {}),
      ...(route ? { route } : {}),
    };
  } catch {
    return { maximized: false };
  }
}

/** The window state file in Electron's user-data directory, replaced atomically on every write. */
export function windowStateFile(file: string) {
  return {
    read(): WindowState {
      try {
        return parseWindowState(readFileSync(file, "utf8"));
      } catch {
        return { maximized: false };
      }
    },
    write(state: WindowState): void {
      mkdirSync(dirname(file), { recursive: true });
      const temporary = `${file}.${process.pid}.tmp`;
      writeFileSync(temporary, JSON.stringify(state) + "\n", { mode: 0o600 });
      renameSync(temporary, file);
    },
  };
}
