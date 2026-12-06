#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 UncleJS
set -euo pipefail

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  cat <<'USAGE'
Usage: scripts/adversarial-test.sh

Runs the adversarial API suite (hostile values, role/status combinations,
state abuse, authn/authz and resource abuse) inside the audit-fitsm-dev
container against the running API. It seeds its own clients and users with
unique names, so it can be re-run.

Env (forwarded into the container):
  TEST_ADMIN_EMAIL, TEST_ADMIN_PASSWORD  the bootstrapped system admin
  API_BASE_URL                           API URL as seen from the container
                                         (TEST_API_URL is accepted as an alias)

The resource-abuse cases trip the login and request rate limiters on purpose;
expect 429s from the API for a few minutes afterwards.
USAGE
  exit 0
fi

# shellcheck source=scripts/common.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/common.sh"

if [[ -z "${API_BASE_URL:-}" && -n "${TEST_API_URL:-}" ]]; then
  export API_BASE_URL="${TEST_API_URL}"
fi

env_args=()
for var in TEST_ADMIN_EMAIL TEST_ADMIN_PASSWORD API_BASE_URL; do
  if [[ -n "${!var:-}" ]]; then
    env_args+=(-e "${var}")
  fi
done

podman exec "${env_args[@]}" "${DEV_CONTAINER}" bun run --cwd /workspace/apps/api adversarial:test
