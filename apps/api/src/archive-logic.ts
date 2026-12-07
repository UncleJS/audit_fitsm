// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

/**
 * Reads the `archived` list flag: absent or "0" lists active rows, "1" lists archived rows. Any other value,
 * including a repeated parameter, returns null so the route can answer 400.
 */
export const parseArchivedFlag = (value: unknown): boolean | null => {
  if (value === undefined) return false;
  if (value === "0") return false;
  if (value === "1") return true;
  return null;
};

/** The editable audit fields, as stored (`auditDate` is `yyyy-MM-dd`). */
export type AuditFields = { name: string; auditDate: string };

/**
 * Applies an edit to the stored audit fields. Returns null when nothing changes, otherwise the full new values and
 * the old/new pairs of only the fields that changed (for the activity log).
 */
export const auditFieldChange = (
  before: AuditFields,
  edit: { name?: string; auditDate?: string },
): { after: AuditFields; old: Partial<AuditFields>; new: Partial<AuditFields> } | null => {
  const after: AuditFields = { name: edit.name ?? before.name, auditDate: edit.auditDate ?? before.auditDate };
  const oldValues: Partial<AuditFields> = {};
  const newValues: Partial<AuditFields> = {};
  for (const key of ["name", "auditDate"] as const) {
    if (after[key] !== before[key]) {
      oldValues[key] = before[key];
      newValues[key] = after[key];
    }
  }
  return Object.keys(newValues).length ? { after, old: oldValues, new: newValues } : null;
};
