import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { groupTrips } from "@lira/shared/jira-trips";
import { tripLog } from "./trip-log";

describe("tripLog", () => {
  test("rejects non-arrays, filters invalid entries, creates parent directories, and writes valid JSONL", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lira-trips-"));
    try {
      const target = join(dir, "nested", "trips.jsonl");
      const handler = tripLog(() => target);

      const bad = await handler(
        new Request("http://127.0.0.1:3002/api/trips", { method: "POST", body: JSON.stringify({ not: "array" }) }),
      );
      expect(bad.status).toBe(400);

      const validTrip = {
        id: "trip-1",
        time: "2026-11-29T05:00:00.000Z",
        kind: "issue-key",
        path: "/browse/:key",
        screen: "/issue/$key",
        board: 1,
        issue: "TEST-1",
        extra: "dropped",
      };
      const ok = await handler(
        new Request("http://127.0.0.1:3002/api/trips", {
          method: "POST",
          body: JSON.stringify([validTrip, { id: "bad", kind: "invalid space!" }]),
        }),
      );
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ kept: 1 });

      const lines = readFileSync(target, "utf8");
      expect(lines).not.toContain("dropped");
      expect(groupTrips(lines)).toEqual([
        { kind: "issue-key", path: "/browse/:key", count: 1, last: "2026-11-29T05:00:00.000Z" },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
