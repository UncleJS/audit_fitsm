#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 UncleJS
#
# Import a tar file made by backup-evidence.sh into the evidence volume with `podman volume import`.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
# shellcheck source=scripts/common.sh
source scripts/common.sh

usage() {
  cat <<USAGE
Usage: scripts/restore-evidence.sh <backup.tar>

Imports <backup.tar> (from scripts/backup-evidence.sh) into the ${EVIDENCE_DATA_VOLUME}
volume with 'podman volume import'. The pod must be stopped (scripts/stop.sh).
Restore the database backup taken together with it (scripts/restore-db.sh).

Files in the backup overwrite files with the same name; files already in the
volume that are not in the backup are kept. The API never deletes a stored file
that has no database row: it logs such files as orphans. Running the import
again gives the same result. The volume is created through its Quadlet unit if
it does not exist yet (scripts/install.sh must have been run).

  -h, --help  show this help
USAGE
}

INPUT=""
for arg in "$@"; do
  case "${arg}" in
    -h|--help) usage; exit 0 ;;
    -*) printf 'Unknown option: %s\n' "${arg}" >&2; usage >&2; exit 2 ;;
    *) [[ -z "${INPUT}" ]] || { usage >&2; exit 2; }; INPUT="${arg}" ;;
  esac
done
[[ -n "${INPUT}" ]] || { usage >&2; exit 2; }
[[ -f "${INPUT}" ]] || die "no such file: ${INPUT}"

require_prereqs
if ! podman volume exists "${EVIDENCE_DATA_VOLUME}"; then
  unit_installed "${EVIDENCE_DATA_VOLUME}.volume" || die "the ${EVIDENCE_DATA_VOLUME} Quadlet unit is not installed: run scripts/install.sh first"
  systemctl --user start "${EVIDENCE_DATA_VOLUME}-volume.service"
fi
require_volume_idle "${EVIDENCE_DATA_VOLUME}"

podman volume import "${EVIDENCE_DATA_VOLUME}" "${INPUT}"
log "imported ${INPUT} into ${EVIDENCE_DATA_VOLUME}; start the pod with scripts/start.sh"
