// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

/** The API's role order (apps/api/src/rbac.ts): each role includes the ones before it. */
const ROLE_ORDER = ["viewer", "auditor", "lead_auditor", "org_admin", "system_admin"] as const;
export type RoleCode = (typeof ROLE_ORDER)[number];

type RoleSource = { orgRoles: Record<string, string[]> } | null | undefined;

const rankOf = (role: string): number => ROLE_ORDER.indexOf(role as RoleCode);

/** True when the user holds system_admin in any client (it applies to every client). */
export const isSystemAdmin = (me: RoleSource): boolean =>
  !!me && Object.values(me.orgRoles).some((roles) => roles.includes("system_admin"));

/**
 * Mirrors the API's hasOrgRole: true when the user's best role in `orgId` is at least `min`, or the user is a
 * system admin. Only decides which controls to show; the API still checks every request.
 */
export const hasOrgRole = (me: RoleSource, orgId: number | null | undefined, min: RoleCode): boolean => {
  if (!me) return false;
  if (isSystemAdmin(me)) return true;
  if (orgId === null || orgId === undefined) return false;
  const roles = me.orgRoles[String(orgId)] ?? [];
  return roles.some((role) => rankOf(role) >= rankOf(min));
};
