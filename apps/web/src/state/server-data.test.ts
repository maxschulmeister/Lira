import { afterAll, expect, test } from "bun:test";
import { IDBFactory } from "fake-indexeddb";

// The app runs in a page: storage, the address, the window's events and IndexedDB, as store.test.ts sets them up. Every global
// this file stubs is put back afterwards, so the next test file in this process starts with none of them.
const stubbed = ["localStorage", "location", "window", "document", "navigator", "indexedDB", "fetch"] as const;
const original = new Map(stubbed.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
afterAll(() => {
  for (const [name, descriptor] of original) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete (globalThis as Record<string, unknown>)[name];
  }
});

const storage = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    get length() {
      return storage.size;
    },
    key: (index: number) => [...storage.keys()][index] ?? null,
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  },
});
Object.defineProperty(globalThis, "location", {
  configurable: true,
  value: { href: "http://127.0.0.1:4747/", pathname: "/", search: "", origin: "http://127.0.0.1:4747" },
});
const listeners = new Map<string, Set<() => void>>();
Object.defineProperty(globalThis, "window", {
  configurable: true,
  value: {
    addEventListener: (name: string, listener: () => void) => {
      const held = listeners.get(name) ?? new Set();
      held.add(listener);
      listeners.set(name, held);
    },
    removeEventListener: () => {},
    setInterval: () => 0,
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    location: globalThis.location,
  },
});
Object.defineProperty(globalThis, "document", {
  configurable: true,
  value: { visibilityState: "visible", addEventListener: () => {}, removeEventListener: () => {}, activeElement: null },
});
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: { onLine: true, userAgent: "bun", languages: ["en"] },
});
Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: new IDBFactory() });
const online = () => {
  for (const listener of listeners.get("online") ?? []) listener();
};
type Answer = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
const answer = (value: Answer) => {
  Object.defineProperty(globalThis, "fetch", { configurable: true, value });
};

/** Answers every request with a connection that never frees, as six tabs of event streams left it (p-shell-1). */
const parked: Answer = (_input, init) =>
  new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));

test("a boot read whose answer never comes ends in the boot error, not the splash", async () => {
  const { fetchJson } = await import("./server-data");
  answer(parked);
  // Boot reads carry a deadline (app-load.ts `bootSignal`), so the load fails into the screen with Retry.
  await expect(fetchJson("/api/client", AbortSignal.timeout(20))).rejects.toThrow("Can't reach the Lira server.");
});

test("an issue pane that failed while offline reads the issue again when the browser reconnects", async () => {
  const { loadFull } = await import("./server-data");
  const { get } = await import("./store");
  let reads = 0;
  const again = Promise.withResolvers<void>();
  answer((input) => {
    const url = String(input);
    if (!url.includes("/api/issues/KAN-1")) return Promise.resolve(Response.json({}));
    if (++reads > 1) {
      again.resolve();
      return Promise.resolve(Response.json({ key: "KAN-1", fields: { summary: "Read after reconnect", updated: "2026-12-11T10:00:00.000Z" } }));
    }
    return Promise.reject(new TypeError("Failed to fetch"));
  });
  await loadFull("KAN-1");
  expect(get().fullErrors.get("KAN-1")).toContain("Could not load issue details");
  online();
  // The pane reads the issue again without the user clicking Retry.
  await Promise.race([again.promise, Bun.sleep(1000)]);
  expect(reads).toBe(2);
  expect(get().fullErrors.get("KAN-1")).toBeFalsy();
});
