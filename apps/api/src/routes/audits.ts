// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import type { AppBase } from "../app-base";
import { type AuditFields, auditFieldChange, parseArchivedFlag } from "../archive-logic";
import type { Queryable, RowDataPacket } from "../support";
import {
  activeOrgExists,
  affectedRowsOf,
  allowedStatusTransitions,
  assessmentNoteSchema,
  assessmentsSchema,
  auditConclusionSchema,
  auditDetailsSchema,
  canAccessAudit,
  createAuditSchema,
  db,
  forbidden,
  hasOrgRole,
  hasTable,
  insertIdOf,
  invalidRequestPayload,
  isDuplicateKeyError,
  isSystemAdmin,
  logSecurityEvent,
  notFound,
  recordAuditEvent,
  scopeTargetsSchema,
  unauthorized,
  updateAuditSchema,
  updateStatusSchema,
  withTransaction,
} from "../support";
import { dbUtcToIso, isRowConflict, rowVersionOf, type StoredRowStamp, unknownValues } from "../validation";

const invalidPayload = (label: string, error: { flatten: () => unknown }) => ({
  error: `Invalid ${label} payload`,
  details: error.flatten(),
});

const insertAssessmentEvent = async (
  conn: Queryable,
  assessmentId: number,
  eventType: string,
  oldValue: unknown,
  newValue: unknown,
  actorUserId: number,
): Promise<void> => {
  await conn.execute(
    `INSERT INTO assessment_events
     (audit_assessment_id, event_type, old_value_json, new_value_json, actor_user_id)
   VALUES (?, ?, ?, ?, ?)`,
    [
      assessmentId,
      eventType,
      oldValue === null ? null : JSON.stringify(oldValue),
      newValue === null ? null : JSON.stringify(newValue),
      actorUserId,
    ],
  );
};

const AUDIT_LOCKED_MESSAGE = "Audit is completed and locked for non-lead roles";
const DUPLICATE_AUDIT_NAME_MESSAGE = "An audit with this name already exists for this client";

const SOURCE_AUDIT_NOT_FOUND_MESSAGE = "Source audit not found";

/** Rows copied into a new audit from its copy source, recorded in its audit_copied event. */
type AuditCopyCounts = { scopeTargets: number; assessments: number; detailResponses: number };

/**
 * Overlays the working content of `sourceAuditId` onto `newAuditId`, which already holds the default rows of a new
 * audit, in the caller's transaction. Copied: active scope targets (cert goal, custom goal, scope), active assessments
 * (score, comment, evidence text, the PII redaction mark) and active detail responses (response and note text), each
 * only for catalog entries that are still active; a score that has since been archived keeps the default
 * 'Select …' score. Conclusions, notes, assessment history, audit events and PDF exports are not copied. Rows keep
 * row_version 1 and the creation defaults (UTC_TIMESTAMP(3)), updated by the caller.
 *
 * Locking: the caller holds a shared lock on the source audit row, which every write to its rows must lock first, so
 * the plain (non-locking, MVCC) reads below see its committed state. The transaction's read view is opened by the
 * first plain SELECT, which runs after that lock is taken. No locking read touches the audit_* child tables: new rows
 * are found with a plain read and changed by primary key, so no gap or next-key lock is taken on their audit_id
 * indexes and concurrent creates in other clients are never blocked or deadlocked by a copy.
 */
const copyAuditContent = async (
  conn: Queryable,
  sourceAuditId: number,
  newAuditId: number,
  actorUserId: number,
): Promise<AuditCopyCounts> => {
  const [sourceTargets] = await conn.query<RowDataPacket[]>(
    `SELECT st.process_id, st.cert_goal_level, st.custom_goal_level, st.scope_option_id
     FROM audit_scope_targets st
     JOIN processes p ON p.id = st.process_id AND p.archived_UTC IS NULL
     JOIN scope_options so ON so.id = st.scope_option_id AND so.archived_UTC IS NULL
     WHERE st.audit_id = ? AND st.archived_UTC IS NULL`,
    [sourceAuditId],
  );
  const [newTargets] = await conn.query<RowDataPacket[]>(
    "SELECT id, process_id FROM audit_scope_targets WHERE audit_id = ? AND archived_UTC IS NULL",
    [newAuditId],
  );
  const targetIdByProcess = new Map(newTargets.map((row) => [String(row.process_id), Number(row.id)]));
  for (const row of sourceTargets) {
    const targetId = targetIdByProcess.get(String(row.process_id));
    if (targetId === undefined) {
      // No default row (the IN_SCOPE option is archived): insert the copied target instead.
      await conn.execute(
        `INSERT INTO audit_scope_targets
           (audit_id, process_id, cert_goal_level, custom_goal_level, scope_option_id, updated_by)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [newAuditId, row.process_id, row.cert_goal_level, row.custom_goal_level, row.scope_option_id, actorUserId],
      );
    } else {
      await conn.execute(
        "UPDATE audit_scope_targets SET cert_goal_level = ?, custom_goal_level = ?, scope_option_id = ? WHERE id = ?",
        [row.cert_goal_level, row.custom_goal_level, row.scope_option_id, targetId],
      );
    }
  }

  const [sourceAssessments] = await conn.query<RowDataPacket[]>(
    `SELECT aa.requirement_id, cs.id AS score_id, aa.comment_text, aa.evidence_text, aa.pii_redacted_UTC
     FROM audit_assessments aa
     JOIN requirements r ON r.id = aa.requirement_id AND r.archived_UTC IS NULL
     LEFT JOIN capability_scores cs ON cs.id = aa.capability_score_id AND cs.archived_UTC IS NULL
     WHERE aa.audit_id = ? AND aa.archived_UTC IS NULL`,
    [sourceAuditId],
  );
  const [newAssessments] = await conn.query<RowDataPacket[]>(
    "SELECT id, requirement_id, capability_score_id FROM audit_assessments WHERE audit_id = ? AND archived_UTC IS NULL",
    [newAuditId],
  );
  const assessmentByRequirement = new Map(newAssessments.map((row) => [String(row.requirement_id), row]));
  let assessments = 0;
  for (const row of sourceAssessments) {
    const target = assessmentByRequirement.get(String(row.requirement_id));
    if (!target) continue;
    assessments += 1;
    const scoreId = row.score_id ?? target.capability_score_id;
    const unchanged =
      String(scoreId) === String(target.capability_score_id) &&
      row.comment_text === null &&
      row.evidence_text === null &&
      row.pii_redacted_UTC === null;
    if (unchanged) continue;
    await conn.execute(
      "UPDATE audit_assessments SET capability_score_id = ?, comment_text = ?, evidence_text = ?, pii_redacted_UTC = ? WHERE id = ?",
      [scoreId, row.comment_text, row.evidence_text, row.pii_redacted_UTC, target.id],
    );
  }

  // A new audit has no detail responses, so these are plain inserts.
  const [sourceDetails] = await conn.query<RowDataPacket[]>(
    `SELECT adr.field_id, adr.response_text, adr.note_text
     FROM audit_detail_responses adr
     JOIN audit_detail_fields adf ON adf.id = adr.field_id AND adf.archived_UTC IS NULL
     WHERE adr.audit_id = ? AND adr.archived_UTC IS NULL`,
    [sourceAuditId],
  );
  for (const row of sourceDetails) {
    await conn.execute(
      `INSERT INTO audit_detail_responses (audit_id, field_id, response_text, note_text, updated_by)
       VALUES (?, ?, ?, ?, ?)`,
      [newAuditId, row.field_id, row.response_text, row.note_text, actorUserId],
    );
  }

  return { scopeTargets: sourceTargets.length, assessments, detailResponses: sourceDetails.length };
};

// Raised inside a write transaction when the locked audit row no longer permits the write.
class AuditWriteRejected extends Error {
  constructor(
    readonly httpStatus: number,
    message: string,
  ) {
    super(message);
  }
}

// Locks the audit row for the rest of the transaction, so status transitions (which lock the same row)
// serialize with in-flight writes. Re-validates the lock state the early canAccessAudit check saw. The client row
// is share-locked too: an archived client's audits take no writes, and the client cannot be archived mid-write.
const lockAuditForWrite = async (
  conn: Queryable,
  auditId: number,
  options: { canWriteCompleted: boolean; requiredStatus?: string; requiredStatusMessage?: string },
): Promise<string> => {
  const [rows] = await conn.query<RowDataPacket[]>(
    "SELECT status, org_id FROM audits WHERE id = ? AND archived_UTC IS NULL FOR UPDATE",
    [auditId],
  );
  if (!rows.length) throw new AuditWriteRejected(404, "Audit not found");
  if (!(await activeOrgExists(Number(rows[0].org_id), conn, "share"))) {
    throw new AuditWriteRejected(404, "Audit not found");
  }
  const status = String(rows[0].status);
  if (status === "completed" && !options.canWriteCompleted) {
    throw new AuditWriteRejected(409, AUDIT_LOCKED_MESSAGE);
  }
  if (options.requiredStatus && status !== options.requiredStatus) {
    throw new AuditWriteRejected(409, options.requiredStatusMessage ?? "Audit status changed; reload and try again");
  }
  return status;
};

// Raised inside a write transaction when an optimistic-concurrency base no longer matches; nothing is written.
class WriteConflict extends Error {
  constructor(readonly conflicts: Array<Record<string, unknown>>) {
    super("Conflict");
  }
}

// Runs a write transaction and maps AuditWriteRejected / WriteConflict to their HTTP status and body.
const runAuditWrite = async <T>(
  set: { status?: number | string },
  fn: Parameters<typeof withTransaction<T>>[0],
): Promise<{ ok: true; value: T } | { ok: false; body: Record<string, unknown> }> => {
  try {
    return { ok: true, value: await withTransaction(fn) };
  } catch (error) {
    if (error instanceof AuditWriteRejected) {
      set.status = error.httpStatus;
      return { ok: false, body: { error: error.message } };
    }
    if (error instanceof WriteConflict) {
      set.status = 409;
      return { ok: false, body: { error: "Conflict", conflicts: error.conflicts } };
    }
    throw error;
  }
};

/** 400 body listing unknown reference values; empty lists are omitted. Returns null when nothing is unknown. */
const unknownReferences = (lists: Record<string, string[]>): Record<string, unknown> | null => {
  const unknown = Object.fromEntries(Object.entries(lists).filter(([, values]) => values.length > 0));
  return Object.keys(unknown).length ? { ...invalidRequestPayload, unknown } : null;
};

/** Null-aware equality for nullable text/number columns. */
const sameValue = (a: unknown, b: unknown): boolean => (a ?? null) === (b ?? null);

/** Concurrency stamp (row_version) of a locked row, or null when no row is stored. */
const stampOf = (row: RowDataPacket | null | undefined): StoredRowStamp => (row ? { version: row.row_version } : null);

/** The stored row's concurrency field for a 409 conflict entry. */
const currentStampOf = (row: RowDataPacket | null | undefined) => ({
  currentVersion: rowVersionOf(row?.row_version),
});

/** Rows per multi-row INSERT / UPDATE, so one statement stays well below max_allowed_packet. */
const WRITE_CHUNK_ROWS = 100;

const chunksOf = <T>(items: T[], size = WRITE_CHUNK_ROWS): T[][] => {
  const chunks: T[][] = [];
  for (let start = 0; start < items.length; start += size) chunks.push(items.slice(start, start + size));
  return chunks;
};

/** Highest row_version per key among all rows of the audit (archived ones included), from a GROUP BY query. */
const maxVersionsBy = (rows: RowDataPacket[], keyColumn: string): Map<number, number> =>
  new Map(rows.map((row) => [Number(row[keyColumn]), rowVersionOf(row.max_version) ?? 0]));

export const registerAuditRoutes = (app: AppBase): AppBase =>
  app
    .get("/orgs/:orgId/audits", async ({ auth, params, query, set }) => {
      const orgId = Number(params.orgId);
      if (!auth) {
        set.status = 401;
        return unauthorized;
      }
      const archived = parseArchivedFlag(query?.archived);
      if (archived === null) {
        set.status = 400;
        return { error: "Invalid query parameter", details: { archived: ["Use 0 or 1"] } };
      }
      // Archived audits are listed only to the roles that may restore them.
      if (!hasOrgRole(auth, orgId, archived ? "lead_auditor" : "viewer")) {
        set.status = 403;
        return forbidden;
      }
      if (!(await activeOrgExists(orgId))) {
        set.status = 404;
        return notFound;
      }

      const [rows] = await db.query<RowDataPacket[]>(
        archived
          ? `SELECT id, org_id, name, status, audit_date_UTC, created_UTC, updated_UTC, archived_UTC
       FROM audits
       WHERE org_id = ? AND archived_UTC IS NOT NULL
       ORDER BY archived_UTC DESC, id DESC`
          : `SELECT id, org_id, name, status, audit_date_UTC, created_UTC, updated_UTC
       FROM audits
       WHERE org_id = ? AND archived_UTC IS NULL
       ORDER BY audit_date_UTC DESC, id DESC`,
        [orgId],
      );

      return rows;
    })
    .post("/orgs/:orgId/audits", async ({ auth, params, body, set }) => {
      const orgId = Number(params.orgId);
      const parsed = createAuditSchema.safeParse(body);

      if (!auth) {
        set.status = 401;
        return unauthorized;
      }
      if (!hasOrgRole(auth, orgId, "lead_auditor")) {
        set.status = 403;
        return forbidden;
      }
      if (!parsed.success) {
        set.status = 400;
        return { error: "Invalid audit payload", details: parsed.error.flatten() };
      }
      const payload = parsed.data;
      const sourceAuditId = payload.copyFromAuditId ?? null;

      // A source in another client gets the same 404 as a missing one, so audit IDs of other clients cannot be
      // probed. This check runs outside the transaction and takes no lock, so another client's audit is never locked
      // (and the transaction's read view is not opened before the source lock below). org_id never changes.
      if (sourceAuditId !== null) {
        const [sourceOrgRows] = await db.query<RowDataPacket[]>("SELECT org_id FROM audits WHERE id = ? LIMIT 1", [
          sourceAuditId,
        ]);
        if (!sourceOrgRows.length || Number(sourceOrgRows[0].org_id) !== orgId) {
          set.status = 404;
          return { error: SOURCE_AUDIT_NOT_FOUND_MESSAGE };
        }
      }

      let created: { auditId: number; copied: AuditCopyCounts | null };
      try {
        created = await withTransaction(async (conn) => {
          // Copy source first, then the client: the audit-then-client lock order of every audit write. The shared
          // lock keeps the source from being edited, archived, restored or changing status until the copy commits.
          // It must be the first statement of the transaction (see copyAuditContent). The source may be archived or
          // completed.
          if (sourceAuditId !== null) {
            const [sourceRows] = await conn.query<RowDataPacket[]>(
              "SELECT id FROM audits WHERE id = ? AND org_id = ? LIMIT 1 LOCK IN SHARE MODE",
              [sourceAuditId, orgId],
            );
            if (!sourceRows.length) throw new AuditWriteRejected(404, SOURCE_AUDIT_NOT_FOUND_MESSAGE);
          }

          // Shared lock: the org cannot be archived while the audit is being created in it.
          const [orgRows] = await conn.query<RowDataPacket[]>(
            "SELECT archived_UTC FROM organizations WHERE id = ? LIMIT 1 LOCK IN SHARE MODE",
            [orgId],
          );
          if (!orgRows.length) throw new AuditWriteRejected(404, notFound.error);
          if (orgRows[0].archived_UTC !== null) {
            // Only a system_admin learns that the org exists but is archived; everyone else sees 404.
            throw isSystemAdmin(auth)
              ? new AuditWriteRejected(409, "Organisation is archived")
              : new AuditWriteRejected(404, notFound.error);
          }

          const [result] = await conn.execute(
            `INSERT INTO audits (org_id, name, audit_date_UTC, status, created_by)
           VALUES (?, ?, ?, 'draft', ?)`,
            [orgId, payload.name, payload.auditDate, auth.sub],
          );
          const newAuditId = insertIdOf(result);

          const [scopeRows] = await conn.query<RowDataPacket[]>(
            "SELECT id FROM scope_options WHERE code = 'IN_SCOPE' AND archived_UTC IS NULL LIMIT 1",
          );
          const inScopeId = scopeRows.length ? Number(scopeRows[0].id) : null;

          if (inScopeId) {
            await conn.execute(
              `INSERT INTO audit_scope_targets (audit_id, process_id, cert_goal_level, custom_goal_level, scope_option_id, updated_by)
              SELECT ?, p.id, ?, NULL, ?, ?
              FROM processes p
              WHERE p.archived_UTC IS NULL`,
              [newAuditId, payload.certGoalLevel, inScopeId, auth.sub],
            );
          }

          const [selectScoreRows] = await conn.query<RowDataPacket[]>(
            "SELECT id FROM capability_scores WHERE label = 'Select …' AND archived_UTC IS NULL LIMIT 1",
          );
          const selectScoreId = selectScoreRows.length ? Number(selectScoreRows[0].id) : null;

          await conn.execute(
            `INSERT INTO audit_assessments (audit_id, requirement_id, capability_score_id, updated_by)
           SELECT ?, r.id, ?, ?
           FROM requirements r
           WHERE r.archived_UTC IS NULL`,
            [newAuditId, selectScoreId, auth.sub],
          );

          // A copy starts from exactly these defaults, then overlays the source's rows on them, so processes and
          // requirements the source has no active row for keep the defaults (certGoalLevel, 'Select …').
          if (sourceAuditId === null) return { auditId: newAuditId, copied: null };
          const copied = await copyAuditContent(conn, sourceAuditId, newAuditId, auth.sub);
          // Only the source ID is recorded: the activity log is visible to every role of the new audit, and the
          // source may be archived (hidden from viewers and auditors).
          await recordAuditEvent(
            newAuditId,
            "audit_copied",
            auth.sub,
            null,
            { copiedFromAuditId: sourceAuditId, ...copied },
            "audit",
            String(sourceAuditId),
            conn,
          );
          return { auditId: newAuditId, copied };
        });
      } catch (error) {
        if (error instanceof AuditWriteRejected) {
          set.status = error.httpStatus;
          return { error: error.message };
        }
        if (isDuplicateKeyError(error)) {
          set.status = 409;
          return { error: DUPLICATE_AUDIT_NAME_MESSAGE };
        }
        throw error;
      }

      if (created.copied) {
        logSecurityEvent("audit_copied", {
          actor: auth.sub,
          org: orgId,
          source: sourceAuditId,
          audit: created.auditId,
        });
      }

      set.status = 201;
      return { id: created.auditId };
    })
    .put("/audits/:auditId/status", async ({ auth, params, body, set }) => {
      const auditId = Number(params.auditId);
      const parsed = updateStatusSchema.safeParse(body);

      if (!auth) {
        set.status = 401;
        return unauthorized;
      }

      if (!parsed.success) {
        set.status = 400;
        return { error: "Invalid status payload", details: parsed.error.flatten() };
      }
      const payload = parsed.data;

      const access = await canAccessAudit(auth, auditId, "lead_auditor");
      if (!access.orgId) {
        set.status = 404;
        return { error: "Audit not found" };
      }
      if (!access.allowed) {
        set.status = 403;
        return forbidden;
      }

      const transitions = allowedStatusTransitions(String(access.status));
      if (!transitions.includes(payload.status)) {
        set.status = 409;
        return {
          error: `Invalid status transition from '${access.status}' to '${payload.status}'`,
          allowedTransitions: transitions,
        };
      }

      const completedAt = payload.status === "completed" ? "UTC_TIMESTAMP(3)" : "NULL";

      // Compare-and-set on the status we validated against: a concurrent transition makes this a no-op (409). An
      // audit archived (or a client archived) since the access check is gone: 404, like every other write.
      const concurrentMessage = "Audit status was changed concurrently; reload and try again";
      const statusWrite = await runAuditWrite(set, async (conn) => {
        await lockAuditForWrite(conn, auditId, {
          canWriteCompleted: true,
          requiredStatus: String(access.status),
          requiredStatusMessage: concurrentMessage,
        });

        const [updateResult] = await conn.execute(
          `UPDATE audits
         SET status = ?, completed_UTC = ${completedAt}, updated_by = ?, updated_UTC = UTC_TIMESTAMP(3)
         WHERE id = ? AND archived_UTC IS NULL AND status = ?`,
          [payload.status, auth.sub, auditId, String(access.status)],
        );
        if (affectedRowsOf(updateResult) === 0) throw new AuditWriteRejected(409, concurrentMessage);

        await recordAuditEvent(
          auditId,
          "status_changed",
          auth.sub,
          { status: access.status },
          { status: payload.status },
          "status",
          null,
          conn,
        );
      });
      if (!statusWrite.ok) return statusWrite.body;

      return { id: auditId, status: payload.status };
    })
    .put("/audits/:auditId", async ({ auth, params, body, set }) => {
      const auditId = Number(params.auditId);

      if (!auth) {
        set.status = 401;
        return unauthorized;
      }
      const parsed = updateAuditSchema.safeParse(body);
      if (!parsed.success) {
        set.status = 400;
        return invalidPayload("audit", parsed.error);
      }

      // Same roles as a status change; a completed audit follows the normal lock (leads may still write it).
      const access = await canAccessAudit(auth, auditId, "lead_auditor");
      if (!access.orgId) {
        set.status = 404;
        return { error: "Audit not found" };
      }
      if (!access.allowed) {
        set.status = 403;
        return forbidden;
      }

      let edit: Awaited<ReturnType<typeof runAuditWrite<AuditFields>>>;
      try {
        edit = await runAuditWrite(set, async (conn) => {
          // Only leads reach this point, and leads may write a completed audit.
          await lockAuditForWrite(conn, auditId, { canWriteCompleted: true });
          const [rows] = await conn.query<RowDataPacket[]>(
            "SELECT name, audit_date_UTC FROM audits WHERE id = ? LIMIT 1",
            [auditId],
          );
          const before: AuditFields = { name: String(rows[0].name), auditDate: String(rows[0].audit_date_UTC) };
          const change = auditFieldChange(before, parsed.data);
          if (!change) return before;

          await conn.execute(
            `UPDATE audits
           SET name = ?, audit_date_UTC = ?, updated_by = ?, updated_UTC = UTC_TIMESTAMP(3)
           WHERE id = ? AND archived_UTC IS NULL`,
            [change.after.name, change.after.auditDate, auth.sub, auditId],
          );
          await recordAuditEvent(auditId, "audit_updated", auth.sub, change.old, change.new, "audit", null, conn);
          return change.after;
        });
      } catch (error) {
        if (isDuplicateKeyError(error)) {
          set.status = 409;
          return { error: DUPLICATE_AUDIT_NAME_MESSAGE };
        }
        throw error;
      }
      if (!edit.ok) return edit.body;

      return { id: auditId, name: edit.value.name, auditDate: edit.value.auditDate };
    })
    .post("/audits/:auditId/archive", async ({ auth, params, set }) => {
      const auditId = Number(params.auditId);

      if (!auth) {
        set.status = 401;
        return unauthorized;
      }
      const access = await canAccessAudit(auth, auditId, "lead_auditor");
      if (!access.orgId) {
        set.status = 404;
        return { error: "Audit not found" };
      }
      if (!access.allowed) {
        set.status = 403;
        return forbidden;
      }

      // Archiving only sets archived_UTC; the status is kept, so a restore brings the audit back as it was. A
      // completed audit can be archived by the same lead roles that may still write it.
      const archive = await runAuditWrite(set, async (conn) => {
        await lockAuditForWrite(conn, auditId, { canWriteCompleted: true });
        await conn.execute(
          `UPDATE audits
         SET archived_UTC = UTC_TIMESTAMP(3), updated_by = ?, updated_UTC = UTC_TIMESTAMP(3)
         WHERE id = ? AND archived_UTC IS NULL`,
          [auth.sub, auditId],
        );
        await recordAuditEvent(
          auditId,
          "audit_archived",
          auth.sub,
          { archived: false },
          { archived: true },
          "audit",
          null,
          conn,
        );
      });
      if (!archive.ok) return archive.body;

      return { id: auditId, archived: true };
    })
    .post("/audits/:auditId/restore", async ({ auth, params, set }) => {
      const auditId = Number(params.auditId);

      if (!auth) {
        set.status = 401;
        return unauthorized;
      }

      // canAccessAudit only sees active audits, so the archived row is looked up here (its client must be active).
      const [rows] = await db.query<RowDataPacket[]>(
        `SELECT a.org_id, a.archived_UTC
       FROM audits a
       JOIN organizations o ON o.id = a.org_id AND o.archived_UTC IS NULL
       WHERE a.id = ?
       LIMIT 1`,
        [auditId],
      );
      const orgId = rows.length ? Number(rows[0].org_id) : 0;
      // Non-members get the same 404 as for a missing audit (no cross-client ID oracle).
      if (!rows.length || !hasOrgRole(auth, orgId, "viewer")) {
        set.status = 404;
        return { error: "Audit not found" };
      }
      if (!hasOrgRole(auth, orgId, "lead_auditor")) {
        set.status = 403;
        return forbidden;
      }
      if (rows[0].archived_UTC === null) {
        set.status = 409;
        return { error: "Audit is already active" };
      }

      let restore: Awaited<ReturnType<typeof runAuditWrite<void>>>;
      try {
        restore = await runAuditWrite(set, async (conn) => {
          const [locked] = await conn.query<RowDataPacket[]>(
            "SELECT archived_UTC FROM audits WHERE id = ? FOR UPDATE",
            [auditId],
          );
          if (!locked.length || !(await activeOrgExists(orgId, conn, "share"))) {
            throw new AuditWriteRejected(404, "Audit not found");
          }
          if (locked[0].archived_UTC === null) throw new AuditWriteRejected(409, "Audit is already active");

          // The unique active-name key rejects a restore onto a name now used by another active audit.
          await conn.execute(
            `UPDATE audits
           SET archived_UTC = NULL, updated_by = ?, updated_UTC = UTC_TIMESTAMP(3)
           WHERE id = ? AND archived_UTC IS NOT NULL`,
            [auth.sub, auditId],
          );
          await recordAuditEvent(
            auditId,
            "audit_restored",
            auth.sub,
            { archived: true },
            { archived: false },
            "audit",
            null,
            conn,
          );
        });
      } catch (error) {
        if (isDuplicateKeyError(error)) {
          set.status = 409;
          return { error: DUPLICATE_AUDIT_NAME_MESSAGE };
        }
        throw error;
      }
      if (!restore.ok) return restore.body;

      return { id: auditId, archived: false };
    })
    .put("/audits/:auditId/scope-targets", async ({ auth, params, body, set }) => {
      const auditId = Number(params.auditId);

      if (!auth) {
        set.status = 401;
        return unauthorized;
      }

      const parsed = scopeTargetsSchema.safeParse(body);
      if (!parsed.success) {
        set.status = 400;
        return invalidPayload("scope targets", parsed.error);
      }
      const payload = parsed.data;

      const access = await canAccessAudit(auth, auditId, "lead_auditor", {
        requireUnlockedForWrite: true,
      });
      if (!access.orgId) {
        set.status = 404;
        return { error: "Audit not found" };
      }
      if (!access.allowed) {
        set.status = 403;
        return access.reason ? { error: access.reason } : forbidden;
      }
      if (String(access.status) !== "draft") {
        set.status = 409;
        return { error: "Scope and cert goals are editable only while audit is draft" };
      }

      const [processRows] = await db.query<RowDataPacket[]>(
        "SELECT id, code FROM processes WHERE archived_UTC IS NULL",
      );
      const processIdByCode = new Map<string, number>();
      for (const row of processRows) processIdByCode.set(String(row.code), Number(row.id));

      const [scopeRows] = await db.query<RowDataPacket[]>(
        "SELECT id, code FROM scope_options WHERE archived_UTC IS NULL",
      );
      const scopeIdByCode = new Map<string, number>();
      for (const row of scopeRows) scopeIdByCode.set(String(row.code), Number(row.id));

      // Validate every item before writing anything: an unknown code is a client error, not a silent skip.
      const unknownScope = unknownReferences({
        processCodes: unknownValues(
          payload.items.map((item) => item.processCode),
          processIdByCode,
        ),
        scopeCodes: unknownValues(
          payload.items.map((item) => item.scopeCode),
          scopeIdByCode,
        ),
      });
      if (unknownScope) {
        set.status = 400;
        return unknownScope;
      }

      const canWriteCompleted = hasOrgRole(auth, access.orgId, "lead_auditor");
      const scopeWrite = await runAuditWrite(set, async (conn) => {
        await lockAuditForWrite(conn, auditId, {
          canWriteCompleted,
          requiredStatus: "draft",
          requiredStatusMessage: "Scope and cert goals are editable only while audit is draft",
        });
        let count = 0;
        for (const item of payload.items) {
          const processId = processIdByCode.get(item.processCode);
          const scopeOptionId = scopeIdByCode.get(item.scopeCode);
          if (!processId || !scopeOptionId) throw new Error("validated scope reference vanished");

          // customGoalLevel omitted = keep the stored value; explicit null clears it.
          const setCustomGoal = item.customGoalLevel !== undefined;
          await conn.execute(
            `INSERT INTO audit_scope_targets
             (audit_id, process_id, cert_goal_level, custom_goal_level, scope_option_id, updated_by)
           VALUES (?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE
             cert_goal_level = VALUES(cert_goal_level),
             custom_goal_level = IF(?, VALUES(custom_goal_level), custom_goal_level),
             scope_option_id = VALUES(scope_option_id),
             updated_by = VALUES(updated_by),
             updated_UTC = UTC_TIMESTAMP(3)`,
            [
              auditId,
              processId,
              item.certGoalLevel,
              item.customGoalLevel ?? null,
              scopeOptionId,
              auth.sub,
              setCustomGoal ? 1 : 0,
            ],
          );
          count += 1;
        }
        return count;
      });
      if (!scopeWrite.ok) return scopeWrite.body;

      return { updated: scopeWrite.value };
    })
    .put("/audits/:auditId/assessments", async ({ auth, params, body, set }) => {
      const auditId = Number(params.auditId);

      if (!auth) {
        set.status = 401;
        return unauthorized;
      }

      const parsed = assessmentsSchema.safeParse(body);
      if (!parsed.success) {
        set.status = 400;
        return invalidPayload("assessments", parsed.error);
      }
      const payload = parsed.data;

      const access = await canAccessAudit(auth, auditId, "auditor", {
        requireUnlockedForWrite: true,
      });
      if (!access.orgId) {
        set.status = 404;
        return { error: "Audit not found" };
      }
      if (!access.allowed) {
        set.status = 403;
        return access.reason ? { error: access.reason } : forbidden;
      }

      const [reqRows] = await db.query<RowDataPacket[]>("SELECT id, code FROM requirements WHERE archived_UTC IS NULL");
      const requirementIdByCode = new Map<string, number>();
      for (const row of reqRows) requirementIdByCode.set(String(row.code), Number(row.id));

      const [scoreRows] = await db.query<RowDataPacket[]>(
        "SELECT id, label FROM capability_scores WHERE archived_UTC IS NULL",
      );
      const scoreIdByLabel = new Map<string, number>();
      for (const row of scoreRows) scoreIdByLabel.set(String(row.label), Number(row.id));

      // Validate every item before writing anything: unknown requirement codes or score labels are rejected
      // instead of being skipped or silently reset to "Select …".
      const unknownAssessment = unknownReferences({
        requirementCodes: unknownValues(
          payload.items.map((item) => item.requirementCode),
          requirementIdByCode,
        ),
        scoreLabels: unknownValues(
          payload.items.flatMap((item) => (item.scoreLabel === undefined ? [] : [item.scoreLabel])),
          scoreIdByLabel,
        ),
      });
      if (unknownAssessment) {
        set.status = 400;
        return unknownAssessment;
      }
      const defaultScoreId = scoreIdByLabel.get("Select …") ?? null;

      const requirementIdOf = (code: string): number => {
        const id = requirementIdByCode.get(code);
        if (!id) throw new Error("validated requirement vanished");
        return id;
      };
      const requirementIds = Array.from(new Set(payload.items.map((item) => requirementIdOf(item.requirementCode))));

      // One locking read for every target row. The lookup goes through the generated columns behind
      // uq_audit_assessments_active, so the FOR UPDATE lock covers exactly the active rows (or their gaps), and
      // concurrent saves of the same rows serialize. Keyed by requirement ID.
      const lockActiveRows = async (conn: Queryable): Promise<Map<number, RowDataPacket>> => {
        const [rows] = await conn.query<RowDataPacket[]>(
          `SELECT id, requirement_id, capability_score_id, comment_text, evidence_text, row_version, updated_UTC
           FROM audit_assessments
           WHERE active_audit_id = ? AND active_requirement_id IN (?)
           FOR UPDATE`,
          [auditId, requirementIds],
        );
        return new Map(rows.map((row) => [Number(row.requirement_id), row]));
      };

      type RowState = {
        /** null: the row does not exist yet and is inserted. */
        id: number | null;
        scoreId: number | null;
        commentText: string | null;
        evidenceText: string | null;
        changed: boolean;
      };
      type PlannedEvent = { requirementId: number; eventType: string; oldValue: unknown; newValue: unknown };

      // Applies the items in order to an in-memory copy of the locked rows: the same per-item rules (and events)
      // as writing them one by one, but the result is written with a bounded number of multi-row statements.
      // An omitted field keeps the stored value; an explicit null clears it.
      const planWrites = (current: Map<number, RowDataPacket>) => {
        const states = new Map<number, RowState>();
        for (const [requirementId, row] of current) {
          states.set(requirementId, {
            id: Number(row.id),
            scoreId: row.capability_score_id ?? null,
            commentText: row.comment_text ?? null,
            evidenceText: row.evidence_text ?? null,
            changed: false,
          });
        }
        const events: PlannedEvent[] = [];
        let count = 0;
        for (const item of payload.items) {
          const requirementId = requirementIdOf(item.requirementCode);
          const requestedScoreId =
            item.scoreLabel === undefined ? undefined : (scoreIdByLabel.get(item.scoreLabel) ?? null);
          const existing = states.get(requirementId);

          if (!existing) {
            const created: RowState = {
              id: null,
              scoreId: requestedScoreId === undefined ? defaultScoreId : requestedScoreId,
              commentText: item.commentText ?? null,
              evidenceText: item.evidenceText ?? null,
              changed: true,
            };
            states.set(requirementId, created);
            events.push({
              requirementId,
              eventType: "assessment_created",
              oldValue: null,
              newValue: {
                capabilityScoreId: created.scoreId,
                commentText: created.commentText,
                evidenceText: created.evidenceText,
              },
            });
            count += 1;
            continue;
          }

          const scoreId = requestedScoreId === undefined ? existing.scoreId : requestedScoreId;
          const commentText = item.commentText === undefined ? existing.commentText : item.commentText;
          const evidenceText = item.evidenceText === undefined ? existing.evidenceText : item.evidenceText;
          const scoreChanged = Number(existing.scoreId ?? -1) !== Number(scoreId ?? -1);
          const commentChanged = !sameValue(existing.commentText, commentText);
          const evidenceChanged = !sameValue(existing.evidenceText, evidenceText);
          if (!scoreChanged && !commentChanged && !evidenceChanged) continue;

          if (scoreChanged) {
            events.push({
              requirementId,
              eventType: "score_changed",
              oldValue: { capabilityScoreId: existing.scoreId },
              newValue: { capabilityScoreId: scoreId },
            });
          }
          if (commentChanged) {
            events.push({
              requirementId,
              eventType: "comment_changed",
              oldValue: { commentText: existing.commentText },
              newValue: { commentText },
            });
          }
          if (evidenceChanged) {
            events.push({
              requirementId,
              eventType: "evidence_changed",
              oldValue: { evidenceText: existing.evidenceText },
              newValue: { evidenceText },
            });
          }
          existing.scoreId = scoreId;
          existing.commentText = commentText;
          existing.evidenceText = evidenceText;
          existing.changed = true;
          count += 1;
        }
        return { states, events, count };
      };

      // Inserts the new rows, then updates the changed ones; each row is written once with its final values and
      // its row_version bumped in the same statement.
      const writePlan = async (conn: Queryable, states: Map<number, RowState>): Promise<void> => {
        const inserts = Array.from(states).filter(([, state]) => state.id === null);
        if (inserts.length) {
          // A new row continues after any archived row of the same requirement, so an old version never matches.
          const [maxRows] = await conn.query<RowDataPacket[]>(
            `SELECT requirement_id, MAX(row_version) AS max_version
             FROM audit_assessments
             WHERE audit_id = ? AND requirement_id IN (?)
             GROUP BY requirement_id`,
            [auditId, inserts.map(([requirementId]) => requirementId)],
          );
          const maxVersions = maxVersionsBy(maxRows, "requirement_id");
          for (const chunk of chunksOf(inserts)) {
            await conn.query(
              `INSERT INTO audit_assessments
               (audit_id, requirement_id, capability_score_id, comment_text, evidence_text, updated_by, row_version)
               VALUES ?`,
              [
                chunk.map(([requirementId, state]) => [
                  auditId,
                  requirementId,
                  state.scoreId,
                  state.commentText,
                  state.evidenceText,
                  auth.sub,
                  (maxVersions.get(requirementId) ?? 0) + 1,
                ]),
              ],
            );
          }
        }

        const updates = Array.from(states.values()).filter((state) => state.id !== null && state.changed);
        for (const chunk of chunksOf(updates)) {
          const whens = chunk.map(() => "WHEN ? THEN ?").join(" ");
          const pairs = (value: (state: RowState) => unknown) => chunk.flatMap((state) => [state.id, value(state)]);
          await conn.query(
            `UPDATE audit_assessments
             SET capability_score_id = CASE id ${whens} END,
                 comment_text = CASE id ${whens} END,
                 evidence_text = CASE id ${whens} END,
                 updated_by = ?,
                 row_version = row_version + 1,
                 updated_UTC = UTC_TIMESTAMP(3)
             WHERE id IN (?)`,
            [
              ...pairs((state) => state.scoreId),
              ...pairs((state) => state.commentText),
              ...pairs((state) => state.evidenceText),
              auth.sub,
              chunk.map((state) => state.id),
            ],
          );
        }
      };

      const canWriteCompleted = hasOrgRole(auth, access.orgId, "lead_auditor");
      const written = await runAuditWrite(set, async (conn) => {
        await lockAuditForWrite(conn, auditId, {
          canWriteCompleted,
        });

        // Check every optimistic-concurrency base against the locked rows. Any mismatch aborts the whole request
        // before a single row is written.
        const assertNoConflicts = (rows: Awaited<ReturnType<typeof lockActiveRows>>): void => {
          const conflicts: Array<Record<string, unknown>> = [];
          for (const item of payload.items) {
            const row = rows.get(requirementIdOf(item.requirementCode));
            if (isRowConflict(item, stampOf(row))) {
              conflicts.push({ requirementCode: item.requirementCode, ...currentStampOf(row) });
            }
          }
          if (conflicts.length) throw new WriteConflict(conflicts);
        };
        let current = await lockActiveRows(conn);
        assertNoConflicts(current);

        // A lost insert race (ER_DUP_ENTRY: a row became active after the locking read) rolls the batch back to
        // the savepoint, re-reads the rows and writes those items as updates instead.
        let plan = planWrites(current);
        for (let attempt = 0; ; attempt += 1) {
          await conn.query("SAVEPOINT assessments_batch");
          try {
            await writePlan(conn, plan.states);
            break;
          } catch (error) {
            if (!isDuplicateKeyError(error) || attempt >= 2) throw error;
            await conn.query("ROLLBACK TO SAVEPOINT assessments_batch");
            current = await lockActiveRows(conn);
            // The row that appeared meanwhile is a concurrent write: check the bases again rather than overwrite it.
            assertNoConflicts(current);
            plan = planWrites(current);
          }
        }

        // One read for the new versions and stamps (and the IDs of inserted rows, for their events).
        const after = await lockActiveRows(conn);
        const assessmentIdOf = (requirementId: number): number => {
          const id = Number(after.get(requirementId)?.id);
          if (!id) throw new Error("written assessment vanished");
          return id;
        };
        const eventRows = plan.events.map((event) => [
          assessmentIdOf(event.requirementId),
          event.eventType,
          event.oldValue === null ? null : JSON.stringify(event.oldValue),
          event.newValue === null ? null : JSON.stringify(event.newValue),
          auth.sub,
        ]);
        for (const chunk of chunksOf(eventRows)) {
          await conn.query(
            `INSERT INTO assessment_events
             (audit_assessment_id, event_type, old_value_json, new_value_json, actor_user_id)
             VALUES ?`,
            [chunk],
          );
        }

        const items = payload.items.map((item) => {
          const row = after.get(requirementIdOf(item.requirementCode));
          return {
            requirementCode: item.requirementCode,
            updatedAt: dbUtcToIso(row?.updated_UTC),
            version: rowVersionOf(row?.row_version),
          };
        });
        return { count: plan.count, items };
      });
      if (!written.ok) return written.body;

      return { updated: written.value.count, items: written.value.items };
    })
    .post("/assessments/:assessmentId/notes", async ({ auth, params, body, set }) => {
      const assessmentId = Number(params.assessmentId);

      if (!auth) {
        set.status = 401;
        return unauthorized;
      }
      const parsed = assessmentNoteSchema.safeParse(body);
      if (!parsed.success) {
        set.status = 400;
        return invalidPayload("note", parsed.error);
      }
      const noteText = parsed.data.noteText.trim();

      const [assessmentRows] = await db.query<RowDataPacket[]>(
        `SELECT aa.id, a.id AS audit_id, a.org_id, a.status AS audit_status
       FROM audit_assessments aa
       JOIN audits a ON a.id = aa.audit_id AND a.archived_UTC IS NULL
       JOIN organizations o ON o.id = a.org_id AND o.archived_UTC IS NULL
       WHERE aa.id = ? AND aa.archived_UTC IS NULL
       LIMIT 1`,
        [assessmentId],
      );

      if (!assessmentRows.length) {
        set.status = 404;
        return { error: "Assessment not found" };
      }

      const orgId = Number(assessmentRows[0].org_id);
      // Non-members get the same 404 as for a missing assessment (no cross-client ID oracle).
      if (!hasOrgRole(auth, orgId, "viewer")) {
        set.status = 404;
        return { error: "Assessment not found" };
      }
      if (!hasOrgRole(auth, orgId, "auditor")) {
        set.status = 403;
        return forbidden;
      }

      if (String(assessmentRows[0].audit_status) === "completed" && !hasOrgRole(auth, orgId, "lead_auditor")) {
        set.status = 403;
        return { error: AUDIT_LOCKED_MESSAGE };
      }

      const noteWrite = await runAuditWrite(set, async (conn) => {
        await lockAuditForWrite(conn, Number(assessmentRows[0].audit_id), {
          canWriteCompleted: hasOrgRole(auth, orgId, "lead_auditor"),
        });
        const [insertResult] = await conn.execute(
          `INSERT INTO assessment_notes (audit_assessment_id, note_text, created_by)
         VALUES (?, ?, ?)`,
          [assessmentId, noteText, auth.sub],
        );
        await insertAssessmentEvent(conn, assessmentId, "note_added", null, { noteText }, auth.sub);
        return insertIdOf(insertResult);
      });
      if (!noteWrite.ok) return noteWrite.body;

      set.status = 201;
      return { id: noteWrite.value };
    })
    .put("/audits/:auditId/details", async ({ auth, params, body, set }) => {
      const auditId = Number(params.auditId);

      if (!auth) {
        set.status = 401;
        return unauthorized;
      }
      const parsed = auditDetailsSchema.safeParse(body);
      if (!parsed.success) {
        set.status = 400;
        return invalidPayload("details", parsed.error);
      }
      const payload = parsed.data;

      const access = await canAccessAudit(auth, auditId, "auditor", {
        requireUnlockedForWrite: true,
      });
      if (!access.orgId) {
        set.status = 404;
        return { error: "Audit not found" };
      }
      if (!access.allowed) {
        set.status = 403;
        return access.reason ? { error: access.reason } : forbidden;
      }
      const [fields] = await db.query<RowDataPacket[]>(
        "SELECT id, field_key FROM audit_detail_fields WHERE archived_UTC IS NULL",
      );
      const fieldIdByKey = new Map<string, number>();
      for (const row of fields) fieldIdByKey.set(String(row.field_key), Number(row.id));

      // Validate every item before writing anything.
      const unknownDetails = unknownReferences({
        fieldKeys: unknownValues(
          payload.items.map((item) => item.fieldKey),
          fieldIdByKey,
        ),
      });
      if (unknownDetails) {
        set.status = 400;
        return unknownDetails;
      }

      const fieldIdOf = (key: string): number => {
        const id = fieldIdByKey.get(key);
        if (!id) throw new Error("validated detail field vanished");
        return id;
      };
      const fieldIds = Array.from(new Set(payload.items.map((item) => fieldIdOf(item.fieldKey))));

      // One locking read for every active response row (or its gap) through the generated active_* unique key.
      // Keyed by field ID.
      const lockActiveDetails = async (conn: Queryable): Promise<Map<number, RowDataPacket>> => {
        const [rows] = await conn.query<RowDataPacket[]>(
          `SELECT id, field_id, response_text, note_text, row_version, updated_UTC
           FROM audit_detail_responses
           WHERE active_audit_id = ? AND active_field_id IN (?)
           FOR UPDATE`,
          [auditId, fieldIds],
        );
        return new Map(rows.map((row) => [Number(row.field_id), row]));
      };

      const canWriteCompleted = hasOrgRole(auth, access.orgId, "lead_auditor");
      const detailsWrite = await runAuditWrite(set, async (conn) => {
        await lockAuditForWrite(conn, auditId, {
          canWriteCompleted,
        });

        // Check every optimistic-concurrency base; any mismatch aborts before writing.
        const current = await lockActiveDetails(conn);
        const conflicts: Array<Record<string, unknown>> = [];
        for (const item of payload.items) {
          const row = current.get(fieldIdOf(item.fieldKey));
          if (isRowConflict(item, stampOf(row))) {
            conflicts.push({ fieldKey: item.fieldKey, ...currentStampOf(row) });
          }
        }
        if (conflicts.length) throw new WriteConflict(conflicts);

        // A new row continues after any archived row of the same field, so an old version never matches.
        const missingFieldIds = fieldIds.filter((fieldId) => !current.has(fieldId));
        let maxVersions = new Map<number, number>();
        if (missingFieldIds.length) {
          const [maxRows] = await conn.query<RowDataPacket[]>(
            `SELECT field_id, MAX(row_version) AS max_version
             FROM audit_detail_responses
             WHERE audit_id = ? AND field_id IN (?)
             GROUP BY field_id`,
            [auditId, missingFieldIds],
          );
          maxVersions = maxVersionsBy(maxRows, "field_id");
        }

        // Write. An omitted field keeps the stored value; an explicit null clears it. `stored` tracks each row as
        // written so far, so a field listed twice is applied in order.
        const stored = new Map<number, { responseText: string | null; noteText: string | null }>();
        for (const [fieldId, row] of current) {
          stored.set(fieldId, { responseText: row.response_text ?? null, noteText: row.note_text ?? null });
        }
        let count = 0;
        for (const item of payload.items) {
          const fieldId = fieldIdOf(item.fieldKey);
          const previousValue = stored.get(fieldId) ?? null;
          const nextValue = {
            responseText: item.responseText === undefined ? (previousValue?.responseText ?? null) : item.responseText,
            noteText: item.noteText === undefined ? (previousValue?.noteText ?? null) : item.noteText,
          };

          const changed =
            !previousValue ||
            !sameValue(previousValue.responseText, nextValue.responseText) ||
            !sameValue(previousValue.noteText, nextValue.noteText);
          if (!changed) continue;

          await conn.execute(
            `INSERT INTO audit_detail_responses (audit_id, field_id, response_text, note_text, updated_by, row_version)
             VALUES (?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
               response_text = VALUES(response_text),
               note_text = VALUES(note_text),
               updated_by = VALUES(updated_by),
               row_version = row_version + 1,
               updated_UTC = UTC_TIMESTAMP(3)`,
            [
              auditId,
              fieldId,
              nextValue.responseText,
              nextValue.noteText,
              auth.sub,
              (maxVersions.get(fieldId) ?? 0) + 1,
            ],
          );
          stored.set(fieldId, nextValue);
          count += 1;

          if (JSON.stringify(previousValue) !== JSON.stringify(nextValue)) {
            await recordAuditEvent(
              auditId,
              "detail_response_changed",
              auth.sub,
              previousValue,
              nextValue,
              "detail",
              item.fieldKey,
              conn,
            );
          }
        }

        const after = await lockActiveDetails(conn);
        const items = payload.items.map((item) => {
          const row = after.get(fieldIdOf(item.fieldKey));
          return {
            fieldKey: item.fieldKey,
            updatedAt: dbUtcToIso(row?.updated_UTC),
            version: rowVersionOf(row?.row_version),
          };
        });
        return { count, items };
      });
      if (!detailsWrite.ok) return detailsWrite.body;

      return { updated: detailsWrite.value.count, items: detailsWrite.value.items };
    })
    .put("/audits/:auditId/conclusion", async ({ auth, params, body, set }) => {
      const auditId = Number(params.auditId);

      if (!auth) {
        set.status = 401;
        return unauthorized;
      }
      const parsed = auditConclusionSchema.safeParse(body);
      if (!parsed.success) {
        set.status = 400;
        return invalidPayload("conclusion", parsed.error);
      }
      const payload = parsed.data;

      const access = await canAccessAudit(auth, auditId, "lead_auditor", {
        requireUnlockedForWrite: true,
      });
      if (!access.orgId) {
        set.status = 404;
        return { error: "Audit not found" };
      }
      if (!access.allowed) {
        set.status = 403;
        return access.reason ? { error: access.reason } : forbidden;
      }

      const canWriteCompleted = hasOrgRole(auth, access.orgId, "lead_auditor");
      const conclusionWrite = await runAuditWrite(set, async (conn) => {
        await lockAuditForWrite(conn, auditId, {
          canWriteCompleted,
        });
        const lockConclusion = async () => {
          const [rows] = await conn.query<RowDataPacket[]>(
            `SELECT id, conclusion_text, row_version, updated_UTC
           FROM audit_conclusions
           WHERE active_audit_id = ?
           LIMIT 1
           FOR UPDATE`,
            [auditId],
          );
          return rows[0] ?? null;
        };
        const existing = await lockConclusion();

        if (isRowConflict(payload, stampOf(existing))) {
          throw new WriteConflict([currentStampOf(existing)]);
        }
        const stampResult = (count: number, row: RowDataPacket | null) => ({
          count,
          updatedAt: dbUtcToIso(row?.updated_UTC),
          version: rowVersionOf(row?.row_version),
        });

        // conclusionText omitted = keep the stored value (nothing to write); explicit null clears it.
        const previousConclusion = existing ? (existing.conclusion_text ?? null) : null;
        if (payload.conclusionText === undefined) return stampResult(0, existing);
        const nextConclusion = payload.conclusionText;
        if (existing && sameValue(previousConclusion, nextConclusion)) return stampResult(0, existing);

        // A new row continues after any archived conclusion of the audit, so an old version never matches.
        let firstVersion = 1;
        if (!existing) {
          const [maxRows] = await conn.query<RowDataPacket[]>(
            "SELECT MAX(row_version) AS max_version FROM audit_conclusions WHERE audit_id = ?",
            [auditId],
          );
          firstVersion = (rowVersionOf(maxRows[0]?.max_version) ?? 0) + 1;
        }
        await conn.execute(
          `INSERT INTO audit_conclusions (audit_id, conclusion_text, updated_by, row_version)
         VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           conclusion_text = VALUES(conclusion_text),
           updated_by = VALUES(updated_by),
           row_version = row_version + 1,
           updated_UTC = UTC_TIMESTAMP(3)`,
          [auditId, nextConclusion, auth.sub, firstVersion],
        );

        if (String(previousConclusion ?? "") !== String(nextConclusion ?? "")) {
          await recordAuditEvent(
            auditId,
            "conclusion_changed",
            auth.sub,
            { conclusionText: previousConclusion },
            { conclusionText: nextConclusion },
            "conclusion",
            null,
            conn,
          );
        }
        return stampResult(1, await lockConclusion());
      });
      if (!conclusionWrite.ok) return conclusionWrite.body;

      return {
        updated: conclusionWrite.value.count,
        updatedAt: conclusionWrite.value.updatedAt,
        version: conclusionWrite.value.version,
      };
    })
    .get("/audits/:auditId/details", async ({ auth, params, set }) => {
      const auditId = Number(params.auditId);

      if (!auth) {
        set.status = 401;
        return unauthorized;
      }

      const access = await canAccessAudit(auth, auditId, "viewer");
      if (!access.orgId) {
        set.status = 404;
        return { error: "Audit not found" };
      }
      if (!access.allowed) {
        set.status = 403;
        return forbidden;
      }

      const [rows] = await db.query<RowDataPacket[]>(
        `SELECT
         adf.field_key,
         adf.section,
         adf.label,
         adf.guidance_text,
         adr.response_text,
         adr.note_text,
         adr.row_version,
         adr.updated_UTC
       FROM audit_detail_fields adf
       LEFT JOIN audit_detail_responses adr
         ON adr.field_id = adf.id
         AND adr.audit_id = ?
         AND adr.archived_UTC IS NULL
       WHERE adf.archived_UTC IS NULL
       ORDER BY adf.sort_order`,
        [auditId],
      );

      // version (row_version) is the value to send back as baseVersion; updatedAt (ISO 8601 UTC, ms) is informational.
      return rows.map((row) => ({
        ...row,
        updatedAt: dbUtcToIso(row.updated_UTC),
        version: rowVersionOf(row.row_version),
      }));
    })
    .get("/audits/:auditId/conclusion", async ({ auth, params, set }) => {
      const auditId = Number(params.auditId);

      if (!auth) {
        set.status = 401;
        return unauthorized;
      }

      const access = await canAccessAudit(auth, auditId, "viewer");
      if (!access.orgId) {
        set.status = 404;
        return { error: "Audit not found" };
      }
      if (!access.allowed) {
        set.status = 403;
        return forbidden;
      }

      const [rows] = await db.query<RowDataPacket[]>(
        `SELECT conclusion_text, row_version, updated_UTC, updated_by
       FROM audit_conclusions
       WHERE audit_id = ? AND archived_UTC IS NULL
       LIMIT 1`,
        [auditId],
      );

      return rows.length
        ? { ...rows[0], updatedAt: dbUtcToIso(rows[0].updated_UTC), version: rowVersionOf(rows[0].row_version) }
        : { conclusion_text: null, updatedAt: null, version: null };
    })
    .get("/audits/:auditId/workspace", async ({ auth, params, set }) => {
      const auditId = Number(params.auditId);

      if (!auth) {
        set.status = 401;
        return unauthorized;
      }

      const access = await canAccessAudit(auth, auditId, "viewer");
      if (!access.orgId) {
        set.status = 404;
        return { error: "Audit not found" };
      }
      if (!access.allowed) {
        set.status = 403;
        return forbidden;
      }

      const [auditRows] = await db.query<RowDataPacket[]>(
        `SELECT a.id, a.org_id, a.name, a.status, a.audit_date_UTC, o.name AS client_name
       FROM audits a
       JOIN organizations o ON o.id = a.org_id AND o.archived_UTC IS NULL
       WHERE a.id = ? AND a.archived_UTC IS NULL
       LIMIT 1`,
        [auditId],
      );

      if (!auditRows.length) {
        set.status = 404;
        return { error: "Audit not found" };
      }

      const orgId = Number(auditRows[0].org_id);
      const auditStatus = String(auditRows[0].status);
      const canLeadEdit = hasOrgRole(auth, orgId, "lead_auditor");
      const canAuditorEdit = hasOrgRole(auth, orgId, "auditor");
      const isLockedForNonLead = auditStatus === "completed" && !canLeadEdit;
      const canEdit = canLeadEdit || (canAuditorEdit && !isLockedForNonLead);
      const statusTransitions = canLeadEdit ? allowedStatusTransitions(auditStatus) : [];

      const [scopeRows] = await db.query<RowDataPacket[]>(
        `SELECT
         p.id AS process_id,
         p.code AS process_code,
         p.name AS process_name,
         p.abbreviation AS process_abbreviation,
         ast.cert_goal_level,
         ast.custom_goal_level,
         so.code AS scope_code,
         so.label AS scope_label
       FROM processes p
       LEFT JOIN audit_scope_targets ast
         ON ast.process_id = p.id
         AND ast.audit_id = ?
         AND ast.archived_UTC IS NULL
       LEFT JOIN scope_options so
         ON so.id = ast.scope_option_id
         AND so.archived_UTC IS NULL
       WHERE p.archived_UTC IS NULL
       ORDER BY p.sort_order ASC`,
        [auditId],
      );

      const scopeByProcess = new Map<string, RowDataPacket>();
      for (const row of scopeRows) {
        scopeByProcess.set(String(row.process_code), row);
      }

      const [assessmentRows] = await db.query<RowDataPacket[]>(
        `SELECT
         aa.id AS assessment_id,
         p.code AS process_code,
         p.name AS process_name,
         p.abbreviation AS process_abbreviation,
         r.id AS requirement_id,
         r.code AS requirement_code,
         r.requirement_text,
         cs.label AS score_label,
         cs.numeric_value AS score_numeric,
         aa.comment_text,
         aa.evidence_text,
         aa.row_version,
         aa.updated_UTC
       FROM audit_assessments aa
       JOIN requirements r ON r.id = aa.requirement_id AND r.archived_UTC IS NULL
       JOIN processes p ON p.id = r.process_id AND p.archived_UTC IS NULL
       LEFT JOIN capability_scores cs ON cs.id = aa.capability_score_id AND cs.archived_UTC IS NULL
       WHERE aa.audit_id = ? AND aa.archived_UTC IS NULL
       ORDER BY p.sort_order ASC, r.sort_order ASC`,
        [auditId],
      );

      const [guidanceRows] = await db.query<RowDataPacket[]>(
        `SELECT DISTINCT rlg.requirement_id, cs.label, rlg.guidance_text
       FROM requirement_level_guidance rlg
       JOIN capability_scores cs ON cs.id = rlg.capability_score_id AND cs.archived_UTC IS NULL
       JOIN audit_assessments aa
         ON aa.requirement_id = rlg.requirement_id AND aa.audit_id = ? AND aa.archived_UTC IS NULL
       WHERE rlg.archived_UTC IS NULL`,
        [auditId],
      );
      const guidanceByRequirement = new Map<number, Record<string, string>>();
      for (const row of guidanceRows) {
        const requirementId = Number(row.requirement_id);
        const entry = guidanceByRequirement.get(requirementId) ?? {};
        entry[String(row.label)] = String(row.guidance_text);
        guidanceByRequirement.set(requirementId, entry);
      }

      const groups = new Map<string, any>();

      for (const row of assessmentRows) {
        const processCode = String(row.process_code);
        if (!groups.has(processCode)) {
          const scope = scopeByProcess.get(processCode);
          groups.set(processCode, {
            processCode,
            processName: row.process_name,
            processAbbreviation: row.process_abbreviation,
            certGoalLevel: scope?.cert_goal_level ?? null,
            customGoalLevel: scope?.custom_goal_level ?? null,
            scopeCode: scope?.scope_code ?? "IN_SCOPE",
            scopeLabel: scope?.scope_label ?? "In scope",
            requirements: [],
          });
        }

        groups.get(processCode).requirements.push({
          assessmentId: Number(row.assessment_id),
          requirementId: Number(row.requirement_id),
          requirementCode: row.requirement_code,
          requirementText: row.requirement_text,
          scoreLabel: row.score_label ?? "Select …",
          scoreNumeric: row.score_numeric,
          scoreGuidance: guidanceByRequirement.get(Number(row.requirement_id)) ?? {},
          commentText: row.comment_text,
          evidenceText: row.evidence_text,
          updatedAt: dbUtcToIso(row.updated_UTC),
          version: rowVersionOf(row.row_version),
        });
      }

      const [details] = await db.query<RowDataPacket[]>(
        `SELECT
         adf.field_key,
         adf.section,
         adf.label,
         adf.guidance_text,
         adr.response_text,
         adr.note_text,
         adr.row_version,
         adr.updated_UTC
       FROM audit_detail_fields adf
       LEFT JOIN audit_detail_responses adr
         ON adr.field_id = adf.id
         AND adr.audit_id = ?
         AND adr.archived_UTC IS NULL
       WHERE adf.archived_UTC IS NULL
       ORDER BY adf.sort_order ASC`,
        [auditId],
      );

      const [conclusionRows] = await db.query<RowDataPacket[]>(
        `SELECT conclusion_text, row_version, updated_UTC
       FROM audit_conclusions
       WHERE audit_id = ? AND archived_UTC IS NULL
       LIMIT 1`,
        [auditId],
      );

      const [scoreOptions] = await db.query<RowDataPacket[]>(
        `SELECT label, numeric_value, sort_order
       FROM capability_scores
       WHERE archived_UTC IS NULL
       ORDER BY sort_order ASC`,
      );

      const [targetLevels] = await db.query<RowDataPacket[]>(
        `SELECT level, label
       FROM target_levels
       WHERE archived_UTC IS NULL
       ORDER BY level ASC`,
      );

      const [scopeOptions] = await db.query<RowDataPacket[]>(
        `SELECT code, label
       FROM scope_options
       WHERE archived_UTC IS NULL
       ORDER BY id ASC`,
      );

      const auditEvents = (await hasTable("audit_events"))
        ? (
            await db.query<RowDataPacket[]>(
              `SELECT
               ae.id,
               ae.event_type,
               ae.entity_type,
               ae.entity_key,
               ae.old_value_json,
               ae.new_value_json,
               ae.actor_user_id,
               u.display_name AS actor_name,
               ae.created_UTC
             FROM audit_events ae
             LEFT JOIN users u ON u.id = ae.actor_user_id
             WHERE ae.audit_id = ?
             ORDER BY ae.created_UTC DESC, ae.id DESC
             LIMIT 100`,
              [auditId],
            )
          )[0]
        : [];

      const conclusionUpdatedAt = conclusionRows.length ? dbUtcToIso(conclusionRows[0].updated_UTC) : null;
      const conclusionVersion = conclusionRows.length ? rowVersionOf(conclusionRows[0].row_version) : null;

      return {
        audit: auditRows[0],
        permissions: {
          canEdit,
          canLeadEdit,
          canExport: canAuditorEdit,
          canManageStatus: canLeadEdit,
          canManageScopeTargets: canLeadEdit && auditStatus === "draft",
          isLockedForNonLead,
          allowedStatusTransitions: statusTransitions,
        },
        groupedProcesses: Array.from(groups.values()),
        // version fields (row_version) are the values to send back as baseVersion. updatedAt fields (ISO 8601
        // UTC, ms precision) are informational.
        details: details.map((row) => ({
          ...row,
          updatedAt: dbUtcToIso(row.updated_UTC),
          version: rowVersionOf(row.row_version),
        })),
        conclusion: conclusionRows.length
          ? { ...conclusionRows[0], updatedAt: conclusionUpdatedAt, version: conclusionVersion }
          : { conclusion_text: null, updatedAt: null, version: null },
        conclusionUpdatedAt,
        conclusionVersion,
        auditEvents,
        dropdowns: {
          scoreOptions,
          targetLevels,
          scopeOptions,
        },
      };
    })
    .get("/assessments/:assessmentId/history", async ({ auth, params, set }) => {
      const assessmentId = Number(params.assessmentId);

      if (!auth) {
        set.status = 401;
        return unauthorized;
      }

      const [assessmentRows] = await db.query<RowDataPacket[]>(
        `SELECT aa.id, a.org_id
       FROM audit_assessments aa
       JOIN audits a ON a.id = aa.audit_id AND a.archived_UTC IS NULL
       JOIN organizations o ON o.id = a.org_id AND o.archived_UTC IS NULL
       WHERE aa.id = ? AND aa.archived_UTC IS NULL
       LIMIT 1`,
        [assessmentId],
      );

      if (!assessmentRows.length) {
        set.status = 404;
        return { error: "Assessment not found" };
      }

      if (!hasOrgRole(auth, Number(assessmentRows[0].org_id), "viewer")) {
        // Non-members get the same 404 as for a missing assessment (no cross-client ID oracle).
        set.status = 404;
        return { error: "Assessment not found" };
      }

      const [events] = await db.query<RowDataPacket[]>(
        `SELECT id, event_type, old_value_json, new_value_json, actor_user_id, created_UTC
       FROM assessment_events
       WHERE audit_assessment_id = ?
       ORDER BY created_UTC ASC, id ASC`,
        [assessmentId],
      );

      const [notes] = await db.query<RowDataPacket[]>(
        `SELECT id, note_text, created_by, created_UTC
       FROM assessment_notes
       WHERE audit_assessment_id = ? AND archived_UTC IS NULL
       ORDER BY created_UTC ASC, id ASC`,
        [assessmentId],
      );

      return { events, notes };
    })
    .post("/assessments/:assessmentId/archive", async ({ auth, params, set }) => {
      const assessmentId = Number(params.assessmentId);

      if (!auth) {
        set.status = 401;
        return unauthorized;
      }

      const [rows] = await db.query<RowDataPacket[]>(
        `SELECT aa.id, aa.audit_id, a.org_id, aa.archived_UTC
       FROM audit_assessments aa
       JOIN audits a ON a.id = aa.audit_id AND a.archived_UTC IS NULL
       JOIN organizations o ON o.id = a.org_id AND o.archived_UTC IS NULL
       WHERE aa.id = ?
       LIMIT 1`,
        [assessmentId],
      );

      if (!rows.length) {
        set.status = 404;
        return { error: "Assessment not found" };
      }

      if (!hasOrgRole(auth, Number(rows[0].org_id), "viewer")) {
        // Non-members get the same 404 as for a missing assessment (no cross-client ID oracle).
        set.status = 404;
        return { error: "Assessment not found" };
      }
      if (!hasOrgRole(auth, Number(rows[0].org_id), "lead_auditor")) {
        set.status = 403;
        return forbidden;
      }

      if (rows[0].archived_UTC) {
        set.status = 409;
        return { error: "Assessment is already archived" };
      }

      const archiveWrite = await runAuditWrite(set, async (conn) => {
        await lockAuditForWrite(conn, Number(rows[0].audit_id), { canWriteCompleted: true });
        const [archiveResult] = await conn.execute(
          `UPDATE audit_assessments
         SET archived_UTC = UTC_TIMESTAMP(3), updated_UTC = UTC_TIMESTAMP(3), updated_by = ?,
             row_version = row_version + 1
         WHERE id = ? AND archived_UTC IS NULL`,
          [auth.sub, assessmentId],
        );
        if (affectedRowsOf(archiveResult) === 0) return false;

        await insertAssessmentEvent(conn, assessmentId, "assessment_archived", null, null, auth.sub);
        await recordAuditEvent(
          Number(rows[0].audit_id),
          "assessment_archived",
          auth.sub,
          { assessmentId, archived: false },
          { assessmentId, archived: true },
          "assessment",
          String(assessmentId),
          conn,
        );
        return true;
      });
      if (!archiveWrite.ok) return archiveWrite.body;

      if (!archiveWrite.value) {
        set.status = 409;
        return { error: "Assessment could not be archived" };
      }

      return { archived: true };
    })
    .post("/assessments/:assessmentId/restore", async ({ auth, params, set }) => {
      const assessmentId = Number(params.assessmentId);

      if (!auth) {
        set.status = 401;
        return unauthorized;
      }

      const [rows] = await db.query<RowDataPacket[]>(
        `SELECT aa.id, aa.audit_id, a.org_id, aa.archived_UTC
       FROM audit_assessments aa
       JOIN audits a ON a.id = aa.audit_id AND a.archived_UTC IS NULL
       JOIN organizations o ON o.id = a.org_id AND o.archived_UTC IS NULL
       WHERE aa.id = ?
       LIMIT 1`,
        [assessmentId],
      );

      if (!rows.length) {
        set.status = 404;
        return { error: "Assessment not found" };
      }

      if (!hasOrgRole(auth, Number(rows[0].org_id), "viewer")) {
        // Non-members get the same 404 as for a missing assessment (no cross-client ID oracle).
        set.status = 404;
        return { error: "Assessment not found" };
      }
      if (!hasOrgRole(auth, Number(rows[0].org_id), "lead_auditor")) {
        set.status = 403;
        return forbidden;
      }

      if (!rows[0].archived_UTC) {
        set.status = 409;
        return { error: "Assessment is already active" };
      }

      let restoreWrite: Awaited<ReturnType<typeof runAuditWrite<boolean>>>;
      try {
        restoreWrite = await runAuditWrite(set, async (conn) => {
          await lockAuditForWrite(conn, Number(rows[0].audit_id), { canWriteCompleted: true });
          // The restored row continues after every row of its requirement (a newer one may have been created and
          // archived meanwhile), so a version a client saw on another row never matches it.
          const [maxRows] = await conn.query<RowDataPacket[]>(
            `SELECT MAX(other.row_version) AS max_version
           FROM audit_assessments target
           JOIN audit_assessments other
             ON other.audit_id = target.audit_id AND other.requirement_id = target.requirement_id
           WHERE target.id = ?`,
            [assessmentId],
          );
          const [restoreResult] = await conn.execute(
            `UPDATE audit_assessments
           SET archived_UTC = NULL, updated_UTC = UTC_TIMESTAMP(3), updated_by = ?, row_version = ?
           WHERE id = ? AND archived_UTC IS NOT NULL`,
            [auth.sub, (rowVersionOf(maxRows[0]?.max_version) ?? 0) + 1, assessmentId],
          );
          if (affectedRowsOf(restoreResult) === 0) return false;

          await insertAssessmentEvent(conn, assessmentId, "assessment_restored", null, null, auth.sub);
          await recordAuditEvent(
            Number(rows[0].audit_id),
            "assessment_restored",
            auth.sub,
            { assessmentId, archived: true },
            { assessmentId, archived: false },
            "assessment",
            String(assessmentId),
            conn,
          );
          return true;
        });
      } catch (error) {
        if (isDuplicateKeyError(error)) {
          // Another active assessment already exists for the same requirement in this audit.
          set.status = 409;
          return { error: "An active assessment already exists for this requirement" };
        }
        throw error;
      }

      if (!restoreWrite.ok) return restoreWrite.body;
      if (!restoreWrite.value) {
        set.status = 409;
        return { error: "Assessment could not be restored" };
      }

      return { restored: true };
    })
    .get("/audits/:auditId/results/all", async ({ auth, params, set }) => {
      if (!auth) {
        set.status = 401;
        return unauthorized;
      }

      const auditId = Number(params.auditId);
      const access = await canAccessAudit(auth, auditId, "viewer");
      if (!access.orgId) {
        set.status = 404;
        return { error: "Audit not found" };
      }
      if (!access.allowed) {
        set.status = 403;
        return forbidden;
      }

      const [rows] = await db.query<RowDataPacket[]>(
        `SELECT *
       FROM v_all_results
       WHERE audit_id = ?
       ORDER BY process_code, requirement_code`,
        [auditId],
      );

      return rows;
    })
    .get("/audits/:auditId/results/certification", async ({ auth, params, set }) => {
      if (!auth) {
        set.status = 401;
        return unauthorized;
      }

      const auditId = Number(params.auditId);
      const access = await canAccessAudit(auth, auditId, "viewer");
      if (!access.orgId) {
        set.status = 404;
        return { error: "Audit not found" };
      }
      if (!access.allowed) {
        set.status = 403;
        return forbidden;
      }

      const [rows] = await db.query<RowDataPacket[]>(
        `SELECT *
       FROM v_certification_results
       WHERE audit_id = ?
       ORDER BY process_code`,
        [auditId],
      );

      return rows;
    })
    .get("/audits/:auditId/results/gaps", async ({ auth, params, set }) => {
      if (!auth) {
        set.status = 401;
        return unauthorized;
      }

      const auditId = Number(params.auditId);
      const access = await canAccessAudit(auth, auditId, "viewer");
      if (!access.orgId) {
        set.status = 404;
        return { error: "Audit not found" };
      }
      if (!access.allowed) {
        set.status = 403;
        return forbidden;
      }

      const [rows] = await db.query<RowDataPacket[]>(
        `SELECT *
       FROM v_gap_analysis
       WHERE audit_id = ?
       ORDER BY process_code, requirement_code`,
        [auditId],
      );

      return rows;
    })
    .get("/orgs/:orgId/trends", async ({ auth, params, set }) => {
      const orgId = Number(params.orgId);

      if (!auth) {
        set.status = 401;
        return unauthorized;
      }
      if (!hasOrgRole(auth, orgId, "viewer")) {
        set.status = 403;
        return forbidden;
      }
      if (!(await activeOrgExists(orgId))) {
        set.status = 404;
        return notFound;
      }

      const [rows] = await db.query<RowDataPacket[]>(
        `SELECT *
       FROM v_trends
       WHERE org_id = ?
       ORDER BY audit_date_UTC DESC, process_code`,
        [orgId],
      );

      return rows;
    }) as unknown as AppBase;
