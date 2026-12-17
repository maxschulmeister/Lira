// Adapted from pingdotgg/t3code@2306a1f2 apps/desktop/src/preload.ts
import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import {
  DESKTOP_BACKGROUND_SERVICE,
  DESKTOP_FLUSH,
  DESKTOP_FLUSHED,
  DESKTOP_FOCUS_WINDOW,
  DESKTOP_OPEN_EXTERNAL,
  DESKTOP_OPEN_ROUTE,
  DESKTOP_OPEN_SETTINGS,
  DESKTOP_ROUTES_READY,
  DESKTOP_SERVER_INFO,
  DESKTOP_SET_BACKGROUND_SERVICE,
  DESKTOP_SET_BADGE,
  DESKTOP_SET_THEME,
  type DesktopBridge,
} from "@lira/contracts/desktop-bridge";
import {
  DESKTOP_UPDATE_CHANGED,
  DESKTOP_UPDATE_CHECK,
  DESKTOP_UPDATE_DOWNLOAD,
  DESKTOP_UPDATE_INSTALL,
  DESKTOP_UPDATE_STATE,
  type DesktopUpdateState,
} from "@lira/contracts/desktop-update";

const desktopBridge: DesktopBridge = {
  serverInfo: () => ipcRenderer.invoke(DESKTOP_SERVER_INFO),
  setBadgeCount: (count) => ipcRenderer.invoke(DESKTOP_SET_BADGE, count),
  setTheme: (theme) => ipcRenderer.invoke(DESKTOP_SET_THEME, theme),
  openExternal: (url) => ipcRenderer.invoke(DESKTOP_OPEN_EXTERNAL, url),
  focusWindow: () => ipcRenderer.invoke(DESKTOP_FOCUS_WINDOW),
  onOpenRoute(listener) {
    const handle = (_event: IpcRendererEvent, path: unknown) => {
      if (typeof path === "string") listener(path);
    };
    ipcRenderer.on(DESKTOP_OPEN_ROUTE, handle);
    void ipcRenderer.invoke(DESKTOP_ROUTES_READY);
    return () => void ipcRenderer.off(DESKTOP_OPEN_ROUTE, handle);
  },
  onFlush(listener) {
    const handle = (_event: IpcRendererEvent, id: unknown) => {
      void listener().catch(() => {}).finally(() => void ipcRenderer.invoke(DESKTOP_FLUSHED, id));
    };
    ipcRenderer.on(DESKTOP_FLUSH, handle);
    return () => void ipcRenderer.off(DESKTOP_FLUSH, handle);
  },
  onOpenSettings(listener) {
    const handle = () => listener();
    ipcRenderer.on(DESKTOP_OPEN_SETTINGS, handle);
    return () => void ipcRenderer.off(DESKTOP_OPEN_SETTINGS, handle);
  },
  updateState: () => ipcRenderer.invoke(DESKTOP_UPDATE_STATE),
  onUpdateState(listener) {
    const handle = (_event: IpcRendererEvent, state: unknown) => {
      if (state && typeof state === "object") listener(state as DesktopUpdateState);
    };
    ipcRenderer.on(DESKTOP_UPDATE_CHANGED, handle);
    return () => void ipcRenderer.off(DESKTOP_UPDATE_CHANGED, handle);
  },
  checkForUpdate: () => ipcRenderer.invoke(DESKTOP_UPDATE_CHECK),
  downloadUpdate: () => ipcRenderer.invoke(DESKTOP_UPDATE_DOWNLOAD),
  installUpdate: () => ipcRenderer.invoke(DESKTOP_UPDATE_INSTALL),
  backgroundService: () => ipcRenderer.invoke(DESKTOP_BACKGROUND_SERVICE),
  setBackgroundService: (enabled) => ipcRenderer.invoke(DESKTOP_SET_BACKGROUND_SERVICE, enabled),
};
contextBridge.exposeInMainWorld("desktopBridge", desktopBridge);

if (process.argv.includes("--lira-trace-startup")) {
  window.addEventListener("DOMContentLoaded", () => {
    const observer = new MutationObserver(() => {
      if (!document.querySelector('[role="row"][data-key]')) return;
      observer.disconnect();
      requestAnimationFrame(() => {
        const allowed = new Set(["boot", "client", "boards", "views", "user-state", "issues"]);
        const resources = (performance.getEntriesByType("resource") as PerformanceResourceTiming[]).flatMap((entry) => {
          const path = new URL(entry.name).pathname;
          const stage = path.startsWith("/api/") ? path.slice(5) : "";
          return allowed.has(stage) ? [{ stage, start: Math.round(entry.startTime), end: Math.round(entry.responseEnd) }] : [];
        });
        void ipcRenderer.invoke("lira:startup-trace", { elapsed: performance.now(), resources }).catch(() => {});
      });
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
    setTimeout(() => observer.disconnect(), 30_000);
  }, { once: true });
}
