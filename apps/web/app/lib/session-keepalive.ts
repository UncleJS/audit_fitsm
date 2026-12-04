// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

import { parseUtcTimestamp } from "./date-format";

export const SESSION_REFRESH_INTERVAL_MS = 5 * 60 * 1000;
export const SESSION_ACTIVITY_WINDOW_MS = 15 * 60 * 1000;
export const SESSION_NEAR_EXPIRY_MS = 5 * 60 * 1000;
/** How long before the hard session end the user is warned to save and sign in again. */
export const SESSION_MAX_WARNING_MS = 5 * 60 * 1000;
export const REFRESH_ERROR_BACKOFF_BASE_MS = 30 * 1000;
export const REFRESH_ERROR_BACKOFF_MAX_MS = 5 * 60 * 1000;

export type KeepaliveState = {
  now: number;
  visible: boolean;
  lastActivityAt: number;
  /** 0 when no refresh has happened yet in this tab. */
  lastRefreshAt: number;
  /** Epoch ms when the session is known to expire, or null when unknown. */
  expiresAt: number | null;
  /** Epoch ms of the hard session end (refresh cannot extend past it), or null when unknown. */
  maxExpiresAt?: number | null;
  /** Epoch ms before which no refresh is attempted (backoff after a failed refresh); 0 for none. */
  retryAfter?: number;
};

/**
 * Whether a refresh could still extend the session: false past the hard end, or once the
 * current expiry already reaches it (the server caps expiry at the hard end).
 */
export const canExtendSession = (state: KeepaliveState): boolean => {
  const max = state.maxExpiresAt ?? null;
  if (max === null) return true;
  if (state.now >= max) return false;
  return state.expiresAt === null || state.expiresAt < max;
};

const blocked = (state: KeepaliveState): boolean => !canExtendSession(state) || state.now < (state.retryAfter ?? 0);

/** Periodic check: refresh every interval while the tab is visible and the user was recently active. */
export const shouldRefreshOnTick = (state: KeepaliveState): boolean => {
  if (!state.visible || blocked(state)) return false;
  if (state.now - state.lastActivityAt >= SESSION_ACTIVITY_WINDOW_MS) return false;
  if (state.expiresAt !== null && state.expiresAt - state.now < SESSION_NEAR_EXPIRY_MS) return true;
  return state.now - state.lastRefreshAt >= SESSION_REFRESH_INTERVAL_MS;
};

/** Visibility regained: refresh only when the session is near (or past) expiry, or its expiry is unknown and stale. */
export const shouldRefreshOnVisible = (state: KeepaliveState): boolean => {
  if (blocked(state)) return false;
  if (state.now - state.lastActivityAt >= SESSION_ACTIVITY_WINDOW_MS) return false;
  if (state.expiresAt !== null) return state.expiresAt - state.now < SESSION_NEAR_EXPIRY_MS;
  return state.now - state.lastRefreshAt >= SESSION_REFRESH_INTERVAL_MS;
};

/** Exponential backoff after `failures` consecutive non-401 refresh failures (1 = first failure). */
export const refreshBackoffMs = (failures: number): number => {
  const exponent = Math.max(0, Math.min(Math.floor(failures) - 1, 10));
  return Math.min(REFRESH_ERROR_BACKOFF_MAX_MS, REFRESH_ERROR_BACKOFF_BASE_MS * 2 ** exponent);
};

/**
 * The hard session end to warn about, or null: returned once the end is within
 * SESSION_MAX_WARNING_MS (and also after it passed, so the warning stays up).
 */
export const sessionEndWarningAt = (now: number, maxExpiresAt: number | null | undefined): number | null => {
  if (maxExpiresAt === null || maxExpiresAt === undefined) return null;
  return maxExpiresAt - now <= SESSION_MAX_WARNING_MS ? maxExpiresAt : null;
};

/** Parses an API session instant (ISO-8601 UTC) to epoch ms, or null when missing/invalid. */
export const parseSessionInstant = (value: unknown): number | null =>
  typeof value === "string" && value.trim() ? parseUtcTimestamp(value.trim()) : null;
