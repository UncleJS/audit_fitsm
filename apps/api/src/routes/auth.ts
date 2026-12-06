// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import type { AppBase } from "../app-base";
import { checkLoginEmailRateLimit, checkLoginIpRateLimit, loginSourceHash, recordLoginSuccess } from "../rate-limit";
import { protectedBucketStore, trustedLoginSources } from "../rate-limit-db";
import { epochSecToIso, nextTokenExpiry, sessionHardExpirySec } from "../session-lifetime";
import type { AuthPayload, RowDataPacket } from "../support";
import {
  buildOrgRoles,
  clearSessionCookieHeader,
  clientAddress,
  config,
  db,
  hasTokenVersionColumn,
  loginSchema,
  revokeUserSessions,
  sessionCookieHeader,
  unauthorized,
} from "../support";

// A valid argon2id hash of a random throwaway value. Verifying against it when the account does not exist
// keeps the response time of "unknown user" close to "wrong password", so emails cannot be enumerated by timing.
const dummyPasswordHash = Bun.password.hash(crypto.randomUUID(), { algorithm: "argon2id" });

const rateLimited = (set: { status?: number | string; headers: Record<string, string | number> }, retry?: number) => {
  set.status = 429;
  set.headers["retry-after"] = String(retry ?? 1);
  return { error: "Rate limit exceeded" };
};

type SignFn = (payload: Record<string, string | number | Record<string, string[]>>) => Promise<string>;

/**
 * Signs a session token. `authTime` (epoch seconds of the original login) is carried unchanged through every
 * refresh, and `exp` never exceeds authTime + SESSION_MAX_AGE_SEC. Returns null once that lifetime is over.
 */
const signSession = async (
  sign: SignFn,
  auth: AuthPayload,
  authTime: number,
): Promise<{ token: string; expiresInSec: number } | null> => {
  const nowSec = Math.floor(Date.now() / 1000);
  const expiry = nextTokenExpiry(nowSec, authTime, config.jwtTtlSec, config.sessionMaxAgeSec);
  if (!expiry) return null;
  const token = await sign({
    sub: String(auth.sub),
    email: auth.email,
    name: auth.name,
    orgRoles: auth.orgRoles,
    tokenVersion: auth.tokenVersion,
    authTime,
    exp: expiry.exp,
  });
  return { token, expiresInSec: expiry.expiresInSec };
};

const sessionEnded = (set: { status?: number | string; headers: Record<string, string | number> }) => {
  set.status = 401;
  set.headers["set-cookie"] = clearSessionCookieHeader();
  return unauthorized;
};

export const registerAuthRoutes = (app: AppBase): AppBase =>
  app
    .post("/auth/login", async ({ body, set, jwt, request, server }) => {
      const parsed = loginSchema.safeParse(body);
      const ip = clientAddress(request, server, config.trustProxy);

      // Per IP (password spraying across many accounts) counts every attempt. The email buckets are keyed per
      // (email, IP) plus a much higher per-email cap across all IPs, so failing against someone else's email
      // from one address cannot lock them out everywhere. All must pass; a successful login refunds the email
      // buckets so only failures stay counted. The buckets live in MariaDB (shared by every instance, kept
      // across restarts); a database error throws and the request fails with 500, never a silent allow.
      const ipLimit = await checkLoginIpRateLimit(protectedBucketStore, ip, config.loginRateLimit);
      if (!ipLimit.allowed) {
        return rateLimited(set, ipLimit.retryAfterSec);
      }
      if (!parsed.success) {
        set.status = 400;
        return { error: "Invalid login payload", details: parsed.error.flatten() };
      }
      const payload = parsed.data;

      // The user row is resolved before the email-limit decision because the global per-email backstop does
      // not block a source this account has signed in from before (lockout-DoS protection). Unknown emails run
      // the same trusted-source query (against user id 0, which never exists), so known and unknown emails get
      // the same status and similar timing, both when limited and when not.
      const tokenVersionColumnExists = await hasTokenVersionColumn();
      const [users] = await db.query<RowDataPacket[]>(
        tokenVersionColumnExists
          ? `SELECT id, email, password_hash, display_name, auth_provider, is_active, token_version
           FROM users
           WHERE email = ? AND archived_UTC IS NULL
           LIMIT 1`
          : `SELECT id, email, password_hash, display_name, auth_provider, is_active
           FROM users
           WHERE email = ? AND archived_UTC IS NULL
           LIMIT 1`,
        [payload.email],
      );

      const user = users[0];
      const sourceHash = loginSourceHash(ip, config.jwtSecret);
      const trustedSource = await trustedLoginSources.isTrusted(
        user ? Number(user.id) : 0,
        sourceHash,
        config.loginRateLimit.trustedSourceRetentionDays,
      );

      const emailLimit = await checkLoginEmailRateLimit(
        protectedBucketStore,
        payload.email,
        ip,
        config.loginRateLimit,
        { trustedSource },
      );
      if (!emailLimit.allowed) {
        return rateLimited(set, emailLimit.retryAfterSec);
      }

      const usable = Boolean(user && user.auth_provider === "local" && Number(user.is_active) === 1);
      const hash = usable && user ? String(user.password_hash) : await dummyPasswordHash;
      const valid = await Bun.password.verify(payload.password, hash).catch(() => false);

      if (!usable || !user || !valid) {
        set.status = 401;
        return { error: "Invalid credentials" };
      }

      // Refunds the global email bucket only if this attempt was counted there (a trusted source can pass while
      // that bucket is full, and is then not counted).
      await recordLoginSuccess(protectedBucketStore, payload.email, ip, emailLimit);
      await trustedLoginSources.markTrusted(Number(user.id), sourceHash);

      const [roleRows] = await db.query<RowDataPacket[]>(
        `SELECT our.org_id, r.code AS role_code
       FROM org_user_roles our
       JOIN roles r ON r.id = our.role_id AND r.archived_UTC IS NULL
       WHERE our.user_id = ? AND our.archived_UTC IS NULL`,
        [user.id],
      );

      const signed = await signSession(
        jwt.sign as unknown as SignFn,
        {
          sub: Number(user.id),
          email: String(user.email ?? ""),
          name: String(user.display_name ?? ""),
          orgRoles: buildOrgRoles(roleRows),
          tokenVersion: Number(user.token_version ?? 1),
        },
        Math.floor(Date.now() / 1000),
      );
      if (!signed) {
        // Only possible with a non-positive max age; fail closed.
        return sessionEnded(set);
      }
      const { token, expiresInSec } = signed;

      await db.execute("UPDATE users SET last_login_UTC = UTC_TIMESTAMP(3) WHERE id = ?", [user.id]);

      set.headers["set-cookie"] = sessionCookieHeader(token, expiresInSec);
      return { ok: true, expiresInSec };
    })
    .post("/auth/refresh", async ({ auth, sessionAuthTime, set, jwt }) => {
      // Tokens without authTime (issued before the absolute lifetime existed) are not renewed: the user signs
      // in again once the current token expires.
      if (!auth || sessionAuthTime === null) {
        return sessionEnded(set);
      }

      // `auth` was rebuilt from the database by the session derive, so roles and token version are current.
      const signed = await signSession(jwt.sign as unknown as SignFn, auth, sessionAuthTime);
      if (!signed) {
        return sessionEnded(set);
      }
      set.headers["set-cookie"] = sessionCookieHeader(signed.token, signed.expiresInSec);
      return { ok: true, expiresInSec: signed.expiresInSec };
    })
    .post("/auth/logout", async ({ auth, set }) => {
      if (auth) {
        // Bump token_version so every outstanding copy of this session (other tabs, stolen cookies) dies too.
        await revokeUserSessions(auth.sub);
      }
      set.headers["set-cookie"] = clearSessionCookieHeader();
      set.headers["clear-site-data"] = '"cookies", "storage", "cache"';
      return { ok: true };
    })
    .get("/me", ({ auth, sessionExp, sessionAuthTime, set }) => {
      if (!auth) {
        set.status = 401;
        return unauthorized;
      }
      // Legacy tokens without authTime cannot be refreshed, so their hard end is their own exp.
      const maxExpiresSec =
        sessionAuthTime !== null ? sessionHardExpirySec(sessionAuthTime, config.sessionMaxAgeSec) : sessionExp;
      return {
        ...auth,
        sessionExpiresAt: sessionExp ? epochSecToIso(sessionExp) : null,
        sessionMaxExpiresAt: maxExpiresSec ? epochSecToIso(maxExpiresSec) : null,
      };
    }) as unknown as AppBase;
