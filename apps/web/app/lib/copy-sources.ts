// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { formatDateOnly } from "./date-format";

/** An audit row as listed by GET /orgs/:orgId/audits (archived_UTC only in the archived=1 list). */
export type CopySourceAudit = {
  id: number;
  name: string;
  status: string;
  audit_date_UTC: string;
  archived_UTC?: string | null;
};

export type CopySourceOption = { id: number; label: string };

const STATUS_LABELS: Record<string, string> = {
  draft: "draft",
  in_progress: "in progress",
  completed: "completed",
};

/** "name - yyyy-MM-dd - status", with "(archived)" for archived audits. */
export const copySourceLabel = (audit: CopySourceAudit, archived: boolean): string => {
  const parts = [audit.name, formatDateOnly(audit.audit_date_UTC), STATUS_LABELS[audit.status] ?? audit.status];
  const label = parts.filter(Boolean).join(" - ");
  return archived ? `${label} (archived)` : label;
};

/**
 * Options for the new-audit "Copy from" select: active audits, then archived ones, each newest audit date first
 * (then highest ID). An ID listed in both (a restore or archive between the two loads) appears once, as active.
 */
export const copySourceOptions = (active: CopySourceAudit[], archived: CopySourceAudit[]): CopySourceOption[] => {
  const newestFirst = (a: CopySourceAudit, b: CopySourceAudit) =>
    formatDateOnly(b.audit_date_UTC).localeCompare(formatDateOnly(a.audit_date_UTC)) || b.id - a.id;
  const activeIds = new Set(active.map((audit) => audit.id));
  return [
    ...[...active].sort(newestFirst).map((audit) => ({ id: audit.id, label: copySourceLabel(audit, false) })),
    ...archived
      .filter((audit) => !activeIds.has(audit.id))
      .sort(newestFirst)
      .map((audit) => ({ id: audit.id, label: copySourceLabel(audit, true) })),
  ];
};

/** The select's value ("" = no copy) as the API's copyFromAuditId, or undefined when none is chosen. */
export const copyFromAuditIdOf = (value: string): number | undefined => {
  if (!/^[1-9][0-9]{0,15}$/.test(value)) return undefined;
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : undefined;
};

/** The chosen value only while it is one of the listed options; a stale choice (an unlisted audit) counts as "". */
export const effectiveCopySource = (options: CopySourceOption[], value: string): string =>
  options.some((option) => String(option.id) === value) ? value : "";
