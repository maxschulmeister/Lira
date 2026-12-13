import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { sprintBoard, sprintFixture } from "../../../scripts/fixture-sprints";
import { opsFor, sprintWriteKey, type SprintCommand } from "@lira/shared/jira-ops";
import { createJiraWrites } from "./jira-writes";
import { JiraError } from "./jira";
import { writeLedger } from "./write-ledger";

function setup(db: Database) {
  const fixture = sprintFixture();
  let lostCreate = false;
  const build = () => createJiraWrites({
    ledger: writeLedger(db), estimates: () => [], refresh: async () => null, workflowPlace: () => undefined,
    sprintBoard: (id) => id === sprintBoard.id,
    jira: async <T>(path: string, init?: RequestInit): Promise<T> => {
      const url = new URL(path, "http://fixture");
      const req = new Request(url, init);
      const response = await fixture.route(req, url);
      if (!response) throw new Error(`Unrouted fixture request: ${req.method} ${path}`);
      if (req.method === "POST" && path === "/rest/agile/1.0/sprint" && lostCreate) {
        lostCreate = false;
        throw new JiraError(req.method, path, 503, "Jira saved the sprint and the reply was lost.");
      }
      if (!response.ok) throw new JiraError(req.method, path, response.status, await response.text());
      return response.status === 204 ? undefined as T : response.json();
    },
  });
  return {
    fixture, loseCreateReply: () => { lostCreate = true; },
    command: (command: SprintCommand, client = crypto.randomUUID(), resend = false) =>
      build().applyOps(sprintWriteKey(3), [{ op: "sprint.manage", board: 3, client, command }], 3, false, resend),
  };
}

test("a sprint created before a lost answer is recovered with its requested goal after restart", async () => {
  using db = new Database(":memory:");
  const { fixture, command, loseCreateReply } = setup(db);
  const op: SprintCommand = { action: "create", details: { name: "Shipping", goal: "Get the build out." } };
  const client = crypto.randomUUID();
  loseCreateReply();
  expect(await command(op, client)).toMatchObject({ retry: true });
  expect(await command(op, client, true)).toMatchObject({ error: undefined });
  expect(fixture.values().filter((sprint) => sprint.name === "Shipping")).toEqual([
    expect.objectContaining({ goal: "Get the build out.", state: "future" }),
  ]);
});

test("completing with a new sprint recovers an uncertain creation and moves only unfinished issues", async () => {
  using db = new Database(":memory:");
  const { fixture, command, loseCreateReply } = setup(db);
  const op: SprintCommand = { action: "complete", id: 31, destination: { kind: "new", name: "Carryover" } };
  const client = crypto.randomUUID();
  loseCreateReply();
  expect(await command(op, client)).toMatchObject({ retry: true });
  expect(await command(op, client, true)).toMatchObject({ error: undefined });
  expect(await command(op, client, true)).toMatchObject({ error: undefined });
  const carry = fixture.values().filter(({ name }) => name === "Carryover");
  expect(carry).toHaveLength(1);
  // As in Jira: the unfinished issue keeps the closed sprint in its history and joins the new one.
  expect(fixture.issues.get("PLAN-1")?.sprintIds).toEqual([30, 31, carry[0]!.id]);
  expect(fixture.issues.get("PLAN-2")?.sprintIds).toEqual([31]);
  expect(fixture.values().find(({ id }) => id === 31)).toMatchObject({ state: "closed" });
});

test("a foreign sprint cannot be managed and completing to the backlog preserves closed history", async () => {
  using db = new Database(":memory:");
  const { fixture, command } = setup(db);
  expect(await command({ action: "complete", id: 33, destination: { kind: "backlog" } })).toMatchObject({
    error: "Manage this sprint from its origin board.",
  });
  expect(fixture.issues.get("PLAN-6")?.sprintIds).toEqual([33]);
  expect(await command({ action: "complete", id: 31, destination: { kind: "backlog" } })).toMatchObject({ error: undefined });
  expect(fixture.issues.get("PLAN-1")?.sprintIds).toEqual([30, 31]);
  expect(fixture.issues.get("PLAN-2")?.sprintIds).toEqual([31]);
});

test("an estimate is written through the board's estimation API, which Jira accepts where the issue edit refuses it", async () => {
  using db = new Database(":memory:");
  const fixture = sprintFixture();
  const sent: string[] = [];
  const writes = createJiraWrites({
    ledger: writeLedger(db), estimates: () => [fixture.estimation.fieldId], refresh: async () => null, workflowPlace: () => undefined,
    estimationBoard: (key, field) => key.startsWith("PLAN-") && field === fixture.estimation.fieldId ? sprintBoard.id : undefined,
    jira: async <T>(path: string, init?: RequestInit): Promise<T> => {
      const url = new URL(path, "http://fixture");
      const req = new Request(url, init);
      sent.push(`${req.method} ${url.pathname}${url.search}`);
      const response = await fixture.route(req, url);
      if (!response) throw new Error(`Unrouted fixture request: ${req.method} ${path}`);
      if (!response.ok) throw new JiraError(req.method, path, response.status, await response.text());
      return response.status === 204 ? undefined as T : response.json();
    },
  });
  // The issue edit Jira refuses: company-managed projects keep the field off the edit screen.
  expect((await writes.applyOps("PLAN-4", [{ op: "fields", fields: { estimate: 8 } }], 3, false)).error).toBeDefined();
  expect(fixture.issues.get("PLAN-4")?.estimate).toBe(2);

  expect(await writes.applyOps("PLAN-4", [{ op: "estimate", field: fixture.estimation.fieldId, value: 8 }], 3, false)).toMatchObject({ error: undefined });
  expect(fixture.issues.get("PLAN-4")?.estimate).toBe(8);
  expect(sent).toContain("PUT /rest/agile/1.0/issue/PLAN-4/estimation?boardId=3");
  // A resend after a lost answer writes the same value again.
  expect(await writes.applyOps("PLAN-4", [{ op: "estimate", field: fixture.estimation.fieldId, value: 8 }], 3, false, true)).toMatchObject({ error: undefined });
  expect(fixture.issues.get("PLAN-4")?.estimate).toBe(8);

  expect(await writes.applyOps("PLAN-4", [{ op: "estimate", field: fixture.estimation.fieldId, value: null }], 3, false)).toMatchObject({ error: undefined });
  expect(fixture.issues.get("PLAN-4")?.estimate).toBeUndefined();
  expect((await writes.applyOps("PLAN-4", [{ op: "estimate", field: "customfield_1", value: 3 }], 3, false)).error).toBe(
    "PLAN-4 is not on a board that estimates with this field.",
  );
});

test("an estimate Jira answers 200 to and drops is reported, not shown as saved", async () => {
  using db = new Database(":memory:");
  const fixture = sprintFixture();
  const writes = createJiraWrites({
    ledger: writeLedger(db), estimates: () => [fixture.estimation.fieldId], refresh: async () => null, workflowPlace: () => undefined,
    estimationBoard: (key, field) => key.startsWith("PLAN-") && field === fixture.estimation.fieldId ? sprintBoard.id : undefined,
    jira: async <T>(path: string, init?: RequestInit): Promise<T> => {
      const url = new URL(path, "http://fixture");
      const req = new Request(url, init);
      // The field isn't on the issue type's screen: Jira acks the estimation write and keeps no value.
      if (req.method === "PUT" && url.pathname.endsWith("/estimation"))
        return Response.json({ fieldId: fixture.estimation.fieldId, value: 8 }).json();
      const response = await fixture.route(req, url);
      if (!response) throw new Error(`Unrouted fixture request: ${req.method} ${path}`);
      if (!response.ok) throw new JiraError(req.method, path, response.status, await response.text());
      return response.status === 204 ? undefined as T : response.json();
    },
  });
  expect(await writes.applyOps("PLAN-4", [{ op: "estimate", field: fixture.estimation.fieldId, value: 8 }], 3, false)).toMatchObject({
    error: "Jira didn't keep PLAN-4's estimate.",
  });
  expect(fixture.issues.get("PLAN-4")?.estimate).toBe(2);
});

test("a new issue made with an estimate sends it with the create", () => {
  const issue = {
    key: "NEW-1", boards: [3], status: "todo", labels: [], estimate: 5, type: "Task", project: { key: "PLAN", name: "Plan" },
  } as any;
  expect(opsFor({}, { issue }, new Map())[0]).toMatchObject({ op: "create", fields: { estimate: 5 } });
});

test("an issue's board estimate edit becomes one estimate op per changed field", () => {
  const issue = { key: "PLAN-4", boards: [3], status: "todo", labels: [], estimatesByField: { customfield_10482: 2 } } as any;
  const ops = (estimatesByField?: Record<string, number>) => opsFor({ issue }, { issue: { ...issue, estimatesByField } }, new Map());
  expect(ops({ customfield_10482: 5 })).toEqual([{ op: "estimate", field: "customfield_10482", value: 5 }]);
  expect(ops(undefined)).toEqual([{ op: "estimate", field: "customfield_10482", value: null }]);
  expect(ops({ customfield_10482: 2 })).toEqual([]);
});
