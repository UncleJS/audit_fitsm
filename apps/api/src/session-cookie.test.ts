// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { afterEach, describe, expect, it } from "bun:test";
import {
  applySessionCookieSecure,
  clearSessionCookieHeader,
  isHttpsRequest,
  isSecureCookieEnv,
  parseSessionCookieSecure,
  readSessionCookie,
  SESSION_COOKIE,
  sessionCookieHeader,
  sessionCookieSecure,
  withSessionCookieSecure,
} from "./session-cookie";

const originalNodeEnv = process.env.NODE_ENV;

afterEach(() => {
  if (originalNodeEnv === undefined) {
    delete process.env.NODE_ENV;
  } else {
    process.env.NODE_ENV = originalNodeEnv;
  }
});

describe("sessionCookieHeader", () => {
  it("builds an httpOnly strict cookie without Secure in development", () => {
    process.env.NODE_ENV = "development";
    expect(sessionCookieHeader("a.b c", 900.7)).toBe(
      `${SESSION_COOKIE}=a.b%20c; HttpOnly; SameSite=Strict; Path=/; Max-Age=900`,
    );
  });

  it("adds Secure in production and staging", () => {
    for (const env of ["production", "staging"]) {
      process.env.NODE_ENV = env;
      expect(sessionCookieHeader("tok", 60).endsWith("; Secure")).toBe(true);
      expect(clearSessionCookieHeader().endsWith("; Secure")).toBe(true);
    }
  });

  it("clamps negative max-age and clears with Max-Age=0", () => {
    process.env.NODE_ENV = "test";
    expect(sessionCookieHeader("tok", -5)).toContain("Max-Age=0");
    expect(clearSessionCookieHeader()).toBe(`${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
  });
});

describe("isSecureCookieEnv", () => {
  it("is true only for production-like environments", () => {
    expect(isSecureCookieEnv("production")).toBe(true);
    expect(isSecureCookieEnv("staging")).toBe(true);
    expect(isSecureCookieEnv("development")).toBe(false);
    expect(isSecureCookieEnv(undefined)).toBe(false);
  });
});

describe("readSessionCookie", () => {
  const withCookie = (cookie?: string) =>
    new Request("http://localhost/me", cookie ? { headers: { cookie } } : undefined);

  it("reads and decodes the session cookie among others", () => {
    expect(readSessionCookie(withCookie(`theme=dark; ${SESSION_COOKIE}=a.b%20c; other=1`))).toBe("a.b c");
  });

  it("returns null when absent, empty or malformed", () => {
    expect(readSessionCookie(withCookie())).toBeNull();
    expect(readSessionCookie(withCookie("theme=dark"))).toBeNull();
    expect(readSessionCookie(withCookie(`${SESSION_COOKIE}=`))).toBeNull();
    expect(readSessionCookie(withCookie(`${SESSION_COOKIE}=%E0%A4%A`))).toBeNull();
  });

  it("does not match cookies whose name only starts with the session name", () => {
    expect(readSessionCookie(withCookie(`${SESSION_COOKIE}_old=x`))).toBeNull();
  });
});

describe("parseSessionCookieSecure", () => {
  it("defaults to auto and accepts auto, 1 and 0", () => {
    expect(parseSessionCookieSecure(undefined)).toBe("auto");
    expect(parseSessionCookieSecure("")).toBe("auto");
    expect(parseSessionCookieSecure(" AUTO ")).toBe("auto");
    expect(parseSessionCookieSecure("1")).toBe("always");
    expect(parseSessionCookieSecure("0")).toBe("never");
  });

  it("rejects anything else", () => {
    for (const bad of ["yes", "true", "2", "on", "secure"]) {
      expect(() => parseSessionCookieSecure(bad)).toThrow("SESSION_COOKIE_SECURE");
    }
  });
});

describe("isHttpsRequest", () => {
  const request = (url: string, proto?: string) =>
    new Request(url, proto ? { headers: { "x-forwarded-proto": proto } } : undefined);

  it("trusts the request URL scheme", () => {
    expect(isHttpsRequest(request("https://example.test/auth/login"), false)).toBe(true);
    expect(isHttpsRequest(request("http://example.test/auth/login"), false)).toBe(false);
  });

  it("reads X-Forwarded-Proto only behind a trusted proxy, using the rightmost entry", () => {
    expect(isHttpsRequest(request("http://api/auth/login", "https"), false)).toBe(false);
    expect(isHttpsRequest(request("http://api/auth/login", "https"), true)).toBe(true);
    expect(isHttpsRequest(request("http://api/auth/login", "HTTPS"), true)).toBe(true);
    expect(isHttpsRequest(request("http://api/auth/login", "https, http"), true)).toBe(false);
    expect(isHttpsRequest(request("http://api/auth/login", "http, https"), true)).toBe(true);
    expect(isHttpsRequest(request("http://api/auth/login"), true)).toBe(false);
  });
});

describe("sessionCookieSecure", () => {
  const http = new Request("http://api/auth/login");
  const https = new Request("https://api/auth/login");
  const proxied = new Request("http://api/auth/login", { headers: { "x-forwarded-proto": "https" } });

  it("auto: Secure over HTTPS and in production/staging", () => {
    expect(sessionCookieSecure(http, "auto", false, "development")).toBe(false);
    expect(sessionCookieSecure(https, "auto", false, "development")).toBe(true);
    expect(sessionCookieSecure(proxied, "auto", false, "development")).toBe(false);
    expect(sessionCookieSecure(proxied, "auto", true, "development")).toBe(true);
    expect(sessionCookieSecure(http, "auto", false, "production")).toBe(true);
    expect(sessionCookieSecure(http, "auto", false, "staging")).toBe(true);
  });

  it("1 and 0 force it on or off", () => {
    expect(sessionCookieSecure(http, "always", false, "development")).toBe(true);
    expect(sessionCookieSecure(https, "never", true, "production")).toBe(false);
  });
});

describe("withSessionCookieSecure / applySessionCookieSecure", () => {
  it("adds or removes Secure on set and clear headers", () => {
    process.env.NODE_ENV = "test";
    const set = sessionCookieHeader("tok", 60);
    const clear = clearSessionCookieHeader();
    expect(withSessionCookieSecure(set, true)).toBe(`${set}; Secure`);
    expect(withSessionCookieSecure(clear, true)).toBe(`${clear}; Secure`);
    expect(withSessionCookieSecure(`${set}; Secure`, true)).toBe(`${set}; Secure`);
    expect(withSessionCookieSecure(`${set}; Secure`, false)).toBe(set);
    expect(withSessionCookieSecure(set, false)).toBe(set);
    expect(sessionCookieHeader("tok", 60, true)).toBe(`${set}; Secure`);
    expect(clearSessionCookieHeader(true)).toBe(`${clear}; Secure`);
  });

  it("leaves other cookies alone", () => {
    expect(withSessionCookieSecure("theme=dark; Path=/", true)).toBe("theme=dark; Path=/");
  });

  it("rewrites the set-cookie response header in place", () => {
    process.env.NODE_ENV = "test";
    const headers: Record<string, unknown> = { "set-cookie": sessionCookieHeader("tok", 60) };
    applySessionCookieSecure(headers, true);
    expect(String(headers["set-cookie"]).endsWith("; Secure")).toBe(true);

    const list: Record<string, unknown> = { "set-cookie": [clearSessionCookieHeader(), "theme=dark"] };
    applySessionCookieSecure(list, true);
    expect(list["set-cookie"]).toEqual([`${clearSessionCookieHeader()}; Secure`, "theme=dark"]);

    const none: Record<string, unknown> = {};
    applySessionCookieSecure(none, true);
    expect(none["set-cookie"]).toBeUndefined();
  });
});
