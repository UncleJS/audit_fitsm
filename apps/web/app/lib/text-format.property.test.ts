// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

import { describe, expect, it } from "bun:test";
import fc from "fast-check";
import { decodeHtmlEntities } from "./text-format";

/** True when the string has no lone UTF-16 surrogates. */
const isWellFormed = (value: string): boolean =>
  !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value);

const encodeAllAsNumeric = (value: string, hex: boolean): string =>
  Array.from(value)
    .map((ch) => {
      const cp = ch.codePointAt(0) ?? 0;
      return hex ? `&#x${cp.toString(16)};` : `&#${cp};`;
    })
    .join("");

const ENTITY_FRAGMENTS = [
  "&",
  ";",
  "#",
  "x",
  "X",
  "&#",
  "&#x",
  "&#x;",
  "&#;",
  "&#x110000;",
  "&#1114112;",
  "&#xD800;",
  "&#xDFFF;",
  "&#55296;",
  "&#99999999999;",
  "&#xFFFFFFFFFFFF;",
  "&amp;",
  "&lt;",
  "&nbsp;",
  "&bogus;",
  "&#0;",
  "&#x0;",
  "&#x41;",
  "a",
  "1",
  "f",
];
const entitySoup = fc
  .array(fc.constantFrom(...ENTITY_FRAGMENTS), { minLength: 1, maxLength: 12 })
  .map((parts) => parts.join(""));

describe("decodeHtmlEntities properties", () => {
  it("never throws for any string", () => {
    fc.assert(
      fc.property(fc.oneof(fc.string(), fc.string({ unit: "binary" }), entitySoup), (input) => {
        expect(() => decodeHtmlEntities(input)).not.toThrow();
      }),
      { numRuns: 2000 },
    );
  });

  it("regression: hostile numeric entities do not throw", () => {
    for (const input of ["&#x110000;", "&#xD800;", "&#99999999999;", "&#x;", "a&#x110000;b&#99999999999;c"]) {
      expect(() => decodeHtmlEntities(input)).not.toThrow();
    }
  });

  it("leaves entities for code points above U+10FFFF unchanged", () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0x110000n, max: 0xffffffffffffn }), fc.boolean(), (cp, hex) => {
        const entity = hex ? `&#x${cp.toString(16)};` : `&#${cp.toString(10)};`;
        expect(decodeHtmlEntities(`a${entity}b`)).toBe(`a${entity}b`);
      }),
      { numRuns: 500 },
    );
  });

  // Guess at intended rule: surrogate code points are not characters, so they must not produce a lone
  // surrogate. Accepted outputs are the unchanged entity or U+FFFD (what the HTML spec does).
  it("never produces lone surrogates from surrogate entities", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0xd800, max: 0xdfff }), fc.boolean(), (cp, hex) => {
        const entity = hex ? `&#x${cp.toString(16)};` : `&#${cp};`;
        const out = decodeHtmlEntities(entity);
        expect(isWellFormed(out)).toBe(true);
        expect(out === entity || out === "�").toBe(true);
      }),
      { numRuns: 500 },
    );
  });

  it("decodes numeric encodings of valid strings back to the original", () => {
    fc.assert(
      fc.property(
        fc.string({ unit: "binary" }).filter((s) => isWellFormed(s) && !s.includes("\u0000")),
        fc.boolean(),
        (input, hex) => {
          expect(decodeHtmlEntities(encodeAllAsNumeric(input, hex))).toBe(input);
        },
      ),
      { numRuns: 1000 },
    );
  });

  it("is the identity on strings without '&'", () => {
    fc.assert(
      fc.property(
        fc.string({ unit: "binary" }).filter((s) => !s.includes("&")),
        (input) => {
          expect(decodeHtmlEntities(input)).toBe(input);
        },
      ),
      { numRuns: 1000 },
    );
  });
});
