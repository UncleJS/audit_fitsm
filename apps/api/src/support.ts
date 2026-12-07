// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile as readFileFs, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { RowDataPacket } from "mysql2";
import { z } from "zod";
import { config } from "./config";
import { rowsToCsv } from "./csv";
import { getDb, isDuplicateKeyError, type Queryable, withTransaction } from "./db";
import { EVIDENCE_DOWNLOAD_CSP, isEvidenceDownloadPath } from "./evidence-store";
import { passwordText } from "./password-policy";
import { contentDispositionAttachment, resolveExportPath, safeFileSegment } from "./paths";
import { buildAuditPdfReport } from "./pdf-report";
import { clientAddress } from "./rate-limit";
import { hasRole, type RoleCode } from "./rbac";
import { clearSessionCookieHeader, readSessionCookie, sessionCookieHeader } from "./session-cookie";
import type { AuthPayload, AuthVia } from "./types";
import { isRealCalendarDate, MAX_AUDIT_YEAR, MIN_AUDIT_YEAR } from "./validation";

export const insertIdOf = (result: unknown): number => {
  if (result && typeof result === "object" && "insertId" in result) {
    return Number((result as { insertId: number | bigint }).insertId);
  }
  return 0;
};

export const affectedRowsOf = (result: unknown): number => {
  if (result && typeof result === "object" && "affectedRows" in result) {
    return Number((result as { affectedRows: number }).affectedRows);
  }
  return 0;
};

export const anonymousSession = {
  auth: null as AuthPayload | null,
  authVia: null as AuthVia | null,
  sessionExp: null as number | null,
  sessionAuthTime: null as number | null,
};

export const claimRecord = (payload: unknown): Record<string, unknown> | null => {
  if (!payload || typeof payload !== "object") return null;
  return payload as Record<string, unknown>;
};

export const queryValue = (query: unknown, key: string, fallback: string): string => {
  if (!query || typeof query !== "object" || !(key in query)) return fallback;
  const value = (query as Record<string, unknown>)[key];
  if (Array.isArray(value)) return String(value[0] ?? fallback);
  if (value === undefined || value === null) return fallback;
  return String(value);
};

export const openApiDoc = JSON.parse(await readFileFs(new URL("../openapi/openapi.json", import.meta.url), "utf8"));

export const db = getDb();
export const corsAllowedOrigins = new Set(config.cors.allowedOrigins);
// Only successful schema lookups are cached. A failed lookup is forgotten so a transient DB error cannot
// permanently disable session revocation or audit events.
let tokenVersionColumnExistsPromise: Promise<boolean> | null = null;
let passwordChangedColumnsExistPromise: Promise<boolean> | null = null;
const tableExistsPromiseByName = new Map<string, Promise<boolean>>();

export const swaggerCsp = [
  "default-src 'self'",
  "style-src 'self' https://unpkg.com 'unsafe-inline'",
  "script-src 'self' https://unpkg.com 'unsafe-inline'",
  "img-src 'self' data: https:",
  "font-src 'self' https://unpkg.com data:",
  "frame-ancestors 'none'",
].join("; ");

export const defaultCsp = "default-src 'self'; frame-ancestors 'none'";

export const hasTable = async (tableName: string): Promise<boolean> => {
  let pending = tableExistsPromiseByName.get(tableName);
  if (!pending) {
    pending = db
      .query<RowDataPacket[]>(
        `SELECT 1
         FROM information_schema.TABLES
         WHERE TABLE_SCHEMA = ?
           AND TABLE_NAME = ?
         LIMIT 1`,
        [config.db.database, tableName],
      )
      .then(([rows]) => rows.length > 0);
    tableExistsPromiseByName.set(tableName, pending);
    pending.catch(() => {
      tableExistsPromiseByName.delete(tableName);
    });
  }

  return pending;
};

/** Rejects (and is not cached) on DB errors; callers must fail closed. */
export const hasTokenVersionColumn = async (): Promise<boolean> => {
  if (!tokenVersionColumnExistsPromise) {
    const pending = db
      .query<RowDataPacket[]>(
        `SELECT 1
         FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = ?
           AND TABLE_NAME = 'users'
           AND COLUMN_NAME = 'token_version'
         LIMIT 1`,
        [config.db.database],
      )
      .then(([rows]) => rows.length > 0);
    tokenVersionColumnExistsPromise = pending;
    pending.catch(() => {
      if (tokenVersionColumnExistsPromise === pending) tokenVersionColumnExistsPromise = null;
    });
  }

  return tokenVersionColumnExistsPromise;
};

/**
 * Whether migration 0020 (users.password_changed_UTC and password_changed_by) has run. Cached like
 * hasTokenVersionColumn: only a successful lookup is kept, and a DB error rejects.
 */
export const hasPasswordChangedColumns = async (): Promise<boolean> => {
  if (!passwordChangedColumnsExistPromise) {
    const pending = db
      .query<RowDataPacket[]>(
        `SELECT COUNT(*) AS found
         FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = ?
           AND TABLE_NAME = 'users'
           AND COLUMN_NAME IN ('password_changed_UTC', 'password_changed_by')`,
        [config.db.database],
      )
      .then(([rows]) => Number(rows[0]?.found) === 2);
    passwordChangedColumnsExistPromise = pending;
    pending.catch(() => {
      if (passwordChangedColumnsExistPromise === pending) passwordChangedColumnsExistPromise = null;
    });
  }

  return passwordChangedColumnsExistPromise;
};

export const buildOrgRoles = (roleRows: RowDataPacket[]): Record<string, string[]> => {
  const orgRoles: Record<string, string[]> = {};
  for (const roleRow of roleRows) {
    const key = String(roleRow.org_id);
    if (!orgRoles[key]) {
      orgRoles[key] = [];
    }
    orgRoles[key].push(String(roleRow.role_code));
  }
  return orgRoles;
};

export const revokeUserSessions = async (userId: number, executor: Queryable = db): Promise<void> => {
  if (await hasTokenVersionColumn()) {
    await executor.execute(
      `UPDATE users
       SET token_version = token_version + 1,
           updated_UTC = UTC_TIMESTAMP(3)
       WHERE id = ? AND archived_UTC IS NULL`,
      [userId],
    );
    return;
  }

  await executor.execute(
    `UPDATE users
     SET updated_UTC = UTC_TIMESTAMP(3)
     WHERE id = ? AND archived_UTC IS NULL`,
    [userId],
  );
};

export const recordAuditEvent = async (
  auditId: number,
  eventType: string,
  actorUserId: number,
  oldValue: unknown,
  newValue: unknown,
  entityType: "audit" | "detail" | "conclusion" | "status" | "assessment" = "audit",
  entityKey: string | null = null,
  executor: Queryable = db,
): Promise<void> => {
  if (!(await hasTable("audit_events"))) {
    return;
  }

  await executor.execute(
    `INSERT INTO audit_events
     (audit_id, event_type, entity_type, entity_key, old_value_json, new_value_json, actor_user_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      auditId,
      eventType,
      entityType,
      entityKey,
      oldValue === undefined ? null : JSON.stringify(oldValue),
      newValue === undefined ? null : JSON.stringify(newValue),
      actorUserId,
    ],
  );
};

export const getContentSecurityPolicy = (request: Request): string => {
  const pathname = new URL(request.url).pathname;
  if (pathname === "/docs") return swaggerCsp;
  return isEvidenceDownloadPath(pathname) ? EVIDENCE_DOWNLOAD_CSP : defaultCsp;
};

export const applyCorsHeaders = (set: { headers: Record<string, string | number> }, request: Request): void => {
  const origin = request.headers.get("origin");
  if (!origin) return;

  const allowAny = corsAllowedOrigins.has("*");
  const sameHostWebOrigin = (() => {
    try {
      const originUrl = new URL(origin);
      const requestUrl = new URL(request.url);
      return originUrl.hostname === requestUrl.hostname && originUrl.port === "1260";
    } catch {
      return false;
    }
  })();

  if (!allowAny && !corsAllowedOrigins.has(origin) && !sameHostWebOrigin) return;

  set.headers["Access-Control-Allow-Origin"] = origin;
  set.headers["Access-Control-Allow-Credentials"] = "true";
  set.headers["Access-Control-Allow-Methods"] = "GET,POST,PUT,PATCH,DELETE,OPTIONS";
  set.headers["Access-Control-Allow-Headers"] = "content-type,x-audit-fitsm";
  set.headers["Access-Control-Max-Age"] = "86400";
  set.headers.Vary = "Origin";
};

export const hasOrgRole = (auth: AuthPayload | null, orgId: number, minimumRole: RoleCode): boolean => {
  if (!auth) return false;
  const allRoles = [
    ...(auth.orgRoles[String(orgId)] ?? []),
    ...(Object.values(auth.orgRoles).flat().includes("system_admin") ? ["system_admin"] : []),
  ];

  return hasRole(allRoles, minimumRole);
};

export const isSystemAdmin = (auth: AuthPayload | null): boolean => {
  if (!auth) return false;
  return Object.values(auth.orgRoles).flat().includes("system_admin");
};

export const getAccessibleOrgIds = (auth: AuthPayload | null): number[] => {
  if (!auth) return [];
  return Object.entries(auth.orgRoles)
    .filter(([, roles]) => roles.length > 0)
    .map(([orgId]) => Number(orgId))
    .filter((value) => Number.isFinite(value));
};

/**
 * Role rows of a user's active memberships, for the session (login and every request). A membership in an archived
 * client grants nothing, so its members lose access through it while keeping their accounts. A system_admin grant
 * is exempt: it is global, and archiving the client that happens to hold it must not lock the admins out.
 */
export const ACTIVE_ROLE_ROWS_SQL = `SELECT our.org_id, r.code AS role_code
       FROM org_user_roles our
       JOIN roles r ON r.id = our.role_id AND r.archived_UTC IS NULL
       JOIN organizations o ON o.id = our.org_id
       WHERE our.user_id = ? AND our.archived_UTC IS NULL
         AND (o.archived_UTC IS NULL OR r.code = 'system_admin')`;

/**
 * Whether the org exists and is not archived. A system admin passes every org role check, so org-scoped routes
 * call this to answer 404 for a missing or archived client instead of acting on it. With `lock`, the row is
 * share- (or exclusively) locked for the rest of the transaction, so the client cannot be archived until it
 * commits.
 */
export const activeOrgExists = async (
  orgId: number,
  executor: Queryable = db,
  lock: "share" | "update" | "none" = "none",
): Promise<boolean> => {
  const lockClause = lock === "share" ? " LOCK IN SHARE MODE" : lock === "update" ? " FOR UPDATE" : "";
  const [rows] = await executor.query<RowDataPacket[]>(
    `SELECT id FROM organizations WHERE id = ? AND archived_UTC IS NULL LIMIT 1${lockClause}`,
    [orgId],
  );
  return rows.length > 0;
};

/**
 * "active", "archived" or "missing" for an org. Used where a system admin may still act on an archived client
 * (listing its members and clearing their roles); everything else uses activeOrgExists.
 */
export const orgArchiveState = async (orgId: number): Promise<"active" | "archived" | "missing"> => {
  const [rows] = await db.query<RowDataPacket[]>("SELECT archived_UTC FROM organizations WHERE id = ? LIMIT 1", [
    orgId,
  ]);
  if (!rows.length) return "missing";
  return rows[0].archived_UTC === null ? "active" : "archived";
};

/** An active audit in an active client; an archived audit, or any audit of an archived client, reads as missing. */
export const getAuditMeta = async (auditId: number): Promise<{ orgId: number; status: string } | null> => {
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT a.org_id, a.status
     FROM audits a
     JOIN organizations o ON o.id = a.org_id AND o.archived_UTC IS NULL
     WHERE a.id = ? AND a.archived_UTC IS NULL
     LIMIT 1`,
    [auditId],
  );

  if (!rows.length) return null;
  return {
    orgId: Number(rows[0].org_id),
    status: String(rows[0].status),
  };
};

export const canAccessAudit = async (
  auth: AuthPayload | null,
  auditId: number,
  minimumRole: RoleCode,
  options?: { requireUnlockedForWrite?: boolean },
): Promise<{ allowed: boolean; orgId: number | null; status: string | null; reason?: string }> => {
  const meta = await getAuditMeta(auditId);
  if (!meta) return { allowed: false, orgId: null, status: null };

  // Callers with no role at all in the audit's org see the same "not found" as for a missing audit, so audit
  // IDs of other clients cannot be probed. Members lacking the required role still get 403.
  if (!hasOrgRole(auth, meta.orgId, "viewer")) return { allowed: false, orgId: null, status: null };

  if (!hasOrgRole(auth, meta.orgId, minimumRole)) {
    return {
      allowed: false,
      orgId: meta.orgId,
      status: meta.status,
    };
  }

  if (options?.requireUnlockedForWrite) {
    if (meta.status === "completed" && !hasOrgRole(auth, meta.orgId, "lead_auditor")) {
      return {
        allowed: false,
        orgId: meta.orgId,
        status: meta.status,
        reason: "Audit is completed and locked for non-lead roles",
      };
    }
  }

  return {
    allowed: true,
    orgId: meta.orgId,
    status: meta.status,
  };
};

export const allowedStatusTransitions = (currentStatus: string): string[] => {
  switch (currentStatus) {
    case "draft":
      return ["in_progress"];
    case "in_progress":
      return ["completed"];
    case "completed":
      return ["in_progress"];
    default:
      return [];
  }
};

export const unauthorized = { error: "Unauthorized" };
export const forbidden = { error: "Forbidden" };
export const notFound = { error: "Not found" };
export const invalidRequestPayload = { error: "Invalid request payload" };

export const fileTs = (): string =>
  new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");

export const MAX_LONG_TEXT = 20_000;
export const MAX_NAME_TEXT = 255;
export const MAX_ITEMS = 1_000;
/** users.email is VARCHAR(191). */
export const MAX_EMAIL = 191;
export const MAX_ROLE_CODE = 64;
export const MAX_ROLES_PER_REQUEST = 20;

const longText = z.string().max(MAX_LONG_TEXT);
const codeText = z.string().trim().min(1).max(MAX_NAME_TEXT);

export const loginSchema = z.object({
  email: z.string().email().max(MAX_EMAIL),
  // Same measure (code points) and maximum as every path that sets a password, so any password that can be set
  // can also be used to sign in.
  password: passwordText(1),
});

/**
 * A trimmed name of 2 to `max` characters, both counted as code points (like the OpenAPI pattern), so a single
 * character outside the Basic Multilingual Plane (two UTF-16 units) counts as one. VARCHAR on utf8mb4 counts
 * characters too, so any accepted name fits the column.
 */
const trimmedName = (max: number) =>
  z
    .string()
    .trim()
    .refine((value) => [...value].length >= 2, { message: "must be at least 2 characters" })
    .refine((value) => [...value].length <= max, { message: `must be at most ${max} characters` });

export const createClientSchema = z.object({
  name: trimmedName(191),
});

/**
 * A 1-4 goal level as a number or a plain digit string. z.coerce would also turn `[3]`, `true` or `" 3 "` into a
 * number, so only those two shapes are accepted. The range matches the seeded target_levels rows (the FK target of
 * audit_scope_targets): capability scores stop at 4, so a higher goal could never be met.
 */
const goalLevel = z.preprocess(
  (value) => (typeof value === "string" && /^\d{1,2}$/.test(value) ? Number(value) : value),
  z.number().int().min(1).max(4),
);

const auditDate = z.string().refine(isRealCalendarDate, {
  message: `auditDate must be a real calendar date (yyyy-MM-dd, years ${MIN_AUDIT_YEAR}-${MAX_AUDIT_YEAR})`,
});

/**
 * POST /orgs/:orgId/audits. With copyFromAuditId the new audit is pre-filled from that audit of the same client
 * (scope targets, assessments, detail responses); certGoalLevel then only applies to processes the source has no
 * active target for.
 */
export const createAuditSchema = z.object({
  name: trimmedName(255),
  auditDate,
  certGoalLevel: goalLevel.default(3),
  copyFromAuditId: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
});

/** PUT /audits/:auditId: the create validators, both fields optional, at least one required. */
export const updateAuditSchema = z
  .object({
    name: trimmedName(255).optional(),
    auditDate: auditDate.optional(),
  })
  .refine((value) => value.name !== undefined || value.auditDate !== undefined, {
    message: "Send name, auditDate or both",
  });

/** PUT /clients/:orgId: the same name rule as creating a client. */
export const updateClientSchema = createClientSchema;

export const updateStatusSchema = z.object({
  status: z.enum(["draft", "in_progress", "completed"]),
});

export const createOrgUserSchema = z.object({
  email: z.string().email().max(MAX_EMAIL),
  password: passwordText(),
  displayName: trimmedName(191),
  roles: z.array(z.string().min(1).max(MAX_ROLE_CODE)).min(1).max(MAX_ROLES_PER_REQUEST),
});

/** Self-service profile edit (PUT /me/profile). Unknown keys are stripped, like every other schema here. */
export const updateOwnProfileSchema = z.object({
  displayName: trimmedName(191),
});

export const updateOrgUserRolesSchema = z.object({
  roles: z.array(z.string().min(1).max(MAX_ROLE_CODE)).min(0).max(MAX_ROLES_PER_REQUEST),
});

/**
 * Writes one security event to the API log (stdout), in UTC: `[security] <ISO 8601> <event> key=value ...`.
 * Only IDs and outcomes are logged, never passwords, hashes or email addresses.
 */
export const logSecurityEvent = (event: string, fields: Record<string, number | string | boolean | null>): void => {
  const pairs = Object.entries(fields).map(([key, value]) => `${key}=${value === null ? "-" : String(value)}`);
  console.info(`[security] ${new Date().toISOString()} ${event}${pairs.length ? ` ${pairs.join(" ")}` : ""}`);
};

/** Largest value of the INT UNSIGNED row_version columns. */
export const MAX_ROW_VERSION = 4_294_967_295;

/**
 * Optimistic-concurrency base: the row's integer `version` as last read. null means "I saw no row"; omitted
 * means "not sent" (last write wins).
 */
const baseVersion = z.number().int().min(1).max(MAX_ROW_VERSION).nullable().optional();

/**
 * Removed field: the old timestamp-based concurrency base. Zod strips unknown keys, so without this an old client
 * sending only baseUpdatedUTC would silently fall back to last write wins. Reject it with a 400 instead.
 */
const baseUpdatedUTC = z.undefined({
  invalid_type_error: "baseUpdatedUTC was removed; send baseVersion (the row version) instead",
});

export const scopeTargetsSchema = z.object({
  items: z
    .array(
      z.object({
        processCode: codeText,
        certGoalLevel: goalLevel,
        customGoalLevel: goalLevel.nullable().optional(),
        scopeCode: z.enum(["IN_SCOPE", "OUT_OF_SCOPE"]),
      }),
    )
    .min(1)
    .max(MAX_ITEMS),
});

export const assessmentsSchema = z.object({
  items: z
    .array(
      z.object({
        requirementCode: codeText,
        scoreLabel: z.string().max(MAX_NAME_TEXT).optional(),
        commentText: longText.nullable().optional(),
        evidenceText: longText.nullable().optional(),
        baseVersion,
        baseUpdatedUTC,
      }),
    )
    .min(1)
    .max(MAX_ITEMS),
});

export const assessmentNoteSchema = z.object({
  noteText: longText.refine((value) => value.trim().length > 0, { message: "noteText is required" }),
});

export const auditDetailsSchema = z.object({
  items: z
    .array(
      z.object({
        fieldKey: codeText,
        responseText: longText.nullable().optional(),
        noteText: longText.nullable().optional(),
        baseVersion,
        baseUpdatedUTC,
      }),
    )
    .min(1)
    .max(MAX_ITEMS),
});

export const auditConclusionSchema = z.object({
  conclusionText: longText.nullable().optional(),
  baseVersion,
  baseUpdatedUTC,
});

export type { AuthPayload, AuthVia, Queryable, RoleCode, RowDataPacket };
export {
  buildAuditPdfReport,
  clearSessionCookieHeader,
  clientAddress,
  config,
  contentDispositionAttachment,
  createHash,
  dirname,
  hasRole,
  isDuplicateKeyError,
  join,
  mkdir,
  randomUUID,
  readFileFs,
  readSessionCookie,
  resolveExportPath,
  rowsToCsv,
  safeFileSegment,
  sessionCookieHeader,
  withTransaction,
  writeFile,
  z,
};
