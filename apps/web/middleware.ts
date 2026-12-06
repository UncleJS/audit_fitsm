// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

import { type NextRequest, NextResponse } from "next/server";
import { apiOriginFor, buildCsp, missingApiUrlWarning, parseAllowedHosts, themeScriptHashSource } from "./app/lib/csp";

// Read at runtime, not inlined at build: only NEXT_PUBLIC_* and next.config `env` are inlined.
// Self-hosted `next dev` / `next start` hand the server's process.env to middleware.
const allowedHosts = parseAllowedHosts(process.env.WEB_ALLOWED_HOSTS);
let warnedMissingApiUrl = false;

/**
 * Sets a per-request nonce Content-Security-Policy. Next.js reads the nonce from the request's
 * `content-security-policy` header and adds it to the framework and page scripts it renders.
 * The inline theme script is allowed by its SHA-256 hash, computed from THEME_INIT_SCRIPT.
 */
export async function middleware(request: NextRequest) {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const nonce = btoa(String.fromCharCode(...bytes));

  const dev = process.env.NODE_ENV === "development";
  if (!warnedMissingApiUrl) {
    warnedMissingApiUrl = true;
    const warning = missingApiUrlWarning(process.env.NODE_ENV, process.env.NEXT_PUBLIC_API_URL);
    if (warning) console.warn(warning);
  }
  const host = request.headers.get("host") ?? request.nextUrl.host;
  let hostname = request.nextUrl.hostname;
  try {
    hostname = new URL(`http://${host}`).hostname;
  } catch {
    // keep nextUrl's hostname
  }
  // X-Forwarded-Proto only picks http vs https for an allowlisted host's API origin, so a forged
  // value cannot widen connect-src to another host; honouring it keeps TLS-terminating proxies working.
  const forwardedProto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  const protocol =
    forwardedProto === "https" || forwardedProto === "http" ? `${forwardedProto}:` : request.nextUrl.protocol;

  const csp = buildCsp({
    nonce,
    themeHash: await themeScriptHashSource(),
    apiOrigin: apiOriginFor(process.env.NEXT_PUBLIC_API_URL, protocol, hostname, allowedHosts),
    dev,
    pageHost: dev && /^[a-z0-9.\-:[\]]+$/i.test(host) ? host : null,
  });

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("content-security-policy", csp);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("content-security-policy", csp);
  return response;
}

export const config = {
  matcher: [
    {
      // Pages only: skip static assets and prefetches, which need no CSP of their own.
      source: "/((?!_next/static|_next/image|favicon.ico).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
};
