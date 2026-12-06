// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import type { AppBase } from "../app-base";
import type { Queryable, RowDataPacket } from "../support";
import {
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
  notFound,
  recordAuditEvent,
  scopeTargetsSchema,
  unauthorized,
  updateStatusSchema,
  withTransaction,
} from "../support";
import { dbUtcToIso, isConcurrencyConflict, unknownValues } from "../validation";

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
// serialize with in-flight writes. Re-validates the lock state the early canAccessAudit check saw.
const lockAuditForWrite = async (
  conn: Queryable,
  auditId: number,
  options: { canWriteCompleted: boolean; requiredStatus?: string; requiredStatusMessage?: string },
): Promise<string> => {
  const [rows] = await conn.query<RowDataPacket[]>(
    "SELECT status FROM audits WHERE id = ? AND archived_UTC IS NULL FOR UPDATE",
    [auditId],
  );
  if (!rows.length) throw new AuditWriteRejected(404, "Audit not found");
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

export const registerAuditRoutes = (app: AppBase): AppBase =>
  app
    .get("/orgs/:orgId/audits", async ({ auth, params, set }) => {
      const orgId = Number(params.orgId);
      if (!auth) {
        set.status = 401;
        return unauthorized;
      }
      if (!hasOrgRole(auth, orgId, "viewer")) {
        set.status = 403;
        return forbidden;
      }

      const [rows] = await db.query<RowDataPacket[]>(
        `SELECT id, org_id, name, status, audit_date_UTC, created_UTC, updated_UTC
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

      let auditId: number;
      try {
        auditId = await withTransaction(async (conn) => {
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
          return newAuditId;
        });
      } catch (error) {
        if (error instanceof AuditWriteRejected) {
          set.status = error.httpStatus;
          return { error: error.message };
        }
        if (isDuplicateKeyError(error)) {
          set.status = 409;
          return { error: "An audit with this name already exists for this client" };
        }
        throw error;
      }

      set.status = 201;
      return { id: auditId };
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

      // Compare-and-set on the status we validated against: a concurrent transition makes this a no-op (409).
      const changed = await withTransaction(async (conn) => {
        const [lockedRows] = await conn.query<RowDataPacket[]>(
          "SELECT status FROM audits WHERE id = ? AND archived_UTC IS NULL FOR UPDATE",
          [auditId],
        );
        if (!lockedRows.length || String(lockedRows[0].status) !== String(access.status)) return false;

        const [updateResult] = await conn.execute(
          `UPDATE audits
         SET status = ?, completed_UTC = ${completedAt}, updated_by = ?, updated_UTC = UTC_TIMESTAMP(3)
         WHERE id = ? AND archived_UTC IS NULL AND status = ?`,
          [payload.status, auth.sub, auditId, String(access.status)],
        );
        if (affectedRowsOf(updateResult) === 0) return false;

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
        return true;
      });

      if (!changed) {
        set.status = 409;
        return { error: "Audit status was changed concurrently; reload and try again" };
      }

      return { id: auditId, status: payload.status };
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

      // The active-row lookup goes through the generated columns behind uq_audit_assessments_active, so the
      // FOR UPDATE lock covers exactly the one active row (or its gap). Concurrent saves of the same row
      // serialize; a lost insert race surfaces as ER_DUP_ENTRY and is retried as an update.
      const lockActiveRow = async (conn: Queryable, requirementId: number) => {
        const [rows] = await conn.query<RowDataPacket[]>(
          `SELECT id, capability_score_id, comment_text, evidence_text, updated_UTC
           FROM audit_assessments
           WHERE active_audit_id = ? AND active_requirement_id = ?
           LIMIT 1
           FOR UPDATE`,
          [auditId, requirementId],
        );
        return rows[0] ?? null;
      };

      const readUpdatedAt = async (conn: Queryable, assessmentId: number): Promise<string | null> => {
        const [rows] = await conn.query<RowDataPacket[]>("SELECT updated_UTC FROM audit_assessments WHERE id = ?", [
          assessmentId,
        ]);
        return dbUtcToIso(rows[0]?.updated_UTC);
      };

      const requirementIdOf = (code: string): number => {
        const id = requirementIdByCode.get(code);
        if (!id) throw new Error("validated requirement vanished");
        return id;
      };

      const canWriteCompleted = hasOrgRole(auth, access.orgId, "lead_auditor");
      const written = await runAuditWrite(set, async (conn) => {
        await lockAuditForWrite(conn, auditId, {
          canWriteCompleted,
        });

        // Pass 1: lock every target row and check the optimistic-concurrency bases. Any mismatch aborts the
        // whole request before a single row is written.
        const conflicts: Array<Record<string, unknown>> = [];
        for (const item of payload.items) {
          const current = await lockActiveRow(conn, requirementIdOf(item.requirementCode));
          if (isConcurrencyConflict(item.baseUpdatedUTC, current?.updated_UTC ?? null)) {
            conflicts.push({
              requirementCode: item.requirementCode,
              currentUpdatedUTC: dbUtcToIso(current?.updated_UTC),
            });
          }
        }
        if (conflicts.length) throw new WriteConflict(conflicts);

        // Pass 2: write. An omitted field keeps the stored value; an explicit null clears it.
        let count = 0;
        const items: Array<{ requirementCode: string; updatedAt: string | null }> = [];
        for (const item of payload.items) {
          const requirementId = requirementIdOf(item.requirementCode);
          const requestedScoreId =
            item.scoreLabel === undefined ? undefined : (scoreIdByLabel.get(item.scoreLabel) ?? null);
          let existing = await lockActiveRow(conn, requirementId);

          if (!existing) {
            const scoreId = requestedScoreId === undefined ? defaultScoreId : requestedScoreId;
            const commentText = item.commentText ?? null;
            const evidenceText = item.evidenceText ?? null;
            try {
              const [insertResult] = await conn.execute(
                `INSERT INTO audit_assessments
                 (audit_id, requirement_id, capability_score_id, comment_text, evidence_text, updated_by)
               VALUES (?, ?, ?, ?, ?, ?)`,
                [auditId, requirementId, scoreId, commentText, evidenceText, auth.sub],
              );
              const newId = insertIdOf(insertResult);
              await insertAssessmentEvent(
                conn,
                newId,
                "assessment_created",
                null,
                { capabilityScoreId: scoreId, commentText, evidenceText },
                auth.sub,
              );
              count += 1;
              items.push({ requirementCode: item.requirementCode, updatedAt: await readUpdatedAt(conn, newId) });
              continue;
            } catch (error) {
              if (!isDuplicateKeyError(error)) throw error;
              existing = await lockActiveRow(conn, requirementId);
              if (!existing) throw error;
            }
          }

          const existingId = Number(existing.id);
          const previousScoreId = existing.capability_score_id ?? null;
          const scoreId = requestedScoreId === undefined ? previousScoreId : requestedScoreId;
          const commentText = item.commentText === undefined ? (existing.comment_text ?? null) : item.commentText;
          const evidenceText = item.evidenceText === undefined ? (existing.evidence_text ?? null) : item.evidenceText;

          const scoreChanged = Number(previousScoreId ?? -1) !== Number(scoreId ?? -1);
          const commentChanged = !sameValue(existing.comment_text, commentText);
          const evidenceChanged = !sameValue(existing.evidence_text, evidenceText);

          if (scoreChanged || commentChanged || evidenceChanged) {
            await conn.execute(
              `UPDATE audit_assessments
               SET capability_score_id = ?, comment_text = ?, evidence_text = ?, updated_by = ?, updated_UTC = UTC_TIMESTAMP(3)
               WHERE id = ?`,
              [scoreId, commentText, evidenceText, auth.sub, existingId],
            );

            if (scoreChanged) {
              await insertAssessmentEvent(
                conn,
                existingId,
                "score_changed",
                { capabilityScoreId: previousScoreId },
                { capabilityScoreId: scoreId },
                auth.sub,
              );
            }
            if (commentChanged) {
              await insertAssessmentEvent(
                conn,
                existingId,
                "comment_changed",
                { commentText: existing.comment_text ?? null },
                { commentText },
                auth.sub,
              );
            }
            if (evidenceChanged) {
              await insertAssessmentEvent(
                conn,
                existingId,
                "evidence_changed",
                { evidenceText: existing.evidence_text ?? null },
                { evidenceText },
                auth.sub,
              );
            }
            count += 1;
          }

          items.push({ requirementCode: item.requirementCode, updatedAt: await readUpdatedAt(conn, existingId) });
        }
        return { count, items };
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

      // Locks the single active response row (or its gap) through the generated active_* unique key.
      const lockActiveDetail = async (conn: Queryable, fieldId: number) => {
        const [rows] = await conn.query<RowDataPacket[]>(
          `SELECT id, response_text, note_text, updated_UTC
           FROM audit_detail_responses
           WHERE active_audit_id = ? AND active_field_id = ?
           LIMIT 1
           FOR UPDATE`,
          [auditId, fieldId],
        );
        return rows[0] ?? null;
      };

      const canWriteCompleted = hasOrgRole(auth, access.orgId, "lead_auditor");
      const detailsWrite = await runAuditWrite(set, async (conn) => {
        await lockAuditForWrite(conn, auditId, {
          canWriteCompleted,
        });

        // Pass 1: lock and check every optimistic-concurrency base; any mismatch aborts before writing.
        const conflicts: Array<Record<string, unknown>> = [];
        for (const item of payload.items) {
          const current = await lockActiveDetail(conn, fieldIdOf(item.fieldKey));
          if (isConcurrencyConflict(item.baseUpdatedUTC, current?.updated_UTC ?? null)) {
            conflicts.push({ fieldKey: item.fieldKey, currentUpdatedUTC: dbUtcToIso(current?.updated_UTC) });
          }
        }
        if (conflicts.length) throw new WriteConflict(conflicts);

        // Pass 2: write. An omitted field keeps the stored value; an explicit null clears it.
        let count = 0;
        const items: Array<{ fieldKey: string; updatedAt: string | null }> = [];
        for (const item of payload.items) {
          const fieldId = fieldIdOf(item.fieldKey);
          const existing = await lockActiveDetail(conn, fieldId);

          const previousValue = existing
            ? { responseText: existing.response_text ?? null, noteText: existing.note_text ?? null }
            : null;
          const nextValue = {
            responseText: item.responseText === undefined ? (previousValue?.responseText ?? null) : item.responseText,
            noteText: item.noteText === undefined ? (previousValue?.noteText ?? null) : item.noteText,
          };

          const changed =
            !previousValue ||
            !sameValue(previousValue.responseText, nextValue.responseText) ||
            !sameValue(previousValue.noteText, nextValue.noteText);

          if (changed) {
            await conn.execute(
              `INSERT INTO audit_detail_responses (audit_id, field_id, response_text, note_text, updated_by)
             VALUES (?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
               response_text = VALUES(response_text),
               note_text = VALUES(note_text),
               updated_by = VALUES(updated_by),
               updated_UTC = UTC_TIMESTAMP(3)`,
              [auditId, fieldId, nextValue.responseText, nextValue.noteText, auth.sub],
            );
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

          const after = await lockActiveDetail(conn, fieldId);
          items.push({ fieldKey: item.fieldKey, updatedAt: dbUtcToIso(after?.updated_UTC) });
        }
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
      const parsed = auditConclusionSchema.safeParse(body ?? {});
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
            `SELECT id, conclusion_text, updated_UTC
           FROM audit_conclusions
           WHERE active_audit_id = ?
           LIMIT 1
           FOR UPDATE`,
            [auditId],
          );
          return rows[0] ?? null;
        };
        const existing = await lockConclusion();

        if (isConcurrencyConflict(payload.baseUpdatedUTC, existing?.updated_UTC ?? null)) {
          throw new WriteConflict([{ currentUpdatedUTC: dbUtcToIso(existing?.updated_UTC) }]);
        }

        // conclusionText omitted = keep the stored value (nothing to write); explicit null clears it.
        const previousConclusion = existing ? (existing.conclusion_text ?? null) : null;
        if (payload.conclusionText === undefined) {
          return { count: 0, updatedAt: dbUtcToIso(existing?.updated_UTC) };
        }
        const nextConclusion = payload.conclusionText;
        if (existing && sameValue(previousConclusion, nextConclusion)) {
          return { count: 0, updatedAt: dbUtcToIso(existing.updated_UTC) };
        }

        await conn.execute(
          `INSERT INTO audit_conclusions (audit_id, conclusion_text, updated_by)
         VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE
           conclusion_text = VALUES(conclusion_text),
           updated_by = VALUES(updated_by),
           updated_UTC = UTC_TIMESTAMP(3)`,
          [auditId, nextConclusion, auth.sub],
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
        const after = await lockConclusion();
        return { count: 1, updatedAt: dbUtcToIso(after?.updated_UTC) };
      });
      if (!conclusionWrite.ok) return conclusionWrite.body;

      return { updated: conclusionWrite.value.count, updatedAt: conclusionWrite.value.updatedAt };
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

      // updatedAt (ISO 8601 UTC, ms precision) is the value to send back as baseUpdatedUTC.
      return rows.map((row) => ({ ...row, updatedAt: dbUtcToIso(row.updated_UTC) }));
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
        `SELECT conclusion_text, updated_UTC, updated_by
       FROM audit_conclusions
       WHERE audit_id = ? AND archived_UTC IS NULL
       LIMIT 1`,
        [auditId],
      );

      return rows.length
        ? { ...rows[0], updatedAt: dbUtcToIso(rows[0].updated_UTC) }
        : { conclusion_text: null, updatedAt: null };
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
        `SELECT conclusion_text, updated_UTC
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
        // updatedAt fields (ISO 8601 UTC, ms precision) are the values to send back as baseUpdatedUTC.
        details: details.map((row) => ({ ...row, updatedAt: dbUtcToIso(row.updated_UTC) })),
        conclusion: conclusionRows.length
          ? { ...conclusionRows[0], updatedAt: conclusionUpdatedAt }
          : { conclusion_text: null, updatedAt: null },
        conclusionUpdatedAt,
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

      const archived = await withTransaction(async (conn) => {
        const [archiveResult] = await conn.execute(
          `UPDATE audit_assessments
         SET archived_UTC = UTC_TIMESTAMP(3), updated_UTC = UTC_TIMESTAMP(3), updated_by = ?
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

      if (!archived) {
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

      let restored: boolean;
      try {
        restored = await withTransaction(async (conn) => {
          const [restoreResult] = await conn.execute(
            `UPDATE audit_assessments
           SET archived_UTC = NULL, updated_UTC = UTC_TIMESTAMP(3), updated_by = ?
           WHERE id = ? AND archived_UTC IS NOT NULL`,
            [auth.sub, assessmentId],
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

      if (!restored) {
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

      const [rows] = await db.query<RowDataPacket[]>(
        `SELECT *
       FROM v_trends
       WHERE org_id = ?
       ORDER BY audit_date_UTC DESC, process_code`,
        [orgId],
      );

      return rows;
    }) as unknown as AppBase;
