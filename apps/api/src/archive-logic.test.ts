// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { describe, expect, it } from "bun:test";
import { auditFieldChange, parseArchivedFlag } from "./archive-logic";

describe("parseArchivedFlag", () => {
  it("defaults to the active list", () => {
    expect(parseArchivedFlag(undefined)).toBe(false);
    expect(parseArchivedFlag("0")).toBe(false);
  });

  it("selects the archived list with 1", () => {
    expect(parseArchivedFlag("1")).toBe(true);
  });

  it("rejects anything else", () => {
    for (const value of ["", "true", "yes", "2", " 1", "01", ["1"], 1, true, null]) {
      expect(parseArchivedFlag(value)).toBeNull();
    }
  });
});

describe("auditFieldChange", () => {
  const before = { name: "Q1 audit", auditDate: "2026-03-31" };

  it("returns null when nothing changes", () => {
    expect(auditFieldChange(before, {})).toBeNull();
    expect(auditFieldChange(before, { name: "Q1 audit" })).toBeNull();
    expect(auditFieldChange(before, { name: "Q1 audit", auditDate: "2026-03-31" })).toBeNull();
  });

  it("logs only the changed field", () => {
    expect(auditFieldChange(before, { name: "Q2 audit", auditDate: "2026-03-31" })).toEqual({
      after: { name: "Q2 audit", auditDate: "2026-03-31" },
      old: { name: "Q1 audit" },
      new: { name: "Q2 audit" },
    });
  });

  it("keeps the stored value of a field that is not sent", () => {
    expect(auditFieldChange(before, { auditDate: "2026-04-01" })).toEqual({
      after: { name: "Q1 audit", auditDate: "2026-04-01" },
      old: { auditDate: "2026-03-31" },
      new: { auditDate: "2026-04-01" },
    });
  });

  it("logs both fields when both change", () => {
    const change = auditFieldChange(before, { name: "Renamed", auditDate: "2027-01-02" });
    expect(change?.old).toEqual(before);
    expect(change?.new).toEqual({ name: "Renamed", auditDate: "2027-01-02" });
  });

  it("treats a case-only rename as a change", () => {
    expect(auditFieldChange(before, { name: "q1 audit" })?.new).toEqual({ name: "q1 audit" });
  });
});
