// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

import { describe, expect, it } from "bun:test";
import {
  type AssessmentEdit,
  assessmentRowJson,
  changedAssessmentItems,
  changedDetailItems,
  editsFromWorkspace,
  rowsByKey,
  snapshotsOf,
} from "./audit-snapshots";
import {
  AUTOSAVE_MAX_WAIT_MS,
  basesAfterSave,
  basesFromWorkspace,
  debounceDelayMs,
  isTransientStatus,
  mergeAfterConflict,
  parseConflicts,
  RETRY_MAX_MS,
  retryDelayMs,
  SINGLE_ROW_KEY,
  toIsoInstant,
  withBase,
  withServerValues,
} from "./autosave-conflicts";
import { AutosaveQueue, type SaveOutcome } from "./autosave-queue";

const deferred = () => {
  let resolve!: (value: SaveOutcome) => void;
  const promise = new Promise<SaveOutcome>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

const setup = () => {
  const state = { value: "a", enabled: true };
  const sent: string[] = [];
  const pending: ReturnType<typeof deferred>[] = [];
  const queue = new AutosaveQueue<"text">(() => ({
    getSnapshot: () => state.value,
    isEnabled: () => state.enabled,
    disabledError: () => "not allowed",
    send: (snapshot) => {
      sent.push(snapshot);
      const next = deferred();
      pending.push(next);
      return next.promise;
    },
  }));
  queue.setBaseline("text", "a");
  return { state, sent, pending, queue };
};

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("AutosaveQueue", () => {
  it("skips clean sections", async () => {
    const { queue, sent } = setup();
    expect(await queue.save("text")).toEqual({ ok: true, skipped: true });
    expect(sent).toEqual([]);
  });

  it("serializes saves and sends the latest snapshot", async () => {
    const { queue, state, sent, pending } = setup();
    state.value = "b";
    const first = queue.save("text");
    await tick();
    state.value = "c";
    const second = queue.save("text");
    const third = queue.save("text");
    await tick();
    expect(sent).toEqual(["b"]);
    expect(queue.isBusy("text")).toBe(true);

    pending[0].resolve({ ok: true });
    expect(await first).toEqual({ ok: true });
    await tick();
    expect(sent).toEqual(["b", "c"]);
    pending[1].resolve({ ok: true });
    expect(await second).toEqual({ ok: true });
    expect(await third).toEqual({ ok: true, skipped: true });
    expect(sent).toEqual(["b", "c"]);
    expect(queue.isPending("text")).toBe(false);
  });

  it("keeps the section dirty when edits arrive during an in-flight save", async () => {
    const { queue, state, pending } = setup();
    state.value = "b";
    const save = queue.save("text");
    await tick();
    state.value = "bc";
    pending[0].resolve({ ok: true });
    await save;
    expect(queue.getSaved("text")).toBe("b");
    expect(queue.isDirty("text")).toBe(true);
  });

  it("keeps the baseline on failure", async () => {
    const { queue, state, pending } = setup();
    state.value = "b";
    const save = queue.save("text");
    await tick();
    pending[0].resolve({ ok: false, error: "boom" });
    expect(await save).toEqual({ ok: false, error: "boom" });
    expect(queue.getSaved("text")).toBe("a");
    expect(queue.isDirty("text")).toBe(true);
  });

  it("reports permission errors without sending", async () => {
    const { queue, state, sent } = setup();
    state.value = "b";
    state.enabled = false;
    expect(await queue.save("text")).toEqual({ ok: false, error: "not allowed" });
    expect(sent).toEqual([]);
  });

  it("ignores a stale success after the baseline was reset", async () => {
    const { queue, state, pending } = setup();
    state.value = "b";
    const save = queue.save("text");
    await tick();
    queue.setBaseline("text", "server");
    pending[0].resolve({ ok: true });
    await save;
    expect(queue.getSaved("text")).toBe("server");
  });
});

describe("audit snapshots", () => {
  const workspace = {
    groupedProcesses: [
      {
        processCode: "PR2",
        certGoalLevel: 3,
        scopeCode: "IN_SCOPE",
        requirements: [{ assessmentId: 7, requirementCode: "PR2.1", scoreLabel: "1", commentText: "c" }],
      },
    ],
    details: [{ field_key: "scope", response_text: "r", note_text: null }],
    conclusion: { conclusion_text: "done" },
  };

  it("builds edits and stable snapshots from workspace data", () => {
    const edits = editsFromWorkspace(workspace);
    expect(edits.scopeEdits.PR2.certGoalLevel).toBe("3");
    expect(edits.edits["7"].evidenceText).toBe("");
    const snapshots = snapshotsOf(edits);
    expect(JSON.parse(snapshots.conclusion)).toEqual({ conclusionText: "done" });
    expect(JSON.parse(snapshots.details)).toEqual([{ fieldKey: "scope", responseText: "r", noteText: "" }]);
  });

  it("diffs changed assessment items only", () => {
    const edits = editsFromWorkspace(workspace);
    const saved = snapshotsOf(edits).assessments;
    edits.edits["7"] = { ...edits.edits["7"], commentText: "changed" };
    edits.edits["8"] = { requirementCode: "PR2.2", scoreLabel: "2", commentText: "", evidenceText: "" };
    const current = snapshotsOf(edits).assessments;
    expect(changedAssessmentItems(current, saved).map((item) => item.requirementCode)).toEqual(["PR2.1", "PR2.2"]);
    expect(changedAssessmentItems(saved, saved)).toEqual([]);
  });
});

describe("AutosaveQueue revisions", () => {
  it("changes only when the baseline is replaced or a save finishes", async () => {
    const { queue, state, pending } = setup();
    const start = queue.revision("text");
    state.value = "b";
    expect(queue.revision("text")).toBe(start);
    const saving = queue.save("text");
    await tick();
    expect(queue.revision("text")).toBe(start);
    pending[0].resolve({ ok: true });
    await saving;
    expect(queue.revision("text")).toBe(start + 1);
    queue.setBaseline("text", "c");
    expect(queue.revision("text")).toBe(start + 2);
  });

  it("does not bump on a no-op save", async () => {
    const { queue } = setup();
    const start = queue.revision("text");
    expect(await queue.save("text")).toEqual({ ok: true, skipped: true });
    expect(queue.revision("text")).toBe(start);
  });

  it("passes transient and conflict flags through on failure", async () => {
    const { queue, state, pending } = setup();
    state.value = "b";
    const saving = queue.save("text");
    await tick();
    pending[0].resolve({ ok: false, transient: true, error: "down" });
    expect(await saving).toEqual({ ok: false, transient: true, error: "down" });
    expect(queue.isDirty("text")).toBe(true);
  });
});

describe("retry and debounce timing", () => {
  it("backs off exponentially with bounded jitter", () => {
    expect(retryDelayMs(0, () => 0.5)).toBe(1000);
    expect(retryDelayMs(1, () => 0.5)).toBe(2000);
    expect(retryDelayMs(2, () => 0)).toBe(3200);
    expect(retryDelayMs(2, () => 1)).toBe(4800);
    expect(retryDelayMs(20, () => 1)).toBe(RETRY_MAX_MS);
    expect(retryDelayMs(-3, () => 0.5)).toBe(1000);
  });

  it("retries only 5xx statuses", () => {
    expect(isTransientStatus(500)).toBe(true);
    expect(isTransientStatus(503)).toBe(true);
    expect(isTransientStatus(409)).toBe(false);
    expect(isTransientStatus(400)).toBe(false);
    expect(isTransientStatus(200)).toBe(false);
  });

  it("debounces but never waits past the max wait", () => {
    expect(AUTOSAVE_MAX_WAIT_MS).toBeLessThanOrEqual(5000);
    expect(debounceDelayMs(1000, 1000, 1200, 5000)).toBe(1200);
    expect(debounceDelayMs(5000, 1000, 1200, 5000)).toBe(1000);
    expect(debounceDelayMs(9000, 1000, 1200, 5000)).toBe(0);
  });
});

describe("concurrency helpers", () => {
  it("normalizes server timestamps to ISO instants", () => {
    expect(toIsoInstant("2026-12-04 10:11:12")).toBe("2026-12-04T10:11:12.000Z");
    expect(toIsoInstant("2026-12-04T10:11:12Z")).toBe("2026-12-04T10:11:12.000Z");
    expect(toIsoInstant("2026-02-30 10:11:12")).toBeNull();
    expect(toIsoInstant("")).toBeNull();
    expect(toIsoInstant(null)).toBeNull();
  });

  it("reads row conflicts and ignores other 409 bodies", () => {
    expect(parseConflicts({ error: "Audit is locked" }, "requirementCode")).toBeNull();
    expect(parseConflicts(null, "fieldKey")).toBeNull();
    expect(
      parseConflicts(
        {
          conflicts: [
            { requirementCode: "PR2.1", currentVersion: 4, currentUpdatedUTC: "2026-12-04T10:00:00.000Z" },
            { bogus: 1 },
            null,
          ],
        },
        "requirementCode",
      ),
    ).toEqual([{ key: "PR2.1", currentVersion: 4 }]);
    expect(parseConflicts({ conflicts: [{ currentVersion: null, currentUpdatedUTC: null }] }, null)).toEqual([
      { key: SINGLE_ROW_KEY, currentVersion: null },
    ]);
  });

  it("takes returned versions after a save and omits bases it cannot confirm", () => {
    const bases = basesAfterSave(
      {
        items: [
          { fieldKey: "a", updatedAt: "2026-12-04T10:00:00Z", version: 3 },
          { fieldKey: "b", updatedAt: "2026-12-04T10:00:00Z" },
          { fieldKey: "zzz", updatedAt: "2026-12-04T10:00:00Z", version: 9 },
        ],
      },
      "fieldKey",
      ["a", "b"],
    );
    expect([...bases.entries()]).toEqual([
      ["a", 3],
      ["b", undefined],
    ]);
    expect(basesAfterSave({ ok: true }, null, [SINGLE_ROW_KEY]).get(SINGLE_ROW_KEY)).toBeUndefined();
    const stampOnly = basesAfterSave({ updatedAt: "2026-12-04 10:00:00" }, null, [SINGLE_ROW_KEY]);
    expect(stampOnly.get(SINGLE_ROW_KEY)).toBeUndefined();
    expect(basesAfterSave({ version: 2 }, null, [SINGLE_ROW_KEY]).get(SINGLE_ROW_KEY)).toBe(2);
  });

  it("adds the base only when known", () => {
    expect(withBase({ fieldKey: "a" }, undefined)).toEqual({ fieldKey: "a" });
    expect(withBase({ fieldKey: "a" }, null)).toEqual({ fieldKey: "a", baseVersion: null });
    expect(withBase({ fieldKey: "a" }, 5)).toEqual({ fieldKey: "a", baseVersion: 5 });
  });

  it("reads bases from the workspace response", () => {
    const bases = basesFromWorkspace({
      groupedProcesses: [
        {
          requirements: [
            { requirementCode: "PR2.1", updatedAt: "2026-12-04T10:00:00.000Z", version: 2 },
            { requirementCode: "PR2.2" },
          ],
        },
      ],
      details: [{ field_key: "scope", version: 6 }, { field_key: "notes" }],
      conclusion: null,
    });
    expect(bases.assessments.get("PR2.1")).toBe(2);
    expect(bases.assessments.has("PR2.2")).toBe(true);
    expect(bases.assessments.get("PR2.2")).toBeUndefined();
    expect(bases.details.get("scope")).toBe(6);
    expect(bases.details.get("notes")).toBeNull();
    expect(bases.conclusion.get(SINGLE_ROW_KEY)).toBeNull();
  });

  const row = (requirementCode: string, commentText: string): AssessmentEdit => ({
    requirementCode,
    scoreLabel: "1",
    commentText,
    evidenceText: "",
  });
  const keyOf = (r: AssessmentEdit) => r.requirementCode;

  it("merges a conflict reload row by row", () => {
    const savedRows = rowsByKey(
      JSON.stringify(
        [row("A", "saved"), row("B", "saved"), row("C", "saved")].map((r) => JSON.parse(assessmentRowJson(r))),
      ),
      "requirementCode",
    );
    const merged = mergeAfterConflict({
      local: { 1: row("A", "mine"), 2: row("B", "saved"), 3: row("C", "edited") },
      server: { 1: row("A", "theirs"), 2: row("B", "theirs"), 3: row("C", "theirs"), 4: row("D", "new") },
      savedRows,
      keyOf,
      rowJson: assessmentRowJson,
      conflicted: new Set(["A"]),
    });
    expect(merged[1].commentText).toBe("mine"); // conflicted: kept for the user to decide
    expect(merged[2].commentText).toBe("theirs"); // untouched: takes the server value
    expect(merged[3].commentText).toBe("edited"); // unsaved local edit: kept
    expect(merged[4].commentText).toBe("new"); // new server row
  });

  it("substitutes server values for held-back rows", () => {
    const rows = { 1: row("A", "mine"), 2: row("B", "mine") };
    expect(withServerValues(rows, {}, keyOf)).toBe(rows);
    const result = withServerValues(rows, { A: row("A", "theirs") }, keyOf);
    expect(result[1].commentText).toBe("theirs");
    expect(result[2].commentText).toBe("mine");
  });

  it("diffs changed detail items only", () => {
    const saved = JSON.stringify([{ fieldKey: "a", responseText: "x", noteText: "" }]);
    const current = JSON.stringify([
      { fieldKey: "a", responseText: "x", noteText: "" },
      { fieldKey: "b", responseText: "y", noteText: "" },
    ]);
    expect(changedDetailItems(current, saved).map((item) => item.fieldKey)).toEqual(["b"]);
    expect(changedDetailItems(saved, saved)).toEqual([]);
  });
});
