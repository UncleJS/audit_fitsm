#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 UncleJS
set -euo pipefail

podman exec audit-fitsm-dev bun run --cwd /workspace/apps/api db:migrate
