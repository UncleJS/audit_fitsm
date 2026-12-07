// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import type { Config } from "drizzle-kit";

export default {
  schema: "./drizzle/schema.ts",
  out: "../../db/migrations",
  dialect: "mysql",
  dbCredentials: {
    host: process.env.DB_HOST ?? "127.0.0.1",
    port: Number(process.env.DB_PORT ?? 3306),
    user: process.env.DB_USER ?? "audit_app",
    password: process.env.DB_PASSWORD ?? "change_me",
    database: process.env.DB_NAME ?? "audit_fitsm",
  },
} satisfies Config;
