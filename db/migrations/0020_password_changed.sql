-- SPDX-License-Identifier: AGPL-3.0-or-later
-- Copyright (C) 2026 UncleJS
--
-- Password change and admin reset. password_changed_UTC is set (UTC_TIMESTAMP(3)) every time the password is
-- changed through PUT /me/password or reset through PUT /orgs/:orgId/users/:userId/password; password_changed_by
-- is the user who did it (the account itself for a self-service change, the admin for a reset). The bootstrap
-- script (apps/api/scripts/bootstrap-admin.ts) also sets password_changed_UTC whenever it (re)hashes the admin
-- password, with password_changed_by NULL (no acting user). Both stay NULL for passwords set at account creation.
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS password_changed_UTC DATETIME(3) NULL AFTER token_version,
  ADD COLUMN IF NOT EXISTS password_changed_by BIGINT UNSIGNED NULL AFTER password_changed_UTC;

ALTER TABLE users
  ADD CONSTRAINT fk_users_password_changed_by FOREIGN KEY IF NOT EXISTS (password_changed_by) REFERENCES users(id);
