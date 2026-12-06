// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { createHmac } from "node:crypto";
import type { RateLimitResult } from "./types";

// ---------------------------------------------------------------------------------------------------------------
// General request limiter (in memory, per instance)
// ---------------------------------------------------------------------------------------------------------------
//
// This limiter is a per-instance flood guard only: it lives in process memory, resets on restart and is not shared
// between API instances. That is deliberate (it runs on every request and must not cost a database round trip).
// Security-critical limits (login attempts, PDF exports) use the shared, persistent ProtectedBucketStore below.

type Bucket = { count: number; resetAt: number };

export const DEFAULT_MAX_BUCKETS = 10_000;

const buckets = new Map<string, Bucket>();
let maxBuckets = DEFAULT_MAX_BUCKETS;

/** Clears the in-memory general limiter. Protected buckets live in their store and are not touched. */
export const resetRateLimits = (): void => {
  buckets.clear();
};

export const setRateLimitMaxBuckets = (value: number): void => {
  maxBuckets = Math.max(1, Math.floor(value));
};

export const rateLimitBucketCount = (): number => buckets.size;

const purgeExpired = (now: number): void => {
  for (const [key, bucket] of buckets.entries()) {
    if (now >= bucket.resetAt) {
      buckets.delete(key);
    }
  }
};

/**
 * Makes room for a new bucket. Expired buckets go first; if the map is still full, the oldest
 * buckets (Map preserves insertion order) are dropped so memory stays bounded under key flooding.
 */
const ensureCapacity = (now: number): void => {
  if (buckets.size < maxBuckets) return;
  purgeExpired(now);
  while (buckets.size >= maxBuckets) {
    const oldest = buckets.keys().next();
    if (oldest.done) break;
    buckets.delete(oldest.value);
  }
};

const retryAfterSecFromMs = (remainingMs: number): number => Math.max(1, Math.ceil(remainingMs / 1000));

/** General per-route limiter; its map is size-capped and evicts the oldest buckets when full. */
export const checkRateLimit = (key: string, windowMs: number, maxRequests: number): RateLimitResult => {
  const now = Date.now();
  const window = Math.max(1000, windowMs);
  const max = Math.max(1, maxRequests);
  const current = buckets.get(key);

  if (!current || now >= current.resetAt) {
    if (current) {
      buckets.delete(key);
    } else {
      ensureCapacity(now);
    }
    buckets.set(key, { count: 1, resetAt: now + window });
    return { allowed: true };
  }

  if (current.count >= max) {
    return { allowed: false, retryAfterSec: retryAfterSecFromMs(current.resetAt - now) };
  }

  current.count += 1;
  return { allowed: true };
};

export type RequestLimits = {
  windowMs: number;
  /** Requests per client source, method and matched route template. */
  maxRequests: number;
  /** Requests per client source across all routes. */
  maxRequestsPerIp: number;
};

/** Route key shared by every request that matched no route (404), so junk paths cannot mint fresh buckets. */
export const UNMATCHED_ROUTE = "<unmatched>";

// Both general buckets are keyed on the client source (IPv4 address or IPv6 /64, see clientSourceOf), the same
// source the login limits use. Otherwise an IPv6 client could rotate addresses inside its /64 for fresh buckets.
const ipWideKey = (ip: string): string => `ip-all:${clientSourceOf(ip)}`;
const routeKey = (ip: string, method: string, route: string): string =>
  `route:${clientSourceOf(ip)}|${method.toUpperCase()}|${route}`;

/** IP-wide bucket over all routes (checked first, before the route is resolved). */
export const checkIpRequestRateLimit = (ip: string, limits: RequestLimits): RateLimitResult =>
  checkRateLimit(ipWideKey(ip), limits.windowMs, limits.maxRequestsPerIp);

/**
 * Per-route bucket per client source and method. `route` must be the matched route template (e.g.
 * `/audits/:auditId`), or UNMATCHED_ROUTE for requests that matched no route, never the raw request path.
 */
export const checkRouteRequestRateLimit = (
  ip: string,
  method: string,
  route: string,
  limits: RequestLimits,
): RateLimitResult => checkRateLimit(routeKey(ip, method, route), limits.windowMs, limits.maxRequests);

/**
 * General request limiter: one IP-wide bucket over all routes plus one bucket per source, method and route.
 * Both live in the evicting in-memory map. The IP-wide bucket is checked first so a blocked client stops there.
 * The app checks the two separately (the route template is only known after routing); this is the combined form.
 */
export const checkRequestRateLimit = (
  ip: string,
  method: string,
  route: string,
  limits: RequestLimits,
): RateLimitResult => {
  const ipWide = checkIpRequestRateLimit(ip, limits);
  if (!ipWide.allowed) return ipWide;
  return checkRouteRequestRateLimit(ip, method, route, limits);
};

setInterval(() => {
  purgeExpired(Date.now());
}, 30000).unref?.();

// ---------------------------------------------------------------------------------------------------------------
// Protected buckets (login, PDF export): shared, persistent store
// ---------------------------------------------------------------------------------------------------------------

export type BucketSpec = {
  key: string;
  windowMs: number;
  maxRequests: number;
  /**
   * When false the bucket is still counted (up to its max) but never blocks the attempt. Defaults to true.
   * Used to exempt a trusted login source from the global per-email backstop.
   */
  enforce?: boolean;
};

export type NormalizedBucketSpec = Required<BucketSpec>;

/** Same floors as the in-memory limiter: windows of at least one second, at least one request. */
export const normalizeBucketSpec = (spec: BucketSpec): NormalizedBucketSpec => ({
  key: spec.key,
  windowMs: Math.max(1000, Math.floor(spec.windowMs)),
  maxRequests: Math.max(1, Math.floor(spec.maxRequests)),
  enforce: spec.enforce ?? true,
});

/** Current state of one bucket inside its (fresh or running) window. */
export type BucketState = { count: number; remainingMs: number };

/**
 * The all-or-nothing consume rule shared by every store. If any enforced bucket is already at its max, nothing
 * is counted and the attempt is blocked (retry after the longest remaining blocking window). Otherwise one hit
 * is counted in every bucket that is still below its max (an unenforced bucket at its max stays capped).
 */
export const decideConsume = (
  specs: readonly NormalizedBucketSpec[],
  states: readonly BucketState[],
): { result: RateLimitResult; increment: boolean[] } => {
  let blockedRemainingMs = -1;
  specs.forEach((spec, index) => {
    const state = states[index] ?? { count: 0, remainingMs: spec.windowMs };
    if (spec.enforce && state.count >= spec.maxRequests) {
      blockedRemainingMs = Math.max(blockedRemainingMs, state.remainingMs);
    }
  });
  if (blockedRemainingMs >= 0) {
    return {
      result: { allowed: false, retryAfterSec: retryAfterSecFromMs(blockedRemainingMs) },
      increment: specs.map(() => false),
    };
  }
  return {
    result: { allowed: true },
    increment: specs.map((spec, index) => (states[index]?.count ?? 0) < spec.maxRequests),
  };
};

/** Outcome of one consume: the limit decision plus, per spec (in input order), whether a hit was counted. */
export type ConsumeResult = RateLimitResult & { counted: boolean[] };

/**
 * Storage for security-critical buckets. Implementations must make `consume` atomic across concurrent requests
 * and instances: every bucket in one call is checked and counted as a unit (see `decideConsume`). The production
 * store (rate-limit-db.ts) keeps buckets in MariaDB; tests use `createMemoryBucketStore`.
 */
export interface ProtectedBucketStore {
  /** Starts a fresh window for missing or expired buckets, then applies `decideConsume` atomically. */
  consume(specs: readonly BucketSpec[]): Promise<ConsumeResult>;
  /** Drops a bucket entirely. */
  remove(key: string): Promise<void>;
  /** Takes one hit back from a live bucket (never below zero). */
  refund(key: string): Promise<void>;
  /** Deletes expired buckets; returns how many were removed. */
  purgeExpired(): Promise<number>;
}

/** Records which client sources each user has signed in from successfully. */
export interface TrustedLoginSourceStore {
  /** True when `userId` signed in successfully from `sourceHash` within the last `retentionDays` days. */
  isTrusted(userId: number, sourceHash: string, retentionDays: number): Promise<boolean>;
  /** Marks (or refreshes) `sourceHash` as trusted for `userId`. */
  markTrusted(userId: number, sourceHash: string): Promise<void>;
  /** Deletes entries older than `retentionDays`; returns how many were removed. */
  pruneOlderThan(retentionDays: number): Promise<number>;
}

export const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * In-memory store with the same atomic semantics as the database store (JavaScript runs each call to completion,
 * so no interleaving is possible). Used by unit tests; `now` makes window expiry testable.
 */
export const createMemoryBucketStore = (
  now: () => number = Date.now,
): ProtectedBucketStore & { size(): number; clear(): void; count(key: string): number } => {
  const map = new Map<string, Bucket>();
  const live = (key: string, at: number): Bucket | undefined => {
    const bucket = map.get(key);
    if (bucket && at >= bucket.resetAt) {
      map.delete(key);
      return undefined;
    }
    return bucket;
  };
  return {
    async consume(specs) {
      const at = now();
      const normalized = specs.map(normalizeBucketSpec);
      const current = normalized.map((spec) => {
        const bucket = live(spec.key, at) ?? { count: 0, resetAt: at + spec.windowMs };
        map.set(spec.key, bucket);
        return bucket;
      });
      const { result, increment } = decideConsume(
        normalized,
        current.map((bucket) => ({ count: bucket.count, remainingMs: bucket.resetAt - at })),
      );
      current.forEach((bucket, index) => {
        if (increment[index]) bucket.count += 1;
      });
      return { ...result, counted: increment };
    },
    async remove(key) {
      map.delete(key);
    },
    async refund(key) {
      const bucket = live(key, now());
      if (bucket && bucket.count > 0) bucket.count -= 1;
    },
    async purgeExpired() {
      const at = now();
      let removed = 0;
      for (const [key, bucket] of map.entries()) {
        if (at >= bucket.resetAt) {
          map.delete(key);
          removed += 1;
        }
      }
      return removed;
    },
    size: () => map.size,
    clear: () => map.clear(),
    count: (key) => live(key, now())?.count ?? 0,
  };
};

/** In-memory trusted-source store for tests. */
export const createMemoryTrustedSourceStore = (
  now: () => number = Date.now,
): TrustedLoginSourceStore & { size(): number } => {
  const entries = new Map<string, number>();
  const entryKey = (userId: number, sourceHash: string): string => `${userId}|${sourceHash}`;
  return {
    async isTrusted(userId, sourceHash, retentionDays) {
      const last = entries.get(entryKey(userId, sourceHash));
      return last !== undefined && last >= now() - retentionDays * DAY_MS;
    },
    async markTrusted(userId, sourceHash) {
      entries.set(entryKey(userId, sourceHash), now());
    },
    async pruneOlderThan(retentionDays) {
      const cutoff = now() - retentionDays * DAY_MS;
      let removed = 0;
      for (const [key, last] of entries.entries()) {
        if (last < cutoff) {
          entries.delete(key);
          removed += 1;
        }
      }
      return removed;
    },
    size: () => entries.size,
  };
};

/**
 * Digest under which a logical bucket key is stored. Keyed with a server secret so the stored value cannot be
 * reversed by hashing candidate emails or IPs.
 */
export const bucketKeyHash = (key: string, secret: string): string =>
  createHmac("sha256", secret).update(`rate-limit-bucket:${key}`).digest("hex");

/** Single-bucket protected limiter (e.g. PDF exports per user). */
export const checkProtectedRateLimit = async (
  store: ProtectedBucketStore,
  key: string,
  windowMs: number,
  maxRequests: number,
): Promise<RateLimitResult> => {
  const { allowed, retryAfterSec } = await store.consume([{ key, windowMs, maxRequests }]);
  return retryAfterSec === undefined ? { allowed } : { allowed, retryAfterSec };
};

// ---------------------------------------------------------------------------------------------------------------
// Login limits
// ---------------------------------------------------------------------------------------------------------------

export type LoginLimits = {
  windowMs: number;
  /** Attempts per client IP across all emails (counts every attempt). */
  maxRequestsPerIp: number;
  /** Failed attempts per email address from one client IP. */
  maxRequestsPerEmailIp: number;
  /** Failed attempts per email address across all IPs (brute-force backstop). */
  maxRequestsPerEmailGlobal: number;
};

/** Expands an IPv6 address to its eight 16-bit groups, or returns null when it is not valid IPv6. */
const ipv6Groups = (address: string): number[] | null => {
  let text = address;
  // An embedded IPv4 tail ("64:ff9b::192.0.2.1") becomes two groups.
  const v4Tail = /^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (v4Tail) {
    const octets = v4Tail.slice(2, 6).map(Number);
    if (octets.some((octet) => octet > 255)) return null;
    const [a = 0, b = 0, c = 0, d = 0] = octets;
    text = `${v4Tail[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string | undefined): string[] => (part ? part.split(":") : []);
  const left = parse(halves[0]);
  const right = parse(halves[1]);
  const all = [...left, ...right];
  if (all.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return null;
  const missing = 8 - all.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const zeros = halves.length === 2 ? new Array<string>(missing).fill("0") : [];
  return [...left, ...zeros, ...right].map((group) => Number.parseInt(group, 16));
};

/**
 * The client "source" used for every IP-keyed limit (general request limiter, login limits) and login trust: the
 * IPv4 address as is, or the /64 prefix of an IPv6 address (one subscriber usually holds a whole /64 and rotates
 * addresses inside it). IPv4-mapped IPv6 addresses count as their IPv4 address. Anything unparseable is used
 * verbatim.
 */
export const clientSourceOf = (ip: string): string => {
  let address = ip.trim().toLowerCase();
  if (address.startsWith("[") && address.endsWith("]")) address = address.slice(1, -1);
  const zone = address.indexOf("%");
  if (zone >= 0) address = address.slice(0, zone);
  const mapped = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(address);
  if (mapped?.[1]) return mapped[1];
  if (!address.includes(":")) return address;
  const groups = ipv6Groups(address);
  if (!groups) return address;
  return `${groups
    .slice(0, 4)
    .map((group) => group.toString(16))
    .join(":")}::/64`;
};

/** The login limits and login trust use the same client source as the general limiter. */
export const loginSourceOf = clientSourceOf;

/** HMAC-SHA256 of the login source with a server secret; this is what login_trusted_sources stores. */
export const loginSourceHash = (ip: string, secret: string): string =>
  createHmac("sha256", secret)
    .update(`login-source:${loginSourceOf(ip)}`)
    .digest("hex");

export const normalizeLoginEmail = (email: string): string => email.trim().toLowerCase();

// The IP-keyed login buckets use the same source as login trust (IPv4 address or IPv6 /64). Otherwise a client
// in a trusted /64 could rotate addresses inside it to get fresh per-IP and per-(email, IP) buckets while the
// global per-email backstop does not apply to it.
const loginIpKey = (ip: string): string => `login-ip:${loginSourceOf(ip)}`;
const loginEmailIpKey = (email: string, ip: string): string =>
  `login-email-ip:${normalizeLoginEmail(email)}|${loginSourceOf(ip)}`;
const loginEmailGlobalKey = (email: string): string => `login-email:${normalizeLoginEmail(email)}`;

/** Per-source login bucket (IPv4 address or IPv6 /64); counts every attempt, including malformed ones. */
export const checkLoginIpRateLimit = (
  store: ProtectedBucketStore,
  ip: string,
  limits: LoginLimits,
): Promise<RateLimitResult> => checkProtectedRateLimit(store, loginIpKey(ip), limits.windowMs, limits.maxRequestsPerIp);

export type LoginEmailRateLimitResult = RateLimitResult & {
  /** Whether this attempt was counted in the global per-email bucket; pass it on to `recordLoginSuccess`. */
  globalCounted: boolean;
};

/**
 * Email buckets for a login attempt: per (email, source) and a much higher per-email cap across all sources.
 * A stranger failing against a victim's email only fills their own (email, source) bucket, so the victim
 * can still sign in from elsewhere until the global backstop trips. Once it trips, a source the account
 * has signed in from before (`trustedSource`) is still let through: the attempt is counted (while the global
 * bucket has room) but the global bucket does not block it, so an attacker rotating IPs cannot lock the owner
 * out. The per-source and per-(email, source) limits still apply to trusted sources.
 *
 * Both buckets are checked and counted in one atomic step, up front, so parallel guesses cannot slip past
 * while a password hash is being verified; `recordLoginSuccess` refunds the attempt afterwards, which means
 * only failed attempts stay counted.
 */
export const checkLoginEmailRateLimit = async (
  store: ProtectedBucketStore,
  email: string,
  ip: string,
  limits: LoginLimits,
  options: { trustedSource?: boolean } = {},
): Promise<LoginEmailRateLimitResult> => {
  const { counted, ...result } = await store.consume([
    { key: loginEmailIpKey(email, ip), windowMs: limits.windowMs, maxRequests: limits.maxRequestsPerEmailIp },
    {
      key: loginEmailGlobalKey(email),
      windowMs: limits.windowMs,
      maxRequests: limits.maxRequestsPerEmailGlobal,
      enforce: !options.trustedSource,
    },
  ]);
  return { ...result, globalCounted: counted[1] === true };
};

/**
 * After a successful login: clear the (email, source) bucket and, if this attempt was counted there
 * (`globalCounted` from `checkLoginEmailRateLimit`), refund it from the global email bucket.
 */
export const recordLoginSuccess = async (
  store: ProtectedBucketStore,
  email: string,
  ip: string,
  attempt: { globalCounted: boolean },
): Promise<void> => {
  await store.remove(loginEmailIpKey(email, ip));
  if (attempt.globalCounted) {
    await store.refund(loginEmailGlobalKey(email));
  }
};

/**
 * True for any path segment the API could read as a number ("12", "0x1", "1e3", " 1", "%31"), so numeric
 * variants of one ID collapse to ":id".
 */
const isNumericLikeSegment = (segment: string): boolean => {
  if (segment === "") return false;
  let decoded = segment;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    // keep the raw segment
  }
  const trimmed = decoded.trim();
  // Overflowing numbers ("1e309") are not finite but are still ID-shaped.
  return trimmed !== "" && (Number.isFinite(Number(trimmed)) || /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(trimmed));
};

/**
 * Collapses IDs in a path, e.g. `/audits/12/assessments` becomes `/audits/:id/assessments`.
 * The request limiter no longer uses it (it keys on Elysia's matched route template, so junk segments cannot
 * create buckets); it is kept as a path helper with its own tests.
 */
export const normalizeRoutePath = (pathname: string): string => {
  const segments = pathname.split("/").map((segment) => (isNumericLikeSegment(segment) ? ":id" : segment));
  const normalized = segments.join("/").replace(/\/{2,}/g, "/");
  return normalized.length > 1 && normalized.endsWith("/") ? normalized.slice(0, -1) : normalized || "/";
};

type RequestIpServer = {
  requestIP?: (request: Request) => { address?: string } | null;
};

/**
 * Resolves the client address. With a trusted reverse proxy, the rightmost X-Forwarded-For entry is the
 * hop the proxy itself appended; entries to its left are supplied by the client and can be spoofed.
 */
export const clientAddress = (
  request: Request,
  server: RequestIpServer | null | undefined,
  trustProxy: boolean,
): string => {
  if (trustProxy) {
    const forwarded = request.headers.get("x-forwarded-for");
    const hops = (forwarded ?? "")
      .split(",")
      .map((hop) => hop.trim())
      .filter(Boolean);
    const last = hops[hops.length - 1];
    if (last) return last;
  }

  const address = server?.requestIP?.(request)?.address?.trim();
  return address && address.length > 0 ? address : "local";
};
