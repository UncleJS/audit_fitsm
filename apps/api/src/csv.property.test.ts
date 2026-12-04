// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { describe, expect, it } from "bun:test";
import fc from "fast-check";
import { csvEscape, rowsToCsv } from "./csv";

// csv.ts rule: a cell matching /^[ ]*[=+\-@\t\r]/ gets a leading "'"; a cell containing '"', ',', CR or LF is
// wrapped in double quotes with '"' doubled. Rows are joined with "\n".
const FORMULA_PREFIX = /^[ ]*[=+\-@\t\r]/;
const expectedCell = (value: string): string => (FORMULA_PREFIX.test(value) ? `'${value}` : value);

/** Minimal RFC 4180 parser (accepts LF or CRLF record separators outside quotes). */
const parseCsv = (text: string): string[][] => {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i += 1;
        continue;
      }
      cell += ch;
      i += 1;
      continue;
    }
    if (ch === '"' && cell === "") {
      quoted = true;
      i += 1;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
      i += 1;
    } else if (ch === "\n" || (ch === "\r" && text[i + 1] === "\n")) {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      i += ch === "\r" ? 2 : 1;
    } else {
      cell += ch;
      i += 1;
    }
  }
  if (quoted) throw new Error("unterminated quoted field");
  row.push(cell);
  rows.push(row);
  return rows;
};

const CELL_FRAGMENTS = [
  "=",
  "+",
  "-",
  "@",
  "\t",
  "\r",
  "\n",
  " ",
  '"',
  ",",
  "'",
  "SUM(1,1)",
  "cmd|' /C calc'!A0",
  "a",
  "1",
];
const hostileCell = fc.oneof(
  fc.string(),
  fc.string({ unit: "binary" }),
  fc.array(fc.constantFrom(...CELL_FRAGMENTS), { minLength: 1, maxLength: 6 }).map((parts) => parts.join("")),
);

const table = fc
  .uniqueArray(fc.oneof(fc.string({ minLength: 1 }), fc.constantFrom("=h", "@h", "-h", "h,1", 'q"h')), {
    minLength: 1,
    maxLength: 5,
  })
  .chain((headers) =>
    fc
      .array(fc.array(hostileCell, { minLength: headers.length, maxLength: headers.length }), {
        minLength: 1,
        maxLength: 8,
      })
      .map((cells) => ({
        headers,
        rows: cells.map((values) => Object.fromEntries(headers.map((h, i) => [h, values[i] ?? ""]))),
      })),
  );

describe("rowsToCsv properties", () => {
  it("round-trips through an RFC 4180 parser with formula cells neutralized and row count preserved", () => {
    fc.assert(
      fc.property(table, ({ rows }) => {
        const keys = Object.keys(rows[0] as object);
        const parsed = parseCsv(rowsToCsv(rows));
        expect(parsed.length).toBe(rows.length + 1);
        expect(parsed[0]).toEqual(keys.map(expectedCell));
        rows.forEach((row, index) => {
          const record = row as Record<string, string>;
          expect(parsed[index + 1]).toEqual(keys.map((key) => expectedCell(String(record[key]))));
        });
        for (const line of parsed) {
          for (const cell of line) {
            expect(/^[=+\-@\t\r]/.test(cell)).toBe(false);
            expect(FORMULA_PREFIX.test(cell)).toBe(false);
          }
        }
      }),
      { numRuns: 1000 },
    );
  });

  it("csvEscape output never starts a spreadsheet formula once unquoted", () => {
    fc.assert(
      fc.property(hostileCell, (value) => {
        const [[cell]] = parseCsv(csvEscape(value)) as [[string]];
        expect(FORMULA_PREFIX.test(cell)).toBe(false);
      }),
      { numRuns: 2000 },
    );
  });
});
