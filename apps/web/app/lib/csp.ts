// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

import { THEME_INIT_SCRIPT } from "./theme";

/** Port the API listens on when NEXT_PUBLIC_API_URL is not set (mirrors apiBaseUrl() in api.ts). */
export const DEFAULT_API_PORT = 1261;

const HOSTNAME = /^(?:[a-z0-9-]+(?:\.[a-z0-9-]+)*|\[[0-9a-f:.]+\])$/i;

/** Base64 of the SHA-256 of `text` (UTF-8), for a CSP 'sha256-…' source. Works in Node and the edge runtime. */
export async function sha256Base64(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  let binary = "";
  for (const byte of new Uint8Array(digest)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

let themeHashPromise: Promise<string> | null = null;

/** CSP source for the inline theme script, hashed from the same constant the layout renders. */
export const themeScriptHashSource = (): Promise<string> => {
  themeHashPromise ??= sha256Base64(THEME_INIT_SCRIPT).then((hash) => `'sha256-${hash}'`);
  return themeHashPromise;
};

/** Origin ("scheme://host[:port]") of an absolute http(s) URL, or null. */
export const originOf = (value: string | undefined | null): string | null => {
  if (!value) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.origin;
  } catch {
    return null;
  }
};

/** Hostnames the Host header may name when NEXT_PUBLIC_API_URL is unset (WEB_ALLOWED_HOSTS default). */
export const DEFAULT_ALLOWED_HOSTS = ["127.0.0.1", "localhost"] as const;

const DNS_NAME = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/;
const IPV6_BODY = /^[0-9a-f.]*:[0-9a-f.]*:[0-9a-f:.]*$/; // at least two colons

/**
 * Canonical form of a hostname for allowlist comparison: lower case, IPv6 literals without
 * brackets. Returns null for anything that is not a plain DNS name or IP literal (ports,
 * schemes, paths, whitespace, wildcards).
 */
export const normalizeHostname = (value: string): string | null => {
  let host = value.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
    return host.includes(":") && IPV6_BODY.test(host) ? host : null;
  }
  if (host.includes(":")) return IPV6_BODY.test(host) ? host : null;
  return DNS_NAME.test(host) ? host : null;
};

/**
 * Parses WEB_ALLOWED_HOSTS (comma-separated hostnames, case-insensitive). Unset or blank gives
 * DEFAULT_ALLOWED_HOSTS. Malformed entries are dropped; if none survive, the set is empty and no
 * Host-derived API origin is ever allowed (fail closed).
 */
export const parseAllowedHosts = (raw: string | undefined | null): ReadonlySet<string> => {
  if (!raw?.trim()) return new Set<string>(DEFAULT_ALLOWED_HOSTS);
  const hosts = new Set<string>();
  for (const entry of raw.split(",")) {
    const host = normalizeHostname(entry);
    if (host) hosts.add(host);
  }
  return hosts;
};

/** True when `hostname` (as parsed from the Host header) is in the allowlist. */
export const isAllowedHost = (hostname: string, allowed: ReadonlySet<string>): boolean => {
  const host = normalizeHostname(hostname);
  return host !== null && allowed.has(host);
};

/**
 * Origin the browser will call for the API: NEXT_PUBLIC_API_URL when set and valid, else the
 * page's own hostname on DEFAULT_API_PORT (same rule as apiBaseUrl()) — but only when that
 * hostname is in `allowedHosts`, because it comes from the client-controlled Host header.
 * Returns null otherwise, so connect-src stays 'self' and headers can never inject CSP syntax
 * or widen the policy to an arbitrary origin.
 */
export const apiOriginFor = (
  configured: string | undefined,
  protocol: string,
  hostname: string,
  allowedHosts: ReadonlySet<string> = parseAllowedHosts(undefined),
): string | null => {
  const fromEnv = originOf(configured);
  if (fromEnv) return fromEnv;
  if (protocol !== "http:" && protocol !== "https:") return null;
  if (!HOSTNAME.test(hostname)) return null;
  if (!isAllowedHost(hostname, allowedHosts)) return null;
  return `${protocol}//${hostname}:${DEFAULT_API_PORT}`;
};

/**
 * Warning to log (once per process) when a production build has no usable NEXT_PUBLIC_API_URL,
 * or null when none is needed.
 */
export const missingApiUrlWarning = (nodeEnv: string | undefined, configured: string | undefined): string | null => {
  if (nodeEnv !== "production" || originOf(configured)) return null;
  return (
    "[csp] NEXT_PUBLIC_API_URL is not set (or not a valid http(s) URL). The API origin in connect-src " +
    "falls back to the request Host header on port " +
    DEFAULT_API_PORT +
    ", limited to WEB_ALLOWED_HOSTS. Set NEXT_PUBLIC_API_URL at build time for deployments behind a reverse proxy."
  );
};

export type CspOptions = {
  nonce: string;
  themeHash: string;
  apiOrigin: string | null;
  dev: boolean;
  /** Dev only: origin of the page, so the HMR websocket can connect. */
  pageHost?: string | null;
};

/** Builds the Content-Security-Policy header value. */
export const buildCsp = ({ nonce, themeHash, apiOrigin, dev, pageHost }: CspOptions): string => {
  const scriptSrc = ["'self'", `'nonce-${nonce}'`, themeHash, "'strict-dynamic'"];
  if (dev) scriptSrc.push("'unsafe-eval'");
  const connectSrc = ["'self'"];
  if (apiOrigin) connectSrc.push(apiOrigin);
  if (dev && pageHost) connectSrc.push(`ws://${pageHost}`, `wss://${pageHost}`);
  // <style> elements: production needs the nonce only (Next.js serves CSS as <link>; Radix Dialog's
  // scroll lock injects a <style> tagged via __webpack_nonce__, see components/layout/csp-nonce.tsx).
  // Dev keeps 'unsafe-inline' without a nonce (a nonce would disable it) for webpack style-loader HMR
  // and the Next.js dev overlay, which inject <style> elements without a nonce.
  const styleElem = dev ? ["'self'", "'unsafe-inline'"] : ["'self'", `'nonce-${nonce}'`];

  return [
    "default-src 'self'",
    `script-src ${scriptSrc.join(" ")}`,
    // Fallback for browsers without style-src-elem/-attr (Chrome < 75, Firefox < 108, Safari < 15.4):
    // the element policy, so they block inline style attributes rather than gain 'unsafe-inline'.
    `style-src ${styleElem.join(" ")}`,
    `style-src-elem ${styleElem.join(" ")}`,
    // style="" attributes (server-rendered React style props, Next.js built-in error pages) cannot run
    // script or load resources beyond img-src/font-src; React's client-side style updates use the
    // CSSOM, which CSP does not restrict.
    "style-src-attr 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    `connect-src ${connectSrc.join(" ")}`,
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ].join("; ");
};
