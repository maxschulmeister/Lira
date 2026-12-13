import { type Issue } from "@lira/shared/issue-model";
import { hasConfirmation } from "../../state/app-notifications";
import { toasts } from "../../components/toast-queue";
import { useSyncExternalStore } from "react";
import { IconButton } from "../../components/button";
import { FutureTimeStep } from "./future-time-step";
/* oxlint-disable react/purity -- Display current elapsed time and retain a session reference time on mount. */
import { useEffect, useState } from "react";
import { nextReminder, reminderDistance } from "./reminder-display";
import { deliverReminder } from "./reminder-delivery";
import { armReminder } from "./reminder-timer";
import { TIME_PLACEHOLDER, TimeOptionRows } from "../time-options/time-option-rows";
import { ActionMenu, type ActionEntry } from "../../components/action-menu";
import { Icon } from "../../components/icons";
import { Menu } from "../../components/menu";
import { MenuSurface } from "../../components/menu-surface";
import { CommandMenu, CommandTarget, useCommandTarget } from "../../components/command-menu";
import { set, useStore } from "../../state/store";
import { actions } from "../../state/issue-actions";
import { ui } from "../navigation/app-navigation";
import { kept, useCommand } from "../navigation/commands";

/** Linear's one "Remind me" menu, for an issue or a document: a typed time ("4 pm", "in 2 days"), a preset, or a custom date
 *  and time, from the time rows every time menu shares (Linear's `_F`). `onPick` gets a future ISO time; the menu then closes. */
export function ReminderMenu({
  anchor,
  anchorId,
  startCustom = false,
  onPick,
  close,
}: {
  anchor?: HTMLElement | null;
  anchorId?: string;
  startCustom?: boolean;
  onPick: (at: string) => void;
  close: () => void;
}) {
  const [custom, setCustom] = useState(startCustom);
  const [query, setQuery] = useState("");
  const choose = (at: string) => {
    if (Date.parse(at) <= Date.now()) {
      set({ perf: "Choose a future reminder time" });
      return;
    }
    onPick(at);
    close();
  };
  // A shortcut on an issue (Shift+H) opens Linear's command menu on it, whose keyboard placeholder is "Remind me at…" (Iq's
  // subActionPlaceholder); a document's menu stays beside its anchor.
  const target = useCommandTarget();
  const menu = (
    <Menu filter="none" search={query} onSearchChange={setQuery} width={target ? "auto" : 320}>
      <Menu.Input
        autoFocus
        aria-label="Reminder time"
        placeholder={target ? "Remind me at…" : TIME_PLACEHOLDER}
      />
      <Menu.List>
        <TimeOptionRows query={query} onPick={choose} onCustom={() => setCustom(true)} />
      </Menu.List>
    </Menu>
  );
  const body = custom ? (
    <FutureTimeStep
      label="Custom reminder"
      inputLabel="Custom reminder time"
      submitLabel="Set reminder"
      errorMessage="Choose a future reminder time"
      onPick={choose}
      onBack={() => setCustom(false)}
    />
  ) : (
    menu
  );
  return target ? (
    <CommandMenu label="Remind me" issue={target} close={close}>
      {body}
    </CommandMenu>
  ) : (
    <MenuSurface label="Remind me" anchorId={anchorId} anchor={anchor} close={close} fit>
      {body}
    </MenuSurface>
  );
}
/** An options menu's "Remind me" submenu: the time rows under Linear's placeholder, never listed in the root search (its
 *  subActionsHoisting is off). `pick` runs on a chosen time; `custom` opens the ReminderMenu's custom step. */
export const reminderSubmenu = (
  pick: (at: string) => void,
  custom: () => void,
): Pick<ActionEntry, "placeholder" | "hoistFrom" | "rows"> => ({
  placeholder: TIME_PLACEHOLDER,
  hoistFrom: Infinity,
  rows: (query) => <TimeOptionRows query={query} onPick={pick} onCustom={custom} />,
});
/** The issue's reminder menu (overlay "reminder"): Linear's command menu on the issue (Shift+H, CORE-8); Issue options › Remind me ›
 *  Custom… opens it at the custom step, under Issue options. */
export function ReminderPicker({ issue }: { issue: Issue }) {
  const [custom, setCustom] = useState(
    () => kept("issue-options-start") === "reminder",
  );
  useCommand("issue-options-start", (start) => {
    if (start !== "reminder") return;
    setCustom(true);
    return true;
  });
  const menu = (
    <ReminderMenu
      key={String(custom)}
      anchorId="issue-options"
      startCustom={custom}
      onPick={(at) => actions.remind(issue.key, at)}
      close={() => {
        ui.send({ type: "overlay.close" });
        requestAnimationFrame(() =>
          (
            document.querySelector<HTMLElement>(
              '[aria-label^="Reminder scheduled"]',
            ) ?? document.getElementById("issue-options")
          )?.focus(),
        );
      }}
    />
  );
  // Issue options › Remind me › Custom… opens the custom step under Issue options; Shift+H opens the command menu on the issue.
  return custom ? menu : <CommandTarget issue={issue}>{menu}</CommandTarget>;
}
export function ReminderControl({ issue }: { issue: Issue }) {
  const clock = useStore((s) => s.clock);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  if (!issue.reminder || issue.reminder.delivered) return null;
  const label = `Reminder scheduled ${reminderDistance(issue.reminder.at, Math.max(clock, Date.now()))}`;
  return (
    <>
      <IconButton
        label={label}
        onClick={(e) => setAnchor(e.currentTarget)}
        variant="borderless"
        size="medium"
      >
        <Icon name="clock" size={15} />
      </IconButton>
      {/* An action menu takes focus, so Esc closes it and not the issue (R2-issue-fields-D4). */}
      {anchor && (
        <ActionMenu
          label="Reminder options"
          anchor={anchor}
          close={() => {
            setAnchor(null);
            anchor.focus();
          }}
          entries={[
            {
              name: "Reschedule reminder",
              run: () => ui.send({ type: "overlay.open", overlay: "reminder" }),
            },
            {
              name: "Cancel reminder",
              run: () => {
                actions.remind(issue.key, null);
                requestAnimationFrame(() =>
                  document.getElementById("issue-options")?.focus(),
                );
              },
            },
          ]}
        />
      )}
    </>
  );
}

/** A single nearest-deadline timer, including overdue reminders restored after a reload. It fires at the reminder's own
 *  due moment, not at the next tick of the minute clock, and re-arms only when the next reminder changes or the tab wakes. */
export function ReminderDelivery() {
  const next = useStore((s) => nextReminder(s.issues)),
    toast = useSyncExternalStore(toasts.subscribe, hasConfirmation, hasConfirmation),
    canEdit = useStore((s) => s.canEdit),
    clock = useStore((s) => s.clock);
  useEffect(() => {
    if (toast || !canEdit || !next) return;
    const [at = "", key = "", doc] = next.split("\n");
    const reminder = armReminder(at, () => deliverReminder(key, doc || undefined));
    // A tab the browser throttled fires its timer late; delivering at the moment the tab is looked at again is as exact as
    // a page can be.
    const wake = () => {
      if (globalThis.document?.visibilityState === "visible") reminder.check();
    };
    globalThis.document?.addEventListener("visibilitychange", wake);
    return () => {
      reminder.cancel();
      globalThis.document?.removeEventListener("visibilitychange", wake);
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Clock changes reschedule reminders after the tab wakes.
  }, [next, toast, canEdit, clock]);
  return null;
}
