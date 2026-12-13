/** The Electron shell's named operations (apps/desktop/src/preload.ts); undefined in a browser tab. */
import type { DesktopBridge } from "@lira/contracts/desktop-bridge";

export const desktopBridge: DesktopBridge | undefined =
  typeof window === "undefined" ? undefined : (window as Window & { desktopBridge?: DesktopBridge }).desktopBridge;

/** The macOS desktop window draws no title bar: the page leaves room for the traffic lights and is dragged by its top rows. */
export const macTitleBar = desktopBridge !== undefined && /Mac/.test(navigator.userAgent);
