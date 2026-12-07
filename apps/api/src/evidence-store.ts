// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { createHash } from "node:crypto";
import { mkdir, open, readdir, rename, rm, stat, statfs } from "node:fs/promises";
import { dirname } from "node:path";
import { ExportPathError, resolveStoredPath } from "./paths";
import { PayloadTooLargeError } from "./validation";

/**
 * File-system side of evidence attachments. Layout inside EVIDENCE_DIR:
 * - `.tmp/<storage_key>.part` while an upload streams in;
 * - `<org_id>/<audit_id>/<storage_key>` once its row is inserted (atomic rename on the same volume).
 * Every path is built from numeric IDs and a server-generated UUID and resolved through resolveStoredPath.
 */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ID_PATTERN = /^[1-9][0-9]{0,19}$/;

export const TMP_DIR_NAME = ".tmp";

const UPLOAD_PATH = /^\/assessments\/[^/]+\/attachments\/?$/;

/**
 * True for `POST /assessments/:assessmentId/attachments`, the one route whose raw body is streamed by the handler
 * instead of being parsed (and capped at EVIDENCE_MAX_FILE_BYTES instead of MAX_REQUEST_BODY_BYTES).
 */
export const isEvidenceUploadRequest = (request: Request): boolean => {
  if (request.method.toUpperCase() !== "POST") return false;
  try {
    return UPLOAD_PATH.test(new URL(request.url).pathname);
  } catch {
    return false;
  }
};

/** Parsed-body placeholder for the upload route: the handler reads `request.body` itself. */
export const EVIDENCE_STREAM_BODY = Object.freeze({ evidenceStream: true as const });

const DOWNLOAD_PATH = /^\/assessments\/[^/]+\/attachments\/[^/]+\/download\/?$/;

export const isEvidenceDownloadPath = (pathname: string): boolean => DOWNLOAD_PATH.test(pathname);

/** CSP for evidence downloads: nothing may load or run, even if a browser renders the file anyway. */
export const EVIDENCE_DOWNLOAD_CSP = "default-src 'none'; sandbox";

export const isStorageKey = (value: string): boolean => UUID_PATTERN.test(value);

export const tempUploadPath = (root: string, storageKey: string): string => {
  if (!isStorageKey(storageKey)) throw new ExportPathError();
  return resolveStoredPath(root, `${TMP_DIR_NAME}/${storageKey}.part`);
};

export const storedEvidencePath = (root: string, orgId: number, auditId: number, storageKey: string): string => {
  if (!ID_PATTERN.test(String(orgId)) || !ID_PATTERN.test(String(auditId)) || !isStorageKey(storageKey)) {
    throw new ExportPathError();
  }
  return resolveStoredPath(root, `${orgId}/${auditId}/${storageKey}`);
};

export type StreamedFile = { sizeBytes: number; sha256Hex: string };

/**
 * Streams `body` into a new file at `path` (exclusive create, mode 0600), counting bytes and hashing as it goes.
 * Throws PayloadTooLargeError as soon as more than `maxBytes` arrive; the caller deletes the partial file.
 * `onChunk` sees every accepted chunk in order (content sniffing).
 */
export const streamToFileWithLimit = async (
  body: ReadableStream<Uint8Array> | null,
  path: string,
  maxBytes: number,
  onChunk?: (chunk: Uint8Array) => void,
): Promise<StreamedFile> => {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const handle = await open(path, "wx", 0o600);
  const hash = createHash("sha256");
  let sizeBytes = 0;
  try {
    if (body) {
      const reader = body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.length === 0) continue;
          sizeBytes += value.length;
          if (sizeBytes > maxBytes) {
            throw new PayloadTooLargeError();
          }
          hash.update(value);
          onChunk?.(value);
          let written = 0;
          while (written < value.length) {
            const result = await handle.write(value, written, value.length - written);
            written += result.bytesWritten;
          }
        }
      } catch (error) {
        await Promise.resolve()
          .then(() => reader.cancel())
          .catch(() => undefined);
        throw error;
      }
      // No releaseLock(): the body is single-use, and Bun 1.2 throws from releaseLock() on a request body that was
      // buffered before the reader was taken (the handler queries the database first).
    }
    await handle.sync();
  } finally {
    await handle.close();
  }
  return { sizeBytes, sha256Hex: hash.digest("hex") };
};

/** fsyncs a directory so a rename or unlink in it survives a crash. Best effort: errors are ignored. */
export const fsyncDir = async (dir: string): Promise<void> => {
  try {
    const handle = await open(dir, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // Some file systems refuse fsync on a directory; the rename or unlink itself already happened.
  }
};

/** Moves a finished upload into its final place, creating `<org>/<audit>/` as needed, and fsyncs that directory. */
export const moveIntoPlace = async (from: string, to: string): Promise<void> => {
  await mkdir(dirname(to), { recursive: true, mode: 0o700 });
  await rename(from, to);
  await fsyncDir(dirname(to));
};

/** Deletes a file, ignoring a missing one; with `durable`, fsyncs its directory afterwards. False on other errors. */
export const removeFileQuietly = async (path: string, options: { durable?: boolean } = {}): Promise<boolean> => {
  try {
    await rm(path, { force: true });
    if (options.durable) await fsyncDir(dirname(path));
    return true;
  } catch {
    return false;
  }
};

export type DiskSpace = { freeBytes: number; totalBytes: number };

/** Free bytes (for unprivileged users) and total size of the file system holding `dir` (statfs), or null. */
export const diskSpaceAt = async (dir: string): Promise<DiskSpace | null> => {
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const stats = await statfs(dir);
    return {
      freeBytes: Number(stats.bavail) * Number(stats.bsize),
      totalBytes: Number(stats.blocks) * Number(stats.bsize),
    };
  } catch {
    return null;
  }
};

// ---------------------------------------------------------------------------------------------------------------
// Quotas
// ---------------------------------------------------------------------------------------------------------------

export type EvidenceLimits = {
  maxFileBytes: number;
  maxPerAssessment: number;
  auditQuotaBytes: number;
  orgQuotaBytes: number;
  minFreeBytes: number;
  minFreePercent: number;
};

export type QuotaVerdict =
  | { ok: true }
  | { ok: false; status: 409; reason: "assessment_file_limit" | "audit_quota" | "org_quota"; message: string };

/**
 * Whether one more file of `fileBytes` fits: the assessment must hold fewer than maxPerAssessment active files,
 * and the audit's and the client's active bytes plus the new file must stay within auditQuotaBytes and
 * orgQuotaBytes. Called with counts read under the audit and client row locks, so concurrent uploads are decided
 * one at a time and cannot overshoot.
 */
export const checkEvidenceQuota = (
  usage: { assessmentFiles: number; auditBytes: number; orgBytes: number; fileBytes: number },
  limits: Pick<EvidenceLimits, "maxPerAssessment" | "auditQuotaBytes" | "orgQuotaBytes">,
): QuotaVerdict => {
  if (usage.assessmentFiles + 1 > limits.maxPerAssessment) {
    return {
      ok: false,
      status: 409,
      reason: "assessment_file_limit",
      message: `An assessment can hold at most ${limits.maxPerAssessment} attachments`,
    };
  }
  if (usage.auditBytes + usage.fileBytes > limits.auditQuotaBytes) {
    return {
      ok: false,
      status: 409,
      reason: "audit_quota",
      message: "The audit's attachment storage quota is used up",
    };
  }
  if (usage.orgBytes + usage.fileBytes > limits.orgQuotaBytes) {
    return {
      ok: false,
      status: 409,
      reason: "org_quota",
      message: "The client's attachment storage quota is used up",
    };
  }
  return { ok: true };
};

/** The free space the evidence volume must keep: the larger of minFreeBytes and minFreePercent of its size. */
export const diskFloorBytes = (
  totalBytes: number,
  limits: Pick<EvidenceLimits, "minFreeBytes" | "minFreePercent">,
): number => Math.max(limits.minFreeBytes, Math.ceil((totalBytes * limits.minFreePercent) / 100));

/**
 * Whether an upload of up to `incomingBytes` may start. Every other upload in flight may still write up to
 * `reservedBytes` in total, so the volume must keep the floor after this upload and all of those. Unknown free
 * space (statfs failed) does not block.
 */
export const hasRoomForUpload = (
  space: DiskSpace | null,
  incomingBytes: number,
  reservedBytes: number,
  limits: Pick<EvidenceLimits, "minFreeBytes" | "minFreePercent">,
): boolean =>
  space === null || space.freeBytes - reservedBytes - incomingBytes >= diskFloorBytes(space.totalBytes, limits);

// ---------------------------------------------------------------------------------------------------------------
// Uploads in flight (per API process)
// ---------------------------------------------------------------------------------------------------------------

const inFlightByUser = new Map<number, number>();
let inFlightTotal = 0;

/** Uploads currently holding a slot in this process. */
export const uploadsInFlight = (): number => inFlightTotal;

export type UploadSlot = { ok: true; release: () => void } | { ok: false; reason: "user" | "total" };

/**
 * Claims an upload slot synchronously (call it before the first await of the request): at most `perUser` uploads
 * per user and `total` uploads overall. The release function is idempotent.
 */
export const claimUploadSlot = (userId: number, perUser: number, total: number): UploadSlot => {
  const current = inFlightByUser.get(userId) ?? 0;
  if (current >= perUser) return { ok: false, reason: "user" };
  if (inFlightTotal >= total) return { ok: false, reason: "total" };
  inFlightByUser.set(userId, current + 1);
  inFlightTotal += 1;
  let released = false;
  return {
    ok: true,
    release: () => {
      if (released) return;
      released = true;
      inFlightTotal = Math.max(0, inFlightTotal - 1);
      const now = (inFlightByUser.get(userId) ?? 1) - 1;
      if (now <= 0) inFlightByUser.delete(userId);
      else inFlightByUser.set(userId, now);
    },
  };
};

// ---------------------------------------------------------------------------------------------------------------
// Sweeper
// ---------------------------------------------------------------------------------------------------------------

export type StoredFileRef = { storageKey: string; orgId: number; auditId: number; path: string };

/** What the database says about one stored file's row. */
export type StoredRowState = { archived: boolean; fileDeleted: boolean };

export type SweepDeps = {
  root: string;
  /** Files younger than this are left alone (an upload may still be streaming or committing). */
  minAgeMs: number;
  now?: number;
  /**
   * Whether the attachments table has any row at all. An empty table (for example right after restoring an older
   * or empty database) means the stored files cannot be judged, so they are all left alone.
   */
  hasAnyRows: () => Promise<boolean>;
  /** Row state for the given storage keys; keys without a row are missing from the map. */
  rowStates: (keys: string[]) => Promise<Map<string, StoredRowState>>;
  /** Called with the keys whose file was deleted, so their rows can be marked (file_deleted_UTC). */
  onDeleted?: (keys: string[]) => Promise<void>;
};

export type SweepResult = {
  tempRemoved: number;
  removedFilesDeleted: number;
  /** Stored files with no row at all: logged, never deleted. */
  orphans: number;
  /** First characters of a few orphan keys, for the log. */
  orphanKeyPrefixes: string[];
  /** True when the stored files were not looked at (empty attachments table). */
  storedSkipped: boolean;
};

const listDir = async (path: string): Promise<string[]> => {
  try {
    return await readdir(path);
  } catch {
    return [];
  }
};

const olderThan = async (path: string, cutoff: number): Promise<boolean> => {
  try {
    const info = await stat(path);
    return info.isFile() && info.mtimeMs < cutoff;
  } catch {
    return false;
  }
};

/**
 * Removes `.tmp/*.part` files older than minAgeMs, and stored files older than minAgeMs whose row EXISTS, is
 * archived and has no file_deleted_UTC (a removal whose post-commit delete failed). A stored file without a row is
 * never deleted: after a database restore the rows may simply be older than the volume. Such files are only
 * counted and reported. Names that do not follow the layout are left alone. If the row lookup throws, nothing more
 * is deleted (the error propagates).
 */
export const sweepEvidence = async (deps: SweepDeps): Promise<SweepResult> => {
  const cutoff = (deps.now ?? Date.now()) - deps.minAgeMs;
  const result: SweepResult = {
    tempRemoved: 0,
    removedFilesDeleted: 0,
    orphans: 0,
    orphanKeyPrefixes: [],
    storedSkipped: false,
  };
  for (const name of await listDir(resolveStoredPath(deps.root, TMP_DIR_NAME))) {
    if (!/^[0-9a-f-]{36}\.part$/.test(name)) continue;
    const path = resolveStoredPath(deps.root, `${TMP_DIR_NAME}/${name}`);
    if ((await olderThan(path, cutoff)) && (await removeFileQuietly(path))) result.tempRemoved += 1;
  }

  const candidates: StoredFileRef[] = [];
  for (const orgName of await listDir(deps.root)) {
    if (!ID_PATTERN.test(orgName)) continue;
    for (const auditName of await listDir(resolveStoredPath(deps.root, orgName))) {
      if (!ID_PATTERN.test(auditName)) continue;
      for (const key of await listDir(resolveStoredPath(deps.root, `${orgName}/${auditName}`))) {
        if (!isStorageKey(key)) continue;
        const path = storedEvidencePath(deps.root, Number(orgName), Number(auditName), key);
        if (await olderThan(path, cutoff)) {
          candidates.push({ storageKey: key, orgId: Number(orgName), auditId: Number(auditName), path });
        }
      }
    }
  }
  if (!candidates.length) return result;
  if (!(await deps.hasAnyRows())) {
    result.storedSkipped = true;
    return result;
  }

  for (let i = 0; i < candidates.length; i += 500) {
    const batch = candidates.slice(i, i + 500);
    const states = await deps.rowStates(batch.map((ref) => ref.storageKey));
    const deleted: string[] = [];
    for (const ref of batch) {
      const state = states.get(ref.storageKey);
      if (!state) {
        result.orphans += 1;
        if (result.orphanKeyPrefixes.length < 5) result.orphanKeyPrefixes.push(ref.storageKey.slice(0, 8));
        continue;
      }
      if (!state.archived || state.fileDeleted) continue;
      if (await removeFileQuietly(ref.path, { durable: true })) {
        deleted.push(ref.storageKey);
        result.removedFilesDeleted += 1;
      }
    }
    if (deleted.length && deps.onDeleted) await deps.onDeleted(deleted);
  }
  return result;
};
