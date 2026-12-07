# Security Model

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](../LICENSE) [![CI](https://github.com/UncleJS/audit_fitsm/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/UncleJS/audit_fitsm/actions/workflows/ci.yml) [![Podman: rootless](https://img.shields.io/badge/Podman-rootless-892CA0?logo=podman)](https://podman.io)

How Audit FitSM authenticates browsers, protects writes, authorizes org roles, limits abuse and handles secrets. Source: `apps/api/src/app-base.ts`, `apps/api/src/routes/auth.ts`, `apps/api/src/session-cookie.ts`, `apps/api/src/rate-limit.ts`, `apps/api/src/config.ts`.

## Table of Contents

- [Sessions](#sessions)
  - [Login](#login)
  - [Refresh and expiry](#refresh-and-expiry)
  - [Logout](#logout)
  - [Password change and reset](#password-change-and-reset)
  - [Request flow](#request-flow)
- [CSRF protection](#csrf-protection)
- [Authorization](#authorization)
  - [Existence oracles](#existence-oracles)
  - [Archived clients and audits](#archived-clients-and-audits)
- [Rate limits](#rate-limits)
- [Validation and errors](#validation-and-errors)
  - [Request limits and strict input](#request-limits-and-strict-input)
  - [Optimistic concurrency](#optimistic-concurrency)
- [API security headers](#api-security-headers)
- [Web Content-Security-Policy](#web-content-security-policy)
- [Safe redirects](#safe-redirects)
- [API docs access](#api-docs-access)
- [Files and exports](#files-and-exports)
  - [Evidence attachments](#evidence-attachments)
- [Network exposure](#network-exposure)
- [Container hardening](#container-hardening)
  - [Image pinning](#image-pinning)
- [Secrets](#secrets)
- [Known trade-offs](#known-trade-offs)

## Sessions

Browser sessions are cookie-only. The cookie `audit_fitsm_session` carries a signed JWT and is set with `HttpOnly`, `SameSite=Strict`, `Path=/` and `Secure` as set by `SESSION_COOKIE_SECURE` (default `auto`: on for an HTTPS request, for `X-Forwarded-Proto=https` only with `TRUST_PROXY=1`, and always when `NODE_ENV` is `production` or `staging`; `1` always, `0` never; any other value fails at boot). It applies to setting and clearing the cookie. Behind a TLS-terminating proxy, set `TRUST_PROXY=1` or `SESSION_COOKIE_SECURE=1`. The web UI never sees or stores the token; it calls the API with `credentials: "include"`. `Authorization: Bearer` headers are not accepted.

[↑ Back to TOC](#table-of-contents)

### Login

`POST /auth/login` verifies the password with argon2id and sets the cookie. The response body is `{ "ok": true, "expiresInSec": <n> }`; no token is returned. The lifetime comes from `JWT_TTL_SEC` (default `900`, minimum `60`).

[↑ Back to TOC](#table-of-contents)

### Refresh and expiry

`POST /auth/refresh` re-issues the cookie for a valid session and returns the same `{ ok, expiresInSec }` shape. The web UI (`apps/web/app/lib/use-session-keepalive.ts`) calls it about every 5 minutes while the tab is visible and the user is active, so idle sessions expire on their own.

[↑ Back to TOC](#table-of-contents)

### Logout

`POST /auth/logout` clears the cookie and increments the user's `token_version`. That ends every session of that user everywhere (other tabs, other devices, copied cookies). It also sends `Clear-Site-Data: "cookies", "storage", "cache"`. The `/logout` page calls it before returning to `/login`.

[↑ Back to TOC](#table-of-contents)

### Password change and reset

- `PUT /me/password` (the Account page) needs the current password. Passwords are 8 to 1024 characters (Unicode code points) and are stored as argon2id hashes, as at account creation. The new password must differ from the current one.
- A wrong current password answers `400 {"error":"Current password is incorrect"}`. An account without a local password is checked against the same dummy argon2id hash login uses, so it answers the same, in about the same time. Each attempt is counted up front in the login buckets for the account's email (per email and source, and across all sources), so someone holding a stolen session gets no more guesses than the login form gives, and those guesses also count against signing in from that source. A correct current password refunds the attempt.
- The change increments `token_version`, which ends every other session of the account (other browsers, copied cookies). The session that made the change is kept: it gets a new cookie with the new token version and its original `authTime`, so its absolute lifetime does not grow. This is safe because the caller just proved the current password, and it avoids an extra sign-in (and an extra login attempt) right after a change. A token without `authTime` is not renewed; its cookie is cleared. The update is conditional on the token version and the verified hash, so a concurrent logout, role change or reset wins and the change returns `409`.
- `PUT /me/profile` (the Account page) changes only the caller's own `display_name`. It needs a session and the CSRF header, and writes `[security] <ISO 8601> profile_updated actor=<userId>` (never the name). Session claims are re-read from `users` on every request, so no cookie has to be reissued and other sessions of the account show the new name at once.
- `PUT /orgs/:orgId/users/:userId/password` lets an admin set a new temporary password, and ends every session of the target. A system admin may reset anyone except system administrators (including other system admins) and themselves. An org admin may reset a user only if the user has an active role in that org (an archived membership is not enough), is not a system administrator, and has no active role in an org where the caller is not org admin. A user outside the org (or missing) gets `404`, the same as the roles `PUT`. Every other denial gives a caller who is not a system admin the same `403 {"error":"You cannot reset this user's password"}`, so the answer does not reveal whether the target is a system administrator or has roles in another client; the precise reason goes to the `[security]` log. The target account must be active and sign in with a local password, otherwise `409`. Self-service always goes through `PUT /me/password`, so the current password is needed.
- The reset checks the caller against the database, not only the session: the caller's `token_version` must still match the session's (otherwise `409`) and the caller's current memberships must still make it org admin of the org. All checks run once without locks before the new password is hashed, so a denied request costs no argon2id hash, and again inside the write transaction after locking the caller and target user rows in id order and then their memberships. A caller who loses org admin (or is signed out) while the request runs therefore cannot finish the reset.
- `GET /orgs/:orgId/users` returns `can_reset_password` per user under the same rule and account checks, so the UI offers the reset only where it can succeed.
- Login validates the password with the same measure as every path that sets one (1 to 1024 Unicode code points), so any password that can be set can also be used to sign in.
- `users.password_changed_UTC` (UTC, `UTC_TIMESTAMP(3)`) and `users.password_changed_by` record the last change and who made it (migration `0020`). `GET /me` returns it as `passwordChangedAt`. The bootstrap script also sets `password_changed_UTC` when it (re)hashes the admin password, with `password_changed_by` `NULL`. Until migration `0020` has run, `GET /me` returns `passwordChangedAt: null` and changes and resets still work without recording the time; `PUT /me/password` answers `503` if the older `token_version` migration is missing, because it could not end the other sessions.
- Known limitation: if the web UI's background session refresh is in flight with the old cookie while the password is changed, that refresh is answered `401` and the tab is signed out; the user signs in again with the new password.
- Both endpoints write one log line per event to the API's stdout, in UTC: `[security] <ISO 8601> profile_updated|password_changed|password_change_failed|password_change_rate_limited|password_reset|password_reset_denied` with user IDs, the org and the status. Passwords, hashes and emails are never logged.

[↑ Back to TOC](#table-of-contents)

### Request flow

```mermaid
sequenceDiagram
  autonumber
  participant B as Browser (web UI :1260)
  participant A as API :1261
  participant D as MariaDB (pod-internal)
  B->>A: POST /auth/login + x-audit-fitsm: 1
  A->>D: load user, verify argon2id hash
  A-->>B: Set-Cookie audit_fitsm_session (HttpOnly, SameSite=Strict) and {ok, expiresInSec}
  B->>A: GET /me (cookie)
  A->>D: check token_version, load org roles
  A-->>B: 200 user and roles
  loop about every 5 min while active
    B->>A: POST /auth/refresh + x-audit-fitsm: 1
    A-->>B: new cookie and {ok, expiresInSec}
  end
  B->>A: POST /auth/logout + x-audit-fitsm: 1
  A->>D: token_version = token_version + 1
  A-->>B: cookie cleared, all sessions of the user revoked
```

[↑ Back to TOC](#table-of-contents)

## CSRF protection

Every request that is not `GET`, `HEAD` or `OPTIONS` must carry the header `x-audit-fitsm: 1`, including login, refresh and logout. Requests without it get `403`. A cross-site form or image cannot set a custom header, and `SameSite=Strict` keeps the cookie off cross-site requests. CORS allows only the origins in `CORS_ALLOWED_ORIGINS` (default `http://127.0.0.1:1260,http://localhost:1260`).

[↑ Back to TOC](#table-of-contents)

## Authorization

Each request checks the JWT's token version against `users.token_version`, then loads the org roles from `org_user_roles`, so a stale token cannot keep an old role list. Role changes, password resets and logout increment the token version.

- Non-system-admin users belong to one client (org); cross-client assignment returns `409`.
- The `system_admin` role cannot be assigned through org endpoints, and an org admin cannot reset or demote a system admin.
- Admin password resets follow the rule in [Password change and reset](#password-change-and-reset); no one can reset a system administrator's password through the API.
- Completed audits are read-only for roles below lead auditor.
- Roles held in an archived client are dropped when the roles are loaded (session check, login, `/me`), except `system_admin`, so archiving a client cannot lock out the system administrators.

[↑ Back to TOC](#table-of-contents)

### Existence oracles

A caller with no role in the org that owns an audit, assessment or export gets `404`, exactly as for a missing record. The user endpoints work the same way: the roles `PUT` and the admin password reset answer `404 {"error":"Not found"}` both for a missing user and for a user without a membership in that org, so they cannot be used to probe user IDs. `POST /orgs/:orgId/users` answers the same `409` for every account that cannot be added, so it does not reveal whether an email is registered elsewhere.

Archived audits and audits of an archived client answer `404` to every role, the same as a missing audit. Restoring an audit looks up the archived row, but a caller with no role in its client still gets `404`. Copying an audit (`copyFromAuditId`) answers the same `404 {"error":"Source audit not found"}` for a missing source and for an audit of any other client, archived or not, so it cannot be used to probe audit IDs either.

[↑ Back to TOC](#table-of-contents)

### Archived clients and audits

Archiving sets `archived_UTC` and keeps every row, so a restore brings everything back as it was.

- **Audits.** `POST /audits/:auditId/archive` and `/restore` need lead auditor (or org admin, or system admin) in the audit's client. An archived audit is gone from the audit list, the workspace, notes, history, exports and trends, and every write to it returns `404`. Its status is kept. Lead auditors list archived audits with `GET /orgs/:orgId/audits?archived=1` and restore from there. Archive, restore and name/date edits are recorded in the audit's activity log (`audit_archived`, `audit_restored`, `audit_updated`).
- **Clients.** Rename (`PUT /clients/:orgId`), archive and restore are system-admin only. An archived client's audits become unreachable through every route, its users keep their accounts but lose the roles they hold through it, and its org-scoped routes return `404`. Restoring the client gives the roles and audits back. Only a system admin lists archived clients (`GET /clients?archived=1`).
- **Why rename is system-admin only.** Client names are unique among active clients, so a rename onto a taken name returns `409`. If org admins could rename their own client, that `409` would tell them which names other tenants use. Clients are also created only by system admins, and their names appear in reports.
- **Copying an audit.** `POST /orgs/:orgId/audits` with `copyFromAuditId` needs lead auditor (or org admin, or system admin) in the target client, the same as a plain create. The source must be an audit of that same client; it may be completed or archived. A missing source, or one in another client (archived or not), returns the same `404 {"error":"Source audit not found"}`, so audit IDs of other clients cannot be probed, even by a system admin. Its conclusion, notes, history, activity and PDF exports are not copied. The copy writes a `[security] <ISO 8601> audit_copied` line with the actor, the client, the source and the new audit ID, and an `audit_copied` event in the new audit's activity log. That event stores only the source audit ID, never its name: the activity log is visible to every role of the new audit, while an archived source is hidden from viewers and auditors. The client check runs before any lock is taken, so another client's audit row is never locked.
- **Races.** Every audit write locks the audit row and takes a shared lock on its client row. A copy takes a shared lock on the source audit row, then on the client row (the same order), so the source cannot be edited, archived, restored or change status while it is copied. The copy reads the source's rows with plain (non-locking, MVCC) reads after that lock, inserts the same default rows as a plain create, and overlays the copied values by primary key. It takes no shared, gap or next-key lock on the audit_* tables, so it cannot block or deadlock audit creation in other clients. A plain create runs exactly the same statements as before. Client archive takes an exclusive lock on the client row, so it waits for writes in flight, and a write that starts after it sees the archived client and returns `404`.
- **Moving members out of an archived client.** Memberships in an archived client still count for the one-client rule, so a restore can never leave a user in two clients. Its members therefore cannot be added to another client (`409`) until their roles there are cleared. For that, and only that, a system admin may still call `GET /orgs/:orgId/users` and `PUT /orgs/:orgId/users/:userId/roles` with an empty `roles` array on the archived client. Any other request on an archived client, including a non-empty roles `PUT` or a password reset, returns `404` even for a system admin. Other callers hold no role in an archived client and get `403`. Each clear writes a `[security] <ISO 8601> archived_client_roles_cleared` line with the actor, the target user, the client and the number of roles cleared.
- **Name clashes.** A restore onto a name that an active client or audit now uses returns `409`; rename the other one first.
- **Security log.** Client rename, archive and restore write `[security] <ISO 8601> client_renamed|client_archived|client_restored` lines with the actor's user ID and the client ID.

[↑ Back to TOC](#table-of-contents)

## Rate limits

- Global, per `RATE_LIMIT_WINDOW_MS` (default `60000`), applied to every route:
  - per client source, method and matched route template: `RATE_LIMIT_MAX` requests (default `300`);
  - per client source across all routes: `RATE_LIMIT_IP_MAX` requests (default `1200`).
  - The client source is the IPv4 address or the IPv6 /64, the same unit the login limits use. The per-route bucket is keyed on Elysia's matched route template (for example `/audits/:auditId`), and all unmatched paths share one `<unmatched>` bucket per client source and method, so junk URLs cannot create buckets.
  - Hook order: the IP-wide limit runs in `onRequest`, before body, size and CSRF checks. The per-route limit runs after routing and before the session lookup. 404s and parse failures are counted, so a flood of unknown URLs can get `429` instead of `404`.
- Login, per `LOGIN_RATE_LIMIT_WINDOW_MS` (default 15 minutes):
  - per client IP: `LOGIN_RATE_LIMIT_IP_MAX` attempts (default `30`), counting every attempt;
  - per email address and client IP: `LOGIN_RATE_LIMIT_MAX` failed attempts (default `10`);
  - per email address across all IPs: `LOGIN_RATE_LIMIT_EMAIL_GLOBAL_MAX` failed attempts (default `100`), as a brute-force backstop.
  - Emails are trimmed and lowercased for these keys. A successful login clears the email-and-IP bucket and does not count against the global email cap, so failing against someone else's email from one address cannot lock that user out from other addresses.
  - A successful login stores the client source (IPv4 address, or IPv6 /64) as trusted for that user for `LOGIN_TRUSTED_SOURCE_RETENTION_DAYS` (default `90`). The source is HMAC-hashed first. Trusted sources are not blocked by the global per-email backstop, so an attacker rotating IPs cannot lock the owner out; they still face the per-IP and per-(email, IP) limits. Untrusted sources stay blocked.
  - Wrong current passwords on `PUT /me/password` count in the same per-email buckets as failed logins (not in the per-IP login bucket, which only `POST /auth/login` uses).
  - The login buckets count IPv6 clients per /64 prefix (IPv4 per address), the same unit trust is granted on, so rotating addresses inside a /64 does not give fresh login buckets.
- Evidence attachments, per user: uploads and removals share `EVIDENCE_UPLOAD_LIMIT` (default `30`) per `EVIDENCE_UPLOAD_WINDOW_SEC` (default `300`), checked before the upload body is read. At most `EVIDENCE_MAX_IN_FLIGHT_PER_USER` (default `2`) uploads per user and `EVIDENCE_MAX_IN_FLIGHT_TOTAL` (default `4`) in total stream at once (in memory, per instance). The slot is claimed synchronously, before the handler's first `await`, so parallel requests cannot overshoot either cap; past it the upload gets `429` at once.
- Storage: the login buckets, the per-user PDF export buckets and the attachment buckets are kept in MariaDB (`rate_limit_buckets`, `login_trusted_sources`; migration `0018`). Keys are stored only as HMAC-SHA256 hashes keyed with `JWT_SECRET`. They persist across API restarts and are shared between instances. A database error fails closed (the request is not allowed through). Expired rows are purged every `RATE_LIMIT_PURGE_INTERVAL_SEC` (default `300`). Rotating `JWT_SECRET` resets all buckets and trusted sources. The global per-request limiter above stays in memory, per instance.
- Exceeding a limit returns `429`.
- `X-Forwarded-For` is used only when `TRUST_PROXY=1`, and then only its rightmost hop (the one the trusted proxy added).

[↑ Back to TOC](#table-of-contents)

## Validation and errors

Request bodies are validated with zod. Invalid payloads return `400`, duplicate keys and races return `409`, and any unhandled error returns a generic `500 {"error":"Internal server error"}`. Details are logged server-side (in UTC) and never sent to the client.

### Request limits and strict input

- Bodies are capped at `MAX_REQUEST_BODY_BYTES` (default 5 MiB); larger bodies get `413`. The evidence upload route is the one exception: its raw body is streamed to disk and capped at `EVIDENCE_MAX_FILE_BYTES` (default 20 MiB), both on the declared `Content-Length` and while streaming a chunked body.
- These checks are the app's own. Bun's native `maxRequestBodySize` is a backstop set just above the largest accepted body (`EVIDENCE_MAX_FILE_BYTES` + 1 MiB); a larger declared length gets Bun's own `413`. Bun 1.2.22 crashed (segfault) on the request after that native `413`, so the API runs on Bun 1.4.5, which does not; the adversarial suite sends such lengths, including 20-digit ones, and checks that the API still answers a request on a new connection after each.
- An evidence upload without a session cookie gets `401` in `onRequest`, before any of its body is read, so only signed-in users get the larger upload cap. Bun 1.4.5 applies backpressure to a request body nobody reads: with the handler blocked on the database for 3 s, a client streaming 64 MiB got only about 6 MiB into the socket and the API's RSS grew by under 3 MiB while it waited. An anonymous upload streaming 64 MiB was cut off with `401` after about 2 MiB, with no RSS growth. An upload that stalls mid-body is closed by the server after about 30 s, which frees its slot.
- Path IDs must be positive safe integers; anything else is a `400`.
- Unknown reference values in a write return `400` and nothing is written.

### Optimistic concurrency

Assessments, detail responses and the conclusion each have an integer `row_version` (migration `0019`), bumped in the same statement as every update. Clients send `baseVersion` (`null` means no row yet; omitted means last write wins). Responses carry `version`, and a `409` conflict carries `currentVersion`. The older `baseUpdatedUTC` / `currentUpdatedUTC` stamp pair was removed on 2026-12-07: it compared milliseconds, so two commits in the same millisecond could look equal. A request that still sends `baseUpdatedUTC` gets `400` instead of falling back to last write wins. See [api-surface.md](api-surface.md).

[↑ Back to TOC](#table-of-contents)

## API security headers

`applySecurityHeaders` in `apps/api/src/app-base.ts` runs for every response: normal handlers, error responses and early returns (`OPTIONS`, `429`, `413`, `403`), which skip the normal after-handle hook and so get the headers up front. It sets:

- `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: same-origin`, `X-Permitted-Cross-Domain-Policies: none`;
- `Cross-Origin-Resource-Policy: same-origin` and `Cross-Origin-Opener-Policy: same-origin`;
- `Cache-Control: no-store` on every path except `/health`, unless a handler already set its own value (exports set `no-store` explicitly);
- `Clear-Site-Data: "cookies", "storage", "cache"` on `POST /auth/logout`.

[↑ Back to TOC](#table-of-contents)

## Web Content-Security-Policy

`apps/web/middleware.ts` sets a per-request CSP on page responses using `buildCsp` from `apps/web/app/lib/csp.ts`:

- `script-src 'self' 'nonce-<random>' 'sha256-<theme script>' 'strict-dynamic'`: a fresh 16-byte nonce per request, passed to Next.js through the `x-nonce` request header. The inline theme script that applies the saved theme before first paint is allowed by its SHA-256 hash, computed from the same constant the layout renders.
- `'unsafe-eval'` is added to `script-src` only when `NODE_ENV=development`, together with a `ws:`/`wss:` `connect-src` entry for hot reload.
- Styles in production: `style-src 'self' 'nonce-<random>'`, `style-src-elem 'self' 'nonce-<random>'` and `style-src-attr 'unsafe-inline'`. Radix Dialog's injected `<style>` gets the nonce through `__webpack_nonce__` (`apps/web/app/components/layout/csp-nonce.tsx`). Dev keeps `'unsafe-inline'` for `<style>` elements, because hot reload and the dev overlay inject styles without a nonce. Older browsers without `-elem`/`-attr` fall back to `style-src` and block `style=""` attributes.
- `connect-src 'self'` plus the API origin: `NEXT_PUBLIC_API_URL` when set, otherwise `<scheme>://<Host>:1261`, but only when the `Host` header names a host in `WEB_ALLOWED_HOSTS`; any other host gets `connect-src 'self'` only. `NEXT_PUBLIC_API_URL` always wins. `WEB_ALLOWED_HOSTS` is server-only: comma-separated hostnames, case-insensitive, no ports, IPv6 with or without brackets (default `127.0.0.1,localhost`). It is read at runtime, so restart the web server after changing it. `X-Forwarded-Proto` only picks `http` or `https` for an allowed host. A production server without `NEXT_PUBLIC_API_URL` logs a one-time warning. The hostname must be a plain DNS name or IP literal, so request headers cannot inject CSP syntax.
- `default-src 'self'`, `img-src 'self' data: blob:`, `font-src 'self' data:`, `object-src 'none'`, `base-uri 'none'`, `frame-ancestors 'none'`, `form-action 'self'`.

Static assets and prefetch requests are skipped by the middleware matcher.
[↑ Back to TOC](#table-of-contents)

## Safe redirects

The login page's `?next=` target goes through `safeNextPath` (`apps/web/app/lib/redirect.ts`). It accepts only a same-site path that starts with exactly one `/`, and otherwise falls back to `/`:

- rejects protocol-relative (`//host`), backslash (`/\host`) and absolute URLs, and control characters;
- rejects dot-segment tricks that collapse to `//host` after parsing (the normalized output is re-validated, and must be a fixed point);
- rejects `/login` and `/logout` in any case, with trailing slashes or percent-encoding, to avoid loops and accidental sign-outs.
[↑ Back to TOC](#table-of-contents)

## API docs access

`/docs` and `/openapi.json` are public only when `NODE_ENV` is `development` or `test`. Otherwise (including the local Quadlet runtime, which does not set `NODE_ENV`) they need a valid session: sign in through the web UI at `http://127.0.0.1:1260` first.

[↑ Back to TOC](#table-of-contents)

## Files and exports

PDF downloads resolve `file_path` under `EXPORTS_DIR` and reject `..`. CSV cells that look like spreadsheet formulas are prefixed with a quote. CSV exports accept `bom=0|1` (default `0`); `1` prepends a UTF-8 BOM for Excel, and any other value returns `400`. The BOM sits before the header row, outside every cell.

PDF generation is rate limited per user: `PDF_EXPORT_LIMIT` exports (default `5`) per `PDF_EXPORT_WINDOW_SEC` (default `300`), then `429` with `retry-after`. After each export only the newest `PDF_EXPORT_KEEP` PDFs per audit (default `10`, minimum `1`) are kept; older rows are archived and their files deleted.

### Evidence attachments

Evidence files are user-supplied and served back to other users, so they are handled as hostile:

- Storage: the `audit-fitsm-evidence` named volume at `EVIDENCE_DIR` (`/workspace/data/evidence`), laid out as `<org_id>/<audit_id>/<storage_key>`. The path is built only from numeric IDs and a server-generated UUID and checked by `resolveStoredPath`; the database has no path column and the user's file name never reaches the file system. Files are created with mode `0600`.
- Upload: the route bypasses body parsing. The body streams to `.tmp/<uuid>.part` (exclusive create) while being counted and hashed (SHA-256); more than `EVIDENCE_MAX_FILE_BYTES` stops the read and returns `413`, and the partial file is deleted. Before streaming, the evidence volume must keep its floor free after the file (statfs), else `507`. Free space counts as taken for every other upload in flight (`EVIDENCE_MAX_FILE_BYTES` each), and the floor is the larger of `EVIDENCE_MIN_FREE_BYTES` (default 1 GiB) and `EVIDENCE_MIN_FREE_PERCENT` (default 5 %) of the volume.
- Type: decided from the bytes only (PDF, PNG, JPEG, UTF-8 text). HTML, SVG and XML markers in the first 1 KiB, a ZIP end-of-central-directory record in the last 64 KiB, and binary control bytes in text are refused with `415`. The part after the last dot counts as an extension only when it is a known extension of an accepted type (`pdf`, `png`, `jpg`, `jpeg`, `txt`, `text`, `log`). A known extension of a different type is refused with `415`; any other suffix stays part of the name and the canonical extension is appended (`Scan 2026.01.15` → `Scan 2026.01.15.pdf`).
- Commit: one transaction locks the audit row (`FOR UPDATE`), then the client row (`FOR UPDATE`), re-checks the assessment, audit and client, checks the duplicate and the quotas (`EVIDENCE_MAX_PER_ASSESSMENT` files per assessment, `EVIDENCE_AUDIT_QUOTA_BYTES` per audit, `EVIDENCE_ORG_QUOTA_BYTES` per client, default 5 GiB; each `409`), inserts the row and both events, then renames the file into place and fsyncs its directory before the commit. The client row lock serialises uploads across all audits of one client, so a race for the last quota bytes has exactly one winner (the adversarial suite forces the overlap with two half-sent chunked uploads).
- Lock order: every writer that locks both takes the audit row first, then the client row. Client rename, archive and restore lock only the client row; nothing locks a client row and then an audit row. Audit writes take the client row in share mode, uploads take it exclusively and directly (never upgraded from a share lock). So no cycle can form; InnoDB deadlock detection remains the backstop.
- Commit failure: when the transaction fails after the rename, the moved file is deleted only after a lookup by `storage_key` confirms no row exists. If the COMMIT reached the database but its acknowledgement was lost, the row exists and the file is kept; if the lookup itself fails, the file is kept and the sweeper reports it.
- Download: one query checks the attachment, its assessment, audit and client and the caller's membership; every failure, including a file missing on disk, returns the same `404`. Responses carry `Content-Disposition: attachment` (ASCII `filename` and RFC 8187 `filename*`), `nosniff`, `no-store` and `Content-Security-Policy: default-src 'none'; sandbox`, so a browser that renders the file anyway runs nothing.
- Removal and archive: removing archives the row and deletes the file after the commit (then fsyncs the directory and sets `file_deleted_UTC`). Archiving an assessment, audit or client deletes no files.
- Sweeper: every `RATE_LIMIT_PURGE_INTERVAL_SEC` the API deletes only (a) `.tmp/*.part` files older than one hour and (b) stored files older than one hour whose row exists with `archived_UTC` set and `file_deleted_UTC` empty, and then sets `file_deleted_UTC`. A stored file with no row is never deleted: after a database restore the volume can hold files newer than the restored rows. Such files are logged as orphans (count and key prefixes). If the attachments table is empty the stored files are not looked at, and if it cannot be read the sweep stops.
- Backup and restore: `scripts/backup-db.sh` covers the database only. The files need the `audit-fitsm-evidence` volume too: `scripts/backup-evidence.sh` and `scripts/restore-evidence.sh` export and import it with `podman volume export` / `import` while the pod is stopped. Restore both from the same point in time.
- Logs: `attachment_rejected` (with a `reason`), `attachment_added` and `attachment_removed` security log lines carry IDs only, never file names or content.
- Virus scanning is not done yet: every row has `scan_status='not_scanned'`.

[↑ Back to TOC](#table-of-contents)

## Network exposure

Only the web (`127.0.0.1:1260`) and API (`127.0.0.1:1261`) ports are published, on loopback. phpMyAdmin (`127.0.0.1:1263`) is published only when installed with `scripts/install.sh --with-phpmyadmin`, and has no stored credentials. MariaDB is never published; containers in the pod reach it on `127.0.0.1:3306`.

[↑ Back to TOC](#table-of-contents)

## Container hardening

The dev (`quadlet/audit-fitsm-dev.container`), DB (`quadlet/audit-fitsm-db.container`) and phpMyAdmin (`quadlet/audit-fitsm-phpmyadmin.container`) units set `NoNewPrivileges=true` and `DropCapability=ALL`. The MariaDB unit adds back only `CHOWN SETUID SETGID DAC_OVERRIDE FOWNER`, which its entrypoint needs to chown the data directory and drop to the `mysql` user. The phpMyAdmin unit adds back only `CHOWN`, `DAC_OVERRIDE`, `SETUID`, `SETGID` and `NET_BIND_SERVICE`. The app runs as a non-root user inside rootless Podman.

### Image pinning

All third-party images are pinned by multi-arch index digest (`name:tag@sha256:...`) in the `Containerfile`, the Quadlet units and `scripts/common.sh`. To bump one, run `skopeo inspect --raw docker://<image>:<tag> | sha256sum`, check that the `mediaType` is an image index, then update all three places.

[↑ Back to TOC](#table-of-contents)

## Secrets

`scripts/install.sh` creates these Podman secrets with random values if they are missing; the Quadlet units inject them as environment variables:

| Secret | Injected as |
|--------|-------------|
| `audit-fitsm-db-password` | `MARIADB_PASSWORD` (db), `DB_PASSWORD` (dev) |
| `audit-fitsm-db-root-password` | `MARIADB_ROOT_PASSWORD` (db) |
| `audit-fitsm-jwt-secret` | `JWT_SECRET` (dev) |

The API refuses to start without `JWT_SECRET` and `DB_PASSWORD`, and rejects the old placeholder values. CI (`scripts/ci-strict.sh`) creates its own random `audit-fitsm-ci-*` secrets per run. `scripts/check-secrets.sh` fails the build on committed keys or hard-coded secret values. `.env.example` documents the variables only and holds no secrets.

[↑ Back to TOC](#table-of-contents)

## Known trade-offs

- The per-email login lockout is limited to untrusted sources: an attacker can still exhaust the failed-attempt buckets for an email from sources that user has never signed in from, which blocks only those sources. A user who has signed in within `LOGIN_TRUSTED_SOURCE_RETENTION_DAYS` from the same source (IPv4 address or IPv6 /64) is not blocked by the global per-email backstop.
- The general per-request rate limiter is held in memory, per API instance; it resets on restart. Login and PDF export buckets are in MariaDB (see [Rate limits](#rate-limits)).
- Behind a reverse proxy, set `NEXT_PUBLIC_API_URL`. Otherwise the CSP `connect-src` is derived from the `Host` header only for hosts in `WEB_ALLOWED_HOSTS`, and other hosts get `'self'` only, so the browser cannot reach the API.
- `style-src-attr` allows `'unsafe-inline'` in production, and dev also allows it for `<style>` elements (see [Web Content-Security-Policy](#web-content-security-policy)).
- The workspace lists are not virtualized: the FitSM-6 catalog is fixed at 21 processes and 82 requirements per audit, panels collapse and activity is capped at 100 events. Virtualizing would break find-in-page, jump navigation and focus during autosave.
- The footer "Source" link points to `NEXT_PUBLIC_SOURCE_URL` (default `https://github.com/UncleJS/audit_fitsm`, `http(s)` only), for AGPL-3.0 section 13.

[↑ Back to TOC](#table-of-contents)

---

© 2026 UncleJS — Licensed under [AGPL-3.0-or-later](https://www.gnu.org/licenses/agpl-3.0.txt)
