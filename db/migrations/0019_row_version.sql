-- SPDX-License-Identifier: AGPL-3.0-or-later
-- Copyright (C) 2026 UncleJS
--
-- Optimistic concurrency by integer version instead of updated_UTC. updated_UTC has millisecond precision, so
-- two commits in the same millisecond looked equal to the stamp check. row_version starts at 1 and the API
-- bumps it in the same statement as every update of the row; a row created for a slot (audit + requirement /
-- field / conclusion) that had archived rows continues from their highest version, so a stale client version
-- can never match a newer row. Existing rows start at 1. Clients send the version back as baseVersion;
-- baseUpdatedUTC stays accepted as a fallback for one release.
ALTER TABLE audit_assessments
  ADD COLUMN IF NOT EXISTS row_version INT UNSIGNED NOT NULL DEFAULT 1;

ALTER TABLE audit_detail_responses
  ADD COLUMN IF NOT EXISTS row_version INT UNSIGNED NOT NULL DEFAULT 1;

ALTER TABLE audit_conclusions
  ADD COLUMN IF NOT EXISTS row_version INT UNSIGNED NOT NULL DEFAULT 1;
