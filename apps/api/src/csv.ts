// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

// Cells a spreadsheet may evaluate as a formula: a leading =, +, -, @, tab or carriage return,
// optionally after leading spaces (some spreadsheet apps trim those before evaluating).
const FORMULA_PREFIX = /^[ ]*[=+\-@\t\r]/;
const NEEDS_QUOTES = /[",\r\n]/;

export const csvEscape = (value: unknown): string => {
  if (value === null || value === undefined) return "";
  // Real numbers (including negatives) are data, not formulas: keep them numeric.
  if (typeof value === "number" || typeof value === "bigint") return String(value);

  let text = String(value);
  if (FORMULA_PREFIX.test(text)) {
    text = `'${text}`;
  }
  if (NEEDS_QUOTES.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
};

export const rowsToCsv = (rows: ReadonlyArray<object>): string => {
  if (!rows.length) return "";
  const first = rows[0] as Record<string, unknown>;
  const headers = Object.keys(first);
  const lines = [headers.map((header) => csvEscape(header)).join(",")];
  for (const row of rows) {
    const record = row as Record<string, unknown>;
    lines.push(headers.map((header) => csvEscape(record[header])).join(","));
  }
  return lines.join("\n");
};

/** UTF-8 byte order mark (U+FEFF). Excel needs it to open a CSV file as UTF-8 instead of the ANSI code page. */
export const CSV_BOM = "\uFEFF";

/**
 * Parses the opt-in `bom` query value of the CSV exports: `1` or `true` adds a BOM; `0`, `false` or absent (the
 * default) does not. Anything else returns null, so the route can answer 400.
 */
export const parseCsvBomFlag = (value: string | null | undefined): boolean | null => {
  if (value === null || value === undefined) return false;
  const normalized = value.trim().toLowerCase();
  if (normalized === "1" || normalized === "true") return true;
  if (normalized === "" || normalized === "0" || normalized === "false") return false;
  return null;
};

/**
 * Prepends the BOM when asked. It sits before the header row, outside every cell, so formula neutralization of
 * the cells is unchanged.
 */
export const withCsvBom = (csv: string, bom: boolean): string => (bom ? `${CSV_BOM}${csv}` : csv);
