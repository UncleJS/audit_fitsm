// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

/** Route parameters that carry numeric database IDs; every one is validated with `parseIdParam`. */
export const ID_PARAM_NAMES = ["orgId", "auditId", "assessmentId", "userId", "exportId", "attachmentId"] as const;

/**
 * Parses a path ID: decimal digits only, a positive safe integer (1 .. 2^53-1). Anything else, including
 * signs, decimals, exponents, whitespace and hex, yields null so routes can answer 400 instead of querying
 * with NaN.
 */
export const parseIdParam = (value: unknown): number | null => {
  if (typeof value !== "string" || value.length === 0 || value.length > 16 || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
};

/** Names of ID params present in `params` whose value is not a valid ID. */
export const invalidIdParams = (params: Record<string, unknown> | null | undefined): string[] => {
  if (!params || typeof params !== "object") return [];
  return ID_PARAM_NAMES.filter((name) => name in params && parseIdParam(params[name]) === null);
};

export const MIN_AUDIT_YEAR = 1900;
export const MAX_AUDIT_YEAR = 2999;

/** True for a real `yyyy-MM-dd` calendar date (leap years honoured) with a year in 1900..2999. */
export const isRealCalendarDate = (value: string): boolean => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < MIN_AUDIT_YEAR || year > MAX_AUDIT_YEAR || month < 1 || month > 12 || day < 1) return false;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return day <= daysInMonth;
};

const DB_DATETIME = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?Z?$/;

/**
 * Converts a DATETIME value read with `dateStrings: true` (`yyyy-MM-dd HH:mm:ss[.fff]`, stored as UTC) to epoch
 * milliseconds. Sub-millisecond digits are truncated. Returns null for null/invalid input.
 */
export const dbUtcToMs = (value: unknown): number | null => {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  const match = DB_DATETIME.exec(String(value));
  if (!match) return null;
  const fraction = (match[7] ?? "").padEnd(3, "0").slice(0, 3);
  const ms = Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
    Number(fraction),
  );
  return Number.isFinite(ms) ? ms : null;
};

/** DB UTC DATETIME -> ISO 8601 with milliseconds and `Z` (e.g. `2026-11-08T14:05:09.123Z`), or null. */
export const dbUtcToIso = (value: unknown): string | null => {
  const ms = dbUtcToMs(value);
  return ms === null ? null : new Date(ms).toISOString();
};

/** A client's optimistic-concurrency base for one row, as sent in a PUT item (or the conclusion body). */
export type RowConcurrencyBase = {
  /** The row `version` the client last saw; null means "I saw no row"; omitted means "not sent". */
  baseVersion?: number | null;
};

/** The stored row a base is checked against: its integer row_version. */
export type StoredRowStamp = { version: unknown } | null;

/**
 * Optimistic-concurrency check by row version. With `baseVersion` present it alone decides: null conflicts with
 * any stored row; a number must equal the stored row_version. Omitted means last write wins.
 */
export const isRowConflict = (base: RowConcurrencyBase, current: StoredRowStamp): boolean => {
  if (base.baseVersion === undefined) return false;
  if (base.baseVersion === null) return current !== null;
  return current === null || rowVersionOf(current.version) !== base.baseVersion;
};

/** A DB row_version value as a positive integer, or null when absent or invalid. */
export const rowVersionOf = (value: unknown): number | null => {
  if (value === null || value === undefined || value === "") return null;
  const version = Number(value);
  return Number.isSafeInteger(version) && version > 0 ? version : null;
};

/**
 * Returns true when a declared Content-Length exceeds `maxBytes`. A missing or malformed header returns false;
 * bodies without a length are capped while they are read.
 */
export const contentLengthExceeds = (header: string | null, maxBytes: number): boolean => {
  if (header === null) return false;
  const trimmed = header.trim();
  if (!/^\d+$/.test(trimmed)) return false;
  // Very long digit strings are larger than any limit without risking float precision.
  if (trimmed.replace(/^0+/, "").length > 15) return true;
  return Number(trimmed) > maxBytes;
};

export class PayloadTooLargeError extends Error {
  constructor() {
    super("Payload too large");
    this.name = "PayloadTooLargeError";
  }
}

/** Reads a request body stream as UTF-8 text, throwing PayloadTooLargeError once more than `maxBytes` arrive. */
export const readBodyTextWithLimit = async (
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<string> => {
  if (!body) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new PayloadTooLargeError();
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
};

/**
 * Given exports ordered newest first, returns the IDs beyond the newest `keep` (those to prune). `keep` below 1
 * is treated as 1 so the export just generated always survives.
 */
export const exportIdsToPrune = (idsNewestFirst: number[], keep: number): number[] =>
  idsNewestFirst.slice(Math.max(1, Math.floor(keep)));

/** Unique values of `values` that are not in `known`, in first-seen order. */
export const unknownValues = (values: string[], known: { has: (value: string) => boolean }): string[] =>
  Array.from(new Set(values.filter((value) => !known.has(value))));
