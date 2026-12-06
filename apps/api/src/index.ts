// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { createAppBase } from "./app-base";
import { config } from "./config";
import { registerAuditRoutes } from "./routes/audits";
import { registerAuthRoutes } from "./routes/auth";
import { registerExportRoutes } from "./routes/exports";
import { registerOrgRoutes } from "./routes/orgs";

const app = registerExportRoutes(registerAuditRoutes(registerOrgRoutes(registerAuthRoutes(createAppBase()))));

// Bun's own limit is a backstop only: declared oversized bodies get a JSON 413 from onRequest and undeclared
// (chunked) ones are capped while read, both well below this.
app.listen({
  port: config.appPort,
  maxRequestBodySize: config.maxRequestBodyBytes * 4,
});

console.log(`API running on http://localhost:${config.appPort}`);
console.log(`Swagger docs at http://localhost:${config.appPort}/docs`);
