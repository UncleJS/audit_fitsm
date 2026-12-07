// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import type { AppBase } from "../app-base";
import { parseArchivedFlag } from "../archive-logic";
import {
  type MembershipRow,
  type MembershipSummary,
  PASSWORD_RESET_FORBIDDEN,
  type PasswordResetCaller,
  passwordResetAccountConflict,
  passwordResetDenial,
  summarizeMemberships,
} from "../memberships";
import { resetUserPasswordSchema } from "../password-policy";
import type { AuthPayload, Queryable, RowDataPacket } from "../support";
import {
  activeOrgExists,
  affectedRowsOf,
  createClientSchema,
  createOrgUserSchema,
  db,
  forbidden,
  getAccessibleOrgIds,
  hasOrgRole,
  hasPasswordChangedColumns,
  hasRole,
  hasTokenVersionColumn,
  insertIdOf,
  isDuplicateKeyError,
  isSystemAdmin,
  logSecurityEvent,
  notFound,
  orgArchiveState,
  revokeUserSessions,
  unauthorized,
  updateClientSchema,
  updateOrgUserRolesSchema,
  withTransaction,
} from "../support";

/** One answer for every "this email cannot be added" case, so the reason (and the account's org) never leaks. */
const userCreateConflict = { error: "A user with this email address cannot be added to this client" };

// Raised inside a transaction to roll it back and answer with the given status and body.
export class OrgWriteRejected extends Error {
  constructor(
    readonly httpStatus: number,
    readonly body: { error: string },
  ) {
    super(body.error);
  }
}

class PasswordResetRejected extends Error {
  constructor(readonly check: Exclude<PasswordResetCheck, { status: 200 }>) {
    super(check.error);
  }
}

const membershipRowOf = (row: RowDataPacket): MembershipRow => ({
  orgId: Number(row.org_id),
  roleCode: String(row.role_code),
  active: row.membership_archived_UTC === null && row.role_archived_UTC === null,
});

type LockMode = "update" | "share" | "none";
const lockClause = (mode: LockMode) =>
  mode === "update" ? "FOR UPDATE" : mode === "share" ? "LOCK IN SHARE MODE" : "";

/** Reads (and, unless mode is "none", locks) every membership row (active and archived) of a user. */
const readMemberships = async (conn: Queryable, userId: number, mode: LockMode) => {
  const [rows] = await conn.query<RowDataPacket[]>(
    `SELECT our.org_id, our.archived_UTC AS membership_archived_UTC, r.code AS role_code,
            r.archived_UTC AS role_archived_UTC
     FROM org_user_roles our
     JOIN roles r ON r.id = our.role_id
     WHERE our.user_id = ?
     ${lockClause(mode)}`,
    [userId],
  );
  return summarizeMemberships(rows.map(membershipRowOf));
};

/** Locks and summarizes every membership row (active and archived) of a user. */
const lockMemberships = (conn: Queryable, userId: number) => readMemberships(conn, userId, "update");

/** The caller as stored in the database: the same view, built from its current memberships. */
const passwordResetCallerFromDb = (userId: number, memberships: MembershipSummary): PasswordResetCaller => ({
  userId,
  isSystemAdmin: memberships.isSystemAdmin,
  adminOrgIds: [...memberships.activeRoleCodesByOrg.entries()]
    .filter(([, roles]) => hasRole(roles, "org_admin"))
    .map(([orgId]) => orgId),
});

type PasswordResetCheck = { status: 403 | 404 | 409; error: string; reason: string } | { status: 200 };

/**
 * Every check of an admin password reset, against the database rather than the session: the caller's session is
 * still current (token_version), the caller still administers the org, the reset rule (passwordResetDenial) and
 * the account state. Run once without locks before hashing, so a denied request costs no hash, and again with
 * locks inside the write transaction. The caller and target user rows are locked in id order, then their
 * memberships (the caller's shared, the target's exclusive), the same order the roles PUT uses, so the two cannot
 * deadlock.
 */
const checkPasswordReset = async (
  conn: Queryable,
  auth: AuthPayload,
  orgId: number,
  userId: number,
  locking: boolean,
): Promise<PasswordResetCheck> => {
  const tokenVersionColumn = await hasTokenVersionColumn();
  const userRowsById = new Map<number, RowDataPacket>();
  for (const id of [...new Set([auth.sub, userId])].sort((a, b) => a - b)) {
    const [rows] = await conn.query<RowDataPacket[]>(
      `SELECT id, auth_provider, is_active${tokenVersionColumn ? ", token_version" : ""}
       FROM users
       WHERE id = ? AND archived_UTC IS NULL
       LIMIT 1
       ${lockClause(locking ? "update" : "none")}`,
      [id],
    );
    if (rows[0]) userRowsById.set(id, rows[0]);
  }

  const callerRow = userRowsById.get(auth.sub);
  const sessionCurrent =
    callerRow !== undefined &&
    Number(callerRow.is_active) === 1 &&
    (!tokenVersionColumn || Number(callerRow.token_version) === auth.tokenVersion);
  if (!sessionCurrent) {
    return {
      status: 409,
      error: "Your account changed while the reset was being checked. Sign in again and retry.",
      reason: "stale_session",
    };
  }
  const caller = passwordResetCallerFromDb(
    auth.sub,
    await readMemberships(conn, auth.sub, locking && auth.sub !== userId ? "share" : "none"),
  );

  const targetRow = userRowsById.get(userId);
  const target = targetRow ? await readMemberships(conn, userId, locking ? "update" : "none") : null;
  const denial = passwordResetDenial(caller, orgId, userId, target);
  if (denial) return denial;
  const conflict = targetRow
    ? passwordResetAccountConflict({
        authProvider: String(targetRow.auth_provider),
        isActive: Number(targetRow.is_active) === 1,
      })
    : null;
  if (conflict) return { status: 409, error: conflict, reason: "account_state" };
  return { status: 200 };
};

/** The caller as the password reset rule sees it: system admin flag and the orgs it administers. */
const passwordResetCallerOf = (auth: AuthPayload): PasswordResetCaller => ({
  userId: auth.sub,
  isSystemAdmin: isSystemAdmin(auth),
  adminOrgIds: Object.entries(auth.orgRoles)
    .filter(([, roles]) => hasRole(roles, "org_admin"))
    .map(([orgId]) => Number(orgId))
    .filter((value) => Number.isSafeInteger(value)),
});

export type OrgUserCreateInput = {
  orgId: number;
  email: string;
  displayName: string;
  passwordHash: string;
  roleIds: number[];
  createdBy: number;
  callerIsSystemAdmin: boolean;
};

/**
 * The transactional part of POST /orgs/:orgId/users; `conn` must be inside a transaction.
 *
 * The email is looked up with a plain (non-locking) read. A locking read of a missing email would take a gap lock,
 * and two concurrent creates holding the same gap deadlock on their INSERTs (a 500 once the retries run out).
 * Instead a new email is simply inserted: a concurrent create of the same email waits on the unique index and then
 * fails with a duplicate-key error, which the route answers with the same generic 409 as every other conflict.
 * An existing account is locked by primary key (a record lock, no gap) and re-checked before roles are granted.
 */
export const createOrAttachOrgUser = async (
  conn: Queryable,
  input: OrgUserCreateInput,
  revokeSessions: (userId: number, executor: Queryable) => Promise<void> = revokeUserSessions,
): Promise<{ userId: number; existingUser: boolean }> => {
  const findSql = "SELECT id FROM users WHERE active_email = ? LIMIT 1";
  const [existingUsers] = await conn.query<RowDataPacket[]>(findSql, [input.email]);
  const existingUserId = existingUsers.length ? Number(existingUsers[0]?.id) : null;

  if (existingUserId !== null) {
    // Lock the account row and re-check, on the latest committed version, that it still holds this email.
    const [lockedUsers] = await conn.query<RowDataPacket[]>(
      "SELECT id, (active_email = ?) AS still_active FROM users WHERE id = ? FOR UPDATE",
      [input.email, existingUserId],
    );
    if (Number(lockedUsers[0]?.still_active) !== 1) throw new OrgWriteRejected(409, userCreateConflict);

    // Existing account: this endpoint only grants roles. It never touches the password or display name,
    // otherwise an org_admin could take over any account (including a system_admin) by "re-creating" it.
    const memberships = await lockMemberships(conn, existingUserId);
    const conflict =
      memberships.isSystemAdmin ||
      memberships.activeOrgIds.some((id) => id !== input.orgId) ||
      (!memberships.anyOrgIds.includes(input.orgId) && !input.callerIsSystemAdmin);
    if (conflict) throw new OrgWriteRejected(409, userCreateConflict);
  }

  let targetUserId = existingUserId;
  if (targetUserId === null) {
    // A duplicate-key error here (a concurrent create of the same email won) propagates to the route.
    const [insertUser] = await conn.execute(
      `INSERT INTO users (email, password_hash, display_name, auth_provider)
       VALUES (?, ?, ?, 'local')`,
      [input.email, input.passwordHash, input.displayName],
    );
    targetUserId = insertIdOf(insertUser);
  }

  for (const roleId of input.roleIds) {
    await conn.execute(
      `INSERT INTO org_user_roles (org_id, user_id, role_id, created_by)
       VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE archived_UTC = NULL, created_UTC = org_user_roles.created_UTC`,
      [input.orgId, targetUserId, roleId, input.createdBy],
    );
  }

  if (existingUserId !== null) {
    // Role set changed: existing sessions must pick up the new roles on their next login.
    await revokeSessions(existingUserId, conn);
  }
  return { userId: targetUserId, existingUser: existingUserId !== null };
};

// A system admin passes the org role check for any orgId, so the org routes call activeOrgExists: a missing org
// would otherwise reach the INSERT and fail its foreign key (a generic 400), and an archived client is unreachable.

const DUPLICATE_CLIENT_MESSAGE = "Client already exists";

/** An active client other than `exceptOrgId` already uses this name. */
const activeClientNameTaken = async (name: string, exceptOrgId: number): Promise<boolean> => {
  const [rows] = await db.query<RowDataPacket[]>(
    "SELECT id FROM organizations WHERE name = ? AND archived_UTC IS NULL AND id <> ? LIMIT 1",
    [name, exceptOrgId],
  );
  return rows.length > 0;
};

export const registerOrgRoutes = (app: AppBase): AppBase =>
  app
    .get("/clients", async ({ auth, query, set }) => {
      if (!auth) {
        set.status = 401;
        return unauthorized;
      }
      const archived = parseArchivedFlag(query?.archived);
      if (archived === null) {
        set.status = 400;
        return { error: "Invalid query parameter", details: { archived: ["Use 0 or 1"] } };
      }

      if (archived) {
        // Only a system admin can restore a client, so only a system admin lists archived ones.
        if (!isSystemAdmin(auth)) {
          set.status = 403;
          return forbidden;
        }
        const [rows] = await db.query<RowDataPacket[]>(
          `SELECT id, name, created_UTC, updated_UTC, archived_UTC
         FROM organizations
         WHERE archived_UTC IS NOT NULL
         ORDER BY archived_UTC DESC, id DESC`,
        );
        return rows;
      }

      if (isSystemAdmin(auth)) {
        const [rows] = await db.query<RowDataPacket[]>(
          `SELECT id, name, created_UTC, updated_UTC
         FROM organizations
         WHERE archived_UTC IS NULL
         ORDER BY name ASC`,
        );
        return rows;
      }

      const orgIds = getAccessibleOrgIds(auth);
      if (!orgIds.length) {
        return [];
      }

      const placeholders = orgIds.map(() => "?").join(",");
      const [rows] = await db.query<RowDataPacket[]>(
        `SELECT id, name, created_UTC, updated_UTC
       FROM organizations
       WHERE archived_UTC IS NULL AND id IN (${placeholders})
       ORDER BY name ASC`,
        orgIds,
      );

      return rows;
    })
    .post("/clients", async ({ auth, body, set }) => {
      const parsed = createClientSchema.safeParse(body);

      if (!auth) {
        set.status = 401;
        return unauthorized;
      }
      if (!isSystemAdmin(auth)) {
        set.status = 403;
        return forbidden;
      }
      if (!parsed.success) {
        set.status = 400;
        return { error: "Invalid client payload", details: parsed.error.flatten() };
      }
      const clientName = parsed.data.name;

      const [existingRows] = await db.query<RowDataPacket[]>(
        `SELECT id
       FROM organizations
       WHERE name = ? AND archived_UTC IS NULL
       LIMIT 1`,
        [clientName],
      );

      if (existingRows.length) {
        set.status = 409;
        return { error: DUPLICATE_CLIENT_MESSAGE };
      }

      // A concurrent create with the same name hits uq on the active name; the global error handler maps that to 409.
      const orgId = await withTransaction(async (conn) => {
        const [insertOrg] = await conn.execute(
          `INSERT INTO organizations (name)
         VALUES (?)`,
          [clientName],
        );
        const newOrgId = insertIdOf(insertOrg);

        const [roleRows] = await conn.query<RowDataPacket[]>(
          `SELECT id
         FROM roles
         WHERE code = 'org_admin' AND archived_UTC IS NULL
         LIMIT 1`,
        );

        if (roleRows.length) {
          await conn.execute(
            `INSERT INTO org_user_roles (org_id, user_id, role_id, created_by)
           VALUES (?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE created_UTC = org_user_roles.created_UTC`,
            [newOrgId, auth.sub, Number(roleRows[0].id), auth.sub],
          );
        }
        return newOrgId;
      });

      set.status = 201;
      return { id: orgId, name: clientName };
    })
    .put("/clients/:orgId", async ({ auth, params, body, set }) => {
      const orgId = Number(params.orgId);

      if (!auth) {
        set.status = 401;
        return unauthorized;
      }
      // System admin only: clients are created by system admins, and an org_admin rename would turn the 409 on a
      // duplicate into an oracle for other clients' names (see docs/security-model.md).
      if (!isSystemAdmin(auth)) {
        set.status = 403;
        return forbidden;
      }
      const parsed = updateClientSchema.safeParse(body);
      if (!parsed.success) {
        set.status = 400;
        return { error: "Invalid client payload", details: parsed.error.flatten() };
      }
      const name = parsed.data.name;
      // 404 before 409, so a missing or archived client never reports a name clash. The transaction re-checks.
      if (!(await activeOrgExists(orgId))) {
        set.status = 404;
        return notFound;
      }
      if (await activeClientNameTaken(name, orgId)) {
        set.status = 409;
        return { error: DUPLICATE_CLIENT_MESSAGE };
      }

      let outcome: { found: false } | { found: true; oldName: string };
      try {
        outcome = await withTransaction(async (conn) => {
          const [rows] = await conn.query<RowDataPacket[]>(
            "SELECT name FROM organizations WHERE id = ? AND archived_UTC IS NULL FOR UPDATE",
            [orgId],
          );
          if (!rows.length) return { found: false };
          const oldName = String(rows[0].name);
          if (oldName !== name) {
            await conn.execute("UPDATE organizations SET name = ?, updated_UTC = UTC_TIMESTAMP(3) WHERE id = ?", [
              name,
              orgId,
            ]);
          }
          return { found: true, oldName };
        });
      } catch (error) {
        if (isDuplicateKeyError(error)) {
          set.status = 409;
          return { error: DUPLICATE_CLIENT_MESSAGE };
        }
        throw error;
      }
      if (!outcome.found) {
        set.status = 404;
        return notFound;
      }
      if (outcome.oldName !== name) {
        logSecurityEvent("client_renamed", { actor: auth.sub, org: orgId });
      }

      return { id: orgId, name };
    })
    .post("/clients/:orgId/archive", async ({ auth, params, set }) => {
      const orgId = Number(params.orgId);

      if (!auth) {
        set.status = 401;
        return unauthorized;
      }
      if (!isSystemAdmin(auth)) {
        set.status = 403;
        return forbidden;
      }

      // The exclusive row lock waits for in-flight audit writes, which share-lock the client row.
      const archived = await withTransaction(async (conn) => {
        const [rows] = await conn.query<RowDataPacket[]>(
          "SELECT id FROM organizations WHERE id = ? AND archived_UTC IS NULL FOR UPDATE",
          [orgId],
        );
        if (!rows.length) return false;
        await conn.execute(
          "UPDATE organizations SET archived_UTC = UTC_TIMESTAMP(3), updated_UTC = UTC_TIMESTAMP(3) WHERE id = ?",
          [orgId],
        );
        return true;
      });
      if (!archived) {
        set.status = 404;
        return notFound;
      }
      logSecurityEvent("client_archived", { actor: auth.sub, org: orgId });

      return { id: orgId, archived: true };
    })
    .post("/clients/:orgId/restore", async ({ auth, params, set }) => {
      const orgId = Number(params.orgId);

      if (!auth) {
        set.status = 401;
        return unauthorized;
      }
      if (!isSystemAdmin(auth)) {
        set.status = 403;
        return forbidden;
      }

      let outcome: "restored" | "missing" | "active";
      try {
        outcome = await withTransaction(async (conn) => {
          const [rows] = await conn.query<RowDataPacket[]>(
            "SELECT archived_UTC FROM organizations WHERE id = ? FOR UPDATE",
            [orgId],
          );
          if (!rows.length) return "missing";
          if (rows[0].archived_UTC === null) return "active";
          // The unique active-name key rejects a restore onto a name now used by another active client.
          await conn.execute(
            "UPDATE organizations SET archived_UTC = NULL, updated_UTC = UTC_TIMESTAMP(3) WHERE id = ?",
            [orgId],
          );
          return "restored";
        });
      } catch (error) {
        if (isDuplicateKeyError(error)) {
          set.status = 409;
          return { error: DUPLICATE_CLIENT_MESSAGE };
        }
        throw error;
      }
      if (outcome === "missing") {
        set.status = 404;
        return notFound;
      }
      if (outcome === "active") {
        set.status = 409;
        return { error: "Client is already active" };
      }
      logSecurityEvent("client_restored", { actor: auth.sub, org: orgId });

      return { id: orgId, archived: false };
    })
    .get("/roles", async ({ auth, set }) => {
      if (!auth) {
        set.status = 401;
        return unauthorized;
      }

      const includeSystemRole = isSystemAdmin(auth);
      const [rows] = await db.query<RowDataPacket[]>(
        `SELECT code, description
       FROM roles
       WHERE archived_UTC IS NULL
         ${includeSystemRole ? "" : "AND code <> 'system_admin'"}
       ORDER BY id ASC`,
      );
      return rows;
    })
    .get("/orgs/:orgId/users", async ({ auth, params, set }) => {
      const orgId = Number(params.orgId);

      if (!auth) {
        set.status = 401;
        return unauthorized;
      }
      if (!hasOrgRole(auth, orgId, "org_admin")) {
        set.status = 403;
        return forbidden;
      }
      // A system admin may list the members of an archived client, so they can be cleared out of it and moved to
      // another client (memberships in archived clients still count for the one-client rule). Others never get here
      // for an archived client: their roles in it are dropped, so the role check above already answered 403.
      const orgState = await orgArchiveState(orgId);
      if (orgState === "missing" || (orgState === "archived" && !isSystemAdmin(auth))) {
        set.status = 404;
        return notFound;
      }
      const orgArchived = orgState === "archived";

      const [rows] = await db.query<RowDataPacket[]>(
        `SELECT
         u.id,
         u.email,
         u.display_name,
         u.is_active,
         u.auth_provider,
         MAX(CASE WHEN our.archived_UTC IS NULL THEN 1 ELSE 0 END) AS has_active_org_roles,
         GROUP_CONCAT(
           DISTINCT CASE WHEN our.archived_UTC IS NULL AND r.archived_UTC IS NULL THEN r.code END
           ORDER BY r.id SEPARATOR ','
         ) AS roles_csv
       FROM users u
       JOIN org_user_roles our ON our.user_id = u.id AND our.org_id = ?
       LEFT JOIN roles r ON r.id = our.role_id
       WHERE u.archived_UTC IS NULL
       GROUP BY u.id, u.email, u.display_name, u.is_active, u.auth_provider
       ORDER BY u.display_name ASC, u.email ASC`,
        [orgId],
      );

      // Every membership (all orgs) of the listed users, so the list can say whether the caller may reset each
      // password under the same rule as PUT /orgs/:orgId/users/:userId/password.
      const userIds = rows.map((row) => Number(row.id));
      const membershipRowsByUser = new Map<number, MembershipRow[]>();
      if (userIds.length) {
        const [membershipRows] = await db.query<RowDataPacket[]>(
          `SELECT our.user_id, our.org_id, our.archived_UTC AS membership_archived_UTC, r.code AS role_code,
                  r.archived_UTC AS role_archived_UTC
           FROM org_user_roles our
           JOIN roles r ON r.id = our.role_id
           WHERE our.user_id IN (${userIds.map(() => "?").join(",")})`,
          userIds,
        );
        for (const row of membershipRows) {
          const userId = Number(row.user_id);
          const list = membershipRowsByUser.get(userId) ?? [];
          list.push(membershipRowOf(row));
          membershipRowsByUser.set(userId, list);
        }
      }
      const caller = passwordResetCallerOf(auth);

      return rows.map((row) => ({
        id: Number(row.id),
        email: String(row.email),
        display_name: String(row.display_name),
        is_active: Number(row.is_active) === 1,
        has_active_org_roles: Number(row.has_active_org_roles) === 1,
        roles: String(row.roles_csv || "")
          .split(",")
          .map((role) => role.trim())
          .filter(Boolean),
        // Same rule and account checks as the reset itself, so the button shows only where the reset can succeed.
        // The reset route answers 404 for an archived client, so the action is never offered there.
        can_reset_password:
          !orgArchived &&
          passwordResetDenial(
            caller,
            orgId,
            Number(row.id),
            summarizeMemberships(membershipRowsByUser.get(Number(row.id)) ?? []),
          ) === null &&
          passwordResetAccountConflict({
            authProvider: String(row.auth_provider),
            isActive: Number(row.is_active) === 1,
          }) === null,
      }));
    })
    .post("/orgs/:orgId/users", async ({ auth, params, body, set }) => {
      const orgId = Number(params.orgId);
      const parsed = createOrgUserSchema.safeParse(body);

      if (!auth) {
        set.status = 401;
        return unauthorized;
      }
      if (!hasOrgRole(auth, orgId, "org_admin")) {
        set.status = 403;
        return forbidden;
      }
      if (!parsed.success) {
        set.status = 400;
        return { error: "Invalid user payload", details: parsed.error.flatten() };
      }
      if (!(await activeOrgExists(orgId))) {
        set.status = 404;
        return notFound;
      }

      const payload = parsed.data;
      const requestedRoles = Array.from(new Set(payload.roles));

      const [roleRows] = await db.query<RowDataPacket[]>(
        `SELECT id, code
       FROM roles
       WHERE code IN (${requestedRoles.map(() => "?").join(",")})
         AND archived_UTC IS NULL`,
        requestedRoles,
      );

      const roleCodes = roleRows.map((row) => String(row.code));
      const missingRoles = requestedRoles.filter((role) => !roleCodes.includes(role));
      if (missingRoles.length) {
        set.status = 400;
        return { error: "Unknown role codes", missingRoles };
      }
      if (roleCodes.includes("system_admin")) {
        set.status = 403;
        return { error: "system_admin role cannot be assigned via org endpoint" };
      }

      // Hashed unconditionally (before the transaction, so no locks are held while hashing): the response time
      // does not reveal whether the email already belongs to an account.
      const passwordHash = await Bun.password.hash(payload.password, { algorithm: "argon2id" });
      const callerIsSystemAdmin = isSystemAdmin(auth);

      const input: OrgUserCreateInput = {
        orgId,
        email: payload.email,
        displayName: payload.displayName,
        passwordHash,
        roleIds: roleRows.map((role) => Number(role.id)),
        createdBy: auth.sub,
        callerIsSystemAdmin,
      };

      let outcome: { userId: number; existingUser: boolean };
      try {
        outcome = await withTransaction((conn) => createOrAttachOrgUser(conn, input));
      } catch (error) {
        if (error instanceof OrgWriteRejected) {
          set.status = error.httpStatus;
          return error.body;
        }
        if (isDuplicateKeyError(error)) {
          // Lost a race with a concurrent create of the same email: same generic answer as any other conflict.
          set.status = 409;
          return userCreateConflict;
        }
        throw error;
      }

      set.status = 201;
      return { id: outcome.userId, email: payload.email, roles: roleCodes, existingUser: outcome.existingUser };
    })
    .put("/orgs/:orgId/users/:userId/roles", async ({ auth, params, body, set }) => {
      const orgId = Number(params.orgId);
      const userId = Number(params.userId);
      const parsed = updateOrgUserRolesSchema.safeParse(body);

      if (!auth) {
        set.status = 401;
        return unauthorized;
      }
      if (!hasOrgRole(auth, orgId, "org_admin")) {
        set.status = 403;
        return forbidden;
      }
      if (!parsed.success) {
        set.status = 400;
        return { error: "Invalid roles payload", details: parsed.error.flatten() };
      }
      // In an archived client the only allowed change is a system admin clearing a membership (an empty roles
      // array), so its members can be moved to another client. Anything else answers 404, as for a missing client.
      const orgState = await orgArchiveState(orgId);
      const clearingArchived = orgState === "archived" && isSystemAdmin(auth) && parsed.data.roles.length === 0;
      if (orgState === "missing" || (orgState === "archived" && !clearingArchived)) {
        set.status = 404;
        return notFound;
      }

      const roleCodesRequested = Array.from(new Set(parsed.data.roles));
      if (roleCodesRequested.includes("system_admin")) {
        set.status = 403;
        return { error: "system_admin role cannot be assigned via org endpoint" };
      }

      const [roleRows] = roleCodesRequested.length
        ? await db.query<RowDataPacket[]>(
            `SELECT id, code
           FROM roles
           WHERE code IN (${roleCodesRequested.map(() => "?").join(",")})
             AND archived_UTC IS NULL`,
            roleCodesRequested,
          )
        : [[] as RowDataPacket[]];

      const foundCodes = roleRows.map((row) => String(row.code));
      const missingRoles = roleCodesRequested.filter((role) => !foundCodes.includes(role));
      if (missingRoles.length) {
        set.status = 400;
        return { error: "Unknown role codes", missingRoles };
      }

      const callerIsSystemAdmin = isSystemAdmin(auth);
      let clearedRows = 0;

      try {
        const result = await withTransaction(async (conn) => {
          const [userRows] = await conn.query<RowDataPacket[]>(
            "SELECT id FROM users WHERE id = ? AND archived_UTC IS NULL LIMIT 1 FOR UPDATE",
            [userId],
          );
          const memberships = userRows.length ? await lockMemberships(conn, userId) : null;

          // Only users that belong (or belonged) to this org can be managed through it. A missing user and a user
          // of another org get the identical 404, so the endpoint cannot be used to probe user IDs.
          if (!memberships || (!callerIsSystemAdmin && !memberships.anyOrgIds.includes(orgId))) {
            throw new OrgWriteRejected(404, notFound);
          }
          if (memberships.isSystemAdmin && !callerIsSystemAdmin) {
            throw new OrgWriteRejected(403, {
              error: "System administrator roles cannot be changed by an org admin",
            });
          }

          const currentRoleCodes = memberships.activeRoleCodesByOrg.get(orgId)?.slice().sort() ?? [];

          if (roleCodesRequested.length === 0) {
            // Never archive a system_admin grant through the org endpoint, even when the caller is a system_admin.
            const [archiveResult] = await conn.execute(
              `UPDATE org_user_roles our
             JOIN roles r ON r.id = our.role_id
             SET our.archived_UTC = UTC_TIMESTAMP(3)
             WHERE our.org_id = ?
               AND our.user_id = ?
               AND our.archived_UTC IS NULL
               AND r.code <> 'system_admin'`,
              [orgId, userId],
            );
            clearedRows = affectedRowsOf(archiveResult);
            if (clearedRows > 0) {
              await revokeUserSessions(userId, conn);
            }
            return { userId, roles: [] as string[], archivedInOrg: true };
          }

          const hasOtherOrgs = memberships.activeOrgIds.some((id) => id !== orgId);
          if (hasOtherOrgs && !memberships.isSystemAdmin) {
            throw new OrgWriteRejected(409, {
              error: "User is already scoped to another client. Non-system-admin users can belong to only one client",
            });
          }

          const placeholders = roleCodesRequested.map(() => "?").join(",");
          const nextRoleCodes = [...foundCodes].sort();
          await conn.execute(
            `UPDATE org_user_roles our
           JOIN roles r ON r.id = our.role_id
           SET our.archived_UTC = UTC_TIMESTAMP(3)
           WHERE our.org_id = ?
             AND our.user_id = ?
             AND our.archived_UTC IS NULL
             AND r.archived_UTC IS NULL
             AND r.code <> 'system_admin'
             AND r.code NOT IN (${placeholders})`,
            [orgId, userId, ...roleCodesRequested],
          );

          for (const role of roleRows) {
            await conn.execute(
              `INSERT INTO org_user_roles (org_id, user_id, role_id, created_by, archived_UTC)
             VALUES (?, ?, ?, ?, NULL)
             ON DUPLICATE KEY UPDATE archived_UTC = NULL, created_UTC = org_user_roles.created_UTC`,
              [orgId, userId, Number(role.id), auth.sub],
            );
          }

          if (
            JSON.stringify(currentRoleCodes.filter((code) => code !== "system_admin")) !== JSON.stringify(nextRoleCodes)
          ) {
            await revokeUserSessions(userId, conn);
          }
          return { userId, roles: foundCodes, archivedInOrg: false };
        });
        // Logged after the commit; only a system admin can reach this for an archived client.
        if (clearingArchived) {
          logSecurityEvent("archived_client_roles_cleared", {
            actor: auth.sub,
            target: userId,
            org: orgId,
            rows: clearedRows,
          });
        }
        return result;
      } catch (error) {
        if (error instanceof OrgWriteRejected) {
          set.status = error.httpStatus;
          return error.body;
        }
        throw error;
      }
    })
    .put("/orgs/:orgId/users/:userId/password", async ({ auth, params, body, set }) => {
      const orgId = Number(params.orgId);
      const userId = Number(params.userId);
      const parsed = resetUserPasswordSchema.safeParse(body);

      // Same order as the roles PUT: 401, 403 (not org_admin of this org), 400, 404 (org), then the target checks.
      if (!auth) {
        set.status = 401;
        return unauthorized;
      }
      if (!hasOrgRole(auth, orgId, "org_admin")) {
        logSecurityEvent("password_reset_denied", {
          actor: auth.sub,
          target: userId,
          org: orgId,
          status: 403,
          reason: "not_org_admin",
        });
        set.status = 403;
        return { error: PASSWORD_RESET_FORBIDDEN };
      }
      if (!parsed.success) {
        set.status = 400;
        return { error: "Invalid password payload", details: parsed.error.flatten() };
      }
      if (!(await activeOrgExists(orgId))) {
        set.status = 404;
        return notFound;
      }

      const reject = (check: Exclude<PasswordResetCheck, { status: 200 }>) => {
        logSecurityEvent("password_reset_denied", {
          actor: auth.sub,
          target: userId,
          org: orgId,
          status: check.status,
          reason: check.reason,
        });
        set.status = check.status;
        return { error: check.error };
      };

      // Authorized first, without locks, so a denied request costs no hash; hashed outside the transaction so no
      // row locks are held while hashing; then every check runs again under locks before the write.
      const precheck = await checkPasswordReset(db, auth, orgId, userId, false);
      if (precheck.status !== 200) return reject(precheck);
      const passwordHash = await Bun.password.hash(parsed.data.newPassword, { algorithm: "argon2id" });
      const recordChange = (await hasPasswordChangedColumns())
        ? "password_changed_UTC = UTC_TIMESTAMP(3), password_changed_by = ?,"
        : "";

      try {
        await withTransaction(async (conn) => {
          const check = await checkPasswordReset(conn, auth, orgId, userId, true);
          if (check.status !== 200) throw new PasswordResetRejected(check);

          await conn.execute(
            `UPDATE users
             SET ${recordChange}
                 password_hash = ?
             WHERE id = ? AND archived_UTC IS NULL`,
            recordChange ? [auth.sub, passwordHash, userId] : [passwordHash, userId],
          );
          // Every session of the target ends, including any held by whoever knew the old password.
          await revokeUserSessions(userId, conn);
        });
      } catch (error) {
        if (error instanceof PasswordResetRejected) return reject(error.check);
        throw error;
      }

      logSecurityEvent("password_reset", { actor: auth.sub, target: userId, org: orgId });
      return { ok: true, userId };
    }) as unknown as AppBase;
