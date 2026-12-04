// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { apiOriginFor, buildCsp, sha256Base64, themeScriptHashSource } from "./csp";
import { THEME_INIT_SCRIPT } from "./theme";

describe("theme script hash", () => {
  it("matches an independent SHA-256 of the exact inline script", async () => {
    const expected = createHash("sha256").update(THEME_INIT_SCRIPT, "utf8").digest("base64");
    expect(await sha256Base64(THEME_INIT_SCRIPT)).toBe(expected);
    expect(await themeScriptHashSource()).toBe(`'sha256-${expected}'`);
  });
});

describe("apiOriginFor", () => {
  it("prefers the configured API URL origin", () => {
    expect(apiOriginFor("https://api.example.test/v1/", "http:", "app.example.test")).toBe("https://api.example.test");
  });

  it("falls back to the page hostname on the API port", () => {
    expect(apiOriginFor(undefined, "http:", "127.0.0.1")).toBe("http://127.0.0.1:1261");
    expect(apiOriginFor("", "https:", "audit.example.test")).toBe("https://audit.example.test:1261");
  });

  it("refuses hostnames that could inject CSP syntax", () => {
    expect(apiOriginFor(undefined, "http:", "evil; script-src *")).toBeNull();
    expect(apiOriginFor(undefined, "javascript:", "x")).toBeNull();
  });
});

describe("buildCsp", () => {
  const base = { nonce: "abc", themeHash: "'sha256-xyz'", apiOrigin: "http://h:1261", dev: false };

  it("locks down plugins, base URI, framing and form targets", () => {
    const csp = buildCsp(base);
    for (const directive of ["object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'", "form-action 'self'"]) {
      expect(csp).toContain(directive);
    }
    expect(csp).toContain("script-src 'self' 'nonce-abc' 'sha256-xyz' 'strict-dynamic'");
    expect(csp).toContain("connect-src 'self' http://h:1261");
  });

  it("allows eval only in development", () => {
    expect(buildCsp(base)).not.toContain("unsafe-eval");
    expect(buildCsp({ ...base, dev: true })).toContain("'unsafe-eval'");
  });
});
