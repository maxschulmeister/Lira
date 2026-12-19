import { afterAll, expect, test } from "bun:test";
import { IDBFactory } from "fake-indexeddb";
import { createActor, waitFor } from "xstate";

/** Drives the app's own boot path (`app-load.ts loadApplication`), which is where a boot read's deadline comes from. */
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
Object.defineProperty(globalThis, "window", {
  configurable: true,
  value: {
    addEventListener: () => {},
    removeEventListener: () => {},
    setInterval: () => 0,
    location: globalThis.location,
    // react-aria's focus-modality module reads this as it loads; left out, it throws on an undefined screen.
    screen: { orientation: { type: "landscape-primary", angle: 0, addEventListener: () => {} } },
  },
});
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: { onLine: true, userAgent: "bun", languages: ["en"] },
});
Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: new IDBFactory() });

/** Answers every request with a connection that never frees, as a changed network left it (qa-list-4). */
const parked = (_input: RequestInfo | URL, init?: RequestInit) =>
  new Promise<Response>((_, reject) =>
    init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)),
  );

test("qa-list-4: a boot read the browser parks ends in the boot error with Retry, not the splash", async () => {
  const { loadApp } = await import("./app-load");
  const { appMachine } = await import("./machines");
  Object.defineProperty(globalThis, "fetch", { configurable: true, value: parked });
  // The app's own load, in an actor this test can stop: every read it makes carries the deadline it was given.
  const app = createActor(appMachine.provide({ actors: { load: loadApp } })).start();
  try {
    app.send({ type: "load", deadline: 25 });
    const settled = await Promise.race([
      waitFor(app, (s) => s.matches("ready") || s.matches("failed")).then(() => true),
      Bun.sleep(2_000).then(() => false),
    ]);
    // The boot read's deadline ended it in the failed state: the boot screen with Try again, not the splash.
    expect(settled).toBe(true);
    expect(app.getSnapshot().matches("failed")).toBe(true);
    expect(app.getSnapshot().context.error).toBe("Can't reach the Lira server.");
  } finally {
    app.stop();
  }
});

test("startup DB migration response puts appMachine into waiting='migrating' without falling back to /api/client", async () => {
  const { loadApp } = await import("./app-load");
  const { appMachine } = await import("./machines");
  const requested: string[] = [];
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (input: RequestInfo | URL) => {
      requested.push(String(input));
      return Response.json({
        migrating: { label: "Updating local database", completed: 50, total: 200 },
      });
    },
  });
  const app = createActor(appMachine.provide({ actors: { load: loadApp } })).start();
  try {
    app.send({ type: "load", deadline: 500 });
    await waitFor(app, (s) => s.matches("failed"));
    expect(app.getSnapshot().context.waiting).toBe("migrating");
    expect(app.getSnapshot().context.error).toBe("Updating local database (50 of 200)");
    expect(requested).toEqual(["/api/boot"]);
  } finally {
    app.stop();
  }
});
