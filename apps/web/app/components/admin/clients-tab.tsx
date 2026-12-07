// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

import { Archive, ArchiveRestore, Pencil, UserMinus, Users } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { apiErrorMessage, apiFetch, NETWORK_ERROR_MESSAGE } from "../../lib/api";
import { formatLocalTimestamp } from "../../lib/date-format";
import { decodeHtmlEntities } from "../../lib/text-format";
import { Button } from "../ui/button";
import { Card, CardContent } from "../ui/card";
import { Sheet } from "../ui/sheet";

type ClientOption = { id: number; name: string };
type ArchivedClient = ClientOption & { archived_UTC: string };
type ArchivedMember = { id: number; email: string; display_name: string; roles: string[] };
type Notify = (text: string, variant: "success" | "error") => void;

export default function ClientsTab({
  createClient,
  newClientName,
  setNewClientName,
  isCreatingClient,
  clients,
  selectedClientId,
  setSelectedClientId,
  manage,
}: {
  createClient: (event: FormEvent<HTMLFormElement>) => void;
  newClientName: string;
  setNewClientName: (value: string) => void;
  isCreatingClient: boolean;
  clients: ClientOption[];
  selectedClientId: number | null;
  setSelectedClientId: (id: number) => void;
  /** Rename, archive and restore are system-admin only; the API enforces this too. */
  manage: { isSystemAdmin: boolean; reloadClients: () => Promise<unknown>; notify: Notify };
}) {
  const [renameTarget, setRenameTarget] = useState<ClientOption | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [archiveTarget, setArchiveTarget] = useState<ClientOption | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [archivedClients, setArchivedClients] = useState<ArchivedClient[]>([]);
  const [archivedError, setArchivedError] = useState("");
  const [busy, setBusy] = useState(false);
  const [sheetError, setSheetError] = useState("");
  const [membersOf, setMembersOf] = useState<ArchivedClient | null>(null);
  const [members, setMembers] = useState<ArchivedMember[]>([]);
  const [membersLoading, setMembersLoading] = useState(false);
  const [confirmRemoveId, setConfirmRemoveId] = useState<number | null>(null);

  const loadArchived = async () => {
    setArchivedError("");
    try {
      const res = await apiFetch(`/clients?archived=1`);
      if (!res.ok) {
        setArchivedClients([]);
        setArchivedError(await apiErrorMessage(res, "Unable to load archived clients."));
        return;
      }
      setArchivedClients((await res.json()) as ArchivedClient[]);
    } catch {
      setArchivedClients([]);
      setArchivedError(NETWORK_ERROR_MESSAGE);
    }
  };

  useEffect(() => {
    if (showArchived && manage.isSystemAdmin) void loadArchived();
  }, [showArchived, manage.isSystemAdmin]);

  const refresh = async () => {
    await Promise.all([manage.reloadClients(), showArchived ? loadArchived() : Promise.resolve()]);
  };

  const openRename = (client: ClientOption | null) => {
    setSheetError("");
    setRenameTarget(client);
    setRenameValue(client ? decodeHtmlEntities(client.name) : "");
  };

  const openArchive = (client: ClientOption | null) => {
    setSheetError("");
    setArchiveTarget(client);
  };

  const rename = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!renameTarget) return;
    setBusy(true);
    setSheetError("");
    try {
      const res = await apiFetch(`/clients/${renameTarget.id}`, {
        method: "PUT",
        body: JSON.stringify({ name: renameValue }),
      });
      if (!res.ok) {
        setSheetError(await apiErrorMessage(res, "Client rename failed."));
        return;
      }
      const updated = (await res.json()) as ClientOption;
      setRenameTarget(null);
      manage.notify(`Client renamed to '${decodeHtmlEntities(updated.name)}'.`, "success");
      await refresh();
    } catch {
      setSheetError(`Client rename failed. ${NETWORK_ERROR_MESSAGE}`);
    } finally {
      setBusy(false);
    }
  };

  const archive = async () => {
    if (!archiveTarget) return;
    setBusy(true);
    setSheetError("");
    try {
      const res = await apiFetch(`/clients/${archiveTarget.id}/archive`, { method: "POST" });
      if (!res.ok) {
        setSheetError(await apiErrorMessage(res, "Client archive failed."));
        return;
      }
      manage.notify(`Client '${decodeHtmlEntities(archiveTarget.name)}' archived.`, "success");
      setArchiveTarget(null);
      await refresh();
    } catch {
      setSheetError(`Client archive failed. ${NETWORK_ERROR_MESSAGE}`);
    } finally {
      setBusy(false);
    }
  };

  const restore = async (client: ArchivedClient) => {
    setBusy(true);
    try {
      const res = await apiFetch(`/clients/${client.id}/restore`, { method: "POST" });
      if (!res.ok) {
        manage.notify(await apiErrorMessage(res, "Client restore failed."), "error");
        return;
      }
      manage.notify(`Client '${decodeHtmlEntities(client.name)}' restored.`, "success");
      await refresh();
    } catch {
      manage.notify(`Client restore failed. ${NETWORK_ERROR_MESSAGE}`, "error");
    } finally {
      setBusy(false);
    }
  };

  // Members of an archived client still count for the one-client rule, so a system admin clears their roles here
  // before they can be added to another client.
  const loadMembers = async (client: ArchivedClient) => {
    setMembersLoading(true);
    setSheetError("");
    try {
      const res = await apiFetch(`/orgs/${client.id}/users`);
      if (!res.ok) {
        setMembers([]);
        setSheetError(await apiErrorMessage(res, "Unable to load the client's users."));
        return;
      }
      const rows = (await res.json()) as ArchivedMember[];
      // A system_admin grant is never cleared through the org endpoint, so only org roles are listed.
      setMembers(
        rows
          .map((member) => ({ ...member, roles: member.roles.filter((role) => role !== "system_admin") }))
          .filter((member) => member.roles.length > 0),
      );
    } catch {
      setMembers([]);
      setSheetError(NETWORK_ERROR_MESSAGE);
    } finally {
      setMembersLoading(false);
    }
  };

  const openMembers = (client: ArchivedClient | null) => {
    setSheetError("");
    setConfirmRemoveId(null);
    setMembers([]);
    setMembersOf(client);
    if (client) void loadMembers(client);
  };

  const removeMember = async (member: ArchivedMember) => {
    if (!membersOf) return;
    setBusy(true);
    setSheetError("");
    try {
      const res = await apiFetch(`/orgs/${membersOf.id}/users/${member.id}/roles`, {
        method: "PUT",
        body: JSON.stringify({ roles: [] }),
      });
      if (!res.ok) {
        setSheetError(await apiErrorMessage(res, "Removing the user's roles failed."));
        return;
      }
      setConfirmRemoveId(null);
      manage.notify(
        `Roles of ${decodeHtmlEntities(member.display_name)} removed from '${decodeHtmlEntities(membersOf.name)}'.`,
        "success",
      );
      await loadMembers(membersOf);
    } catch {
      setSheetError(`Removing the user's roles failed. ${NETWORK_ERROR_MESSAGE}`);
    } finally {
      setBusy(false);
    }
  };

  const errorBox = sheetError ? (
    <p role="alert" className="rounded-xl border border-danger/25 bg-danger/10 px-3 py-2 text-sm text-danger-fg">
      {sheetError}
    </p>
  ) : null;

  return (
    <div className="grid gap-4 xl:grid-cols-[minmax(0,420px)_1fr]">
      <Card>
        <CardContent className="space-y-4 p-5">
          <div>
            <p className="text-sm font-semibold text-fg">Create client</p>
            <p className="mt-1 text-sm text-muted">Add a new organization before assigning audits and roles.</p>
          </div>
          <form onSubmit={createClient} className="grid gap-3">
            <input
              aria-label="New client name"
              value={newClientName}
              onChange={(event) => setNewClientName(event.target.value)}
              placeholder="New client name"
              required
            />
            <Button type="submit" disabled={isCreatingClient}>
              {isCreatingClient ? "Creating…" : "Create client"}
            </Button>
          </form>
        </CardContent>
      </Card>

      <div className="grid content-start gap-4">
        <Card>
          <CardContent className="p-0">
            {clients.length === 0 ? (
              <div className="p-6 text-sm text-muted">No clients available yet.</div>
            ) : (
              <table className="data-table min-w-full">
                <thead>
                  <tr>
                    <th>Client</th>
                    <th>ID</th>
                    <th>Selection</th>
                    {manage.isSystemAdmin ? <th>Manage</th> : null}
                  </tr>
                </thead>
                <tbody>
                  {clients.map((client) => (
                    <tr key={client.id}>
                      <td className="font-medium text-fg">{decodeHtmlEntities(client.name)}</td>
                      <td className="font-mono text-muted">#{client.id}</td>
                      <td>
                        <Button
                          size="sm"
                          variant={selectedClientId === client.id ? "primary" : "secondary"}
                          onClick={() => setSelectedClientId(client.id)}
                        >
                          {selectedClientId === client.id ? "Selected" : "Select"}
                        </Button>
                      </td>
                      {manage.isSystemAdmin ? (
                        <td>
                          <div className="flex flex-wrap gap-2">
                            <Button size="sm" variant="secondary" onClick={() => openRename(client)}>
                              <Pencil className="size-4" /> Rename
                            </Button>
                            <Button size="sm" variant="danger" onClick={() => openArchive(client)}>
                              <Archive className="size-4" /> Archive
                            </Button>
                          </div>
                        </td>
                      ) : null}
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </CardContent>
        </Card>

        {manage.isSystemAdmin ? (
          <Card>
            <CardContent className="space-y-3 p-5">
              <label className="flex items-center gap-2 text-sm text-fg-secondary">
                <input
                  type="checkbox"
                  className="size-4 w-4 accent-primary"
                  checked={showArchived}
                  onChange={(event) => setShowArchived(event.target.checked)}
                />
                <span>Show archived clients</span>
              </label>
              {showArchived ? (
                archivedError ? (
                  <p role="alert" className="text-sm text-danger-fg">
                    {archivedError}
                  </p>
                ) : archivedClients.length === 0 ? (
                  <p className="text-sm text-muted">No archived clients.</p>
                ) : (
                  <table className="data-table min-w-full">
                    <caption className="sr-only">Archived clients</caption>
                    <thead>
                      <tr>
                        <th>Client</th>
                        <th>ID</th>
                        <th>Archived</th>
                        <th>Restore</th>
                      </tr>
                    </thead>
                    <tbody>
                      {archivedClients.map((client) => (
                        <tr key={`archived-${client.id}`}>
                          <td className="font-medium text-fg">{decodeHtmlEntities(client.name)}</td>
                          <td className="font-mono text-muted">#{client.id}</td>
                          <td>{formatLocalTimestamp(client.archived_UTC)}</td>
                          <td>
                            <div className="flex flex-wrap gap-2">
                              <Button
                                size="sm"
                                variant="secondary"
                                disabled={busy}
                                onClick={() => void restore(client)}
                              >
                                <ArchiveRestore className="size-4" /> Restore
                              </Button>
                              <Button size="sm" variant="ghost" onClick={() => openMembers(client)}>
                                <Users className="size-4" /> Users
                              </Button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )
              ) : null}
            </CardContent>
          </Card>
        ) : null}
      </div>

      {/* Both sheets are opened from the table rows, so their own triggers stay hidden. */}
      <Sheet
        open={renameTarget !== null}
        onOpenChange={(open) => (open ? undefined : openRename(null))}
        title="Rename client"
        description="The new name shows everywhere the client appears, including reports. Names must be unique."
        trigger={<span hidden />}
      >
        <form onSubmit={(event) => void rename(event)} className="grid gap-4">
          <div className="grid gap-2">
            <label htmlFor="rename-client-name" className="text-sm font-medium text-fg-secondary">
              Client name
            </label>
            <input
              id="rename-client-name"
              value={renameValue}
              onChange={(event) => setRenameValue(event.target.value)}
              maxLength={191}
              required
            />
          </div>
          {errorBox}
          <div className="flex flex-wrap items-center gap-3 pt-2">
            <Button type="submit" className="min-w-40" disabled={busy}>
              {busy ? "Saving…" : "Save name"}
            </Button>
            <Button type="button" variant="secondary" onClick={() => openRename(null)}>
              Cancel
            </Button>
          </div>
        </form>
      </Sheet>

      <Sheet
        open={membersOf !== null}
        onOpenChange={(open) => (open ? undefined : openMembers(null))}
        title="Users of an archived client"
        description="They keep their accounts but cannot use this client. Remove their roles here to add them to another client."
        trigger={<span hidden />}
      >
        <div className="grid gap-4">
          {errorBox}
          {membersLoading ? (
            <p className="text-sm text-muted">Loading users…</p>
          ) : members.length === 0 ? (
            <p className="text-sm text-muted">No users hold roles in this client.</p>
          ) : (
            <ul className="grid gap-3">
              {members.map((member) => (
                <li
                  key={member.id}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/80 bg-surface-2/60 p-3"
                >
                  <div className="space-y-1">
                    <p className="text-sm font-medium text-fg">{decodeHtmlEntities(member.display_name)}</p>
                    <p className="text-xs text-muted">
                      {member.email} · {member.roles.join(", ")}
                    </p>
                  </div>
                  {confirmRemoveId === member.id ? (
                    <div className="flex flex-wrap gap-2">
                      <Button size="sm" variant="danger" disabled={busy} onClick={() => void removeMember(member)}>
                        <UserMinus className="size-4" /> {busy ? "Removing…" : "Confirm remove"}
                      </Button>
                      <Button size="sm" variant="secondary" onClick={() => setConfirmRemoveId(null)}>
                        Cancel
                      </Button>
                    </div>
                  ) : (
                    <Button size="sm" variant="danger" onClick={() => setConfirmRemoveId(member.id)}>
                      <UserMinus className="size-4" /> Remove roles
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      </Sheet>

      <Sheet
        open={archiveTarget !== null}
        onOpenChange={(open) => (open ? undefined : openArchive(null))}
        title="Archive this client?"
        description="Its audits become unreachable and its users lose access through it until it is restored."
        trigger={<span hidden />}
      >
        <div className="grid gap-4">
          <p className="text-sm text-fg-secondary">
            Archive <strong className="text-fg">{decodeHtmlEntities(archiveTarget?.name ?? "")}</strong>? User accounts,
            audits and scores are kept, and a system admin can restore the client with &quot;Show archived
            clients&quot;.
          </p>
          {errorBox}
          <div className="flex flex-wrap items-center gap-3">
            <Button variant="danger" onClick={() => void archive()} disabled={busy}>
              <Archive className="size-4" /> {busy ? "Archiving…" : "Archive client"}
            </Button>
            <Button variant="secondary" onClick={() => openArchive(null)}>
              Cancel
            </Button>
          </div>
        </div>
      </Sheet>
    </div>
  );
}
