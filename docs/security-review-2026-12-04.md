# Security and Adversarial Review: 2026-12-04

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](../LICENSE) [![CI](https://github.com/UncleJS/audit_fitsm/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/UncleJS/audit_fitsm/actions/workflows/ci.yml) [![Tests: fast-check](https://img.shields.io/badge/property_tests-fast--check-informational)](integration-testing.md#property-tests) [![Podman: rootless](https://img.shields.io/badge/Podman-rootless-892CA0?logo=podman)](https://podman.io)

This review covered the API (`apps/api`), the web UI (`apps/web`) and the container setup (`quadlet/`, `scripts/`). It used a hostile-tester approach: it first wrote tests that fail, then fixed the code, then ran every suite again inside the pod. Web UI changes were checked against the modern-web-guidance guides for security, accessibility, forms, dark mode, motion and tabs.

## Table of Contents

- [Summary](#summary)
- [Scope and inputs](#scope-and-inputs)
- [Method](#method)
- [Results before and after](#results-before-and-after)
- [Findings fixed](#findings-fixed)
  - [High](#high)
  - [Medium](#medium)
  - [Low](#low)
- [Failures found during verification](#failures-found-during-verification)
- [Remaining risks](#remaining-risks)
  - [Resolved since the review](#resolved-since-the-review)
- [Categories skipped](#categories-skipped)
- [Recommended tools](#recommended-tools)

## Summary

- The review found about 40 issues and fixed every critical, high and medium one. Five were high: an open redirect, an org-admin account takeover, a stored page crash, partial updates wiping data, and unknown values silently reset.
- The adversarial suite went from 261 / 96 / 2 to 357 / 0 / 2 (pass / fail / skip).
- The property tests went from 12 pass / 15 fail to all passing.
- The fixed issues are listed below, by severity. The Low risks were fixed on 2026-12-06 except two: a failed PDF export still counts against the limit (deliberate) and list virtualization (accepted). See [Remaining risks](#remaining-risks).

[↑ Back to TOC](#table-of-contents)

## Scope and inputs

| Area | Inputs reviewed |
|------|-----------------|
| API | Path IDs, JSON bodies (assessments, details, conclusion, scope, users, roles, audits), the session cookie and JWT claims, the CSRF header, `Content-Length` and `Transfer-Encoding`, client IP (rate limits), DB state, clock (session lifetime) |
| Web | `?next=` redirect target, HTML entities in names from the API, date text inputs, autosave timing and concurrent edits, keepalive responses, theme from `localStorage` |
| Infra | Quadlet units (capabilities, published ports, volumes), lifecycle and test scripts, env forwarding into containers |

[↑ Back to TOC](#table-of-contents)

## Method

```mermaid
flowchart LR
  R[Read-only review<br/>API · web · infra] --> T[Tests that fail first<br/>adversarial suite A,B,D,E,F<br/>fast-check properties C]
  T --> B[Baseline run in pod]
  B --> F[Fixes on development]
  F --> V[Rebuild + rerun all suites<br/>lint · typecheck · unit · integration<br/>adversarial · readiness · checks]
  V --> CR[Independent code review]
  CR --> F
  V --> D[Docs + this report]
```

- `scripts/adversarial-test.sh` runs the black-box suite (`apps/api/scripts/adversarial-suite.ts`) inside the dev container. It seeds two clients, each with every role and one unassigned user.
- Category C runs as fast-check property tests (`*.property.test.ts`) as part of `bun run test:unit`. See [integration-testing.md](integration-testing.md#property-tests).
- No test was weakened to make it pass. One test was isolated on its own connection; see [Failures found during verification](#failures-found-during-verification).

[↑ Back to TOC](#table-of-contents)

## Results before and after

| Suite | Before fixes | After fixes |
|-------|--------------|-------------|
| Adversarial A: hostile values | 45 / 23 / 0 | 68 / 0 / 0 |
| Adversarial B: role × status × endpoint | 76 / 18 / 0 | 94 / 0 / 0 |
| Adversarial D: state and concurrency | 6 / 8 / 0 | 14 / 0 / 0 |
| Adversarial E: authentication and authorization | 132 / 43 / 2 | 175 / 0 / 2 |
| Adversarial F: resource abuse | 2 / 4 / 0 | 6 / 0 / 0 |
| Property tests (C) | 12 pass / 15 fail | all pass (included in unit) |
| Unit tests (`test:unit`) | n/a | 199 pass / 0 fail (27 files) |
| Lint, typecheck, integration, readiness (strict), date-input check, secret check | n/a | all pass |

All counts are pass / fail / skip.

[↑ Back to TOC](#table-of-contents)

## Findings fixed

### High

| # | Finding | Root cause | Fix |
|---|---------|------------|-----|
| H1 | Open redirect after login (`/.//evil.com`, `/%2e//evil.com`) | `safeNextPath` checked the raw string but returned the URL-normalized one, which could be `//evil.com` | `apps/web/app/lib/redirect.ts` now validates the normalized output against the site origin and collapses leading slashes. It compares login/logout paths case-insensitively and ignores a trailing slash, which also fixes a `/login/` redirect loop. |
| H2 | An org admin could take over users from other orgs | PUT roles accepted any user ID with no membership in the org, and the 404/409/403 responses revealed which IDs exist | `apps/api/src/memberships.ts`: the target must be a member, under a row lock; otherwise the response is 404 |
| H3 | One stored name could crash every page | `String.fromCodePoint` threw on `&#x110000;` | `decodeHtmlEntities` decodes only Unicode scalar values from U+0001 to U+10FFFF, and never throws |
| H4 | Partial updates wiped data | An omitted field was written as NULL | Omitted means keep, `null` means clear, for assessments, details and conclusion |
| H5 | Unknown values were reset silently | An unknown `scoreLabel` became "Select …", unknown codes were skipped, and the response still counted them | 400 with an `{unknown: {...}}` list; the response reports true counts |

[↑ Back to TOC](#table-of-contents)

### Medium

| # | Finding | Fix |
|---|---------|-----|
| M1 | Concurrent autosaves: the last write won | Optional `baseUpdatedUTC` per item and on the conclusion. A stale base gets 409 `{conflicts:[{key,currentUpdatedUTC}]}` and nothing is written. The client merges untouched rows and shows Overwrite/Discard for real conflicts. |
| M2 | Bad path IDs (`NaN`, `1e309`, `0x1`) gave a 500 | A global `onBeforeHandle` returns 400 (`validation.ts`) |
| M3 | No request body cap (Bun default of about 128 MB) | `MAX_REQUEST_BODY_BYTES` (5 MiB): 413 from `Content-Length` or while streaming, with `Connection: close` |
| M4 | Weak input validation | `auditDate` must be a real calendar date (1900–2999); `roles` max 20; email max 191; goal levels accept only a number or a digit string |
| M5 | Missing headers | The web app gets a nonce CSP with `'strict-dynamic'`, `frame-ancestors 'none'`, nosniff and no `X-Powered-By`. API headers now apply to early returns too (429, 403, OPTIONS, 413), along with `no-store`, CORP and COOP, and `Clear-Site-Data` on logout. |
| M6 | Sessions could be refreshed forever | `authTime` claim plus `SESSION_MAX_AGE_SEC` (12 h); `/me` returns `sessionMaxExpiresAt`, which the UI shows |
| M7 | Logout ignored a failed POST | The page checks `res.ok` and shows the error |
| M8 | Existence oracles | Non-members get 404 on audit routes; one generic 409 on user create, with the check done `FOR UPDATE` inside the transaction; archived orgs refuse new audits |
| M9 | PDF export abuse | Per-user limit (`PDF_EXPORT_LIMIT` per `PDF_EXPORT_WINDOW_SEC`) and pruning to `PDF_EXPORT_KEEP` |
| M10 | Date helpers rolled over invalid dates (`2026-02-30` became March) | Strict parse/format round-trip; `date-only-input` blocks submit through `setCustomValidity` |
| M11 | Autosave and keepalive | Backoff with a "retrying" status, a max-wait debounce, a 20 s abort, keepalive seeded from `/me`, backoff on errors |
| M12 | Accessibility | Live status regions, skip link, `aria-pressed`/`aria-expanded`, labels that name the process or user, reduced motion, sparkline `role="img"`, 3:1 border contrast, `color-scheme` |
| M13 | First conclusion write had no conflict check (from code review) | The client sends base `null` when no row is stored |
| M14 | A save that committed but timed out on the client came back as a false conflict (from code review) | A 409 whose stored row equals what this tab sent takes the new base and retries silently |

[↑ Back to TOC](#table-of-contents)

### Low

Fixed:
- SPDX headers on `rbac.ts`, `index.ts` and `paths.ts`.
- `autoComplete="new-password"` on the temporary-password field.
- `sessionStorage` wrapped in a try/catch.
- An explicit message variant instead of matching "error" as a substring.
- `NoNewPrivileges=true` and `DropCapability=ALL` on the dev and db units. The db unit adds back only `CHOWN SETUID SETGID DAC_OVERRIDE FOWNER`.
- A `Transfer-Encoding` body is capped even when it also has a `Content-Length`.
- `&#0;` is no longer decoded to NUL.
- The session-ended banner re-renders when the session ends.
- The rate-limit comment is corrected.
- `health-readiness.sh`, `integration-test.sh` and `adversarial-test.sh` forward the test credentials. `TEST_API_URL` is accepted as an alias.
- An app-wide `not-found.tsx`.
- The audit date field no longer hides a native `type="date"` picker. It now opens a custom calendar popover with a `yyyy-MM` heading, and `check-ui-date-inputs.sh` allows no exceptions.

[↑ Back to TOC](#table-of-contents)

## Failures found during verification

| Failure | Root cause | Resolution |
|---------|------------|------------|
| `normalizeRoutePath("/audits/12abc")` became `:id` | The first version of the numeric-segment check was too broad | A strict numeric regex |
| `certGoalLevel: [3]` was accepted | `z.coerce.number()` turns arrays into numbers | `z.preprocess` that accepts only a number or a digit string |
| A fresh `baseUpdatedUTC` got a 400 on details and conclusion | The test sent the raw DB column (`updated_UTC`) instead of the API's `updatedAt` | The test now uses the contract field |
| "10k-level nested JSON" timed out after 15 s | Not a parser problem: nesting is rejected in 2–6 ms. The previous test's early 413 left a half-uploaded 6 MB body on a keep-alive connection, and Bun's `fetch` reused it. Other clients were unaffected. | The API sends `Connection: close` with a 413; the 6 MB test uses its own connection |
| `health-readiness.sh strict` failed to log in | The credentials were not forwarded into `podman exec` | Env forwarding, plus `--help` and SPDX |

[↑ Back to TOC](#table-of-contents)

## Remaining risks

Ranked from most to least severe. None is critical or high. The three medium risks and all but one Low risk of the original review were fixed on 2026-12-06 (see [Resolved since the review](#resolved-since-the-review)). What is left is deliberate or accepted.

| Severity | Risk | Recommendation |
|----------|------|----------------|
| Low | A failed PDF export still counts against the limit | Deliberate: a failing renderer should not be hammered |
| Low | No list virtualization in the workspace | Accepted 2026-12-06: the FitSM-6 catalog is fixed at 21 processes and 82 requirements per audit, panels collapse and activity is capped at 100 events. Virtualizing would break find-in-page, jump navigation and focus during autosave |
| Info | `install.sh --start` does not run migrations, so `/ready` returns 503 until `migrate.sh` runs | Documented in the README |
| Info | `force-dynamic` layout (needed for the CSP nonce) turns off static rendering | Acceptable for an authenticated app |

### Resolved since the review

| Severity | Risk | Status |
|----------|------|--------|
| Medium | The per-email login lockout could lock a known user out (lockout DoS) | Fixed 2026-12-06. After a successful login the source (IPv4 address or IPv6 /64) is HMAC-hashed and stored as trusted for that user for `LOGIN_TRUSTED_SOURCE_RETENTION_DAYS` (default `90`). Trusted sources skip the global per-email backstop but still face the per-IP and per-(email, IP) limits; untrusted sources stay blocked. |
| Medium | Rate-limit and PDF buckets were in memory: they reset on restart and were not shared between instances | Fixed 2026-12-06. Login and per-user PDF export buckets now live in MariaDB (`rate_limit_buckets`, `login_trusted_sources`; keys stored only as HMAC-SHA256 hashes keyed with `JWT_SECRET`), survive API restarts, are shared between instances and fail closed on DB errors. The general per-request limiter stays in memory, per instance. |
| Medium | Behind a reverse proxy, CSP `connect-src` came from the Host header | Fixed 2026-12-06. Without `NEXT_PUBLIC_API_URL`, the Host-derived API origin is used only for hosts in the new `WEB_ALLOWED_HOSTS` allowlist (default `127.0.0.1,localhost`); otherwise `connect-src` is `'self'` only. `NEXT_PUBLIC_API_URL` always wins, and a production server without it logs a one-time warning. |
| Low | The general request limiter let IPv6 clients rotate through a /64, and junk path segments created their own per-route buckets | Fixed 2026-12-06. The general limiter counts IPv4 per address and IPv6 per /64, like the login limits. The per-route bucket is keyed on Elysia's matched route template, and all unmatched paths share one `<unmatched>` bucket per client source and method. The IP-wide limit runs in `onRequest` (before body, size and CSRF checks); the per-route limit runs after routing and before the session lookup. 404s and parse failures are counted, so a flood of unknown URLs can now get `429` instead of `404`. |
| Low | The session cookie had no `Secure` flag on the loopback runtime | Fixed 2026-12-06. New `SESSION_COOKIE_SECURE=auto\|1\|0` (default `auto`): `Secure` on an HTTPS request, on `X-Forwarded-Proto=https` only with `TRUST_PROXY=1`, or always with `NODE_ENV` production or staging. It applies to setting and clearing the cookie, and an invalid value fails at boot. Behind a TLS-terminating proxy, set `TRUST_PROXY=1` or `SESSION_COOKIE_SECURE=1`. |
| Low | `style-src 'unsafe-inline'` | Fixed 2026-12-06. Production uses `style-src 'self' 'nonce-…'`, `style-src-elem 'self' 'nonce-…'` and `style-src-attr 'unsafe-inline'`. Radix Dialog's injected `<style>` gets the nonce through `__webpack_nonce__` (`components/layout/csp-nonce.tsx`). Dev keeps `'unsafe-inline'` for `<style>` because hot reload and the dev overlay inject styles without a nonce. Older browsers without `-elem`/`-attr` fall back to `style-src` and block `style=""` attributes. |
| Low | The concurrency check compared stamps at millisecond precision, so two commits in the same millisecond looked equal | Fixed 2026-12-06. An integer `row_version` (migration `0019`) on assessments, details and conclusion. Clients send `baseVersion` (`null` = no row yet, omitted = last write wins); responses carry `version`; `409` conflicts carry `currentVersion`. The deprecated `baseUpdatedUTC` / `currentUpdatedUTC` were removed on 2026-12-07; `baseUpdatedUTC` now gets `400`. |
| Low | User create could deadlock on gap locks under concurrent creates, which gave a 500 after the retries | Fixed 2026-12-06. A new email is inserted directly and a duplicate key gets the same generic `409`; an existing account is locked by primary key. |
| Low | A large assessments PUT held the audit row lock for about 3 queries per item | Fixed 2026-12-06. The PUT is batched: one locking read, then multi-row writes in chunks of 100. |
| Low | Images were pinned by tag, not by digest; the phpMyAdmin unit lacked `NoNewPrivileges`/`DropCapability` | Fixed 2026-12-06. All third-party images are pinned by multi-arch index digest (`name:tag@sha256:…`) in the `Containerfile`, the Quadlet units and `scripts/common.sh`. To bump one: `skopeo inspect --raw docker://<image>:<tag> \| sha256sum`, check that the `mediaType` is an image index, then update all three places. The phpMyAdmin unit runs with `NoNewPrivileges=true` and `DropCapability=ALL`, adding back only `CHOWN`, `DAC_OVERRIDE`, `SETUID`, `SETGID` and `NET_BIND_SERVICE`. |
| Low | No CSV BOM (Excel may misread UTF-8); footer had no AGPL §13 source link | Fixed 2026-12-06. CSV exports accept `bom=0\|1` (default `0`); `1` prepends a UTF-8 BOM, any other value returns `400`. The UI has an "Excel-compatible CSV (UTF-8 BOM)" checkbox, remembered in `localStorage`. The footer links "Source" to `NEXT_PUBLIC_SOURCE_URL` (default `https://github.com/UncleJS/audit_fitsm`, `http(s)` only). |

[↑ Back to TOC](#table-of-contents)

## Categories skipped

- **E, deactivated or archived account:** skipped (2 tests). The API has no endpoint to deactivate a user or archive an org, so the state cannot be reached through the API. Revocation through `token_version` is covered.
- **F, dependency failure:** there is no fault-injection harness for a slow or failing MariaDB. Readiness returns 503 when the DB is down; Toxiproxy is recommended below.
- **A, files:** no file upload endpoints exist. Export file paths are covered by `paths.property.test.ts`.

[↑ Back to TOC](#table-of-contents)

## Recommended tools

- **Schemathesis** against `apps/api/openapi/openapi.json`, for schema-driven API fuzzing. Done on 2026-12-07: see [api-fuzzing.md](api-fuzzing.md).
- **OWASP ZAP** baseline scan against the web app and the API, with ASVS L2 as the checklist.
- **Stryker** mutation testing on `redirect.ts`, `date-format.ts`, `text-format.ts`, `csv.ts` and `validation.ts`, to prove the tests would catch a removed check.
- **k6** for load on the autosave PUTs and PDF export, with lock-wait monitoring.
- **Toxiproxy** between the API and MariaDB, for latency and disconnect tests.

[↑ Back to TOC](#table-of-contents)

---

© 2026 UncleJS — Licensed under [AGPL-3.0-or-later](https://www.gnu.org/licenses/agpl-3.0.txt)
