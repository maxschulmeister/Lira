import { PUSH_CATEGORIES, pushCategoryOn } from "@lira/shared/inbox-push";
import { inbox, usePush, useView } from "./inbox";
import {
  disableDesktopNotifications,
  enableDesktopNotifications,
  pushPermission,
  sendTestDesktopNotification,
} from "./desktop-notifications";

/** Both notification surfaces edit the same browser-local push settings. */
export function useNotificationOptions() {
  const push = usePush();
  const priority = useView().priorityInbox;
  const enabled = push.enabled && pushPermission() === "granted";
  return {
    enabled,
    sendTest: () => void sendTestDesktopNotification(),
    desktop: [
      {
        label: "Enable desktop notifications",
        value: enabled,
        onChange: () => void (enabled ? disableDesktopNotifications() : enableDesktopNotifications()),
      },
      ...(priority ? [{
        label: "Only deliver priority notifications",
        value: push.onlyPriority,
        onChange: () => inbox.changePush({ onlyPriority: !push.onlyPriority }),
      }] : []),
    ],
    categories: PUSH_CATEGORIES.map(([category, label]) => ({
      label,
      value: pushCategoryOn(push, category),
      onChange: () => inbox.changePush({
        categories: { ...push.categories, [category]: !pushCategoryOn(push, category) },
      }),
    })),
  };
}
