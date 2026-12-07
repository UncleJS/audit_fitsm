# API Surface

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](../LICENSE) [![CI](https://github.com/UncleJS/audit_fitsm/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/UncleJS/audit_fitsm/actions/workflows/ci.yml) [![Spec: OpenAPI](https://img.shields.io/badge/spec-OpenAPI-6BA539?logo=openapiinitiative)](../apps/api/openapi/openapi.json) [![API: Elysia](https://img.shields.io/badge/API-Elysia-1f2937)](https://elysiajs.com)

Route inventory for API v0.1. Base URL: `http://127.0.0.1:1261`. The machine-readable spec is `apps/api/openapi/openapi.json`.

## Table of Contents

- [Conventions](#conventions)
- [Auth](#auth)
- [Health and readiness](#health-and-readiness)
- [OpenAPI and Swagger](#openapi-and-swagger)
- [Clients (organizations)](#clients-organizations)
- [Audits](#audits)
- [Scope / Targets](#scope--targets)
- [Assessments](#assessments)
- [Evidence attachments](#evidence-attachments)
- [PDF exports](#pdf-exports)
- [CSV exports](#csv-exports)
- [Audit details & conclusions](#audit-details--conclusions)
- [Reporting](#reporting)

## Conventions

- Authentication: session cookie only (`audit_fitsm_session`); bearer tokens are not accepted. See [security-model.md](security-model.md).
- CSRF: every non-GET/HEAD/OPTIONS request needs header `x-audit-fitsm: 1`.
- Timestamps are ISO 8601 UTC with `Z`, for example `2026-11-20T14:05:09Z`; date-only fields are `yyyy-MM-dd`. `updatedAt` values carry milliseconds (`2026-11-20T14:05:09.123Z`).
- Path IDs (`:orgId`, `:auditId`, `:assessmentId`, `:userId`, `:exportId`) must be positive decimal integers no larger than `9007199254740991` (2^53-1); anything else returns `400 {"error":"Invalid request payload"}`.
- Names and catalog codes (client and audit names, `displayName`, `requirementCode`, `fieldKey`, `processCode`) are trimmed before the length check: client names and `displayName` keep 2-191 characters, audit names 2-255, codes 1-255. Free text (comments, evidence, notes, detail responses, the conclusion) is at most 20,000 characters, and a note needs a non-whitespace character.
- A method a path does not support returns `404`, or `403` for a write method without `x-audit-fitsm`; the API does not answer `405`.
- Request bodies are capped at `MAX_REQUEST_BODY_BYTES` (default 5 MiB); larger bodies return `413 {"error":"Payload too large"}`.
- Every response except `GET /health` carries `cache-control: no-store`, plus `cross-origin-resource-policy` and `cross-origin-opener-policy: same-origin`.
- A caller with no role in the org that owns an audit, assessment or export gets `404`, exactly as for a missing record. Members that lack the required role get `403`.
- Unknown reference values in a write (`requirementCode`, `scoreLabel`, `fieldKey`, `processCode`, `scopeCode`) return `400 {"error":"Invalid request payload","unknown":{...}}` and nothing is written.
- Partial updates: in assessment, detail and conclusion writes an omitted field keeps its stored value and an explicit `null` clears it.
- Optimistic concurrency uses an integer `row_version` per row (assessments, details and conclusion; migration `0019`). Assessment items, detail items and the conclusion body accept an optional `baseVersion`: the `version` the client last saw, or `null` for "no row yet". Omitting it means last write wins. Responses carry `version` per row. On any mismatch nothing is written and the API returns `409 {"error":"Conflict","conflicts":[...]}` with the stored `currentVersion` per item.
- The older millisecond-stamp fields `baseUpdatedUTC` and `currentUpdatedUTC` were removed on 2026-12-07. A request that still sends `baseUpdatedUTC` gets `400`, so it can't silently fall back to last write wins.

| Status | Meaning |
|--------|---------|
| `400` | invalid payload (zod validation), bad reference or value too long |
| `401` | no or invalid session |
| `403` | missing `x-audit-fitsm` header, or role not allowed |
| `404` | not found |
| `409` | duplicate, conflicting state, race or concurrency conflict |
| `413` | request body too large |
| `429` | rate limit exceeded (with `retry-after`); also returned for a flood of unknown URLs that would otherwise be `404` |
| `500` | generic `{"error":"Internal server error"}`; details are only logged |

[↑ Back to TOC](#table-of-contents)

## Auth

- `POST /auth/login` - body `{ email, password }` (`password` 1-1024 characters, counted as Unicode code points like every password that can be set); sets the cookie and returns `{ ok: true, expiresInSec }`
- `POST /auth/refresh` - re-issues the cookie; returns `{ ok: true, expiresInSec }`
- `POST /auth/logout` - clears the cookie, revokes all sessions of the user and sends `Clear-Site-Data: "cookies", "storage", "cache"`
- `GET /me` - current user and roles, plus `sessionExpiresAt`, `sessionMaxExpiresAt` and `passwordChangedAt` (UTC, or `null` if the password was never changed)
- `PUT /me/profile` - body `{ displayName }`; changes your own display name and returns `{ displayName }`
- `PUT /me/password` - body `{ currentPassword, newPassword }`; changes your own password and returns `{ ok: true, sessionKept, expiresInSec }` with a new session cookie

Behavior notes:

- frontend routes redirect to `/login` when `/me` returns `401`
- login is rate limited per 15 minutes: per IP (30, IPv6 counted per /64), per email from one IP (10 failed), and per email across all IPs (100 failed); a source that signed in successfully before stays trusted for `LOGIN_TRUSTED_SOURCE_RETENTION_DAYS` and is not blocked by the per-email cap across IPs
- sessions have an absolute lifetime of `SESSION_MAX_AGE_SEC` (default 12 hours) from login; a refreshed token never expires later than that, and a refresh at or past it returns `401` and clears the cookie
- tokens issued before this limit existed (no `authTime` claim) work until their own expiry but cannot be refreshed
- `PUT /me/profile` checks, in order: session (`401`), payload (`400`: `displayName` trimmed, 2-191 characters counted as Unicode code points, so one astral character is too short; unknown keys are ignored). A name equal to the current one answers `200` without writing. The session is not reissued: the session check reads `display_name` from the database on every request, so the next `GET /me` shows the new name. The CSRF header is required (`403`)
- `PUT /me/password` checks, in order: session (`401`), payload (`400`: `currentPassword` 1-1024 characters, `newPassword` 8-1024 characters, counted as Unicode code points like OpenAPI `maxLength`), `newPassword` different from `currentPassword` (`400`), the failed-login buckets of the account's email (`429` with `retry-after`), then the current password (`400 {"error":"Current password is incorrect"}`). It answers `503` if the database lacks the `token_version` migration. A wrong current password answers `400`, not `401`, because the session itself is still valid
- a wrong current password counts as a failed login for the account's email (per email and source, and across all sources); a correct one clears the email-and-source bucket, as a successful login does
- a successful change stores an argon2id hash and increments `token_version`, which ends every other session of the account. The calling session gets a new cookie with the new token version and the original login time, so it stays signed in without a longer lifetime (`sessionKept: true`). A token without `authTime` gets its cookie cleared instead (`sessionKept: false`). If the account changed meanwhile (logout elsewhere, role change, admin reset), the change is not applied and the API returns `409`

[↑ Back to TOC](#table-of-contents)

## Health and readiness

- `GET /health`
- `GET /ready`

[↑ Back to TOC](#table-of-contents)

## OpenAPI and Swagger

- `GET /openapi.json`
- `GET /docs`

Behavior notes:

- both need a session unless `NODE_ENV` is `development` or `test`
- `/docs` serves Swagger UI with its own CSP; the integration suite checks availability and CSP

[↑ Back to TOC](#table-of-contents)

## Clients (organizations)

- `GET /clients` - `?archived=1` lists archived clients (system admin only)
- `POST /clients`
- `PUT /clients/:orgId` - body `{ name }`; renames the client and returns `{ id, name }`
- `POST /clients/:orgId/archive` - returns `{ id, archived: true }`
- `POST /clients/:orgId/restore` - returns `{ id, archived: false }`
- `GET /roles`
- `GET /orgs/:orgId/users`
- `POST /orgs/:orgId/users`
- `PUT /orgs/:orgId/users/:userId/roles`
- `PUT /orgs/:orgId/users/:userId/password` - body `{ newPassword }`; sets a new temporary password and returns `{ ok: true, userId }`

Behavior notes:

- non-system-admin users are client-scoped (single org); cross-client assignment returns `409`
- the `system_admin` role cannot be assigned through org-scoped endpoints
- an org admin cannot reset the password of, or demote, a system admin
- `PUT /orgs/:orgId/users/:userId/password` checks in the same order as the roles `PUT`: session (`401`), org admin of `:orgId` (`403`), payload (`400`, `newPassword` 8-1024 characters), organisation exists (`404`), then the caller and the target against the database. The caller's session must still be current (`token_version`) and its stored memberships must still make it org admin of `:orgId`, otherwise `409`. A missing user, or (for an org admin) a user without a membership in `:orgId`, gets `404 {"error":"Not found"}`. Then `403` for your own account, for any system administrator (also when the caller is one), and, for an org admin, for a user with no active role in `:orgId` or with an active role in a client the caller does not administer. Callers who are not system admins get one message for every `403`: `{"error":"You cannot reset this user's password"}`; system admins get the precise reason. An inactive user or one without a local password gets `409`. These checks run before hashing and again under row locks in the write transaction. A successful reset stores an argon2id hash, records `password_changed_UTC` and who did it, and ends every session of the user
- `GET /orgs/:orgId/users` returns `can_reset_password` per user, computed with the same rule and account checks, so the UI shows the reset action only where it would succeed
- `POST /orgs/:orgId/users` with an email that already has an account only grants roles; it never changes the password or name. Every case where the account cannot be added (system admin, member of another client, unrelated account) returns the same `409`. A new email is inserted directly and a duplicate-key error (a concurrent create of the same email) gets the same generic `409`; an existing account is locked by primary key, which avoids a gap-lock deadlock
- `PUT /orgs/:orgId/users/:userId/roles` only manages users with a membership (active or archived) in that org; for anyone else, and for a missing user, it returns `404 {"error":"Not found"}` (system admins may manage any user)
- `createOrgUser.roles` takes at most 20 role codes of up to 64 characters; emails are at most 191 characters
- `POST /clients` with the name of an existing active client returns `409 {"error":"Client already exists"}`
- `POST /orgs/:orgId/users` and `PUT /orgs/:orgId/users/:userId/roles` return `404 {"error":"Not found"}` for an organisation that does not exist (a system admin passes the role check for any `orgId`; everyone else gets `403`)
- org-scoped routes (`/orgs/:orgId/...`) treat an archived client like a missing one: `404` for a system admin, `403` for everyone else, who no longer holds a role there. Two exceptions, for a system admin only, let its members be moved to another client: `GET /orgs/:orgId/users` lists them (with `can_reset_password: false`), and `PUT /orgs/:orgId/users/:userId/roles` with `{"roles":[]}` clears a membership. A non-empty roles `PUT` on an archived client still returns `404`
- members of an archived client still count as members for the one-client rule: adding them to another client returns `409` until a system admin clears their roles in the archived client
- `PUT /clients/:orgId`, `POST /clients/:orgId/archive` and `POST /clients/:orgId/restore` are system-admin only: `401` without a session, `403` for any other role, `400` for a bad payload (rename) or `orgId`, then `404 {"error":"Not found"}` for a missing client (or, for rename and archive, an archived one). Rename checks the client before the name, so a missing or archived client gets `404`, never `409`
- renaming onto the name of another active client, or restoring onto one, returns `409 {"error":"Client already exists"}`; restoring an active client returns `409 {"error":"Client is already active"}`
- archiving a client hides it and its audits everywhere; its users keep their accounts but lose the roles they hold through it until it is restored. See [security-model.md](security-model.md#archived-clients-and-audits)
- `GET /clients?archived=1` returns `archived_UTC` per client, newest first; other `archived` values return `400`, and callers who are not system admins get `403`

[↑ Back to TOC](#table-of-contents)

## Audits

- `GET /orgs/:orgId/audits` - `?archived=1` lists archived audits (lead auditor and up)
- `POST /orgs/:orgId/audits` - body `{ name, auditDate, certGoalLevel?, copyFromAuditId? }`; returns `201 { id }`
- `PUT /audits/:auditId` - body `{ name?, auditDate? }` (at least one); returns `{ id, name, auditDate }`
- `PUT /audits/:auditId/status`
- `POST /audits/:auditId/archive` - returns `{ id, archived: true }`
- `POST /audits/:auditId/restore` - returns `{ id, archived: false }`
- `GET /audits/:auditId/workspace`

Behavior notes:

- `POST /orgs/:orgId/audits` accepts `certGoalLevel` (1-4, the seeded target levels; default 3) and applies it to all process targets at creation
- `auditDate` must be a real calendar date (`yyyy-MM-dd`) with a year from 1900 to 2999
- creating an audit in an archived org returns `409 {"error":"Organisation is archived"}` to a system admin and `404` to everyone else
- `copyFromAuditId` creates the audit as a copy of an earlier audit of the same client, for yearly re-audits. The source may be completed or archived. Copied: the active scope targets (cert goal, custom goal, scope), the active assessments (score, comment and evidence text) and the active detail responses, each only for catalog entries that are still active. Not copied: the conclusion, assessment notes and history, the activity log, PDF exports, evidence attachments (files and rows) and the status (the copy starts as `draft`). An assessment archived on the source is not copied; the copy gets a fresh default row for that requirement, like a new audit. Processes and requirements the source has no active row for get the defaults of a new audit, with `certGoalLevel` as their goal. Copied rows start at version 1
- `copyFromAuditId` errors: a missing ID, or an audit of another client (archived or not), returns `404 {"error":"Source audit not found"}`. Roles and the name check are the same as for a plain create (`403` below lead auditor, duplicate-name `409`). The copy is one transaction: on any error nothing is created
- a copy records `audit_copied` on the new audit with only the source audit ID (never its name, since the source may be archived and the activity log is visible to every role) and the number of copied scope targets, assessments and detail responses; the activity panel shows "Copied from audit #<id>"
- the workspace returns `version` (and `updatedAt`) per requirement and per detail row, and on the conclusion, to send back as `baseVersion`
- `GET /audits/:auditId/workspace` returns the combined payload used by the audit page; each requirement carries `attachments`, the active evidence files of its assessment (same shape as the attachment list below)
- `PUT /audits/:auditId`, archive and restore need lead auditor, org admin or system admin in the audit's client: `401` without a session, `400` for a bad payload, `404 {"error":"Audit not found"}` for a missing or archived audit (restore: a missing one) or for a caller with no role in its client, `403` for members below lead auditor. Lead roles may still edit or archive a completed audit, as with other writes
- the edit uses the create validators (name 2-255 characters after trimming, a real `auditDate`); an edit that changes nothing returns `200` without writing. A name already used by another active audit in the client returns `409 {"error":"An audit with this name already exists for this client"}`
- archiving keeps the status; the audit disappears from the audit list, the workspace, trends and exports, and every write to it returns `404`. Restoring an active audit returns `409 {"error":"Audit is already active"}`, and restoring onto a name now used by an active audit returns the duplicate-name `409`
- `GET /orgs/:orgId/audits?archived=1` returns `archived_UTC` per audit, newest first; other `archived` values return `400`. Viewers and auditors get `403`
- edits, archives and restores are recorded in the activity log (`audit_updated`, `audit_archived`, `audit_restored`)

[↑ Back to TOC](#table-of-contents)

## Scope / Targets

- `PUT /audits/:auditId/scope-targets`

Behavior notes:

- scope and certification target updates are allowed only while the audit status is `draft`
- the web workspace uses this endpoint for autosave and the explicit save actions
- an omitted `customGoalLevel` keeps the stored value; `null` clears it
- returns `{ updated }`, the number of rows written

[↑ Back to TOC](#table-of-contents)

## Assessments

- `PUT /audits/:auditId/assessments`
- `POST /assessments/:assessmentId/notes`
- `GET /assessments/:assessmentId/history`
- `POST /assessments/:assessmentId/archive`
- `POST /assessments/:assessmentId/restore`

Behavior notes:

- score, comment and evidence updates are saved through `PUT /audits/:auditId/assessments`
- items: `{ requirementCode, scoreLabel?, commentText?, evidenceText?, baseVersion? }`; a new row without `scoreLabel` starts at `Select …`
- returns `{ updated, items: [{ requirementCode, updatedAt, version }] }`; `updated` counts rows actually changed
- the PUT is batched: one locking read of the affected rows, then multi-row writes in chunks of 100
- the web workspace uses debounced autosave and visible manual save controls for these updates
- archiving an archived assessment, or restoring an active one, returns `409`

[↑ Back to TOC](#table-of-contents)

## Evidence attachments

- `GET /assessments/:assessmentId/attachments`
- `POST /assessments/:assessmentId/attachments?fileName=<name>`
- `GET /assessments/:assessmentId/attachments/:attachmentId/download`
- `DELETE /assessments/:assessmentId/attachments/:attachmentId?baseVersion=<n>`

| Endpoint | Who | Success | Errors |
|----------|-----|---------|--------|
| list | viewer and up | `200` array | `401`; `404` for a missing or archived assessment, audit or client, or another client's assessment |
| upload | auditor and up | `201` attachment | `400` bad `fileName`; `401` (also before any of the body is read when there is no session cookie); `403` viewer or missing CSRF header; `404` as for the list; `409` completed audit (below lead auditor), duplicate file, file quota, audit or client byte quota; `413` too large; `415` wrong `Content-Type`, not an accepted type, or an extension that does not match; `429` rate limit, too many uploads in flight for the user, or the server busy with other uploads; `507` evidence volume low on space |
| download | viewer and up | `200` file | `401`; one identical `404` for every failure (missing, archived, other client, mismatched pair, file missing on disk) |
| remove | the uploader (auditor and up) or lead auditor and up | `200 {"removed":true}` | `400` bad `baseVersion`; `401`; `403`; `404`; `409` completed audit (below lead auditor) or stale `baseVersion` (`{"error":"Conflict","conflicts":[{attachmentId,rowVersion}]}`); `429` removal rate limit (shared with uploads) |

Behavior notes:

- an upload is the raw file as the request body with `Content-Type: application/octet-stream` (no multipart) and the original name in `fileName` (1-1024 characters before cleaning). The body is streamed to disk, never held in memory
- accepted types: PDF, PNG, JPEG and UTF-8 plain text, decided from the bytes, never from the declared type or the name. Text must be valid UTF-8 without NUL or other binary control bytes (tab, CR, LF, FF and ESC are allowed). A file whose first 1 KiB contains `<html`, `<script`, `<svg` or `<!doctype` (any case; text also `<?xml`) is refused, as is a file with a ZIP end-of-central-directory record in its last 64 KiB. Other trailing data after an image or PDF is accepted
- the name is cleaned: only the last path segment is kept (both `/` and `\`), control, bidi and zero-width characters and `:*?"<>|` are removed, leading dots and trailing dots and spaces are trimmed, the result is NFC, the stem is capped at 120 characters, and Windows device names (`CON`, `LPT1`, ...) get a `_` prefix. The part after the last dot counts as an extension only if it is a known one (`pdf`; `png`; `jpg`/`jpeg`; `txt`/`text`/`log`). A known extension must match the detected type, else `415`, and is stored in its canonical form (`.jpg`, `.txt`). Any other suffix stays part of the name and the canonical extension is appended (`notes.v2` → `notes.v2.txt`, `page.html` → `page.html.txt`)
- limits (all configurable): `EVIDENCE_MAX_FILE_BYTES` (default 20 MiB) per file, `EVIDENCE_MAX_PER_ASSESSMENT` (default 20) active files per assessment, `EVIDENCE_AUDIT_QUOTA_BYTES` (default 500 MiB) of active files per audit, `EVIDENCE_ORG_QUOTA_BYTES` (default 5 GiB) of active files per client, and a floor kept free on the evidence volume: the larger of `EVIDENCE_MIN_FREE_BYTES` (default 1 GiB) and `EVIDENCE_MIN_FREE_PERCENT` (default 5) % of the volume, with `EVIDENCE_MAX_FILE_BYTES` reserved for every other upload in flight. The quotas count every active attachment row, including those of archived assessments and audits
- uploads and removals share a per-user limit of `EVIDENCE_UPLOAD_LIMIT` (default 30) per `EVIDENCE_UPLOAD_WINDOW_SEC` (default 300), checked before the body is read; at most `EVIDENCE_MAX_IN_FLIGHT_PER_USER` (default 2) uploads per user and `EVIDENCE_MAX_IN_FLIGHT_TOTAL` (default 4) in total stream at once. All answer `429` with `retry-after`
- the same bytes (SHA-256) may be attached to an assessment only once while active (`409`); the response carries `sha256`
- `scanStatus` is `not_scanned` for now (virus scanning is planned)
- the attachment view: `{ id, assessmentId, auditId, fileName, contentType, sizeBytes, sha256, scanStatus, rowVersion, uploadedBy, uploadedByName, createdUTC }`
- downloads send `Content-Disposition: attachment` with an ASCII `filename` and the exact UTF-8 name in `filename*`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store` and `Content-Security-Policy: default-src 'none'; sandbox`; text is served as `text/plain; charset=utf-8`
- removal archives the row (`baseVersion` is optional; when sent it must match `rowVersion`) and deletes the file after the commit
- uploads and removals record `attachment_added` / `attachment_removed` in the assessment history and in the audit activity log
- archiving an assessment, audit or client deletes no files: the attachments answer `404` while archived and come back on restore
- copying an audit does not copy its attachments

[↑ Back to TOC](#table-of-contents)

## PDF exports

- `GET /audits/:auditId/exports`
- `POST /audits/:auditId/exports/pdf`
- `GET /audits/:auditId/exports/:exportId/download`

Behavior notes:

- PDF generation is limited per user to `PDF_EXPORT_LIMIT` (default 5) per `PDF_EXPORT_WINDOW_SEC` (default 300); beyond that it returns `429` with `retry-after`
- an audit (or its client) archived while its PDF is being generated gets no export: the export transaction locks the audit row and share-locks the client first, and returns `404 {"error":"Audit not found"}` if either is gone
- only the newest `PDF_EXPORT_KEEP` (default 10) PDFs per audit are kept; older files are deleted and their rows archived

[↑ Back to TOC](#table-of-contents)

## CSV exports

- `GET /audits/:auditId/exports/csv?report=all|certification|gaps`
- `GET /orgs/:orgId/exports/csv?report=trends`

Behavior notes:

- both accept `bom=0|1` (default `0`); `1` prepends a UTF-8 byte order mark so Excel opens the file as UTF-8. `true` and `false` are accepted as aliases (any case, surrounding whitespace ignored) and an empty value means `0`; any other value returns `400`
- the web UI offers an "Excel-compatible CSV (UTF-8 BOM)" checkbox and remembers it in `localStorage`

[↑ Back to TOC](#table-of-contents)

## Audit details & conclusions

- `GET /audits/:auditId/details`
- `PUT /audits/:auditId/details`
- `GET /audits/:auditId/conclusion`
- `PUT /audits/:auditId/conclusion`

Behavior notes:

- details can be edited by normal audit editors while the audit is writable
- conclusion editing requires lead-auditor-level access
- `PUT /audits/:auditId/details` items: `{ fieldKey, responseText?, noteText?, baseVersion? }`; returns `{ updated, items: [{ fieldKey, updatedAt, version }] }`
- `PUT /audits/:auditId/conclusion` body: `{ conclusionText?, baseVersion? }` (a JSON object; a missing, `null` or non-object body returns `400`); returns `{ updated, updatedAt, version }`. A concurrency conflict returns `409 {"error":"Conflict","conflicts":[{ currentVersion }]}`
- `GET` details rows and the conclusion include `updatedAt`
- the web workspace autosaves these fields and also offers `Save details` and `Save conclusion`

[↑ Back to TOC](#table-of-contents)

## Reporting

- `GET /audits/:auditId/results/all`
- `GET /audits/:auditId/results/certification`
- `GET /audits/:auditId/results/gaps`
- `GET /orgs/:orgId/trends`

[↑ Back to TOC](#table-of-contents)

---

© 2026 UncleJS — Licensed under [AGPL-3.0-or-later](https://www.gnu.org/licenses/agpl-3.0.txt)
