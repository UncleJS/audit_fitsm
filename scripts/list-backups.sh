#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 UncleJS
set -euo pipefail

podman exec audit-fitsm-dev sh -lc 'ls -lh /workspace/data/backups/*.zip 2>/dev/null || echo "No backups found"'
