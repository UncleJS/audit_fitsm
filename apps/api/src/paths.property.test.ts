// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { describe, expect, it } from "bun:test";
import fc from "fast-check";
import { ExportPathError, resolveExportPath } from "./paths";
import { normalizeRoutePath } from "./rate-limit";

const BASE = "/workspace/data/exports";

const SEGMENTS = [
  "..",
  ".",
  "/",
  "//",
  "\\",
  "%2e",
  "%2e%2e",
  "%2f",
  "\0",
  "a",
  "b.pdf",
  "1",
  "audit-3",
  "~",
  " ",
  "...",
  ".. ",
  "%00",
];
const relativePath = fc.oneof(
  fc.array(fc.constantFrom(...SEGMENTS), { minLength: 1, maxLength: 10 }).map((parts) => parts.join("")),
  fc.array(fc.constantFrom(...SEGMENTS), { minLength: 1, maxLength: 10 }).map((parts) => parts.join("/")),
  fc.string(),
  fc.string({ unit: "binary" }),
);

describe("resolveExportPath properties", () => {
  it("either throws ExportPathError or stays strictly inside the exports dir", () => {
    fc.assert(
      fc.property(relativePath, (rel) => {
        let out: string | null = null;
        try {
          out = resolveExportPath(BASE, rel);
        } catch (error) {
          expect(error).toBeInstanceOf(ExportPathError);
          return;
        }
        expect(out.startsWith(`${BASE}/`)).toBe(true);
        expect(out.split("/").includes("..")).toBe(false);
        expect(out.includes("\0")).toBe(false);
      }),
      { numRuns: 3000 },
    );
  });

  it("regression: classic traversal inputs are rejected", () => {
    for (const rel of ["../x", "a/../../x", "..\\x", "/etc/passwd", "a\0b", "", ".", "./", "a/.."]) {
      expect(() => resolveExportPath(BASE, rel)).toThrow(ExportPathError);
    }
  });
});

/** Decodes like a router would before handing the segment to Number(); undecodable segments stay raw. */
const decoded = (segment: string): string => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
};

/**
 * A segment the API would read as a numeric ID: the routes use Number(params.x), which also accepts
 * hex ("0x1"), exponents ("1e3"), fractions, signs and surrounding whitespace, and params arrive decoded.
 */
const isNumericIdSegment = (segment: string): boolean => {
  if (segment === ":id") return false;
  const value = decoded(segment);
  return value.trim() !== "" && Number.isFinite(Number(value));
};

const ID_SEGMENTS = [
  "12",
  "0",
  "007",
  "0x1",
  "0X1f",
  "1e3",
  "1.5",
  "-1",
  "+1",
  " 1",
  "%31",
  "%30x1",
  "1%20",
  "abc",
  "audits",
  "",
  ":id",
];
const routePath = fc.oneof(
  fc
    .array(fc.constantFrom(...ID_SEGMENTS, "orgs", "workspace", "exports"), { minLength: 1, maxLength: 6 })
    .map((parts) => `/${parts.join("/")}`),
  fc.string(),
  fc.string({ unit: "binary" }),
);

describe("normalizeRoutePath properties", () => {
  it("never throws", () => {
    fc.assert(
      fc.property(routePath, (path) => {
        expect(() => normalizeRoutePath(path)).not.toThrow();
      }),
      { numRuns: 2000 },
    );
  });

  it("output contains no numeric ID segments (no per-ID bucket evasion)", () => {
    fc.assert(
      fc.property(routePath, (path) => {
        const out = normalizeRoutePath(path);
        const offending = out.split("/").filter(isNumericIdSegment);
        expect(offending).toEqual([]);
      }),
      { numRuns: 2000 },
    );
  });

  it("is idempotent", () => {
    fc.assert(
      fc.property(routePath, (path) => {
        const once = normalizeRoutePath(path);
        expect(normalizeRoutePath(once)).toBe(once);
      }),
      { numRuns: 2000 },
    );
  });
});
