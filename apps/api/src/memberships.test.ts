// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { describe, expect, it } from "bun:test";
import {
  PASSWORD_RESET_FORBIDDEN,
  type PasswordResetCaller,
  passwordResetAccountConflict,
  passwordResetDenial,
  summarizeMemberships,
} from "./memberships";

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

describe("passwordResetDenial", () => {
  const sysadmin: PasswordResetCaller = { userId: 1, isSystemAdmin: true, adminOrgIds: [] };
  const orgAdminOf1: PasswordResetCaller = { userId: 2, isSystemAdmin: false, adminOrgIds: [1] };
  const orgAdminOf1And2: PasswordResetCaller = { userId: 3, isSystemAdmin: false, adminOrgIds: [1, 2] };
  const member = (rows: Array<[number, string, boolean?]>) =>
    summarizeMemberships(rows.map(([orgId, roleCode, active]) => ({ orgId, roleCode, active: active ?? true })));

  it("allows an org_admin to reset a plain member of their org", () => {
    expect(passwordResetDenial(orgAdminOf1, 1, 10, member([[1, "viewer"]]))).toBeNull();
    expect(passwordResetDenial(orgAdminOf1, 1, 10, member([[1, "org_admin"]]))).toBeNull();
  });

  it("answers 404 for a missing user or one outside the org (org_admin)", () => {
    expect(passwordResetDenial(orgAdminOf1, 1, 10, null)?.status).toBe(404);
    expect(passwordResetDenial(orgAdminOf1, 1, 10, member([]))?.status).toBe(404);
    expect(passwordResetDenial(orgAdminOf1, 1, 10, member([[2, "viewer"]]))?.status).toBe(404);
    expect(passwordResetDenial(sysadmin, 1, 10, null)?.status).toBe(404);
  });

  it("lets a system admin reach users outside the org, like the roles PUT", () => {
    expect(passwordResetDenial(sysadmin, 1, 10, member([[2, "viewer"]]))).toBeNull();
    expect(passwordResetDenial(sysadmin, 1, 10, member([]))).toBeNull();
  });

  it("denies a caller who is not org_admin of the org", () => {
    expect(passwordResetDenial(orgAdminOf1, 2, 10, member([[2, "viewer"]]))?.status).toBe(403);
    const viewer: PasswordResetCaller = { userId: 4, isSystemAdmin: false, adminOrgIds: [] };
    expect(passwordResetDenial(viewer, 1, 10, member([[1, "viewer"]]))?.status).toBe(403);
  });

  it("denies resetting your own password", () => {
    expect(passwordResetDenial(orgAdminOf1, 1, 2, member([[1, "org_admin"]]))?.status).toBe(403);
    expect(passwordResetDenial(sysadmin, 1, 1, member([[1, "system_admin"]]))?.status).toBe(403);
  });

  it("denies resetting any system admin, also for another system admin", () => {
    const target = member([[1, "system_admin"]]);
    expect(passwordResetDenial(orgAdminOf1, 1, 10, target)?.status).toBe(403);
    expect(passwordResetDenial(sysadmin, 1, 10, target)?.status).toBe(403);
    // An archived system_admin role does not count.
    expect(
      passwordResetDenial(
        orgAdminOf1,
        1,
        10,
        member([
          [1, "viewer"],
          [1, "system_admin", false],
        ]),
      ),
    ).toBeNull();
  });

  it("denies an org_admin when the target has an active role in an org they do not administer", () => {
    const target = member([
      [1, "viewer"],
      [2, "auditor"],
    ]);
    expect(passwordResetDenial(orgAdminOf1, 1, 10, target)?.status).toBe(403);
    expect(passwordResetDenial(orgAdminOf1And2, 1, 10, target)).toBeNull();
    expect(passwordResetDenial(sysadmin, 1, 10, target)).toBeNull();
    // Archived roles elsewhere grant no access, so they do not block the reset.
    expect(
      passwordResetDenial(
        orgAdminOf1,
        1,
        10,
        member([
          [1, "viewer"],
          [2, "auditor", false],
        ]),
      ),
    ).toBeNull();
  });

  it("requires an active membership in the org for an org_admin, but not for a system admin", () => {
    const archivedHere = member([[1, "viewer", false]]);
    const denial = passwordResetDenial(orgAdminOf1, 1, 10, archivedHere);
    expect(denial?.status).toBe(403);
    expect(denial?.reason).toBe("no_active_membership");
    expect(passwordResetDenial(sysadmin, 1, 10, archivedHere)).toBeNull();
  });

  it("gives non-system-admin callers one generic 403 message and keeps the reason for the log", () => {
    const cases = [
      passwordResetDenial(orgAdminOf1, 2, 10, member([[2, "viewer"]])),
      passwordResetDenial(orgAdminOf1, 1, 2, member([[1, "org_admin"]])),
      passwordResetDenial(orgAdminOf1, 1, 10, member([[1, "system_admin"]])),
      passwordResetDenial(orgAdminOf1, 1, 10, member([[1, "viewer", false]])),
      passwordResetDenial(
        orgAdminOf1,
        1,
        10,
        member([
          [1, "viewer"],
          [2, "auditor"],
        ]),
      ),
    ];
    expect(cases.map((denial) => denial?.error)).toEqual(Array(cases.length).fill(PASSWORD_RESET_FORBIDDEN));
    expect(cases.map((denial) => denial?.reason)).toEqual([
      "not_org_admin",
      "self",
      "target_system_admin",
      "no_active_membership",
      "roles_in_other_client",
    ]);
    // A system admin gets the precise reason.
    expect(passwordResetDenial(sysadmin, 1, 10, member([[1, "system_admin"]]))?.error).toBe(
      "System administrator passwords cannot be reset",
    );
  });
});

describe("passwordResetAccountConflict", () => {
  it("allows only an active local account", () => {
    expect(passwordResetAccountConflict({ authProvider: "local", isActive: true })).toBeNull();
    expect(passwordResetAccountConflict({ authProvider: "oidc", isActive: true })).toMatch(/local password/);
    expect(passwordResetAccountConflict({ authProvider: "local", isActive: false })).toMatch(/inactive/);
  });
});
