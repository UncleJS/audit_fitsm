// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  bucketKeyHash,
  checkIpRequestRateLimit,
  checkLoginEmailRateLimit,
  checkLoginIpRateLimit,
  checkProtectedRateLimit,
  checkRateLimit,
  checkRequestRateLimit,
  checkRouteRequestRateLimit,
  clientAddress,
  clientSourceOf,
  createMemoryBucketStore,
  createMemoryTrustedSourceStore,
  DAY_MS,
  DEFAULT_MAX_BUCKETS,
  decideConsume,
  loginSourceHash,
  loginSourceOf,
  normalizeBucketSpec,
  normalizeRoutePath,
  rateLimitBucketCount,
  recordLoginSuccess,
  resetRateLimits,
  setRateLimitMaxBuckets,
  UNMATCHED_ROUTE,
} from "./rate-limit";

afterEach(() => {
  setRateLimitMaxBuckets(DEFAULT_MAX_BUCKETS);
  resetRateLimits();
});

/** Controllable clock for window-expiry tests. */
const fakeClock = (start = 1_800_000_000_000) => {
  let time = start;
  return {
    now: () => time,
    advance: (ms: number): void => {
      time += ms;
    },
  };
};

describe("checkRateLimit", () => {
  it("blocks once the window is exhausted", () => {
    resetRateLimits();
    expect(checkRateLimit("login-test", 60_000, 2).allowed).toBe(true);
    expect(checkRateLimit("login-test", 60_000, 2).allowed).toBe(true);
    const blocked = checkRateLimit("login-test", 60_000, 2);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSec).toBeGreaterThan(0);
  });

  it("caps the number of buckets by dropping the oldest", () => {
    resetRateLimits();
    setRateLimitMaxBuckets(3);
    for (const key of ["a", "b", "c", "d", "e"]) {
      checkRateLimit(key, 60_000, 1);
    }
    expect(rateLimitBucketCount()).toBe(3);
    // "a" was evicted, so it gets a fresh bucket instead of being limited.
    expect(checkRateLimit("a", 60_000, 1).allowed).toBe(true);
    // "e" is still tracked and limited.
    expect(checkRateLimit("e", 60_000, 1).allowed).toBe(false);
  });

  it("keeps protected (login) buckets when the general map is flooded or reset", async () => {
    const store = createMemoryBucketStore();
    setRateLimitMaxBuckets(3);
    expect((await checkProtectedRateLimit(store, "login-ip:1.2.3.4", 60_000, 1)).allowed).toBe(true);
    for (let i = 0; i < 50; i += 1) {
      checkRateLimit(`1.2.3.4:GET:/junk${i}`, 60_000, 1);
    }
    resetRateLimits();
    expect((await checkProtectedRateLimit(store, "login-ip:1.2.3.4", 60_000, 1)).allowed).toBe(false);
  });
});

describe("checkRequestRateLimit", () => {
  const limits = { windowMs: 60_000, maxRequests: 100, maxRequestsPerIp: 5 };

  it("trips the IP-wide cap across different routes", () => {
    for (let i = 0; i < 5; i += 1) {
      expect(checkRequestRateLimit("198.51.100.1", "GET", `/route${i}`, limits).allowed).toBe(true);
    }
    const blocked = checkRequestRateLimit("198.51.100.1", "GET", "/another", limits);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSec).toBeGreaterThan(0);
    // Other clients are unaffected.
    expect(checkRequestRateLimit("198.51.100.2", "GET", "/route0", limits).allowed).toBe(true);
  });

  it("still applies the per-route cap below the IP-wide cap", () => {
    const routeLimits = { windowMs: 60_000, maxRequests: 2, maxRequestsPerIp: 100 };
    expect(checkRequestRateLimit("198.51.100.3", "GET", "/clients", routeLimits).allowed).toBe(true);
    expect(checkRequestRateLimit("198.51.100.3", "GET", "/clients", routeLimits).allowed).toBe(true);
    expect(checkRequestRateLimit("198.51.100.3", "GET", "/clients", routeLimits).allowed).toBe(false);
    expect(checkRequestRateLimit("198.51.100.3", "POST", "/clients", routeLimits).allowed).toBe(true);
  });

  it("keys the IP-wide bucket on the IPv6 /64, so rotating addresses inside it does not help", () => {
    for (let i = 1; i <= 5; i += 1) {
      expect(checkRequestRateLimit(`2001:db8:1:2::${i}`, "GET", `/route${i}`, limits).allowed).toBe(true);
    }
    expect(checkRequestRateLimit("2001:db8:1:2:ffff:eeee:dddd:cccc", "GET", "/route9", limits).allowed).toBe(false);
    // Another /64 is another client.
    expect(checkRequestRateLimit("2001:db8:1:3::1", "GET", "/route1", limits).allowed).toBe(true);
  });

  it("keys the per-route bucket on the IPv6 /64 too", () => {
    const routeLimits = { windowMs: 60_000, maxRequests: 2, maxRequestsPerIp: 100 };
    expect(checkRequestRateLimit("2001:db8:5:6::1", "GET", "/clients", routeLimits).allowed).toBe(true);
    expect(checkRequestRateLimit("2001:db8:5:6::2", "GET", "/clients", routeLimits).allowed).toBe(true);
    expect(checkRequestRateLimit("2001:db8:5:6::3", "GET", "/clients", routeLimits).allowed).toBe(false);
    expect(checkRequestRateLimit("[2001:db8:5:6::4]", "GET", "/clients", routeLimits).allowed).toBe(false);
    expect(checkRequestRateLimit("2001:db8:5:7::1", "GET", "/clients", routeLimits).allowed).toBe(true);
  });

  it("keeps IPv4 clients per address, and IPv4-mapped IPv6 as the same address", () => {
    const ipLimits = { windowMs: 60_000, maxRequests: 100, maxRequestsPerIp: 1 };
    expect(checkRequestRateLimit("192.0.2.1", "GET", "/a", ipLimits).allowed).toBe(true);
    expect(checkRequestRateLimit("::ffff:192.0.2.1", "GET", "/a", ipLimits).allowed).toBe(false);
    expect(checkRequestRateLimit("192.0.2.2", "GET", "/a", ipLimits).allowed).toBe(true);
  });
});

describe("checkIpRequestRateLimit / checkRouteRequestRateLimit", () => {
  const limits = { windowMs: 60_000, maxRequests: 2, maxRequestsPerIp: 3 };

  it("counts the IP-wide and per-route buckets separately", () => {
    expect(checkIpRequestRateLimit("203.0.113.1", limits).allowed).toBe(true);
    expect(checkIpRequestRateLimit("203.0.113.1", limits).allowed).toBe(true);
    expect(checkIpRequestRateLimit("203.0.113.1", limits).allowed).toBe(true);
    expect(checkIpRequestRateLimit("203.0.113.1", limits).allowed).toBe(false);
    // The per-route bucket has not been touched by the IP-wide checks.
    expect(checkRouteRequestRateLimit("203.0.113.1", "GET", "/clients", limits).allowed).toBe(true);
  });

  it("gives all unmatched paths one bucket per source and method", () => {
    expect(checkRouteRequestRateLimit("203.0.113.2", "GET", UNMATCHED_ROUTE, limits).allowed).toBe(true);
    expect(checkRouteRequestRateLimit("203.0.113.2", "GET", UNMATCHED_ROUTE, limits).allowed).toBe(true);
    expect(checkRouteRequestRateLimit("203.0.113.2", "GET", UNMATCHED_ROUTE, limits).allowed).toBe(false);
    expect(checkRouteRequestRateLimit("203.0.113.2", "POST", UNMATCHED_ROUTE, limits).allowed).toBe(true);
  });

  it("treats the method case-insensitively", () => {
    expect(checkRouteRequestRateLimit("203.0.113.3", "get", "/x", limits).allowed).toBe(true);
    expect(checkRouteRequestRateLimit("203.0.113.3", "GET", "/x", limits).allowed).toBe(true);
    expect(checkRouteRequestRateLimit("203.0.113.3", "Get", "/x", limits).allowed).toBe(false);
  });
});

describe("clientSourceOf", () => {
  it("is the same function the login limits use", () => {
    expect(clientSourceOf).toBe(loginSourceOf);
    expect(clientSourceOf("2001:db8:1:2::9")).toBe("2001:db8:1:2::/64");
    expect(clientSourceOf("192.0.2.10")).toBe("192.0.2.10");
    expect(clientSourceOf("local")).toBe("local");
  });
});

describe("decideConsume", () => {
  const spec = (maxRequests: number, enforce = true) =>
    normalizeBucketSpec({ key: "k", windowMs: 60_000, maxRequests, enforce });

  it("counts every bucket below its max when all enforced buckets have room", () => {
    const decision = decideConsume(
      [spec(3), spec(5)],
      [
        { count: 2, remainingMs: 10_000 },
        { count: 0, remainingMs: 60_000 },
      ],
    );
    expect(decision.result).toEqual({ allowed: true });
    expect(decision.increment).toEqual([true, true]);
  });

  it("counts nothing when any enforced bucket is full and retries after the longest blocking window", () => {
    const decision = decideConsume(
      [spec(3), spec(2)],
      [
        { count: 3, remainingMs: 4_200 },
        { count: 2, remainingMs: 9_001 },
      ],
    );
    expect(decision.result).toEqual({ allowed: false, retryAfterSec: 10 });
    expect(decision.increment).toEqual([false, false]);
  });

  it("never blocks on an unenforced bucket and keeps it capped at its max", () => {
    const decision = decideConsume(
      [spec(3), spec(2, false)],
      [
        { count: 1, remainingMs: 1_000 },
        { count: 2, remainingMs: 1_000 },
      ],
    );
    expect(decision.result).toEqual({ allowed: true });
    expect(decision.increment).toEqual([true, false]);
  });

  it("applies the same floors as the in-memory limiter", () => {
    expect(normalizeBucketSpec({ key: "k", windowMs: 10, maxRequests: 0 })).toEqual({
      key: "k",
      windowMs: 1000,
      maxRequests: 1,
      enforce: true,
    });
  });
});

describe("memory bucket store", () => {
  it("starts a fresh window once the old one expires", async () => {
    const clock = fakeClock();
    const store = createMemoryBucketStore(clock.now);
    expect((await checkProtectedRateLimit(store, "pdf-export:1", 60_000, 1)).allowed).toBe(true);
    const blocked = await checkProtectedRateLimit(store, "pdf-export:1", 60_000, 1);
    expect(blocked).toEqual({ allowed: false, retryAfterSec: 60 });
    clock.advance(30_000);
    expect((await checkProtectedRateLimit(store, "pdf-export:1", 60_000, 1)).retryAfterSec).toBe(30);
    clock.advance(30_000);
    expect((await checkProtectedRateLimit(store, "pdf-export:1", 60_000, 1)).allowed).toBe(true);
  });

  it("does not count blocked attempts", async () => {
    const store = createMemoryBucketStore();
    await checkProtectedRateLimit(store, "k", 60_000, 2);
    await checkProtectedRateLimit(store, "k", 60_000, 2);
    for (let i = 0; i < 5; i += 1) await checkProtectedRateLimit(store, "k", 60_000, 2);
    expect(store.count("k")).toBe(2);
  });

  it("reports which buckets were counted, in input order", async () => {
    const store = createMemoryBucketStore();
    await checkProtectedRateLimit(store, "full", 60_000, 1);
    const result = await store.consume([
      { key: "fresh", windowMs: 60_000, maxRequests: 5 },
      { key: "full", windowMs: 60_000, maxRequests: 1, enforce: false },
    ]);
    expect(result).toEqual({ allowed: true, counted: [true, false] });
    const blocked = await store.consume([
      { key: "fresh", windowMs: 60_000, maxRequests: 5 },
      { key: "full", windowMs: 60_000, maxRequests: 1 },
    ]);
    expect(blocked.allowed).toBe(false);
    expect(blocked.counted).toEqual([false, false]);
  });

  it("allows exactly max out of many concurrent attempts", async () => {
    const store = createMemoryBucketStore();
    const results = await Promise.all(
      Array.from({ length: 25 }, () => checkProtectedRateLimit(store, "pdf-export:7", 60_000, 5)),
    );
    expect(results.filter((result) => result.allowed)).toHaveLength(5);
  });

  it("refunds only live buckets and never below zero", async () => {
    const clock = fakeClock();
    const store = createMemoryBucketStore(clock.now);
    await store.refund("missing");
    expect(store.count("missing")).toBe(0);
    await checkProtectedRateLimit(store, "k", 60_000, 5);
    await store.refund("k");
    await store.refund("k");
    expect(store.count("k")).toBe(0);
  });

  it("purges expired buckets", async () => {
    const clock = fakeClock();
    const store = createMemoryBucketStore(clock.now);
    await checkProtectedRateLimit(store, "a", 1_000, 5);
    await checkProtectedRateLimit(store, "b", 60_000, 5);
    clock.advance(2_000);
    expect(await store.purgeExpired()).toBe(1);
    expect(store.size()).toBe(1);
  });
});

describe("bucketKeyHash", () => {
  it("stores a keyed SHA-256 hex digest, never the raw key", () => {
    const hash = bucketKeyHash("login-email:victim@example.com", "secret-a");
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain("victim");
    expect(bucketKeyHash("login-email:victim@example.com", "secret-a")).toBe(hash);
    expect(bucketKeyHash("login-email:victim@example.com", "secret-b")).not.toBe(hash);
    expect(bucketKeyHash("login-email:other@example.com", "secret-a")).not.toBe(hash);
  });
});

describe("login rate limits", () => {
  const limits = { windowMs: 60_000, maxRequestsPerIp: 1000, maxRequestsPerEmailIp: 3, maxRequestsPerEmailGlobal: 10 };
  const victim = "victim@example.com";
  let store: ReturnType<typeof createMemoryBucketStore>;
  const emailCheck = (email: string, ip: string, trustedSource = false) =>
    checkLoginEmailRateLimit(store, email, ip, limits, { trustedSource });
  const allowed = async (email: string, ip: string, trustedSource = false) =>
    (await emailCheck(email, ip, trustedSource)).allowed;

  beforeEach(() => {
    store = createMemoryBucketStore();
  });

  it("does not lock the victim out when an attacker fails from another IP", async () => {
    for (let i = 0; i < 3; i += 1) {
      expect(await allowed(victim, "203.0.113.66")).toBe(true);
    }
    expect(await allowed(victim, "203.0.113.66")).toBe(false);
    // Different casing and whitespace map to the same bucket.
    expect(await allowed("  Victim@Example.COM ", "203.0.113.66")).toBe(false);
    expect(await allowed(victim, "192.0.2.10")).toBe(true);
  });

  it("trips the global per-email cap across many IPs", async () => {
    for (let i = 0; i < 10; i += 1) {
      expect(await allowed(victim, `203.0.113.${i}`)).toBe(true);
    }
    const blocked = await emailCheck(victim, "192.0.2.10");
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSec).toBeGreaterThan(0);
    expect(await allowed("other@example.com", "192.0.2.10")).toBe(true);
  });

  it("lets a trusted source through the tripped global cap (lockout DoS)", async () => {
    for (let i = 0; i < 10; i += 1) {
      expect(await allowed(victim, `203.0.113.${i}`)).toBe(true);
    }
    // Untrusted sources stay blocked by the backstop; the owner's trusted source is not.
    expect(await allowed(victim, "198.51.100.200")).toBe(false);
    expect(await allowed(victim, "192.0.2.10", true)).toBe(true);
    // The global bucket stays capped at its max while it is bypassed.
    expect(await allowed(victim, "198.51.100.201")).toBe(false);
  });

  it("still applies the per-(email, IP) limit to a trusted source", async () => {
    for (let i = 0; i < 3; i += 1) {
      expect(await allowed(victim, "192.0.2.10", true)).toBe(true);
    }
    const blocked = await emailCheck(victim, "192.0.2.10", true);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSec).toBeGreaterThan(0);
  });

  it("counts both email buckets atomically: a blocked attempt counts in neither", async () => {
    for (let i = 0; i < 3; i += 1) await emailCheck(victim, "203.0.113.66");
    for (let i = 0; i < 20; i += 1) await emailCheck(victim, "203.0.113.66");
    // Only the three allowed attempts reached the global bucket, so seven more IPs still get through.
    for (let i = 0; i < 7; i += 1) {
      expect(await allowed(victim, `198.51.100.${i}`)).toBe(true);
    }
    expect(await allowed(victim, "198.51.100.99")).toBe(false);
  });

  it("resets the email+IP bucket after a successful login", async () => {
    for (let i = 0; i < 2; i += 1) {
      expect(await allowed(victim, "192.0.2.10")).toBe(true);
    }
    // Third attempt succeeds.
    const success = await emailCheck(victim, "192.0.2.10");
    expect(success.allowed).toBe(true);
    await recordLoginSuccess(store, victim, "192.0.2.10", success);
    for (let i = 0; i < 3; i += 1) {
      expect(await allowed(victim, "192.0.2.10")).toBe(true);
    }
    expect(await allowed(victim, "192.0.2.10")).toBe(false);
  });

  it("does not count successful logins against the global email cap", async () => {
    for (let i = 0; i < 20; i += 1) {
      const success = await emailCheck(victim, `203.0.113.${i}`);
      expect(success).toEqual({ allowed: true, globalCounted: true });
      await recordLoginSuccess(store, victim, `203.0.113.${i}`, success);
    }
    expect(await allowed(victim, "192.0.2.10")).toBe(true);
  });

  it("does not refund the global bucket for an attempt that was not counted there", async () => {
    for (let i = 0; i < 10; i += 1) {
      expect(await allowed(victim, `203.0.113.${i}`)).toBe(true);
    }
    // The owner signs in from a trusted source while the global bucket is full: let through, not counted.
    const success = await emailCheck(victim, "192.0.2.10", true);
    expect(success).toEqual({ allowed: true, globalCounted: false });
    await recordLoginSuccess(store, victim, "192.0.2.10", success);
    // No refund happened, so the backstop still blocks untrusted sources.
    expect(await allowed(victim, "198.51.100.200")).toBe(false);
  });

  it("keys IPv6 login buckets per /64, so rotating addresses in a trusted /64 still hits the limits", async () => {
    const ipLimits = { ...limits, maxRequestsPerIp: 4 };
    // The global backstop is tripped from elsewhere, and the /64 is trusted (so the backstop does not apply).
    for (let i = 0; i < 10; i += 1) {
      expect(await allowed(victim, `203.0.113.${i}`)).toBe(true);
    }
    // Per-(email, source): three failures from three different addresses in the same /64, then blocked.
    for (let i = 1; i <= 3; i += 1) {
      expect(await allowed(victim, `2001:db8:1:2::${i}`, true)).toBe(true);
    }
    expect(await allowed(victim, "2001:db8:1:2:ffff:ffff:ffff:ffff", true)).toBe(false);
    expect(await allowed(victim, "2001:db8:1:3::1", true)).toBe(true);
    // Per-source: every address in the /64 shares one bucket.
    for (let i = 1; i <= 4; i += 1) {
      expect((await checkLoginIpRateLimit(store, `2001:db8:1:2::a:${i}`, ipLimits)).allowed).toBe(true);
    }
    expect((await checkLoginIpRateLimit(store, "2001:db8:1:2::b:1", ipLimits)).allowed).toBe(false);
    expect((await checkLoginIpRateLimit(store, "2001:db8:1:3::b:1", ipLimits)).allowed).toBe(true);
    // IPv4 stays per address.
    expect((await checkLoginIpRateLimit(store, "192.0.2.21", ipLimits)).allowed).toBe(true);
  });

  it("keeps the per-IP login bucket counting every attempt", async () => {
    const ipLimits = { ...limits, maxRequestsPerIp: 2 };
    expect((await checkLoginIpRateLimit(store, "192.0.2.20", ipLimits)).allowed).toBe(true);
    expect((await checkLoginIpRateLimit(store, "192.0.2.20", ipLimits)).allowed).toBe(true);
    expect((await checkLoginIpRateLimit(store, "192.0.2.20", ipLimits)).allowed).toBe(false);
  });

  it("keeps login email buckets when the general map is flooded", async () => {
    setRateLimitMaxBuckets(3);
    for (let i = 0; i < 3; i += 1) await emailCheck(victim, "203.0.113.66");
    for (let i = 0; i < 50; i += 1) checkRateLimit(`203.0.113.66:GET:/junk${i}`, 60_000, 1);
    expect(await allowed(victim, "203.0.113.66")).toBe(false);
  });
});

describe("trusted login sources", () => {
  it("expires trust after the retention window and prunes old entries", async () => {
    const clock = fakeClock();
    const trusted = createMemoryTrustedSourceStore(clock.now);
    const source = loginSourceHash("192.0.2.10", "secret");
    expect(await trusted.isTrusted(1, source, 90)).toBe(false);
    await trusted.markTrusted(1, source);
    expect(await trusted.isTrusted(1, source, 90)).toBe(true);
    // Trust is per account.
    expect(await trusted.isTrusted(2, source, 90)).toBe(false);
    clock.advance(91 * DAY_MS);
    expect(await trusted.isTrusted(1, source, 90)).toBe(false);
    expect(await trusted.pruneOlderThan(90)).toBe(1);
    expect(trusted.size()).toBe(0);
  });

  it("refreshes trust on every successful login", async () => {
    const clock = fakeClock();
    const trusted = createMemoryTrustedSourceStore(clock.now);
    const source = loginSourceHash("192.0.2.10", "secret");
    await trusted.markTrusted(1, source);
    clock.advance(80 * DAY_MS);
    await trusted.markTrusted(1, source);
    clock.advance(80 * DAY_MS);
    expect(await trusted.isTrusted(1, source, 90)).toBe(true);
  });
});

describe("loginSourceOf / loginSourceHash", () => {
  it("keeps IPv4 addresses and unwraps IPv4-mapped IPv6", () => {
    expect(loginSourceOf("192.0.2.10")).toBe("192.0.2.10");
    expect(loginSourceOf(" ::FFFF:192.0.2.10 ")).toBe("192.0.2.10");
  });

  it("reduces IPv6 addresses to their /64 prefix", () => {
    expect(loginSourceOf("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe("2001:db8:1:2::/64");
    expect(loginSourceOf("2001:0db8:0001:0002::1")).toBe("2001:db8:1:2::/64");
    expect(loginSourceOf("[2001:db8:1:2::ffff]")).toBe("2001:db8:1:2::/64");
    expect(loginSourceOf("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
    expect(loginSourceOf("2001:db8::")).toBe("2001:db8:0:0::/64");
    expect(loginSourceOf("::1")).toBe("0:0:0:0::/64");
    expect(loginSourceOf("64:ff9b::192.0.2.1")).toBe("64:ff9b:0:0::/64");
  });

  it("uses unparseable values verbatim", () => {
    expect(loginSourceOf("local")).toBe("local");
    expect(loginSourceOf("1:2:3")).toBe("1:2:3");
    expect(loginSourceOf("1::2::3")).toBe("1::2::3");
  });

  it("hashes with the server secret so stored values cannot be reversed by guessing IPs", () => {
    const a = loginSourceHash("2001:db8:1:2::1", "secret");
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(loginSourceHash("2001:db8:1:2:ffff::9", "secret")).toBe(a);
    expect(loginSourceHash("2001:db8:1:3::1", "secret")).not.toBe(a);
    expect(loginSourceHash("2001:db8:1:2::1", "other-secret")).not.toBe(a);
  });
});

describe("normalizeRoutePath", () => {
  it("replaces numeric segments with :id", () => {
    expect(normalizeRoutePath("/audits/12/assessments")).toBe("/audits/:id/assessments");
    expect(normalizeRoutePath("/audits/12/exports/345/download")).toBe("/audits/:id/exports/:id/download");
    expect(normalizeRoutePath("/orgs/7/users/9/roles")).toBe("/orgs/:id/users/:id/roles");
  });

  it("leaves non-numeric segments alone and trims trailing slashes", () => {
    expect(normalizeRoutePath("/auth/login")).toBe("/auth/login");
    expect(normalizeRoutePath("/clients/")).toBe("/clients");
    expect(normalizeRoutePath("/")).toBe("/");
    expect(normalizeRoutePath("/audits/12abc")).toBe("/audits/12abc");
  });
});

describe("clientAddress", () => {
  it("ignores X-Forwarded-For unless the proxy is trusted", () => {
    const request = new Request("http://localhost/auth/login", {
      headers: { "x-forwarded-for": "203.0.113.5" },
    });
    expect(clientAddress(request, null, false)).toBe("local");
    expect(clientAddress(request, null, true)).toBe("203.0.113.5");
  });

  it("uses the rightmost X-Forwarded-For hop with a trusted proxy", () => {
    const request = new Request("http://localhost/auth/login", {
      headers: { "x-forwarded-for": "1.2.3.4, 198.51.100.7 , 203.0.113.9" },
    });
    expect(clientAddress(request, null, true)).toBe("203.0.113.9");
  });

  it("skips empty trailing entries", () => {
    const request = new Request("http://localhost/auth/login", {
      headers: { "x-forwarded-for": "1.2.3.4, 203.0.113.9, " },
    });
    expect(clientAddress(request, null, true)).toBe("203.0.113.9");
  });

  it("uses the socket address when a proxy is not trusted", () => {
    const request = new Request("http://localhost/health");
    const server = { requestIP: () => ({ address: "10.1.1.8" }) };
    expect(clientAddress(request, server, false)).toBe("10.1.1.8");
  });
});
