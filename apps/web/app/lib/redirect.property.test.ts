// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

import { describe, expect, it } from "bun:test";
import fc from "fast-check";
import { loginUrlFor, safeNextPath } from "./redirect";

const ORIGIN = "http://x.invalid";

const FRAGMENTS = [
  "/",
  "//",
  "\\",
  ".",
  "..",
  "%2e",
  "%2E",
  "%2f",
  "%2F",
  "%5c",
  "%5C",
  "login",
  "LOGIN",
  "logout",
  "LogOut",
  "evil.com",
  "?",
  "#",
  "\t",
  "\n",
  "audits",
  "12",
  "@",
  ":",
  "http:",
  "%09",
  "%00",
  " ",
];

const fragmentPath = fc
  .array(fc.constantFrom(...FRAGMENTS), { minLength: 1, maxLength: 8 })
  .map((parts) => parts.join(""));
const slashFirstFragmentPath = fragmentPath.map((path) => `/${path}`);
const anyInput = fc.oneof(fc.string(), fc.string({ unit: "binary" }), fragmentPath, slashFirstFragmentPath);

const assertSafe = (input: string): void => {
  const result = safeNextPath(input);
  if (result !== "/") {
    expect(result).toMatch(/^\/(?![/\\])/);
  }
  const parsed = new URL(result, ORIGIN);
  expect(parsed.origin).toBe(ORIGIN);
  const path = parsed.pathname.replace(/\/+$/, "").toLowerCase();
  expect(path === "/login" || path === "/logout").toBe(false);
  expect(safeNextPath(result)).toBe(result);
};

describe("safeNextPath properties", () => {
  it("only returns same-origin relative paths that never point at auth pages, idempotently", () => {
    fc.assert(
      fc.property(anyInput, (input) => {
        assertSafe(input);
      }),
      { numRuns: 2000 },
    );
  });

  it("regression: dot-segment and encoded protocol-relative tricks", () => {
    for (const input of ["/.//evil.com", "/%2e//evil.com", "/./\\evil.com", "/a/..//evil.com", "/%2E%2E//evil.com"]) {
      assertSafe(input);
    }
  });

  it("regression: auth pages with trailing slash or different case", () => {
    for (const input of ["/login/", "/LOGIN", "/logout/", "/Logout", "/login//", "/./login", "/x/../logout"]) {
      assertSafe(input);
    }
  });

  it("loginUrlFor always targets /login and carries only a safe next", () => {
    fc.assert(
      fc.property(anyInput, (input) => {
        const url = new URL(loginUrlFor(input), ORIGIN);
        expect(url.origin).toBe(ORIGIN);
        expect(url.pathname).toBe("/login");
        const next = url.searchParams.get("next");
        if (next !== null) assertSafe(next);
      }),
      { numRuns: 1000 },
    );
  });
});
