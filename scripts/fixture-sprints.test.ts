import { expect, test } from "bun:test";
import { sprintFixture } from "./fixture-sprints";

const setup = () => {
  const fixture = sprintFixture();
  const call = async (path: string, method: string = "GET", body?: unknown) => {
    const url = new URL(`/rest/agile/1.0${path}`, "http://fixture");
    const response = await fixture.route(new Request(url, { method, body: JSON.stringify(body) }), url);
    if (!response) throw new Error(`Unrouted fixture request: ${method} ${path}`);
    return response;
  };
  return { call, fixture };
};

test("scrum catalog pages include foreign, overdue, undated and closed sprints", async () => {
  const { call, fixture } = setup();
  expect((await call("/board/1/sprint")).status).toBe(400);
  const first = await (await call("/board/3/sprint?maxResults=2")).json();
  expect(first).toMatchObject({ isLast: false, total: 5, values: [{ state: "closed" }, { state: "active" }] });
  const next = await (await call("/board/3/sprint?maxResults=3&startAt=2")).json();
  expect(next.isLast).toBe(true);
  expect(next.values[0]).not.toHaveProperty("startDate");
  expect(next.values[1]).toMatchObject({ originBoardId: 8 });
  expect(Date.parse(next.values[2].endDate)).toBeLessThan(Date.now());
  expect(fixture.issues.get("PLAN-1")?.sprintIds).toEqual([30, 31]);
});

test("starting and closing can leave member issues out of incremental reads", async () => {
  const { call } = setup();
  const start = await call("/sprint/32", "POST", {
    state: "active", startDate: new Date().toISOString(), endDate: new Date(Date.now() + 86_400_000).toISOString(),
  });
  expect((await start.json()).state).toBe("active");
  const close = await call("/sprint/32", "POST", { state: "closed" });
  expect(await close.json()).toMatchObject({ state: "closed", completeDate: expect.any(String) });
  const changed = await (await call("/board/3/issue?jql=updated+%3E%3D+-2m")).json();
  expect(changed.issues).toEqual([]);
  expect(await (await call("/sprint/32/issue")).json()).toMatchObject({ total: 1 });
});

test("moving preserves closed membership and deleting returns future issues to the backlog", async () => {
  const { call, fixture } = setup();
  expect((await call("/sprint/32/issue", "POST", { issues: ["PLAN-1"] })).status).toBe(204);
  expect(fixture.issues.get("PLAN-1")?.sprintIds).toEqual([30, 32]);
  expect((await call("/sprint/32", "DELETE")).status).toBe(204);
  expect(fixture.issues.get("PLAN-1")?.sprintIds).toEqual([30]);
  const backlog = await (await call("/board/3/backlog")).json();
  expect(backlog.issues.map((issue: { key: string }) => issue.key)).toEqual(["PLAN-1", "PLAN-3", "PLAN-4", "PLAN-9"]);
  expect((await call("/issue/rank", "PUT", { issues: ["PLAN-9"], rankBeforeIssue: "PLAN-4" })).status).toBe(204);
  const ranked = await (await call("/board/3/backlog")).json();
  expect(ranked.issues.map((issue: { key: string }) => issue.key)).toEqual(["PLAN-1", "PLAN-3", "PLAN-9", "PLAN-4"]);
});
