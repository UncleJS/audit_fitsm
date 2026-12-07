// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import type { Queryable, RowDataPacket } from "./support";
import { activeOrgExists, withTransaction } from "./support";

export const AUDIT_LOCKED_MESSAGE = "Audit is completed and locked for non-lead roles";

// Raised inside a write transaction when the locked audit row no longer permits the write.
export class AuditWriteRejected extends Error {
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
// With `orgLock: "update"` the client row is locked exclusively instead, which serialises evidence uploads across
// all audits of one client (the per-client byte quota). The order is always audit row, then client row; nothing
// locks a client row and then an audit row (client rename, archive and restore lock the client row only), so
// this cannot form a cycle. The exclusive lock is taken directly, never upgraded from a share lock.
export const lockAuditForWrite = async (
  conn: Queryable,
  auditId: number,
  options: {
    canWriteCompleted: boolean;
    requiredStatus?: string;
    requiredStatusMessage?: string;
    orgLock?: "share" | "update";
  },
): Promise<string> => {
  const [rows] = await conn.query<RowDataPacket[]>(
    "SELECT status, org_id FROM audits WHERE id = ? AND archived_UTC IS NULL FOR UPDATE",
    [auditId],
  );
  if (!rows.length) throw new AuditWriteRejected(404, "Audit not found");
  if (!(await activeOrgExists(Number(rows[0].org_id), conn, options.orgLock ?? "share"))) {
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
export class WriteConflict extends Error {
  constructor(readonly conflicts: Array<Record<string, unknown>>) {
    super("Conflict");
  }
}

// Runs a write transaction and maps AuditWriteRejected / WriteConflict to their HTTP status and body.
export const runAuditWrite = async <T>(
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

/** Appends one row to an assessment's history (assessment_events) in the caller's transaction. */
export const insertAssessmentEvent = async (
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
