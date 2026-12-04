// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

const pad2 = (value: number): string => String(value).padStart(2, "0");

const daysInMonth = (year: number, month: number): number => new Date(Date.UTC(year, month, 0)).getUTCDate();

const isRealDate = (year: number, month: number, day: number): boolean =>
  month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);

/** yyyy-MM-dd, optionally followed by a time part (" HH:mm:ss..." or "THH:mm:ss..."). */
const DATE_PREFIX = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/;

/** Returns the yyyy-MM-dd part of a date or timestamp, or "" when it is not a real calendar date. */
export const formatDateOnly = (value?: string | null): string => {
  if (!value) return "";
  const raw = String(value).trim();
  const matched = DATE_PREFIX.exec(raw);
  if (!matched) return "";
  const [year, month, day] = [Number(matched[1]), Number(matched[2]), Number(matched[3])];
  if (!isRealDate(year, month, day)) return "";
  return `${matched[1]}-${matched[2]}-${matched[3]}`;
};

/**
 * Accepted timestamp shapes (anything else is returned unchanged):
 * - ISO 8601 with an explicit zone: yyyy-MM-ddTHH:mm:ss(.sss)?(Z|±HH:MM|±HHMM)
 * - database style, read as UTC:   yyyy-MM-dd HH:mm:ss(.sss)?
 */
const ISO_TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(?:([zZ])|([+-])(\d{2}):?(\d{2}))$/;
const DB_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/;

/** Parses an accepted timestamp into epoch ms, or null. Calendar fields are validated (no rollover). */
export const parseUtcTimestamp = (value: string): number | null => {
  const iso = ISO_TIMESTAMP.exec(value);
  const db = iso ? null : DB_TIMESTAMP.exec(value);
  const m = iso ?? db;
  if (!m) return null;
  const [year, month, day, hour, minute, second] = [1, 2, 3, 4, 5, 6].map((i) => Number(m[i]));
  const millis = m[7] ? Number(m[7].padEnd(3, "0")) : 0;
  if (!isRealDate(year, month, day)) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;

  let offsetMinutes = 0;
  if (iso?.[9]) {
    const offH = Number(iso[10]);
    const offM = Number(iso[11]);
    if (offH > 23 || offM > 59) return null;
    offsetMinutes = (iso[9] === "-" ? -1 : 1) * (offH * 60 + offM);
  }
  const utc = Date.UTC(year, month - 1, day, hour, minute, second, millis) - offsetMinutes * 60_000;
  return Number.isFinite(utc) ? utc : null;
};

export const formatLocalTimestamp = (value?: string | null): string => {
  if (!value) return "—";
  const raw = String(value).trim();
  const epoch = parseUtcTimestamp(raw);
  if (epoch === null) return raw;
  const date = new Date(epoch);
  return [
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`,
    `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`,
  ].join(" ");
};

/** The viewer's local calendar date as yyyy-MM-dd (not the UTC date). */
export const localDateString = (date: Date = new Date()): string =>
  `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;

/** True when `value` is a real calendar date written as yyyy-MM-dd. */
export const isValidDateOnly = (value: string): boolean => {
  const matched = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!matched) return false;
  return isRealDate(Number(matched[1]), Number(matched[2]), Number(matched[3]));
};
