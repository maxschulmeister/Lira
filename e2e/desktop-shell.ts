import type { Page } from "@playwright/test";

/**
 * A fake macOS Electron shell (apps/desktop/src/preload.ts's bridge): it records the update calls the page makes, and
 * `pushUpdate` drives its updater state. Install it before the page loads.
 */
export async function fakeMacShell(page: Page) {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "userAgent", { get: () => "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Electron" });
    const shell = window as unknown as { calls: string[]; pushUpdate: (change: object) => void; openSettings: () => void; desktopBridge: object };
    let state: object = {
      enabled: true, status: "available", currentVersion: "1.0.0", availableVersion: "1.1.0", downloadedVersion: null,
      downloadPercent: null, checkedAt: null, message: null, errorContext: null, canRetry: false, notAppliedVersion: null, userCheck: 0,
    };
    let background = { available: true, enabled: false };
    let listener = (_state: object) => {};
    shell.calls = [];
    shell.pushUpdate = (change) => listener((state = { ...state, ...change }));
    const act = (name: string) => async () => (shell.calls.push(name), { accepted: true, completed: false, state });
    shell.desktopBridge = {
      serverInfo: async () => ({}), setBadgeCount: async () => {}, openExternal: async () => true, focusWindow: async () => {},
      onOpenRoute: () => () => {}, onFlush: () => () => {},
      onOpenSettings: (next: () => void) => ((shell.openSettings = next), () => {}),
      updateState: async () => state,
      onUpdateState: (next: (state: object) => void) => ((listener = next), () => {}),
      checkForUpdate: act("check"), downloadUpdate: act("download"), installUpdate: act("install"),
      backgroundService: async () => background,
      setBackgroundService: async (enabled: boolean) => {
        shell.calls.push(`background:${enabled ? "on" : "off"}`);
        return (background = { ...background, enabled });
      },
    };
  });
  return {
    pushUpdate: (change: object) => page.evaluate((change) => (window as unknown as { pushUpdate: (c: object) => void }).pushUpdate(change), change),
    /** The app menu's Settings… (⌘,). */
    openSettings: () => page.evaluate(() => (window as unknown as { openSettings: () => void }).openSettings()),
    calls: () => page.evaluate(() => (window as unknown as { calls: string[] }).calls),
  };
}
