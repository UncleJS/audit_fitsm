#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 UncleJS
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

usage() {
  cat <<'EOF'
Usage: scripts/check-ui-date-inputs.sh

Fails if the web UI uses any native date/time input (type="date", "time", "datetime-local",
"month" or "week") or opens a native picker with showPicker(). Browsers render those in the
locale format; use apps/web/app/components/date-only-input.tsx (text field + custom calendar).
EOF
}

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  usage
  exit 0
fi

# No exceptions: the date field's calendar is custom, so no file may use a native picker.
FORBIDDEN_MATCHES="$(grep -rnE \
  -e "type=[\"'{]*(date|time|datetime-local|month|week)[\"'}]" \
  -e 'showPicker\(' \
  apps/web/app \
  --exclude-dir=node_modules --exclude-dir=.next --exclude-dir=.next-dev || true)"

if [[ -n "${FORBIDDEN_MATCHES}" ]]; then
  printf "Forbidden native date/time input usage found:\n" >&2
  printf "%s\n" "${FORBIDDEN_MATCHES}" >&2
  exit 1
fi

printf "UI date input policy check passed.\n"
