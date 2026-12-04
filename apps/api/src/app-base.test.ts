// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { beforeAll, beforeEach, describe, expect, it } from "bun:test";

// config.ts reads the environment at import time, so it is set before the dynamic import below. No database
// connection is opened: these routes never query.
process.env.JWT_SECRET ??= "app-base-test-secret-not-for-production";
process.env.DB_PASSWORD ??= "app-base-test-password";
process.env.MAX_REQUEST_BODY_BYTES = "1024";

type TestApp = { handle: (request: Request) => Promise<Response> };
let app: TestApp;
let resetRateLimits: () => void;

beforeAll(async () => {
  const { createAppBase } = await import("./app-base");
  ({ resetRateLimits } = await import("./rate-limit"));
  app = createAppBase()
    .get("/health", () => ({ ok: true }))
    .get("/orgs/:orgId/ping", ({ params }) => ({ orgId: Number(params.orgId) }))
    .post("/echo", ({ body }) => ({ received: body !== undefined })) as unknown as TestApp;
});

beforeEach(() => resetRateLimits());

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
