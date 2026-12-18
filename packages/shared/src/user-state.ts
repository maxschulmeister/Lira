export const USER_STATE_KEYS = [
  "board-display", "board-defaults", "favorites", "automations", "home-view", "spaces-order", "views-order", "send-comment", "week-start", "emoticons",
] as const;
export type UserStateKey = (typeof USER_STATE_KEYS)[number];
export type UserState = Partial<Record<UserStateKey, unknown>>;

export function parseUserState(raw: unknown): UserState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return Object.fromEntries(USER_STATE_KEYS.filter((key) => Object.hasOwn(raw, key)).map((key) => [key, Reflect.get(raw, key)]));
}
