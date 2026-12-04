// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

import { describe, expect, it } from "bun:test";
import { decodeHtmlEntities } from "./text-format";

describe("decodeHtmlEntities", () => {
  it("decodes ampersand entities for UI labels", () => {
    expect(decodeHtmlEntities("Top Management Commitment &amp; Accountability")).toBe(
      "Top Management Commitment & Accountability",
    );
  });

  it("decodes numeric entities", () => {
    expect(decodeHtmlEntities("A &#38; B and C &#x26; D")).toBe("A & B and C & D");
  });

  it("keeps plain strings untouched", () => {
    expect(decodeHtmlEntities("Already plain & text")).toBe("Already plain & text");
  });

  it("leaves out-of-range and surrogate code points unchanged without throwing", () => {
    for (const entity of ["&#x110000;", "&#1114112;", "&#xD800;", "&#57343;", "&#99999999999999999999;"]) {
      expect(decodeHtmlEntities(`a${entity}b`)).toBe(`a${entity}b`);
    }
  });

  it("decodes NUL references like any other scalar value", () => {
    // U+0000 is never produced: a NUL can truncate text in other consumers (HTML maps it to U+FFFD).
    expect(decodeHtmlEntities("a&#0;b&#x0000;c")).toBe("a&#0;b&#x0000;c");
  });

  it("decodes the highest valid code point and zero-padded references", () => {
    expect(decodeHtmlEntities("&#x10FFFF;")).toBe(String.fromCodePoint(0x10ffff));
    expect(decodeHtmlEntities("&#x0000041;&#00065;")).toBe("AA");
  });
});
