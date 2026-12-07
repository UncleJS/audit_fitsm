// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

import { UserPlus } from "lucide-react";
import { type FormEvent, useState } from "react";
import { MIN_PASSWORD_LENGTH, newPasswordError } from "../../lib/password-policy";
import { decodeHtmlEntities } from "../../lib/text-format";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Card, CardContent } from "../ui/card";

type ClientOption = { id: number; name: string };
type RoleOption = { code: string; description?: string };
type OrgUser = {
  id: number;
  email: string;
  display_name: string;
  is_active: boolean;
  has_active_org_roles: boolean;
  roles: string[];
  /** Computed by the API with the same rule as the reset endpoint. */
  can_reset_password?: boolean;
};

/** Inline form for an admin password reset: new temporary password and confirmation, checked like the API. */
function ResetPasswordForm({
  user,
  resetUserPassword,
  onDone,
}: {
  user: OrgUser;
  resetUserPassword: (userId: number, newPassword: string) => Promise<boolean>;
  onDone: () => void;
}) {
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const email = decodeHtmlEntities(user.email);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const problem = newPasswordError(newPassword, confirmPassword);
    setError(problem);
    if (problem) return;
    setSubmitting(true);
    try {
      if (await resetUserPassword(user.id, newPassword)) onDone();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form onSubmit={submit} className="grid gap-2" noValidate>
      <input
        aria-label={`New temporary password for ${email}`}
        type="password"
        autoComplete="new-password"
        placeholder="New temporary password"
        value={newPassword}
        onChange={(event) => setNewPassword(event.target.value)}
        minLength={MIN_PASSWORD_LENGTH}
        required
      />
      <input
        aria-label={`Confirm the new temporary password for ${email}`}
        type="password"
        autoComplete="new-password"
        placeholder="Confirm password"
        value={confirmPassword}
        onChange={(event) => setConfirmPassword(event.target.value)}
        minLength={MIN_PASSWORD_LENGTH}
        required
      />
      {error ? (
        <p role="alert" className="text-xs text-danger-fg">
          {error}
        </p>
      ) : null}
      <div className="flex gap-2">
        <Button type="submit" size="sm" variant="danger" disabled={submitting}>
          {submitting ? "Resetting…" : "Set password"}
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onDone} disabled={submitting}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

export default function UsersTab({
  clientControls,
  createUserForm,
  userTable,
}: {
  clientControls: {
    selectedClientId: number | null;
    setSelectedClientId: (id: number) => void;
    clients: ClientOption[];
    rbacDensity: string;
    updateRbacDensity: (density: "comfortable" | "compact") => void;
    roleGridCols: string;
  };
  createUserForm: {
    onSubmit: (event: FormEvent<HTMLFormElement>) => void;
    email: string;
    setEmail: (value: string) => void;
    displayName: string;
    setDisplayName: (value: string) => void;
    password: string;
    setPassword: (value: string) => void;
    rolesCatalog: RoleOption[];
    selectedRoles: string[];
    setSelectedRoles: (update: (prev: string[]) => string[]) => void;
    toggleRoleSelection: (roles: string[], code: string) => string[];
    isCreating: boolean;
  };
  userTable: {
    orgUsers: OrgUser[];
    roleEditsByUserId: Record<string, string[]>;
    savingRolesByUserId: Record<string, boolean>;
    setRoleEditsByUserId: (update: (prev: Record<string, string[]>) => Record<string, string[]>) => void;
    saveUserRoles: (userId: number) => void;
    archiveUserInClient: (userId: number) => void;
    resetUserPassword: (userId: number, newPassword: string) => Promise<boolean>;
  };
}) {
  const [resetUserId, setResetUserId] = useState<number | null>(null);
  return (
    <div className="grid gap-4">
      <div className="grid gap-4 xl:grid-cols-[minmax(0,320px)_1fr]">
        <Card>
          <CardContent className="space-y-4 p-5">
            <div>
              <p className="text-sm font-semibold text-fg">Selected client</p>
              <p className="mt-1 text-sm text-muted">Choose the client whose users and roles you want to manage.</p>
            </div>
            <label htmlFor="admin-client" className="text-sm font-medium text-fg-secondary">
              Client
            </label>
            <select
              id="admin-client"
              value={clientControls.selectedClientId ?? ""}
              onChange={(event) => clientControls.setSelectedClientId(Number(event.target.value))}
            >
              {clientControls.clients.map((client) => (
                <option key={client.id} value={client.id}>
                  {decodeHtmlEntities(client.name)}
                </option>
              ))}
            </select>
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="secondary"
                active={clientControls.rbacDensity === "comfortable"}
                onClick={() => clientControls.updateRbacDensity("comfortable")}
              >
                Comfortable
              </Button>
              <Button
                size="sm"
                variant="secondary"
                active={clientControls.rbacDensity === "compact"}
                onClick={() => clientControls.updateRbacDensity("compact")}
              >
                Compact
              </Button>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="space-y-4 p-5">
            <div className="flex items-center gap-3">
              <span className="rounded-2xl border border-border bg-surface-2/80 p-3 text-accent">
                <UserPlus className="size-4" />
              </span>
              <div>
                <p className="text-sm font-semibold text-fg">Create user in client</p>
                <p className="mt-1 text-sm text-muted">
                  Archive-only behavior is preserved: clearing all roles archives the user in that client.
                </p>
              </div>
            </div>

            <form onSubmit={createUserForm.onSubmit} className="grid gap-4">
              <div className="grid gap-3 md:grid-cols-3">
                <input
                  id="new-user-email"
                  aria-label="User email"
                  type="email"
                  placeholder="User email"
                  value={createUserForm.email}
                  onChange={(event) => createUserForm.setEmail(event.target.value)}
                  required
                />
                <input
                  id="new-user-name"
                  aria-label="Display name"
                  placeholder="Display name"
                  value={createUserForm.displayName}
                  onChange={(event) => createUserForm.setDisplayName(event.target.value)}
                  minLength={2}
                  required
                />
                <input
                  id="new-user-password"
                  aria-label="Temporary password"
                  type="password"
                  autoComplete="new-password"
                  placeholder="Temporary password"
                  value={createUserForm.password}
                  onChange={(event) => createUserForm.setPassword(event.target.value)}
                  minLength={8}
                  required
                />
              </div>
              <div className={`grid gap-2 ${clientControls.roleGridCols} sm:grid-cols-3 xl:grid-cols-4`}>
                {createUserForm.rolesCatalog.map((role) => (
                  <label
                    key={`new-role-${role.code}`}
                    className="flex items-center gap-2 rounded-xl border border-border bg-surface/45 px-3 py-2 text-sm text-fg"
                  >
                    <input
                      type="checkbox"
                      className="size-4 w-4 accent-primary"
                      checked={createUserForm.selectedRoles.includes(role.code)}
                      onChange={() =>
                        createUserForm.setSelectedRoles((prev) => createUserForm.toggleRoleSelection(prev, role.code))
                      }
                    />
                    <span>{decodeHtmlEntities(role.code)}</span>
                  </label>
                ))}
              </div>
              <div>
                <Button type="submit" disabled={createUserForm.isCreating || !clientControls.selectedClientId}>
                  {createUserForm.isCreating ? "Creating…" : "Create user"}
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      </div>

      <div className="space-y-2">
        {userTable.orgUsers.length > 0 ? (
          <p className="text-xs uppercase tracking-[0.16em] text-muted lg:hidden">
            Swipe horizontally to review role assignments and actions
          </p>
        ) : null}
        <Card>
          <CardContent className="p-0">
            {userTable.orgUsers.length === 0 ? (
              <div className="p-6 text-sm text-muted">
                No users found for this client, or you do not have org admin access.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="data-table min-w-[1100px]">
                  <thead>
                    <tr>
                      <th>Name</th>
                      <th>Email</th>
                      <th>User active</th>
                      <th>Org access</th>
                      <th>Roles</th>
                      <th>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {userTable.orgUsers.map((user) => {
                      const key = String(user.id);
                      const editRoles = userTable.roleEditsByUserId[key] ?? user.roles;
                      const saving = !!userTable.savingRolesByUserId[key];
                      return (
                        <tr key={`org-user-${user.id}`}>
                          <td>
                            <div className="font-medium text-fg">{decodeHtmlEntities(user.display_name)}</div>
                          </td>
                          <td className="text-fg-secondary">{decodeHtmlEntities(user.email)}</td>
                          <td>{user.is_active ? "Yes" : "No"}</td>
                          <td>
                            <Badge variant={user.has_active_org_roles ? "success" : "warning"}>
                              {user.has_active_org_roles ? "Active" : "Archived"}
                            </Badge>
                          </td>
                          <td>
                            <div className={`grid gap-2 ${clientControls.roleGridCols} xl:grid-cols-4`}>
                              {createUserForm.rolesCatalog.map((role) => (
                                <label
                                  key={`user-${user.id}-${role.code}`}
                                  className="flex items-center gap-2 rounded-xl border border-border bg-surface/45 px-3 py-2 text-xs text-fg"
                                >
                                  <input
                                    type="checkbox"
                                    className="size-4 w-4 accent-primary"
                                    aria-label={`${decodeHtmlEntities(role.code)} for ${decodeHtmlEntities(user.email)}`}
                                    checked={editRoles.includes(role.code)}
                                    onChange={() =>
                                      userTable.setRoleEditsByUserId((prev) => ({
                                        ...prev,
                                        [key]: createUserForm.toggleRoleSelection(prev[key] ?? user.roles, role.code),
                                      }))
                                    }
                                  />
                                  <span>{decodeHtmlEntities(role.code)}</span>
                                </label>
                              ))}
                            </div>
                          </td>
                          <td>
                            <div className="flex flex-col gap-2">
                              <Button
                                size="sm"
                                variant="secondary"
                                aria-label={`${saving ? "Saving roles" : "Save roles"} for ${decodeHtmlEntities(user.email)}`}
                                onClick={() => userTable.saveUserRoles(user.id)}
                                disabled={saving}
                              >
                                {saving ? "Saving…" : "Save roles"}
                              </Button>
                              <Button
                                size="sm"
                                variant="danger"
                                aria-label={`Archive ${decodeHtmlEntities(user.email)} in client`}
                                onClick={() => userTable.archiveUserInClient(user.id)}
                                disabled={saving || !user.has_active_org_roles}
                              >
                                Archive in client
                              </Button>
                              {user.can_reset_password && resetUserId !== user.id ? (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  aria-label={`Reset password for ${decodeHtmlEntities(user.email)}`}
                                  onClick={() => setResetUserId(user.id)}
                                  disabled={saving}
                                >
                                  Reset password
                                </Button>
                              ) : null}
                              {user.can_reset_password && resetUserId === user.id ? (
                                <ResetPasswordForm
                                  user={user}
                                  resetUserPassword={userTable.resetUserPassword}
                                  onDone={() => setResetUserId(null)}
                                />
                              ) : null}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
