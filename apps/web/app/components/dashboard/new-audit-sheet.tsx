// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

import { FilePlus2 } from "lucide-react";
import type { FormEvent } from "react";
import DateOnlyInput from "../../components/date-only-input";
import type { CopySourceOption } from "../../lib/copy-sources";
import { Button } from "../ui/button";
import { Sheet } from "../ui/sheet";

export default function NewAuditSheet({
  sheet,
  form,
  copy,
  triggerLabel = "New audit",
}: {
  sheet: { open: boolean; onOpenChange: (open: boolean) => void };
  form: {
    onSubmit: (event: FormEvent<HTMLFormElement>) => void;
    name: string;
    setName: (value: string) => void;
    certGoalLevel: string;
    setCertGoalLevel: (value: string) => void;
    date: string;
    setDate: (value: string) => void;
  };
  /** "Copy from" choices: the selected client's audits (archived ones included for lead roles). */
  copy: {
    options: CopySourceOption[];
    value: string;
    setValue: (value: string) => void;
    notice?: string;
  };
  triggerLabel?: string;
}) {
  return (
    <Sheet
      open={sheet.open}
      onOpenChange={sheet.onOpenChange}
      title="Register a new audit"
      description="Create the audit from the current dashboard context, then jump straight into the workspace."
      trigger={
        <Button>
          <FilePlus2 className="size-4" /> {triggerLabel}
        </Button>
      }
    >
      <form onSubmit={form.onSubmit} className="grid gap-4">
        <div className="grid gap-2">
          <label htmlFor="new-audit-name" className="text-sm font-medium text-fg-secondary">
            Audit name
          </label>
          <input
            id="new-audit-name"
            value={form.name}
            onChange={(event) => form.setName(event.target.value)}
            placeholder="2026 FitSM maturity review"
            required
          />
        </div>
        <div className="grid gap-2">
          <label htmlFor="new-audit-copy-from" className="text-sm font-medium text-fg-secondary">
            Copy from (optional)
          </label>
          <select
            id="new-audit-copy-from"
            value={copy.value}
            onChange={(event) => copy.setValue(event.target.value)}
            aria-describedby="new-audit-copy-from-help"
          >
            <option value="">Start empty</option>
            {copy.options.map((option) => (
              <option key={option.id} value={String(option.id)}>
                {option.label}
              </option>
            ))}
          </select>
          <p id="new-audit-copy-from-help" className="text-xs text-muted">
            Copies scope and targets, scores, comments, evidence and audit details from a previous audit of this client.
            The conclusion, notes, activity and PDF exports are not copied; the new audit starts as draft.
          </p>
          {copy.notice ? (
            <p role="alert" className="text-xs text-danger-fg">
              {copy.notice}
            </p>
          ) : null}
        </div>
        <div className="grid gap-2">
          <label htmlFor="new-audit-goal" className="text-sm font-medium text-fg-secondary">
            Certification goal
          </label>
          <select
            id="new-audit-goal"
            value={form.certGoalLevel}
            onChange={(event) => form.setCertGoalLevel(event.target.value)}
          >
            {/* Same levels and labels as the seeded target_levels table (db/migrations/0003_fitsm_refs.sql). */}
            <option value="1">1 - Ad-hoc / Initial</option>
            <option value="2">2 - Repeatable / Partial</option>
            <option value="3">3 - Defined / Complete</option>
            <option value="4">4 - Managed / Aligned</option>
          </select>
          {copy.value ? (
            <p className="text-xs text-muted">
              Used only for processes the copied audit has no target for; copied targets keep their goals.
            </p>
          ) : null}
        </div>
        <div className="grid gap-2">
          <label htmlFor="new-audit-date" className="text-sm font-medium text-fg-secondary">
            Audit date
          </label>
          <DateOnlyInput
            id="new-audit-date"
            name="auditDate"
            value={form.date}
            onChange={form.setDate}
            ariaLabel="Audit date"
            required
          />
        </div>
        <div className="flex flex-wrap items-center gap-3 pt-2">
          <Button type="submit" className="min-w-40">
            Create and open
          </Button>
          <Button type="button" variant="secondary" onClick={() => sheet.onOpenChange(false)}>
            Cancel
          </Button>
        </div>
      </form>
    </Sheet>
  );
}
