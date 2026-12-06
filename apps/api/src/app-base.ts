// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { jwt } from "@elysiajs/jwt";
import Elysia, { ParseError } from "elysia";
import { checkRequestRateLimit, normalizeRoutePath, setRateLimitMaxBuckets } from "./rate-limit";
import { authTimeOf, isPastSessionMaxAge } from "./session-lifetime";
import type { AuthPayload, RowDataPacket } from "./support";
import {
  anonymousSession,
  applyCorsHeaders,
  buildOrgRoles,
  claimRecord,
  clientAddress,
  config,
  db,
  getContentSecurityPolicy,
  hasTokenVersionColumn,
  invalidRequestPayload,
  isDuplicateKeyError,
  openApiDoc,
  readSessionCookie,
  unauthorized,
} from "./support";
import { contentLengthExceeds, invalidIdParams, PayloadTooLargeError, readBodyTextWithLimit } from "./validation";

const SWAGGER_UI_VERSION = "5.17.14";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** API docs are public only in local development and tests. */
const docsArePublic = (): boolean => process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test";

type HeaderSet = { headers: Record<string, string | number> };

/** Paths whose responses may be cached (public, non-personal). Everything else is `no-store`. */
const CACHEABLE_PATHS = new Set(["/health"]);

const pathnameOf = (request: Request): string => {
  try {
    return new URL(request.url).pathname;
  } catch {
    return "?";
  }
};

export const applySecurityHeaders = (set: HeaderSet, request: Request): void => {
  applyCorsHeaders(set, request);
  set.headers["x-content-type-options"] = "nosniff";
  set.headers["x-frame-options"] = "DENY";
  set.headers["referrer-policy"] = "same-origin";
  set.headers["x-permitted-cross-domain-policies"] = "none";
  set.headers["content-security-policy"] = getContentSecurityPolicy(request);
  set.headers["cross-origin-resource-policy"] = "same-origin";
  set.headers["cross-origin-opener-policy"] = "same-origin";
  // Authenticated data, downloads and error bodies must never land in a shared or browser cache.
  if (!CACHEABLE_PATHS.has(pathnameOf(request)) && set.headers["cache-control"] === undefined) {
    set.headers["cache-control"] = "no-store";
  }
};

const payloadTooLarge = { error: "Payload too large" };

const errorCodeOf = (error: unknown): { code?: string; errno?: number } =>
  error && typeof error === "object" ? (error as { code?: string; errno?: number }) : {};

const isForeignKeyError = (error: unknown): boolean => {
  const { code, errno } = errorCodeOf(error);
  return code === "ER_NO_REFERENCED_ROW_2" || code === "ER_NO_REFERENCED_ROW" || errno === 1452 || errno === 1216;
};

const isDataTooLongError = (error: unknown): boolean => {
  const { code, errno } = errorCodeOf(error);
  return code === "ER_DATA_TOO_LONG" || errno === 1406 || code === "ER_TRUNCATED_WRONG_VALUE" || errno === 1292;
};

export const createAppBase = () => {
  setRateLimitMaxBuckets(config.rateLimit.maxBuckets);
  return new Elysia()
    .use(
      jwt({
        name: "jwt",
        secret: config.jwtSecret,
      }),
    )
    .onRequest(({ set, request, server }) => {
      // Early returns below skip onAfterHandle, so the security headers are applied up front.
      applySecurityHeaders(set, request);

      if (request.method === "OPTIONS") {
        set.status = 204;
        return "";
      }

      const ip = clientAddress(request, server, config.trustProxy);
      const method = request.method.toUpperCase();
      const route = normalizeRoutePath(new URL(request.url).pathname);
      const rate = checkRequestRateLimit(ip, method, route, config.rateLimit);

      if (!rate.allowed) {
        set.status = 429;
        set.headers["retry-after"] = String(rate.retryAfterSec ?? 1);
        return { error: "Rate limit exceeded" };
      }

      // Declared oversized bodies are refused before anything reads them. Bodies without a Content-Length are
      // capped while they are read (onParse); Bun's own maxRequestBodySize is only a higher backstop.
      if (contentLengthExceeds(request.headers.get("content-length"), config.maxRequestBodyBytes)) {
        set.status = 413;
        // The body is still unread on the socket; reusing the connection would stall the client's next request.
        set.headers.connection = "close";
        return payloadTooLarge;
      }

      // CSRF guard: the session lives in a cookie, so every state-changing request (including login,
      // logout and refresh) must carry a custom header that a cross-site form or image cannot set.
      if (!SAFE_METHODS.has(method) && request.headers.get("x-audit-fitsm") !== "1") {
        set.status = 403;
        return { error: "Forbidden" };
      }
    })
    .onParse(async ({ request, contentType }) => {
      // Requests with only a Content-Length were size-checked in onRequest; the default parsers handle them.
      // A Transfer-Encoding header means the declared length cannot be trusted, so those are capped here too.
      const declaredOnly = request.headers.has("content-length") && !request.headers.has("transfer-encoding");
      if (declaredOnly || !request.body) return;
      const text = await readBodyTextWithLimit(request.body, config.maxRequestBodyBytes);
      if (/^application\/(?:[\w.+-]+\+)?json/i.test(contentType ?? "")) {
        if (!text.trim()) return {};
        try {
          return JSON.parse(text);
        } catch {
          throw new ParseError();
        }
      }
      return text;
    })
    .onBeforeHandle(({ params, set }) => {
      // Every numeric path ID must be a positive safe integer; anything else is a client error, not a 500.
      if (invalidIdParams(params as Record<string, unknown>).length) {
        set.status = 400;
        return invalidRequestPayload;
      }
    })
    .onAfterHandle(({ set, request }) => {
      applySecurityHeaders(set, request);
    })
    .onError(({ code, error, set, request }) => {
      applySecurityHeaders(set, request);

      // Errors thrown while parsing reach here wrapped in Elysia's ParseError, with the original as `cause`.
      if (
        error instanceof PayloadTooLargeError ||
        (error as { cause?: unknown })?.cause instanceof PayloadTooLargeError
      ) {
        set.status = 413;
        set.headers.connection = "close";
        return payloadTooLarge;
      }
      if (code === "NOT_FOUND") {
        set.status = 404;
        return { error: "Not found" };
      }
      if (code === "VALIDATION" || code === "PARSE") {
        set.status = 400;
        return { error: "Invalid request payload" };
      }
      if (isDuplicateKeyError(error)) {
        set.status = 409;
        return { error: "A record with the same unique value already exists" };
      }
      if (isForeignKeyError(error) || isDataTooLongError(error)) {
        set.status = 400;
        return { error: "Invalid reference or value in request" };
      }
      if (typeof code === "number" && code >= 400 && code < 500) {
        set.status = code;
        return { error: "Request failed" };
      }

      const pathname = pathnameOf(request);
      console.error(`[api] ${new Date().toISOString()} unhandled error on ${request.method} ${pathname}`, error);
      set.status = 500;
      return { error: "Internal server error" };
    })
    .derive(async ({ request, jwt }) => {
      const token = readSessionCookie(request);
      if (!token) {
        return anonymousSession;
      }

      const verified = await jwt.verify(token);
      const claims = claimRecord(verified);
      if (!claims) {
        return anonymousSession;
      }

      const exp = Number(claims.exp ?? 0);
      if (!Number.isFinite(exp) || exp <= 0 || Date.now() >= exp * 1000) {
        return anonymousSession;
      }

      // Absolute lifetime: a token past authTime + SESSION_MAX_AGE_SEC is dead even if its exp is later.
      // Legacy tokens without authTime stay valid until their own exp, but /auth/refresh will not renew them.
      const authTime = authTimeOf(claims);
      if (authTime !== null && isPastSessionMaxAge(Math.floor(Date.now() / 1000), authTime, config.sessionMaxAgeSec)) {
        return anonymousSession;
      }

      const userId = Number(claims.sub);
      const tokenVersion = Number(claims.tokenVersion);
      if (!Number.isInteger(userId) || !Number.isInteger(tokenVersion)) {
        return anonymousSession;
      }

      let tokenVersionColumnExists: boolean;
      try {
        tokenVersionColumnExists = await hasTokenVersionColumn();
      } catch (error) {
        // Fail closed: without knowing whether revocation is enforced, do not accept the session.
        console.error("[api] token_version lookup failed; treating request as anonymous", error);
        return anonymousSession;
      }
      const [userRows] = await db.query<RowDataPacket[]>(
        tokenVersionColumnExists
          ? `SELECT id, email, display_name, is_active, token_version
           FROM users
           WHERE id = ? AND archived_UTC IS NULL
           LIMIT 1`
          : `SELECT id, email, display_name, is_active
           FROM users
           WHERE id = ? AND archived_UTC IS NULL
           LIMIT 1`,
        [userId],
      );

      if (!userRows.length) {
        return anonymousSession;
      }

      const user = userRows[0];
      if (!user || Number(user.is_active) !== 1) {
        return anonymousSession;
      }

      if (tokenVersionColumnExists && Number(user.token_version) !== tokenVersion) {
        return anonymousSession;
      }

      const [roleRows] = await db.query<RowDataPacket[]>(
        `SELECT our.org_id, r.code AS role_code
       FROM org_user_roles our
       JOIN roles r ON r.id = our.role_id AND r.archived_UTC IS NULL
       WHERE our.user_id = ? AND our.archived_UTC IS NULL`,
        [userId],
      );

      return {
        auth: {
          sub: userId,
          email: String(user.email),
          name: String(user.display_name),
          orgRoles: buildOrgRoles(roleRows),
          tokenVersion,
        } satisfies AuthPayload,
        authVia: "cookie" as const,
        sessionExp: exp,
        sessionAuthTime: authTime,
      };
    })
    .options("/*", ({ set, request }) => {
      applyCorsHeaders(set, request);
      set.status = 204;
      return "";
    })
    .options("*", ({ set, request }) => {
      applyCorsHeaders(set, request);
      set.status = 204;
      return "";
    })
    .get("/health", () => ({ status: "ok", service: "audit-fitsm-api" }))
    .get("/ready", async ({ set }) => {
      const startedAt = Date.now();
      try {
        const [dbRows] = await db.query<RowDataPacket[]>("SELECT 1 AS db_ok");
        const dbOk = Number(dbRows?.[0]?.db_ok ?? 0) === 1;
        if (!dbOk) {
          throw new Error("Database ping failed");
        }

        const [migrationRows] = await db.query<RowDataPacket[]>(
          "SELECT COUNT(*) AS applied_count FROM schema_migrations",
        );

        return {
          status: "ready",
          checks: {
            db: {
              status: "ok",
              latencyMs: Date.now() - startedAt,
            },
            migrations: {
              status: "ok",
              appliedCount: Number(migrationRows?.[0]?.applied_count ?? 0),
            },
          },
        };
      } catch (error) {
        set.status = 503;
        const expose = process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test";
        return {
          status: "not_ready",
          error: expose && error instanceof Error ? error.message : "Readiness check failed",
        };
      }
    })
    .get("/openapi.json", ({ auth, set }) => {
      if (!docsArePublic() && !auth) {
        set.status = 401;
        return unauthorized;
      }
      return openApiDoc;
    })
    .get("/docs", ({ set, auth }) => {
      if (!docsArePublic() && !auth) {
        set.status = 401;
        return unauthorized;
      }

      set.headers["content-type"] = "text/html; charset=utf-8";
      return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>Audit FitSM API Docs</title>
    <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@${SWAGGER_UI_VERSION}/swagger-ui.css" />
  </head>
  <body>
    <div id="swagger-ui"></div>
    <script src="https://unpkg.com/swagger-ui-dist@${SWAGGER_UI_VERSION}/swagger-ui-bundle.js"></script>
    <script>
      window.ui = SwaggerUIBundle({
        url: '/openapi.json',
        dom_id: '#swagger-ui'
      });
    </script>
  </body>
</html>`;
    });
};

export type AppBase = ReturnType<typeof createAppBase>;
