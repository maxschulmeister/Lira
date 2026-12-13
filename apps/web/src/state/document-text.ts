import { adfToText as text } from "@lira/shared/document";
import { smartLink } from "@lira/shared/smart-link";
import { get } from "./store";
import { cachedSmartLinkDetails } from "./smart-link-details";

/** Resolve text from the same mirror and cached reads as the rendered chip, without fetching. */
export const adfToText = (node: unknown): string => text(node, (url) => {
  const link = smartLink(url);
  const issue = link?.kind === "issue" && link.site === get().site ? get().issues.get(link.key) : undefined;
  return issue ? { title: issue.summary } : cachedSmartLinkDetails(url) ?? undefined;
});
