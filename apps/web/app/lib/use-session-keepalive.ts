// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

"use client";

import { useEffect, useState } from "react";
import { apiFetch, ensureSession } from "./api";
import {
  type KeepaliveState,
  parseSessionInstant,
  refreshBackoffMs,
  sessionEndWarningAt,
  shouldRefreshOnTick,
  shouldRefreshOnVisible,
} from "./session-keepalive";

const TICK_MS = 30 * 1000;
const ACTIVITY_EVENTS = ["pointerdown", "keydown", "wheel", "touchstart"] as const;

/**
 * Keeps the 15-minute cookie session alive while the user is working:
 * POST /auth/refresh every 5 minutes while the tab is visible and the user was active
 * in the last 15 minutes, and on visibility regain when the session is close to expiry.
 * Expiry and the hard session end are seeded from /me; refreshing stops at the hard end,
 * and failed refreshes back off exponentially.
 *
 * Returns the hard session end (epoch ms) once it is close, so the UI can warn; otherwise null.
 */
export function useSessionKeepalive(enabled: boolean): number | null {
  const [sessionEndsAt, setSessionEndsAt] = useState<number | null>(null);

  useEffect(() => {
    if (!enabled || typeof window === "undefined") {
      setSessionEndsAt(null);
      return;
    }

    let lastActivityAt = Date.now();
    let lastRefreshAt = 0;
    let expiresAt: number | null = null;
    let maxExpiresAt: number | null = null;
    let retryAfter = 0;
    let failures = 0;
    let inFlight = false;
    let stopped = false;

    const snapshot = (): KeepaliveState => ({
      now: Date.now(),
      visible: document.visibilityState === "visible",
      lastActivityAt,
      lastRefreshAt,
      expiresAt,
      maxExpiresAt,
      retryAfter,
    });

    const updateWarning = () => {
      const next = sessionEndWarningAt(Date.now(), maxExpiresAt);
      setSessionEndsAt((current) => (current === next ? current : next));
    };

    const fail = () => {
      failures += 1;
      retryAfter = Date.now() + refreshBackoffMs(failures);
    };

    const refresh = async () => {
      if (inFlight || stopped) return;
      inFlight = true;
      try {
        const res = await apiFetch("/auth/refresh", { method: "POST" });
        if (res.ok) {
          const body = (await res.json().catch(() => ({}))) as { expiresInSec?: unknown };
          lastRefreshAt = Date.now();
          failures = 0;
          retryAfter = 0;
          const ttl = Number(body.expiresInSec);
          expiresAt = Number.isFinite(ttl) && ttl > 0 ? lastRefreshAt + ttl * 1000 : null;
          if (expiresAt !== null && maxExpiresAt !== null) expiresAt = Math.min(expiresAt, maxExpiresAt);
        } else if (res.status === 401) {
          // Session is gone; the next authenticated request redirects to login.
          stopped = true;
        } else {
          fail();
        }
      } catch {
        fail();
      } finally {
        inFlight = false;
      }
    };

    // Seed expiry and the hard end from /me so the first decisions are informed.
    void ensureSession()
      .then((me) => {
        if (stopped || !me) return;
        expiresAt = parseSessionInstant(me.sessionExpiresAt);
        maxExpiresAt = parseSessionInstant(me.sessionMaxExpiresAt);
        updateWarning();
      })
      .catch(() => {
        // Unknown expiry: the interval-based refresh still applies.
      });

    const markActive = () => {
      lastActivityAt = Date.now();
    };
    const onVisibility = () => {
      if (document.visibilityState !== "visible") return;
      updateWarning();
      if (shouldRefreshOnVisible(snapshot())) void refresh();
    };

    for (const name of ACTIVITY_EVENTS) window.addEventListener(name, markActive, { passive: true, capture: true });
    document.addEventListener("visibilitychange", onVisibility);
    const interval = window.setInterval(() => {
      updateWarning();
      if (shouldRefreshOnTick(snapshot())) void refresh();
    }, TICK_MS);

    return () => {
      stopped = true;
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisibility);
      for (const name of ACTIVITY_EVENTS) window.removeEventListener(name, markActive, { capture: true });
    };
  }, [enabled]);

  return sessionEndsAt;
}
