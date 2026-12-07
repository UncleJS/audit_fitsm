#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 UncleJS
#
# Schema-driven API fuzzing with Schemathesis. It never touches the dev pod: scripts/ci-strict.sh builds a throwaway
# CI pod with random secrets (kept running for this run), then Schemathesis runs inside that pod against the API's
# own /openapi.json as the CI admin. The fuzzer writes junk data, so the pod and its volumes are removed afterwards.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
source scripts/common.sh

usage() {
  cat <<'EOF'
Usage: scripts/fuzz-api.sh [--max-time SECONDS] [-- EXTRA_SCHEMATHESIS_ARGS...]

Fuzz the API with Schemathesis in a throwaway CI pod, then remove the pod.

Options:
  --max-time SECONDS   Time budget for the Schemathesis run (default 600).
  -h, --help           Show this help.
  -- ARGS              Pass the remaining arguments to `schemathesis run`
                       (e.g. -- --include-path-regex '^/audits').

Env:
  FUZZ_WEB_PORT (1266), FUZZ_APP_PORT (1267)  Host ports of the CI pod, so the
                                              dev pod on 1260/1261 can keep running.
  KEEP_CONTAINERS=1                           Keep the CI pod for debugging.

Excluded operations: POST /auth/login (it would lock out the fuzz account) and
POST /auth/logout (it revokes the session the fuzzer uses). PUT /me/password is
fuzzed but can never succeed (the fuzzer does not know the current password);
the role update and admin password reset target a separate viewer account.
Excluded check: unsupported_method (undeclared methods get 404, or 403
without the CSRF header, not 405).

Exit code: 0 when Schemathesis finds no failures, otherwise its exit code.
EOF
}

MAX_TIME=600
EXTRA_ARGS=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --max-time)
      [[ "${2:-}" =~ ^[1-9][0-9]{0,5}$ ]] || die "--max-time needs a positive number of seconds (at most 999999)"
      MAX_TIME="$2"; shift 2 ;;
    --) shift; EXTRA_ARGS=("$@"); break ;;
    *) printf 'Unknown option: %s\n' "$1" >&2; usage >&2; exit 2 ;;
  esac
done

FUZZ_WEB_PORT="${FUZZ_WEB_PORT:-1266}"
FUZZ_APP_PORT="${FUZZ_APP_PORT:-1267}"
INTERNAL_APP_PORT="1261"
API_URL="http://127.0.0.1:${INTERNAL_APP_PORT}"
DEV_CTR="${CI_CONTAINERS[0]}"

on_exit() {
  local rc=$?
  if [[ "${KEEP_CONTAINERS:-0}" != "1" ]]; then
    log "removing the CI pod and its volumes"
    remove_ci_resources
  else
    log "KEEP_CONTAINERS=1: CI pod ${CI_POD_NAME} kept"
  fi
  exit "${rc}"
}
trap on_exit EXIT

TEST_ADMIN_EMAIL="fuzz-admin@example.com"
TEST_ADMIN_PASSWORD="$(random_secret)"
TEST_ADMIN_PASSWORD="${TEST_ADMIN_PASSWORD:0:24}"
export TEST_ADMIN_EMAIL TEST_ADMIN_PASSWORD

log "starting a throwaway CI pod (scripts/ci-strict.sh) on host ports ${FUZZ_WEB_PORT}/${FUZZ_APP_PORT}"
# Rate limits are raised so the fuzzer measures the API, not the limiter (the limiter has its own adversarial tests).
# The fuzzer logs in once and never refreshes, so the session must outlive the whole run (setup + MAX_TIME).
SESSION_TTL_SEC=$((MAX_TIME + 1800))
# Evidence uploads: the per-user write limit and the in-flight caps are raised like the others, and the size limits
# are lowered so the run stays small and deterministic (at most 20 files of 256 KiB per assessment, 8 MiB per audit
# and 16 MiB per client, so the CI evidence volume never holds more than a few MiB however long the run). The
# upload and removal operations still accept 413, 429 and 507 below, so a limit that does trip is not a failure.
EVIDENCE_ENV="EVIDENCE_UPLOAD_LIMIT=1000000 EVIDENCE_MAX_FILE_BYTES=262144 EVIDENCE_MAX_PER_ASSESSMENT=20"
EVIDENCE_ENV+=" EVIDENCE_AUDIT_QUOTA_BYTES=8388608 EVIDENCE_ORG_QUOTA_BYTES=16777216"
EVIDENCE_ENV+=" EVIDENCE_MAX_IN_FLIGHT_PER_USER=64 EVIDENCE_MAX_IN_FLIGHT_TOTAL=64"
KEEP_CONTAINERS=1 WEB_PORT="${FUZZ_WEB_PORT}" APP_PORT="${FUZZ_APP_PORT}" \
  CI_API_ENV="RATE_LIMIT_MAX=1000000 RATE_LIMIT_IP_MAX=1000000 PDF_EXPORT_LIMIT=1000 JWT_TTL_SEC=${SESSION_TTL_SEC} SESSION_MAX_AGE_SEC=${SESSION_TTL_SEC} ${EVIDENCE_ENV}" \
  scripts/ci-strict.sh

log "logging in as ${TEST_ADMIN_EMAIL}"
SESSION_COOKIE="$(podman exec -e TEST_ADMIN_EMAIL -e TEST_ADMIN_PASSWORD -e API_URL="${API_URL}" "${DEV_CTR}" bun -e '
  const res = await fetch(`${process.env.API_URL}/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-audit-fitsm": "1" },
    body: JSON.stringify({ email: process.env.TEST_ADMIN_EMAIL, password: process.env.TEST_ADMIN_PASSWORD }),
  });
  const cookie = res.headers.getSetCookie().map((c) => c.split(";")[0]).find((c) => c.startsWith("audit_fitsm_session="));
  if (!res.ok || !cookie) { console.error(`login failed: ${res.status}`); process.exit(1); }
  console.log(cookie);
')"
[[ -n "${SESSION_COOKIE}" ]] || die "login returned no session cookie"
export SESSION_COOKIE

# PUT /orgs/{orgId}/users/{userId}/roles on the fuzz admin itself would revoke the fuzzer's own session (a role
# change revokes the user's sessions, by design), and every later request would get 401. That operation is pointed
# at a separate viewer account instead; only its userId is fixed, everything else is still fuzzed. The admin password
# reset (PUT /orgs/{orgId}/users/{userId}/password) is pointed at the same viewer, for the same reason: it revokes
# every session of its target.
log "creating the target user for role updates and password resets"
TARGET_PASSWORD="$(random_secret)"
export TARGET_PASSWORD
# Secrets go to podman by variable name only, never as values on a command line (visible in /proc/<pid>/cmdline).
ROLES_TARGET_USER_ID="$(podman exec -e SESSION_COOKIE -e API_URL="${API_URL}" -e TARGET_PASSWORD \
  "${DEV_CTR}" bun -e '
  const res = await fetch(`${process.env.API_URL}/orgs/1/users`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-audit-fitsm": "1", cookie: process.env.SESSION_COOKIE },
    body: JSON.stringify({
      email: "fuzz-target@example.com",
      password: process.env.TARGET_PASSWORD.slice(0, 24),
      displayName: "Fuzz target",
      roles: ["viewer"],
    }),
  });
  const body = await res.json();
  if (res.status !== 201 || !Number.isSafeInteger(body.id)) { console.error(`user create failed: ${res.status}`); process.exit(1); }
  console.log(body.id);
')"
[[ "${ROLES_TARGET_USER_ID}" =~ ^[1-9][0-9]*$ ]] || die "could not create the role-update target user"

# Archiving org 1 (where the fuzz admin and its target viewer work) or the audits in it would hide most of the API
# from the rest of the run: every org 1 route would answer 404. The archive/restore operations are therefore pointed
# at a throwaway client and a throwaway audit created here. The audit lives in org 1, not in the throwaway client, so
# a client archive never hides it; an archived throwaway audit hides nothing else.
log "creating the throwaway client and audit for archive/restore"
read -r ARCHIVE_CLIENT_ID ARCHIVE_AUDIT_ID < <(podman exec -e SESSION_COOKIE -e API_URL="${API_URL}" "${DEV_CTR}" bun -e '
  const post = (path, body) =>
    fetch(`${process.env.API_URL}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-audit-fitsm": "1", cookie: process.env.SESSION_COOKIE },
      body: JSON.stringify(body),
    });
  const client = await post("/clients", { name: "Fuzz archive target" });
  const clientBody = await client.json();
  if (client.status !== 201 || !Number.isSafeInteger(clientBody.id)) {
    console.error(`client create failed: ${client.status}`);
    process.exit(1);
  }
  const audit = await post("/orgs/1/audits", { name: "Fuzz archive target", auditDate: "2026-01-01" });
  const auditBody = await audit.json();
  if (audit.status !== 201 || !Number.isSafeInteger(auditBody.id)) {
    console.error(`audit create failed: ${audit.status}`);
    process.exit(1);
  }
  console.log(`${clientBody.id} ${auditBody.id}`);
') || true
[[ "${ARCHIVE_CLIENT_ID:-}" =~ ^[1-9][0-9]*$ ]] || die "could not create the archive target client"
[[ "${ARCHIVE_AUDIT_ID:-}" =~ ^[1-9][0-9]*$ ]] || die "could not create the archive target audit"

# The attachment operations need an assessment that the rest of the run never archives: a separate throwaway audit
# (the archive target above may be archived at any time) and the first assessment of its workspace.
log "creating the throwaway audit and assessment for attachments"
ATTACH_ASSESSMENT_ID="$(podman exec -e SESSION_COOKIE -e API_URL="${API_URL}" "${DEV_CTR}" bun -e '
  const headers = { "content-type": "application/json", "x-audit-fitsm": "1", cookie: process.env.SESSION_COOKIE };
  const audit = await fetch(`${process.env.API_URL}/orgs/1/audits`, {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Fuzz attachment target", auditDate: "2026-01-01" }),
  });
  const auditBody = await audit.json();
  if (audit.status !== 201 || !Number.isSafeInteger(auditBody.id)) {
    console.error(`audit create failed: ${audit.status}`);
    process.exit(1);
  }
  const ws = await fetch(`${process.env.API_URL}/audits/${auditBody.id}/workspace`, { headers });
  const wsBody = await ws.json();
  const first = (wsBody.groupedProcesses ?? []).flatMap((g) => g.requirements ?? [])[0];
  if (!ws.ok || !Number.isSafeInteger(first?.assessmentId)) {
    console.error(`workspace read failed: ${ws.status}`);
    process.exit(1);
  }
  console.log(first.assessmentId);
')" || true
[[ "${ATTACH_ASSESSMENT_ID:-}" =~ ^[1-9][0-9]*$ ]] || die "could not create the attachment target assessment"

log "running Schemathesis for up to ${MAX_TIME}s"
# The cookie belongs to a random-password admin in a pod that is deleted at the end of this run.
# - The session goes in through Schemathesis' OpenAPI auth config for the spec's `sessionCookie` scheme, not a fixed
#   Cookie header: a fixed header is also sent on the negative auth cases, which then look like "request without a
#   session accepted". The CSRF header is not forced either; the spec declares it on every write, so Schemathesis
#   sends it on valid cases and leaves it out on the cases that test its absence.
# - The spec is piped in on stdin (the same file the API serves): /openapi.json needs a session outside
#   development/test, and nothing from the host is mounted.
# - unsupported_method is excluded: Elysia answers 404 for every unmatched method+path pair (there is no 405 with
#   Allow), and a non-GET/HEAD/OPTIONS request without x-audit-fitsm is refused with 403 in onRequest, before routing.
#   A 405 would need a second route matcher ahead of the CSRF guard; the 404/403 answers are deliberate (see
#   docs/api-surface.md).
# - Checks are set in schemathesis.toml, not with --checks/--exclude-checks: CLI check flags override every
#   per-operation setting. All checks run except unsupported_method.
# - negative_data_rejection also accepts 413: the fuzzer sometimes builds a body over MAX_REQUEST_BODY_BYTES (5 MiB),
#   and refusing it with the documented 413 is a correct rejection. The rest is Schemathesis' default list.
# - Per-operation config (schemathesis.toml below):
#   - PUT /orgs/{orgId}/users/{userId}/roles always targets the viewer created above. Its negative_data_rejection
#     check is off because the fixed userId also replaces the out-of-range userId of negative cases, which then
#     look like "invalid userId accepted".
#   - PUT /orgs/{orgId}/users/{userId}/password targets the same viewer, with negative_data_rejection off for the
#     same reason. Resetting the viewer's password and sessions is harmless: the fuzzer never signs in as it.
#   - PUT /me/password runs as the fuzz admin. It cannot change the admin password (or end the fuzzer's session):
#     that needs the current password, which the fuzzer never sends, so every generated currentPassword gets the
#     documented 400 "Current password is incorrect" and, once the failed-login buckets for the admin email are full,
#     the documented 429. positive_data_acceptance accepts both for this operation.
#   - POST /clients/{orgId}/archive and /restore always target the throwaway client created above, and
#     POST /audits/{auditId}/archive and /restore the throwaway audit, so the fuzzer never archives org 1 or the
#     audits it works on. negative_data_rejection is off for the same reason as the role update (the fixed ID replaces
#     the out-of-range ID of negative cases). The pair runs in any order, so positive_data_acceptance accepts the
#     documented 404 (archive of an archived row) and 409 (restore of an active row).
#   - The assessments, details and scope-targets writes take catalog codes (requirementCode, fieldKey, processCode)
#     that exist only in the database; the spec can only describe their shape, so an unknown code gets the
#     documented 400 {"error":"Invalid request payload","unknown":{...}}. positive_data_acceptance accepts that 400
#     for these three operations only; every other check still runs on them.
#   - The attachment operations always target the throwaway assessment created above (negative_data_rejection off
#     for the fixed-ID reason). Random bytes are mostly refused with the documented 415 (not an accepted type, or
#     the extension does not match), and accepted files soon hit the documented 409 (duplicate, or the lowered
#     quotas), so positive_data_acceptance accepts 409 and 415 for the upload and 409 for the removal.
set +e
FUZZ_SESSION="${SESSION_COOKIE#audit_fitsm_session=}" FUZZ_ROLES_USER_ID="${ROLES_TARGET_USER_ID}" \
  FUZZ_ARCHIVE_CLIENT_ID="${ARCHIVE_CLIENT_ID}" FUZZ_ARCHIVE_AUDIT_ID="${ARCHIVE_AUDIT_ID}" \
  FUZZ_ATTACH_ASSESSMENT_ID="${ATTACH_ASSESSMENT_ID}" \
  podman run -i --rm --pod "${CI_POD_NAME}" --label "${PROJECT_LABEL}" -e FUZZ_SESSION -e FUZZ_ROLES_USER_ID \
  -e FUZZ_ARCHIVE_CLIENT_ID -e FUZZ_ARCHIVE_AUDIT_ID -e FUZZ_ATTACH_ASSESSMENT_ID \
  --entrypoint sh "${SCHEMATHESIS_IMAGE}" -c '
    set -eu
    cat >/tmp/openapi.json
    cat >/tmp/schemathesis.toml <<EOF
[auth.openapi.sessionCookie]
api_key = "\${FUZZ_SESSION}"

[checks]
unsupported_method.enabled = false
negative_data_rejection.expected-statuses = ["400", "401", "403", "404", "405", "406", "409", "413", "415", "422", "428", "429", "5xx"]

[[operations]]
include-name = "PUT /orgs/{orgId}/users/{userId}/roles"
parameters = { "path.userId" = "\${FUZZ_ROLES_USER_ID}" }
checks.negative_data_rejection.enabled = false

[[operations]]
include-name = "PUT /orgs/{orgId}/users/{userId}/password"
parameters = { "path.userId" = "\${FUZZ_ROLES_USER_ID}" }
checks.negative_data_rejection.enabled = false

[[operations]]
include-name = ["POST /clients/{orgId}/archive", "POST /clients/{orgId}/restore"]
parameters = { "path.orgId" = "\${FUZZ_ARCHIVE_CLIENT_ID}" }
checks.negative_data_rejection.enabled = false
checks.positive_data_acceptance.expected-statuses = ["2xx", "401", "403", "404", "409"]

[[operations]]
include-name = ["POST /audits/{auditId}/archive", "POST /audits/{auditId}/restore"]
parameters = { "path.auditId" = "\${FUZZ_ARCHIVE_AUDIT_ID}" }
checks.negative_data_rejection.enabled = false
checks.positive_data_acceptance.expected-statuses = ["2xx", "401", "403", "404", "409"]

[[operations]]
include-name = "PUT /me/password"
checks.positive_data_acceptance.expected-statuses = ["2xx", "400", "401", "403", "404", "409", "429"]

[[operations]]
include-name = [
  "PUT /audits/{auditId}/assessments",
  "PUT /audits/{auditId}/details",
  "PUT /audits/{auditId}/scope-targets",
]
checks.positive_data_acceptance.expected-statuses = ["2xx", "3xx", "400", "401", "403", "404", "409", "429"]

[[operations]]
include-name = "POST /assessments/{assessmentId}/attachments"
parameters = { "path.assessmentId" = "\${FUZZ_ATTACH_ASSESSMENT_ID}" }
checks.negative_data_rejection.enabled = false
checks.positive_data_acceptance.expected-statuses = ["2xx", "401", "403", "404", "409", "413", "415", "429", "507"]

[[operations]]
include-name = "DELETE /assessments/{assessmentId}/attachments/{attachmentId}"
parameters = { "path.assessmentId" = "\${FUZZ_ATTACH_ASSESSMENT_ID}" }
checks.negative_data_rejection.enabled = false
checks.positive_data_acceptance.expected-statuses = ["2xx", "401", "403", "404", "409", "429"]

[[operations]]
include-name = [
  "GET /assessments/{assessmentId}/attachments",
  "GET /assessments/{assessmentId}/attachments/{attachmentId}/download",
]
parameters = { "path.assessmentId" = "\${FUZZ_ATTACH_ASSESSMENT_ID}" }
checks.negative_data_rejection.enabled = false
EOF
    exec st --config-file /tmp/schemathesis.toml run /tmp/openapi.json "$@"
  ' schemathesis \
  --url "${API_URL}" \
  --exclude-path /auth/login \
  --exclude-path /auth/logout \
  --max-time "${MAX_TIME}" \
  --no-color \
  "${EXTRA_ARGS[@]}" <apps/api/openapi/openapi.json
rc=$?
set -e
if [[ "${rc}" -eq 0 ]]; then log "fuzzing found no failures"; else warn "fuzzing reported failures (exit ${rc})"; fi
exit "${rc}"
