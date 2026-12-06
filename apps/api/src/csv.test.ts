// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { describe, expect, it } from "bun:test";
import { CSV_BOM, csvEscape, parseCsvBomFlag, rowsToCsv, withCsvBom } from "./csv";

describe("csvEscape", () => {
  it("prefixes spreadsheet formulas", () => {
    expect(csvEscape("=SUM(1,1)")).toBe('"\'=SUM(1,1)"');
    expect(csvEscape("@cmd")).toBe("'@cmd");
    expect(csvEscape("+1")).toBe("'+1");
    expect(csvEscape("-1")).toBe("'-1");
    expect(csvEscape("  =1")).toBe("'  =1");
  });

  it("neutralizes leading tab and carriage return", () => {
    expect(csvEscape("\tcmd")).toBe("'\tcmd");
    expect(csvEscape("\r=cmd")).toBe('"\'\r=cmd"');
  });

  it("keeps real numbers numeric, including negatives", () => {
    expect(csvEscape(-5)).toBe("-5");
    expect(csvEscape(3.25)).toBe("3.25");
    expect(csvEscape(0)).toBe("0");
  });

  it("quotes commas, quotes and line breaks", () => {
    expect(csvEscape('say "hi", friend')).toBe('"say ""hi"", friend"');
    expect(csvEscape("line1\nline2")).toBe('"line1\nline2"');
    expect(csvEscape("line1\r\nline2")).toBe('"line1\r\nline2"');
    expect(csvEscape("lone\rcarriage")).toBe('"lone\rcarriage"');
  });

  it("returns empty for null and undefined", () => {
    expect(csvEscape(null)).toBe("");
    expect(csvEscape(undefined)).toBe("");
  });
});

describe("rowsToCsv", () => {
  it("returns an empty string for no rows", () => {
    expect(rowsToCsv([])).toBe("");
  });

  it("neutralizes formula cells in data rows", () => {
    expect(rowsToCsv([{ note: "=1+1" }])).toBe("note\n'=1+1");
  });

  it("escapes headers the same way as cells", () => {
    expect(rowsToCsv([{ "a,b": 1, "=x": 2 }])).toBe('"a,b",\'=x\n1,2');
  });
});

describe("CSV BOM option", () => {
  it("is U+FEFF, which UTF-8 encodes as EF BB BF", () => {
    expect(CSV_BOM).toBe("\uFEFF");
    expect(Array.from(new TextEncoder().encode(withCsvBom("a", true)))).toEqual([0xef, 0xbb, 0xbf, 0x61]);
  });

  it("keeps the default output unchanged", () => {
    const csv = rowsToCsv([{ note: "=1+1" }]);
    expect(withCsvBom(csv, false)).toBe(csv);
    expect(parseCsvBomFlag(undefined)).toBe(false);
    expect(parseCsvBomFlag(null)).toBe(false);
  });

  it("prepends the BOM once, before the header, and keeps formula cells neutralized", () => {
    const csv = withCsvBom(rowsToCsv([{ "=h": "=SUM(1,1)", note: "@cmd" }]), true);
    expect(csv).toBe(`${CSV_BOM}'=h,note\n"'=SUM(1,1)",'@cmd`);
    expect(csv.indexOf(CSV_BOM, 1)).toBe(-1);
  });

  it("parses the bom query value strictly", () => {
    for (const value of ["1", "true", "TRUE", " 1 "]) expect(parseCsvBomFlag(value)).toBe(true);
    for (const value of ["0", "false", ""]) expect(parseCsvBomFlag(value)).toBe(false);
    for (const value of ["yes", "2", "on", "1;"]) expect(parseCsvBomFlag(value)).toBeNull();
  });
});
