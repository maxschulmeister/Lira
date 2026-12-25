/**
 * Switches the browser tab favicon to show an unread indicator dot when the inbox has unread notifications,
 * and restores the original `<link rel="icon">` tags when the count reaches zero.
 */

/** The favicon (assets/logo/favicon.svg) with a red dot over its top right corner; the mask cuts a gap around the dot, so it reads
 *  on the blue tile. */
const UNREAD_FAVICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="100 100 824 824">' +
  '<linearGradient id="t" x1="100" y1="512" x2="924" y2="512" gradientUnits="userSpaceOnUse"><stop stop-color="#0065FF"/><stop offset="1" stop-color="#0052CC"/></linearGradient>' +
  '<mask id="g" maskUnits="userSpaceOnUse" x="100" y="100" width="824" height="824"><path fill="#fff" d="M100 100H924V924H100Z"/><circle cx="774" cy="250" r="198"/></mask>' +
  '<g mask="url(#g)">' +
  '<path fill="url(#t)" d="M100 396.4C100 332.81 100 301.014 106.3 274.774C126.315 191.407 191.407 126.315 274.774 106.3C301.014 100 332.81 100 396.4 100H627.6C691.19 100 722.986 100 749.226 106.3C832.594 126.315 897.685 191.407 917.7 274.774C924 301.014 924 332.81 924 396.4V627.6C924 691.19 924 722.986 917.7 749.226C897.685 832.594 832.594 897.685 749.226 917.7C722.986 924 691.19 924 627.6 924H396.4C332.81 924 301.014 924 274.774 917.7C191.407 897.685 126.315 832.594 106.3 749.226C100 722.986 100 691.19 100 627.6V396.4Z"/>' +
  '<path fill="#fff" d="M545 782.018C534.183 783.326 523.17 784 512 784C507.979 784 503.978 783.911 500 783.738V540C500 531.163 492.837 524 484 524H240.261C240.088 520.022 240 516.021 240 512C240 500.83 240.674 489.817 241.982 479H545V782.018ZM455 778.016C439.468 774.704 424.426 770.066 410 764.227V630C410 621.163 402.837 614 394 614H259.772C253.933 599.574 249.295 584.532 245.983 569H455V778.016ZM512 240C662.221 240 784 361.779 784 512C784 635.112 702.208 739.121 590 772.65V450C590 441.163 582.837 434 574 434H251.35C284.879 321.792 388.888 240 512 240ZM365 659V740.894C332.193 719.78 304.219 691.807 283.105 659H365Z"/>' +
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
