// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

/**
 * Content sniffing and file-name cleaning for evidence attachments. The stored type always comes from the bytes,
 * never from the client: only PDF, PNG, JPEG and UTF-8 plain text are accepted.
 *
 * Polyglot policy:
 * - The first 1 KiB of every file must not contain `<html`, `<script`, `<svg` or `<!doctype`
 *   (case-insensitive); for text, `<?xml` is refused as well. This catches HTML/SVG disguised as text or images
 *   and PDFs with an HTML head that a browser would sniff as a page.
 * - A file that a ZIP reader would open (an end-of-central-directory record, `PK\x05\x06`, in the last
 *   64 KiB + 22 bytes) is refused for every type, so JPEG+ZIP / PNG+JAR style polyglots are rejected.
 * - Other trailing data after an image or PDF is accepted: cameras and editors append metadata there, and the
 *   bytes are never rendered by the app (downloads are `attachment`, `nosniff` and a sandboxed CSP).
 */

export type EvidenceKind = "pdf" | "png" | "jpeg" | "text";

export type EvidenceType = {
  kind: EvidenceKind;
  contentType: "application/pdf" | "image/png" | "image/jpeg" | "text/plain";
  /** Extension of every stored name of this type. */
  canonicalExtension: string;
  /** Lower-case client extensions accepted for this type; all are stored as the canonical one. */
  extensions: readonly string[];
};

export const EVIDENCE_TYPES: Record<EvidenceKind, EvidenceType> = {
  pdf: { kind: "pdf", contentType: "application/pdf", canonicalExtension: "pdf", extensions: ["pdf"] },
  png: { kind: "png", contentType: "image/png", canonicalExtension: "png", extensions: ["png"] },
  jpeg: { kind: "jpeg", contentType: "image/jpeg", canonicalExtension: "jpg", extensions: ["jpg", "jpeg"] },
  text: { kind: "text", contentType: "text/plain", canonicalExtension: "txt", extensions: ["txt", "text", "log"] },
};

export const evidenceTypeByContentType = (contentType: string): EvidenceType | null =>
  Object.values(EVIDENCE_TYPES).find((type) => type.contentType === contentType) ?? null;

export type SniffRejectReason = "empty" | "unsupported_type" | "active_content" | "embedded_archive";

export type SniffResult = { ok: true; type: EvidenceType } | { ok: false; reason: SniffRejectReason };

/** Bytes inspected for active-content markers. */
export const SNIFF_HEAD_BYTES = 1024;
/** A ZIP end-of-central-directory record sits in the last 22 bytes plus up to 65535 bytes of comment. */
export const ZIP_TAIL_BYTES = 22 + 65535;

const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG_IHDR = [0x49, 0x48, 0x44, 0x52]; // IHDR at offset 12
const JPEG_MAGIC = [0xff, 0xd8, 0xff];
const ZIP_EOCD = [0x50, 0x4b, 0x05, 0x06];

const ACTIVE_MARKERS = ["<html", "<script", "<svg", "<!doctype"];
const TEXT_ONLY_MARKERS = ["<?xml"];

const startsWith = (bytes: Uint8Array, magic: number[], offset = 0): boolean =>
  bytes.length >= offset + magic.length && magic.every((value, index) => bytes[offset + index] === value);

const containsSequence = (bytes: Uint8Array, sequence: number[]): boolean => {
  outer: for (let i = 0; i + sequence.length <= bytes.length; i += 1) {
    for (let j = 0; j < sequence.length; j += 1) {
      if (bytes[i + j] !== sequence[j]) continue outer;
    }
    return true;
  }
  return false;
};

/** Lower-cases ASCII letters only, byte by byte (latin1), so multi-byte UTF-8 never shifts offsets. */
const asciiLower = (bytes: Uint8Array): string => {
  let out = "";
  for (const byte of bytes) {
    out += String.fromCharCode(byte >= 0x41 && byte <= 0x5a ? byte + 0x20 : byte);
  }
  return out;
};

export const hasActiveMarker = (head: Uint8Array, includeTextMarkers: boolean): boolean => {
  const lowered = asciiLower(head.subarray(0, SNIFF_HEAD_BYTES));
  const markers = includeTextMarkers ? [...ACTIVE_MARKERS, ...TEXT_ONLY_MARKERS] : ACTIVE_MARKERS;
  return markers.some((marker) => lowered.includes(marker));
};

export type ContentSniffer = {
  /** Feeds the next chunk of the file, in order. */
  push: (chunk: Uint8Array) => void;
  /** Classifies everything pushed so far. */
  finish: () => SniffResult;
};

/**
 * Incremental sniffer for a streamed upload: keeps the first 1 KiB and the last ZIP_TAIL_BYTES, validates UTF-8
 * with a streaming fatal decoder and watches for binary control bytes, so the result does not depend on how the body was
 * chunked and the file never has to be held in memory.
 */
/**
 * C0 controls that do not occur in plain text (everything but tab, LF, VT, FF, CR and ESC, which log files use for
 * colours), and DEL. In UTF-8 these bytes only ever stand for themselves, so a byte check is exact.
 */
const isBinaryControlByte = (byte: number): boolean =>
  byte <= 0x08 || (byte >= 0x0e && byte <= 0x1a) || (byte >= 0x1c && byte <= 0x1f) || byte === 0x7f;

export const createContentSniffer = (): ContentSniffer => {
  let head: Uint8Array = new Uint8Array(0);
  let tail: Uint8Array = new Uint8Array(0);
  let total = 0;
  let validUtf8 = true;
  let hasBinaryControl = false;
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

  const append = (left: Uint8Array, right: Uint8Array): Uint8Array => {
    const out = new Uint8Array(left.length + right.length);
    out.set(left, 0);
    out.set(right, left.length);
    return out;
  };

  return {
    push: (chunk) => {
      if (chunk.length === 0) return;
      total += chunk.length;
      if (head.length < SNIFF_HEAD_BYTES) {
        head = append(head, chunk.subarray(0, SNIFF_HEAD_BYTES - head.length));
      }
      tail = chunk.length >= ZIP_TAIL_BYTES ? chunk.slice(chunk.length - ZIP_TAIL_BYTES) : append(tail, chunk);
      if (tail.length > ZIP_TAIL_BYTES) tail = tail.slice(tail.length - ZIP_TAIL_BYTES);
      if (!hasBinaryControl && chunk.some(isBinaryControlByte)) hasBinaryControl = true;
      if (validUtf8) {
        try {
          decoder.decode(chunk, { stream: true });
        } catch {
          validUtf8 = false;
        }
      }
    },
    finish: () => {
      if (total === 0) return { ok: false, reason: "empty" };
      if (validUtf8) {
        try {
          decoder.decode(); // flush: a truncated multi-byte sequence at the end is invalid
        } catch {
          validUtf8 = false;
        }
      }
      let type: EvidenceType | null = null;
      if (startsWith(head, PDF_MAGIC)) type = EVIDENCE_TYPES.pdf;
      else if (startsWith(head, PNG_MAGIC) && startsWith(head, PNG_IHDR, 12)) type = EVIDENCE_TYPES.png;
      else if (startsWith(head, JPEG_MAGIC)) type = EVIDENCE_TYPES.jpeg;
      else if (validUtf8 && !hasBinaryControl) type = EVIDENCE_TYPES.text;

      if (hasActiveMarker(head, type === null || type.kind === "text")) return { ok: false, reason: "active_content" };
      if (!type) return { ok: false, reason: "unsupported_type" };
      if (containsSequence(tail, ZIP_EOCD)) return { ok: false, reason: "embedded_archive" };
      return { ok: true, type };
    },
  };
};

/** One-shot sniff of a complete buffer. */
export const sniffEvidence = (bytes: Uint8Array): SniffResult => {
  const sniffer = createContentSniffer();
  sniffer.push(bytes);
  return sniffer.finish();
};

// ---------------------------------------------------------------------------------------------------------------
// File names
// ---------------------------------------------------------------------------------------------------------------

/** Longest stored file name stem, in code points (the extension is added on top). */
export const MAX_FILE_STEM_CHARS = 120;

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
// C0 and C1 controls, DEL, bidi embeddings/overrides/isolates and marks, zero-width characters, BOM, line and
// paragraph separators, and the characters Windows or POSIX treat as path syntax.
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what is stripped here
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff/\\:*?"<>|]/g;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/i;

export type CleanFileName = {
  /** Cleaned stem (never empty). */
  stem: string;
  /** Lower-case extension from the client name when it is a known one (KNOWN_EXTENSIONS), else null. */
  extension: string | null;
};

/** Every extension of an accepted type. Only these count as a name's extension; any other suffix is name text. */
export const KNOWN_EXTENSIONS: ReadonlySet<string> = new Set(
  Object.values(EVIDENCE_TYPES).flatMap((type) => type.extensions),
);

/**
 * Cleans a client-supplied file name: drops lone surrogates, normalises to NFC, keeps only the last path segment,
 * strips control, bidi, zero-width and path characters, collapses whitespace, strips leading dots and spaces and
 * trailing dots and spaces, caps the stem at MAX_FILE_STEM_CHARS code points and prefixes Windows device names
 * (`CON.pdf` → `_CON.pdf`). The part after the last dot is the extension only when it is a known extension of an
 * accepted type (case ignored); otherwise it stays part of the stem (`Scan 2026.01.15`, `notes.v2`).
 */
export const cleanFileName = (raw: string): CleanFileName => {
  let name = String(raw ?? "")
    .replace(LONE_SURROGATE, "")
    .normalize("NFC");
  const lastSlash = Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\"));
  if (lastSlash >= 0) name = name.slice(lastSlash + 1);
  name = name
    .replace(UNSAFE_CHARS, "")
    .replace(/\s+/gu, " ")
    .replace(/^[.\s]+/u, "")
    .replace(/[.\s]+$/u, "");

  let stem = name;
  let extension: string | null = null;
  const dot = name.lastIndexOf(".");
  if (dot > 0) {
    const candidate = name.slice(dot + 1).toLowerCase();
    if (KNOWN_EXTENSIONS.has(candidate)) {
      extension = candidate;
      stem = name.slice(0, dot).replace(/[.\s]+$/u, "");
    }
  }

  stem = Array.from(stem).slice(0, MAX_FILE_STEM_CHARS).join("").trim();
  if (!stem) stem = "evidence";
  const firstSegment = stem.split(".")[0] ?? "";
  if (WINDOWS_RESERVED.test(firstSegment.trim())) stem = `_${stem}`;
  return { stem, extension };
};

/**
 * The stored name for a cleaned client name and the sniffed type, or null when the client's extension is a known
 * extension of a different type (415: `image.png` holding text). The stored extension is always the type's
 * canonical one (`.JPEG` → `.jpg`, `.log` → `.txt`); a name without a known extension gets it appended
 * (`notes.v2` → `notes.v2.txt`, `page.html` → `page.html.txt`).
 */
export const storedFileName = (clean: CleanFileName, type: EvidenceType): string | null => {
  if (clean.extension !== null && !type.extensions.includes(clean.extension)) return null;
  return `${clean.stem}.${type.canonicalExtension}`;
};
