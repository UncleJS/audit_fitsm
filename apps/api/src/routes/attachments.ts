// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import type { AppBase } from "../app-base";
import { applySecurityHeaders } from "../app-base";
import { AuditWriteRejected, insertAssessmentEvent, lockAuditForWrite, WriteConflict } from "../audit-write";
import {
  checkEvidenceQuota,
  claimUploadSlot,
  diskSpaceAt,
  hasRoomForUpload,
  moveIntoPlace,
  removeFileQuietly,
  storedEvidencePath,
  streamToFileWithLimit,
  tempUploadPath,
  uploadsInFlight,
} from "../evidence-store";
import { cleanFileName, createContentSniffer, type SniffRejectReason, storedFileName } from "../file-sniff";
import { contentDispositionAttachmentUtf8 } from "../paths";
import { checkProtectedRateLimit } from "../rate-limit";
import { protectedBucketStore } from "../rate-limit-db";
import type { Queryable, RowDataPacket } from "../support";
import {
  config,
  db,
  forbidden,
  hasOrgRole,
  isDuplicateKeyError,
  logSecurityEvent,
  queryValue,
  randomUUID,
  recordAuditEvent,
  unauthorized,
  withTransaction,
} from "../support";
import { contentLengthExceeds, dbUtcToIso, PayloadTooLargeError, parseIdParam } from "../validation";

/** Longest accepted raw `fileName` query value (before cleaning). */
export const MAX_RAW_FILE_NAME_CHARS = 1024;

const assessmentNotFound = { error: "Assessment not found" };
const attachmentNotFound = { error: "Attachment not found" };
const duplicateAttachment = { error: "This file is already attached to the assessment" };

const SNIFF_MESSAGES: Record<SniffRejectReason, string> = {
  empty: "The file is empty",
  unsupported_type: "Only PDF, PNG, JPEG and UTF-8 plain text files are accepted",
  active_content: "The file looks like HTML, SVG or XML, which is not accepted",
  embedded_archive: "The file contains an embedded archive, which is not accepted",
};

/** Public shape of one attachment row. */
export const attachmentView = (row: RowDataPacket) => ({
  id: Number(row.id),
  assessmentId: Number(row.audit_assessment_id),
  auditId: Number(row.audit_id),
  fileName: String(row.display_name),
  contentType: String(row.content_type),
  sizeBytes: Number(row.file_size_bytes),
  sha256: String(row.sha256_hex),
  scanStatus: String(row.scan_status),
  rowVersion: Number(row.row_version),
  uploadedBy: Number(row.uploaded_by),
  uploadedByName:
    row.uploaded_by_name === undefined || row.uploaded_by_name === null ? null : String(row.uploaded_by_name),
  createdUTC: dbUtcToIso(row.created_UTC),
});

const ATTACHMENT_COLUMNS = `att.id, att.audit_assessment_id, att.audit_id, att.display_name, att.content_type,
  att.file_size_bytes, att.sha256_hex, att.scan_status, att.row_version, att.uploaded_by, att.created_UTC,
  u.display_name AS uploaded_by_name`;

/** Active attachments of one assessment, oldest first (also used by the workspace payload). */
export const listAssessmentAttachments = async (
  assessmentIds: number[],
  executor: Queryable = db,
): Promise<Map<number, ReturnType<typeof attachmentView>[]>> => {
  const byAssessment = new Map<number, ReturnType<typeof attachmentView>[]>();
  if (!assessmentIds.length) return byAssessment;
  const [rows] = await executor.query<RowDataPacket[]>(
    `SELECT ${ATTACHMENT_COLUMNS}
     FROM assessment_attachments att
     LEFT JOIN users u ON u.id = att.uploaded_by
     WHERE att.audit_assessment_id IN (?) AND att.archived_UTC IS NULL
     ORDER BY att.created_UTC ASC, att.id ASC`,
    [assessmentIds],
  );
  for (const row of rows) {
    const view = attachmentView(row);
    const list = byAssessment.get(view.assessmentId) ?? [];
    list.push(view);
    byAssessment.set(view.assessmentId, list);
  }
  return byAssessment;
};

/** The active assessment with its active audit and client, or null. */
const findActiveAssessment = async (assessmentId: number, executor: Queryable = db): Promise<RowDataPacket | null> => {
  const [rows] = await executor.query<RowDataPacket[]>(
    `SELECT aa.id, aa.audit_id, a.org_id, a.status
     FROM audit_assessments aa
     JOIN audits a ON a.id = aa.audit_id AND a.archived_UTC IS NULL
     JOIN organizations o ON o.id = a.org_id AND o.archived_UTC IS NULL
     WHERE aa.id = ? AND aa.archived_UTC IS NULL
     LIMIT 1`,
    [assessmentId],
  );
  return rows[0] ?? null;
};

/** Per-user bucket shared by uploads and removals (EVIDENCE_UPLOAD_LIMIT per EVIDENCE_UPLOAD_WINDOW_SEC). */
const checkAttachmentWriteLimit = (userId: number) =>
  checkProtectedRateLimit(
    protectedBucketStore,
    `attachment-write:${userId}`,
    config.evidence.uploadWindowSec * 1000,
    config.evidence.uploadLimit,
  );

const reject = (reason: string, fields: Record<string, number | string | boolean | null>): void => {
  logSecurityEvent("attachment_rejected", { reason, ...fields });
};

export const registerAttachmentRoutes = (app: AppBase): AppBase =>
  app
    .get("/assessments/:assessmentId/attachments", async ({ auth, params, set }) => {
      const assessmentId = Number(params.assessmentId);
      if (!auth) {
        set.status = 401;
        return unauthorized;
      }
      const assessment = await findActiveAssessment(assessmentId);
      if (!assessment || !hasOrgRole(auth, Number(assessment.org_id), "viewer")) {
        set.status = 404;
        return assessmentNotFound;
      }
      return (await listAssessmentAttachments([assessmentId])).get(assessmentId) ?? [];
    })
    .post("/assessments/:assessmentId/attachments", async ({ auth, params, query, request, set }) => {
      const assessmentId = Number(params.assessmentId);
      if (!auth) {
        set.status = 401;
        return unauthorized;
      }
      const logFields = { user: auth.sub, assessment: assessmentId };

      // Claimed synchronously, before the first await, so no number of parallel requests can get past the caps:
      // EVIDENCE_MAX_IN_FLIGHT_PER_USER per user and EVIDENCE_MAX_IN_FLIGHT_TOTAL for the whole process. Bun holds
      // an unread request body in memory, so this also bounds what callers can make the server buffer.
      const slot = claimUploadSlot(auth.sub, config.evidence.maxInFlightPerUser, config.evidence.maxInFlightTotal);
      if (!slot.ok) {
        set.status = 429;
        set.headers["retry-after"] = "1";
        reject(slot.reason === "user" ? "too_many_in_flight" : "server_busy", logFields);
        return {
          error: slot.reason === "user" ? "Too many uploads in progress" : "The server is busy with other uploads",
        };
      }
      try {
        // The body is the raw file. Its type is sniffed from the bytes; the declared type only has to say "raw bytes".
        const declaredType = (request.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
        if (declaredType !== "application/octet-stream") {
          set.status = 415;
          reject("content_type", logFields);
          return { error: "Send the file as the raw request body with Content-Type: application/octet-stream" };
        }

        const rawName = queryValue(query, "fileName", "");
        if (!rawName || rawName.length > MAX_RAW_FILE_NAME_CHARS) {
          set.status = 400;
          reject("invalid_file_name", logFields);
          return { error: "fileName is required (1-1024 characters)" };
        }

        // Rate limit before anything else reads the body (the body is still unread on the socket).
        const rate = await checkAttachmentWriteLimit(auth.sub);
        if (!rate.allowed) {
          set.status = 429;
          set.headers["retry-after"] = String(rate.retryAfterSec ?? 1);
          reject("rate_limited", logFields);
          return { error: "Attachment upload rate limit exceeded" };
        }

        const assessment = await findActiveAssessment(assessmentId);
        if (!assessment || !hasOrgRole(auth, Number(assessment.org_id), "viewer")) {
          set.status = 404;
          return assessmentNotFound;
        }
        const orgId = Number(assessment.org_id);
        const auditId = Number(assessment.audit_id);
        if (!hasOrgRole(auth, orgId, "auditor")) {
          set.status = 403;
          reject("forbidden", logFields);
          return forbidden;
        }
        const canWriteCompleted = hasOrgRole(auth, orgId, "lead_auditor");
        if (String(assessment.status) === "completed" && !canWriteCompleted) {
          set.status = 409;
          reject("audit_locked", logFields);
          return { error: "Audit is completed and locked for non-lead roles" };
        }

        // Belt and braces: onRequest already refused a declared length over the cap.
        const declared = request.headers.get("content-length");
        if (contentLengthExceeds(declared, config.evidence.maxFileBytes)) {
          set.status = 413;
          reject("too_large", logFields);
          return { error: "Payload too large" };
        }

        const storageKey = randomUUID();
        const tempPath = tempUploadPath(config.evidence.dir, storageKey);
        const finalPath = storedEvidencePath(config.evidence.dir, orgId, auditId, storageKey);
        let committed = false;
        let moved = false;
        try {
          const declaredBytes = declared !== null && /^\d+$/.test(declared) ? Number(declared) : null;
          // Every other upload in flight may still write up to the file cap; that space counts as taken.
          const reserved = Math.max(0, uploadsInFlight() - 1) * config.evidence.maxFileBytes;
          const space = await diskSpaceAt(config.evidence.dir);
          if (!hasRoomForUpload(space, declaredBytes ?? config.evidence.maxFileBytes, reserved, config.evidence)) {
            set.status = 507;
            reject("disk_full", logFields);
            return { error: "Not enough free space for evidence uploads" };
          }

          const sniffer = createContentSniffer();
          let streamed: Awaited<ReturnType<typeof streamToFileWithLimit>>;
          try {
            streamed = await streamToFileWithLimit(request.body, tempPath, config.evidence.maxFileBytes, sniffer.push);
          } catch (error) {
            if (error instanceof PayloadTooLargeError) {
              set.status = 413;
              reject("too_large", logFields);
              return { error: "Payload too large" };
            }
            throw error;
          }

          const sniffed = sniffer.finish();
          if (!sniffed.ok) {
            set.status = 415;
            reject(sniffed.reason, { ...logFields, bytes: streamed.sizeBytes });
            return { error: SNIFF_MESSAGES[sniffed.reason] };
          }
          const fileName = storedFileName(cleanFileName(rawName), sniffed.type);
          if (fileName === null) {
            set.status = 415;
            reject("extension_mismatch", { ...logFields, detected: sniffed.type.kind });
            return { error: `The file name extension does not match the file content (${sniffed.type.contentType})` };
          }

          const outcome = await withTransaction(async (conn) => {
            // The client row is locked exclusively (after the audit row): the per-client quota spans all its audits.
            await lockAuditForWrite(conn, auditId, { canWriteCompleted, orgLock: "update" });
            const current = await findActiveAssessment(assessmentId, conn);
            if (!current || Number(current.audit_id) !== auditId)
              throw new AuditWriteRejected(404, assessmentNotFound.error);

            const [usage] = await conn.query<RowDataPacket[]>(
              `SELECT
               (SELECT COUNT(*) FROM assessment_attachments
                 WHERE audit_assessment_id = ? AND archived_UTC IS NULL) AS assessment_files,
               (SELECT COALESCE(SUM(file_size_bytes), 0) FROM assessment_attachments
                 WHERE audit_id = ? AND archived_UTC IS NULL) AS audit_bytes,
               (SELECT COALESCE(SUM(file_size_bytes), 0) FROM assessment_attachments
                 WHERE org_id = ? AND archived_UTC IS NULL) AS org_bytes,
               (SELECT COUNT(*) FROM assessment_attachments
                 WHERE active_assessment_id = ? AND sha256_hex = ?) AS duplicates`,
              [assessmentId, auditId, orgId, assessmentId, streamed.sha256Hex],
            );
            if (Number(usage[0]?.duplicates ?? 0) > 0) return { kind: "duplicate" as const };
            const quota = checkEvidenceQuota(
              {
                assessmentFiles: Number(usage[0]?.assessment_files ?? 0),
                auditBytes: Number(usage[0]?.audit_bytes ?? 0),
                orgBytes: Number(usage[0]?.org_bytes ?? 0),
                fileBytes: streamed.sizeBytes,
              },
              config.evidence,
            );
            if (!quota.ok) return { kind: "quota" as const, quota };

            const [insert] = await conn.execute(
              `INSERT INTO assessment_attachments
               (audit_assessment_id, audit_id, org_id, storage_key, display_name, content_type, file_size_bytes,
                sha256_hex, uploaded_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [
                assessmentId,
                auditId,
                orgId,
                storageKey,
                fileName,
                sniffed.type.contentType,
                streamed.sizeBytes,
                streamed.sha256Hex,
                auth.sub,
              ],
            );
            const attachmentId = Number((insert as { insertId?: number }).insertId);
            const facts = {
              attachmentId,
              fileName,
              contentType: sniffed.type.contentType,
              sizeBytes: streamed.sizeBytes,
              sha256: streamed.sha256Hex,
            };
            await insertAssessmentEvent(conn, assessmentId, "attachment_added", null, facts, auth.sub);
            await recordAuditEvent(
              auditId,
              "attachment_added",
              auth.sub,
              null,
              { assessmentId, ...facts },
              "assessment",
              String(assessmentId),
              conn,
            );
            await moveIntoPlace(tempPath, finalPath);
            moved = true;
            const [rows] = await conn.query<RowDataPacket[]>(
              `SELECT ${ATTACHMENT_COLUMNS}
             FROM assessment_attachments att
             LEFT JOIN users u ON u.id = att.uploaded_by
             WHERE att.id = ?`,
              [attachmentId],
            );
            return { kind: "created" as const, row: rows[0] as RowDataPacket };
          });

          if (outcome.kind === "duplicate") {
            set.status = 409;
            reject("duplicate", logFields);
            return duplicateAttachment;
          }
          if (outcome.kind === "quota") {
            set.status = outcome.quota.status;
            reject(outcome.quota.reason, { ...logFields, bytes: streamed.sizeBytes });
            return { error: outcome.quota.message };
          }
          committed = true;
          const view = attachmentView(outcome.row);
          logSecurityEvent("attachment_added", {
            ...logFields,
            audit: auditId,
            attachment: view.id,
            type: view.contentType,
            bytes: view.sizeBytes,
          });
          set.status = 201;
          return view;
        } catch (error) {
          if (error instanceof AuditWriteRejected) {
            set.status = error.httpStatus;
            reject(error.httpStatus === 404 ? "not_found" : "audit_locked", logFields);
            return { error: error.message };
          }
          if (isDuplicateKeyError(error)) {
            set.status = 409;
            reject("duplicate", logFields);
            return duplicateAttachment;
          }
          throw error;
        } finally {
          await removeFileQuietly(tempPath);
          if (!committed && moved) {
            // The file was moved into place but the commit did not report success. If the COMMIT reached the
            // database anyway (lost acknowledgement), the row exists and owns the file: keep it. Delete only when
            // the row is confirmed absent; if that cannot be checked, the sweeper reports the file as an orphan.
            const [found] = await db
              .query<RowDataPacket[]>("SELECT 1 AS one FROM assessment_attachments WHERE storage_key = ? LIMIT 1", [
                storageKey,
              ])
              .catch(() => [null] as const);
            if (found && found.length === 0) await removeFileQuietly(finalPath, { durable: true });
          }
        }
      } finally {
        slot.release();
      }
    })
    .get("/assessments/:assessmentId/attachments/:attachmentId/download", async ({ auth, params, request, set }) => {
      const assessmentId = Number(params.assessmentId);
      const attachmentId = Number(params.attachmentId);
      if (!auth) {
        set.status = 401;
        return unauthorized;
      }
      // One query checks the pair, the active assessment, audit and client; every failure is the same 404.
      const [rows] = await db.query<RowDataPacket[]>(
        `SELECT att.storage_key, att.display_name, att.content_type, att.file_size_bytes, att.audit_id, att.org_id
         FROM assessment_attachments att
         JOIN audit_assessments aa ON aa.id = att.audit_assessment_id AND aa.archived_UTC IS NULL
         JOIN audits a ON a.id = aa.audit_id AND a.id = att.audit_id AND a.archived_UTC IS NULL
         JOIN organizations o ON o.id = a.org_id AND o.id = att.org_id AND o.archived_UTC IS NULL
         WHERE att.id = ? AND att.audit_assessment_id = ? AND att.archived_UTC IS NULL
         LIMIT 1`,
        [attachmentId, assessmentId],
      );
      const row = rows[0];
      if (!row || !hasOrgRole(auth, Number(row.org_id), "viewer")) {
        set.status = 404;
        return attachmentNotFound;
      }
      const file = Bun.file(
        storedEvidencePath(config.evidence.dir, Number(row.org_id), Number(row.audit_id), String(row.storage_key)),
      );
      if (!(await file.exists())) {
        console.error(`[attachments] ${new Date().toISOString()} file missing for attachment ${attachmentId}`);
        set.status = 404;
        return attachmentNotFound;
      }
      const contentType = String(row.content_type);
      const headerSet = {
        headers: {
          "content-type": contentType === "text/plain" ? "text/plain; charset=utf-8" : contentType,
          "content-disposition": contentDispositionAttachmentUtf8(String(row.display_name)),
          "cache-control": "no-store",
        } as Record<string, string | number>,
      };
      // Sets nosniff and, for this path, the sandboxed CSP (default-src 'none'; sandbox).
      applySecurityHeaders(headerSet, request);
      const headers = Object.fromEntries(Object.entries(headerSet.headers).map(([key, value]) => [key, String(value)]));
      return new Response(file, { headers });
    })
    .delete("/assessments/:assessmentId/attachments/:attachmentId", async ({ auth, params, query, set }) => {
      const assessmentId = Number(params.assessmentId);
      const attachmentId = Number(params.attachmentId);
      if (!auth) {
        set.status = 401;
        return unauthorized;
      }
      const logFields = { user: auth.sub, assessment: assessmentId, attachment: attachmentId };

      const rawBase = queryValue(query, "baseVersion", "");
      const baseVersion = rawBase === "" ? null : parseIdParam(rawBase);
      if (rawBase !== "" && (baseVersion === null || baseVersion > 4_294_967_295)) {
        set.status = 400;
        return { error: "Invalid request payload" };
      }

      const rate = await checkAttachmentWriteLimit(auth.sub);
      if (!rate.allowed) {
        set.status = 429;
        set.headers["retry-after"] = String(rate.retryAfterSec ?? 1);
        reject("rate_limited", logFields);
        return { error: "Attachment removal rate limit exceeded (uploads and removals share one limit)" };
      }

      const [rows] = await db.query<RowDataPacket[]>(
        `SELECT att.uploaded_by, att.audit_id, att.org_id
         FROM assessment_attachments att
         JOIN audit_assessments aa ON aa.id = att.audit_assessment_id AND aa.archived_UTC IS NULL
         JOIN audits a ON a.id = aa.audit_id AND a.id = att.audit_id AND a.archived_UTC IS NULL
         JOIN organizations o ON o.id = a.org_id AND o.id = att.org_id AND o.archived_UTC IS NULL
         WHERE att.id = ? AND att.audit_assessment_id = ? AND att.archived_UTC IS NULL
         LIMIT 1`,
        [attachmentId, assessmentId],
      );
      const found = rows[0];
      if (!found || !hasOrgRole(auth, Number(found.org_id), "viewer")) {
        set.status = 404;
        return attachmentNotFound;
      }
      const orgId = Number(found.org_id);
      const auditId = Number(found.audit_id);
      const isLead = hasOrgRole(auth, orgId, "lead_auditor");
      const isOwnAsAuditor = hasOrgRole(auth, orgId, "auditor") && Number(found.uploaded_by) === auth.sub;
      if (!isLead && !isOwnAsAuditor) {
        set.status = 403;
        reject("forbidden", logFields);
        return forbidden;
      }

      let removed: { storageKey: string; fileName: string; sha256: string } | null = null;
      try {
        removed = await withTransaction(async (conn) => {
          await lockAuditForWrite(conn, auditId, { canWriteCompleted: isLead });
          const [locked] = await conn.query<RowDataPacket[]>(
            `SELECT att.storage_key, att.display_name, att.sha256_hex, att.file_size_bytes, att.content_type,
                    att.row_version
             FROM assessment_attachments att
             JOIN audit_assessments aa ON aa.id = att.audit_assessment_id AND aa.archived_UTC IS NULL
             WHERE att.id = ? AND att.audit_assessment_id = ? AND att.archived_UTC IS NULL
             FOR UPDATE`,
            [attachmentId, assessmentId],
          );
          const row = locked[0];
          if (!row) throw new AuditWriteRejected(404, attachmentNotFound.error);
          if (baseVersion !== null && Number(row.row_version) !== baseVersion) {
            throw new WriteConflict([{ attachmentId, rowVersion: Number(row.row_version) }]);
          }
          await conn.execute(
            `UPDATE assessment_attachments
             SET archived_UTC = UTC_TIMESTAMP(3), archived_by = ?, row_version = row_version + 1
             WHERE id = ? AND archived_UTC IS NULL`,
            [auth.sub, attachmentId],
          );
          const facts = {
            attachmentId,
            fileName: String(row.display_name),
            contentType: String(row.content_type),
            sizeBytes: Number(row.file_size_bytes),
            sha256: String(row.sha256_hex),
          };
          await insertAssessmentEvent(conn, assessmentId, "attachment_removed", facts, null, auth.sub);
          await recordAuditEvent(
            auditId,
            "attachment_removed",
            auth.sub,
            { assessmentId, ...facts },
            null,
            "assessment",
            String(assessmentId),
            conn,
          );
          return { storageKey: String(row.storage_key), fileName: facts.fileName, sha256: facts.sha256 };
        });
      } catch (error) {
        if (error instanceof AuditWriteRejected) {
          set.status = error.httpStatus;
          if (error.httpStatus !== 404) reject("audit_locked", logFields);
          return { error: error.message };
        }
        if (error instanceof WriteConflict) {
          set.status = 409;
          return { error: "Conflict", conflicts: error.conflicts };
        }
        throw error;
      }

      // The row is archived; the file goes now. If this fails the sweeper deletes it later.
      if (removed) {
        const path = storedEvidencePath(config.evidence.dir, orgId, auditId, removed.storageKey);
        if (await removeFileQuietly(path, { durable: true })) {
          await db
            .execute("UPDATE assessment_attachments SET file_deleted_UTC = UTC_TIMESTAMP(3) WHERE id = ?", [
              attachmentId,
            ])
            .catch(() => undefined);
        }
      }
      logSecurityEvent("attachment_removed", { ...logFields, audit: auditId });
      return { removed: true };
    }) as unknown as AppBase;
