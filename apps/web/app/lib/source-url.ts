// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

/** Public repository of this program's Corresponding Source (AGPL-3.0 section 13). */
export const DEFAULT_SOURCE_URL = "https://github.com/UncleJS/audit_fitsm";

/**
 * URL for the footer's "Source" link: NEXT_PUBLIC_SOURCE_URL when it is an absolute http(s) URL,
 * else DEFAULT_SOURCE_URL. Anything else (javascript:, relative paths, junk) falls back, so the
 * setting can never turn the link into script.
 */
export const sourceUrl = (configured: string | undefined | null): string => {
  const value = configured?.trim();
  if (!value) return DEFAULT_SOURCE_URL;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : DEFAULT_SOURCE_URL;
  } catch {
    return DEFAULT_SOURCE_URL;
  }
};
