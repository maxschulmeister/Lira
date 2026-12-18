import { Suspense, useState } from "react";
import type { WeekStart } from "@lira/shared/week-start";
import { Button as AriaButton, Dialog as AriaDialog, DialogTrigger, Popover } from "react-aria-components";
import { Button } from "./button";
import { loadable } from "../lib/loadable";
import { lazyLoadable } from "../lib/lazy-loadable";
import { Icon } from "./icons";
import { MENU_POPUP, useElevation } from "./menu-surface";
import { Text } from "./text";
import { SELECT } from "./select";

const LazyCalendar = lazyLoadable(
  loadable("calendar", () => import("./calendar")),
  (m) => m.Calendar,
);

/** "2026-12-10T14:30" (a `datetime-local` value) split into its date and its time of day. */
const parts = (value: string) => ({ date: value.slice(0, 10), time: value.slice(11, 16) });
const pad = (n: number) => String(n).padStart(2, "0");
const nowTime = () => {
  const now = new Date();
  return `${pad(now.getHours())}:${pad(now.getMinutes())}`;
};

/** "Dec 10, 2026", as Linear names a project's dates. */
export function pickerDate(value: string) {
  return new Date(`${parts(value).date}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

/**
 * Linear's date property picker (a project's start and target date): a trigger in the Select's look showing the date, over a
 * 271px popover with the field's name and one month. Picking a day keeps the value's time of day (a new value takes the time now)
 * and closes the popover, focus back on the trigger. Escape closes only the popover (focus-dom.ts lets a `date-picker` surface
 * close itself). `value` and `onChange` are local `datetime-local` strings ("2026-12-10T14:30"), "" for none.
 */
export function DatePicker({
  id,
  label,
  value,
  onChange,
  required = false,
  placeholder = "Set date",
  firstDayOfWeek,
}: {
  id?: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  /** Without it, the popover offers Remove date. */
  required?: boolean;
  placeholder?: string;
  firstDayOfWeek?: WeekStart;
}) {
  const [open, setOpen] = useState(false);
  const elevation = useElevation("raised");
  const name = value ? `${label}: ${pickerDate(value)}` : `${label}: ${placeholder}`;
  const pick = (next: string) => {
    onChange(next);
    setOpen(false);
  };
  return (
    <DialogTrigger isOpen={open} onOpenChange={setOpen}>
      <AriaButton id={id} aria-label={name} data-size="default" className="ui-select ui-date-picker w-full">
        <span aria-hidden className="ui-select-icon">
          <Icon name="calendar" />
        </span>
        <span className="ui-select-value" data-placeholder={value ? undefined : ""}>
          {value ? pickerDate(value) : placeholder}
        </span>
      </AriaButton>
      <Popover
        placement="bottom start"
        offset={SELECT.OFFSET}
        containerPadding={SELECT.EDGE}
        {...elevation.props}
        data-surface="date-picker"
        className={`${MENU_POPUP} z-50 outline-none`}
      >
        <AriaDialog aria-label={label} className="ui-date-picker-popup outline-none">
          <div className="ui-date-picker-head">
            <Text variant="miniPlus" color="muted">{label}</Text>
            {value && !required && (
              <Button variant="borderless" size="small" onClick={() => pick("")}>Remove date</Button>
            )}
          </div>
          <Suspense fallback={null}>
            <LazyCalendar
              label={label}
              months={1}
              autoFocus
              firstDayOfWeek={firstDayOfWeek}
              value={value ? parts(value).date : null}
              onChange={(date) => pick(`${date}T${value ? parts(value).time : nowTime()}`)}
            />
          </Suspense>
        </AriaDialog>
      </Popover>
    </DialogTrigger>
  );
}
