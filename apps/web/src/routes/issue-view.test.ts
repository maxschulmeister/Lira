import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Where the Jira-only Issue type sits. The rail (the user's decision, 2026-12-11) keeps it below the Labels and Epic rows; the narrow
// (<820px) layout follows the design in docs/design/jira-theme instead, where Issue type and Epic share the first row. The rail orders
// rows by document order and the narrow layout orders the same fields with CSS `order`, so both are asserted here. The surfaces are
// markup and CSS, which no unit harness renders; like apps/desktop's menu test, this reads them as text.
const view = readFileSync(join(import.meta.dir, "issue-view.tsx"), "utf8");
const composer = readFileSync(join(import.meta.dir, "../features/issue/personal-controls.tsx"), "utf8");
const css = readFileSync(join(import.meta.dir, "../index.css"), "utf8");

const rail = view.slice(view.indexOf("function Properties({ issue }"), view.indexOf("const descriptionPorts"));
const row = (needle: string) => {
  const index = rail.indexOf(needle);
  expect([needle, index > -1]).toEqual([needle, true]);
  return index;
};

test("the detail rail keeps the Issue type row and draws it below the Labels and Epic rows", () => {
  const type = row('id="prop-type"');
  expect(row('id="prop-status"')).toBeLessThan(type);
  expect(row('id="prop-assignee"')).toBeLessThan(type);
  expect(row('name="Labels"')).toBeLessThan(type);
  expect(row('id="prop-labels"')).toBeLessThan(type);
  expect(row('name="Epic"')).toBeLessThan(type);
});

test("the narrow layout orders the fields: issue type and epic, labels, pull requests, then the optional ones", () => {
  const start = css.indexOf("@container issue-detail (width < 820px)");
  const narrow = css.slice(css.indexOf("{", start) + 1, css.indexOf("/* RAJ-65 composer", start));
  const fields = ["type", "epic", "labels", "pull-requests", "due", "milestone", "sprint", "estimate", "relation"];
  const orders = fields.map((field) => {
    const order = new RegExp(`\\[data-field="${field}"\\] \\{\\s*order:\\s*(\\d+)`).exec(narrow);
    return [field, order && Number(order[1])];
  });
  expect(orders).toEqual(fields.map((field, i) => [field, i + 1]));
});

test("the composer's Issue type chip also sits after its Epic and Labels chips", () => {
  const start = composer.indexOf("data-create-properties");
  const chips = composer.slice(start, composer.indexOf("<ComposerMore", start));
  const chip = (label: string) => chips.indexOf(`label="${label}"`);
  const type = chip("Issue type");
  expect(chip("Epic")).toBeGreaterThan(-1);
  expect(chip("Labels")).toBeGreaterThan(-1);
  expect(chip("Epic")).toBeLessThan(type);
  expect(chip("Labels")).toBeLessThan(type);
});
