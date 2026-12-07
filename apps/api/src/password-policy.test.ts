// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { describe, expect, it } from "bun:test";
import {
  changeOwnPasswordSchema,
  MAX_PASSWORD_LENGTH,
  passwordLength,
  passwordText,
  resetUserPasswordSchema,
} from "./password-policy";

describe("passwordText", () => {
  it("accepts 8 to 1024 characters", () => {
    expect(passwordText().safeParse("a".repeat(8)).success).toBe(true);
    expect(passwordText().safeParse("a".repeat(MAX_PASSWORD_LENGTH)).success).toBe(true);
    expect(passwordText().safeParse("a".repeat(7)).success).toBe(false);
    expect(passwordText().safeParse("a".repeat(MAX_PASSWORD_LENGTH + 1)).success).toBe(false);
  });

  it("counts code points, not UTF-16 units, like JSON Schema", () => {
    const astral = "\u{1F512}";
    expect(passwordLength(astral)).toBe(1);
    expect(passwordText().safeParse(astral.repeat(4)).success).toBe(false);
    expect(passwordText().safeParse(astral.repeat(8)).success).toBe(true);
    expect(passwordText().safeParse(astral.repeat(MAX_PASSWORD_LENGTH)).success).toBe(true);
    expect(passwordText().safeParse(astral.repeat(MAX_PASSWORD_LENGTH + 1)).success).toBe(false);
  });

  it("rejects non-strings", () => {
    expect(passwordText().safeParse(12345678).success).toBe(false);
    expect(passwordText().safeParse(null).success).toBe(false);
  });
});

describe("changeOwnPasswordSchema", () => {
  it("needs a non-empty current password and a policy-compliant new one", () => {
    expect(changeOwnPasswordSchema.safeParse({ currentPassword: "x", newPassword: "longenough" }).success).toBe(true);
    expect(changeOwnPasswordSchema.safeParse({ currentPassword: "", newPassword: "longenough" }).success).toBe(false);
    expect(changeOwnPasswordSchema.safeParse({ currentPassword: "x", newPassword: "short" }).success).toBe(false);
    expect(changeOwnPasswordSchema.safeParse({ newPassword: "longenough" }).success).toBe(false);
  });
});

describe("resetUserPasswordSchema", () => {
  it("applies the creation policy", () => {
    expect(resetUserPasswordSchema.safeParse({ newPassword: "longenough" }).success).toBe(true);
    expect(resetUserPasswordSchema.safeParse({ newPassword: "short" }).success).toBe(false);
    expect(resetUserPasswordSchema.safeParse({}).success).toBe(false);
  });
});
