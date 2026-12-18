import { fetchApi } from "../lib/profile";
import { decodeStored, readStorage } from "../lib/browser-storage";
import { parseUserState, USER_STATE_KEYS, type UserStateKey } from "@lira/shared/user-state";

const storageKeys = (ns: string): Record<UserStateKey, string> => ({
  "board-display": `lira:views:v1:${ns}`,
  "board-defaults": `lira:defaults:v1:${ns}`,
  favorites: `lira:favorites:v1:${ns}`,
  automations: `lira:automations:v1:${ns}`,
  "home-view": `lira:home-view:v1:${ns}`,
  "spaces-order": `lira:sidebar-order:v1:${ns}:spaces`,
  "views-order": `lira:sidebar-order:v1:${ns}:views`,
  emoticons: `lira:emoticons:v1:${ns}`,
  "week-start": `lira:week-start:v1:${ns}`,
  "send-comment": `lira:send-comment:v1:${ns}`,
});
const pendingKey = (ns: string, key: UserStateKey) => `lira:user-state-pending:v1:${ns}:${key}`;
type Pending = { id: string; value: unknown };
const readPending = (raw: unknown): Pending | null =>
  raw && typeof raw === "object" && "id" in raw && typeof raw.id === "string" && "value" in raw
    ? { id: raw.id, value: raw.value }
    : null;
let account = "";
let refreshing: Promise<void> | undefined;
let again = false;
const imported = new Set<string>();
let changed: (keys: UserStateKey[]) => void = () => {};
const listeners = new Map<string, Set<() => void>>();

function notifyStorageKey(storageKey: string) {
  const subs = listeners.get(storageKey);
  if (!subs) return;
  for (const fn of subs) fn();
}

export function scopeSharedPreferences(namespace: string) {
  account = namespace;
}

export function onSharedPreferencesChange(fn: typeof changed) {
  changed = fn;
}

/** Subscribes to server-applied updates for a shared storage key without synthetic StorageEvents. */
export function subscribeSharedStorageKey(storageKey: string, fn: () => void): () => void {
  let subs = listeners.get(storageKey);
  if (!subs) {
    subs = new Set();
    listeners.set(storageKey, subs);
  }
  subs.add(fn);
  return () => {
    subs.delete(fn);
    if (subs.size === 0) listeners.delete(storageKey);
  };
}

/** Single write owner for shared preferences: updates the local first-paint cache, journals the edit, and syncs to user.db. */
export function writeSharedPreference(key: UserStateKey, value: unknown) {
  if (!account || typeof window === "undefined" || value === undefined) return;
  const storageKey = storageKeys(account)[key];
  const serialized = JSON.stringify(value);
  if (readStorage(storageKey) !== serialized) {
    try {
      localStorage.setItem(pendingKey(account, key), JSON.stringify({ id: crypto.randomUUID(), value }));
    } catch {
      // Keep the local first-paint cache write even if the pending journal fails.
    }
    localStorage.setItem(storageKey, serialized);
    void refreshSharedPreferences();
  } else {
    localStorage.setItem(storageKey, serialized);
  }
}

/** Writes through the shared-preference owner when `storageKey` is a shared key; returns true if handled. */
export function writeSharedStorageKey(storageKey: string, value: unknown): boolean {
  if (!account || typeof window === "undefined" || value === undefined) return false;
  const keys = storageKeys(account);
  const key = USER_STATE_KEYS.find((candidate) => keys[candidate] === storageKey);
  if (!key) return false;
  writeSharedPreference(key, value);
  return true;
}

/** How long a tab waits for the user-state lock before skipping this refresh. A tab can hold it while its own request is
 *  parked behind a dead connection, and the boot awaits this refresh (app-load.ts), so an unbounded wait is a splash that
 *  never ends (p-palette-1, qa-list-4). The next refresh (focus, online, poll, SSE) catches up. */
const LOCK_WAIT_MS = 3000;

/** Runs `run` under `name` unless another tab holds it for longer than `LOCK_WAIT_MS`; then it is skipped, not queued forever. */
async function withLock(name: string, run: () => Promise<void>) {
  if (!navigator.locks) return run();
  let abandoned = false;
  const wait = new Promise<void>((resolve) =>
    setTimeout(() => {
      abandoned = true;
      resolve();
    }, LOCK_WAIT_MS));
  await Promise.race([navigator.locks.request(name, () => (abandoned ? undefined : run())), wait]);
}

/** Hydrates shared preferences from `/api/boot`'s snapshot without an extra `/api/user-state` round-trip.
 *  If local pending edits exist or local-only keys haven't been imported yet, syncs in the background. */
export function hydrateSharedPreferences(snapshot: unknown) {
  if (!account || typeof window === "undefined" || snapshot === undefined) return;
  const ns = account;
  const keys = storageKeys(ns);
  const state = parseUserState(snapshot);
  let hasPending = false;
  let hasLocalOnly = false;
  const applied: UserStateKey[] = [];
  for (const key of USER_STATE_KEYS) {
    if (readStorage(pendingKey(ns, key)) !== null) {
      hasPending = true;
      continue;
    }
    if (Object.hasOwn(state, key)) {
      const oldValue = readStorage(keys[key]);
      const newValue = JSON.stringify(state[key]);
      if (oldValue !== newValue) {
        localStorage.setItem(keys[key], newValue);
        notifyStorageKey(keys[key]);
        applied.push(key);
      }
    } else if (readStorage(keys[key]) !== null) {
      hasLocalOnly = true;
    }
  }
  if (applied.length) changed(applied);
  if (!hasPending && !hasLocalOnly) imported.add(ns);
  else void refreshSharedPreferences();
}

export function refreshSharedPreferences(): Promise<void> {
  if (!account || typeof window === "undefined") return Promise.resolve();
  if (refreshing) {
    again = true;
    return refreshing;
  }
  const ns = account;
  const run = async () => {
    const keys = storageKeys(ns);
    const journal = USER_STATE_KEYS.flatMap((key) => {
      const raw = readStorage(pendingKey(ns, key));
      const pending = decodeStored(raw, readPending, null);
      return pending ? [{ key, raw, pending }] : [];
    });
    const write = journal.length > 0 || !imported.has(ns);
    const initial = write ? Object.fromEntries(USER_STATE_KEYS.flatMap((key) => {
      const raw = readStorage(keys[key]);
      return decodeStored<[UserStateKey, unknown][]>(raw, (value) => [[key, value]], []);
    })) : undefined;
    const response = await fetchApi("/api/user-state", write ? {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ initial, edits: Object.fromEntries(journal.map(({ key, pending }) => [key, pending])) }),
      signal: AbortSignal.timeout(2500),
    } : { signal: AbortSignal.timeout(2500) });
    if (!response.ok || !response.headers.get("content-type")?.includes("application/json") || account !== ns) return;
    const body: unknown = await response.json();
    if (account !== ns) return;
    const state = parseUserState(body);
    imported.add(ns);
    for (const { key, raw } of journal)
      if (readStorage(pendingKey(ns, key)) === raw) localStorage.removeItem(pendingKey(ns, key));
    const applied: UserStateKey[] = [];
    for (const key of USER_STATE_KEYS) {
      if (!Object.hasOwn(state, key) || readStorage(pendingKey(ns, key)) !== null) continue;
      const oldValue = readStorage(keys[key]);
      const newValue = JSON.stringify(state[key]);
      if (oldValue === newValue) continue;
      localStorage.setItem(keys[key], newValue);
      notifyStorageKey(keys[key]);
      applied.push(key);
    }
    if (applied.length) changed(applied);
  };
  refreshing = withLock(`lira:user-state:${ns}`, run).catch(() => {}).finally(() => {
    refreshing = undefined;
    if (again) {
      again = false;
      void refreshSharedPreferences();
    }
  });
  return refreshing;
}
