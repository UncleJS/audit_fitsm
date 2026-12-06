#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 UncleJS
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage: scripts/health-readiness.sh [basic|extended|strict]

Runs the API health/readiness checks inside the audit-fitsm-dev container (default: strict).
strict mode signs in, so pass the bootstrapped admin with TEST_ADMIN_EMAIL and
TEST_ADMIN_PASSWORD (forwarded into the container). Point it at another API with API_BASE_URL.
USAGE
}

MODE="${1:-strict}"

case "${MODE}" in
  -h|--help)
    usage
    exit 0
    ;;
  basic|extended|strict)
    ;;
  *)
    usage >&2
    exit 1
    ;;
esac

# shellcheck source=scripts/common.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/common.sh"

env_args=()
for var in TEST_ADMIN_EMAIL TEST_ADMIN_PASSWORD API_BASE_URL; do
  if [[ -n "${!var:-}" ]]; then
    env_args+=(-e "${var}")
  fi
done

podman exec "${env_args[@]}" "${DEV_CONTAINER}" bun run --cwd /workspace/apps/api health:readiness -- "${MODE}"
