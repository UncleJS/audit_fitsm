// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

import { AlertTriangle } from "lucide-react";
import { Button } from "../ui/button";

/** A row the server rejected because someone else saved it after this page loaded it. */
export type ConflictRow = {
  key: string;
  /** Human-readable name, e.g. `Requirement SPM-1` or `Conclusion`. */
  label: string;
  /** The other person's saved version (same shape as the local edit). */
  serverValue: any;
  /** Row version of the server's copy; sent as the base (baseVersion) when overwriting. */
  serverVersion: number | null | undefined;
};

export type ConflictSectionName = "assessments" | "details" | "conclusion";

export function ConflictBanner({
  rows,
  onResolve,
}: {
  rows: { section: ConflictSectionName; row: ConflictRow }[];
  onResolve: (section: ConflictSectionName, key: string, choice: "overwrite" | "discard") => void;
}) {
  if (rows.length === 0) return null;
  return (
    <section
      aria-labelledby="conflict-banner-title"
      className="rounded-2xl border border-warning/50 bg-warning/10 px-4 py-3 text-sm text-fg"
    >
      <h2 id="conflict-banner-title" className="flex items-center gap-2 font-semibold text-warning-fg">
        <AlertTriangle className="size-4" aria-hidden="true" />
        Changed by someone else
      </h2>
      <p className="mt-1 text-fg-secondary">
        These changes were not saved because someone else saved the same item first. The page now shows your version;
        choose Overwrite to save it anyway, or Discard to take the other person&apos;s version.
      </p>
      <ul className="mt-3 grid gap-2">
        {rows.map(({ section, row }) => (
          <li
            key={`${section}:${row.key}`}
            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border-strong bg-surface-2/80 px-3 py-2"
          >
            <span className="font-medium">{row.label}</span>
            <span className="flex gap-2">
              <Button
                size="sm"
                variant="danger"
                aria-label={`Overwrite: save my version of ${row.label}`}
                onClick={() => onResolve(section, row.key, "overwrite")}
              >
                Overwrite
              </Button>
              <Button
                size="sm"
                variant="secondary"
                aria-label={`Discard my version of ${row.label}`}
                onClick={() => onResolve(section, row.key, "discard")}
              >
                Discard
              </Button>
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
