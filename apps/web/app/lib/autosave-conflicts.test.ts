// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

import { describe, expect, it } from "bun:test";
import { basesFromWorkspace, SINGLE_ROW_KEY, toRowVersion, withBase } from "./autosave-conflicts";

describe("basesFromWorkspace", () => {
  it("gives the conclusion a null base when no row is stored (API returns version: null)", () => {
    const bases = basesFromWorkspace({ conclusion: { conclusion_text: null, updatedAt: null, version: null } });
    expect(bases.conclusion.get(SINGLE_ROW_KEY)).toBeNull();
    expect(withBase({ conclusionText: "x" }, bases.conclusion.get(SINGLE_ROW_KEY))).toEqual({
      conclusionText: "x",
      baseVersion: null,
    });
  });

  it("uses the stored conclusion version when a row exists", () => {
    const bases = basesFromWorkspace({
      conclusion: { conclusion_text: "k", updatedAt: "2026-12-04T10:00:00.123Z", version: 7 },
    });
    expect(bases.conclusion.get(SINGLE_ROW_KEY)).toBe(7);
    expect(withBase({ conclusionText: "x" }, 7)).toEqual({ conclusionText: "x", baseVersion: 7 });
  });

  it("gives a detail without a stored row a null base", () => {
    const bases = basesFromWorkspace({ details: [{ field_key: "f1", updatedAt: null, version: null }] });
    expect(bases.details.get("f1")).toBeNull();
  });

  it("ignores updatedAt stamps: only the version is a base", () => {
    const bases = basesFromWorkspace({
      groupedProcesses: [{ requirements: [{ requirementCode: "PR1", updatedAt: "2026-12-04T10:00:00.123Z" }] }],
    });
    expect(bases.assessments.has("PR1")).toBe(true);
    expect(bases.assessments.get("PR1")).toBeUndefined();
  });
});

describe("toRowVersion", () => {
  it("accepts positive integers", () => {
    expect(toRowVersion(1)).toBe(1);
    expect(toRowVersion("12")).toBe(12);
  });

  it("rejects everything else", () => {
    for (const value of [0, -1, 1.5, "1.5", "", "x", null, undefined, {}, Number.NaN, "2026-12-04T10:00:00Z"]) {
      expect(toRowVersion(value)).toBeNull();
    }
  });
});
