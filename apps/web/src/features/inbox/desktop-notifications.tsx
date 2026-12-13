import { appPath, defaultProfileId, fetchApi, profileBasepath, profileId } from "../../lib/profile";
/** Browser notifications for new Inbox rows, delivered through the Notification API and /sw.js. */
import { useCallback, useEffect, useRef } from "react";
import { commentAnchor, notificationSource, type InboxItem } from "@lira/shared/inbox-model";
import { newPushes, noteIds, parsePushTarget, PUSH_TARGET_PARAM, pushCategoryOn, pushContent, type Push, type PushTarget } from "@lira/shared/inbox-push";
import { ME, get, issueBoardId, useStore } from "../../state/store";
import { showNotification } from "../../state/app-notifications";
import { readStored } from "../../lib/browser-storage";
import { desktopBridge } from "../../lib/desktop";
import { setNotificationReveal } from "../comments/anchor-highlight";
import { navigate, showAnchorSoon } from "../navigation/app-navigation";
import { inbox, itemsOf, selectRow, useFeed } from "./inbox";

export type PushPermission = NotificationPermission | "unsupported";
export const pushPermission = (): PushPermission =>
  typeof Notification === "undefined" ? "unsupported" : Notification.permission;

let swRegistration: Promise<ServiceWorkerRegistration | null> | undefined;
let swMessageBound = false;

/** Registers Lira's notification-only Service Worker (`/sw.js`) so Chrome uses persistent worker notifications. */
async function ensureNotificationWorker(): Promise<ServiceWorkerRegistration | null> {
  // A worker notification's click cannot raise the desktop window, so the desktop app posts window notifications.
  if (desktopBridge || typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null;
  if (!swMessageBound) {
    swMessageBound = true;
    navigator.serviceWorker.addEventListener("message", (event) => {
      const data = (event as MessageEvent).data as { type?: string; item?: InboxItem; profile?: string } | undefined;
      if (data?.type === "open-push" && data.item) {
        window.focus();
        openPushed({ item: data.item, profile: data.profile });
      }
    });
  }
  swRegistration ??= navigator.serviceWorker
    .register("/sw.js")
    .then(async (reg) => {
      try {
        await navigator.serviceWorker.ready;
      } catch {
        /* use returned registration */
      }
      return reg;
    })
    .catch(() => {
      swRegistration = undefined;
      return null;
    });
  return swRegistration;
}

/** Takes a cold click's exact target from the Inbox URL the notification worker opened, and removes it so a reload does
 *  not open it again. The worker keeps no memory of the click: this URL is the whole hand-off, so it survives the worker
 *  sleeping or restarting, and two clicks never overwrite each other. The target rides in the hash because the router's
 *  inbox search schema rewrites the query string on load. */
function takeUrlPush(): PushTarget | undefined {
  if (typeof window === "undefined") return undefined;
  const url = new URL(window.location.href);
  const hash = new URLSearchParams(url.hash.replace(/^#/, ""));
  const target = parsePushTarget(hash.get(PUSH_TARGET_PARAM));
  if (!target) return undefined;
  hash.delete(PUSH_TARGET_PARAM);
  url.hash = hash.toString();
  try {
    window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  } catch {
    // The URL still names the target; a reload simply opens it again.
  }
  return target;
}

type DesktopNotifyOptions = NotificationOptions & {
  renotify?: boolean;
  item?: InboxItem;
  target?: string;
};

/** Uses persistent worker notifications when available, with the window Notification API as fallback. */
export async function postDesktopNotification(
  title: string,
  options: DesktopNotifyOptions = {},
): Promise<"worker" | "window"> {
  const { item, target, ...rest } = options;
  const safeTitle = title || "Lira";
  const reg = await ensureNotificationWorker();
  if (reg?.showNotification) {
    await reg.showNotification(safeTitle, {
      ...rest,
      ...(item || target ? { data: { item, target, profile: profileId ?? defaultProfileId, path: profileBasepath } } : {}),
    });
    return "worker";
  }
  const note = new Notification(safeTitle, rest);
  note.onclick = (event) => {
    event.preventDefault();
    if (desktopBridge) void desktopBridge.focusWindow().catch(() => {});
    else window.focus();
    note.close();
    if (target) window.location.assign(target);
    else if (item) openPush(item);
  };
  return "window";
}

/** Linear's failure toast for a refused subscribe: name browser settings, since the prompt never appeared. */
function subscribeFailed() {
  showNotification({
    text: "Error subscribing",
    detail:
      "Please go to your browser settings and grant this site permission to post notifications to enable this feature.",
  });
}

/** Linear's `subscribeUser`: turning desktop notifications on is what asks the browser, so the prompt follows a click. When
 *  the browser refuses, Linear's "Error subscribing" toast says where to allow it, and the setting stays off. A browser can
 *  also refuse to ask at all (a policy, or a gesture it does not credit): that rejection is the same refusal, not a crash. */
export async function enableDesktopNotifications() {
  let permission = pushPermission();
  if (permission === "default") {
    try {
      permission = await Notification.requestPermission();
    } catch {
      permission = pushPermission();
    }
  }
  if (permission === "granted") {
    inbox.changePush({ enabled: true });
    void postDesktopNotification("Lira", {
      body: "Desktop notifications are enabled.",
      tag: `lira-enabled-${Date.now()}`,
    }).catch(() => {});
    return;
  }
  subscribeFailed();
}
export const disableDesktopNotifications = () => inbox.changePush({ enabled: false });

/** Fires an immediate OS notification so the user can verify Notification Center delivery. */
export async function sendTestDesktopNotification() {
  let permission = pushPermission();
  if (permission === "default") {
    try {
      permission = await Notification.requestPermission();
    } catch {
      permission = pushPermission();
    }
  }
  if (permission !== "granted") {
    showNotification({
      text: "Notifications blocked",
      detail: "Allow notifications for this site in your browser settings first.",
    });
    return;
  }
  try {
    const channel = await postDesktopNotification("Lira", {
      body: "Desktop notifications are working.",
      tag: `lira-test-${Date.now()}`,
    });
    showNotification({
      text: `Test notification sent (${channel})`,
      detail: "If no banner appeared, check System Settings › Notifications › Google Chrome and Focus mode.",
    });
  } catch (error) {
    showNotification({
      text: "Could not send notification",
      detail: error instanceof Error
        ? error.message
        : "Check browser and OS notification settings for Google Chrome.",
    });
  }
}

/** A notification and the profile that raised it: one origin serves every profile, so a click must open its own. A cold
 *  Service Worker click carries just the exact target. */
type PushedNotification = { item: InboxItem | PushTarget; profile?: string };
const pendingPushKey = (profile: string) => `lira:pending-push:v1:${profile}`;
const profilePrefix = (profile: string) => profile === defaultProfileId ? "" : `/p/${profile}`;

/** Opens what a notification is about in the window showing its profile, switching profiles first when the click lands
 *  while another profile is open. */
function openPushed(push: PushedNotification) {
  const here = profileId ?? defaultProfileId;
  if (push.profile && push.profile !== here) {
    try {
      sessionStorage.setItem(pendingPushKey(push.profile), JSON.stringify(push.item));
    } catch {
      // Without storage, still switch to the profile that raised it.
    }
    window.location.assign(`${profilePrefix(push.profile)}/inbox`);
    return;
  }
  openPush(push.item);
}

/** The notification a click handed to another profile, once that profile's window has its feed. */
function takePendingPush(): InboxItem | PushTarget | undefined {
  try {
    const key = pendingPushKey(profileId ?? defaultProfileId);
    const raw = sessionStorage.getItem(key);
    if (!raw) return undefined;
    sessionStorage.removeItem(key);
    const item = JSON.parse(raw) as InboxItem | PushTarget;
    return item && typeof item === "object" && typeof item.id === "string" && typeof item.key === "string"
      ? item
      : undefined;
  } catch {
    return undefined;
  }
}

/** Opens what a clicked notification is about: the issue, at its comment for a comment, as Jira's link does; a row whose
 *  issue isn't mirrored opens in the inbox. A URL-carried target has exactly the row and anchor this reads. */
function openPush(item: InboxItem | PushTarget) {
  const issue = get().issues.get(item.key);
  if (!issue) return selectRow(item as InboxItem);
  navigate({
    board: issueBoardId(issue),
    selected: issue.key,
    panel: true,
    view: get().view,
    ...(item.document ? { document: item.document } : {}),
  });
  if ("kind" in item && "time" in item) {
    setNotificationReveal(issue.key, {
      kind: item.kind,
      actorName: item.actor?.name,
      time: item.time,
      commentId: item.commentId,
    });
  }
  const anchor = commentAnchor({ commentId: item.commentId ?? "" });
  if (anchor) showAnchorSoon(anchor);
}

async function show(push: Push) {
  const { title, body } = pushContent(push);
  // A click always opens here: a row whose issue isn't mirrored (a Confluence page) shows its notification and diff in the Inbox.
  await postDesktopNotification(title, {
    body,
    tag: `${get().namespace}:${push.note.kind === "reminder" ? push.item.id : push.note.id}`,
    item: { ...push.item, link: push.note.link || push.item.link, commentId: push.note.commentId },
  });
  if (push.note.kind !== "reminder") {
    void fetchApi("/api/inbox/activity", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source: notificationSource(push.item), id: push.note.id }),
      keepalive: true,
    }).catch(() => {});
  }
}

async function deliver(pushes: Push[]) {
  const key = `lira:inbox-pushed:v1:${get().namespace}`;
  const run = async () => {
    const delivered = new Set(readStored(
      key,
      (value) => (Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : []),
      [],
    ));
    for (const push of pushes) {
      if (delivered.has(push.note.id)) continue;
      if (!(await show(push).then(() => true, () => false))) continue;
      delivered.add(push.note.id);
      try {
        localStorage.setItem(key, JSON.stringify([...delivered].slice(-500)));
      } catch {
        // The stable notification tag still identifies this event.
      }
    }
  };
  if (navigator.locks) await navigator.locks.request(key, run);
  else await run();
}

/** A reminder is pushed as it is delivered, in the tab that is looked at too: it was asked for, for this moment. The browser's
 *  permission is its switch (setting a reminder asks for it), so "Enable desktop notifications", which is about Jira's
 *  notifications, needn't be on; turning its category off still silences it. */
export function pushReminder(item: InboxItem) {
  if (pushPermission() !== "granted" || !pushCategoryOn(inbox.pushState(), "reminders")) return;
  void deliver([{ item, note: { ...item, id: item.head } }]);
}

/** The notifications each account's feed held when this tab first fetched it, and every one fetched since. */
const knownBy = new Map<string, Set<string>>();
const PRESENCE_INTERVAL = 15_000;
const presenceKey = (namespace: string) => `lira:inbox-presence:v1:${namespace}`;
const presenceAt = (namespace: string) =>
  readStored(presenceKey(namespace), (value) => typeof value === "number" ? value : 0, 0);

async function reconcileCatchUp(namespace: string) {
  if (!namespace || !navigator.onLine) return;
  const key = presenceKey(namespace);
  const run = async () => {
    const since = presenceAt(namespace);
    const now = Date.now();
    if (since && now - since >= 2 * PRESENCE_INTERVAL) {
      const response = await fetchApi(`/api/inbox/catch-up?since=${since}`, { signal: AbortSignal.timeout(10_000) });
      if (!response.ok) return;
      const payload: unknown = await response.json();
      if (!payload || typeof payload !== "object" || !("count" in payload) || !("through" in payload) ||
        typeof payload.count !== "number" || typeof payload.through !== "number") return;
      const { count, through } = payload;
      if (count > 0) {
        const title = `${count} ${count === 1 ? "update" : "updates"} while you were away`;
        if (inbox.pushState().enabled && pushPermission() === "granted") {
          const tag = `${namespace}:lira-catch-up:${since}`;
          const registration = await ensureNotificationWorker();
          const existing = registration && await registration.getNotifications({ tag });
          if (!existing?.length) {
            await postDesktopNotification(title, {
              body: "Open Inbox to catch up.",
              tag,
              target: new URL(appPath("/inbox"), window.location.origin).href,
            });
          }
        } else {
          showNotification({ text: title, detail: "Open Inbox to catch up." });
        }
        const ack = await fetchApi("/api/inbox/catch-up", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ since, through }),
          keepalive: true,
        });
        if (!ack.ok) return;
      }
    }
    localStorage.setItem(key, JSON.stringify(now));
  };
  if (navigator.locks) await navigator.locks.request(key, run);
  else await run();
}

/** The first fetched feed is the baseline. Later fetches can deliver from any screen or tab. */
export function InboxPushDelivery() {
  const { data, dataUpdatedAt } = useFeed("all");
  const namespace = useStore((state) => state.namespace);
  const ready = dataUpdatedAt > 0;
  useEffect(() => {
    if (pushPermission() === "granted") void ensureNotificationWorker();
  }, []);
  const readyRef = useRef(ready);
  useEffect(() => {
    readyRef.current = ready;
  });
  // The URL a cold click opened carries its target once; taking it marks it consumed for this page.
  const urlPush = useRef<PushTarget | null | undefined>(undefined);
  const takePendingUrlPush = useCallback(() => {
    if (urlPush.current === undefined) urlPush.current = takeUrlPush() ?? null;
    const target = urlPush.current;
    urlPush.current = null;
    return target;
  }, []);
  useEffect(() => {
    // A Service Worker notification clicked with no window on its profile opens that profile's Inbox with the exact
    // target in its URL. Open it once this profile's feed is ready, when the row can be selected.
    if (!readyRef.current) return;
    const target = takePendingUrlPush();
    if (target) openPush(target);
  }, [takePendingUrlPush]);
  useEffect(() => {
    if (!ready) return;
    const target = takePendingUrlPush();
    if (target) return openPush(target);
    // A cross-profile click (or one whose window opened before this profile) lands here, once its feed is ready.
    const item = takePendingPush();
    if (item) openPush(item);
  }, [ready, takePendingUrlPush]);
  useEffect(() => {
    if (!namespace || !ready) return;
    const catchUp = () => void reconcileCatchUp(namespace).catch(() => {});
    catchUp();
    const timer = setInterval(catchUp, PRESENCE_INTERVAL);
    window.addEventListener("online", catchUp);
    return () => {
      clearInterval(timer);
      window.removeEventListener("online", catchUp);
    };
  }, [namespace, ready]);
  useEffect(() => {
    // The feed shown from storage at load isn't Jira's yet.
    if (!dataUpdatedAt) return;
    const items = itemsOf(data),
      namespace = get().namespace,
      known = knownBy.get(namespace);
    const lastSeen = presenceAt(namespace);
    const catchingUp = lastSeen && Date.now() - lastSeen >= 2 * PRESENCE_INTERVAL;
    if (known && !catchingUp && pushPermission() === "granted") {
      const pushes = newPushes(items, {
        settings: inbox.pushState(),
        known,
        local: inbox.localState(),
        priorityInbox: inbox.viewState().priorityInbox,
        me: ME.name,
        now: Date.now(),
      });
      if (pushes.length) void deliver(pushes);
    }
    knownBy.set(namespace, new Set([...(known ?? []), ...noteIds(items)]));
  }, [data, dataUpdatedAt]);
  return null;
}
