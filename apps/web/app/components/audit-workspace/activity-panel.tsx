// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

import { History } from "lucide-react";
import { formatDateOnly, formatLocalTimestamp } from "../../lib/date-format";
import { decodeHtmlEntities } from "../../lib/text-format";
import PageSection from "../layout/page-section";
import { Card, CardContent } from "../ui/card";

const parseAuditEventJson = (value: unknown): any | null => {
  if (!value) return null;
  try {
    return JSON.parse(String(value));
  } catch {
    return null;
  }
};

export const auditEventLabel = (eventType: string): string => {
  if (eventType === "status_changed") return "Status changed";
  if (eventType === "detail_response_changed") return "Audit detail updated";
  if (eventType === "conclusion_changed") return "Conclusion updated";
  if (eventType === "assessment_archived") return "Assessment archived";
  if (eventType === "assessment_restored") return "Assessment restored";
  if (eventType === "audit_updated") return "Audit details edited";
  if (eventType === "audit_archived") return "Audit archived";
  if (eventType === "audit_restored") return "Audit restored";
  if (eventType === "audit_copied") return "Audit created as a copy";
  if (eventType === "attachment_added") return "Evidence file attached";
  if (eventType === "attachment_removed") return "Evidence file removed";
  return eventType;
};

export const auditEventSummary = (event: any): string => {
  const oldValue = parseAuditEventJson(event.old_value_json);
  const newValue = parseAuditEventJson(event.new_value_json);

  if (event.event_type === "status_changed") {
    return `${oldValue?.status ?? "unknown"} → ${newValue?.status ?? "unknown"}`;
  }

  if (event.event_type === "detail_response_changed") {
    return `Field: ${event.entity_key || "unknown"}`;
  }

  if (event.event_type === "conclusion_changed") {
    return newValue?.conclusionText ? "Conclusion text updated" : "Conclusion cleared";
  }

  if (event.event_type === "audit_updated") {
    const changes: string[] = [];
    if (newValue?.name !== undefined) {
      changes.push(`Name: ${oldValue?.name ?? ""} → ${newValue.name}`);
    }
    if (newValue?.auditDate !== undefined) {
      changes.push(`Date: ${formatDateOnly(oldValue?.auditDate)} → ${formatDateOnly(newValue.auditDate)}`);
    }
    return changes.join("; ");
  }

  if (event.event_type === "audit_archived") return "Hidden from lists, reads and exports";
  if (event.event_type === "audit_restored") return "Back in the audit list";

  if (event.event_type === "audit_copied") {
    // Only the source ID is stored: the source may be archived and hidden from some readers of this log.
    const source = `audit #${newValue?.copiedFromAuditId ?? event.entity_key ?? "?"}`;
    const counts = [
      `${Number(newValue?.scopeTargets ?? 0)} scope targets`,
      `${Number(newValue?.assessments ?? 0)} assessments`,
      `${Number(newValue?.detailResponses ?? 0)} audit details`,
    ].join(", ");
    return `Copied from ${source}: ${counts}`;
  }

  if (event.event_type === "attachment_added" || event.event_type === "attachment_removed") {
    const facts = event.event_type === "attachment_added" ? newValue : oldValue;
    return `Assessment #${event.entity_key || "?"}: ${facts?.fileName ?? "file"}`;
  }

  if (event.event_type === "assessment_archived" || event.event_type === "assessment_restored") {
    return `Assessment #${event.entity_key || "?"}`;
  }

  return event.entity_key ? `Target: ${event.entity_key}` : "";
};

/** Audit-level activity timeline (times in the viewer's local zone). */
export function ActivityPanel({ workspace }: { workspace: any }) {
  return (
    <PageSection
      title="3. Audit activity"
      eyebrow="Timeline"
      description="Review status changes, edits, saved updates, and archived or restored items in local time."
    >
      {(workspace.auditEvents ?? []).length === 0 ? (
        <p className="text-sm text-muted">No audit-level activity recorded yet.</p>
      ) : (
        <div className="grid gap-3">
          {(workspace.auditEvents ?? []).map((event: any) => {
            const summary = auditEventSummary(event);
            return (
              <Card key={`audit-event-${event.id}`} className="bg-surface/45">
                <CardContent className="flex flex-col gap-2 p-4 lg:flex-row lg:items-start lg:justify-between">
                  <div className="space-y-1">
                    <div className="flex items-center gap-2 text-fg">
                      <History className="size-4 text-accent" />{" "}
                      <strong>{auditEventLabel(String(event.event_type))}</strong>
                    </div>
                    <p className="text-sm text-fg-secondary">
                      {summary ? decodeHtmlEntities(summary) : "No summary available."}
                    </p>
                    {event.actor_name ? (
                      <p className="text-xs uppercase tracking-[0.14em] text-muted">
                        Actor: {decodeHtmlEntities(event.actor_name)}
                      </p>
                    ) : null}
                  </div>
                  <div className="text-sm text-muted">{formatLocalTimestamp(event.created_UTC)}</div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}
    </PageSection>
  );
}
