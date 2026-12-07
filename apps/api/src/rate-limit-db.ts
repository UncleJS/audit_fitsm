// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import type { RowDataPacket } from "mysql2";
import { config } from "./config";
import { getDb, withTransaction } from "./db";
import {
  type BucketState,
  bucketKeyHash,
  type ConsumeResult,
  decideConsume,
  type NormalizedBucketSpec,
  normalizeBucketSpec,
  type ProtectedBucketStore,
  type TrustedLoginSourceStore,
} from "./rate-limit";

// MariaDB-backed stores for the security-critical limits. State is shared by every API instance and survives
// restarts. All window arithmetic uses the database clock (UTC_TIMESTAMP(3)), never the app clock, so instances
// with skewed clocks still agree. Every error propagates to the caller: login and PDF export fail closed (the
// request errors out) instead of being let through when the database is unavailable.

const affectedRows = (result: unknown): number =>
  result && typeof result === "object" && "affectedRows" in result
    ? Number((result as { affectedRows: number }).affectedRows)
    : 0;

// Purges first find candidate rows with a plain (non-locking) SELECT, then delete them by primary key in small
// batches. A range DELETE over the reset/last-success index would lock rows in index order, which differs from
// the primary-key (hash) order consume() locks them in, and could deadlock with live requests. The DELETE
// re-checks expiry, so a row whose window restarted in between is kept.
const PURGE_BATCH = 500;
const PURGE_MAX_BATCHES = 200;

const purgeInBatches = async (
  selectBatch: () => Promise<unknown[]>,
  deleteBatch: (keys: unknown[]) => Promise<number>,
): Promise<number> => {
  let removed = 0;
  for (let batch = 0; batch < PURGE_MAX_BATCHES; batch += 1) {
    const keys = await selectBatch();
    if (keys.length === 0) break;
    removed += await deleteBatch(keys);
    if (keys.length < PURGE_BATCH) break;
  }
  return removed;
};

export const createDbBucketStore = (secret: string): ProtectedBucketStore => {
  const hashOf = (key: string): string => bucketKeyHash(key, secret);

  return {
    async consume(specs) {
      // One row per distinct key; rows are locked in hash order so two requests touching the same pair of
      // buckets cannot deadlock on each other (withTransaction still retries InnoDB deadlocks just in case).
      const byHash = new Map<string, NormalizedBucketSpec>();
      for (const spec of specs) {
        const hash = hashOf(spec.key);
        if (!byHash.has(hash)) byHash.set(hash, normalizeBucketSpec(spec));
      }
      const hashes = [...byHash.keys()].sort();
      if (hashes.length === 0) return { allowed: true, counted: [] };

      return withTransaction(
        async (conn) => {
          for (const hash of hashes) {
            const spec = byHash.get(hash);
            if (!spec) continue;
            // Creates the bucket or restarts an expired window, and takes the row lock for this transaction.
            // hit_count is assigned before reset_UTC, so both IF()s still see the old reset_UTC.
            await conn.query(
              `INSERT INTO rate_limit_buckets (bucket_key_hash, hit_count, reset_UTC)
               VALUES (?, 0, UTC_TIMESTAMP(3) + INTERVAL ? MICROSECOND)
               ON DUPLICATE KEY UPDATE
                 hit_count = IF(reset_UTC <= UTC_TIMESTAMP(3), 0, hit_count),
                 reset_UTC = IF(reset_UTC <= UTC_TIMESTAMP(3), VALUES(reset_UTC), reset_UTC)`,
              [hash, spec.windowMs * 1000],
            );
          }

          const [rows] = await conn.query<RowDataPacket[]>(
            `SELECT bucket_key_hash, hit_count,
                    GREATEST(0, TIMESTAMPDIFF(MICROSECOND, UTC_TIMESTAMP(3), reset_UTC)) AS remaining_us
             FROM rate_limit_buckets
             WHERE bucket_key_hash IN (?)
             FOR UPDATE`,
            [hashes],
          );
          const stateByHash = new Map<string, BucketState>();
          for (const row of rows) {
            stateByHash.set(String(row.bucket_key_hash), {
              count: Number(row.hit_count),
              remainingMs: Math.ceil(Number(row.remaining_us) / 1000),
            });
          }

          const ordered = hashes.map((hash) => byHash.get(hash) as NormalizedBucketSpec);
          const { result, increment } = decideConsume(
            ordered,
            hashes.map((hash) => {
              const state = stateByHash.get(hash);
              if (!state) {
                // The row was upserted above and is locked by this transaction, so it must be there; fail closed.
                throw new Error("rate_limit_buckets row missing inside its own transaction");
              }
              return state;
            }),
          );

          const toIncrement = hashes.filter((_, index) => increment[index]);
          if (toIncrement.length > 0) {
            await conn.query("UPDATE rate_limit_buckets SET hit_count = hit_count + 1 WHERE bucket_key_hash IN (?)", [
              toIncrement,
            ]);
          }
          // Report what was counted in the caller's spec order (the work above ran in hash order).
          const counted = new Set(toIncrement);
          const outcome: ConsumeResult = { ...result, counted: specs.map((spec) => counted.has(hashOf(spec.key))) };
          return outcome;
        },
        { retries: 3 },
      );
    },

    async remove(key) {
      await getDb().query("DELETE FROM rate_limit_buckets WHERE bucket_key_hash = ?", [hashOf(key)]);
    },

    async refund(key) {
      await getDb().query(
        `UPDATE rate_limit_buckets
         SET hit_count = hit_count - 1
         WHERE bucket_key_hash = ? AND hit_count > 0 AND reset_UTC > UTC_TIMESTAMP(3)`,
        [hashOf(key)],
      );
    },

    async purgeExpired() {
      return purgeInBatches(
        async () => {
          const [rows] = await getDb().query<RowDataPacket[]>(
            `SELECT bucket_key_hash FROM rate_limit_buckets WHERE reset_UTC <= UTC_TIMESTAMP(3) LIMIT ${PURGE_BATCH}`,
          );
          return rows.map((row) => String(row.bucket_key_hash)).sort();
        },
        async (hashes) => {
          const [result] = await getDb().query(
            "DELETE FROM rate_limit_buckets WHERE bucket_key_hash IN (?) AND reset_UTC <= UTC_TIMESTAMP(3)",
            [hashes],
          );
          return affectedRows(result);
        },
      );
    },
  };
};

export const createDbTrustedSourceStore = (): TrustedLoginSourceStore => ({
  async isTrusted(userId, sourceHash, retentionDays) {
    const [rows] = await getDb().query<RowDataPacket[]>(
      `SELECT 1
       FROM login_trusted_sources
       WHERE user_id = ? AND source_hash = ?
         AND last_success_UTC >= UTC_TIMESTAMP(3) - INTERVAL ? SECOND
       LIMIT 1`,
      [userId, sourceHash, Math.floor(retentionDays * 86400)],
    );
    return rows.length > 0;
  },

  async markTrusted(userId, sourceHash) {
    await getDb().query(
      `INSERT INTO login_trusted_sources (user_id, source_hash, last_success_UTC)
       VALUES (?, ?, UTC_TIMESTAMP(3))
       ON DUPLICATE KEY UPDATE last_success_UTC = UTC_TIMESTAMP(3)`,
      [userId, sourceHash],
    );
  },

  async pruneOlderThan(retentionDays) {
    const retentionSec = Math.floor(retentionDays * 86400);
    return purgeInBatches(
      async () => {
        const [rows] = await getDb().query<RowDataPacket[]>(
          `SELECT user_id, source_hash
           FROM login_trusted_sources
           WHERE last_success_UTC < UTC_TIMESTAMP(3) - INTERVAL ? SECOND
           LIMIT ${PURGE_BATCH}`,
          [retentionSec],
        );
        const pairs: [number, string][] = rows.map((row) => [Number(row.user_id), String(row.source_hash)]);
        return pairs.sort((x, y) => x[0] - y[0] || x[1].localeCompare(y[1]));
      },
      async (pairs) => {
        // A nested array expands to ((user_id, source_hash), ...) for the row-constructor IN.
        const [result] = await getDb().query(
          `DELETE FROM login_trusted_sources
           WHERE (user_id, source_hash) IN (?)
             AND last_success_UTC < UTC_TIMESTAMP(3) - INTERVAL ? SECOND`,
          [pairs, retentionSec],
        );
        return affectedRows(result);
      },
    );
  },
});

/** Production stores. Bucket keys are HMAC'd with the server secret, as are trusted login sources (in auth.ts). */
export const protectedBucketStore: ProtectedBucketStore = createDbBucketStore(config.jwtSecret);
export const trustedLoginSources: TrustedLoginSourceStore = createDbTrustedSourceStore();

let maintenanceTimer: ReturnType<typeof setInterval> | null = null;

/**
 * Periodically deletes expired buckets and trusted login sources past their retention. Runs on an unref'd timer
 * (it never keeps the process alive); errors are logged, never thrown. Safe to call more than once.
 */
export const startProtectedLimitMaintenance = (
  options: { intervalMs?: number; retentionDays?: number; tasks?: Array<() => Promise<void>> } = {},
): void => {
  if (maintenanceTimer) return;
  const intervalMs = Math.max(1000, options.intervalMs ?? config.rateLimit.purgeIntervalSec * 1000);
  const retentionDays = options.retentionDays ?? config.loginRateLimit.trustedSourceRetentionDays;
  let running = false;
  const run = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      await protectedBucketStore.purgeExpired();
      await trustedLoginSources.pruneOlderThan(retentionDays);
    } catch (error) {
      console.error(`[rate-limit] ${new Date().toISOString()} maintenance failed`, error);
    }
    // Extra housekeeping on the same interval; each task fails on its own.
    try {
      for (const task of options.tasks ?? []) {
        try {
          await task();
        } catch (error) {
          console.error(`[maintenance] ${new Date().toISOString()} task failed`, error);
        }
      }
    } finally {
      running = false;
    }
  };
  maintenanceTimer = setInterval(() => {
    void run();
  }, intervalMs);
  maintenanceTimer.unref?.();
};
