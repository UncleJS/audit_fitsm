// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

import { describe, expect, it } from "bun:test";
import { basesFromWorkspace, SINGLE_ROW_KEY, withBase } from "./autosave-conflicts";

describe("basesFromWorkspace", () => {
  it("gives the conclusion a null base when no row is stored (API returns updatedAt: null)", () => {
    const bases = basesFromWorkspace({ conclusion: { conclusion_text: null, updatedAt: null } });
    expect(bases.conclusion.get(SINGLE_ROW_KEY)).toBeNull();
    expect(withBase({ conclusionText: "x" }, bases.conclusion.get(SINGLE_ROW_KEY))).toEqual({
      conclusionText: "x",
      baseUpdatedUTC: null,
    });
  });

  it("uses the stored conclusion stamp when a row exists", () => {
    const bases = basesFromWorkspace({ conclusion: { conclusion_text: "k", updatedAt: "2026-12-04T10:00:00.123Z" } });
    expect(bases.conclusion.get(SINGLE_ROW_KEY)).toBe("2026-12-04T10:00:00.123Z");
  });

  it("gives a detail without a stored row a null base", () => {
    const bases = basesFromWorkspace({ details: [{ field_key: "f1", updatedAt: null }] });
    expect(bases.details.get("f1")).toBeNull();
  });
});
