-- SPDX-License-Identifier: AGPL-3.0-or-later
-- Copyright (C) 2026 UncleJS
--
-- Evidence file attachments on an assessment. The file lives in the evidence volume (EVIDENCE_DIR) at
-- <org_id>/<audit_id>/<storage_key>, built from the row only, so no path is stored and no client input ever reaches
-- the file system. audit_id and org_id are copied from the assessment so listing and quota checks need no joins.
-- display_name is the cleaned client name with the extension set to the sniffed type; content_type comes from
-- sniffing the bytes, never from the client. sha256_hex is of the stored bytes; an active attachment is unique per
-- (assessment, sha256), so the same file cannot be attached twice to one assessment. Removing an attachment
-- archives the row (archived_UTC, archived_by) and deletes the file after commit (file_deleted_UTC; the sweeper
-- finishes the job if that delete fails). Archiving the audit, assessment or client keeps rows and files and only
-- hides them. scan_status is for the opt-in malware scan of a later release; until then every row is
-- 'not_scanned'. Attachments never bump the assessment's row_version.
CREATE TABLE IF NOT EXISTS assessment_attachments (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  audit_assessment_id BIGINT UNSIGNED NOT NULL,
  audit_id BIGINT UNSIGNED NOT NULL,
  org_id BIGINT UNSIGNED NOT NULL,
  storage_key CHAR(36) NOT NULL,
  display_name VARCHAR(255) NOT NULL,
  content_type ENUM('application/pdf', 'image/png', 'image/jpeg', 'text/plain') NOT NULL,
  file_size_bytes BIGINT UNSIGNED NOT NULL,
  sha256_hex CHAR(64) NOT NULL,
  scan_status ENUM('not_scanned', 'pending', 'clean', 'infected', 'error') NOT NULL DEFAULT 'not_scanned',
  scanned_UTC DATETIME(3) NULL,
  row_version INT UNSIGNED NOT NULL DEFAULT 1,
  uploaded_by BIGINT UNSIGNED NOT NULL,
  created_UTC DATETIME(3) NOT NULL DEFAULT UTC_TIMESTAMP(3),
  updated_UTC DATETIME(3) NOT NULL DEFAULT UTC_TIMESTAMP(3) ON UPDATE UTC_TIMESTAMP(3),
  archived_UTC DATETIME(3) NULL,
  archived_by BIGINT UNSIGNED NULL,
  file_deleted_UTC DATETIME(3) NULL,
  active_assessment_id BIGINT UNSIGNED AS (CASE WHEN archived_UTC IS NULL THEN audit_assessment_id ELSE NULL END) STORED,
  PRIMARY KEY (id),
  UNIQUE KEY uq_assessment_attachments_storage_key (storage_key),
  UNIQUE KEY uq_assessment_attachments_active_sha (active_assessment_id, sha256_hex),
  KEY idx_assessment_attachments_assessment (audit_assessment_id, archived_UTC),
  KEY idx_assessment_attachments_audit (audit_id, archived_UTC),
  KEY idx_assessment_attachments_org (org_id),
  KEY idx_assessment_attachments_uploaded_by (uploaded_by),
  CONSTRAINT fk_assessment_attachments_assessment FOREIGN KEY (audit_assessment_id) REFERENCES audit_assessments(id),
  CONSTRAINT fk_assessment_attachments_audit FOREIGN KEY (audit_id) REFERENCES audits(id),
  CONSTRAINT fk_assessment_attachments_org FOREIGN KEY (org_id) REFERENCES organizations(id),
  CONSTRAINT fk_assessment_attachments_uploaded_by FOREIGN KEY (uploaded_by) REFERENCES users(id),
  CONSTRAINT fk_assessment_attachments_archived_by FOREIGN KEY (archived_by) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE assessment_events
  MODIFY COLUMN event_type ENUM(
    'assessment_created',
    'score_changed',
    'comment_changed',
    'evidence_changed',
    'note_added',
    'scope_target_changed',
    'detail_response_changed',
    'conclusion_changed',
    'assessment_archived',
    'assessment_restored',
    'attachment_added',
    'attachment_removed'
  ) NOT NULL;
