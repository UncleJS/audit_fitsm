// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { describe, expect, it } from "bun:test";
import { copyFromAuditIdOf, copySourceLabel, copySourceOptions, effectiveCopySource } from "./copy-sources";

const audit = (id: number, name: string, date: string, status = "completed", archivedUTC?: string) => ({
  id,
  name,
  status,
  audit_date_UTC: date,
  ...(archivedUTC ? { archived_UTC: archivedUTC } : {}),
});

describe("copySourceLabel", () => {
  it("shows name, yyyy-MM-dd date and status", () => {
    expect(copySourceLabel(audit(1, "Review", "2025-06-15"), false)).toBe("Review - 2025-06-15 - completed");
    expect(copySourceLabel(audit(1, "Review", "2025-06-15 00:00:00", "in_progress"), false)).toBe(
      "Review - 2025-06-15 - in progress",
    );
  });

  it("marks archived audits and never shows a locale date", () => {
    const label = copySourceLabel(audit(2, "Old", "2024-01-31", "draft", "2025-01-01 10:00:00"), true);
    expect(label).toBe("Old - 2024-01-31 - draft (archived)");
    expect(label).not.toMatch(/\d{1,2}\/\d{1,2}\/\d{4}|AM|PM/);
  });

  it("drops an unreadable date instead of showing it", () => {
    expect(copySourceLabel(audit(3, "Odd", "not a date"), false)).toBe("Odd - completed");
  });
});

describe("copySourceOptions", () => {
  it("lists active audits first, then archived, each newest date first", () => {
    const options = copySourceOptions(
      [audit(1, "A 2024", "2024-05-01"), audit(2, "A 2025", "2025-05-01"), audit(3, "A 2025 b", "2025-05-01")],
      [
        audit(4, "X 2023", "2023-05-01", "completed", "2024-01-01"),
        audit(5, "X 2026", "2026-01-01", "draft", "2026-02-01"),
      ],
    );
    expect(options.map((o) => o.id)).toEqual([3, 2, 1, 5, 4]);
    expect(options[3].label.endsWith("(archived)")).toBe(true);
  });

  it("lists an ID present in both lists once, as active", () => {
    const options = copySourceOptions([audit(7, "Both", "2025-01-01")], [audit(7, "Both", "2025-01-01", "draft", "x")]);
    expect(options).toEqual([{ id: 7, label: "Both - 2025-01-01 - completed" }]);
  });

  it("does not reorder the caller's arrays", () => {
    const active = [audit(1, "a", "2020-01-01"), audit(2, "b", "2021-01-01")];
    copySourceOptions(active, []);
    expect(active.map((a) => a.id)).toEqual([1, 2]);
  });
});

describe("copyFromAuditIdOf", () => {
  it("maps the empty choice to undefined and a positive ID to a number", () => {
    expect(copyFromAuditIdOf("")).toBeUndefined();
    expect(copyFromAuditIdOf("42")).toBe(42);
  });

  it("rejects anything that is not a positive safe integer", () => {
    for (const value of ["0", "-1", "1.5", "01", "abc", " 4", "99999999999999999"]) {
      expect(copyFromAuditIdOf(value)).toBeUndefined();
    }
  });
});

describe("effectiveCopySource", () => {
  const options = [
    { id: 7, label: "a" },
    { id: 12, label: "b" },
  ];
  it("keeps a listed audit", () => {
    expect(effectiveCopySource(options, "12")).toBe("12");
  });
  it("drops a stale or unlisted choice", () => {
    expect(effectiveCopySource(options, "99")).toBe("");
    expect(effectiveCopySource([], "7")).toBe("");
    expect(effectiveCopySource(options, "07")).toBe("");
  });
  it("keeps no choice as no choice", () => {
    expect(effectiveCopySource(options, "")).toBe("");
  });
});
