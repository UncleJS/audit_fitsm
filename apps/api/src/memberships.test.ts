// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { describe, expect, it } from "bun:test";
import { summarizeMemberships } from "./memberships";

describe("summarizeMemberships", () => {
  it("returns empty sets for a user without memberships", () => {
    const summary = summarizeMemberships([]);
    expect(summary.anyOrgIds).toEqual([]);
    expect(summary.activeOrgIds).toEqual([]);
    expect(summary.isSystemAdmin).toBe(false);
  });

  it("separates archived from active memberships", () => {
    const summary = summarizeMemberships([
      { orgId: 1, roleCode: "auditor", active: false },
      { orgId: 2, roleCode: "viewer", active: true },
      { orgId: 2, roleCode: "viewer", active: true },
      { orgId: 2, roleCode: "auditor", active: true },
    ]);
    expect(summary.anyOrgIds.sort()).toEqual([1, 2]);
    expect(summary.activeOrgIds).toEqual([2]);
    expect(summary.activeRoleCodesByOrg.get(2)).toEqual(["viewer", "auditor"]);
    expect(summary.activeRoleCodesByOrg.has(1)).toBe(false);
    expect(summary.isSystemAdmin).toBe(false);
  });

  it("flags only an active system_admin role", () => {
    expect(summarizeMemberships([{ orgId: 1, roleCode: "system_admin", active: false }]).isSystemAdmin).toBe(false);
    expect(summarizeMemberships([{ orgId: 1, roleCode: "system_admin", active: true }]).isSystemAdmin).toBe(true);
  });
});
