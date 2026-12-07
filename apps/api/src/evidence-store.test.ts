// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import {
  checkEvidenceQuota,
  claimUploadSlot,
  diskFloorBytes,
  hasRoomForUpload,
  isEvidenceDownloadPath,
  isEvidenceUploadRequest,
  type StoredRowState,
  storedEvidencePath,
  streamToFileWithLimit,
  sweepEvidence,
  tempUploadPath,
  uploadsInFlight,
} from "./evidence-store";
import { contentDispositionAttachmentUtf8, ExportPathError, resolveStoredPath } from "./paths";
import { PayloadTooLargeError } from "./validation";

const KEY = "0f8fad5b-d9cb-469f-a165-70867728950e";
const KEY2 = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "evidence-test-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const streamOf = (chunks: Uint8Array[]): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });

describe("streamToFileWithLimit", () => {
  it("writes, counts and hashes the stream", async () => {
    const path = tempUploadPath(root, KEY);
    const seen: number[] = [];
    const result = await streamToFileWithLimit(
      streamOf([new TextEncoder().encode("hello "), new TextEncoder().encode("world")]),
      path,
      100,
      (chunk) => seen.push(chunk.length),
    );
    expect(result.sizeBytes).toBe(11);
    expect(result.sha256Hex).toBe("b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9");
    expect(seen).toEqual([6, 5]);
    expect(await readFile(path, "utf8")).toBe("hello world");
  });

  it("accepts exactly the cap and refuses one byte more", async () => {
    const exact = await streamToFileWithLimit(streamOf([new Uint8Array(10)]), tempUploadPath(root, KEY), 10);
    expect(exact.sizeBytes).toBe(10);
    await expect(
      streamToFileWithLimit(streamOf([new Uint8Array(6), new Uint8Array(5)]), tempUploadPath(root, KEY2), 10),
    ).rejects.toBeInstanceOf(PayloadTooLargeError);
  });

  it("stops reading once the cap is passed (property: never writes more than the cap)", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.nat({ max: 64 }), { maxLength: 12 }), fc.nat({ max: 200 }), async (sizes, cap) => {
        const path = tempUploadPath(root, crypto.randomUUID());
        const total = sizes.reduce((a, b) => a + b, 0);
        try {
          const result = await streamToFileWithLimit(streamOf(sizes.map((n) => new Uint8Array(n).fill(7))), path, cap);
          expect(total).toBeLessThanOrEqual(cap);
          expect(result.sizeBytes).toBe(total);
        } catch (error) {
          expect(error).toBeInstanceOf(PayloadTooLargeError);
          expect(total).toBeGreaterThan(cap);
          expect((await readFile(path)).length).toBeLessThanOrEqual(cap);
        } finally {
          await rm(path, { force: true });
        }
      }),
      { numRuns: 60 },
    );
  });

  it("refuses to overwrite an existing file", async () => {
    const path = tempUploadPath(root, KEY);
    await streamToFileWithLimit(streamOf([new Uint8Array(1)]), path, 10);
    await expect(streamToFileWithLimit(streamOf([new Uint8Array(1)]), path, 10)).rejects.toThrow();
  });
});

describe("stored paths", () => {
  it("builds paths only from IDs and a UUID", () => {
    expect(storedEvidencePath("/data/evidence", 3, 14, KEY)).toBe(`/data/evidence/3/14/${KEY}`);
    expect(tempUploadPath("/data/evidence", KEY)).toBe(`/data/evidence/.tmp/${KEY}.part`);
    expect(() => storedEvidencePath("/data/evidence", 0, 14, KEY)).toThrow(ExportPathError);
    expect(() => storedEvidencePath("/data/evidence", 3, 14, "../../etc/passwd")).toThrow(ExportPathError);
    expect(() => tempUploadPath("/data/evidence", "../x")).toThrow(ExportPathError);
  });

  it("resolveStoredPath refuses traversal in either slash style, NUL and absolute paths", () => {
    for (const bad of ["", "../x", "a/../../x", "..\\x", "a\\..\\..\\x", "a\0b", "/etc/passwd", ".", "a/.."]) {
      expect(() => resolveStoredPath("/data/evidence", bad)).toThrow(ExportPathError);
    }
    expect(resolveStoredPath("/data/evidence", "1/2/x")).toBe("/data/evidence/1/2/x");
  });

  it("matches only the upload and download routes", () => {
    const req = (method: string, path: string) => new Request(`http://localhost${path}`, { method });
    expect(isEvidenceUploadRequest(req("POST", "/assessments/5/attachments"))).toBe(true);
    expect(isEvidenceUploadRequest(req("POST", "/assessments/5/attachments?fileName=a.pdf"))).toBe(true);
    expect(isEvidenceUploadRequest(req("GET", "/assessments/5/attachments"))).toBe(false);
    expect(isEvidenceUploadRequest(req("POST", "/assessments/5/notes"))).toBe(false);
    expect(isEvidenceUploadRequest(req("POST", "/assessments/5/attachments/7/download"))).toBe(false);
    expect(isEvidenceDownloadPath("/assessments/5/attachments/7/download")).toBe(true);
    expect(isEvidenceDownloadPath("/assessments/5/attachments/7")).toBe(false);
  });
});

describe("contentDispositionAttachmentUtf8", () => {
  it("sends an ASCII fallback and the exact UTF-8 name", () => {
    expect(contentDispositionAttachmentUtf8("report.pdf")).toBe(
      "attachment; filename=\"report.pdf\"; filename*=UTF-8''report.pdf",
    );
    expect(contentDispositionAttachmentUtf8("Übersicht 2026.pdf")).toBe(
      "attachment; filename=\"_bersicht 2026.pdf\"; filename*=UTF-8''%C3%9Cbersicht%202026.pdf",
    );
    expect(contentDispositionAttachmentUtf8("it's (draft)*.txt")).toBe(
      "attachment; filename=\"it_s _draft__.txt\"; filename*=UTF-8''it%27s%20%28draft%29%2A.txt",
    );
  });

  it("can never split or break out of the header (property)", () => {
    fc.assert(
      fc.property(fc.string({ unit: "binary", maxLength: 300 }), (name) => {
        const header = contentDispositionAttachmentUtf8(name);
        expect(header).not.toMatch(/[\r\n\0]/);
        expect(/^[\x20-\x7e]+$/.test(header)).toBe(true);
        const match = /^attachment; filename="([^"]*)"; filename\*=UTF-8''([A-Za-z0-9%!._~-]+)$/.exec(header);
        expect(match).not.toBeNull();
        expect(decodeURIComponent(match?.[2] ?? "")).not.toMatch(/["\r\n\\]/);
      }),
      { numRuns: 500 },
    );
  });
});

describe("checkEvidenceQuota", () => {
  const limits = { maxPerAssessment: 20, auditQuotaBytes: 500, orgQuotaBytes: 800 };
  const usage = { assessmentFiles: 0, auditBytes: 0, orgBytes: 0, fileBytes: 1 };

  it("allows up to the limits and refuses past them", () => {
    expect(checkEvidenceQuota({ ...usage, assessmentFiles: 19 }, limits).ok).toBe(true);
    expect(checkEvidenceQuota({ ...usage, assessmentFiles: 20 }, limits)).toMatchObject({
      ok: false,
      status: 409,
      reason: "assessment_file_limit",
    });
    expect(checkEvidenceQuota({ ...usage, auditBytes: 400, orgBytes: 400, fileBytes: 100 }, limits).ok).toBe(true);
    expect(checkEvidenceQuota({ ...usage, auditBytes: 400, orgBytes: 400, fileBytes: 101 }, limits)).toMatchObject({
      ok: false,
      reason: "audit_quota",
    });
    expect(checkEvidenceQuota({ ...usage, auditBytes: 0, orgBytes: 700, fileBytes: 100 }, limits).ok).toBe(true);
    expect(checkEvidenceQuota({ ...usage, auditBytes: 0, orgBytes: 700, fileBytes: 101 }, limits)).toMatchObject({
      ok: false,
      status: 409,
      reason: "org_quota",
    });
  });

  it("matches the arithmetic exactly (property)", () => {
    fc.assert(
      fc.property(
        fc.nat(40),
        fc.nat(10_000),
        fc.nat(20_000),
        fc.nat(10_000),
        fc.nat(40),
        fc.nat(20_000),
        fc.nat(30_000),
        (n, used, orgUsed, size, max, q, orgQ) => {
          const verdict = checkEvidenceQuota(
            { assessmentFiles: n, auditBytes: used, orgBytes: orgUsed, fileBytes: size },
            { maxPerAssessment: max, auditQuotaBytes: q, orgQuotaBytes: orgQ },
          );
          expect(verdict.ok).toBe(n + 1 <= max && used + size <= q && orgUsed + size <= orgQ);
        },
      ),
    );
  });
});

describe("free-space floor", () => {
  const limits = { minFreeBytes: 100, minFreePercent: 5 };

  it("uses the larger of the byte and percentage floors", () => {
    expect(diskFloorBytes(1000, limits)).toBe(100);
    expect(diskFloorBytes(10_000, limits)).toBe(500);
    expect(diskFloorBytes(10_000, { minFreeBytes: 100, minFreePercent: 0 })).toBe(100);
  });

  it("keeps the floor after this upload and the space reserved for uploads in flight", () => {
    expect(hasRoomForUpload(null, 10, 0, limits)).toBe(true);
    expect(hasRoomForUpload({ freeBytes: 110, totalBytes: 1000 }, 10, 0, limits)).toBe(true);
    expect(hasRoomForUpload({ freeBytes: 109, totalBytes: 1000 }, 10, 0, limits)).toBe(false);
    // Three other uploads may each still write 20 bytes.
    expect(hasRoomForUpload({ freeBytes: 170, totalBytes: 1000 }, 10, 60, limits)).toBe(true);
    expect(hasRoomForUpload({ freeBytes: 169, totalBytes: 1000 }, 10, 60, limits)).toBe(false);
    // On a large volume the 5 % floor wins over the 100-byte one.
    expect(hasRoomForUpload({ freeBytes: 509, totalBytes: 10_000 }, 10, 0, limits)).toBe(false);
    expect(hasRoomForUpload({ freeBytes: 510, totalBytes: 10_000 }, 10, 0, limits)).toBe(true);
  });
});

describe("claimUploadSlot", () => {
  it("allows at most `perUser` uploads in flight per user", () => {
    const a = claimUploadSlot(901, 2, 100);
    const b = claimUploadSlot(901, 2, 100);
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(claimUploadSlot(901, 2, 100)).toEqual({ ok: false, reason: "user" });
    const other = claimUploadSlot(902, 2, 100);
    expect(other.ok).toBe(true);
    if (a.ok) {
      a.release();
      a.release(); // releasing twice frees one slot only
    }
    const c = claimUploadSlot(901, 2, 100);
    expect(c.ok).toBe(true);
    expect(claimUploadSlot(901, 2, 100).ok).toBe(false);
    for (const slot of [b, c, other]) if (slot.ok) slot.release();
    expect(uploadsInFlight()).toBe(0);
  });

  it("allows at most `total` uploads in flight across all users", () => {
    const slots = [claimUploadSlot(911, 2, 3), claimUploadSlot(912, 2, 3), claimUploadSlot(913, 2, 3)];
    expect(slots.every((slot) => slot.ok)).toBe(true);
    expect(uploadsInFlight()).toBe(3);
    expect(claimUploadSlot(914, 2, 3)).toEqual({ ok: false, reason: "total" });
    const first = slots[0];
    if (first?.ok) first.release();
    const next = claimUploadSlot(914, 2, 3);
    expect(next.ok).toBe(true);
    for (const slot of [...slots, next]) if (slot.ok) slot.release();
    expect(uploadsInFlight()).toBe(0);
  });
});

const OLD = (Date.now() - 2 * 3600 * 1000) / 1000;
const KEY3 = "11111111-2222-4333-8444-555555555555";
const KEY4 = "22222222-3333-4444-8555-666666666666";

const rowStatesFrom =
  (table: Record<string, StoredRowState>) =>
  async (keys: string[]): Promise<Map<string, StoredRowState>> =>
    new Map(keys.filter((key) => key in table).map((key) => [key, table[key] as StoredRowState]));

describe("sweepEvidence", () => {
  it("removes old .part files and files of removed attachments, and keeps everything else", async () => {
    await mkdir(join(root, ".tmp"), { recursive: true });
    await mkdir(join(root, "1", "2"), { recursive: true });
    const files = {
      oldPart: join(root, ".tmp", `${KEY}.part`),
      newPart: join(root, ".tmp", `${KEY2}.part`),
      active: join(root, "1", "2", KEY),
      removed: join(root, "1", "2", KEY2),
      alreadyDeleted: join(root, "1", "2", KEY3),
      orphan: join(root, "1", "2", KEY4),
      foreign: join(root, "1", "2", "notes.txt"),
    };
    for (const path of Object.values(files)) await writeFile(path, "x");
    for (const path of Object.entries(files).filter(([name]) => name !== "newPart")) {
      await utimes(path[1], OLD, OLD);
    }

    let deletedKeys: string[] = [];
    const result = await sweepEvidence({
      root,
      minAgeMs: 3600 * 1000,
      hasAnyRows: async () => true,
      rowStates: rowStatesFrom({
        [KEY]: { archived: false, fileDeleted: false },
        [KEY2]: { archived: true, fileDeleted: false },
        [KEY3]: { archived: true, fileDeleted: true },
      }),
      onDeleted: async (keys) => {
        deletedKeys = keys;
      },
    });
    expect(result).toEqual({
      tempRemoved: 1,
      removedFilesDeleted: 1,
      orphans: 1,
      orphanKeyPrefixes: [KEY4.slice(0, 8)],
      storedSkipped: false,
    });
    expect(deletedKeys).toEqual([KEY2]);
    expect((await readdir(join(root, ".tmp"))).sort()).toEqual([`${KEY2}.part`]);
    expect((await readdir(join(root, "1", "2"))).sort()).toEqual([KEY, KEY3, KEY4, "notes.txt"].sort());
  });

  it("keeps every stored file after a database restore that predates them", async () => {
    // The volume holds files uploaded after the backup the database was restored from: their rows are gone.
    await mkdir(join(root, "4", "9"), { recursive: true });
    await mkdir(join(root, "5", "10"), { recursive: true });
    const kept = [join(root, "4", "9", KEY), join(root, "4", "9", KEY2), join(root, "5", "10", KEY3)];
    for (const path of kept) {
      await writeFile(path, "evidence");
      await utimes(path, OLD, OLD);
    }
    const restoredRows = rowStatesFrom({ [KEY4]: { archived: false, fileDeleted: false } });

    const partial = await sweepEvidence({
      root,
      minAgeMs: 1000,
      hasAnyRows: async () => true,
      rowStates: restoredRows,
    });
    expect(partial.orphans).toBe(3);
    expect(partial.removedFilesDeleted).toBe(0);
    for (const path of kept) expect(await readFile(path, "utf8")).toBe("evidence");

    // Restored into an empty attachments table: the stored files are not even looked up.
    let lookedUp = false;
    const empty = await sweepEvidence({
      root,
      minAgeMs: 1000,
      hasAnyRows: async () => false,
      rowStates: async () => {
        lookedUp = true;
        return new Map();
      },
    });
    expect(empty).toMatchObject({ storedSkipped: true, orphans: 0, removedFilesDeleted: 0 });
    expect(lookedUp).toBe(false);
    for (const path of kept) expect(await readFile(path, "utf8")).toBe("evidence");
  });

  it("deletes no stored file when the attachments table cannot be read", async () => {
    await mkdir(join(root, "1", "2"), { recursive: true });
    const path = join(root, "1", "2", KEY);
    await writeFile(path, "x");
    await utimes(path, OLD, OLD);
    for (const failing of ["hasAnyRows", "rowStates"] as const) {
      await expect(
        sweepEvidence({
          root,
          minAgeMs: 1000,
          hasAnyRows: async () => {
            if (failing === "hasAnyRows") throw new Error("db down");
            return true;
          },
          rowStates: async () => {
            throw new Error("db down");
          },
        }),
      ).rejects.toThrow("db down");
      expect(await readdir(join(root, "1", "2"))).toEqual([KEY]);
    }
  });
});
