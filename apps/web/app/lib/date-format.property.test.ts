// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

// Run under a non-UTC zone (also pass -e TZ=America/New_York to the test command). Set before any Date use.
process.env.TZ = "America/New_York";
process.env.LANG = "en_US.UTF-8";

import { describe, expect, it } from "bun:test";
import fc from "fast-check";
import { formatDateOnly, formatLocalTimestamp, isValidDateOnly } from "./date-format";

const TIMESTAMP = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
const pad = (value: number, width = 2): string => String(value).padStart(width, "0");

const isLeap = (year: number): boolean => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
const daysIn = (year: number, month: number): number =>
  [31, isLeap(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0;

/** Local wall-clock formatting computed from the zone offset and UTC getters, not from the local getters. */
const independentLocal = (instant: Date): string => {
  const shifted = new Date(instant.getTime() - instant.getTimezoneOffset() * 60_000);
  return `${pad(shifted.getUTCFullYear(), 4)}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())} ${pad(
    shifted.getUTCHours(),
  )}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}`;
};

const validDate = fc
  .record({
    year: fc.integer({ min: 1, max: 9999 }),
    month: fc.integer({ min: 1, max: 12 }),
    day: fc.integer({ min: 1, max: 31 }),
  })
  .filter(({ year, month, day }) => day <= daysIn(year, month))
  .map(({ year, month, day }) => `${pad(year, 4)}-${pad(month)}-${pad(day)}`);

const invalidCalendarDate = fc
  .record({
    year: fc.integer({ min: 1000, max: 9999 }),
    month: fc.integer({ min: 0, max: 19 }),
    day: fc.integer({ min: 0, max: 39 }),
  })
  .filter(({ year, month, day }) => month < 1 || month > 12 || day < 1 || day > daysIn(year, month))
  .map(({ year, month, day }) => `${pad(year, 4)}-${pad(month)}-${pad(day)}`);

const instant = fc.date({
  min: new Date("1971-01-01T00:00:00Z"),
  max: new Date("2100-12-31T23:59:59Z"),
  noInvalidDate: true,
});

describe("date-format environment", () => {
  it("really runs in a non-UTC zone", () => {
    expect(new Date("2026-01-15T12:00:00Z").getTimezoneOffset()).toBe(300);
    expect(new Date("2026-07-15T12:00:00Z").getTimezoneOffset()).toBe(240);
  });
});

describe("formatDateOnly properties", () => {
  it("keeps valid calendar dates valid", () => {
    fc.assert(
      fc.property(validDate, (value) => {
        expect(isValidDateOnly(formatDateOnly(value))).toBe(true);
        expect(formatDateOnly(value)).toBe(value);
      }),
      { numRuns: 1000 },
    );
  });

  it("never presents an invalid calendar date as-is", () => {
    fc.assert(
      fc.property(invalidCalendarDate, fc.constantFrom("", " 10:00:00", "T10:00:00Z"), (value, suffix) => {
        const out = formatDateOnly(`${value}${suffix}`);
        expect(out).not.toBe(value);
        expect(out === "" || !isValidDateOnly(out)).toBe(true);
      }),
      { numRuns: 1000 },
    );
  });

  it("regression: 2026-02-30 is not returned as a date", () => {
    expect(formatDateOnly("2026-02-30")).not.toBe("2026-02-30");
    expect(formatDateOnly("2025-02-29")).not.toBe("2025-02-29");
  });
});

describe("formatLocalTimestamp properties", () => {
  it("output is yyyy-MM-dd HH:mm:ss, an em dash, or the unchanged raw input", () => {
    fc.assert(
      fc.property(fc.oneof(fc.string(), fc.string({ unit: "binary" })), (raw) => {
        const out = formatLocalTimestamp(raw);
        expect(TIMESTAMP.test(out) || out === "—" || out === raw.trim()).toBe(true);
        if (out !== raw.trim()) expect(out).not.toMatch(/AM|PM/i);
        if (out !== raw.trim()) expect(out).not.toMatch(/\d{1,2}\/\d{1,2}\/\d{4}/);
      }),
      { numRuns: 2000 },
    );
  });

  it("regression: unparseable or impossible inputs do not roll over into another date", () => {
    expect(formatLocalTimestamp("0")).not.toMatch(TIMESTAMP);
    const feb30 = formatLocalTimestamp("2026-02-30 10:00:00");
    expect(feb30.startsWith("2026-03")).toBe(false);
    expect(feb30 === "2026-02-30 10:00:00" || !TIMESTAMP.test(feb30)).toBe(true);
    const month13 = formatLocalTimestamp("2026-13-01 10:00:00");
    expect(month13 === "2026-13-01 10:00:00" || !TIMESTAMP.test(month13)).toBe(true);
    expect(TIMESTAMP.test(formatLocalTimestamp("2026-04-31T00:00:00Z"))).toBe(false);
  });

  it("never rolls an impossible calendar timestamp into a valid one", () => {
    fc.assert(
      fc.property(invalidCalendarDate, fc.constantFrom(" 10:00:00", "T10:00:00Z", " 23:59:59"), (value, suffix) => {
        const raw = `${value}${suffix}`;
        const out = formatLocalTimestamp(raw);
        expect(out === raw || !TIMESTAMP.test(out)).toBe(true);
      }),
      { numRuns: 1000 },
    );
  });

  it("formats generated UTC instants as their local wall-clock time", () => {
    fc.assert(
      fc.property(instant, (date) => {
        const expected = independentLocal(date);
        const iso = date.toISOString();
        const dbStyle = `${iso.slice(0, 10)} ${iso.slice(11, 19)}`;
        const withMillis = `${iso.slice(0, 10)} ${iso.slice(11, 23)}`;
        expect(formatLocalTimestamp(iso)).toBe(expected);
        expect(formatLocalTimestamp(iso.replace(/\.\d{3}Z$/, "Z"))).toBe(expected);
        expect(formatLocalTimestamp(dbStyle)).toBe(expected);
        expect(formatLocalTimestamp(withMillis)).toBe(expected);
        expect(formatLocalTimestamp(`${iso.slice(0, 19)}+00:00`)).toBe(expected);
      }),
      { numRuns: 1000 },
    );
  });
});
