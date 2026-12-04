// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

// A zone with daylight-saving changes: day arithmetic must not drift across them.
process.env.TZ = "America/New_York";
process.env.LANG = "en_US.UTF-8";

import { describe, expect, it } from "bun:test";
import fc from "fast-check";
import {
  addDays,
  addMonths,
  clampDate,
  dateForKey,
  endOfWeek,
  initialFocusDate,
  MAX_DATE,
  MIN_DATE,
  monthGrid,
  startOfWeek,
  weekdayName,
  yearMonthOf,
} from "./calendar";
import { isValidDateOnly } from "./date-format";

const dateArb = fc
  .date({ min: new Date(Date.UTC(1900, 0, 1)), max: new Date(Date.UTC(2999, 11, 31)), noInvalidDate: true })
  .map((d) => d.toISOString().slice(0, 10));

describe("calendar helpers", () => {
  it("adds days across month, year and daylight-saving boundaries", () => {
    expect(addDays("2026-03-07", 1)).toBe("2026-03-08");
    expect(addDays("2026-03-08", 1)).toBe("2026-03-09");
    expect(addDays("2026-11-01", 1)).toBe("2026-11-02");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2028-02-28", 1)).toBe("2028-02-29");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
  });

  it("adds months without rolling over short months", () => {
    expect(addMonths("2026-01-31", 1)).toBe("2026-02-28");
    expect(addMonths("2028-01-31", 1)).toBe("2028-02-29");
    expect(addMonths("2026-03-31", -1)).toBe("2026-02-28");
    expect(addMonths("2026-12-15", 1)).toBe("2027-01-15");
    expect(addMonths("2026-01-15", -1)).toBe("2025-12-15");
    expect(addMonths("2028-02-29", 12)).toBe("2029-02-28");
  });

  it("names weekdays in fixed English, Monday first", () => {
    expect(weekdayName("2026-12-07")).toBe("Monday");
    expect(weekdayName("2026-12-06")).toBe("Sunday");
    expect(startOfWeek("2026-12-06")).toBe("2026-11-30");
    expect(endOfWeek("2026-11-30")).toBe("2026-12-06");
  });

  it("builds six Monday-first weeks that contain the whole month", () => {
    const grid = monthGrid("2026-02-14");
    expect(grid).toHaveLength(6);
    for (const week of grid) {
      expect(week).toHaveLength(7);
      expect(weekdayName(week[0])).toBe("Monday");
    }
    const days = grid.flat();
    expect(days.filter((d) => yearMonthOf(d) === "2026-02")).toHaveLength(28);
    expect(days[0]).toBe("2026-01-26");
  });

  it("maps grid keys to dates and ignores other keys", () => {
    expect(dateForKey("2026-12-04", "ArrowRight")).toBe("2026-12-05");
    expect(dateForKey("2026-12-04", "ArrowUp")).toBe("2026-11-27");
    expect(dateForKey("2026-12-04", "Home")).toBe("2026-11-30");
    expect(dateForKey("2026-12-04", "End")).toBe("2026-12-06");
    expect(dateForKey("2026-12-31", "PageDown")).toBe("2027-01-31");
    expect(dateForKey("2026-12-04", "PageUp", true)).toBe("2025-12-04");
    expect(dateForKey("2026-12-04", "Enter")).toBeNull();
    expect(dateForKey("2026-12-04", "a")).toBeNull();
  });

  it("opens on the field value when valid, otherwise on today, inside the API range", () => {
    expect(initialFocusDate("2026-05-01", "2026-12-04")).toBe("2026-05-01");
    expect(initialFocusDate("2026-02-30", "2026-12-04")).toBe("2026-12-04");
    expect(initialFocusDate("", "2026-12-04")).toBe("2026-12-04");
    expect(initialFocusDate("1800-01-01", "2026-12-04")).toBe(MIN_DATE);
    expect(clampDate("3100-01-01")).toBe(MAX_DATE);
  });

  it("property: every helper returns a real yyyy-MM-dd date", () => {
    fc.assert(
      fc.property(dateArb, fc.integer({ min: -400, max: 400 }), (date, n) => {
        for (const out of [addDays(date, n), addMonths(date, n), startOfWeek(date), endOfWeek(date)]) {
          expect(isValidDateOnly(out)).toBe(true);
        }
      }),
    );
  });

  it("property: addDays round-trips and every grid row is seven consecutive days", () => {
    fc.assert(
      fc.property(dateArb, fc.integer({ min: -1000, max: 1000 }), (date, n) => {
        expect(addDays(addDays(date, n), -n)).toBe(date);
        const grid = monthGrid(date);
        expect(grid.flat()).toContain(date);
        for (const week of grid) {
          for (let i = 1; i < 7; i += 1) expect(addDays(week[i - 1], 1)).toBe(week[i]);
        }
      }),
    );
  });
});
