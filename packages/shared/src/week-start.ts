export type WeekStart = "sun" | "mon" | "tue" | "wed" | "thu" | "fri" | "sat";
export const WEEK_START_DEFAULT = undefined;
export const WEEK_START_LABEL = { name: "First day of the week", description: "Used for date pickers" } as const;
export const WEEK_START_OPTIONS = [
  { value: "sun", name: "Sunday" }, { value: "mon", name: "Monday" },
  { value: "tue", name: "Tuesday" }, { value: "wed", name: "Wednesday" },
  { value: "thu", name: "Thursday" }, { value: "fri", name: "Friday" },
  { value: "sat", name: "Saturday" },
] as const satisfies readonly { value: WeekStart; name: string }[];
export function parseWeekStart(raw: unknown): WeekStart | undefined {
  return WEEK_START_OPTIONS.find((option) => option.value === raw)?.value;
}
export function localeWeekStart(language: string): WeekStart {
  try {
    const locale = new Intl.Locale(language) as Intl.Locale & {
      getWeekInfo?: () => { firstDay: number };
      weekInfo?: { firstDay: number };
    };
    const firstDay = (locale.getWeekInfo?.() ?? locale.weekInfo)?.firstDay ?? 7;
    return WEEK_START_OPTIONS[firstDay % 7]?.value ?? "sun";
  } catch {
    return "sun";
  }
}
