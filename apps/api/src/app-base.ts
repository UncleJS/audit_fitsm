// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { jwt } from "@elysiajs/jwt";
import Elysia, { ParseError, status } from "elysia";
import { EVIDENCE_STREAM_BODY, isEvidenceUploadRequest } from "./evidence-store";
import {
  checkIpRequestRateLimit,
  checkRouteRequestRateLimit,
  setRateLimitMaxBuckets,
  UNMATCHED_ROUTE,
} from "./rate-limit";
import { applySessionCookieSecure, sessionCookieSecure } from "./session-cookie";
import { authTimeOf, isPastSessionMaxAge } from "./session-lifetime";
import type { AuthPayload, RowDataPacket } from "./support";
import {
  ACTIVE_ROLE_ROWS_SQL,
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
import type { RateLimitResult } from "./types";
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

/** Finalizes `Secure` on a session cookie this response sets or clears (SESSION_COOKIE_SECURE). */
const finalizeSessionCookie = (set: HeaderSet, request: Request): void => {
  if (set.headers["set-cookie"] === undefined) return;
  applySessionCookieSecure(set.headers, sessionCookieSecure(request, config.sessionCookieSecure, config.trustProxy));
};

const payloadTooLarge = { error: "Payload too large" };

const rateLimitExceeded = { error: "Rate limit exceeded" };

/** Sets 429 and Retry-After on `set` and returns the body; used where a plain return ends the request. */
const rateLimited = (set: HeaderSet & { status?: number | string }, rate: RateLimitResult) => {
  set.status = 429;
  set.headers["retry-after"] = String(rate.retryAfterSec ?? 1);
  return rateLimitExceeded;
};

type RouteLimitContext = {
  request: Request;
  server: Parameters<typeof clientAddress>[1];
  /** Elysia's matched route template (e.g. `/audits/:auditId`); undefined when no route matched. */
  route?: unknown;
};

/** Counts the request in its per-route bucket: the matched route template, or one shared bucket for 404s. */
const checkRouteLimit = ({ request, server, route }: RouteLimitContext): RateLimitResult =>
  checkRouteRequestRateLimit(
    clientAddress(request, server, config.trustProxy),
    request.method,
    typeof route === "string" && route !== "" ? route : UNMATCHED_ROUTE,
    config.rateLimit,
  );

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

      // An upload is often answered before its body is read (rate limit, role, CSRF, ID check); the unread rest
      // would stall a reused connection, so every upload response closes it.
      const evidenceUpload = isEvidenceUploadRequest(request);
      if (evidenceUpload) set.headers.connection = "close";

      // Rate limits come in two steps. The IP-wide bucket is checked here, before routing and before any body is
      // read. The per-route bucket needs Elysia's matched route template, which only exists after routing, so it is
      // checked in onTransform below (and for unmatched paths and bodies that fail to parse, in onError).
      const method = request.method.toUpperCase();
      const rate = checkIpRequestRateLimit(clientAddress(request, server, config.trustProxy), config.rateLimit);
      if (!rate.allowed) {
        return rateLimited(set, rate);
      }

      // The larger evidence upload cap is only for callers with a session cookie: an upload without one is refused
      // here, before any of its body is read (the session itself is verified later, in derive and the handler).
      if (evidenceUpload && readSessionCookie(request) === null) {
        set.status = 401;
        return unauthorized;
      }

      // Declared oversized bodies are refused before anything reads them. Bodies without a Content-Length are
      // capped while they are read (onParse). Bun's own maxRequestBodySize (see index.ts) sits just above the
      // evidence upload cap as a backstop. The evidence upload route streams its raw body itself and has its own,
      // larger cap (EVIDENCE_MAX_FILE_BYTES).
      const bodyCap = evidenceUpload ? config.evidence.maxFileBytes : config.maxRequestBodyBytes;
      if (contentLengthExceeds(request.headers.get("content-length"), bodyCap)) {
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
      // The evidence upload handler streams the raw body to disk with its own cap; nothing is read here.
      if (isEvidenceUploadRequest(request)) return EVIDENCE_STREAM_BODY;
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
    .onTransform(({ request, server, route, set }) => {
      // Runs after routing and body parsing (bodies are size-capped and the IP-wide bucket was already checked in
      // onRequest), but before validation, the session lookup in derive (registered below, so it runs later) and
      // the handler. Keyed on the route template, so junk or ID-varying paths share one bucket per route.
      const rate = checkRouteLimit({ request, server, route });
      if (!rate.allowed) {
        set.headers["retry-after"] = String(rate.retryAfterSec ?? 1);
        // A transform hook ends the request only by returning a status response. Elysia's runtime honours that
        // (covered by app-base.test.ts), but TransformHandler is typed to return void, hence the cast.
        return status(429, rateLimitExceeded) as unknown as undefined;
      }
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
      finalizeSessionCookie(set, request);
    })
    .onError(({ code, error, set, request, server, route }) => {
      applySecurityHeaders(set, request);
      finalizeSessionCookie(set, request);

      const payloadTooLargeInParse =
        error instanceof PayloadTooLargeError || (error as { cause?: unknown })?.cause instanceof PayloadTooLargeError;
      if (payloadTooLargeInParse) {
        // The rest of the body is unread on the socket; reusing the connection would stall the client's next request.
        set.headers.connection = "close";
      }

      // These errors happen before onTransform, so the request has not been counted in a per-route bucket yet.
      // Unmatched paths (404) all share one bucket per client source and method; failed parses use their route.
      if (code === "NOT_FOUND" || code === "PARSE" || payloadTooLargeInParse) {
        const rate = checkRouteLimit({ request, server, route: code === "NOT_FOUND" ? undefined : route });
        if (!rate.allowed) {
          return rateLimited(set, rate);
        }
      }

      // Errors thrown while parsing reach here wrapped in Elysia's ParseError, with the original as `cause`.
      if (payloadTooLargeInParse) {
        set.status = 413;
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

      const [roleRows] = await db.query<RowDataPacket[]>(ACTIVE_ROLE_ROWS_SQL, [userId]);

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
