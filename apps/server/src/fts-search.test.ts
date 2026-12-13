import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { buildFtsMatchQuery } from "./fts-search";
import { configureCacheDatabase, issueStore } from "./issue-store";

describe("FTS5 search", () => {
  test("buildFtsMatchQuery safely tokenizes hyphenated keys, quotes, and operators", () => {
    expect(buildFtsMatchQuery("")).toBeNull();
    expect(buildFtsMatchQuery("   ")).toBeNull();
    expect(buildFtsMatchQuery("KAN-123")).toBe('"KAN-123"*');
    expect(buildFtsMatchQuery('release "notes" (v2) *OR*')).toBe('"release"* "notes"* "v2"* "OR"*');
  });

  test("indexes inserts, updates, deletes, ranks key/summary above description, and scopes to boards", () => {
    const db = new Database(":memory:", { strict: true });
    configureCacheDatabase(db);
    const store = issueStore(db);

    store.see("ENG-1", 1, 1);
    store.put({
      key: "ENG-1",
      slim: {
        key: "ENG-1",
        summary: "Optimize Electron startup latency",
        status: "todo",
        updated: "2026-01-01T00:00:00Z",
        description: "Body mentions caching",
        commentText: "",
      },
      full: {},
    });

    store.see("ENG-2", 1, 1);
    store.put({
      key: "ENG-2",
      slim: {
        key: "ENG-2",
        summary: "Unrelated card",
        status: "todo",
        updated: "2026-01-01T00:00:00Z",
        description: "Also discusses Electron startup latency in passing",
        commentText: "",
      },
      full: {},
    });

    // Hidden on board 2 only
    store.see("OPS-9", 2, 1);
    store.put({
      key: "OPS-9",
      slim: {
        key: "OPS-9",
        summary: "Electron deployment",
        status: "todo",
        updated: "2026-01-01T00:00:00Z",
        description: "",
        commentText: "",
      },
      full: {},
    });

    // Summary match ranks ahead of description-only match; board 2 is excluded when searching board [1]
    expect(store.ftsSearch([1], "electron").keys).toEqual(["ENG-1", "ENG-2"]);
    expect(store.ftsSearch([1, 2], "electron").keys).toContain("OPS-9");
    expect(store.ftsSearch([1], "ENG-2").keys).toEqual(["ENG-2"]);

    // Update trigger syncs FTS index
    store.put({
      key: "ENG-2",
      slim: {
        key: "ENG-2",
        summary: "Quantum database",
        status: "todo",
        updated: "2026-01-02T00:00:00Z",
        description: "No longer mentions old term",
        commentText: "",
      },
      full: {},
    });
    expect(store.ftsSearch([1], "electron").keys).toEqual(["ENG-1"]);
    expect(store.ftsSearch([1], "quantum").keys).toEqual(["ENG-2"]);

    // Delete trigger removes from FTS index
    store.remove("ENG-1");
    expect(store.ftsSearch([1], "electron").keys).toEqual([]);

    db.close();
  });
});
