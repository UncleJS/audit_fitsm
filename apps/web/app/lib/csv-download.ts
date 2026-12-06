// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

/**
 * The "Excel-compatible (UTF-8 BOM)" CSV option. The API adds a UTF-8 byte order mark only when asked with
 * `bom=1`; without it Excel opens the file in the ANSI code page and garbles non-ASCII text. The choice is kept
 * in localStorage so the audit page and the dashboard share it.
 */
export const CSV_BOM_STORAGE_KEY = "csv-excel-bom";

/** Adds `bom=1` to a CSV export path when the option is on; returns the path unchanged otherwise. */
export const csvExportPath = (path: string, excelBom: boolean): string => {
  if (!excelBom) return path;
  return `${path}${path.includes("?") ? "&" : "?"}bom=1`;
};

export const readCsvBomPreference = (): boolean => {
  try {
    return typeof window !== "undefined" && window.localStorage.getItem(CSV_BOM_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
};

export const saveCsvBomPreference = (excelBom: boolean): void => {
  try {
    if (excelBom) window.localStorage.setItem(CSV_BOM_STORAGE_KEY, "1");
    else window.localStorage.removeItem(CSV_BOM_STORAGE_KEY);
  } catch {
    // Storage can be blocked; the option then lasts for the page only.
  }
};
