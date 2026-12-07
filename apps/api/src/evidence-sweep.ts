// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { config } from "./config";
import { getDb } from "./db";
import { sweepEvidence } from "./evidence-store";
import type { RowDataPacket } from "./support";

/** Uploads and orphans younger than this are never swept (a slow upload may still be streaming or committing). */
export const EVIDENCE_SWEEP_MIN_AGE_MS = 60 * 60 * 1000;

/**
 * Deletes `.tmp` uploads older than an hour, and stored files older than an hour whose row exists, is archived and
 * has no file_deleted_UTC (a removal whose post-commit delete failed); those rows then get file_deleted_UTC. A
 * stored file without any row is never deleted, only reported: after a database restore the volume can hold files
 * the restored rows do not know yet. With an empty attachments table the stored files are not looked at. Files of
 * archived audits, assessments or clients keep their active attachment row and are never swept. Runs on the
 * RATE_LIMIT_PURGE_INTERVAL_SEC maintenance timer.
 */
export const sweepEvidenceFiles = async (): Promise<void> => {
  const db = getDb();
  const result = await sweepEvidence({
    root: config.evidence.dir,
    minAgeMs: EVIDENCE_SWEEP_MIN_AGE_MS,
    hasAnyRows: async () => {
      const [rows] = await db.query<RowDataPacket[]>("SELECT 1 AS one FROM assessment_attachments LIMIT 1");
      return rows.length > 0;
    },
    rowStates: async (keys) => {
      const [rows] = await db.query<RowDataPacket[]>(
        `SELECT storage_key, archived_UTC IS NOT NULL AS archived, file_deleted_UTC IS NOT NULL AS file_deleted
         FROM assessment_attachments WHERE storage_key IN (?)`,
        [keys],
      );
      return new Map(
        rows.map((row) => [
          String(row.storage_key),
          { archived: Number(row.archived) === 1, fileDeleted: Number(row.file_deleted) === 1 },
        ]),
      );
    },
    onDeleted: async (keys) => {
      await db.query(
        `UPDATE assessment_attachments SET file_deleted_UTC = UTC_TIMESTAMP(3)
         WHERE storage_key IN (?) AND archived_UTC IS NOT NULL AND file_deleted_UTC IS NULL`,
        [keys],
      );
    },
  });
  const stamp = new Date().toISOString();
  if (result.tempRemoved || result.removedFilesDeleted) {
    console.info(
      `[evidence] ${stamp} sweep removed ${result.tempRemoved} stale uploads and ${result.removedFilesDeleted} files of removed attachments`,
    );
  }
  if (result.orphans) {
    console.warn(
      `[evidence] ${stamp} sweep found ${result.orphans} stored files with no attachment row (kept; keys ${result.orphanKeyPrefixes.join(",")}...). Restore the matching database backup or remove them by hand.`,
    );
  }
  if (result.storedSkipped) {
    console.warn(`[evidence] ${stamp} sweep skipped stored files: the attachments table is empty`);
  }
};
