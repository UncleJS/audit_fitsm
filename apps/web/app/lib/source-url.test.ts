// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

import { describe, expect, it } from "bun:test";
import { DEFAULT_SOURCE_URL, sourceUrl } from "./source-url";

describe("sourceUrl", () => {
  it("defaults to the public repository when unset or blank", () => {
    expect(sourceUrl(undefined)).toBe(DEFAULT_SOURCE_URL);
    expect(sourceUrl(null)).toBe(DEFAULT_SOURCE_URL);
    expect(sourceUrl("   ")).toBe(DEFAULT_SOURCE_URL);
  });

  it("uses a configured absolute http(s) URL", () => {
    expect(sourceUrl(" https://git.example.test/org/audit_fitsm ")).toBe("https://git.example.test/org/audit_fitsm");
    expect(sourceUrl("http://intranet.test/src.tar.gz")).toBe("http://intranet.test/src.tar.gz");
  });

  it("rejects non-http(s) and relative values", () => {
    expect(sourceUrl("javascript:alert(1)")).toBe(DEFAULT_SOURCE_URL);
    expect(sourceUrl("data:text/html,x")).toBe(DEFAULT_SOURCE_URL);
    expect(sourceUrl("/source")).toBe(DEFAULT_SOURCE_URL);
    expect(sourceUrl("not a url")).toBe(DEFAULT_SOURCE_URL);
  });
});
