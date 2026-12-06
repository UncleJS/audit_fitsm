// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
export const SESSION_COOKIE = "audit_fitsm_session";

/**
 * SESSION_COOKIE_SECURE: "auto" (default) sets `Secure` when the request came in over HTTPS (directly, or per
 * X-Forwarded-Proto when TRUST_PROXY=1) and always in production/staging; "1" always; "0" never.
 */
export type SessionCookieSecureMode = "auto" | "always" | "never";

/** Parses SESSION_COOKIE_SECURE; anything other than auto/1/0 (or empty) fails loudly at boot. */
export const parseSessionCookieSecure = (raw: string | undefined): SessionCookieSecureMode => {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "" || value === "auto") return "auto";
  if (value === "1") return "always";
  if (value === "0") return "never";
  throw new Error(`Environment variable SESSION_COOKIE_SECURE must be auto, 1 or 0, got: ${JSON.stringify(raw)}`);
};

/** Production and staging are served over HTTPS, so the session cookie must never travel in clear text there. */
export const isSecureCookieEnv = (nodeEnv: string | undefined = process.env.NODE_ENV): boolean =>
  nodeEnv === "production" || nodeEnv === "staging";

/**
 * True when the client reached us over HTTPS: the request URL itself is https, or (only with a trusted reverse
 * proxy) the rightmost X-Forwarded-Proto entry, which the proxy itself set, is https. Without a trusted proxy the
 * header is client-controlled and ignored.
 */
export const isHttpsRequest = (request: Request, trustProxy: boolean): boolean => {
  try {
    if (new URL(request.url).protocol === "https:") return true;
  } catch {
    // fall through to the proxy header
  }
  if (!trustProxy) return false;
  const hops = (request.headers.get("x-forwarded-proto") ?? "")
    .split(",")
    .map((hop) => hop.trim().toLowerCase())
    .filter(Boolean);
  return hops[hops.length - 1] === "https";
};

/** Whether this response's session cookie gets the `Secure` attribute. */
export const sessionCookieSecure = (
  request: Request,
  mode: SessionCookieSecureMode,
  trustProxy: boolean,
  nodeEnv: string | undefined = process.env.NODE_ENV,
): boolean => {
  if (mode === "always") return true;
  if (mode === "never") return false;
  return isSecureCookieEnv(nodeEnv) || isHttpsRequest(request, trustProxy);
};

const secureAttribute = (secure: boolean): string => (secure ? "; Secure" : "");

/**
 * Builds the session cookie. `secure` defaults to the environment only; the app finalizes it per request with
 * `applySessionCookieSecure` (SESSION_COOKIE_SECURE), so callers need not pass it.
 */
export const sessionCookieHeader = (token: string, maxAgeSec: number, secure = isSecureCookieEnv()): string =>
  `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.max(0, Math.floor(maxAgeSec))}${secureAttribute(secure)}`;

export const clearSessionCookieHeader = (secure = isSecureCookieEnv()): string =>
  `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secureAttribute(secure)}`;

const SECURE_ATTRIBUTE = /;\s*secure\s*(?=;|$)/gi;

/** Adds or removes `Secure` on a session cookie header; other cookies are returned unchanged. */
export const withSessionCookieSecure = (cookie: string, secure: boolean): string => {
  if (!cookie.startsWith(`${SESSION_COOKIE}=`)) return cookie;
  return `${cookie.replace(SECURE_ATTRIBUTE, "")}${secureAttribute(secure)}`;
};

/**
 * Finalizes the `Secure` attribute of a session cookie in the response headers (set or clear), so every route
 * that writes the cookie follows SESSION_COOKIE_SECURE without passing the request around.
 */
export const applySessionCookieSecure = (headers: Record<string, unknown>, secure: boolean): void => {
  const current = headers["set-cookie"];
  if (typeof current === "string") {
    headers["set-cookie"] = withSessionCookieSecure(current, secure);
  } else if (Array.isArray(current)) {
    headers["set-cookie"] = current.map((value) => withSessionCookieSecure(String(value), secure));
  }
};

export const readSessionCookie = (request: Request): string | null => {
  const raw = request.headers.get("cookie");
  if (!raw) return null;

  for (const part of raw.split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const name = trimmed.slice(0, eq);
    if (name !== SESSION_COOKIE) continue;
    const value = trimmed.slice(eq + 1);
    if (!value) return null;
    try {
      return decodeURIComponent(value);
    } catch {
      return null;
    }
  }

  return null;
};
