// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

/** Mirrors the API password policy (apps/api/src/password-policy.ts): 8 to 1024 characters (code points). */
export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 1024;

/** Length in characters (Unicode code points), as the API counts it. */
export const passwordLength = (value: string): number => [...value].length;

/** Error text for a new password that the API would reject, or "" when it is acceptable. */
export const newPasswordError = (newPassword: string, confirmPassword: string, currentPassword?: string): string => {
  const length = passwordLength(newPassword);
  if (length < MIN_PASSWORD_LENGTH) return `The new password must be at least ${MIN_PASSWORD_LENGTH} characters.`;
  if (length > MAX_PASSWORD_LENGTH) return `The new password must be at most ${MAX_PASSWORD_LENGTH} characters.`;
  if (currentPassword !== undefined && newPassword === currentPassword) {
    return "The new password must differ from the current password.";
  }
  if (newPassword !== confirmPassword) return "The new password and its confirmation do not match.";
  return "";
};

/** Error text for the self-service change form (current, new and confirmation), or "" when it can be sent. */
export const changePasswordError = (currentPassword: string, newPassword: string, confirmPassword: string): string => {
  if (!currentPassword) return "Enter your current password.";
  if (passwordLength(currentPassword) > MAX_PASSWORD_LENGTH) return "The current password is incorrect.";
  return newPasswordError(newPassword, confirmPassword, currentPassword);
};
