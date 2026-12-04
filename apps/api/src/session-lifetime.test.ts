// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { describe, expect, it } from "bun:test";
import {
  authTimeOf,
  epochSecToIso,
  isPastSessionMaxAge,
  nextTokenExpiry,
  sessionHardExpirySec,
} from "./session-lifetime";

describe("authTimeOf", () => {
  it("reads positive integer seconds", () => {
    expect(authTimeOf({ authTime: 1_700_000_000 })).toBe(1_700_000_000);
    expect(authTimeOf({ authTime: "1700000000" })).toBe(1_700_000_000);
  });

  it("returns null for missing or invalid claims", () => {
    expect(authTimeOf({})).toBeNull();
    expect(authTimeOf({ authTime: 0 })).toBeNull();
    expect(authTimeOf({ authTime: -5 })).toBeNull();
    expect(authTimeOf({ authTime: 1.5 })).toBeNull();
    expect(authTimeOf({ authTime: "abc" })).toBeNull();
    expect(authTimeOf({ authTime: null })).toBeNull();
  });
});

describe("session lifetime", () => {
  const authTime = 1_000_000;
  const maxAge = 43_200;

  it("computes the hard expiry and when it is reached", () => {
    expect(sessionHardExpirySec(authTime, maxAge)).toBe(authTime + maxAge);
    expect(isPastSessionMaxAge(authTime + maxAge - 1, authTime, maxAge)).toBe(false);
    expect(isPastSessionMaxAge(authTime + maxAge, authTime, maxAge)).toBe(true);
  });

  it("gives a full TTL early in the session", () => {
    expect(nextTokenExpiry(authTime + 10, authTime, 900, maxAge)).toEqual({ exp: authTime + 910, expiresInSec: 900 });
  });

  it("caps the token expiry at authTime + maxAge", () => {
    const now = authTime + maxAge - 100;
    expect(nextTokenExpiry(now, authTime, 900, maxAge)).toEqual({ exp: authTime + maxAge, expiresInSec: 100 });
  });

  it("refuses to sign at or past the absolute lifetime", () => {
    expect(nextTokenExpiry(authTime + maxAge, authTime, 900, maxAge)).toBeNull();
    expect(nextTokenExpiry(authTime + maxAge + 1, authTime, 900, maxAge)).toBeNull();
  });

  it("never lets exp exceed the hard expiry", () => {
    for (let offset = 0; offset < maxAge; offset += 997) {
      const next = nextTokenExpiry(authTime + offset, authTime, 900, maxAge);
      expect(next).not.toBeNull();
      expect(next?.exp ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(authTime + maxAge);
    }
  });

  it("formats epoch seconds as ISO 8601 UTC without fractions", () => {
    expect(epochSecToIso(Date.UTC(2026, 10, 8, 14, 5, 9) / 1000)).toBe("2026-11-08T14:05:09Z");
  });
});
