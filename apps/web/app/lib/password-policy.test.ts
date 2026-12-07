// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { describe, expect, it } from "bun:test";
import { changePasswordError, newPasswordError, passwordLength } from "./password-policy";

describe("newPasswordError", () => {
  it("accepts 8 to 1024 characters that match the confirmation", () => {
    expect(newPasswordError("abcdefgh", "abcdefgh")).toBe("");
    expect(newPasswordError("a".repeat(1024), "a".repeat(1024))).toBe("");
  });

  it("rejects too short, too long and mismatched passwords", () => {
    expect(newPasswordError("abcdefg", "abcdefg")).toContain("at least 8");
    expect(newPasswordError("a".repeat(1025), "a".repeat(1025))).toContain("at most 1024");
    expect(newPasswordError("abcdefgh", "abcdefgx")).toContain("do not match");
  });

  it("counts code points like the API", () => {
    const astral = "\u{1F512}";
    expect(passwordLength(astral.repeat(4))).toBe(4);
    expect(newPasswordError(astral.repeat(4), astral.repeat(4))).toContain("at least 8");
    expect(newPasswordError(astral.repeat(8), astral.repeat(8))).toBe("");
  });
});

describe("changePasswordError", () => {
  it("needs the current password and a different new one", () => {
    expect(changePasswordError("", "abcdefgh", "abcdefgh")).toContain("current password");
    expect(changePasswordError("abcdefgh", "abcdefgh", "abcdefgh")).toContain("differ");
    expect(changePasswordError("old-password", "new-password", "new-password")).toBe("");
  });
});
