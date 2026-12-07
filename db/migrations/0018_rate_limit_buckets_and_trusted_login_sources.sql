-- SPDX-License-Identifier: AGPL-3.0-or-later
-- Copyright (C) 2026 UncleJS
-- Security-critical rate-limit buckets (login attempts, PDF exports) move from process memory to MariaDB,
-- so they survive restarts and are shared by every API instance. Keys are stored only as an HMAC-SHA256
-- hex digest of the logical key (never a raw email or IP). Window logic runs on UTC_TIMESTAMP(3), so
-- instances agree on time regardless of their own clocks.
CREATE TABLE IF NOT EXISTS rate_limit_buckets (
  bucket_key_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  hit_count INT UNSIGNED NOT NULL DEFAULT 0,
  reset_UTC DATETIME(3) NOT NULL,
  PRIMARY KEY (bucket_key_hash),
  KEY idx_rate_limit_buckets_reset (reset_UTC)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Client sources (HMAC-SHA256 of the IPv4 address or IPv6 /64 prefix) a user has signed in from
-- successfully. A trusted source is exempt from the global per-email login backstop, so an attacker
-- rotating IPs cannot lock the owner out of their account. Rows older than the retention window are
-- ignored and pruned by the API.
CREATE TABLE IF NOT EXISTS login_trusted_sources (
  user_id BIGINT UNSIGNED NOT NULL,
  source_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  last_success_UTC DATETIME(3) NOT NULL DEFAULT UTC_TIMESTAMP(3),
  PRIMARY KEY (user_id, source_hash),
  KEY idx_login_trusted_sources_last_success (last_success_UTC),
  CONSTRAINT fk_login_trusted_sources_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
