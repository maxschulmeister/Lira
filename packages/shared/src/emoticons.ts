export const EMOTICONS_DEFAULT = true;
export const EMOTICONS_LABEL = {
  name: "Convert text emoticons into emojis",
  description: "Strings like :) will be converted to 🙂",
} as const;
export function parseEmoticons(raw: unknown): boolean {
  return typeof raw === "boolean" ? raw : EMOTICONS_DEFAULT;
}
