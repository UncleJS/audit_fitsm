// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { describe, expect, it } from "bun:test";
import fc from "fast-check";
import {
  cleanFileName,
  createContentSniffer,
  EVIDENCE_TYPES,
  MAX_FILE_STEM_CHARS,
  SNIFF_HEAD_BYTES,
  sniffEvidence,
  storedFileName,
} from "./file-sniff";

const bytes = (...parts: Array<string | number[] | Uint8Array>): Uint8Array => {
  const chunks = parts.map((part) =>
    typeof part === "string"
      ? new TextEncoder().encode(part)
      : part instanceof Uint8Array
        ? part
        : Uint8Array.from(part),
  );
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
};

const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52];
const JPEG_HEAD = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00];
const ZIP_EOCD = [0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

const kindOf = (data: Uint8Array) => {
  const result = sniffEvidence(data);
  return result.ok ? result.type.kind : result.reason;
};

describe("sniffEvidence", () => {
  it("detects the accepted types by magic bytes", () => {
    expect(kindOf(bytes("%PDF-1.7\n1 0 obj\n"))).toBe("pdf");
    expect(kindOf(bytes(PNG_HEAD, [1, 2, 3]))).toBe("png");
    expect(kindOf(bytes(JPEG_HEAD, [0xff, 0xd9]))).toBe("jpeg");
    expect(kindOf(bytes("Meeting notes, 2026-12-07\nAll good.\n"))).toBe("text");
    expect(kindOf(bytes("Übersicht: ✓ 日本語\n"))).toBe("text");
  });

  it("refuses empty files, binary junk, invalid UTF-8 and NUL bytes", () => {
    expect(kindOf(new Uint8Array(0))).toBe("empty");
    expect(kindOf(bytes([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]))).toBe("unsupported_type"); // ELF
    expect(kindOf(bytes([0xc3, 0x28]))).toBe("unsupported_type"); // invalid UTF-8
    expect(kindOf(bytes("abc", [0xe2, 0x82]))).toBe("unsupported_type"); // truncated sequence at the end
    expect(kindOf(bytes("abc", [0], "def"))).toBe("unsupported_type");
    expect(kindOf(bytes("abc", [0x01], "def"))).toBe("unsupported_type");
    expect(kindOf(bytes("tab\tcr\r\nff\fesc\u001b[31mred\u001b[0m\n"))).toBe("text");
    expect(kindOf(bytes("PK", [3, 4], "zip"))).toBe("unsupported_type");
  });

  it("refuses HTML, SVG and XML disguised as text or images (polyglots)", () => {
    expect(kindOf(bytes("<!DOCTYPE html><p>hi</p>"))).toBe("active_content");
    expect(kindOf(bytes("  <HtMl><body>x</body></html>"))).toBe("active_content");
    expect(kindOf(bytes("note\n<script>alert(1)</script>"))).toBe("active_content");
    expect(kindOf(bytes('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBe("active_content");
    expect(kindOf(bytes('<?xml version="1.0"?><a/>'))).toBe("active_content");
    expect(kindOf(bytes("%PDF-1.4\n<html><script>alert(1)</script></html>"))).toBe("active_content");
    expect(kindOf(bytes(PNG_HEAD, "<svg onload=alert(1)>"))).toBe("active_content");
    // A marker past the first 1 KiB is not inspected (only the head is what a browser would sniff).
    expect(kindOf(bytes("a".repeat(SNIFF_HEAD_BYTES), "<html>"))).toBe("text");
  });

  it("refuses files that a ZIP reader would open (JPEG+ZIP)", () => {
    expect(kindOf(bytes(JPEG_HEAD, [0xff, 0xd9], "PK", [3, 4], "payload", ZIP_EOCD))).toBe("embedded_archive");
    expect(kindOf(bytes("%PDF-1.7\n", ZIP_EOCD))).toBe("embedded_archive");
    // Other trailing data after an image is accepted.
    expect(kindOf(bytes(JPEG_HEAD, [0xff, 0xd9], "trailing camera metadata"))).toBe("jpeg");
  });

  it("does not depend on how the stream is chunked (property)", () => {
    const corpus = fc.oneof(
      fc.uint8Array({ maxLength: 3000 }),
      fc.string({ unit: "grapheme", maxLength: 600 }).map((s) => new TextEncoder().encode(s)),
      fc.uint8Array({ maxLength: 2000 }).map((tail) => bytes(PNG_HEAD, tail)),
      fc.uint8Array({ maxLength: 2000 }).map((tail) => bytes("%PDF-1.5\n", tail)),
    );
    fc.assert(
      fc.property(corpus, fc.array(fc.nat({ max: 3000 }), { maxLength: 8 }), (data, cuts) => {
        const sniffer = createContentSniffer();
        const points = [...new Set(cuts.map((c) => Math.min(c, data.length)))].sort((a, b) => a - b);
        let start = 0;
        for (const point of [...points, data.length]) {
          sniffer.push(data.subarray(start, point));
          start = point;
        }
        expect(sniffer.finish()).toEqual(sniffEvidence(data));
      }),
      { numRuns: 300 },
    );
  });

  it("accepts any valid UTF-8 without binary controls or markers as text (property)", () => {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the test excludes exactly these characters
    const binaryControl = /[\u0000-\u0008\u000e-\u001a\u001c-\u001f\u007f]/;
    const safeText = fc
      .string({ unit: "grapheme", minLength: 1, maxLength: 400 })
      .filter((s) => !binaryControl.test(s) && !s.includes("<") && !s.startsWith("%PDF-"));
    fc.assert(
      fc.property(safeText, (text) => {
        expect(kindOf(new TextEncoder().encode(text))).toBe("text");
      }),
      { numRuns: 300 },
    );
  });

  it("never accepts a head that contains an active marker, whatever the case (property)", () => {
    const marker = fc.constantFrom("<html", "<script", "<svg", "<!doctype");
    const caseFlip = (s: string, mask: number) =>
      Array.from(s)
        .map((c, i) => ((mask >> (i % 31)) & 1 ? c.toUpperCase() : c))
        .join("");
    fc.assert(
      fc.property(
        fc.constantFrom("", "%PDF-1.4\n", "plain "),
        marker,
        fc.integer(),
        fc.string({ maxLength: 200 }),
        (prefix, m, mask, rest) => {
          const result = sniffEvidence(new TextEncoder().encode(`${prefix}${caseFlip(m, mask)}${rest}`));
          expect(result.ok).toBe(false);
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe("cleanFileName", () => {
  it("keeps only the last path segment and strips traversal", () => {
    expect(cleanFileName("../../etc/passwd.txt")).toEqual({ stem: "passwd", extension: "txt" });
    expect(cleanFileName("..\\..\\windows\\win.ini.txt")).toEqual({ stem: "win.ini", extension: "txt" });
    expect(cleanFileName("..")).toEqual({ stem: "evidence", extension: null });
    expect(cleanFileName("/")).toEqual({ stem: "evidence", extension: null });
  });

  it("strips NUL, control, bidi and zero-width characters", () => {
    expect(cleanFileName("report\u0000.pdf")).toEqual({ stem: "report", extension: "pdf" });
    // RLO spoofing: "invoice\u202efdp.exe" displays as "invoiceexe.pdf".
    expect(cleanFileName("invoice\u202efdp.exe")).toEqual({ stem: "invoicefdp.exe", extension: null });
    expect(cleanFileName("a\u200bb\u2066c\r\n.png")).toEqual({ stem: "abc", extension: "png" });
  });

  it("strips leading dots and trailing dots and spaces", () => {
    expect(cleanFileName(".htaccess")).toEqual({ stem: "htaccess", extension: null });
    expect(cleanFileName("...hidden.txt")).toEqual({ stem: "hidden", extension: "txt" });
    expect(cleanFileName("name.pdf. . ")).toEqual({ stem: "name", extension: "pdf" });
  });

  it("prefixes Windows device names", () => {
    expect(cleanFileName("CON.pdf")).toEqual({ stem: "_CON", extension: "pdf" });
    expect(cleanFileName("lpt1.txt")).toEqual({ stem: "_lpt1", extension: "txt" });
    expect(cleanFileName("nul.tar.txt")).toEqual({ stem: "_nul.tar", extension: "txt" });
    expect(cleanFileName("console.pdf")).toEqual({ stem: "console", extension: "pdf" });
  });

  it("treats only known extensions of accepted types as the extension", () => {
    expect(cleanFileName("Scan 2026.01.15")).toEqual({ stem: "Scan 2026.01.15", extension: null });
    expect(cleanFileName("notes.v2")).toEqual({ stem: "notes.v2", extension: null });
    expect(cleanFileName("archive.tar")).toEqual({ stem: "archive.tar", extension: null });
    expect(cleanFileName("Photo.JPEG")).toEqual({ stem: "Photo", extension: "jpeg" });
    expect(cleanFileName("server.Log")).toEqual({ stem: "server", extension: "log" });
    expect(cleanFileName("report.v2.pdf")).toEqual({ stem: "report.v2", extension: "pdf" });
  });

  it("normalises to NFC", () => {
    const nfd = "Café notes.txt";
    const clean = cleanFileName(nfd);
    expect(clean.stem).toBe("Café notes");
    expect(clean.stem.normalize("NFC")).toBe(clean.stem);
  });

  it("caps long names", () => {
    const clean = cleanFileName(`${"x".repeat(5000)}.pdf`);
    expect(clean.extension).toBe("pdf");
    expect(Array.from(clean.stem).length).toBe(MAX_FILE_STEM_CHARS);
    expect(Array.from(cleanFileName("😀".repeat(400)).stem).length).toBe(MAX_FILE_STEM_CHARS);
  });

  it("always yields a safe, non-empty, NFC name (property)", () => {
    fc.assert(
      fc.property(fc.string({ unit: "binary", maxLength: 400 }), (raw) => {
        const { stem, extension } = cleanFileName(raw);
        const name = `${stem}${extension ? `.${extension}` : ""}`;
        expect(stem.length).toBeGreaterThan(0);
        // biome-ignore lint/suspicious/noControlCharactersInRegex: the test looks for exactly these characters
        expect(name).not.toMatch(/[\u0000-\u001f\u007f-\u009f/\\:*?"<>|\u202a-\u202e\u2066-\u2069\u200e\u200f]/);
        expect(name.startsWith(".")).toBe(false);
        expect(name.split(/[/\\]/).includes("..")).toBe(false);
        expect(name.normalize("NFC")).toBe(name);
        expect(Array.from(stem).length).toBeLessThanOrEqual(MAX_FILE_STEM_CHARS + 1);
        expect(() => encodeURIComponent(name)).not.toThrow();
      }),
      { numRuns: 500 },
    );
  });
});

describe("storedFileName", () => {
  it("sets the canonical extension and refuses mismatches", () => {
    expect(storedFileName(cleanFileName("scan.JPEG"), EVIDENCE_TYPES.jpeg)).toBe("scan.jpg");
    expect(storedFileName(cleanFileName("scan.jpg"), EVIDENCE_TYPES.jpeg)).toBe("scan.jpg");
    expect(storedFileName(cleanFileName("server.log"), EVIDENCE_TYPES.text)).toBe("server.txt");
    expect(storedFileName(cleanFileName("README"), EVIDENCE_TYPES.text)).toBe("README.txt");
    expect(storedFileName(cleanFileName("image.png"), EVIDENCE_TYPES.text)).toBeNull();
    expect(storedFileName(cleanFileName("photo.jpg"), EVIDENCE_TYPES.png)).toBeNull();
    expect(storedFileName(cleanFileName("scan.pdf"), EVIDENCE_TYPES.jpeg)).toBeNull();
    expect(storedFileName(cleanFileName("report.pdf"), EVIDENCE_TYPES.pdf)).toBe("report.pdf");
  });

  it("appends the canonical extension when the suffix is not a known extension", () => {
    expect(storedFileName(cleanFileName("Scan 2026.01.15"), EVIDENCE_TYPES.pdf)).toBe("Scan 2026.01.15.pdf");
    expect(storedFileName(cleanFileName("notes.v2"), EVIDENCE_TYPES.text)).toBe("notes.v2.txt");
    expect(storedFileName(cleanFileName("drawing.svg"), EVIDENCE_TYPES.png)).toBe("drawing.svg.png");
    expect(storedFileName(cleanFileName("page.html"), EVIDENCE_TYPES.text)).toBe("page.html.txt");
    expect(storedFileName(cleanFileName("tool.exe"), EVIDENCE_TYPES.pdf)).toBe("tool.exe.pdf");
  });

  it("always ends in the canonical extension of the type, or refuses (property)", () => {
    const types = Object.values(EVIDENCE_TYPES);
    fc.assert(
      fc.property(
        fc.string({ maxLength: 40 }),
        fc.constantFrom("", ".pdf", ".PNG", ".jpeg", ".txt", ".log", ".v2", ".2026", ".html", ".exe"),
        fc.constantFrom(...types),
        (base, suffix, type) => {
          const clean = cleanFileName(`${base}${suffix}`);
          const stored = storedFileName(clean, type);
          if (stored === null) {
            expect(clean.extension).not.toBeNull();
            expect(type.extensions.includes(clean.extension ?? "")).toBe(false);
          } else {
            expect(stored.endsWith(`.${type.canonicalExtension}`)).toBe(true);
          }
        },
      ),
      { numRuns: 500 },
    );
  });
});
