import { desktopBridge } from "../lib/desktop";
import { showNotification } from "./app-notifications";
import { desktopUpdate } from "./desktop-updates";
import { checkServerUpdate, installServerUpdate } from "./server-updates";

/**
 * ⌘K's Check for updates: the updater Settings › About shows (the desktop app's where it updates itself, else the server's)
 * checks now and answers in a toast. The desktop app's answer comes back as its state, which desktop-updates.tsx toasts.
 */
export async function checkForUpdates() {
  if (desktopUpdate()?.enabled && desktopBridge) return void (await desktopBridge.checkForUpdate().catch(() => {}));
  const answer = await checkServerUpdate();
  const failed = (detail?: string) => showNotification({ text: "Couldn’t check for updates", detail, error: true });
  if ("error" in answer) failed(answer.error);
  else if (answer.status === "available")
    showNotification({ text: "Update available", detail: `Lira ${answer.availableVersion} is available.`, action: { label: "Update", onClick: () => void installServerUpdate() } });
  else if (answer.status === "error") failed(answer.message);
  else if (answer.status === "idle") showNotification({ text: "Lira is up to date", detail: `You have the newest version, ${answer.currentVersion}.` });
}
