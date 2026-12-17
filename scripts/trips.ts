/** `bun run trips <folder>`: what sent this profile's user back to Jira (packages/shared/src/jira-trips.ts), most frequent first.
 *  Reads the trips.jsonl the server writes in that folder. */
import path from "node:path";
import { instanceFolder } from "@lira/server/instance-files";
import { groupTrips } from "@lira/shared/jira-trips";

const target = process.argv[2];
if (!target) {
  console.error("Usage: bun run trips <folder>, where <folder> is a profile folder's path.");
  process.exit(1);
}
let home: string;
try {
  home = instanceFolder(target);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
const file = Bun.file(path.join(home, "trips.jsonl"));
const groups = groupTrips((await file.exists()) ? await file.text() : "");
if (!groups.length) {
  console.log("No trips to Jira recorded yet.");
  process.exit(0);
}
const rows = [
  ["COUNT", "KIND", "JIRA PATH", "LAST SEEN"],
  ...groups.map((g) => [String(g.count), g.kind, g.path ?? "—", new Date(g.last).toLocaleString()]),
];
const widths = rows[0]!.map((_, i) => Math.max(...rows.map((row) => row[i]!.length)));
for (const row of rows) console.log(row.map((cell, i) => (i === 0 ? cell.padStart(widths[i]!) : cell.padEnd(widths[i]!))).join("  ").trimEnd());
