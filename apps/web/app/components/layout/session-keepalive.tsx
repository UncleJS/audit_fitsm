// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

"use client";

import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { formatLocalTimestamp } from "../../lib/date-format";
import { useSessionKeepalive } from "../../lib/use-session-keepalive";

const UNAUTHENTICATED_PATHS = new Set(["/login", "/logout"]);

/**
 * Refreshes the cookie session in the background on every authenticated page, and warns
 * (through an always-mounted live region) when the session is about to reach its hard end.
 */
export default function SessionKeepalive() {
  const pathname = usePathname();
  const sessionEndsAt = useSessionKeepalive(!UNAUTHENTICATED_PATHS.has(pathname ?? ""));
  const [now, setNow] = useState(() => Date.now());
  // Re-render once the hard end passes, so the warning switches to "ended" without other state changes.
  useEffect(() => {
    if (sessionEndsAt === null) return;
    const delay = sessionEndsAt - Date.now();
    if (delay <= 0) {
      setNow(Date.now());
      return;
    }
    // setTimeout overflows above 2^31-1 ms; the session cap (hours) is far below that.
    const timer = setTimeout(() => setNow(Date.now()), Math.min(delay + 250, 2_147_483_647));
    return () => clearTimeout(timer);
  }, [sessionEndsAt]);
  const ended = sessionEndsAt !== null && sessionEndsAt <= now;
  return (
    <div role="status" aria-live="polite" className={sessionEndsAt === null ? "sr-only" : "px-4 pt-4"}>
      {sessionEndsAt === null ? null : (
        <p className="mx-auto max-w-7xl rounded-2xl border border-warning/50 bg-warning/10 px-4 py-3 text-sm text-warning-fg">
          {ended
            ? "Your session has reached its time limit. Save a copy of any unsaved text and sign in again."
            : `Your session ends at ${formatLocalTimestamp(new Date(sessionEndsAt).toISOString())} and cannot be extended. Finish your changes and sign in again before then.`}
        </p>
      )}
    </div>
  );
}
