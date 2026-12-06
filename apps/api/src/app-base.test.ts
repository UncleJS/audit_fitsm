// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";

// config.ts reads the environment at import time, so it is set before the dynamic import below. No database
// connection is opened: these routes never query.
process.env.JWT_SECRET ??= "app-base-test-secret-not-for-production";
process.env.DB_PASSWORD ??= "app-base-test-password";
process.env.MAX_REQUEST_BODY_BYTES = "1024";

type TestApp = { handle: (request: Request) => Promise<Response> };
let app: TestApp;
let resetRateLimits: () => void;
let config: typeof import("./config").config;
let savedConfig: {
  rateLimit: typeof config.rateLimit;
  trustProxy: boolean;
  sessionCookieSecure: typeof config.sessionCookieSecure;
};

beforeAll(async () => {
  const { createAppBase } = await import("./app-base");
  ({ resetRateLimits } = await import("./rate-limit"));
  ({ config } = await import("./config"));
  const { clearSessionCookieHeader, sessionCookieHeader } = await import("./session-cookie");
  app = createAppBase()
    .get("/health", () => ({ ok: true }))
    .get("/orgs/:orgId/ping", ({ params }) => ({ orgId: Number(params.orgId) }))
    .post("/echo", ({ body }) => ({ received: body !== undefined }))
    .post("/session", ({ set }) => {
      set.headers["set-cookie"] = sessionCookieHeader("token", 60);
      return { ok: true };
    })
    .post("/session/end", ({ set }) => {
      set.status = 401;
      set.headers["set-cookie"] = clearSessionCookieHeader();
      return { error: "Unauthorized" };
    }) as unknown as TestApp;
});

beforeEach(() => {
  resetRateLimits();
  // config is a plain object; tests below change limits and flags, so each test starts from the loaded values.
  savedConfig = {
    rateLimit: { ...config.rateLimit },
    trustProxy: config.trustProxy,
    sessionCookieSecure: config.sessionCookieSecure,
  };
});

afterEach(() => {
  Object.assign(config.rateLimit, savedConfig.rateLimit);
  config.trustProxy = savedConfig.trustProxy;
  config.sessionCookieSecure = savedConfig.sessionCookieSecure;
});

const url = (path: string) => `http://localhost${path}`;
const csrf = { "x-audit-fitsm": "1", "content-type": "application/json" };

const expectSecurityHeaders = (response: Response) => {
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("cross-origin-resource-policy")).toBe("same-origin");
  expect(response.headers.get("cross-origin-opener-policy")).toBe("same-origin");
};

describe("security headers", () => {
  it("sends no-store everywhere except /health", async () => {
    const health = await app.handle(new Request(url("/health")));
    expect(health.status).toBe(200);
    expectSecurityHeaders(health);
    expect(health.headers.get("cache-control")).not.toBe("no-store");

    const ping = await app.handle(new Request(url("/orgs/5/ping")));
    expect(ping.status).toBe(200);
    expect(await ping.json()).toEqual({ orgId: 5 });
    expect(ping.headers.get("cache-control")).toBe("no-store");
  });

  it("applies them to OPTIONS and CSRF early returns", async () => {
    const options = await app.handle(new Request(url("/echo"), { method: "OPTIONS" }));
    expect(options.status).toBe(204);
    expectSecurityHeaders(options);

    const noCsrf = await app.handle(new Request(url("/echo"), { method: "POST", body: "{}" }));
    expect(noCsrf.status).toBe(403);
    expectSecurityHeaders(noCsrf);
    expect(noCsrf.headers.get("cache-control")).toBe("no-store");
  });
});

describe("ID params", () => {
  it("answers 400 for invalid IDs", async () => {
    for (const bad of ["abc", "0", "-1", "1.5", "1e3", "9007199254740992"]) {
      const response = await app.handle(new Request(url(`/orgs/${bad}/ping`)));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "Invalid request payload" });
      expectSecurityHeaders(response);
    }
  });
});

describe("request body size", () => {
  it("refuses a declared oversized body with JSON 413", async () => {
    const body = JSON.stringify({ text: "x".repeat(2000) });
    const headers = { ...csrf, "content-length": String(body.length) };
    const response = await app.handle(new Request(url("/echo"), { method: "POST", headers, body }));
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: "Payload too large" });
    expectSecurityHeaders(response);
  });

  it("refuses an oversized streamed body without Content-Length", async () => {
    const chunk = new TextEncoder().encode(`{"text":"${"x".repeat(2000)}"}`);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk);
        controller.close();
      },
    });
    const request = new Request(url("/echo"), { method: "POST", headers: csrf, body: stream });
    expect(request.headers.has("content-length")).toBe(false);
    const response = await app.handle(request);
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: "Payload too large" });
  });

  it("accepts small bodies and never answers 500 for deeply nested JSON", async () => {
    const ok = await app.handle(new Request(url("/echo"), { method: "POST", headers: csrf, body: '{"a":1}' }));
    expect(ok.status).toBe(200);

    const nested = `${"[".repeat(500)}${"]".repeat(500)}`;
    const deep = await app.handle(new Request(url("/echo"), { method: "POST", headers: csrf, body: nested }));
    expect(deep.status).toBeLessThan(500);

    const broken = await app.handle(new Request(url("/echo"), { method: "POST", headers: csrf, body: "{" }));
    expect(broken.status).toBe(400);
  });
});

describe("request rate limits", () => {
  const get = (path: string, headers?: Record<string, string>) =>
    app.handle(new Request(url(path), headers ? { headers } : undefined));

  it("keys the per-route bucket on the matched route template, not the raw path", async () => {
    config.rateLimit.maxRequests = 3;
    for (const id of [1, 2, 3]) {
      expect((await get(`/orgs/${id}/ping`)).status).toBe(200);
    }
    const limited = await get("/orgs/4/ping");
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: "Rate limit exceeded" });
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expectSecurityHeaders(limited);
    expect(limited.headers.get("cache-control")).toBe("no-store");
    // Another route has its own bucket.
    expect((await get("/health")).status).toBe(200);
  });

  it("puts every unmatched path into one shared bucket", async () => {
    config.rateLimit.maxRequests = 3;
    for (const junk of ["/junk-a", "/junk-b/1", "/orgs/1/nope"]) {
      expect((await get(junk)).status).toBe(404);
    }
    const limited = await get("/junk-d");
    expect(limited.status).toBe(429);
    expectSecurityHeaders(limited);
    // Matched routes are unaffected by the unmatched bucket.
    expect((await get("/orgs/1/ping")).status).toBe(200);
  });

  it("counts bodies that fail to parse in their route's bucket", async () => {
    config.rateLimit.maxRequests = 2;
    const post = () => app.handle(new Request(url("/echo"), { method: "POST", headers: csrf, body: "{" }));
    expect((await post()).status).toBe(400);
    expect((await post()).status).toBe(400);
    expect((await post()).status).toBe(429);
    const valid = await app.handle(new Request(url("/echo"), { method: "POST", headers: csrf, body: "{}" }));
    expect(valid.status).toBe(429);
  });

  it("keys the IP-wide bucket on the IPv6 /64 behind a trusted proxy", async () => {
    config.trustProxy = true;
    config.rateLimit.maxRequestsPerIp = 3;
    for (const host of ["1", "2", "abcd:1234"]) {
      expect((await get("/health", { "x-forwarded-for": `2001:db8:1:2::${host}` })).status).toBe(200);
    }
    expect((await get("/health", { "x-forwarded-for": "2001:db8:1:2::ffff" })).status).toBe(429);
    expect((await get("/health", { "x-forwarded-for": "2001:db8:1:3::1" })).status).toBe(200);
  });

  it("keys the per-route bucket on the IPv6 /64 behind a trusted proxy", async () => {
    config.trustProxy = true;
    config.rateLimit.maxRequests = 2;
    expect((await get("/orgs/1/ping", { "x-forwarded-for": "2001:db8:9:9::1" })).status).toBe(200);
    expect((await get("/orgs/2/ping", { "x-forwarded-for": "2001:db8:9:9::2" })).status).toBe(200);
    expect((await get("/orgs/3/ping", { "x-forwarded-for": "2001:db8:9:9::3" })).status).toBe(429);
    expect((await get("/orgs/3/ping", { "x-forwarded-for": "2001:db8:9:a::3" })).status).toBe(200);
  });
});

describe("session cookie Secure attribute", () => {
  const originalNodeEnv = process.env.NODE_ENV;
  beforeEach(() => {
    process.env.NODE_ENV = "test";
  });
  afterEach(() => {
    if (originalNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = originalNodeEnv;
    }
  });

  const cookieOf = async (base: string, path: string, headers: Record<string, string> = {}) => {
    const init = { method: "POST", headers: { ...csrf, ...headers } };
    const response = await app.handle(new Request(`${base}${path}`, init));
    return response.headers.get("set-cookie") ?? "";
  };
  const isSecure = (cookie: string) => /;\s*Secure(;|$)/.test(cookie);

  it("auto: Secure on HTTPS requests only, for both set and clear", async () => {
    config.sessionCookieSecure = "auto";
    for (const path of ["/session", "/session/end"]) {
      const plain = await cookieOf("http://localhost", path);
      expect(plain).toContain("audit_fitsm_session=");
      expect(isSecure(plain)).toBe(false);
      expect(isSecure(await cookieOf("https://localhost", path))).toBe(true);
    }
  });

  it("auto: trusts X-Forwarded-Proto only with TRUST_PROXY", async () => {
    config.sessionCookieSecure = "auto";
    const forwarded = { "x-forwarded-proto": "https" };
    config.trustProxy = false;
    expect(isSecure(await cookieOf("http://localhost", "/session", forwarded))).toBe(false);
    config.trustProxy = true;
    expect(isSecure(await cookieOf("http://localhost", "/session", forwarded))).toBe(true);
  });

  it("1 forces Secure on, 0 forces it off", async () => {
    config.sessionCookieSecure = "always";
    expect(isSecure(await cookieOf("http://localhost", "/session"))).toBe(true);
    config.sessionCookieSecure = "never";
    expect(isSecure(await cookieOf("https://localhost", "/session/end"))).toBe(false);
  });
});
