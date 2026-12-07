#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 UncleJS
#
# Export the evidence volume (uploaded attachment files) to a tar file with `podman volume export`.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
# shellcheck source=scripts/common.sh
source scripts/common.sh

usage() {
  cat <<USAGE
Usage: scripts/backup-evidence.sh <output.tar>

Exports the ${EVIDENCE_DATA_VOLUME} volume (evidence attachment files) to <output.tar>
with 'podman volume export'. The pod must be stopped (scripts/stop.sh), so the
files match the database backup taken at the same time (scripts/backup-db.sh
runs while the pod is up: take it just before stopping). An existing
<output.tar> is replaced. Restore with scripts/restore-evidence.sh.

  -h, --help  show this help
USAGE
}

OUTPUT=""
for arg in "$@"; do
  case "${arg}" in
    -h|--help) usage; exit 0 ;;
    -*) printf 'Unknown option: %s\n' "${arg}" >&2; usage >&2; exit 2 ;;
    *) [[ -z "${OUTPUT}" ]] || { usage >&2; exit 2; }; OUTPUT="${arg}" ;;
  esac
done
[[ -n "${OUTPUT}" ]] || { usage >&2; exit 2; }

require_prereqs
podman volume exists "${EVIDENCE_DATA_VOLUME}" || die "volume ${EVIDENCE_DATA_VOLUME} does not exist (nothing to back up)"
require_volume_idle "${EVIDENCE_DATA_VOLUME}"

partial="${OUTPUT}.partial"
rm -f -- "${partial}"
podman volume export "${EVIDENCE_DATA_VOLUME}" --output "${partial}"
mv -f -- "${partial}" "${OUTPUT}"
log "exported ${EVIDENCE_DATA_VOLUME} to ${OUTPUT} ($(du -h -- "${OUTPUT}" | cut -f1))"
