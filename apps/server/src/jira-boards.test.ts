import { describe, expect, test } from "bun:test";
import { filterAvailableBoards } from "@lira/shared/available-board";
import { createJiraBoardCatalog, listBrowserJiraBoards, listJiraBoards } from "./jira-boards";

describe("listJiraBoards", () => {
  test("paginates all pages, deduplicates by id, maps location metadata, and sorts by name", async () => {
    const seen: string[] = [];
    const page0 = Array.from({ length: 50 }, (_, i) => ({
      id: i + 1,
      name: `Board ${String(50 - i).padStart(2, "0")}`,
      type: i % 2 === 0 ? "kanban" : "scrum",
      location: { projectKey: `P${i + 1}`, projectName: `Project ${i + 1}` },
    }));
    const page1 = [
      // Duplicate id 1 from an overlapping page should not appear twice.
      { id: 1, name: "Board 50", type: "kanban", location: { key: "P1", name: "Project 1" } },
      { id: 51, name: "Alpha space", type: "kanban", location: { key: "ALP", name: "Alpha" } },
    ];
    const read = async (path: string) => {
      seen.push(path);
      return path.includes("startAt=0") ? { values: page0, isLast: false } : { values: page1, isLast: true };
    };

    const result = await listJiraBoards(read);
    expect(seen).toEqual([
      "/rest/agile/1.0/board?maxResults=50&startAt=0",
      "/rest/agile/1.0/board?maxResults=50&startAt=50",
    ]);
    expect(result.partial).toBe(false);
    expect(result.boards).toHaveLength(51);
    expect(result.boards[0]).toEqual({
      id: 51,
      name: "Alpha space",
      type: "kanban",
      projectKey: "ALP",
      projectName: "Alpha",
    });
  });

  test("caps at maxPages and reports partial=true when Jira has more boards", async () => {
    const seen: string[] = [];
    const fullPage = (offset: number) => ({
      values: Array.from({ length: 50 }, (_, i) => ({ id: offset + i + 1, name: `Board ${offset + i + 1}` })),
      isLast: false,
    });
    const read = async (path: string) => {
      seen.push(path);
      return path.includes("startAt=0") ? fullPage(0) : fullPage(50);
    };

    const result = await listJiraBoards(read, { maxPages: 2 });
    expect(seen).toHaveLength(2);
    expect(result.partial).toBe(true);
    expect(result.boards).toHaveLength(100);
  });

  test("passes name query param when searching server-side", async () => {
    const seen: string[] = [];
    const read = async (path: string) => {
      seen.push(path);
      return {
        values: [{ id: 12, name: "Platform Ops", type: "kanban", location: { projectKey: "OPS" } }],
        isLast: true,
      };
    };

    const result = await listJiraBoards(read, { name: "Platform" });
    expect(seen).toEqual(["/rest/agile/1.0/board?maxResults=50&startAt=0&name=Platform"]);
    expect(result).toEqual({
      boards: [{ id: 12, name: "Platform Ops", type: "kanban", projectKey: "OPS" }],
      partial: false,
    });
  });

  test("unbounded default continues past the browser page cap for complete CLI listings", async () => {
    const seen: string[] = [];
    const read = async (path: string) => {
      seen.push(path);
      const startAt = Number(new URL(path, "https://jira.example").searchParams.get("startAt"));
      if (startAt < 300) {
        return {
          values: Array.from({ length: 50 }, (_, i) => ({ id: startAt + i + 1, name: `Board ${startAt + i + 1}` })),
          isLast: false,
        };
      }
      return { values: [{ id: 301, name: "Board 301" }], isLast: true };
    };

    const result = await listJiraBoards(read);
    expect(seen).toHaveLength(7);
    expect(result.partial).toBe(false);
    expect(result.boards).toHaveLength(301);
  });
});

describe("listBrowserJiraBoards", () => {
  test("caps unfiltered browser listing at 6 pages and named search at 4 pages", async () => {
    const seen: string[] = [];
    const read = async (path: string) => {
      seen.push(path);
      const startAt = Number(new URL(path, "https://jira.example").searchParams.get("startAt"));
      return {
        values: Array.from({ length: 50 }, (_, i) => ({ id: startAt + i + 1, name: `Board ${startAt + i + 1}` })),
        isLast: false,
      };
    };

    const browsed = await listBrowserJiraBoards(read);
    expect(seen).toHaveLength(6);
    expect(browsed.partial).toBe(true);
    expect(browsed.boards).toHaveLength(300);

    seen.length = 0;
    const searched = await listBrowserJiraBoards(read, { name: "  Platform  " });
    expect(seen).toHaveLength(4);
    expect(seen.every((path) => path.includes("name=Platform"))).toBe(true);
    expect(searched.partial).toBe(true);
    expect(searched.boards).toHaveLength(200);
  });
});

describe("createJiraBoardCatalog", () => {
  test("coalesces concurrent loads, serves cached browse and search, and applies live configured markers", async () => {
    let now = 1_000;
    const configured = [1];
    const seen: string[] = [];
    const firstLoad = Promise.withResolvers<unknown>();
    const catalog = createJiraBoardCatalog({
      now: () => now,
      configuredBoards: () => configured,
      read: async (path) => {
        seen.push(path);
        if (seen.length === 1) return firstLoad.promise;
        return {
          values: [
            { id: 1, name: "Core Engineering", type: "kanban", location: { projectKey: "CORE" } },
            { id: 2, name: "Design Systems", type: "scrum", location: { projectKey: "DS" } },
            { id: 3, name: "Platform Ops", type: "kanban", location: { projectKey: "OPS" } },
          ],
          isLast: true,
        };
      },
    });

    const p1 = catalog();
    const p2 = catalog();
    expect(seen).toHaveLength(1);
    configured.push(2);
    firstLoad.resolve({
      values: [
        { id: 1, name: "Core Engineering", type: "kanban", location: { projectKey: "CORE" } },
        { id: 2, name: "Design Systems", type: "scrum", location: { projectKey: "DS" } },
      ],
      isLast: true,
    });

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.partial).toBe(false);
    expect(r1.boards.map((b) => [b.id, b.added])).toEqual([
      [1, true],
      [2, true],
    ]);
    expect(r2.boards.map((b) => [b.id, b.added])).toEqual([
      [1, true],
      [2, true],
    ]);

    // Removing a configured board updates cached browse and cached search immediately without reading Jira.
    configured.splice(configured.indexOf(2), 1);
    const cachedBrowse = await catalog();
    expect(seen).toHaveLength(1);
    expect(cachedBrowse.boards.map((b) => [b.id, b.added])).toEqual([
      [1, true],
      [2, false],
    ]);

    const cachedSearch = await catalog({ name: "ds" });
    expect(seen).toHaveLength(1);
    expect(cachedSearch).toEqual({
      partial: false,
      boards: [{ id: 2, name: "Design Systems", type: "scrum", projectKey: "DS", added: false }],
    });

    // After TTL expiry, the catalog reads Jira again.
    now += 60_000;
    const reloaded = await catalog();
    expect(seen).toHaveLength(2);
    expect(reloaded.boards.map((b) => b.id)).toEqual([1, 2, 3]);
  });

  test("falls back to bounded Jira search when cached browse is partial", async () => {
    const configured = [201];
    const seen: string[] = [];
    const catalog = createJiraBoardCatalog({
      configuredBoards: () => configured,
      read: async (path) => {
        seen.push(path);
        const url = new URL(path, "https://jira.example");
        const startAt = Number(url.searchParams.get("startAt"));
        if (url.searchParams.get("name") === "Ops") {
          return {
            values: Array.from({ length: 50 }, (_, i) => ({
              id: 201 + startAt + i,
              name: `Ops ${startAt + i + 1}`,
            })),
            isLast: false,
          };
        }
        return {
          values: Array.from({ length: 50 }, (_, i) => ({
            id: startAt + i + 1,
            name: `Board ${startAt + i + 1}`,
          })),
          isLast: false,
        };
      },
    });

    const initial = await catalog();
    expect(initial.partial).toBe(true);
    expect(seen).toHaveLength(6);

    seen.length = 0;
    const searched = await catalog({ name: "Ops" });
    expect(seen).toHaveLength(4);
    expect(seen.every((path) => path.includes("name=Ops"))).toBe(true);
    expect(searched.partial).toBe(true);
    expect(searched.boards.find((b) => b.id === 201)?.added).toBe(true);
    expect(searched.boards.find((b) => b.id === 202)?.added).toBe(false);
  });

  test("forced refresh bypasses fresh cache, coalesces concurrent refreshes, and preserves cache across errors", async () => {
    let now = 0;
    let calls = 0;
    const refreshLoad = Promise.withResolvers<unknown>();
    const seen: string[] = [];
    const catalog = createJiraBoardCatalog({
      now: () => now,
      configuredBoards: () => [2],
      read: async (path) => {
        seen.push(path);
        calls++;
        if (calls === 1) throw new Error("Initial Jira error");
        if (calls === 2) return { values: [{ id: 1, name: "Initial Board" }], isLast: true };
        if (calls === 3) return refreshLoad.promise;
        if (calls === 4) throw new Error("Temporary Jira error");
        return { values: [{ id: 2, name: "Refreshed Board" }], isLast: true };
      },
    });

    // Failed initial load does not poison retries.
    await expect(catalog()).rejects.toThrow("Initial Jira error");
    expect((await catalog()).boards).toEqual([{ id: 1, name: "Initial Board", added: false }]);
    expect(calls).toBe(2);

    // Concurrent forced refreshes bypass the fresh cache and share one in-flight Jira crawl.
    now = 100;
    const r1 = catalog({ refresh: true });
    const r2 = catalog({ refresh: true });
    expect(calls).toBe(3);
    refreshLoad.resolve({ values: [{ id: 2, name: "Fresh Board" }], isLast: true });
    const [a, b] = await Promise.all([r1, r2]);
    expect(a.boards).toEqual([{ id: 2, name: "Fresh Board", added: true }]);
    expect(b.boards).toEqual([{ id: 2, name: "Fresh Board", added: true }]);

    // Forced named search bypasses the fresh complete cache; failure leaves the cached catalog intact.
    await expect(catalog({ name: "Fresh", refresh: true })).rejects.toThrow("Temporary Jira error");
    expect(seen.at(-1)).toContain("name=Fresh");
    expect((await catalog()).boards).toEqual([{ id: 2, name: "Fresh Board", added: true }]);
    expect(calls).toBe(4);

    // A later forced refresh succeeds and updates the cache.
    const retried = await catalog({ refresh: true });
    expect(retried.boards).toEqual([{ id: 2, name: "Refreshed Board", added: true }]);
    expect(calls).toBe(5);
  });
});

describe("filterAvailableBoards", () => {
  const sample = [
    { id: 1, name: "Core Engineering", type: "kanban", projectKey: "CORE", projectName: "Core Platform" },
    { id: 42, name: "Design Systems", type: "scrum", projectKey: "DS", projectName: "Design" },
  ];

  test("matches by board name, project key, project name, type, or exact id", () => {
    expect(filterAvailableBoards(sample, "core").map((b) => b.id)).toEqual([1]);
    expect(filterAvailableBoards(sample, "ds").map((b) => b.id)).toEqual([42]);
    expect(filterAvailableBoards(sample, "platform").map((b) => b.id)).toEqual([1]);
    expect(filterAvailableBoards(sample, "scrum").map((b) => b.id)).toEqual([42]);
    expect(filterAvailableBoards(sample, "42").map((b) => b.id)).toEqual([42]);
    expect(filterAvailableBoards(sample, "").map((b) => b.id)).toEqual([1, 42]);
  });
});
