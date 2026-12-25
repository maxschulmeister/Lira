import { LOGO_BLUES, LOGO_MARK, LOGO_TILE } from "../../components/lira-logo";

/**
 * Switches the browser tab favicon to show an unread indicator dot when the inbox has unread notifications,
 * and restores the original `<link rel="icon">` tags when the count reaches zero.
 */

/** The favicon (assets/logo/favicon.svg) with a red dot over its top right corner; the mask cuts a gap around the dot, so it reads
 *  on the blue tile. */
const UNREAD_FAVICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="100 100 824 824">' +
  `<linearGradient id="t" x1="100" y1="512" x2="924" y2="512" gradientUnits="userSpaceOnUse"><stop stop-color="${LOGO_BLUES[0]}"/><stop offset="1" stop-color="${LOGO_BLUES[1]}"/></linearGradient>` +
  '<mask id="g" maskUnits="userSpaceOnUse" x="100" y="100" width="824" height="824"><path fill="#fff" d="M100 100H924V924H100Z"/><circle cx="774" cy="250" r="198"/></mask>' +
  '<g mask="url(#g)">' +
  `<path fill="url(#t)" d="${LOGO_TILE}"/>` +
  `<path fill="#fff" d="${LOGO_MARK}"/>` +
  "</g>" +
  '<circle fill="#EF4444" cx="774" cy="250" r="150"/>' +
  "</svg>";

export const UNREAD_FAVICON_HREF = `data:image/svg+xml,${encodeURIComponent(UNREAD_FAVICON_SVG)}`;

const UNREAD_ATTR = "data-unread-favicon";

type IconState = {
  originals: HTMLLinkElement[];
  badged: boolean | undefined;
};

const stateByDoc = new WeakMap<Document, IconState>();

function iconState(doc: Document): IconState {
  let state = stateByDoc.get(doc);
  if (!state) {
    const originals = [...doc.head.querySelectorAll<HTMLLinkElement>('link[rel="icon"]')].filter(
      (link) => !link.hasAttribute(UNREAD_ATTR),
    );
    state = { originals, badged: undefined };
    stateByDoc.set(doc, state);
  }
  return state;
}

/** Updates `<head>` icon links to reflect whether the inbox has unread notifications. */
export function syncFavicon(hasUnread: boolean, doc: Document | undefined = globalThis.document) {
  if (!doc?.head) return;
  const state = iconState(doc);
  if (state.badged === hasUnread) return;
  state.badged = hasUnread;

  if (hasUnread) {
    for (const link of state.originals) link.remove();
    const existing = doc.head.querySelector<HTMLLinkElement>(`link[${UNREAD_ATTR}]`);
    if (existing) {
      existing.href = UNREAD_FAVICON_HREF;
      return;
    }
    const link = doc.createElement("link");
    link.rel = "icon";
    link.type = "image/svg+xml";
    link.href = UNREAD_FAVICON_HREF;
    link.setAttribute(UNREAD_ATTR, "");
    doc.head.appendChild(link);
    return;
  }

  for (const link of doc.head.querySelectorAll(`link[${UNREAD_ATTR}]`)) link.remove();
  for (const link of state.originals) {
    if (!link.isConnected) doc.head.appendChild(link);
  }
}
