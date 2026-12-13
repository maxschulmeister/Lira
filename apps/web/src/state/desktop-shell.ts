/** What the desktop shell asks of the page: open an OS link's route here, finish local saves before it quits, and show
 *  the app's update offer. */
import { commentRoute, isAppRoutePath } from "@localboard/contracts/desktop-bridge";
import { desktopBridge, macTitleBar } from "../lib/desktop";
import { defaultProfileId, profileId, profileOf } from "../lib/profile";
import { goBack, goForward, router } from "../features/navigation/app-navigation";
import { installSwipeNavigation } from "../lib/swipe-navigation";
import { flushLocalChanges, queueSave } from "./local-database";
import { flushDrafts } from "./draft-flush";
import { startDesktopUpdates } from "./desktop-updates";

let started = false;

export function startDesktopShell(beforeFlush?: () => void) {
  const bridge = desktopBridge;
  if (!bridge || started) return;
  started = true;
  if (macTitleBar) document.documentElement.dataset.titleBar = "mac";
  bridge.onFlush(async () => {
    beforeFlush?.();
    flushDrafts();
    queueSave();
    await flushLocalChanges();
  });
  bridge.onOpenRoute((path) => {
    if (!isAppRoutePath(path)) return;
    const route = commentRoute(path);
    // One window serves one profile: a link for another profile opens that profile's app.
    if ((profileOf(path) ?? defaultProfileId) !== (profileId ?? defaultProfileId)) return window.location.assign(route);
    router.history.push(route);
  });
  startDesktopUpdates(bridge);
  // Electron has no two-finger swipe navigation of its own: the page adds the browser's gesture.
  installSwipeNavigation(goBack, goForward);
}
