/**
 * Linear's "Send comments on…" preference (`X3.general.sendCommentOn` in startup-entry.Dt5YDWdY.js), stored as
 * `submitKeyPreference` on the user's settings. It chooses which key press submits a comment: Enter, or Command/Control
 * + Enter. Linear defaults to Enter; Lira keeps Command/Control + Enter as the default so the existing ⌘↵ behavior
 * is preserved until changed (the same rule home-view.ts follows for "Default home view").
 */
export type SendCommentOn = "enter" | "cmd-enter";

export const SEND_COMMENT_ON_DEFAULT: SendCommentOn = "cmd-enter";

export const SEND_COMMENT_ON_LABEL = {
  name: "Send comments on…",
  description: "Choose which key press is used to submit comments",
} as const;

/** Linear's option order (`CmdEnter`, then `Enter`). */
export const SEND_COMMENT_ON_OPTIONS = [
  { value: "cmd-enter", name: "Command or Control + Enter" },
  { value: "enter", name: "Enter" },
] as const satisfies readonly { value: SendCommentOn; name: string }[];

/** Parses a stored preference; unknown or missing input reads as the default. */
export function parseSendCommentOn(raw: unknown): SendCommentOn {
  return raw === "enter" || raw === "cmd-enter" ? raw : SEND_COMMENT_ON_DEFAULT;
}

/** Whether Enter (rather than ⌘/Ctrl+Enter) submits a comment under `pref`. */
export const submitsOnEnter = (pref: SendCommentOn) => pref === "enter";
