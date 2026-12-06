// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import PageSection from "./components/layout/page-section";
import PageShell from "./components/layout/page-shell";
import ThemeToggle from "./components/layout/theme-toggle";

export const metadata = { title: "Page not found" };

/** 404 page: rendered inside the root layout, so it gets the shared theme and license footer. */
export default function NotFound() {
  return (
    <>
      <div className="flex justify-end px-4 pt-4 sm:px-6 lg:px-8">
        <ThemeToggle />
      </div>
      <PageShell>
        <PageSection
          headingLevel={1}
          title="Page not found"
          eyebrow="Error 404"
          description="The page you asked for does not exist, or the link is out of date."
        >
          <Link
            href="/"
            className="inline-flex w-fit items-center gap-2 rounded-xl border border-border-strong bg-surface-2 px-4 py-2 text-sm font-medium text-fg hover:bg-surface-3"
          >
            <ArrowLeft className="size-4" aria-hidden="true" /> Back to clients
          </Link>
        </PageSection>
      </PageShell>
    </>
  );
}
