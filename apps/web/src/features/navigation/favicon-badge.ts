/**
 * Switches the browser tab favicon to show an unread indicator dot when the inbox has unread notifications,
 * and restores the original `<link rel="icon">` tags when the count reaches zero.
 */

const UNREAD_FAVICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">' +
  "<style>.i{fill:#141417}.a{fill:#5B60E0}.d{fill:#EF4444}@media (prefers-color-scheme:dark){.i{fill:#EDEDF0}.a{fill:#8B8FF8}.d{fill:#FF5555}}</style>" +
  '<mask id="m"><path fill="#fff" d="M0 0h16v16H0z"/><circle cx="12.5" cy="3.5" r="4.3"/></mask>' +
  '<path class="i" mask="url(#m)" d="M1.292 6A7 7 0 1 1 10 14.708V6.4A0.4 0.4 0 0 0 9.6 6Z"/>' +
  '<path class="a" d="M1.072 7H9V14.928A7 7 0 0 1 8 15V8.4A0.4 0.4 0 0 0 7.6 8H1A7 7 0 0 1 1.072 7ZM1.072 9H7V14.928A7 7 0 0 1 6 14.708V10.4A0.4 0.4 0 0 0 5.6 10H1.292A7 7 0 0 1 1.072 9ZM1.675 11H5V14.325A7 7 0 0 1 1.675 11Z"/>' +
  '<circle class="d" cx="12.5" cy="3.5" r="3.3"/>' +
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
