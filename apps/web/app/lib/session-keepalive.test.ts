// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

import { describe, expect, it } from "bun:test";
import {
  canExtendSession,
  type KeepaliveState,
  parseSessionInstant,
  REFRESH_ERROR_BACKOFF_BASE_MS,
  REFRESH_ERROR_BACKOFF_MAX_MS,
  refreshBackoffMs,
  sessionEndWarningAt,
  shouldRefreshOnTick,
  shouldRefreshOnVisible,
} from "./session-keepalive";

const MIN = 60 * 1000;
const base = (overrides: Partial<KeepaliveState> = {}): KeepaliveState => ({
  now: 100 * MIN,
  visible: true,
  lastActivityAt: 99 * MIN,
  lastRefreshAt: 94 * MIN,
  expiresAt: null,
  ...overrides,
});

describe("shouldRefreshOnTick", () => {
  it("refreshes an active, visible tab after the interval", () => {
    expect(shouldRefreshOnTick(base())).toBe(true);
  });

  it("waits until the interval has passed", () => {
    expect(shouldRefreshOnTick(base({ lastRefreshAt: 97 * MIN }))).toBe(false);
  });

  it("skips hidden tabs", () => {
    expect(shouldRefreshOnTick(base({ visible: false }))).toBe(false);
  });

  it("skips idle users", () => {
    expect(shouldRefreshOnTick(base({ lastActivityAt: 80 * MIN }))).toBe(false);
  });

  it("refreshes early when expiry is near", () => {
    expect(shouldRefreshOnTick(base({ lastRefreshAt: 99 * MIN, expiresAt: 102 * MIN }))).toBe(true);
  });
});

describe("shouldRefreshOnVisible", () => {
  it("refreshes when the session is close to expiry", () => {
    expect(shouldRefreshOnVisible(base({ expiresAt: 103 * MIN }))).toBe(true);
  });

  it("does not refresh when plenty of time is left", () => {
    expect(shouldRefreshOnVisible(base({ expiresAt: 112 * MIN }))).toBe(false);
  });

  it("does not refresh for idle users", () => {
    expect(shouldRefreshOnVisible(base({ lastActivityAt: 70 * MIN, expiresAt: 101 * MIN }))).toBe(false);
  });
});

describe("hard session end", () => {
  it("keeps refreshing while the hard end is far away", () => {
    expect(shouldRefreshOnTick(base({ maxExpiresAt: 200 * MIN }))).toBe(true);
  });

  it("stops refreshing once the hard end has passed", () => {
    expect(canExtendSession(base({ maxExpiresAt: 100 * MIN }))).toBe(false);
    expect(shouldRefreshOnTick(base({ maxExpiresAt: 99 * MIN, expiresAt: 101 * MIN }))).toBe(false);
    expect(shouldRefreshOnVisible(base({ maxExpiresAt: 99 * MIN, expiresAt: 101 * MIN }))).toBe(false);
  });

  it("stops refreshing when the current expiry already reaches the hard end", () => {
    const state = base({ expiresAt: 103 * MIN, maxExpiresAt: 103 * MIN });
    expect(canExtendSession(state)).toBe(false);
    expect(shouldRefreshOnTick(state)).toBe(false);
  });

  it("still refreshes near expiry when the hard end is later", () => {
    expect(shouldRefreshOnTick(base({ lastRefreshAt: 99 * MIN, expiresAt: 102 * MIN, maxExpiresAt: 150 * MIN }))).toBe(
      true,
    );
  });

  it("warns only within the warning window, and keeps warning after the end", () => {
    expect(sessionEndWarningAt(100 * MIN, null)).toBeNull();
    expect(sessionEndWarningAt(100 * MIN, 106 * MIN)).toBeNull();
    expect(sessionEndWarningAt(100 * MIN, 105 * MIN)).toBe(105 * MIN);
    expect(sessionEndWarningAt(100 * MIN, 90 * MIN)).toBe(90 * MIN);
  });

  it("parses API instants and rejects junk", () => {
    expect(parseSessionInstant("2026-12-04T10:00:00Z")).toBe(Date.UTC(2026, 11, 4, 10, 0, 0));
    expect(parseSessionInstant(null)).toBeNull();
    expect(parseSessionInstant("")).toBeNull();
    expect(parseSessionInstant("tomorrow")).toBeNull();
    expect(parseSessionInstant(42)).toBeNull();
  });
});

describe("refresh error backoff", () => {
  it("skips refreshes until the backoff has passed", () => {
    expect(shouldRefreshOnTick(base({ retryAfter: 101 * MIN }))).toBe(false);
    expect(shouldRefreshOnVisible(base({ expiresAt: 101 * MIN, retryAfter: 101 * MIN }))).toBe(false);
    expect(shouldRefreshOnTick(base({ retryAfter: 100 * MIN }))).toBe(true);
  });

  it("doubles per failure up to the cap", () => {
    expect(refreshBackoffMs(1)).toBe(REFRESH_ERROR_BACKOFF_BASE_MS);
    expect(refreshBackoffMs(2)).toBe(2 * REFRESH_ERROR_BACKOFF_BASE_MS);
    expect(refreshBackoffMs(3)).toBe(4 * REFRESH_ERROR_BACKOFF_BASE_MS);
    expect(refreshBackoffMs(50)).toBe(REFRESH_ERROR_BACKOFF_MAX_MS);
    expect(refreshBackoffMs(0)).toBe(REFRESH_ERROR_BACKOFF_BASE_MS);
  });
});
