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

/** The caller of an admin password reset, as far as the rule below needs it. */
export type PasswordResetCaller = {
  userId: number;
  /** Holds an active system_admin role. */
  isSystemAdmin: boolean;
  /** Orgs where the caller holds org_admin (or higher). */
  adminOrgIds: number[];
};

export type PasswordResetDenial = {
  status: 403 | 404;
  /** The answer sent to the caller. */
  error: string;
  /** The precise reason, for the [security] log only. */
  reason: string;
};

/** The one answer every non-system-admin caller gets for a denied reset, whatever the reason. */
export const PASSWORD_RESET_FORBIDDEN = "You cannot reset this user's password";

/**
 * Whether `caller` may reset the password of `targetUserId` through org `orgId` (PUT
 * /orgs/:orgId/users/:userId/password); null means allowed. `target` is the target's membership summary, or null
 * when the user does not exist. Checked in this order:
 *
 * 1. 404 when the user does not exist, or (for an org_admin) has no membership, active or archived, in `orgId`.
 *    Both look the same, like the roles PUT, so the endpoint cannot be used to probe user IDs.
 * 2. 403 when the caller is not org_admin of `orgId` (the route checks this first; repeated here so the rule is
 *    complete on its own).
 * 3. 403 for the caller's own account: the self-service PUT /me/password requires the current password.
 * 4. 403 when the target is a system administrator, for every caller (including other system administrators).
 * 5. 403 for an org_admin when the target has no active role in `orgId` (only an archived membership).
 * 6. 403 for an org_admin when the target holds an active role in any org the caller does not administer:
 *    otherwise an org_admin of one client could take over an account that has access to another client.
 *
 * A system administrator gets the precise reason as the error. Everyone else gets PASSWORD_RESET_FORBIDDEN for
 * every 403, so the answer does not reveal whether the target is a system administrator or has roles elsewhere.
 */
export const passwordResetDenial = (
  caller: PasswordResetCaller,
  orgId: number,
  targetUserId: number,
  target: MembershipSummary | null,
): PasswordResetDenial | null => {
  if (!target || (!caller.isSystemAdmin && !target.anyOrgIds.includes(orgId))) {
    return { status: 404, error: "Not found", reason: "not_found" };
  }
  const forbidden = (reason: string, detail: string): PasswordResetDenial => ({
    status: 403,
    error: caller.isSystemAdmin ? detail : PASSWORD_RESET_FORBIDDEN,
    reason,
  });
  if (!caller.isSystemAdmin && !caller.adminOrgIds.includes(orgId)) {
    return forbidden("not_org_admin", "Forbidden");
  }
  if (targetUserId === caller.userId) {
    return forbidden("self", "Use PUT /me/password to change your own password");
  }
  if (target.isSystemAdmin) {
    return forbidden("target_system_admin", "System administrator passwords cannot be reset");
  }
  if (!caller.isSystemAdmin && !target.activeOrgIds.includes(orgId)) {
    return forbidden("no_active_membership", "User has no active role in this client");
  }
  if (!caller.isSystemAdmin && target.activeOrgIds.some((id) => !caller.adminOrgIds.includes(id))) {
    return forbidden("roles_in_other_client", "User has roles in a client you do not administer");
  }
  return null;
};

/** The account itself must sign in with an active local password; otherwise a reset answers 409 with this error. */
export const passwordResetAccountConflict = (account: { authProvider: string; isActive: boolean }): string | null => {
  if (account.authProvider !== "local") return "User does not sign in with a local password";
  if (!account.isActive) return "User account is inactive";
  return null;
};
