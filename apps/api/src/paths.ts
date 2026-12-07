// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { isAbsolute, relative, resolve, sep } from "node:path";

export const safeFileSegment = (value: string): string =>
  String(value)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 80);

export class ExportPathError extends Error {
  constructor(message = "Export path is not allowed") {
    super(message);
    this.name = "ExportPathError";
  }
}

/**
 * Resolves `rel` inside `root` and returns the absolute path. Throws ExportPathError for an empty path, a NUL byte,
 * any `..` segment (either slash style), an absolute path, or anything that would land outside `root` or on `root`
 * itself.
 */
export const resolveStoredPath = (root: string, rel: string): string => {
  if (!rel || rel.includes("\0")) {
    throw new ExportPathError();
  }

  const normalized = rel.replace(/\\/g, "/");
  if (normalized.split("/").some((segment) => segment === "..")) {
    throw new ExportPathError();
  }
  if (isAbsolute(normalized)) {
    throw new ExportPathError();
  }

  const base = resolve(root);
  const absolute = resolve(base, normalized);
  const relPath = relative(base, absolute);
  if (!relPath || relPath.startsWith("..") || relPath.split(sep).includes("..") || isAbsolute(relPath)) {
    throw new ExportPathError();
  }
  return absolute;
};

/** Resolves a stored PDF export path inside EXPORTS_DIR; see resolveStoredPath. */
export const resolveExportPath = (exportsDir: string, filePath: string): string =>
  resolveStoredPath(exportsDir, filePath);

export const contentDispositionAttachment = (fileName: string): string => {
  const cleaned = fileName
    .replace(/[\r\n"]/g, "")
    .replace(/[^A-Za-z0-9._ -]/g, "_")
    .slice(0, 180);
  const safe = cleaned.trim() || "export.pdf";
  return `attachment; filename="${safe}"`;
};

/**
 * RFC 6266 / RFC 8187 attachment disposition for a user-supplied file name: an ASCII fallback in `filename` (non-ASCII
 * and unsafe characters become `_`) and the exact UTF-8 name, percent-encoded, in `filename*`. CR, LF and quotes are
 * dropped first, so the header can never be split or broken out of.
 */
export const contentDispositionAttachmentUtf8 = (fileName: string, fallback = "attachment"): string => {
  const stripped = String(fileName)
    // A lone surrogate would make encodeURIComponent throw.
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what is stripped here
    .replace(/[\u0000-\u001f\u007f"\\]/g, "");
  const ascii =
    stripped
      .replace(/[^A-Za-z0-9._ -]/g, "_")
      .slice(0, 180)
      .trim() || fallback;
  const encoded = encodeURIComponent(stripped || fallback).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
};
