// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

import { describe, expect, it } from "bun:test";
import fc from "fast-check";
import { AutosaveQueue, type SaveOutcome } from "./autosave-queue";

type Section = "a" | "b";
const SECTIONS: Section[] = ["a", "b"];

type Op =
  | { kind: "edit"; section: Section; value: string }
  | { kind: "save"; section: Section }
  | { kind: "resolve"; section: Section; ok: boolean }
  | { kind: "reject"; section: Section }
  | { kind: "baseline"; section: Section; value: string }
  | { kind: "tick" };

const section = fc.constantFrom<Section>(...SECTIONS);
const value = fc.constantFrom("", "x", "y", "z", "xy", "yz");
const op: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ kind: fc.constant("edit" as const), section, value }),
  fc.record({ kind: fc.constant("save" as const), section }),
  fc.record({ kind: fc.constant("resolve" as const), section, ok: fc.boolean() }),
  fc.record({ kind: fc.constant("reject" as const), section }),
  fc.record({ kind: fc.constant("baseline" as const), section, value }),
  fc.record({ kind: fc.constant("tick" as const) }),
);

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

type Pending = {
  snapshot: string;
  generation: number;
  resolve: (outcome: SaveOutcome) => void;
  reject: (error: Error) => void;
};

const harness = () => {
  const values: Record<Section, string> = { a: "", b: "" };
  const model = {
    saved: { a: "", b: "" } as Record<Section, string>,
    generation: { a: 0, b: 0 } as Record<Section, number>,
  };
  const pending: Record<Section, Pending[]> = { a: [], b: [] };
  const sent: Record<Section, string[]> = { a: [], b: [] };
  const violations: string[] = [];

  const queue = new AutosaveQueue<Section>((s) => ({
    getSnapshot: () => values[s],
    isEnabled: () => true,
    disabledError: () => "disabled",
    send: (snapshot, saved) => {
      if (pending[s].length > 0) violations.push(`${s}: overlapping send while one is in flight`);
      if (saved !== model.saved[s]) violations.push(`${s}: send got saved=${saved}, model has ${model.saved[s]}`);
      if (snapshot === model.saved[s]) violations.push(`${s}: sent a snapshot equal to the saved baseline`);
      if (snapshot !== values[s]) violations.push(`${s}: sent ${snapshot} but latest edit is ${values[s]}`);
      sent[s].push(snapshot);
      return new Promise<SaveOutcome>((resolve, reject) => {
        pending[s].push({ snapshot, generation: model.generation[s], resolve, reject });
      });
    },
  }));
  for (const s of SECTIONS) queue.setBaseline(s, "");
  for (const s of SECTIONS) model.generation[s] = 1;

  const settle = (s: Section, how: "ok" | "fail" | "throw"): void => {
    const next = pending[s].shift();
    if (!next) return;
    if (how === "ok") {
      if (next.generation === model.generation[s]) model.saved[s] = next.snapshot;
      next.resolve({ ok: true });
    } else if (how === "fail") {
      next.resolve({ ok: false, error: "server said no" });
    } else {
      next.reject(new Error("network down"));
    }
  };

  return { values, model, pending, sent, violations, queue, settle };
};

describe("AutosaveQueue model-based properties", () => {
  it("serializes sends, keeps the latest edit, never loses or duplicates updates, flush drains everything", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 40 }), async (ops) => {
        const h = harness();
        const outcomes: Promise<SaveOutcome>[] = [];
        for (const step of ops) {
          switch (step.kind) {
            case "edit":
              h.values[step.section] = step.value;
              break;
            case "save":
              outcomes.push(h.queue.save(step.section));
              break;
            case "resolve":
              h.settle(step.section, step.ok ? "ok" : "fail");
              break;
            case "reject":
              h.settle(step.section, "throw");
              break;
            case "baseline":
              h.queue.setBaseline(step.section, step.value);
              h.model.saved[step.section] = step.value;
              h.model.generation[step.section] += 1;
              break;
            default:
              break;
          }
          await tick();
          for (const s of SECTIONS) {
            expect(h.queue.getSaved(s)).toBe(h.model.saved[s]);
            expect(h.queue.isBusy(s)).toBe(h.pending[s].length > 0);
            expect(h.queue.isDirty(s)).toBe(h.values[s] !== h.model.saved[s]);
          }
          expect(h.violations).toEqual([]);
        }

        // Drain: answer everything successfully, then flush until nothing is left.
        for (let round = 0; round < 20; round += 1) {
          const flushed = h.queue.flush(SECTIONS);
          for (let spin = 0; spin < 10; spin += 1) {
            await tick();
            for (const s of SECTIONS) while (h.pending[s].length) h.settle(s, "ok");
          }
          await flushed;
          if (SECTIONS.every((s) => !h.queue.isPending(s))) break;
        }
        await Promise.all(outcomes);
        for (const s of SECTIONS) {
          expect(h.queue.isDirty(s)).toBe(false);
          expect(h.queue.isBusy(s)).toBe(false);
          expect(h.queue.getSaved(s)).toBe(h.values[s]);
        }
        expect(h.violations).toEqual([]);
      }),
      { numRuns: 500 },
    );
  }, 300_000);

  it("a flush with no edits sends nothing", async () => {
    await fc.assert(
      fc.asyncProperty(value, value, async (a, b) => {
        const h = harness();
        h.queue.setBaseline("a", a);
        h.queue.setBaseline("b", b);
        h.values.a = a;
        h.values.b = b;
        const outcomes = await h.queue.flush(SECTIONS);
        expect(outcomes).toEqual([
          { ok: true, skipped: true },
          { ok: true, skipped: true },
        ]);
        expect(h.sent).toEqual({ a: [], b: [] });
      }),
      { numRuns: 500 },
    );
  });
});
