// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

import { describe, expect, it } from "bun:test";
import { csvExportPath, readCsvBomPreference } from "./csv-download";

describe("csvExportPath", () => {
  it("leaves the path unchanged by default", () => {
    expect(csvExportPath("/audits/1/exports/csv?report=all", false)).toBe("/audits/1/exports/csv?report=all");
  });

  it("adds bom=1 when the Excel option is on", () => {
    expect(csvExportPath("/audits/1/exports/csv?report=gaps", true)).toBe("/audits/1/exports/csv?report=gaps&bom=1");
    expect(csvExportPath("/orgs/2/exports/csv", true)).toBe("/orgs/2/exports/csv?bom=1");
  });
});

describe("readCsvBomPreference", () => {
  it("is off without a browser", () => {
    expect(readCsvBomPreference()).toBe(false);
  });
});
