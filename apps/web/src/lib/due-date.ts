/** Linear's issue due-date dialog (`r3t`): `cfn` opens it through DialogPresenter at `uo.widths.medium`. */
export const DUE_DIALOG = { WIDTH: 562 } as const;

export function dateOnly(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}
/** The one short date the app shows for due dates and reminders: "Nov 9", with the year only when it isn't this year. */
/** Linear's Due date presets, with their short date. */
export function duePresets(reference = new Date()) {
  const day = (days: number) => {
    const date = new Date(reference);
    date.setDate(date.getDate() + days);
    return date;
  };
  return (
    [
      // Linear's preset keywords (`gfn`): "tom", "end this week", "one week".
      ["Tomorrow", day(1), "tom"],
      ["End of this week", day((5 - reference.getDay() + 7) % 7), "end this week"],
      ["In one week", day(7), "one week"],
    ] as const
  ).map(([name, date, keywords]) => ({
    name,
    keywords,
    due: dateOnly(date),
    label: shortDate(dateOnly(date), reference),
  }));
}
const SHORT = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" }),
  SHORT_YEAR = new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
/** Linear's short date: "Nov 8" this year, "Nov 8, 2025" otherwise. A date-only value stays on the local calendar.
 * `relative` (due date properties) reads Yesterday, Today or Tomorrow for those days, as Linear does (R2-issue-fields-D7). */
export function shortDate(value: string, now = new Date(), relative = false): string {
  const date = new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00` : value);
  if (Number.isNaN(date.getTime())) return value;
  if (relative) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate()),
      days = Math.round((date.getTime() - day.getTime()) / 86_400_000);
    const name = { [-1]: "Yesterday", 0: "Today", 1: "Tomorrow" }[days];
    if (name && date.getHours() === 0) return name;
  }
  return (date.getFullYear() === now.getFullYear() ? SHORT : SHORT_YEAR).format(date);
}

/** A list row's date, short enough for its 42px column: "Nov 8" this year, "Nov '25" otherwise. */
export function compactDate(value: string, now = new Date()): string {
  const date = new Date(value);
  return date.getFullYear() === now.getFullYear()
    ? shortDate(value, now)
    : `${SHORT_MONTH.format(date)} '${String(date.getFullYear() % 100).padStart(2, "0")}`;
}

/** English ordinal suffix of a day of the month: 1st, 2nd, 3rd, 4th, 11th–13th, 21st, 22nd, 23rd, 31st. */
const ordinal = (day: number) =>
  `${day}${day % 100 >= 11 && day % 100 <= 13 ? "th" : ({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[day % 10] ?? "th"}`;
/** Linear's day-resolution date (startup-entry `wu.format` → `fi`, date-fns "MMM do"): "Aug 1st" in this year and, with
 *  `shortYear` as the project card passes it (`kA`'s Target date), "Aug 1st, '25" otherwise. A date-only value stays on the local
 *  calendar. */
export function ordinalDate(value: string, now = new Date()): string {
  const date = new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00` : value);
  if (Number.isNaN(date.getTime())) return value;
  const day = `${SHORT_MONTH.format(date)} ${ordinal(date.getDate())}`;
  return date.getFullYear() === now.getFullYear() ? day : `${day}, '${String(date.getFullYear() % 100).padStart(2, "0")}`;
}
const SHORT_MONTH = new Intl.DateTimeFormat("en-US", { month: "short" });

export type DueQualifier = "none" | "due" | "dueSoon" | "dueToday" | "overdue";
const midnight = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
/** Linear's `qualifierForDueDate` (startup-entry bundle): days from today (or from the day a done issue was resolved)
 *  to the due date. A done issue is overdue only when it was resolved after its due day; an open one is due soon within
 *  a week, due today on the day and overdue after it. */
export function dueQualifier(due: string | null | undefined, now = new Date(), resolved?: string | null): DueQualifier {
  if (!due) return "none";
  const date = new Date(/^\d{4}-\d{2}-\d{2}$/.test(due) ? `${due}T00:00:00` : due);
  if (Number.isNaN(date.getTime())) return "none";
  const done = resolved ? new Date(resolved) : undefined;
  const days = Math.round((midnight(date) - midnight(done ?? now)) / 86_400_000);
  if (done) return days >= 0 ? "none" : "overdue";
  return days > 7 ? "due" : days > 0 ? "dueSoon" : days === 0 ? "dueToday" : "overdue";
}

/** Linear's inbox row due label (`KZn` in startup-root): "Overdue" once the day is past, "Due today" on it, a day
 *  count inside the next week ("1 day", "3 days"), and the short date beyond it. */
export function dueLabel(due: string | null | undefined, now = new Date()): string | null {
  const qualifier = dueQualifier(due, now);
  if (qualifier === "none") return null;
  if (qualifier === "overdue") return "Overdue";
  if (qualifier === "dueToday") return "Due today";
  if (qualifier === "due") return shortDate(due!, now);
  const date = new Date(/^\d{4}-\d{2}-\d{2}$/.test(due!) ? `${due}T00:00:00` : due!);
  const days = Math.round((midnight(date) - midnight(now)) / 86_400_000);
  return days === 1 ? "1 day" : `${days} days`;
}
