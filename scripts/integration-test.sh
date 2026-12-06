#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 UncleJS
set -euo pipefail

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  cat <<'USAGE'
Usage: scripts/integration-test.sh

Runs the API integration suite inside the audit-fitsm-dev container.
Pass the bootstrapped admin with TEST_ADMIN_EMAIL and TEST_ADMIN_PASSWORD
(forwarded into the container). Point it at another API with API_BASE_URL
(TEST_API_URL is accepted as an alias).
USAGE
  exit 0
fi

# shellcheck source=scripts/common.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/common.sh"

# The suite reads API_BASE_URL; TEST_API_URL is kept as an alias for older callers.
if [[ -z "${API_BASE_URL:-}" && -n "${TEST_API_URL:-}" ]]; then
  export API_BASE_URL="${TEST_API_URL}"
fi

env_args=()
for var in TEST_ADMIN_EMAIL TEST_ADMIN_PASSWORD API_BASE_URL; do
  if [[ -n "${!var:-}" ]]; then
    env_args+=(-e "${var}")
  fi
done

podman exec "${env_args[@]}" "${DEV_CONTAINER}" bun run --cwd /workspace/apps/api integration:test
