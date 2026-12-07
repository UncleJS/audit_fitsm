// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { z } from "zod";

export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 1024;

/** Length in characters (Unicode code points), the way JSON Schema minLength/maxLength count. */
export const passwordLength = (value: string): number => [...value].length;

/**
 * A password of `min` to MAX_PASSWORD_LENGTH characters, counted as code points like the OpenAPI minLength and
 * maxLength (zod's min/max count UTF-16 units, so four astral characters would pass min(8)). The UTF-16 max is a
 * cheap pre-check that never rejects a valid value (one code point is at most two UTF-16 units).
 */
export const passwordText = (min: number = MIN_PASSWORD_LENGTH) =>
  z
    .string()
    .max(MAX_PASSWORD_LENGTH * 2)
    .refine(
      (value) => {
        const length = passwordLength(value);
        return length >= min && length <= MAX_PASSWORD_LENGTH;
      },
      { message: `must be ${min}-${MAX_PASSWORD_LENGTH} characters` },
    );

/** PUT /me/password. "newPassword differs from currentPassword" is checked by the route (not expressible in OpenAPI). */
export const changeOwnPasswordSchema = z.object({
  currentPassword: passwordText(1),
  newPassword: passwordText(),
});

/** PUT /orgs/:orgId/users/:userId/password. */
export const resetUserPasswordSchema = z.object({
  newPassword: passwordText(),
});
