// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { describe, expect, it } from "bun:test";
import { hasOrgRole, isSystemAdmin } from "./roles";

describe("hasOrgRole", () => {
  const lead = { orgRoles: { "3": ["lead_auditor"], "4": ["viewer"] } };

  it("honours the role order within the client", () => {
    expect(hasOrgRole(lead, 3, "viewer")).toBe(true);
    expect(hasOrgRole(lead, 3, "lead_auditor")).toBe(true);
    expect(hasOrgRole(lead, 3, "org_admin")).toBe(false);
    expect(hasOrgRole(lead, 4, "lead_auditor")).toBe(false);
  });

  it("gives nothing in another client or without a session", () => {
    expect(hasOrgRole(lead, 5, "viewer")).toBe(false);
    expect(hasOrgRole(lead, null, "viewer")).toBe(false);
    expect(hasOrgRole(null, 3, "viewer")).toBe(false);
  });

  it("ignores unknown role codes", () => {
    expect(hasOrgRole({ orgRoles: { "3": ["owner"] } }, 3, "viewer")).toBe(false);
  });

  it("lets a system admin through in every client", () => {
    const admin = { orgRoles: { "1": ["system_admin"] } };
    expect(isSystemAdmin(admin)).toBe(true);
    expect(hasOrgRole(admin, 99, "org_admin")).toBe(true);
    expect(hasOrgRole(admin, null, "lead_auditor")).toBe(true);
    expect(isSystemAdmin(lead)).toBe(false);
  });
});
