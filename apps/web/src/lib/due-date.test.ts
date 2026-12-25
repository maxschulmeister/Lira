import { describe, expect, test } from "bun:test";
import { compactDate, dueLabel } from "./due-date";

/** Linear's inbox row due label (`KZn` in startup-root), read against a fixed day. */
describe("dueLabel", () => {
  const now = new Date(2026, 11, 10, 15, 0); // Thu Dec 10 2026, 3pm
  const day = (n: number) => {
    const date = new Date(now);
    date.setDate(date.getDate() + n);
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  };

  test("a past due date reads Overdue", () => {
    expect(dueLabel(day(-1), now)).toBe("Overdue");
    expect(dueLabel(day(-40), now)).toBe("Overdue");
  });

  test("today reads Due today", () => {
    expect(dueLabel(day(0), now)).toBe("Due today");
  });

  test("inside the week it counts days, as Linear's plural does", () => {
    expect(dueLabel(day(1), now)).toBe("1 day");
    expect(dueLabel(day(3), now)).toBe("3 days");
    expect(dueLabel(day(7), now)).toBe("7 days");
  });

  test("past the week it names the date", () => {
    expect(dueLabel(day(8), now)).toBe("Dec 18");
    expect(dueLabel("2027-01-02", now)).toBe("Jan 2, 2027");
  });

  test("no date draws nothing", () => {
    expect(dueLabel(null, now)).toBeNull();
    expect(dueLabel(undefined, now)).toBeNull();
    expect(dueLabel("", now)).toBeNull();
    expect(dueLabel("not a date", now)).toBeNull();
  });
});

test("a list row's date fits its column: the day this year, the month and year otherwise", () => {
  const now = new Date(2026, 11, 25);
  expect(compactDate("2026-11-08T12:00:00.000Z", now)).toBe("Nov 8");
  expect(compactDate("2025-11-08T12:00:00.000Z", now)).toBe("Nov '25");
});
