// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

"use client";

export default function AppError({ reset }: { error: Error; reset: () => void }) {
  return (
    <main id="main" tabIndex={-1} className="mx-auto w-full px-4 py-10 sm:px-6 lg:px-8">
      <h1 className="text-xl font-semibold text-fg">Something went wrong</h1>
      <p className="mt-2 text-sm text-fg-secondary" role="alert">
        The page could not be displayed. Try again.
      </p>
      <button
        type="button"
        className="mt-4 rounded-xl border border-border-strong px-3 py-2 text-sm text-fg"
        onClick={() => reset()}
      >
        Try again
      </button>
    </main>
  );
}
