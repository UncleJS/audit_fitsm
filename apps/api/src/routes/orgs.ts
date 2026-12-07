// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import type { AppBase } from "../app-base";
import { summarizeMemberships } from "../memberships";
import type { Queryable, RowDataPacket } from "../support";
import {
  affectedRowsOf,
  createClientSchema,
  createOrgUserSchema,
  db,
  forbidden,
  getAccessibleOrgIds,
  hasOrgRole,
  insertIdOf,
  isDuplicateKeyError,
  isSystemAdmin,
  notFound,
  revokeUserSessions,
  unauthorized,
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

/** Locks and summarizes every membership row (active and archived) of a user. */
const lockMemberships = async (conn: Queryable, userId: number) => {
  const [rows] = await conn.query<RowDataPacket[]>(
    `SELECT our.org_id, our.archived_UTC AS membership_archived_UTC, r.code AS role_code,
            r.archived_UTC AS role_archived_UTC
     FROM org_user_roles our
     JOIN roles r ON r.id = our.role_id
     WHERE our.user_id = ?
     FOR UPDATE`,
    [userId],
  );
  return summarizeMemberships(
    rows.map((row) => ({
      orgId: Number(row.org_id),
      roleCode: String(row.role_code),
      active: row.membership_archived_UTC === null && row.role_archived_UTC === null,
    })),
  );
};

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

/**
 * Whether the org row exists (archived or not). A system admin passes the org role check for any orgId, so without
 * this a missing org would reach the INSERT and fail its foreign key (a generic 400) instead of answering 404.
 */
const orgExists = async (orgId: number): Promise<boolean> => {
  const [rows] = await db.query<RowDataPacket[]>("SELECT id FROM organizations WHERE id = ? LIMIT 1", [orgId]);
  return rows.length > 0;
};

export const registerOrgRoutes = (app: AppBase): AppBase =>
  app
    .get("/clients", async ({ auth, set }) => {
      if (!auth) {
        set.status = 401;
        return unauthorized;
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
        return { error: "Client already exists" };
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

      const [rows] = await db.query<RowDataPacket[]>(
        `SELECT
         u.id,
         u.email,
         u.display_name,
         u.is_active,
         MAX(CASE WHEN our.archived_UTC IS NULL THEN 1 ELSE 0 END) AS has_active_org_roles,
         GROUP_CONCAT(
           DISTINCT CASE WHEN our.archived_UTC IS NULL AND r.archived_UTC IS NULL THEN r.code END
           ORDER BY r.id SEPARATOR ','
         ) AS roles_csv
       FROM users u
       JOIN org_user_roles our ON our.user_id = u.id AND our.org_id = ?
       LEFT JOIN roles r ON r.id = our.role_id
       WHERE u.archived_UTC IS NULL
       GROUP BY u.id, u.email, u.display_name, u.is_active
       ORDER BY u.display_name ASC, u.email ASC`,
        [orgId],
      );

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
      if (!(await orgExists(orgId))) {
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
      if (!(await orgExists(orgId))) {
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

      try {
        return await withTransaction(async (conn) => {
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
            if (affectedRowsOf(archiveResult) > 0) {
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
      } catch (error) {
        if (error instanceof OrgWriteRejected) {
          set.status = error.httpStatus;
          return error.body;
        }
        throw error;
      }
    }) as unknown as AppBase;
