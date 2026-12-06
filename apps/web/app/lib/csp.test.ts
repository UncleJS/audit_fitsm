// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import {
  apiOriginFor,
  buildCsp,
  isAllowedHost,
  missingApiUrlWarning,
  normalizeHostname,
  parseAllowedHosts,
  sha256Base64,
  themeScriptHashSource,
} from "./csp";
import { THEME_INIT_SCRIPT } from "./theme";

describe("theme script hash", () => {
  it("matches an independent SHA-256 of the exact inline script", async () => {
    const expected = createHash("sha256").update(THEME_INIT_SCRIPT, "utf8").digest("base64");
    expect(await sha256Base64(THEME_INIT_SCRIPT)).toBe(expected);
    expect(await themeScriptHashSource()).toBe(`'sha256-${expected}'`);
  });
});

describe("parseAllowedHosts", () => {
  it("defaults to loopback names when unset or blank", () => {
    expect([...parseAllowedHosts(undefined)].sort()).toEqual(["127.0.0.1", "localhost"]);
    expect([...parseAllowedHosts("")].sort()).toEqual(["127.0.0.1", "localhost"]);
    expect([...parseAllowedHosts("  ")].sort()).toEqual(["127.0.0.1", "localhost"]);
  });

  it("lower-cases entries and trims whitespace", () => {
    expect([...parseAllowedHosts(" Audit.Example.TEST , LOCALHOST ")].sort()).toEqual([
      "audit.example.test",
      "localhost",
    ]);
  });

  it("accepts IPv6 literals with or without brackets", () => {
    expect([...parseAllowedHosts("[::1],FE80::1")].sort()).toEqual(["::1", "fe80::1"]);
  });

  it("drops malformed entries and fails closed when none remain", () => {
    const hosts = parseAllowedHosts("good.test,,https://x.test,host:1260,*.test,a b,evil;x,[nope]");
    expect([...hosts]).toEqual(["good.test"]);
    expect(parseAllowedHosts(",,https://x.test").size).toBe(0);
  });
});

describe("normalizeHostname / isAllowedHost", () => {
  it("normalizes case and IPv6 brackets", () => {
    expect(normalizeHostname("LocalHost")).toBe("localhost");
    expect(normalizeHostname("[::1]")).toBe("::1");
    expect(normalizeHostname("host:80")).toBeNull();
    expect(normalizeHostname("dead:80")).toBeNull();
  });

  it("matches case-insensitively and across bracket forms", () => {
    const allowed = parseAllowedHosts("audit.example.test,::1");
    expect(isAllowedHost("AUDIT.example.test", allowed)).toBe(true);
    expect(isAllowedHost("[::1]", allowed)).toBe(true);
    expect(isAllowedHost("other.example.test", allowed)).toBe(false);
  });
});

describe("apiOriginFor", () => {
  it("prefers the configured API URL origin, whatever the Host header says", () => {
    expect(apiOriginFor("https://api.example.test/v1/", "http:", "app.example.test")).toBe("https://api.example.test");
    expect(apiOriginFor("https://api.example.test", "http:", "evil.test", new Set())).toBe("https://api.example.test");
  });

  it("falls back to an allowlisted page hostname on the API port", () => {
    expect(apiOriginFor(undefined, "http:", "127.0.0.1")).toBe("http://127.0.0.1:1261");
    expect(apiOriginFor(undefined, "http:", "LOCALHOST")).toBe("http://LOCALHOST:1261");
    const allowed = parseAllowedHosts("audit.example.test");
    expect(apiOriginFor("", "https:", "audit.example.test", allowed)).toBe("https://audit.example.test:1261");
    expect(apiOriginFor("", "https:", "Audit.Example.Test", allowed)).toBe("https://Audit.Example.Test:1261");
  });

  it("fails closed for a hostname outside the allowlist", () => {
    expect(apiOriginFor(undefined, "https:", "audit.example.test")).toBeNull();
    expect(apiOriginFor(undefined, "http:", "attacker.test", parseAllowedHosts("audit.example.test"))).toBeNull();
    expect(apiOriginFor(undefined, "http:", "127.0.0.1", parseAllowedHosts("https://bad"))).toBeNull();
  });

  it("ignores a malformed configured URL and applies the allowlist", () => {
    expect(apiOriginFor("not a url", "http:", "localhost")).toBe("http://localhost:1261");
    expect(apiOriginFor("javascript:alert(1)", "http:", "attacker.test")).toBeNull();
  });

  it("handles IPv6 literals", () => {
    const allowed = parseAllowedHosts("::1");
    expect(apiOriginFor(undefined, "http:", "[::1]", allowed)).toBe("http://[::1]:1261");
    expect(apiOriginFor(undefined, "http:", "[::2]", allowed)).toBeNull();
    expect(apiOriginFor(undefined, "http:", "[::1]")).toBeNull();
  });

  it("refuses hostnames that could inject CSP syntax", () => {
    const allowed = parseAllowedHosts("x");
    expect(apiOriginFor(undefined, "http:", "evil; script-src *", allowed)).toBeNull();
    expect(apiOriginFor(undefined, "javascript:", "x", allowed)).toBeNull();
  });
});

describe("missingApiUrlWarning", () => {
  it("warns only in production without a valid NEXT_PUBLIC_API_URL", () => {
    expect(missingApiUrlWarning("production", undefined)).toContain("NEXT_PUBLIC_API_URL");
    expect(missingApiUrlWarning("production", "not a url")).not.toBeNull();
    expect(missingApiUrlWarning("production", "https://api.example.test")).toBeNull();
    expect(missingApiUrlWarning("development", undefined)).toBeNull();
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

  it("allows inline <style> elements in production only by nonce", () => {
    const csp = buildCsp(base);
    expect(csp).toContain("style-src 'self' 'nonce-abc';");
    expect(csp).toContain("style-src-elem 'self' 'nonce-abc';");
    expect(csp).toContain("style-src-attr 'unsafe-inline';");
    const elem = csp.split("; ").find((directive) => directive.startsWith("style-src-elem "));
    expect(elem).not.toContain("unsafe-inline");
    const fallback = csp.split("; ").find((directive) => directive.startsWith("style-src "));
    expect(fallback).not.toContain("unsafe-inline");
  });

  it("allows inline <style> elements in development without a nonce, which would disable 'unsafe-inline'", () => {
    const csp = buildCsp({ ...base, dev: true });
    expect(csp).toContain("style-src 'self' 'unsafe-inline';");
    expect(csp).toContain("style-src-elem 'self' 'unsafe-inline';");
    expect(csp).toContain("style-src-attr 'unsafe-inline';");
    expect(csp).not.toMatch(/style-src[^;]*'nonce-/);
  });

  it("allows eval only in development", () => {
    expect(buildCsp(base)).not.toContain("unsafe-eval");
    expect(buildCsp({ ...base, dev: true })).toContain("'unsafe-eval'");
  });
});
