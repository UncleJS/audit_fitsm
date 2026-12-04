// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

/**
 * Sessions have a sliding expiry (`exp`, renewed by /auth/refresh) and an absolute lifetime anchored at the
 * login time (`authTime`, epoch seconds). Neither a refresh nor a sign-in token may outlive authTime + maxAge.
 */

/** Reads the `authTime` claim as positive integer epoch seconds, or null when missing/invalid. */
export const authTimeOf = (claims: Record<string, unknown>): number | null => {
  const value = Number(claims.authTime);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
};

/** Epoch seconds at which the session must end regardless of refreshes. */
export const sessionHardExpirySec = (authTimeSec: number, maxAgeSec: number): number => authTimeSec + maxAgeSec;

/** True once `nowSec` reaches the absolute session lifetime. */
export const isPastSessionMaxAge = (nowSec: number, authTimeSec: number, maxAgeSec: number): boolean =>
  nowSec >= sessionHardExpirySec(authTimeSec, maxAgeSec);

/**
 * Expiry for a newly signed token: `now + ttl`, capped at authTime + maxAge. Returns null when the session has
 * already reached its absolute lifetime (the caller must refuse to sign and clear the cookie).
 */
export const nextTokenExpiry = (
  nowSec: number,
  authTimeSec: number,
  ttlSec: number,
  maxAgeSec: number,
): { exp: number; expiresInSec: number } | null => {
  if (isPastSessionMaxAge(nowSec, authTimeSec, maxAgeSec)) return null;
  const exp = Math.min(nowSec + ttlSec, sessionHardExpirySec(authTimeSec, maxAgeSec));
  return { exp, expiresInSec: exp - nowSec };
};

/** Epoch seconds -> ISO 8601 UTC without fractional seconds (`2026-11-08T14:05:09Z`). */
export const epochSecToIso = (sec: number): string => new Date(sec * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
