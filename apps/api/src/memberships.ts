// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

export type MembershipRow = { orgId: number; roleCode: string; active: boolean };

export type MembershipSummary = {
  /** Orgs with at least one membership row, active or archived. */
  anyOrgIds: number[];
  /** Orgs with at least one active role (active membership row and active role). */
  activeOrgIds: number[];
  /** Holds an active system_admin role in any org. */
  isSystemAdmin: boolean;
  /** Active role codes per org. */
  activeRoleCodesByOrg: Map<number, string[]>;
};

export const summarizeMemberships = (rows: MembershipRow[]): MembershipSummary => {
  const anyOrgIds = new Set<number>();
  const activeRoleCodesByOrg = new Map<number, string[]>();
  let isSystemAdmin = false;
  for (const row of rows) {
    anyOrgIds.add(row.orgId);
    if (!row.active) continue;
    const codes = activeRoleCodesByOrg.get(row.orgId) ?? [];
    if (!codes.includes(row.roleCode)) codes.push(row.roleCode);
    activeRoleCodesByOrg.set(row.orgId, codes);
    if (row.roleCode === "system_admin") isSystemAdmin = true;
  }
  return {
    anyOrgIds: Array.from(anyOrgIds),
    activeOrgIds: Array.from(activeRoleCodesByOrg.keys()),
    isSystemAdmin,
    activeRoleCodesByOrg,
  };
};
