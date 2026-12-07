// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

"use client";

import { KeyRound, RotateCw, UserRound } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import PageSection from "../../components/layout/page-section";
import PageShell from "../../components/layout/page-shell";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import {
  apiErrorMessage,
  apiFetch,
  ensureSession,
  type MeResponse,
  NETWORK_ERROR_MESSAGE,
  redirectToLogin,
  updateOwnProfile,
} from "../../lib/api";
import { formatLocalTimestamp } from "../../lib/date-format";
import { changePasswordError, MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from "../../lib/password-policy";
import { decodeHtmlEntities } from "../../lib/text-format";

type ClientRow = { id: number; name: string };
type Notice = { text: string; variant: "success" | "error" };

export default function AccountPage() {
  const [me, setMe] = useState<MeResponse | null>(null);
  const [clientNames, setClientNames] = useState<Record<string, string>>({});
  const [bootError, setBootError] = useState("");
  const [loading, setLoading] = useState(true);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [displayName, setDisplayName] = useState("");
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileNotice, setProfileNotice] = useState<Notice | null>(null);

  const load = async () => {
    setBootError("");
    setLoading(true);
    try {
      const session = await ensureSession();
      if (!session) {
        redirectToLogin();
        return;
      }
      setMe(session);
      setDisplayName(decodeHtmlEntities(session.name));
      // Client names are a nicety; the roles still show (by client ID) when the list cannot be loaded.
      const res = await apiFetch("/clients").catch(() => null);
      if (res?.ok) {
        const rows = (await res.json()) as ClientRow[];
        setClientNames(Object.fromEntries(rows.map((row) => [String(row.id), decodeHtmlEntities(row.name)])));
      }
    } catch {
      setBootError(`Your account could not be loaded. ${NETWORK_ERROR_MESSAGE}`);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const saveProfile = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setProfileNotice(null);
    const trimmed = displayName.trim();
    if ([...trimmed].length < 2 || [...trimmed].length > 191) {
      setProfileNotice({ text: "The display name must be 2 to 191 characters.", variant: "error" });
      return;
    }
    setSavingProfile(true);
    try {
      const result = await updateOwnProfile(trimmed);
      if (!result.ok) {
        setProfileNotice({ text: result.message, variant: "error" });
        return;
      }
      setProfileNotice({ text: "Display name saved.", variant: "success" });
      setDisplayName(decodeHtmlEntities(result.displayName));
      setMe((current) => (current ? { ...current, name: result.displayName } : current));
      // /me reads the name from the database, so a reload shows the stored value everywhere this page uses it.
      const session = await ensureSession().catch(() => null);
      if (session) {
        setMe(session);
        setDisplayName(decodeHtmlEntities(session.name));
      }
    } finally {
      setSavingProfile(false);
    }
  };

  const changePassword = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setNotice(null);
    const problem = changePasswordError(currentPassword, newPassword, confirmPassword);
    if (problem) {
      setNotice({ text: problem, variant: "error" });
      return;
    }

    setSubmitting(true);
    try {
      let res: Response;
      try {
        res = await apiFetch("/me/password", {
          method: "PUT",
          body: JSON.stringify({ currentPassword, newPassword }),
        });
      } catch {
        setNotice({ text: `Password change failed. ${NETWORK_ERROR_MESSAGE}`, variant: "error" });
        return;
      }
      if (res.status === 401) return; // apiFetch is already sending the browser to the sign-in page.
      if (!res.ok) {
        const fallback =
          res.status === 429
            ? "Too many attempts with a wrong current password. Wait a while and try again."
            : "Password change failed.";
        setNotice({ text: await apiErrorMessage(res, fallback), variant: "error" });
        return;
      }
      const body = (await res.json().catch(() => ({}))) as { sessionKept?: boolean };
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      if (body.sessionKept === false) {
        redirectToLogin();
        return;
      }
      setNotice({
        text: "Password changed. You were signed out everywhere else; this browser stays signed in.",
        variant: "success",
      });
      const session = await ensureSession().catch(() => null);
      if (session) setMe(session);
    } finally {
      setSubmitting(false);
    }
  };

  if (loading || bootError || !me) {
    return (
      <PageShell>
        <PageSection headingLevel={1} title="Account" eyebrow="Account" description="Your profile and password.">
          {bootError ? (
            <>
              <p role="alert" className="text-sm text-danger-fg">
                {bootError}
              </p>
              <Button variant="secondary" onClick={() => void load()}>
                <RotateCw className="size-4" /> Retry
              </Button>
            </>
          ) : (
            <p className="text-sm text-muted">Loading your account…</p>
          )}
        </PageSection>
      </PageShell>
    );
  }

  const roleEntries = Object.entries(me.orgRoles).filter(([, roles]) => roles.length > 0);
  const toneOf = (value: Notice | null) =>
    value?.variant === "success"
      ? "border-success/25 bg-success/10 text-success-fg"
      : "border-danger/25 bg-danger/10 text-danger-fg";
  const noticeTone = toneOf(notice);
  const profileNoticeTone = toneOf(profileNotice);

  return (
    <PageShell>
      <PageSection headingLevel={1} title="Account" eyebrow="Account" description="Your profile and password.">
        <dl className="grid gap-4 text-sm sm:grid-cols-[minmax(0,200px)_1fr]">
          <dt className="font-medium text-fg-secondary">Email</dt>
          <dd className="text-fg">{decodeHtmlEntities(me.email)}</dd>
          <dt className="font-medium text-fg-secondary">Display name</dt>
          <dd className="text-fg">{decodeHtmlEntities(me.name)}</dd>
          <dt className="font-medium text-fg-secondary">Roles</dt>
          <dd className="space-y-2 text-fg">
            {roleEntries.length === 0 ? <span className="text-muted">No roles</span> : null}
            {roleEntries.map(([orgId, roles]) => (
              <div key={`org-${orgId}`} className="flex flex-wrap items-center gap-2">
                <span className="text-fg-secondary">{clientNames[orgId] ?? `Client ${orgId}`}:</span>
                {roles.map((role) => (
                  <Badge key={`${orgId}-${role}`} variant="info">
                    {role}
                  </Badge>
                ))}
              </div>
            ))}
          </dd>
          <dt className="font-medium text-fg-secondary">Password last changed</dt>
          <dd className="text-fg">{me.passwordChangedAt ? formatLocalTimestamp(me.passwordChangedAt) : "Never"}</dd>
          <dt className="font-medium text-fg-secondary">Session ends at the latest</dt>
          <dd className="text-fg">{formatLocalTimestamp(me.sessionMaxExpiresAt)}</dd>
        </dl>
      </PageSection>

      <PageSection
        title="Profile"
        description="The name other people see in audits and user lists."
        action={
          <span className="flex size-10 items-center justify-center rounded-2xl border border-primary/30 bg-primary/10 text-accent">
            <UserRound className="size-5" />
          </span>
        }
      >
        <form onSubmit={saveProfile} className="grid max-w-md gap-4" noValidate>
          <div className="grid gap-2">
            <label htmlFor="display-name" className="text-sm font-medium text-fg-secondary">
              Display name
            </label>
            <input
              id="display-name"
              type="text"
              autoComplete="name"
              value={displayName}
              onChange={(event) => setDisplayName(event.target.value)}
              required
            />
          </div>
          <div>
            <Button type="submit" disabled={savingProfile}>
              {savingProfile ? "Saving…" : "Save"}
            </Button>
          </div>
        </form>
        <div role="status" aria-live="polite">
          {profileNotice ? (
            <div
              role={profileNotice.variant === "error" ? "alert" : undefined}
              className={`max-w-md rounded-2xl border px-4 py-3 text-sm ${profileNoticeTone}`}
            >
              {profileNotice.text}
            </div>
          ) : null}
        </div>
      </PageSection>

      <PageSection
        title="Change password"
        description={`Use ${MIN_PASSWORD_LENGTH} to ${MAX_PASSWORD_LENGTH} characters. Changing your password signs you out on every other device and browser.`}
        action={
          <span className="flex size-10 items-center justify-center rounded-2xl border border-primary/30 bg-primary/10 text-accent">
            <KeyRound className="size-5" />
          </span>
        }
      >
        <form onSubmit={changePassword} className="grid max-w-md gap-4" noValidate>
          {/* Lets password managers attach the new password to this account. */}
          <input type="text" name="username" autoComplete="username" value={me.email} readOnly hidden />
          <div className="grid gap-2">
            <label htmlFor="current-password" className="text-sm font-medium text-fg-secondary">
              Current password
            </label>
            <input
              id="current-password"
              type="password"
              autoComplete="current-password"
              value={currentPassword}
              onChange={(event) => setCurrentPassword(event.target.value)}
              required
            />
          </div>
          <div className="grid gap-2">
            <label htmlFor="new-password" className="text-sm font-medium text-fg-secondary">
              New password
            </label>
            <input
              id="new-password"
              type="password"
              autoComplete="new-password"
              value={newPassword}
              onChange={(event) => setNewPassword(event.target.value)}
              minLength={MIN_PASSWORD_LENGTH}
              required
            />
          </div>
          <div className="grid gap-2">
            <label htmlFor="confirm-password" className="text-sm font-medium text-fg-secondary">
              Confirm new password
            </label>
            <input
              id="confirm-password"
              type="password"
              autoComplete="new-password"
              value={confirmPassword}
              onChange={(event) => setConfirmPassword(event.target.value)}
              minLength={MIN_PASSWORD_LENGTH}
              required
            />
          </div>
          <div>
            <Button type="submit" disabled={submitting}>
              {submitting ? "Changing…" : "Change password"}
            </Button>
          </div>
        </form>
        <div role="status" aria-live="polite">
          {notice ? (
            <div
              role={notice.variant === "error" ? "alert" : undefined}
              className={`max-w-md rounded-2xl border px-4 py-3 text-sm ${noticeTone}`}
            >
              {notice.text}
            </div>
          ) : null}
        </div>
      </PageSection>
    </PageShell>
  );
}
