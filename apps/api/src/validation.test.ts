// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { describe, expect, it } from "bun:test";
import {
  contentLengthExceeds,
  dbUtcToIso,
  dbUtcToMs,
  exportIdsToPrune,
  invalidIdParams,
  isConcurrencyConflict,
  isoToMs,
  isRealCalendarDate,
  isRowConflict,
  PayloadTooLargeError,
  parseIdParam,
  readBodyTextWithLimit,
  rowVersionOf,
  unknownValues,
} from "./validation";

const streamOf = (...parts: string[]): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(new TextEncoder().encode(part));
      controller.close();
    },
  });

describe("parseIdParam", () => {
  it("accepts positive decimal safe integers", () => {
    expect(parseIdParam("1")).toBe(1);
    expect(parseIdParam("42")).toBe(42);
    expect(parseIdParam("007")).toBe(7);
    expect(parseIdParam("9007199254740991")).toBe(9007199254740991);
  });

  it("rejects everything else", () => {
    for (const value of [
      "",
      "0",
      "-1",
      "+1",
      "1.0",
      "1e3",
      " 1",
      "1 ",
      "0x10",
      "abc",
      "NaN",
      "Infinity",
      "9007199254740992",
      "12345678901234567",
      undefined,
      null,
      5,
    ]) {
      expect(parseIdParam(value)).toBeNull();
    }
  });

  it("lists only invalid known ID params", () => {
    expect(invalidIdParams({ orgId: "1", auditId: "x", other: "y" })).toEqual(["auditId"]);
    expect(invalidIdParams({ userId: "3", exportId: "-2", assessmentId: "1.5" })).toEqual(["assessmentId", "exportId"]);
    expect(invalidIdParams(undefined)).toEqual([]);
    expect(invalidIdParams({})).toEqual([]);
  });
});

describe("isRealCalendarDate", () => {
  it("accepts real dates in 1900..2999", () => {
    expect(isRealCalendarDate("2026-11-08")).toBe(true);
    expect(isRealCalendarDate("2024-02-29")).toBe(true);
    expect(isRealCalendarDate("2000-02-29")).toBe(true);
    expect(isRealCalendarDate("1900-01-01")).toBe(true);
    expect(isRealCalendarDate("2999-12-31")).toBe(true);
  });

  it("rejects impossible dates, out-of-range years and other formats", () => {
    for (const value of [
      "2026-02-30",
      "2025-02-29",
      "1900-02-29",
      "2026-13-01",
      "2026-00-10",
      "2026-04-31",
      "2026-01-00",
      "1899-12-31",
      "3000-01-01",
      "0000-01-01",
      "2026-1-1",
      "2026/01/01",
      "2026-01-01T00:00:00Z",
      "",
    ]) {
      expect(isRealCalendarDate(value)).toBe(false);
    }
  });
});

describe("DB UTC and ISO conversion", () => {
  it("parses DATETIME(3) strings as UTC", () => {
    expect(dbUtcToMs("2026-11-08 14:05:09.123")).toBe(Date.UTC(2026, 10, 8, 14, 5, 9, 123));
    expect(dbUtcToMs("2026-11-08 14:05:09")).toBe(Date.UTC(2026, 10, 8, 14, 5, 9, 0));
    expect(dbUtcToMs("2026-11-08 14:05:09.1")).toBe(Date.UTC(2026, 10, 8, 14, 5, 9, 100));
    expect(dbUtcToMs("2026-11-08 14:05:09.123456")).toBe(Date.UTC(2026, 10, 8, 14, 5, 9, 123));
    expect(dbUtcToIso("2026-11-08 14:05:09.120")).toBe("2026-11-08T14:05:09.120Z");
  });

  it("returns null for missing or invalid values", () => {
    expect(dbUtcToMs(null)).toBeNull();
    expect(dbUtcToMs(undefined)).toBeNull();
    expect(dbUtcToMs("not a date")).toBeNull();
    expect(dbUtcToIso(null)).toBeNull();
  });

  it("parses strict ISO instants only", () => {
    expect(isoToMs("2026-11-08T14:05:09.123Z")).toBe(Date.UTC(2026, 10, 8, 14, 5, 9, 123));
    expect(isoToMs("2026-11-08T16:05:09.123+02:00")).toBe(Date.UTC(2026, 10, 8, 14, 5, 9, 123));
    expect(isoToMs("2026-11-08T14:05:09.123456789Z")).toBe(Date.UTC(2026, 10, 8, 14, 5, 9, 123));
    expect(isoToMs("2026-11-08T14:05:09Z")).toBe(Date.UTC(2026, 10, 8, 14, 5, 9, 0));
    expect(isoToMs("2026-11-08 14:05:09")).toBeNull();
    expect(isoToMs("2026-11-08T14:05:09")).toBeNull();
    expect(isoToMs("yesterday")).toBeNull();
    expect(isoToMs(123)).toBeNull();
  });
});

describe("isConcurrencyConflict", () => {
  it("treats an omitted base as last write wins", () => {
    expect(isConcurrencyConflict(undefined, "2026-11-08 14:05:09.123")).toBe(false);
    expect(isConcurrencyConflict(undefined, null)).toBe(false);
  });

  it("treats a null base as 'no row seen'", () => {
    expect(isConcurrencyConflict(null, null)).toBe(false);
    expect(isConcurrencyConflict(null, "2026-11-08 14:05:09.123")).toBe(true);
  });

  it("compares at millisecond precision", () => {
    expect(isConcurrencyConflict("2026-11-08T14:05:09.123Z", "2026-11-08 14:05:09.123")).toBe(false);
    expect(isConcurrencyConflict("2026-11-08T14:05:09.124Z", "2026-11-08 14:05:09.123")).toBe(true);
    expect(isConcurrencyConflict("2026-11-08T14:05:09Z", "2026-11-08 14:05:09.000")).toBe(false);
    expect(isConcurrencyConflict("2026-11-08T14:05:09.123Z", null)).toBe(true);
    expect(isConcurrencyConflict("garbage", "2026-11-08 14:05:09.123")).toBe(true);
  });
});

describe("isRowConflict", () => {
  const row = { version: 3, updatedUTC: "2026-11-08 14:05:09.123" };

  it("treats a request without any base as last write wins", () => {
    expect(isRowConflict({}, row)).toBe(false);
    expect(isRowConflict({}, null)).toBe(false);
  });

  it("compares baseVersion with the stored row_version", () => {
    expect(isRowConflict({ baseVersion: 3 }, row)).toBe(false);
    expect(isRowConflict({ baseVersion: 2 }, row)).toBe(true);
    expect(isRowConflict({ baseVersion: 4 }, row)).toBe(true);
    expect(isRowConflict({ baseVersion: 3 }, { version: "3", updatedUTC: null })).toBe(false);
    expect(isRowConflict({ baseVersion: 1 }, null)).toBe(true);
  });

  it("treats a null baseVersion as 'no row seen'", () => {
    expect(isRowConflict({ baseVersion: null }, null)).toBe(false);
    expect(isRowConflict({ baseVersion: null }, row)).toBe(true);
  });

  it("detects two commits in the same millisecond, which the stamp check cannot", () => {
    const afterSecondCommit = { version: 4, updatedUTC: row.updatedUTC };
    expect(isRowConflict({ baseUpdatedUTC: "2026-11-08T14:05:09.123Z" }, afterSecondCommit)).toBe(false);
    expect(isRowConflict({ baseVersion: 3 }, afterSecondCommit)).toBe(true);
  });

  it("uses baseVersion over baseUpdatedUTC when both are sent", () => {
    expect(isRowConflict({ baseVersion: 3, baseUpdatedUTC: "2000-01-01T00:00:00.000Z" }, row)).toBe(false);
    expect(isRowConflict({ baseVersion: 2, baseUpdatedUTC: "2026-11-08T14:05:09.123Z" }, row)).toBe(true);
  });

  it("falls back to baseUpdatedUTC without baseVersion", () => {
    expect(isRowConflict({ baseUpdatedUTC: "2026-11-08T14:05:09.123Z" }, row)).toBe(false);
    expect(isRowConflict({ baseUpdatedUTC: "2026-11-08T14:05:09.124Z" }, row)).toBe(true);
    expect(isRowConflict({ baseUpdatedUTC: null }, row)).toBe(true);
    expect(isRowConflict({ baseUpdatedUTC: null }, null)).toBe(false);
  });
});

describe("rowVersionOf", () => {
  it("accepts positive integers from numbers and strings", () => {
    expect(rowVersionOf(1)).toBe(1);
    expect(rowVersionOf("42")).toBe(42);
  });

  it("rejects missing, zero, negative and non-integer values", () => {
    for (const value of [null, undefined, "", 0, -1, 1.5, "x", Number.NaN]) expect(rowVersionOf(value)).toBeNull();
  });
});

describe("request body limits", () => {
  it("detects declared lengths over the limit", () => {
    expect(contentLengthExceeds(null, 10)).toBe(false);
    expect(contentLengthExceeds("10", 10)).toBe(false);
    expect(contentLengthExceeds("11", 10)).toBe(true);
    expect(contentLengthExceeds(" 11 ", 10)).toBe(true);
    expect(contentLengthExceeds("abc", 10)).toBe(false);
    expect(contentLengthExceeds("99999999999999999999999", 10)).toBe(true);
    expect(contentLengthExceeds("0000000000000000000005", 10)).toBe(false);
  });

  it("reads bodies up to the limit and refuses larger ones", async () => {
    expect(await readBodyTextWithLimit(streamOf("ab", "cd"), 4)).toBe("abcd");
    expect(await readBodyTextWithLimit(null, 4)).toBe("");
    await expect(readBodyTextWithLimit(streamOf("ab", "cde"), 4)).rejects.toBeInstanceOf(PayloadTooLargeError);
  });

  it("decodes multi-byte characters split across chunks", async () => {
    const bytes = new TextEncoder().encode("é");
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, 1));
        controller.enqueue(bytes.slice(1));
        controller.close();
      },
    });
    expect(await readBodyTextWithLimit(stream, 10)).toBe("é");
  });
});

describe("exportIdsToPrune", () => {
  it("keeps the newest N", () => {
    expect(exportIdsToPrune([9, 8, 7, 6], 2)).toEqual([7, 6]);
    expect(exportIdsToPrune([9, 8], 10)).toEqual([]);
    expect(exportIdsToPrune([], 3)).toEqual([]);
  });

  it("always keeps at least the newest export", () => {
    expect(exportIdsToPrune([3, 2, 1], 0)).toEqual([2, 1]);
    expect(exportIdsToPrune([3, 2, 1], -5)).toEqual([2, 1]);
  });
});

describe("unknownValues", () => {
  it("returns unique unknown values in first-seen order", () => {
    const known = new Set(["a", "b"]);
    expect(unknownValues(["a", "x", "b", "y", "x"], known)).toEqual(["x", "y"]);
    expect(unknownValues(["a"], known)).toEqual([]);
    expect(unknownValues([], new Map())).toEqual([]);
  });
});
