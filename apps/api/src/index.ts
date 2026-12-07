// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { createAppBase } from "./app-base";
import { config } from "./config";
import { sweepEvidenceFiles } from "./evidence-sweep";
import { startProtectedLimitMaintenance } from "./rate-limit-db";
import { registerAttachmentRoutes } from "./routes/attachments";
import { registerAuditRoutes } from "./routes/audits";
import { registerAuthRoutes } from "./routes/auth";
import { registerExportRoutes } from "./routes/exports";
import { registerOrgRoutes } from "./routes/orgs";

const app = registerAttachmentRoutes(
  registerExportRoutes(registerAuditRoutes(registerOrgRoutes(registerAuthRoutes(createAppBase())))),
);

// Bun's native body limit is a backstop just above the largest body the app accepts (the evidence upload cap plus
// 1 MiB). The app answers first: declared oversized bodies get a JSON 413 from onRequest and undeclared (chunked)
// ones are capped while read (onParse, or the evidence upload stream). Bun 1.2.22 segfaulted on the next request
// after its own 413 for a Content-Length above this limit, so it was switched off then; Bun 1.4.5 does not (the
// adversarial suite sends such lengths, up to 20 digits, and checks the API still answers on a new connection).
app.listen({
  port: config.appPort,
  maxRequestBodySize: Math.max(config.maxRequestBodyBytes, config.evidence.maxFileBytes) + 1024 * 1024,
});

// Purges expired login/PDF buckets and stale trusted login sources in MariaDB, and sweeps stale evidence uploads
// and files of removed attachments (unref'd timer, errors logged).
startProtectedLimitMaintenance({ tasks: [sweepEvidenceFiles] });

console.log(`API running on http://localhost:${config.appPort}`);
console.log(`Swagger docs at http://localhost:${config.appPort}/docs`);
