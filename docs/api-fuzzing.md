# API Fuzzing

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](../LICENSE) [![Schemathesis 4.35.0](https://img.shields.io/badge/Schemathesis-4.35.0-3E8E41)](https://schemathesis.readthedocs.io) [![Podman: rootless](https://img.shields.io/badge/Podman-rootless-892CA0?logo=podman)](https://podman.io)

Schema-driven fuzzing of the API with `scripts/fuzz-api.sh`: how to run it, what it excludes, how to read the results, and what the first runs on 2026-12-07 found.

## Table of Contents

- [Purpose](#purpose)
- [Running it](#running-it)
- [What the script does](#what-the-script-does)
- [Exclusions and why](#exclusions-and-why)
- [Reading the results](#reading-the-results)
- [First runs on 2026-12-07](#first-runs-on-2026-12-07)
  - [Baseline](#baseline)
  - [Root causes](#root-causes)
  - [Real bugs fixed](#real-bugs-fixed)
  - [Final run](#final-run)
- [Known limits](#known-limits)

## Purpose

`scripts/fuzz-api.sh` fuzzes the API described by `apps/api/openapi/openapi.json` with [Schemathesis](https://schemathesis.readthedocs.io) 4.35.0. The image is pinned by digest in `scripts/common.sh` (`SCHEMATHESIS_IMAGE`). Schemathesis generates valid and invalid requests from the spec and checks every response against it: status codes, response schemas, content types, rejection of invalid data, acceptance of valid data, and server errors.

It follows the recommendation in [security-review-2026-12-04.md](security-review-2026-12-04.md#recommended-tools).

[↑ Back to TOC](#table-of-contents)

## Running it

```bash
scripts/fuzz-api.sh [--max-time SECONDS] [-- extra schemathesis args]
```

| Option or variable | Meaning |
|--------------------|---------|
| `--max-time SECONDS` | Time budget for the Schemathesis run (default `600`). |
| `-- ARGS...` | Passed to `schemathesis run`, for example `-- --include-path-regex '^/audits'`. |
| `FUZZ_WEB_PORT` / `FUZZ_APP_PORT` | Host ports of the throwaway pod (default `1266` / `1267`), so the dev pod on `1260` / `1261` can keep running. |
| `KEEP_CONTAINERS=1` | Keep the CI pod and its volumes for debugging instead of removing them on exit. |
| `-h`, `--help` | Show the usage text. |

Exit code: `0` when Schemathesis finds no failures, otherwise its exit code.

[↑ Back to TOC](#table-of-contents)

## What the script does

```mermaid
flowchart TD
  A["scripts/fuzz-api.sh"] --> B["scripts/ci-strict.sh<br/>throwaway CI pod, KEEP_CONTAINERS=1<br/>CI_API_ENV raises rate limits"]
  B --> C["log in as fuzz-admin@example.com<br/>(random password, session cookie)"]
  C --> D["create viewer fuzz-target@example.com<br/>target for role updates"]
  D --> E["Schemathesis in the pod<br/>spec on stdin, sessionCookie auth"]
  E --> F{"failures?"}
  F -- no --> G["exit 0"]
  F -- yes --> H["exit with the Schemathesis code"]
  G --> I["remove the CI pod and volumes<br/>(unless KEEP_CONTAINERS=1)"]
  H --> I
```

1. **Throwaway pod.** `scripts/ci-strict.sh` builds a separate CI pod with random secrets on the fuzz ports. The dev pod is never touched. The fuzzer writes junk data, so the pod and its volumes are removed afterwards.
2. **Raised rate limits.** The script passes `CI_API_ENV="RATE_LIMIT_MAX=1000000 RATE_LIMIT_IP_MAX=1000000 PDF_EXPORT_LIMIT=1000 EVIDENCE_UPLOAD_LIMIT=1000000 ..."` to `ci-strict.sh`, which forwards the pairs as extra environment to the dev container. The fuzzer then measures the API, not the limiter (the limiter has its own adversarial tests). The evidence limits are lowered at the same time (`EVIDENCE_MAX_FILE_BYTES=262144`, `EVIDENCE_AUDIT_QUOTA_BYTES=8388608`), so accepted uploads stay small and the CI evidence volume holds a few MiB at most, however long the run.
3. **Accounts.** A fuzz admin (`fuzz-admin@example.com`, random password) is the session the fuzzer uses. A viewer (`fuzz-target@example.com`) is the fixed target for `PUT /orgs/{orgId}/users/{userId}/roles`, because a role change revokes the user's sessions and would otherwise log the fuzzer out.
4. **Archive targets.** The script also creates a throwaway client (`Fuzz archive target`) and a throwaway audit of the same name in org 1. They are the only targets of the archive and restore operations, so the fuzzer never archives org 1 or the audits it works on. A second throwaway audit (`Fuzz attachment target`) gives the assessment that every attachment operation targets; nothing in the run archives it.
5. **Session.** The session cookie goes in through Schemathesis' OpenAPI auth config for the spec's `sessionCookie` scheme, not as a fixed `Cookie` header. A fixed header is also sent on negative auth cases, which then look like "request without a session accepted". The CSRF header is not forced either: the spec declares it on every write, so Schemathesis sends it on valid cases and leaves it out on the cases that test its absence.
6. **Spec on stdin.** The spec file is piped into the container, and nothing from the host is mounted.
7. **Checks.** Checks are set in a generated `schemathesis.toml`, not with `--checks` or `--exclude-checks`, because CLI check flags override every per-operation setting. All checks run except `unsupported_method`.

[↑ Back to TOC](#table-of-contents)

## Exclusions and why

| Excluded | Why |
|----------|-----|
| `POST /auth/login` | It would lock out the fuzz account. |
| `POST /auth/logout` | It revokes the session the fuzzer uses. |
| `unsupported_method` check | Elysia answers 404 for every unmatched method and path pair (there is no 405 with `Allow`), and a write method without `x-audit-fitsm` is refused with 403 before routing. A 405 would need a second route matcher ahead of the CSRF guard. The 404/403 answers are deliberate; see [api-surface.md](api-surface.md). |

Per-operation settings:

- `PUT /orgs/{orgId}/users/{userId}/roles` always targets the viewer created by the script. Its `negative_data_rejection` check is off, because the fixed `userId` also replaces the out-of-range `userId` of negative cases, which then look like "invalid userId accepted". Everything else on it is still fuzzed.
- `POST /clients/{orgId}/archive` and `POST /clients/{orgId}/restore` always target the throwaway client, and `POST /audits/{auditId}/archive` and `POST /audits/{auditId}/restore` the throwaway audit. Archiving org 1, or the audits the fuzzer works on, would turn most of the remaining run into 404s. `negative_data_rejection` is off on these four, for the same reason as the role update. The pairs run in any order, so `positive_data_acceptance` also accepts the documented 404 (archiving an archived row) and 409 (restoring an active row).
- `PUT /audits/{auditId}/assessments`, `PUT /audits/{auditId}/details` and `PUT /audits/{auditId}/scope-targets` take catalog codes (`requirementCode`, `fieldKey`, `processCode`) that exist only in the database. The spec can only describe their shape, so an unknown code gets the documented `400 {"error":"Invalid request payload","unknown":{...}}`. For these three operations only, `positive_data_acceptance` accepts that 400 (and 401, 403, 404, 409, 429). Every other check still runs on them.
- The four attachment operations always target the assessment of the attachment target audit, with `negative_data_rejection` off for the fixed-ID reason above. Random bytes are mostly refused with the documented `415` (not an accepted type, or an extension that does not match the content), and accepted files soon reach the documented `409` (duplicate file or a quota), so `positive_data_acceptance` accepts `409` and `415` on the upload and `409` on the removal.

[↑ Back to TOC](#table-of-contents)

## Reading the results

- Exit code `0` and the log line `fuzzing found no failures` mean a clean run.
- Otherwise Schemathesis prints each failure with a check code, the operation, and a reproducing `curl` command. The baseline failures were of the classes `ST201`, `ST202`, `ST108`, `ST103` and `ST204`; the check name is printed beside each code.
- Classify each failure before acting: a fuzz-setup false positive, a gap in `openapi.json`, or a real bug. A 5xx is always a real bug.
- Use `--max-time` for a longer budget, `-- --include-path-regex '...'` to focus on one area, and `KEEP_CONTAINERS=1` to inspect the pod with `podman logs audit-fitsm-dev-ci`.
- Do not run the integration or adversarial suites in the fuzz pod: it holds junk data and raised rate limits. Run them in a fresh `scripts/ci-strict.sh` pod (see [ci-runbook.md](ci-runbook.md)).

[↑ Back to TOC](#table-of-contents)

## First runs on 2026-12-07

### Baseline

44,284 cases, 57 failures, and no 5xx responses.

| Code | Failures | Meaning |
|------|----------|---------|
| ST202 | 26 | Schema-valid request rejected: the spec allows what the code refuses |
| ST201 | 25 | Schema-violating request accepted: the code allows what the spec forbids |
| ST108 | 2 | Response does not match its documented schema |
| ST103 | 2 | Status code not documented in the spec |
| ST204 | 2 | Wrong response to an HTTP method the spec does not declare |

[↑ Back to TOC](#table-of-contents)

### Root causes

- **Fuzz-setup false positives.** A fixed `Cookie` header was sent on no-auth cases, and a role change revoked the fuzzer's own session. Fixed in the script (the `sessionCookie` auth config and the viewer target account).
- **Spec gaps**, fixed in `openapi.json`: missing maximums on path ids, missing request bodies, patterns that did not match the trimmed length, `oneOf` that should be `anyOf`, undocumented 401, 403 and 409 responses, and the `bom` pattern.
- **Unknown catalog codes** were a false positive, handled with the per-operation `positive_data_acceptance` setting.
- **TRACE / 405** was excluded through the `unsupported_method` check.

[↑ Back to TOC](#table-of-contents)

### Real bugs fixed

All three were fixed with adversarial tests:

1. A system admin using a missing org on `POST /orgs/:orgId/users` and on `PUT` roles got 400 or 409 instead of 404.
2. `PUT` conclusion accepted a JSON `null` body.
3. Found by a later 300-second run: the API (and the "New audit" form) accepted goal level 5, but only levels 1-4 exist in `target_levels`, so creating an audit with goal 5 failed with a misleading "Invalid reference" 400. Goal levels are now 1-4 in the API, the spec and the form.

[↑ Back to TOC](#table-of-contents)

### Final run

36,835 cases, 0 failures.

[↑ Back to TOC](#table-of-contents)

## Known limits

- Org-scoped reads by a system admin for a missing org return an empty 200 rather than 404.
- Name fields (client, audit and display names) are counted in code points by zod, exactly like the spec patterns. Other string limits (for example `maxLength` on free text) still count UTF-16 code units in zod, so for characters outside the Basic Multilingual Plane (such as emoji) the spec is looser than the API there, never stricter: a value the spec allows can still get a 400. The fuzz session is also sized to the run: `JWT_TTL_SEC` and `SESSION_MAX_AGE_SEC` are set to `--max-time` plus 30 minutes, because the fuzzer logs in once and never refreshes.

[↑ Back to TOC](#table-of-contents)

---

© 2026 UncleJS — Licensed under [AGPL-3.0-or-later](https://www.gnu.org/licenses/agpl-3.0.txt)
