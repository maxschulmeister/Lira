import { apiURL } from "../lib/profile";
import { desktopBridge } from "../lib/desktop";
/**
 * The `/api/events` stream, shared by every tab of the browser.
 *
 * A browser parks six HTTP/1.1 connections per host for the whole profile, and an EventSource never gives its connection
 * back. One per tab therefore froze every request once six tabs were open: a seventh tab's own chunks and boot reads queued
 * behind the others' streams and never arrived (p-shell-1). The tab that holds the leader lock owns the one stream and relays
 * its frames over a BroadcastChannel; the others apply them and never open a stream of their own. A browser without either
 * API keeps one stream per tab, as every tab did before.
 */
export type EventHandlers = {
  /** The stream is open, carrying the version of the inbox the server's bell holds. */
  hello: (version: string) => void;
  /** The stream is gone: the tab falls back to its poll until it returns. */
  lost: () => void;
  /** `event: delta`, one mirror change to apply. */
  delta: (data: string) => void;
  /** A bare message: `inbox`, `boards`, `views`, `user-state` or `changed`. */
  message: (data: string) => void;
};
export type EventStream = { want: (wanted: string) => void; close: () => void };

const CHANNEL = "lira:events";
const LOCK = "lira:events";
const HIDDEN = "?hidden=1";
/** A tab that has not announced its want for this long has gone: tabs are killed without a goodbye. */
const PEER_TTL = 10_000;
/** Every tab announces its want, and the leader its lock, at this cadence. */
const BEAT_MS = 2_000;
/** No heartbeat for this long: the leader has gone, so this tab tries for the lock (only one can hold it). */
const LEAD_TTL = 6_000;

type Relay =
  | { kind: "frame"; event: string; data: string }
  | { kind: "lost" }
  | { kind: "lead"; hello?: string }
  | { kind: "want"; id: string; want: string }
  | { kind: "leave"; id: string };

/** The `/api/events` query a browser with these tabs open needs: active while any tab is visible, and every issue a visible
 *  tab shows, since one stream serves them all. */
export function sharedWant(wants: readonly string[]): string | undefined {
  if (!wants.length) return undefined;
  const issues = new Set<string>();
  for (const wanted of wants)
    if (wanted.startsWith("?issue=")) issues.add(decodeURIComponent(wanted.slice("?issue=".length)));
  if (issues.size) return `?issues=${[...issues].map(encodeURIComponent).join(",")}`;
  return wants.some((wanted) => wanted !== HIDDEN) ? "" : HIDDEN;
}

const id = Math.random().toString(36).slice(2);
let handlers: EventHandlers | undefined;
let ourWant = HIDDEN;
let channel: BroadcastChannel | undefined;
let leading = false;
let lastLead = 0;
let heardHello = false;
let lastHello: string | undefined;
let source: EventSource | undefined;
let sourceWant: string | undefined;
let started = false;
let release: (() => void) | undefined;
const peers = new Map<string, { want: string; at: number }>();

/** The app's one stream. `want` says which issue this tab shows (or that it is hidden); `close` leaves the shared stream. */
export function openEventStream(next: EventHandlers): EventStream {
  handlers = next;
  return {
    want(wanted) {
      ourWant = wanted;
      if (!started) start();
      connect();
      beat();
    },
    close() {
      handlers = undefined;
      ourWant = HIDDEN;
      peers.clear();
      channel?.postMessage({ kind: "leave", id } satisfies Relay);
      stop();
      release?.();
    },
  };
}

function start() {
  started = true;
  // The desktop app has one BrowserWindow, so it needs no cross-tab leader or heartbeat.
  if (desktopBridge) return;
  try {
    channel = new BroadcastChannel(CHANNEL);
  } catch {
    channel = undefined;
  }
  // Without either API a tab keeps its own stream, as every tab did before.
  if (!channel || !navigator.locks) {
    channel = undefined;
    return;
  }
  channel.onmessage = ({ data }) => relay(data as Relay);
  window.addEventListener("pagehide", () => channel?.postMessage({ kind: "leave", id } satisfies Relay));
  setInterval(beat, BEAT_MS);
  claim();
}

/** Asks for the leader lock without waiting: a tab that cannot have it follows the one that does. */
function claim() {
  if (leading || !channel || !handlers) return;
  void navigator.locks
    .request(LOCK, { ifAvailable: true }, async (lock) => {
      if (!lock) return;
      leading = true;
      connect();
      beat();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      release = undefined;
      leading = false;
      stop();
    })
    .catch(() => {});
}

function beat() {
  if (!channel) return;
  if (leading) {
    lastLead = Date.now();
    // A tab that closed without a goodbye (killed, crashed) must not keep its issue in the stream's query.
    for (const [peer, held] of peers) if (lastLead - held.at > PEER_TTL) peers.delete(peer);
    channel.postMessage({ kind: "lead", hello: lastHello } satisfies Relay);
    connect();
  } else if (handlers) channel.postMessage({ kind: "want", id, want: ourWant } satisfies Relay);
  // A follower that hears no leader polls on its own and tries the lock now and then: a frozen leader tab keeps the lock, but
  // it must not leave every other tab stale.
  if (!leading && Date.now() - lastLead > LEAD_TTL) {
    lastLead = Date.now();
    if (handlers) apply({ kind: "lost" });
    claim();
  }
}

function relay(message: Relay) {
  switch (message.kind) {
    case "frame":
    case "lost":
      return apply(message);
    case "lead":
      lastLead = Date.now();
      // A tab that joins after the leader's own hello still learns the bell's version, once.
      if (message.hello !== undefined && !heardHello) {
        heardHello = true;
        handlers?.hello(message.hello);
      }
      return;
    case "want":
      if (!leading) return;
      peers.set(message.id, { want: message.want, at: Date.now() });
      return connect();
    case "leave":
      if (!leading) return;
      peers.delete(message.id);
      return connect();
  }
}

/** The stream this tab owns: the whole browser's while it leads, its own one otherwise. Reopened only when its query changes. */
function connect() {
  const wanted = !channel ? (handlers ? ourWant : undefined)
    : !leading ? undefined
    : sharedWant([...(handlers ? [ourWant] : []), ...[...peers.values()].map((peer) => peer.want)]);
  if (wanted === sourceWant) return;
  stop();
  sourceWant = wanted;
  if (wanted === undefined) return;
  const opened = new EventSource(apiURL(`/api/events${wanted}`));
  source = opened;
  opened.addEventListener("hello", (event) =>
    deliver({ kind: "frame", event: "hello", data: String((event as MessageEvent).data) }));
  opened.addEventListener("delta", (event) =>
    deliver({ kind: "frame", event: "delta", data: String((event as MessageEvent).data) }));
  opened.onmessage = ({ data }) => deliver({ kind: "frame", event: "message", data: String(data) });
  opened.onerror = () => deliver({ kind: "lost" });
}

function stop() {
  source?.close();
  source = undefined;
  sourceWant = undefined;
  lastHello = undefined;
}

/** The leader's frames go to every tab and to its own; a tab keeping its own stream reads them straight. */
function deliver(frame: Relay) {
  if (leading) channel?.postMessage(frame);
  apply(frame);
}

function apply(message: Relay) {
  if (message.kind === "frame") {
    if (message.event === "hello") {
      heardHello = true;
      lastHello = message.data;
      handlers?.hello(message.data);
    } else if (message.event === "delta") handlers?.delta(message.data);
    else handlers?.message(message.data);
  } else if (message.kind === "lost") {
    heardHello = false;
    handlers?.lost();
  }
}
