// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

export default function Loading() {
  return (
    <main id="main" tabIndex={-1} className="mx-auto w-full px-4 py-10 sm:px-6 lg:px-8">
      <p className="text-sm text-fg-secondary" role="status">
        Loading…
      </p>
    </main>
  );
}
