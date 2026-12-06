// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

const PLACEHOLDER_ORIGIN = "http://relative.invalid";
const AUTH_PATHS = new Set(["/login", "/logout"]);

/** Exactly one leading "/" followed by end of string or a character that is not "/" or "\". */
const SAFE_SHAPE = /^\/(?:$|[^/\\])/;

const isAuthPath = (pathname: string): boolean => {
  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    // keep the raw pathname
  }
  const normalized = decoded.replace(/\/+$/, "").toLowerCase() || "/";
  return AUTH_PATHS.has(normalized);
};

/** One normalization pass: parse against a placeholder origin and rebuild path + search + hash, or null. */
const normalizeOnce = (value: string): string | null => {
  if (!SAFE_SHAPE.test(value)) return null;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
  if (/[\u0000-\u001f\u007f\\]/.test(value)) return null;
  let parsed: URL;
  try {
    parsed = new URL(value, PLACEHOLDER_ORIGIN);
  } catch {
    return null;
  }
  if (parsed.origin !== PLACEHOLDER_ORIGIN) return null;
  const output = `${parsed.pathname}${parsed.search}${parsed.hash}`;
  // Validate the final output, not just the input: dot segments ("/.//evil.com", "/%2e//evil.com")
  // can collapse into a protocol-relative "//evil.com" after parsing.
  if (!SAFE_SHAPE.test(output)) return null;
  if (isAuthPath(parsed.pathname)) return null;
  return output;
};

/**
 * Returns `raw` normalized when it is a safe same-site relative path ("/..."), otherwise "/".
 * Rejects protocol-relative ("//host"), backslash tricks ("/\\host"), absolute URLs, control
 * characters, dot-segment tricks that collapse into "//host", and auth pages (any case, trailing
 * slashes) that would loop or sign the user out. The result is idempotent: safeNextPath(x) === x
 * for every x it returns.
 */
export const safeNextPath = (raw: string | null | undefined): string => {
  if (!raw) return "/";
  const first = normalizeOnce(String(raw));
  if (first === null) return "/";
  const second = normalizeOnce(first);
  // Re-parse the output with the same placeholder origin; it must be a fixed point.
  if (second === null || second !== first) return "/";
  return first;
};

/** Builds the login URL that brings the user back to `currentPath` afterwards. */
export const loginUrlFor = (currentPath: string | null | undefined): string => {
  const next = safeNextPath(currentPath);
  return next === "/" ? "/login" : `/login?next=${encodeURIComponent(next)}`;
};
