// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

"use client";

import { Archive, Pencil } from "lucide-react";
import { type FormEvent, useState } from "react";
import { apiErrorMessage, apiFetch, NETWORK_ERROR_MESSAGE } from "../../lib/api";
import { formatDateOnly } from "../../lib/date-format";
import { decodeHtmlEntities } from "../../lib/text-format";
import DateOnlyInput from "../date-only-input";
import { Button } from "../ui/button";
import { Card, CardContent } from "../ui/card";
import { Sheet } from "../ui/sheet";

/**
 * Lead-auditor controls for the audit itself: edit its name and date, and archive it.
 * The page only renders this when the workspace reports canLeadEdit; the API checks the role again.
 */
export function AuditSettingsCard({
  audit,
  onSaved,
  onArchived,
}: {
  audit: { id: number; name: string; audit_date_UTC: string };
  onSaved: (message: string) => void | Promise<void>;
  onArchived: () => void;
}) {
  const [editOpen, setEditOpen] = useState(false);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [name, setName] = useState("");
  const [auditDate, setAuditDate] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const currentName = decodeHtmlEntities(audit.name);
  const currentDate = formatDateOnly(audit.audit_date_UTC);

  const openEdit = (open: boolean) => {
    if (open) {
      setName(currentName);
      setAuditDate(currentDate);
    }
    setError("");
    setEditOpen(open);
  };

  const openArchive = (open: boolean) => {
    setError("");
    setArchiveOpen(open);
  };

  const saveEdit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const body: { name?: string; auditDate?: string } = {};
    if (name.trim() !== currentName) body.name = name.trim();
    if (auditDate !== currentDate) body.auditDate = auditDate;
    if (Object.keys(body).length === 0) {
      setEditOpen(false);
      return;
    }
    setBusy(true);
    setError("");
    try {
      const res = await apiFetch(`/audits/${audit.id}`, { method: "PUT", body: JSON.stringify(body) });
      if (!res.ok) {
        setError(await apiErrorMessage(res, "Audit update failed."));
        return;
      }
      setEditOpen(false);
      await onSaved("Audit details saved.");
    } catch {
      setError(`Audit update failed. ${NETWORK_ERROR_MESSAGE}`);
    } finally {
      setBusy(false);
    }
  };

  const archive = async () => {
    setBusy(true);
    setError("");
    try {
      const res = await apiFetch(`/audits/${audit.id}/archive`, { method: "POST" });
      if (!res.ok) {
        setError(await apiErrorMessage(res, "Audit archive failed."));
        return;
      }
      setArchiveOpen(false);
      onArchived();
    } catch {
      setError(`Audit archive failed. ${NETWORK_ERROR_MESSAGE}`);
    } finally {
      setBusy(false);
    }
  };

  const errorBox = error ? (
    <p role="alert" className="rounded-xl border border-danger/25 bg-danger/10 px-3 py-2 text-sm text-danger-fg">
      {error}
    </p>
  ) : null;

  return (
    <Card className="bg-surface/45">
      <CardContent className="space-y-3 p-5">
        <p className="text-sm font-semibold text-fg">Audit settings</p>
        <p className="text-sm text-fg-secondary">
          Rename the audit, change its date, or archive it. Archived audits leave the lists, reads and exports until a
          lead auditor restores them from the dashboard.
        </p>
        <div className="flex flex-wrap gap-2">
          <Sheet
            open={editOpen}
            onOpenChange={openEdit}
            title="Edit audit"
            description="Change the audit name or date. Other audit content is not affected."
            trigger={
              <Button variant="secondary">
                <Pencil className="size-4" /> Edit name and date
              </Button>
            }
          >
            <form onSubmit={(event) => void saveEdit(event)} className="grid gap-4">
              <div className="grid gap-2">
                <label htmlFor="edit-audit-name" className="text-sm font-medium text-fg-secondary">
                  Audit name
                </label>
                <input
                  id="edit-audit-name"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  maxLength={255}
                  required
                />
              </div>
              <div className="grid gap-2">
                <label htmlFor="edit-audit-date" className="text-sm font-medium text-fg-secondary">
                  Audit date
                </label>
                <DateOnlyInput
                  id="edit-audit-date"
                  name="auditDate"
                  value={auditDate}
                  onChange={setAuditDate}
                  ariaLabel="Audit date"
                  disabled={busy}
                  required
                />
              </div>
              {errorBox}
              <div className="flex flex-wrap items-center gap-3 pt-2">
                <Button type="submit" className="min-w-40" disabled={busy}>
                  {busy ? "Saving…" : "Save changes"}
                </Button>
                <Button type="button" variant="secondary" onClick={() => openEdit(false)}>
                  Cancel
                </Button>
              </div>
            </form>
          </Sheet>

          <Sheet
            open={archiveOpen}
            onOpenChange={openArchive}
            title="Archive this audit?"
            description="The audit is hidden from lists, reads and exports, and nobody can change it until it is restored."
            trigger={
              <Button variant="danger">
                <Archive className="size-4" /> Archive audit
              </Button>
            }
          >
            <div className="grid gap-4">
              <p className="text-sm text-fg-secondary">
                Archive <strong className="text-fg">{currentName}</strong> ({currentDate})? Its scores, notes and
                exports are kept. A lead auditor can restore it from the dashboard with &quot;Show archived
                audits&quot;.
              </p>
              {errorBox}
              <div className="flex flex-wrap items-center gap-3">
                <Button variant="danger" onClick={() => void archive()} disabled={busy}>
                  <Archive className="size-4" /> {busy ? "Archiving…" : "Archive audit"}
                </Button>
                <Button variant="secondary" onClick={() => openArchive(false)}>
                  Cancel
                </Button>
              </div>
            </div>
          </Sheet>
        </div>
      </CardContent>
    </Card>
  );
}
