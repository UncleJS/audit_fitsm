// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import type { AppBase } from "../app-base";
import { changeOwnPasswordSchema } from "../password-policy";
import { checkLoginEmailRateLimit, checkLoginIpRateLimit, loginSourceHash, recordLoginSuccess } from "../rate-limit";
import { protectedBucketStore, trustedLoginSources } from "../rate-limit-db";
import { epochSecToIso, nextTokenExpiry, sessionHardExpirySec } from "../session-lifetime";
import type { AuthPayload, RowDataPacket } from "../support";
import {
  ACTIVE_ROLE_ROWS_SQL,
  affectedRowsOf,
  buildOrgRoles,
  clearSessionCookieHeader,
  clientAddress,
  config,
  db,
  hasPasswordChangedColumns,
  hasTokenVersionColumn,
  loginSchema,
  logSecurityEvent,
  revokeUserSessions,
  sessionCookieHeader,
  unauthorized,
  updateOwnProfileSchema,
} from "../support";
import { dbUtcToIso } from "../validation";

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

      const [roleRows] = await db.query<RowDataPacket[]>(ACTIVE_ROLE_ROWS_SQL, [user.id]);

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
    .get("/me", async ({ auth, sessionExp, sessionAuthTime, set }) => {
      if (!auth) {
        set.status = 401;
        return unauthorized;
      }
      // Legacy tokens without authTime cannot be refreshed, so their hard end is their own exp.
      const maxExpiresSec =
        sessionAuthTime !== null ? sessionHardExpirySec(sessionAuthTime, config.sessionMaxAgeSec) : sessionExp;
      // Before migration 0020 the column does not exist; /me keeps working and reports null.
      let passwordChangedAt: string | null = null;
      if (await hasPasswordChangedColumns()) {
        const [rows] = await db.query<RowDataPacket[]>(
          "SELECT password_changed_UTC FROM users WHERE id = ? AND archived_UTC IS NULL LIMIT 1",
          [auth.sub],
        );
        passwordChangedAt = dbUtcToIso(rows[0]?.password_changed_UTC);
      }
      return {
        ...auth,
        sessionExpiresAt: sessionExp ? epochSecToIso(sessionExp) : null,
        sessionMaxExpiresAt: maxExpiresSec ? epochSecToIso(maxExpiresSec) : null,
        passwordChangedAt,
      };
    })
    .put("/me/profile", async ({ auth, body, set }) => {
      if (!auth) {
        set.status = 401;
        return unauthorized;
      }
      const parsed = updateOwnProfileSchema.safeParse(body);
      if (!parsed.success) {
        set.status = 400;
        return { error: "Invalid profile payload", details: parsed.error.flatten() };
      }
      const { displayName } = parsed.data;
      // The session check reads display_name from the database on every request, so `auth.name` is current and
      // the next GET /me shows the new name without reissuing the cookie. An unchanged name writes nothing.
      if (displayName === auth.name) {
        return { displayName };
      }
      const [result] = await db.execute(
        "UPDATE users SET display_name = ?, updated_UTC = UTC_TIMESTAMP(3) WHERE id = ? AND archived_UTC IS NULL AND is_active = 1",
        [displayName, auth.sub],
      );
      if (affectedRowsOf(result) !== 1) {
        set.status = 409;
        return { error: "The account was archived or deactivated while the profile was being updated." };
      }
      logSecurityEvent("profile_updated", { actor: auth.sub });
      return { displayName };
    })
    .put("/me/password", async ({ auth, body, set, jwt, request, server, sessionAuthTime }) => {
      if (!auth) {
        set.status = 401;
        return unauthorized;
      }
      const parsed = changeOwnPasswordSchema.safeParse(body);
      if (!parsed.success) {
        set.status = 400;
        return { error: "Invalid password payload", details: parsed.error.flatten() };
      }
      const { currentPassword, newPassword } = parsed.data;
      if (currentPassword === newPassword) {
        set.status = 400;
        return { error: "The new password must differ from the current password" };
      }
      // Keeping this session while ending all others needs token_version (migration 0015). Without it the change
      // would leave stolen sessions alive, so it is refused rather than half done.
      if (!(await hasTokenVersionColumn())) {
        set.status = 503;
        return { error: "Password changes need the latest database migrations" };
      }

      // Wrong current passwords count exactly like failed logins: the same per-(email, source) and global per-email
      // buckets, checked and counted up front so parallel guesses cannot slip past while a hash is verified. A
      // correct password refunds the attempt (recordLoginSuccess), so only failures stay counted. A stolen session
      // therefore gets no more guesses at the password than the login form gives, and each one also counts
      // against signing in from that source.
      const ip = clientAddress(request, server, config.trustProxy);
      const trustedSource = await trustedLoginSources.isTrusted(
        auth.sub,
        loginSourceHash(ip, config.jwtSecret),
        config.loginRateLimit.trustedSourceRetentionDays,
      );
      const emailLimit = await checkLoginEmailRateLimit(protectedBucketStore, auth.email, ip, config.loginRateLimit, {
        trustedSource,
      });
      if (!emailLimit.allowed) {
        logSecurityEvent("password_change_rate_limited", { user: auth.sub });
        return rateLimited(set, emailLimit.retryAfterSec);
      }

      const [users] = await db.query<RowDataPacket[]>(
        "SELECT password_hash, auth_provider FROM users WHERE id = ? AND archived_UTC IS NULL LIMIT 1",
        [auth.sub],
      );
      const user = users[0];
      // Accounts without a local password are verified against the dummy hash, so every failure takes as long as
      // a wrong password and answers the same.
      const usable = Boolean(user && user.auth_provider === "local" && user.password_hash);
      const currentHash = usable && user ? String(user.password_hash) : await dummyPasswordHash;
      const valid = await Bun.password.verify(currentPassword, currentHash).catch(() => false);
      if (!usable || !valid) {
        logSecurityEvent("password_change_failed", { user: auth.sub, reason: "wrong_current_password" });
        // 400, not 401: the session is still valid, and 401 means "no session" to every client of this API.
        set.status = 400;
        return { error: "Current password is incorrect" };
      }
      await recordLoginSuccess(protectedBucketStore, auth.email, ip, emailLimit);

      const newHash = await Bun.password.hash(newPassword, { algorithm: "argon2id" });
      // Bumping token_version ends every other session (other browsers, stolen cookies). The update only applies
      // while this session is still current and the password is still the one just verified, so a concurrent
      // logout, role change, reset or second change wins instead of being overwritten.
      // Before migration 0020 the change still happens; only the "last changed" record is skipped.
      const recordChange = (await hasPasswordChangedColumns())
        ? "password_changed_UTC = UTC_TIMESTAMP(3), password_changed_by = id,"
        : "";
      const [result] = await db.execute(
        `UPDATE users
         SET password_hash = ?,
             ${recordChange}
             token_version = token_version + 1,
             updated_UTC = UTC_TIMESTAMP(3)
         WHERE id = ? AND archived_UTC IS NULL AND token_version = ? AND password_hash = ?`,
        [newHash, auth.sub, auth.tokenVersion, currentHash],
      );
      if (affectedRowsOf(result) !== 1) {
        set.status = 409;
        return { error: "The account changed while the password was being updated. Sign in again and retry." };
      }
      logSecurityEvent("password_changed", { user: auth.sub });

      // This session stays signed in: it gets a new cookie carrying the new token version and the original
      // authTime, so the absolute session lifetime is not extended. A token without authTime (issued before the
      // absolute lifetime existed) is not renewed: its cookie is cleared and the user signs in again.
      const signed =
        sessionAuthTime === null
          ? null
          : await signSession(
              jwt.sign as unknown as SignFn,
              { ...auth, tokenVersion: auth.tokenVersion + 1 },
              sessionAuthTime,
            );
      if (!signed) {
        set.headers["set-cookie"] = clearSessionCookieHeader();
        return { ok: true, sessionKept: false };
      }
      set.headers["set-cookie"] = sessionCookieHeader(signed.token, signed.expiresInSec);
      return { ok: true, sessionKept: true, expiresInSec: signed.expiresInSec };
    }) as unknown as AppBase;
