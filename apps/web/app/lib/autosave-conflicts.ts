// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

/**
 * Pure helpers for autosave retries, debouncing and optimistic-concurrency conflicts.
 *
 * Concurrency contract with the API:
 * - GET /audits/:id/workspace gives each row its integer `version` (bumped on every write of the row).
 * - PUT items (and the conclusion body) may carry `baseVersion`: the version the client last saw.
 *   `null` means "I saw no row"; omitting it means last write wins.
 * - Success may return `items: [{ <key>, version }]` (conclusion: `version`) for the new bases.
 * - A stale base yields 409 `{ error: "Conflict", conflicts: [{ <key>, currentVersion }] }`.
 * The API still accepts the older `baseUpdatedUTC` (a millisecond stamp) for one release; this client no longer
 * sends it, because two commits in the same millisecond looked equal to it.
 */

import { parseUtcTimestamp } from "./date-format";

export const RETRY_BASE_MS = 1000;
export const RETRY_MAX_MS = 30_000;
export const AUTOSAVE_MAX_WAIT_MS = 5000;
export const SAVE_REQUEST_TIMEOUT_MS = 20_000;

/** Exponential backoff with jitter: about 1s, 2s, 4s, … capped at 30s. `attempt` starts at 0. */
export const retryDelayMs = (attempt: number, random: () => number = Math.random): number => {
  const step = Math.max(0, Math.min(Math.floor(attempt), 30));
  const base = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** step);
  // ±20% jitter spreads retries from many tabs; never above the cap.
  const jittered = base * (0.8 + 0.4 * Math.min(Math.max(random(), 0), 1));
  return Math.round(Math.min(RETRY_MAX_MS, jittered));
};

/** Only network errors, timeouts and 5xx are retried; 4xx (validation, permission, conflict) are not. */
export const isTransientStatus = (status: number): boolean => status >= 500 && status <= 599;

/**
 * Delay before a debounced save: `delayMs` after the latest edit, but never later than
 * `maxWaitMs` after the first unsaved edit, so continuous typing still saves regularly.
 */
export const debounceDelayMs = (now: number, firstDirtyAt: number, delayMs: number, maxWaitMs: number): number =>
  Math.max(0, Math.min(delayMs, firstDirtyAt + maxWaitMs - now));

/** Normalizes a server timestamp (ISO or DB style "yyyy-MM-dd HH:mm:ss", UTC) to ISO 8601 with Z, or null. */
export const toIsoInstant = (value: unknown): string | null => {
  if (typeof value !== "string" || !value.trim()) return null;
  const ms = parseUtcTimestamp(value.trim());
  return ms === null ? null : new Date(ms).toISOString();
};

/** A server row version (a positive integer), or null when absent or invalid. */
export const toRowVersion = (value: unknown): number | null => {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && !/^\d{1,10}$/.test(value.trim())) return null;
  const version = Number(value);
  return Number.isSafeInteger(version) && version > 0 ? version : null;
};

export type RowKeyField = "requirementCode" | "fieldKey";
/** A row's concurrency base: row version, null ("no row seen"), or undefined (omit: last write wins). */
export type RowBase = number | null | undefined;

export type ConflictEntry = { key: string; currentVersion: number | null };

/** Single-row sections (the conclusion) use this key. */
export const SINGLE_ROW_KEY = "conclusion";

/**
 * Reads a 409 body. Returns the conflicting rows, or null when the body is not a row conflict
 * (other 409s, such as "audit locked", are ordinary errors).
 */
export const parseConflicts = (body: unknown, keyField: RowKeyField | null): ConflictEntry[] | null => {
  const list = (body as { conflicts?: unknown } | null)?.conflicts;
  if (!Array.isArray(list)) return null;
  const entries: ConflictEntry[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const record = raw as Record<string, unknown>;
    const key = keyField ? record[keyField] : SINGLE_ROW_KEY;
    if (typeof key !== "string" || !key) continue;
    entries.push({ key, currentVersion: toRowVersion(record.currentVersion) });
  }
  return entries;
};

/**
 * New bases after a successful save. Every sent key gets the returned `version`; a key the
 * response does not mention gets `undefined` (omit the base until the next reload) so an API
 * that returns no versions never makes our own previous write look like a conflict.
 */
export const basesAfterSave = (
  body: unknown,
  keyField: RowKeyField | null,
  sentKeys: string[],
): Map<string, RowBase> => {
  const result = new Map<string, RowBase>();
  for (const key of sentKeys) result.set(key, undefined);
  if (!body || typeof body !== "object") return result;
  if (keyField === null) {
    const version = toRowVersion((body as Record<string, unknown>).version);
    if (version !== null) result.set(SINGLE_ROW_KEY, version);
    return result;
  }
  const items = (body as { items?: unknown }).items;
  if (!Array.isArray(items)) return result;
  for (const raw of items) {
    if (!raw || typeof raw !== "object") continue;
    const record = raw as Record<string, unknown>;
    const key = record[keyField];
    const version = toRowVersion(record.version);
    if (typeof key === "string" && result.has(key) && version !== null) result.set(key, version);
  }
  return result;
};

/**
 * Row-level merge after a conflict reload. For every server row:
 * - conflicted rows keep the local edit (the user decides: overwrite or discard);
 * - rows the user changed since the last save keep the local edit;
 * - untouched rows take the server value.
 * `savedRows` maps row key -> normalized JSON from the last saved snapshot.
 */
export const mergeAfterConflict = <R>(args: {
  local: Record<string, R>;
  server: Record<string, R>;
  savedRows: Map<string, string>;
  keyOf: (row: R) => string;
  rowJson: (row: R) => string;
  conflicted: Set<string>;
}): Record<string, R> => {
  const { local, server, savedRows, keyOf, rowJson, conflicted } = args;
  const merged: Record<string, R> = {};
  for (const [id, serverRow] of Object.entries(server)) {
    const localRow = local[id];
    const key = keyOf(serverRow);
    if (localRow === undefined) merged[id] = serverRow;
    else if (conflicted.has(key)) merged[id] = localRow;
    else if (savedRows.get(key) === rowJson(localRow)) merged[id] = serverRow;
    else merged[id] = localRow;
  }
  return merged;
};

/** Replaces conflicted rows with the server's value, so autosave never resends them on its own. */
export const withServerValues = <R>(
  rows: Record<string, R>,
  serverValues: Record<string, R>,
  keyOf: (row: R) => string,
): Record<string, R> => {
  if (Object.keys(serverValues).length === 0) return rows;
  const result: Record<string, R> = {};
  for (const [id, row] of Object.entries(rows)) {
    const key = keyOf(row);
    result[id] = Object.hasOwn(serverValues, key) ? serverValues[key] : row;
  }
  return result;
};

export type WorkspaceBases = {
  assessments: Map<string, RowBase>;
  details: Map<string, RowBase>;
  conclusion: Map<string, RowBase>;
};

/**
 * Concurrency bases from a GET /audits/:id/workspace response. Assessment rows always exist, so
 * a missing version means "unknown" (omit). A detail field or conclusion without a stored row gets
 * null ("I saw no row"), so a row created meanwhile by someone else is reported as a conflict.
 */
export const basesFromWorkspace = (data: any): WorkspaceBases => {
  const assessments = new Map<string, RowBase>();
  for (const group of data?.groupedProcesses ?? []) {
    for (const req of group?.requirements ?? []) {
      const key = String(req?.requirementCode ?? "");
      if (key) assessments.set(key, toRowVersion(req?.version) ?? undefined);
    }
  }
  const details = new Map<string, RowBase>();
  for (const detail of data?.details ?? []) {
    const key = String(detail?.field_key ?? "");
    if (!key) continue;
    details.set(key, detail?.version == null ? null : (toRowVersion(detail.version) ?? undefined));
  }
  const conclusion = new Map<string, RowBase>();
  const row = data?.conclusion;
  // The API always returns a conclusion object; `{ version: null }` means no row is stored yet.
  const version = row ? row.version : null;
  conclusion.set(SINGLE_ROW_KEY, version == null ? null : (toRowVersion(version) ?? undefined));
  return { assessments, details, conclusion };
};

/** Adds `baseVersion` to a PUT item when a base is known; leaves it out (last write wins) otherwise. */
export const withBase = <T extends object>(item: T, base: RowBase): T & { baseVersion?: number | null } =>
  base === undefined ? item : { ...item, baseVersion: base };
