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

/**
 * Origin the browser will call for the API: NEXT_PUBLIC_API_URL when set, else the page's own
 * hostname on DEFAULT_API_PORT (same rule as apiBaseUrl()). Returns null for a hostname that is
 * not a plain DNS name or IP literal, so request headers can never inject CSP syntax.
 */
export const apiOriginFor = (configured: string | undefined, protocol: string, hostname: string): string | null => {
  const fromEnv = originOf(configured);
  if (fromEnv) return fromEnv;
  if (protocol !== "http:" && protocol !== "https:") return null;
  if (!HOSTNAME.test(hostname)) return null;
  return `${protocol}//${hostname}:${DEFAULT_API_PORT}`;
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

  return [
    "default-src 'self'",
    `script-src ${scriptSrc.join(" ")}`,
    // React and Radix set inline style attributes; styles cannot run code.
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    `connect-src ${connectSrc.join(" ")}`,
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ].join("; ");
};
