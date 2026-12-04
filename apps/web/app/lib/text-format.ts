// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

const ENTITY_MAP: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

/**
 * Decodes a numeric character reference only when it names a Unicode scalar value
 * (0 to 0x10FFFF, surrogates excluded), so every well-formed string round-trips.
 */
const decodeCodePoint = (digits: string, radix: 10 | 16, full: string): string => {
  // Cap the length first so huge numbers never reach parseInt/fromCodePoint.
  if (digits.length === 0 || digits.length > 8) return full;
  const code = Number.parseInt(digits, radix);
  if (!Number.isSafeInteger(code) || code <= 0 || code > 0x10ffff) return full;
  if (code >= 0xd800 && code <= 0xdfff) return full;
  try {
    return String.fromCodePoint(code);
  } catch {
    return full;
  }
};

/**
 * Decodes the small set of HTML entities the API may return. Numeric references are decoded
 * only for code points U+0001..U+10FFFF outside the surrogate range; anything else (including
 * `&#0;`) is returned unchanged. Never throws.
 */
export const decodeHtmlEntities = (value: unknown): string => {
  const input = String(value ?? "");
  if (!input.includes("&")) return input;

  return input.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (full, raw) => {
    const token = String(raw || "").toLowerCase();

    if (token.startsWith("#x")) return decodeCodePoint(token.slice(2).replace(/^0+(?=.)/, ""), 16, full);
    if (token.startsWith("#")) return decodeCodePoint(token.slice(1).replace(/^0+(?=.)/, ""), 10, full);

    return ENTITY_MAP[token] ?? full;
  });
};
