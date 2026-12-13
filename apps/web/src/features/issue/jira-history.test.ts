import { expect, test } from "bun:test";
import type { HistoryItem } from "@lira/shared/jira-history";
import { mapItem } from "./jira-history";

const time = (field: string): HistoryItem => ({
  field,
  fieldId: field,
  from: "3600",
  fromText: null,
  to: "10800",
  toText: null,
});

test("Jira's time tracking fields are named as Jira names them, never by their id", () => {
  expect(mapItem(time("timeoriginalestimate"), [])).toMatchObject({
    field: "field",
    after: { name: "original estimate", value: "3h" },
  });
  expect(mapItem(time("timeestimate"), [])).toMatchObject({
    field: "field",
    after: { name: "remaining estimate", value: "3h" },
  });
  expect(mapItem(time("timespent"), [])).toMatchObject({
    field: "field",
    after: { name: "time spent", value: "3h" },
  });
  // Any other field keeps Jira's own name for it.
  expect(
    mapItem({ field: "Change risk", fieldId: "customfield_10001", from: null, fromText: null, to: "high", toText: "high" }, []),
  ).toMatchObject({ field: "field", after: { name: "Change risk", value: "high" } });
});
