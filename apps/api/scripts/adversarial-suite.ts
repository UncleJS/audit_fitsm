// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
//
// Adversarial black-box suite for the API. Unlike integration-suite.ts it never stops at the first failure:
// every case runs, is recorded as PASS / FAIL / SKIP with a category letter, and a summary is printed at the end.
// Exit code is 1 when any case failed.
//
// Categories:
//   A  hostile values (path IDs, dates, lengths, encodings, body size, validation)
//   B  role x audit-status x operation combinations
//   D  state abuse (partial updates, optimistic concurrency, races, logout, session lifetime)
//   E  authentication / authorization (tokens, CSRF, IDOR, takeover, enumeration, cache headers)
//   F  resource abuse (rate limits, preflight, export spam, floods) - runs last
//
// Environment: API_BASE_URL (alias TEST_API_URL), TEST_ADMIN_EMAIL, TEST_ADMIN_PASSWORD. DB_HOST, DB_PORT, DB_USER,
// DB_PASSWORD and DB_NAME (as in the API container) enable the few cases that change the catalog directly.
// ADVERSARIAL_SKIP_LOGIN_FLOOD=1 skips the login flood (it fills the per-IP login bucket for 15 minutes).
// Login and PDF-export buckets live in MariaDB (rate_limit_buckets), so restarting the API does NOT clear them:
// a re-run from the same client IP within the login window can fail at its first logins with 429. Wait for the
// window to pass, set ADVERSARIAL_SKIP_LOGIN_FLOOD=1, or (dev only) empty rate_limit_buckets before re-running.

const apiBase = process.env.API_BASE_URL ?? process.env.TEST_API_URL ?? "http://localhost:1261";
const adminEmail = process.env.TEST_ADMIN_EMAIL ?? "admin@example.com";
const adminPassword = process.env.TEST_ADMIN_PASSWORD ?? "ChangeMe123!";
const skipLoginFlood = process.env.ADVERSARIAL_SKIP_LOGIN_FLOOD === "1";

const SESSION_COOKIE = "audit_fitsm_session";
const USER_PASSWORD = "Adv-ChangeMe-123!";
const REQUEST_TIMEOUT_MS = 15_000;
const SESSION_MAX_AGE_SEC = 43_200;

type Category = "A" | "B" | "D" | "E" | "F";
type Outcome = "PASS" | "FAIL" | "SKIP";
type CaseResult = { category: Category; name: string; outcome: Outcome; detail: string };

const results: CaseResult[] = [];

class SkipCase extends Error {}

const fail = (message: string): never => {
  throw new Error(message);
};
const skip = (reason: string): never => {
  throw new SkipCase(reason);
};

type DirectDb = { query: (sql: string, params?: unknown[]) => Promise<[any[], unknown]> };
let directDbConn: DirectDb | null | undefined;
/**
 * A direct database connection for the few cases that need catalog changes no API offers (DB_* environment, as in
 * the API container). Cases that need it are skipped when DB_PASSWORD is unset or the database is unreachable.
 */
const directDb = async (): Promise<DirectDb> => {
  if (directDbConn === undefined) {
    directDbConn = null;
    if (process.env.DB_PASSWORD) {
      try {
        const mysql = await import("mysql2/promise");
        const conn = await mysql.createConnection({
          host: process.env.DB_HOST ?? "127.0.0.1",
          port: Number(process.env.DB_PORT ?? 3306),
          user: process.env.DB_USER ?? "audit_app",
          password: process.env.DB_PASSWORD,
          database: process.env.DB_NAME ?? "audit_fitsm",
          dateStrings: true,
          timezone: "Z",
        });
        await conn.query("SET time_zone = '+00:00'");
        directDbConn = conn as unknown as DirectDb;
      } catch {
        directDbConn = null;
      }
    }
  }
  return directDbConn ?? skip("no direct database access (DB_PASSWORD unset or the database unreachable)");
};

const pad2 = (value: number): string => String(value).padStart(2, "0");
/** UTC timestamp as yyyy-MM-dd HH:mm:ss. */
const stampNow = (): string => {
  const d = new Date();
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(
    d.getUTCMinutes(),
  )}:${pad2(d.getUTCSeconds())}`;
};

const short = (text: string, max = 160): string => {
  const flat = text.replace(/\s+/g, " ");
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

const check = async (category: Category, name: string, fn: () => Promise<void>): Promise<void> => {
  try {
    await fn();
    results.push({ category, name, outcome: "PASS", detail: "" });
  } catch (error) {
    if (error instanceof SkipCase) {
      results.push({ category, name, outcome: "SKIP", detail: error.message });
    } else {
      const message = error instanceof Error ? error.message : String(error);
      results.push({ category, name, outcome: "FAIL", detail: short(message, 300) });
    }
  }
};

// ---------------------------------------------------------------------------------------------------------------
// HTTP helpers

type ApiResponse = {
  status: number;
  headers: Headers;
  text: string;
  json: any;
  ms: number;
};

type RequestOptions = {
  session?: string;
  body?: unknown;
  rawBody?: string;
  csrf?: boolean;
  headers?: Record<string, string>;
  timeoutMs?: number;
};

const api = async (method: string, path: string, options: RequestOptions = {}): Promise<ApiResponse> => {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  const hasBody = options.body !== undefined || options.rawBody !== undefined;
  if (hasBody) headers["Content-Type"] = "application/json";
  if (options.csrf !== false && !["GET", "HEAD", "OPTIONS"].includes(method)) headers["x-audit-fitsm"] = "1";
  if (options.session) headers.cookie = options.session;
  const started = Date.now();
  let res: Response;
  try {
    res = await fetch(`${apiBase}${path}`, {
      method,
      headers,
      body: options.rawBody ?? (options.body !== undefined ? JSON.stringify(options.body) : undefined),
      signal: AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    if (name === "TimeoutError" || name === "AbortError") {
      fail(`${method} ${path} timed out after ${options.timeoutMs ?? REQUEST_TIMEOUT_MS} ms`);
    }
    throw error;
  }
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, text, json, ms: Date.now() - started };
};

const describe = (res: ApiResponse): string => `${res.status} ${short(res.text)}`;

const expectStatus = (res: ApiResponse, expected: number | number[], label: string): void => {
  const list = Array.isArray(expected) ? expected : [expected];
  if (!list.includes(res.status)) fail(`${label}: expected ${list.join("|")}, got ${describe(res)}`);
};

const expectOk = (res: ApiResponse, label: string): void => {
  if (res.status < 200 || res.status >= 300) fail(`${label}: expected 2xx, got ${describe(res)}`);
};

const LEAK_PATTERNS: Array<[RegExp, string]> = [
  [/\bat\s+\S+\s+\(.*:\d+:\d+\)/, "stack trace"],
  [/\n\s+at\s/, "stack trace"],
  [/ER_[A-Z_]+/, "ER_ code"],
  [/SQL/, "SQL"],
  [/\/workspace\//, "/workspace/ path"],
];

const expectNoLeak = (res: ApiResponse, label: string): void => {
  for (const [pattern, what] of LEAK_PATTERNS) {
    if (pattern.test(res.text)) fail(`${label}: response leaks ${what}: ${short(res.text)}`);
  }
};

const sessionFrom = (headers: Headers): string => {
  const raw = headers.get("set-cookie") ?? "";
  const pair = raw.split(";")[0]?.trim() ?? "";
  return pair.startsWith(`${SESSION_COOKIE}=`) && pair.length > SESSION_COOKIE.length + 1 ? pair : "";
};

const login = async (email: string, password: string): Promise<string> => {
  const res = await api("POST", "/auth/login", { body: { email, password } });
  if (res.status !== 200) fail(`login ${email} failed: ${describe(res)}`);
  return sessionFrom(res.headers) || fail(`login ${email} set no session cookie`);
};

// JWT helpers (no secret: only decoding and deliberate corruption).
const b64urlDecode = (segment: string): string => Buffer.from(segment, "base64url").toString("utf8");
const b64urlEncode = (text: string): string => Buffer.from(text, "utf8").toString("base64url");
const tokenOf = (session: string): string => decodeURIComponent(session.slice(SESSION_COOKIE.length + 1));
const cookieOf = (token: string): string => `${SESSION_COOKIE}=${encodeURIComponent(token)}`;
const jwtPayload = (session: string): Record<string, unknown> => {
  const parts = tokenOf(session).split(".");
  return JSON.parse(b64urlDecode(parts[1] ?? "")) as Record<string, unknown>;
};

// ---------------------------------------------------------------------------------------------------------------
// Seed data

type Requirement = {
  assessmentId: number;
  requirementCode: string;
  scoreLabel: string;
  commentText: string | null;
  evidenceText: string | null;
  updatedAt: string | null;
  version: number | null;
};
type Group = { processCode: string; certGoalLevel: number | null; requirements: Requirement[] };
type Workspace = {
  audit: { status: string; name: string; audit_date_UTC: string };
  groupedProcesses: Group[];
  details: Array<{
    field_key: string;
    response_text: string | null;
    note_text: string | null;
    updated_UTC: string | null;
    updatedAt?: string | null;
    version?: number | null;
  }>;
  conclusion: {
    conclusion_text: string | null;
    updated_UTC?: string | null;
    updatedAt?: string | null;
    version?: number | null;
  };
  auditEvents: Array<{ event_type: string; new_value_json: unknown }>;
};

const MATRIX_ROLES = ["org_admin", "lead_auditor", "auditor", "viewer"] as const;
type MatrixRole = (typeof MATRIX_ROLES)[number] | "outsider";

const stamp = `${Date.now()}`;
const emailFor = (label: string): string => `adv.${label}.${stamp}@example.com`;

let adminSession = "";
let adminId = 0;

const getWorkspace = async (auditId: number, session = adminSession): Promise<Workspace> => {
  const res = await api("GET", `/audits/${auditId}/workspace`, { session });
  expectOk(res, `workspace ${auditId}`);
  return res.json as Workspace;
};

const allRequirements = (ws: Workspace): Requirement[] => ws.groupedProcesses.flatMap((g) => g.requirements);
const requirementOf = (ws: Workspace, code: string): Requirement =>
  allRequirements(ws).find((r) => r.requirementCode === code) ?? fail(`requirement ${code} missing from workspace`);

const createClient = async (name: string): Promise<number> => {
  const res = await api("POST", "/clients", { session: adminSession, body: { name } });
  expectOk(res, `create client ${name}`);
  return Number(res.json.id);
};

const createUser = async (orgId: number, label: string, roles: string[], session = adminSession): Promise<number> => {
  const res = await api("POST", `/orgs/${orgId}/users`, {
    session,
    body: { email: emailFor(label), password: USER_PASSWORD, displayName: `Adv ${label}`, roles },
  });
  expectOk(res, `create user ${label}`);
  return Number(res.json.id);
};

const createAudit = async (orgId: number, name: string): Promise<number> => {
  const res = await api("POST", `/orgs/${orgId}/audits`, {
    session: adminSession,
    body: { name, auditDate: "2026-06-15" },
  });
  expectOk(res, `create audit ${name}`);
  return Number(res.json.id);
};

const setStatus = async (auditId: number, status: string): Promise<void> => {
  const res = await api("PUT", `/audits/${auditId}/status`, { session: adminSession, body: { status } });
  expectOk(res, `status ${auditId} -> ${status}`);
};

const historyOf = async (
  assessmentId: number,
): Promise<{ events: Array<{ event_type: string }>; notes: unknown[] }> => {
  const res = await api("GET", `/assessments/${assessmentId}/history`, { session: adminSession });
  expectOk(res, `history ${assessmentId}`);
  return res.json;
};

// ---------------------------------------------------------------------------------------------------------------

const main = async (): Promise<void> => {
  console.log(`[adversarial] ${stampNow()} UTC start, target ${apiBase}, stamp ${stamp}`);

  // ---------------------------------------------------------------- setup (fatal on failure)
  adminSession = await login(adminEmail, adminPassword);
  const me = await api("GET", "/me", { session: adminSession });
  expectOk(me, "admin /me");
  adminId = Number(me.json.sub);

  const orgA = await createClient(`ADV A ${stamp}`);
  const orgB = await createClient(`ADV B ${stamp}`);
  const orgC = await createClient(`ADV C ${stamp}`);

  const userIds: Record<string, Record<string, number>> = { A: {}, B: {} };
  for (const [key, orgId] of [
    ["A", orgA],
    ["B", orgB],
  ] as const) {
    for (const role of MATRIX_ROLES) {
      userIds[key][role] = await createUser(orgId, `${key.toLowerCase()}.${role}`, [role]);
    }
  }
  const logoutUserId = await createUser(orgA, "a.logout", ["auditor"]);
  const unassignedUserId = await createUser(orgC, "c.unassigned", ["viewer"]);
  const unassignRes = await api("PUT", `/orgs/${orgC}/users/${unassignedUserId}/roles`, {
    session: adminSession,
    body: { roles: [] },
  });
  expectOk(unassignRes, "unassign throwaway user");

  const sessions: Record<MatrixRole, string> = {
    org_admin: await login(emailFor("a.org_admin"), USER_PASSWORD),
    lead_auditor: await login(emailFor("a.lead_auditor"), USER_PASSWORD),
    auditor: await login(emailFor("a.auditor"), USER_PASSWORD),
    viewer: await login(emailFor("a.viewer"), USER_PASSWORD),
    outsider: await login(emailFor("b.org_admin"), USER_PASSWORD),
  };

  const auditDraft = await createAudit(orgA, `ADV matrix draft ${stamp}`);
  const auditProg = await createAudit(orgA, `ADV matrix progress ${stamp}`);
  const auditDone = await createAudit(orgA, `ADV matrix completed ${stamp}`);
  const auditWork = await createAudit(orgA, `ADV work ${stamp}`);
  const auditRace = await createAudit(orgA, `ADV race ${stamp}`);
  const auditPdf = await createAudit(orgA, `ADV pdf ${stamp}`);
  const auditB = await createAudit(orgB, `ADV B audit ${stamp}`);
  await setStatus(auditProg, "in_progress");
  await setStatus(auditDone, "in_progress");
  await setStatus(auditDone, "completed");
  await setStatus(auditRace, "in_progress");

  const wsWork = await getWorkspace(auditWork);
  const reqs = allRequirements(wsWork);
  if (reqs.length < 40) fail(`expected a seeded catalog with >= 40 requirements, got ${reqs.length}`);
  const processCodes = wsWork.groupedProcesses.map((g) => g.processCode);
  const detailKey = wsWork.details[0]?.field_key ?? fail("no detail fields");
  const detailKey2 = wsWork.details[1]?.field_key ?? fail("need two detail fields");
  const matrixReqCode = reqs[reqs.length - 1].requirementCode;
  const wsB = await getWorkspace(auditB);
  const bAssessmentId = allRequirements(wsB)[0].assessmentId;
  const bReqCode = allRequirements(wsB)[0].requirementCode;

  // Requirement codes are handed out to cases so no two cases write the same row.
  let reqCursor = 0;
  const nextReq = (): Requirement => reqs[reqCursor++] ?? fail("ran out of requirements for cases");

  console.log(`[adversarial] ${stampNow()} UTC seeded orgs A=${orgA} B=${orgB} C=${orgC}`);

  // ================================================================ A. hostile values
  const hostileIds = ["abc", "NaN", "-1", "0", "1e309", "0x1", "1.5", "99999999999999999999"];
  for (const id of hostileIds) {
    const enc = encodeURIComponent(id);
    await check("A", `path id '${id}' GET /audits/:id/workspace -> 400|404, no leak`, async () => {
      const res = await api("GET", `/audits/${enc}/workspace`, { session: adminSession });
      expectNoLeak(res, "workspace");
      expectStatus(res, [400, 404], "workspace");
    });
    await check("A", `path id '${id}' PUT /audits/:id/assessments -> 400|404, no leak`, async () => {
      const res = await api("PUT", `/audits/${enc}/assessments`, {
        session: adminSession,
        body: { items: [{ requirementCode: matrixReqCode, scoreLabel: "1" }] },
      });
      expectNoLeak(res, "assessments");
      expectStatus(res, [400, 404], "assessments");
    });
    await check("A", `path id '${id}' GET /orgs/:id/audits -> 400|404, no leak`, async () => {
      const res = await api("GET", `/orgs/${enc}/audits`, { session: adminSession });
      expectNoLeak(res, "org audits");
      expectStatus(res, [400, 404], "org audits");
    });
  }

  const dateCases: Array<[string, boolean]> = [
    ["2026-02-30", false],
    ["0000-00-00", false],
    ["2026-13-01", false],
    ["2025-02-29", false],
    ["2024-02-29", true],
  ];
  for (const [auditDate, valid] of dateCases) {
    await check("A", `auditDate ${auditDate} -> ${valid ? "2xx" : "400"}`, async () => {
      const res = await api("POST", `/orgs/${orgA}/audits`, {
        session: adminSession,
        body: { name: `ADV date ${auditDate} ${stamp}`, auditDate },
      });
      expectNoLeak(res, "create audit");
      if (valid) expectOk(res, "valid leap day");
      else expectStatus(res, 400, "invalid calendar date");
    });
  }

  await check("A", "commentText at 20000 chars accepted and round-trips", async () => {
    const r = nextReq();
    const text = "x".repeat(20_000);
    const res = await api("PUT", `/audits/${auditWork}/assessments`, {
      session: adminSession,
      body: { items: [{ requirementCode: r.requirementCode, scoreLabel: "1", commentText: text }] },
    });
    expectOk(res, "max comment");
    const after = requirementOf(await getWorkspace(auditWork), r.requirementCode);
    if (after.commentText !== text) fail(`stored length ${after.commentText?.length}`);
  });
  await check("A", "commentText at 20001 chars -> 400", async () => {
    const res = await api("PUT", `/audits/${auditWork}/assessments`, {
      session: adminSession,
      body: { items: [{ requirementCode: matrixReqCode, scoreLabel: "1", commentText: "x".repeat(20_001) }] },
    });
    expectStatus(res, 400, "oversized comment");
  });
  await check("A", "audit name at 255 chars accepted", async () => {
    const name = `ADV ${stamp} `.padEnd(255, "n");
    const res = await api("POST", `/orgs/${orgA}/audits`, {
      session: adminSession,
      body: { name, auditDate: "2026-01-02" },
    });
    expectOk(res, "255-char audit name");
  });
  await check("A", "audit name at 256 chars -> 400", async () => {
    const name = `ADV ${stamp} `.padEnd(256, "m");
    const res = await api("POST", `/orgs/${orgA}/audits`, {
      session: adminSession,
      body: { name, auditDate: "2026-01-02" },
    });
    expectNoLeak(res, "audit name");
    expectStatus(res, 400, "256-char audit name");
  });
  await check("A", "client name at schema max (191) accepted", async () => {
    const res = await api("POST", "/clients", {
      session: adminSession,
      body: { name: `ADV ${stamp} `.padEnd(191, "c") },
    });
    expectOk(res, "191-char client name");
  });
  await check("A", "client name at 192 chars -> 400", async () => {
    const res = await api("POST", "/clients", {
      session: adminSession,
      body: { name: `ADV ${stamp} `.padEnd(192, "d") },
    });
    expectStatus(res, 400, "192-char client name");
  });
  await check("A", "client name at 256 chars -> 400", async () => {
    const res = await api("POST", "/clients", {
      session: adminSession,
      body: { name: `ADV ${stamp} `.padEnd(256, "e") },
    });
    expectStatus(res, 400, "256-char client name");
  });

  const hostileStrings: Array<[string, string]> = [
    ["null byte", "a\u0000b\u0000c"],
    ["CRLF", "line1\r\nline2\r\n\r\nline3"],
    ["RTL override", "abc‮def‬ghi"],
    ["emoji", "ok 😀 👩‍👩‍👧 🏳️‍🌈"],
    ["combining marks", "é́́ Z̶͑͢"],
    ["SQL payload", "'; DROP TABLE users;--"],
    ["XSS payload", "<script>alert(1)</script>"],
    ["mustache template", "{{7*7}}"],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: deliberate template-injection payload
    ["JS template", "${7*7}"],
    ["out-of-range entity", "&#x110000;"],
    ["surrogate entity", "&#xD800;"],
  ];

  // All hostile comment/evidence values go out in one PUT, then come back via one workspace read.
  const hostileTargets = hostileStrings.map(([label, value]) => ({ label, value, req: nextReq() }));
  let hostileWs: Workspace | null = null;
  let hostilePutError = "";
  {
    const res = await api("PUT", `/audits/${auditWork}/assessments`, {
      session: adminSession,
      body: {
        items: hostileTargets.map((t) => ({
          requirementCode: t.req.requirementCode,
          scoreLabel: "2",
          commentText: `c:${t.value}`,
          evidenceText: `e:${t.value}`,
        })),
      },
    });
    if (res.status !== 200) hostilePutError = describe(res);
    else hostileWs = await getWorkspace(auditWork);
  }
  for (const t of hostileTargets) {
    await check("A", `${t.label} in commentText/evidenceText round-trips byte-identical`, async () => {
      if (!hostileWs) fail(`bulk PUT failed: ${hostilePutError}`);
      const after = requirementOf(hostileWs as Workspace, t.req.requirementCode);
      if (after.commentText !== `c:${t.value}`) fail(`comment came back as ${JSON.stringify(after.commentText)}`);
      if (after.evidenceText !== `e:${t.value}`) fail(`evidence came back as ${JSON.stringify(after.evidenceText)}`);
    });
  }
  for (const [label, value] of hostileStrings) {
    await check("A", `${label} in client name round-trips byte-identical`, async () => {
      const name = `ADV ${stamp} ${label} [${value}] end`;
      const res = await api("POST", "/clients", { session: adminSession, body: { name } });
      // No leak check here: the response echoes the name, which may itself contain "SQL".
      expectOk(res, "create client");
      const id = Number(res.json.id);
      const list = await api("GET", "/clients", { session: adminSession });
      expectOk(list, "list clients");
      const row = (list.json as Array<{ id: number; name: string }>).find((c) => Number(c.id) === id);
      if (!row) fail("created client not listed");
      if (row?.name !== name) fail(`name came back as ${JSON.stringify(row?.name)}`);
    });
  }

  await check("A", "6 MB JSON body -> 413", async () => {
    const big = "x".repeat(6 * 1024 * 1024);
    const res = await api("PUT", `/audits/${auditWork}/assessments`, {
      session: adminSession,
      rawBody: JSON.stringify({ items: [{ requirementCode: matrixReqCode, scoreLabel: "1", commentText: big }] }),
      // The 413 arrives before the upload ends; Bun's fetch would reuse that half-written connection for the
      // next test and stall it, so this request gets its own connection.
      headers: { connection: "close" },
      timeoutMs: 30_000,
    });
    expectNoLeak(res, "big body");
    expectStatus(res, 413, "oversized body");
  });
  await check("A", "10k-level nested JSON -> 400|413 within 15 s", async () => {
    const depth = 10_000;
    const nested = `{"items":${"[".repeat(depth)}${"]".repeat(depth)}}`;
    const res = await api("PUT", `/audits/${auditWork}/assessments`, { session: adminSession, rawBody: nested });
    expectNoLeak(res, "nested body");
    expectStatus(res, [400, 413], "deeply nested body");
  });

  await check("A", "unknown scoreLabel -> 400 (no silent reset)", async () => {
    const r = nextReq();
    await api("PUT", `/audits/${auditWork}/assessments`, {
      session: adminSession,
      body: { items: [{ requirementCode: r.requirementCode, scoreLabel: "3" }] },
    });
    const res = await api("PUT", `/audits/${auditWork}/assessments`, {
      session: adminSession,
      body: { items: [{ requirementCode: r.requirementCode, scoreLabel: "not-a-score" }] },
    });
    const after = requirementOf(await getWorkspace(auditWork), r.requirementCode);
    expectStatus(res, 400, "unknown scoreLabel");
    if (after.scoreLabel !== "3") fail(`score changed to ${after.scoreLabel}`);
  });
  await check("A", "unknown requirementCode -> 400", async () => {
    const res = await api("PUT", `/audits/${auditWork}/assessments`, {
      session: adminSession,
      body: { items: [{ requirementCode: `NOPE-${stamp}`, scoreLabel: "1" }] },
    });
    expectStatus(res, 400, "unknown requirementCode");
  });
  await check("A", "unknown processCode in scope-targets -> 400", async () => {
    const res = await api("PUT", `/audits/${auditWork}/scope-targets`, {
      session: adminSession,
      body: { items: [{ processCode: `NOPE-${stamp}`, certGoalLevel: 2, scopeCode: "IN_SCOPE" }] },
    });
    expectStatus(res, 400, "unknown processCode");
  });
  await check("A", "certGoalLevel as array [3] -> 400", async () => {
    const res = await api("PUT", `/audits/${auditWork}/scope-targets`, {
      session: adminSession,
      body: { items: [{ processCode: processCodes[0], certGoalLevel: [3], scopeCode: "IN_SCOPE" }] },
    });
    expectStatus(res, 400, "array certGoalLevel");
  });
  await check("A", "certGoalLevel as non-numeric string -> 400", async () => {
    const res = await api("PUT", `/audits/${auditWork}/scope-targets`, {
      session: adminSession,
      body: { items: [{ processCode: processCodes[0], certGoalLevel: "high", scopeCode: "IN_SCOPE" }] },
    });
    expectStatus(res, 400, "string certGoalLevel");
  });
  await check(
    "A",
    "certGoalLevel 5 (no such target level) -> 400 validation error, not a database reference error",
    async () => {
      const created = await api("POST", `/orgs/${orgA}/audits`, {
        session: adminSession,
        body: { name: `ADV goal five ${stamp}`, auditDate: "2026-12-07", certGoalLevel: 5 },
      });
      expectStatus(created, 400, "create audit with certGoalLevel 5");
      if (!created.text.includes("Invalid audit payload")) {
        fail(`expected the payload validation error, got ${describe(created)}`);
      }
      const updated = await api("PUT", `/audits/${auditWork}/scope-targets`, {
        session: adminSession,
        body: { items: [{ processCode: processCodes[0], certGoalLevel: 5, scopeCode: "IN_SCOPE" }] },
      });
      expectStatus(updated, 400, "scope target with certGoalLevel 5");
    },
  );
  await check("A", "client name of one astral character (2 UTF-16 units, 1 code point) -> 400", async () => {
    const res = await api("POST", "/clients", { session: adminSession, body: { name: "\u{1F600}" } });
    expectStatus(res, 400, "one-emoji client name");
  });
  await check("A", "items as object -> 400", async () => {
    const res = await api("PUT", `/audits/${auditWork}/assessments`, {
      session: adminSession,
      body: { items: { requirementCode: matrixReqCode, scoreLabel: "1" } },
    });
    expectStatus(res, 400, "object items");
  });
  await check("A", "createOrgUser with 1000 roles -> 400", async () => {
    const res = await api("POST", `/orgs/${orgA}/users`, {
      session: adminSession,
      body: {
        email: emailFor("a.manyroles"),
        password: USER_PASSWORD,
        displayName: "Adv many roles",
        roles: Array.from({ length: 1000 }, () => "viewer"),
      },
    });
    expectNoLeak(res, "many roles");
    expectStatus(res, 400, "1000 roles");
  });
  await check("A", "createOrgUser with 192-char email -> 400 (not 500)", async () => {
    const local = `adv${stamp}`.padEnd(180, "l");
    const email = `${local}@example.com`;
    if (email.length !== 192) fail(`test bug: email length ${email.length}`);
    const res = await api("POST", `/orgs/${orgA}/users`, {
      session: adminSession,
      body: { email, password: USER_PASSWORD, displayName: "Adv long email", roles: ["viewer"] },
    });
    expectNoLeak(res, "long email");
    expectStatus(res, 400, "192-char email");
  });

  // Found by Schemathesis: as a system admin (who passes the org role check for any orgId) these used to reach the
  // INSERT, fail the organizations foreign key and answer 400 "Invalid reference or value in request".
  await check("A", "system admin POST /orgs/:missingOrg/users -> 404, no user created", async () => {
    const email = emailFor("a.missingorg");
    const res = await api("POST", "/orgs/999999999/users", {
      session: adminSession,
      body: { email, password: USER_PASSWORD, displayName: "Adv missing org", roles: ["viewer"] },
    });
    expectNoLeak(res, "missing org create");
    expectStatus(res, 404, "missing org create");
    const again = await api("POST", `/orgs/${orgA}/users`, {
      session: adminSession,
      body: { email, password: USER_PASSWORD, displayName: "Adv missing org", roles: ["viewer"] },
    });
    expectStatus(again, 201, "same email in a real org");
    if (again.json?.existingUser !== false) fail("the missing-org request created the account");
  });
  await check("A", "system admin PUT /orgs/:missingOrg/users/:id/roles -> 404", async () => {
    const userId = await createUser(orgA, "a.missingorgroles", ["viewer"]);
    const res = await api("PUT", `/orgs/999999999/users/${userId}/roles`, {
      session: adminSession,
      body: { roles: ["viewer"] },
    });
    expectNoLeak(res, "missing org roles");
    expectStatus(res, 404, "missing org roles");
  });
  // ================================================================ B. role x status x operation
  // Expected table, derived from rbac.ts (viewer < auditor < lead_auditor < org_admin < system_admin),
  // support.ts canAccessAudit and routes/audits.ts + routes/exports.ts:
  //
  //   op                      min role       completed audit                       allowed status
  //   read workspace          viewer         same                                  200
  //   PUT assessments         auditor        lead_auditor+ only (lock, 403|409)    200
  //   PUT status (same value) lead_auditor   same                                  409 (no self transition)
  //   POST notes              auditor        lead_auditor+ only (lock, 403|409)    201
  //   PUT conclusion          lead_auditor   same                                  200
  //   GET exports/csv         viewer         same                                  200
  //
  // In-org role below the minimum -> 403. Outsider (org_admin of client B) -> 404 on every audit-scoped route
  // (existence of another client's audit must not be revealed). Current code already has a completed-audit
  // lock (non-lead roles cannot write), so that rule is used as is.
  const rank: Record<MatrixRole, number> = { viewer: 0, auditor: 1, lead_auditor: 2, org_admin: 3, outsider: -1 };
  const minRank = { viewer: 0, auditor: 1, lead_auditor: 2 } as const;
  type Op = { name: string; min: keyof typeof minRank; lockedOnCompleted: boolean; okStatus: number };
  const ops: Op[] = [
    { name: "read workspace", min: "viewer", lockedOnCompleted: false, okStatus: 200 },
    { name: "PUT assessments", min: "auditor", lockedOnCompleted: true, okStatus: 200 },
    { name: "PUT status (same)", min: "lead_auditor", lockedOnCompleted: false, okStatus: 409 },
    { name: "POST notes", min: "auditor", lockedOnCompleted: true, okStatus: 201 },
    { name: "PUT conclusion", min: "lead_auditor", lockedOnCompleted: false, okStatus: 200 },
    { name: "export csv", min: "viewer", lockedOnCompleted: false, okStatus: 200 },
  ];
  const matrixAudits: Array<[string, number]> = [
    ["draft", auditDraft],
    ["in_progress", auditProg],
    ["completed", auditDone],
  ];
  const matrixAssessment: Record<number, number> = {};
  for (const [, id] of matrixAudits) {
    matrixAssessment[id] = requirementOf(await getWorkspace(id), matrixReqCode).assessmentId;
  }
  const runOp = (op: Op, auditId: number, status: string, session: string, role: string): Promise<ApiResponse> => {
    switch (op.name) {
      case "read workspace":
        return api("GET", `/audits/${auditId}/workspace`, { session });
      case "PUT assessments":
        return api("PUT", `/audits/${auditId}/assessments`, {
          session,
          body: { items: [{ requirementCode: matrixReqCode, scoreLabel: "1", commentText: `matrix ${role}` }] },
        });
      case "PUT status (same)":
        return api("PUT", `/audits/${auditId}/status`, { session, body: { status } });
      case "POST notes":
        return api("POST", `/assessments/${matrixAssessment[auditId]}/notes`, {
          session,
          body: { noteText: `matrix note ${role}` },
        });
      case "PUT conclusion":
        return api("PUT", `/audits/${auditId}/conclusion`, { session, body: { conclusionText: `matrix ${role}` } });
      default:
        return api("GET", `/audits/${auditId}/exports/csv?report=all`, { session });
    }
  };
  for (const role of [...MATRIX_ROLES, "outsider"] as MatrixRole[]) {
    for (const [status, auditId] of matrixAudits) {
      for (const op of ops) {
        let expected: number[];
        let label: string;
        if (role === "outsider") {
          expected = [404];
          label = "404";
        } else if (rank[role] < minRank[op.min]) {
          expected = [403];
          label = "403";
        } else if (op.lockedOnCompleted && status === "completed" && rank[role] < minRank.lead_auditor) {
          expected = [403, 409];
          label = "403|409 (locked)";
        } else {
          expected = [op.okStatus];
          label = String(op.okStatus);
        }
        await check("B", `${role} x ${status} x ${op.name} -> ${label}`, async () => {
          const res = await runOp(op, auditId, status, sessions[role], role);
          expectNoLeak(res, op.name);
          expectStatus(res, expected, op.name);
        });
      }
    }
  }
  await check("B", "auditor completed->draft -> 403", async () => {
    const res = await api("PUT", `/audits/${auditDone}/status`, {
      session: sessions.auditor,
      body: { status: "draft" },
    });
    expectStatus(res, 403, "auditor transition");
  });
  await check("B", "lead_auditor completed->draft (not an allowed transition) -> 409", async () => {
    const res = await api("PUT", `/audits/${auditDone}/status`, {
      session: sessions.lead_auditor,
      body: { status: "draft" },
    });
    expectStatus(res, 409, "lead invalid transition");
  });
  await check("B", "lead_auditor draft->completed (skipping in_progress) -> 409", async () => {
    const res = await api("PUT", `/audits/${auditDraft}/status`, {
      session: sessions.lead_auditor,
      body: { status: "completed" },
    });
    expectStatus(res, 409, "skip transition");
  });
  await check("B", "matrix audits kept their status", async () => {
    for (const [status, id] of matrixAudits) {
      const ws = await getWorkspace(id);
      if (ws.audit.status !== status) fail(`audit ${id} is ${ws.audit.status}, expected ${status}`);
    }
  });

  // ================================================================ D. state abuse
  await check("D", "partial assessment update keeps comment and evidence", async () => {
    const r = nextReq();
    const first = await api("PUT", `/audits/${auditWork}/assessments`, {
      session: adminSession,
      body: {
        items: [{ requirementCode: r.requirementCode, scoreLabel: "2", commentText: "keepC", evidenceText: "keepE" }],
      },
    });
    expectOk(first, "seed write");
    const second = await api("PUT", `/audits/${auditWork}/assessments`, {
      session: adminSession,
      body: { items: [{ requirementCode: r.requirementCode, scoreLabel: "3" }] },
    });
    expectOk(second, "partial write");
    const after = requirementOf(await getWorkspace(auditWork), r.requirementCode);
    if (after.scoreLabel !== "3") fail(`score is ${after.scoreLabel}`);
    if (after.commentText !== "keepC" || after.evidenceText !== "keepE") {
      fail(`comment/evidence became ${JSON.stringify(after.commentText)} / ${JSON.stringify(after.evidenceText)}`);
    }
  });
  await check("D", "partial details update (no noteText) keeps noteText", async () => {
    const first = await api("PUT", `/audits/${auditWork}/details`, {
      session: adminSession,
      body: { items: [{ fieldKey: detailKey, responseText: "r1", noteText: "n1" }] },
    });
    expectOk(first, "seed details");
    const second = await api("PUT", `/audits/${auditWork}/details`, {
      session: adminSession,
      body: { items: [{ fieldKey: detailKey, responseText: "r2" }] },
    });
    expectOk(second, "partial details");
    const row = (await getWorkspace(auditWork)).details.find((d) => d.field_key === detailKey);
    if (row?.response_text !== "r2") fail(`response_text is ${JSON.stringify(row?.response_text)}`);
    if (row?.note_text !== "n1") fail(`note_text became ${JSON.stringify(row?.note_text)}`);
  });
  await check("D", "conclusion PUT {} keeps existing text", async () => {
    const first = await api("PUT", `/audits/${auditWork}/conclusion`, {
      session: adminSession,
      body: { conclusionText: "c1" },
    });
    expectOk(first, "seed conclusion");
    const second = await api("PUT", `/audits/${auditWork}/conclusion`, { session: adminSession, body: {} });
    expectOk(second, "empty conclusion body");
    const res = await api("GET", `/audits/${auditWork}/conclusion`, { session: adminSession });
    if (res.json?.conclusion_text !== "c1") fail(`conclusion became ${JSON.stringify(res.json?.conclusion_text)}`);
  });
  await check("D", "conclusion PUT with a JSON null or non-object body -> 400", async () => {
    for (const rawBody of ["null", "[]", '"text"', "1"]) {
      const res = await api("PUT", `/audits/${auditWork}/conclusion`, { session: adminSession, rawBody });
      expectStatus(res, 400, `conclusion body ${rawBody}`);
    }
  });

  await check("D", "assessment baseVersion stale -> 409 with conflicts, nothing written", async () => {
    const r = nextReq();
    const seed = await api("PUT", `/audits/${auditWork}/assessments`, {
      session: adminSession,
      body: { items: [{ requirementCode: r.requirementCode, scoreLabel: "1", commentText: "occ0" }] },
    });
    expectOk(seed, "seed");
    const base = requirementOf(await getWorkspace(auditWork), r.requirementCode).version;
    if (!Number.isInteger(base)) fail(`workspace version is ${JSON.stringify(base)}`);
    const firstWrite = await api("PUT", `/audits/${auditWork}/assessments`, {
      session: adminSession,
      body: {
        items: [{ requirementCode: r.requirementCode, scoreLabel: "1", commentText: "occ1", baseVersion: base }],
      },
    });
    expectOk(firstWrite, "first write with fresh base");
    const returned = firstWrite.json?.items?.[0]?.version;
    if (returned !== Number(base) + 1) fail(`PUT returned version ${returned}, expected ${Number(base) + 1}`);
    // Sent straight after the first write: a millisecond stamp could look unchanged here, the version cannot.
    const stale = await api("PUT", `/audits/${auditWork}/assessments`, {
      session: adminSession,
      body: {
        items: [{ requirementCode: r.requirementCode, scoreLabel: "1", commentText: "occ2", baseVersion: base }],
      },
    });
    const after = requirementOf(await getWorkspace(auditWork), r.requirementCode);
    expectStatus(stale, 409, "stale base");
    const conflicts = stale.json?.conflicts;
    if (typeof stale.json?.error !== "string") fail("409 body has no error string");
    if (!Array.isArray(conflicts) || conflicts.length !== 1) fail(`conflicts: ${JSON.stringify(conflicts)}`);
    if (conflicts[0].requirementCode !== r.requirementCode) fail("conflict requirementCode mismatch");
    if (conflicts[0].currentVersion !== after.version) {
      fail(`currentVersion ${conflicts[0].currentVersion} != stored ${after.version}`);
    }
    if ("currentUpdatedUTC" in conflicts[0]) fail("409 conflict still carries the removed currentUpdatedUTC");
    if (after.commentText !== "occ1") fail(`stored comment is ${after.commentText}`);
    const latest = after.version;
    const fresh = await api("PUT", `/audits/${auditWork}/assessments`, {
      session: adminSession,
      body: {
        items: [{ requirementCode: r.requirementCode, scoreLabel: "1", commentText: "occ3", baseVersion: latest }],
      },
    });
    expectOk(fresh, "write with the returned version");
  });
  await check("D", "the removed baseUpdatedUTC field gets a 400, not a silent last-write-wins", async () => {
    const r = nextReq();
    const seed = await api("PUT", `/audits/${auditWork}/assessments`, {
      session: adminSession,
      body: { items: [{ requirementCode: r.requirementCode, scoreLabel: "1", commentText: "rm0" }] },
    });
    expectOk(seed, "seed");
    const base = requirementOf(await getWorkspace(auditWork), r.requirementCode).updatedAt;
    if (!base) fail("workspace has no updatedAt");
    const items = [{ requirementCode: r.requirementCode, scoreLabel: "1", commentText: "rm1", baseUpdatedUTC: base }];
    const rejected = [
      await api("PUT", `/audits/${auditWork}/assessments`, { session: adminSession, body: { items } }),
      await api("PUT", `/audits/${auditWork}/conclusion`, {
        session: adminSession,
        body: { conclusionText: "rm", baseUpdatedUTC: null },
      }),
    ];
    for (const [i, res] of rejected.entries()) {
      expectStatus(res, 400, `request ${i + 1} with baseUpdatedUTC`);
      // The 400 must come from the removed-field rule, not from some other validation error.
      if (!JSON.stringify(res.json ?? {}).includes("baseUpdatedUTC was removed")) {
        fail(`400 body does not name the removed field: ${JSON.stringify(res.json)}`);
      }
    }
    const stored = requirementOf(await getWorkspace(auditWork), r.requirementCode).commentText;
    if (stored !== "rm0") fail(`rejected write landed: ${stored}`);
  });
  await check("D", "assessment stale base in a multi-item PUT writes nothing", async () => {
    const r1 = nextReq();
    const r2 = nextReq();
    const ws = await getWorkspace(auditWork);
    const base1 = requirementOf(ws, r1.requirementCode).version;
    const bump = await api("PUT", `/audits/${auditWork}/assessments`, {
      session: adminSession,
      body: { items: [{ requirementCode: r1.requirementCode, scoreLabel: "1", commentText: "bumped" }] },
    });
    expectOk(bump, "bump");
    const res = await api("PUT", `/audits/${auditWork}/assessments`, {
      session: adminSession,
      body: {
        items: [
          { requirementCode: r2.requirementCode, scoreLabel: "4", commentText: "should-not-land" },
          { requirementCode: r1.requirementCode, scoreLabel: "1", commentText: "stale", baseVersion: base1 },
        ],
      },
    });
    const after = await getWorkspace(auditWork);
    expectStatus(res, 409, "mixed stale write");
    if (requirementOf(after, r2.requirementCode).commentText === "should-not-land") fail("other item was written");
  });
  await check("D", "details baseVersion stale -> 409 with conflicts echoing fieldKey", async () => {
    const seed = await api("PUT", `/audits/${auditWork}/details`, {
      session: adminSession,
      body: { items: [{ fieldKey: detailKey2, responseText: "d0" }] },
    });
    expectOk(seed, "seed details");
    const base = (await getWorkspace(auditWork)).details.find((d) => d.field_key === detailKey2)?.version;
    if (!Number.isInteger(base)) fail(`details row version is ${JSON.stringify(base)}`);
    const first = await api("PUT", `/audits/${auditWork}/details`, {
      session: adminSession,
      body: { items: [{ fieldKey: detailKey2, responseText: "d1", baseVersion: base }] },
    });
    expectOk(first, "fresh base");
    if (first.json?.items?.[0]?.version !== Number(base) + 1) fail(`PUT returned ${describe(first)}`);
    const stale = await api("PUT", `/audits/${auditWork}/details`, {
      session: adminSession,
      body: { items: [{ fieldKey: detailKey2, responseText: "d2", baseVersion: base }] },
    });
    const row = (await getWorkspace(auditWork)).details.find((d) => d.field_key === detailKey2);
    expectStatus(stale, 409, "stale details");
    const conflicts = stale.json?.conflicts;
    if (!Array.isArray(conflicts) || conflicts[0]?.fieldKey !== detailKey2)
      fail(`conflicts: ${JSON.stringify(conflicts)}`);
    if (conflicts[0]?.currentVersion !== row?.version) fail(`conflict version: ${JSON.stringify(conflicts[0])}`);
    if (row?.response_text !== "d1") fail(`stored response is ${row?.response_text}`);
  });
  await check("D", "details baseVersion null conflicts with a row created meanwhile", async () => {
    const free = (await getWorkspace(auditWork)).details.find((d) => d.field_key !== detailKey && d.version == null);
    if (!free) return fail("no detail field without a stored row");
    const create = await api("PUT", `/audits/${auditWork}/details`, {
      session: adminSession,
      body: { items: [{ fieldKey: free.field_key, responseText: "n1", baseVersion: null }] },
    });
    expectOk(create, "create with null base");
    const again = await api("PUT", `/audits/${auditWork}/details`, {
      session: adminSession,
      body: { items: [{ fieldKey: free.field_key, responseText: "n2", baseVersion: null }] },
    });
    expectStatus(again, 409, "null base on an existing row");
  });
  await check("D", "conclusion baseVersion stale -> 409 with conflicts", async () => {
    const seed = await api("PUT", `/audits/${auditWork}/conclusion`, {
      session: adminSession,
      body: { conclusionText: "k0" },
    });
    expectOk(seed, "seed");
    const base = (await api("GET", `/audits/${auditWork}/conclusion`, { session: adminSession })).json?.version;
    if (!Number.isInteger(base)) fail(`conclusion version is ${JSON.stringify(base)}`);
    const first = await api("PUT", `/audits/${auditWork}/conclusion`, {
      session: adminSession,
      body: { conclusionText: "k1", baseVersion: base },
    });
    expectOk(first, "fresh base");
    if (first.json?.version !== base + 1) fail(`PUT returned ${describe(first)}`);
    const stale = await api("PUT", `/audits/${auditWork}/conclusion`, {
      session: adminSession,
      body: { conclusionText: "k2", baseVersion: base },
    });
    const now = await api("GET", `/audits/${auditWork}/conclusion`, { session: adminSession });
    expectStatus(stale, 409, "stale conclusion");
    const conflicts = stale.json?.conflicts;
    if (!Array.isArray(conflicts) || conflicts[0]?.currentVersion !== now.json?.version) {
      fail(`conflicts: ${JSON.stringify(conflicts)}`);
    }
    if (now.json?.conclusion_text !== "k1") fail(`stored conclusion is ${now.json?.conclusion_text}`);
  });
  await check("D", "omitting baseVersion keeps last-write-wins", async () => {
    const r = nextReq();
    for (const text of ["lww1", "lww2"]) {
      const res = await api("PUT", `/audits/${auditWork}/assessments`, {
        session: adminSession,
        body: { items: [{ requirementCode: r.requirementCode, scoreLabel: "1", commentText: text }] },
      });
      expectOk(res, `write ${text}`);
    }
    if (requirementOf(await getWorkspace(auditWork), r.requirementCode).commentText !== "lww2") fail("last write lost");
  });
  await check("D", "baseVersion outside 1..2^32-1 or not an integer -> 400", async () => {
    const r = reqs[0];
    for (const baseVersion of [0, -1, 1.5, "1", 4_294_967_296]) {
      const res = await api("PUT", `/audits/${auditWork}/assessments`, {
        session: adminSession,
        body: { items: [{ requirementCode: r.requirementCode, scoreLabel: "1", baseVersion }] },
      });
      expectStatus(res, 400, `baseVersion ${JSON.stringify(baseVersion)}`);
    }
  });
  await check("D", "batched assessments PUT over every requirement: versions, history and conflicts", async () => {
    const batchReqs = allRequirements(await getWorkspace(auditRace));
    const first = await api("PUT", `/audits/${auditRace}/assessments`, {
      session: adminSession,
      body: {
        items: batchReqs.map((r, i) => ({
          requirementCode: r.requirementCode,
          scoreLabel: String(i % 5),
          commentText: `batch-${i}`,
          baseVersion: r.version,
        })),
      },
    });
    expectOk(first, "batch write");
    const items: Array<{ requirementCode: string; version: number }> = first.json?.items ?? [];
    if (items.length !== batchReqs.length) fail(`items ${items.length} != ${batchReqs.length}`);
    const ws = await getWorkspace(auditRace);
    for (const [i, r] of batchReqs.entries()) {
      const stored = requirementOf(ws, r.requirementCode);
      if (stored.commentText !== `batch-${i}`) fail(`${r.requirementCode} comment is ${stored.commentText}`);
      const item = items.find((it) => it.requirementCode === r.requirementCode);
      if (item?.version !== stored.version) fail(`${r.requirementCode} returned ${item?.version} != ${stored.version}`);
    }
    // Two stale items among fresh ones: both reported, nothing written.
    const staleCodes = new Set([batchReqs[0].requirementCode, batchReqs[batchReqs.length - 1].requirementCode]);
    const second = await api("PUT", `/audits/${auditRace}/assessments`, {
      session: adminSession,
      body: {
        items: batchReqs.map((r) => ({
          requirementCode: r.requirementCode,
          scoreLabel: "1",
          commentText: "batch-second",
          baseVersion: staleCodes.has(r.requirementCode) ? r.version : requirementOf(ws, r.requirementCode).version,
        })),
      },
    });
    expectStatus(second, 409, "batch with stale items");
    const reported = new Set((second.json?.conflicts ?? []).map((c: { requirementCode: string }) => c.requirementCode));
    if (reported.size !== staleCodes.size || ![...staleCodes].every((code) => reported.has(code))) {
      fail(`conflicts: ${JSON.stringify(second.json?.conflicts)}`);
    }
    const unchanged = await getWorkspace(auditRace);
    if (allRequirements(unchanged).some((r) => r.commentText === "batch-second")) fail("a batch item was written");
  });

  await check("D", "20 concurrent PUTs on one requirement: 2xx|409, one value wins, history consistent", async () => {
    const r = nextReq();
    const seed = await api("PUT", `/audits/${auditWork}/assessments`, {
      session: adminSession,
      body: { items: [{ requirementCode: r.requirementCode, scoreLabel: "1", commentText: "race-seed" }] },
    });
    expectOk(seed, "seed");
    const before = (await historyOf(r.assessmentId)).events.filter((e) => e.event_type === "comment_changed").length;
    const values = Array.from({ length: 20 }, (_, i) => `race-${i}-${stamp}`);
    const responses = await Promise.all(
      values.map((commentText) =>
        api("PUT", `/audits/${auditWork}/assessments`, {
          session: adminSession,
          body: { items: [{ requirementCode: r.requirementCode, scoreLabel: "1", commentText }] },
        }),
      ),
    );
    const bad = responses.filter((res) => !(res.status === 200 || res.status === 409));
    if (bad.length) fail(`unexpected statuses: ${bad.map(describe).join(" ; ")}`);
    const okCount = responses.filter((res) => res.status === 200).length;
    const final = requirementOf(await getWorkspace(auditWork), r.requirementCode).commentText;
    if (!values.includes(String(final))) fail(`final value ${JSON.stringify(final)} was never sent`);
    const after = (await historyOf(r.assessmentId)).events.filter((e) => e.event_type === "comment_changed").length;
    if (after - before !== okCount) fail(`comment_changed events +${after - before} but ${okCount} writes succeeded`);
  });

  await check("D", "2 parallel PUT status completed: no 500, exactly one status event", async () => {
    const countEvents = async () =>
      (await getWorkspace(auditRace)).auditEvents.filter(
        (e) => e.event_type === "status_changed" && JSON.stringify(e.new_value_json).includes("completed"),
      ).length;
    const before = await countEvents();
    const responses = await Promise.all(
      [0, 1].map(() =>
        api("PUT", `/audits/${auditRace}/status`, { session: adminSession, body: { status: "completed" } }),
      ),
    );
    if (responses.some((res) => res.status >= 500)) fail(`5xx: ${responses.map(describe).join(" ; ")}`);
    const codes = responses.map((res) => res.status).sort();
    if (!(codes[0] === 200 && (codes[1] === 409 || codes[1] === 200))) fail(`statuses ${codes.join(",")}`);
    const after = await countEvents();
    if (after - before !== 1) fail(`status events +${after - before}`);
  });

  await check("D", "scope-targets 'updated' equals rows changed", async () => {
    const res = await api("PUT", `/audits/${auditWork}/scope-targets`, {
      session: adminSession,
      body: {
        items: [
          { processCode: processCodes[0], certGoalLevel: 2, scopeCode: "IN_SCOPE" },
          { processCode: processCodes[1], certGoalLevel: 4, scopeCode: "IN_SCOPE" },
        ],
      },
    });
    expectOk(res, "scope update");
    if (res.json?.updated !== 2) fail(`updated = ${res.json?.updated}`);
  });
  await check("D", "scope-targets with one unknown code -> whole request 400, nothing written", async () => {
    const res = await api("PUT", `/audits/${auditWork}/scope-targets`, {
      session: adminSession,
      body: {
        items: [
          { processCode: processCodes[2], certGoalLevel: 5, scopeCode: "IN_SCOPE" },
          { processCode: `NOPE-${stamp}`, certGoalLevel: 1, scopeCode: "IN_SCOPE" },
        ],
      },
    });
    const group = (await getWorkspace(auditWork)).groupedProcesses.find((g) => g.processCode === processCodes[2]);
    expectStatus(res, 400, "mixed scope update");
    if (Number(group?.certGoalLevel) === 5) fail("valid item was written despite the unknown code");
  });

  {
    let logoutSession = "";
    await check("D", "logged-out cookie: writes -> 401, refresh -> 401", async () => {
      logoutSession = await login(emailFor("a.logout"), USER_PASSWORD);
      const r = nextReq();
      const before = await api("PUT", `/audits/${auditWork}/assessments`, {
        session: logoutSession,
        body: { items: [{ requirementCode: r.requirementCode, scoreLabel: "1", commentText: "pre-logout" }] },
      });
      expectOk(before, "write before logout");
      const out = await api("POST", "/auth/logout", { session: logoutSession });
      expectOk(out, "logout");
      const write = await api("PUT", `/audits/${auditWork}/assessments`, {
        session: logoutSession,
        body: { items: [{ requirementCode: r.requirementCode, scoreLabel: "1", commentText: "post-logout" }] },
      });
      expectStatus(write, 401, "write after logout");
      const note = await api("POST", `/assessments/${r.assessmentId}/notes`, {
        session: logoutSession,
        body: { noteText: "post-logout" },
      });
      expectStatus(note, 401, "note after logout");
      const refresh = await api("POST", "/auth/refresh", { session: logoutSession });
      expectStatus(refresh, 401, "refresh after logout");
    });
    void logoutUserId;
  }

  await check("D", "session JWT carries authTime, unchanged by refresh, exp within authTime + max age", async () => {
    const before = jwtPayload(adminSession);
    const refresh = await api("POST", "/auth/refresh", { session: adminSession });
    expectOk(refresh, "refresh");
    const refreshed = sessionFrom(refresh.headers) || fail("refresh set no cookie");
    adminSession = refreshed;
    const after = jwtPayload(refreshed);
    if (typeof before.authTime !== "number") fail(`login token has no numeric authTime: ${JSON.stringify(before)}`);
    if (after.authTime !== before.authTime) fail(`authTime changed ${before.authTime} -> ${after.authTime}`);
    if (Number(after.exp) > Number(after.authTime) + SESSION_MAX_AGE_SEC)
      fail("refreshed exp beyond absolute lifetime");
  });

  // ================================================================ E. authentication / authorization
  const anyReq = allRequirements(await getWorkspace(auditProg))[0];
  const pdfForE = await api("POST", `/audits/${auditProg}/exports/pdf`, { session: adminSession });
  const exportIdForE = pdfForE.status === 201 ? Number(pdfForE.json.id) : 999_999;
  type Route = { method: string; path: string; body?: unknown };
  // Every authenticated route in docs/api-surface.md. Public by design: /health, /ready, /auth/login,
  // /openapi.json and /docs (public outside production). /auth/logout is idempotent and only clears a cookie.
  const routes: Route[] = [
    { method: "POST", path: "/auth/refresh" },
    { method: "GET", path: "/me" },
    { method: "GET", path: "/clients" },
    { method: "GET", path: "/clients?archived=1" },
    { method: "POST", path: "/clients", body: {} },
    { method: "PUT", path: `/clients/${orgA}`, body: {} },
    { method: "POST", path: `/clients/${orgA}/archive`, body: {} },
    { method: "POST", path: `/clients/${orgA}/restore`, body: {} },
    { method: "GET", path: "/roles" },
    { method: "GET", path: `/orgs/${orgA}/users` },
    { method: "POST", path: `/orgs/${orgA}/users`, body: {} },
    { method: "PUT", path: `/orgs/${orgA}/users/${userIds.A.viewer}/roles`, body: {} },
    { method: "PUT", path: `/orgs/${orgA}/users/${userIds.A.viewer}/password`, body: {} },
    { method: "PUT", path: "/me/password", body: {} },
    { method: "PUT", path: "/me/profile", body: {} },
    { method: "GET", path: `/orgs/${orgA}/audits` },
    { method: "GET", path: `/orgs/${orgA}/audits?archived=1` },
    { method: "POST", path: `/orgs/${orgA}/audits`, body: {} },
    { method: "PUT", path: `/audits/${auditProg}`, body: {} },
    { method: "POST", path: `/audits/${auditProg}/archive`, body: {} },
    { method: "POST", path: `/audits/${auditProg}/restore`, body: {} },
    { method: "PUT", path: `/audits/${auditProg}/status`, body: {} },
    { method: "GET", path: `/audits/${auditProg}/workspace` },
    { method: "PUT", path: `/audits/${auditProg}/scope-targets`, body: {} },
    { method: "PUT", path: `/audits/${auditProg}/assessments`, body: {} },
    { method: "POST", path: `/assessments/${anyReq.assessmentId}/notes`, body: {} },
    { method: "GET", path: `/assessments/${anyReq.assessmentId}/history` },
    { method: "POST", path: `/assessments/${anyReq.assessmentId}/archive`, body: {} },
    { method: "POST", path: `/assessments/${anyReq.assessmentId}/restore`, body: {} },
    { method: "GET", path: `/audits/${auditProg}/exports` },
    { method: "POST", path: `/audits/${auditProg}/exports/pdf`, body: {} },
    { method: "GET", path: `/audits/${auditProg}/exports/${exportIdForE}/download` },
    { method: "GET", path: `/audits/${auditProg}/exports/csv?report=all` },
    { method: "GET", path: `/orgs/${orgA}/exports/csv?report=trends` },
    { method: "GET", path: `/audits/${auditProg}/details` },
    { method: "PUT", path: `/audits/${auditProg}/details`, body: {} },
    { method: "GET", path: `/audits/${auditProg}/conclusion` },
    { method: "PUT", path: `/audits/${auditProg}/conclusion`, body: {} },
    { method: "GET", path: `/audits/${auditProg}/results/all` },
    { method: "GET", path: `/audits/${auditProg}/results/certification` },
    { method: "GET", path: `/audits/${auditProg}/results/gaps` },
    { method: "GET", path: `/orgs/${orgA}/trends` },
  ];

  const adminToken = tokenOf(adminSession);
  const [h64, p64, sig] = adminToken.split(".");
  const flipAt = Math.floor((sig?.length ?? 2) / 2);
  const flipped = `${sig?.slice(0, flipAt)}${sig?.[flipAt] === "A" ? "B" : "A"}${sig?.slice(flipAt + 1)}`;
  const adminClaims = JSON.parse(b64urlDecode(p64 ?? "")) as Record<string, unknown>;
  const forgedTokens: Array<[string, string]> = [
    ["tampered signature", cookieOf(`${h64}.${p64}.${flipped}`)],
    [
      "alg=none",
      cookieOf(
        `${b64urlEncode(JSON.stringify({ alg: "none", typ: "JWT" }))}.${b64urlEncode(
          JSON.stringify({ ...adminClaims, exp: Math.floor(Date.now() / 1000) + 900 }),
        )}.`,
      ),
    ],
    [
      "sub swapped, old signature",
      cookieOf(`${h64}.${b64urlEncode(JSON.stringify({ ...adminClaims, sub: String(userIds.A.viewer) }))}.${sig}`),
    ],
  ];

  for (const route of routes) {
    const label = `${route.method} ${route.path.replace(/\d+/g, ":id")}`;
    await check("E", `anonymous ${label} -> 401`, async () => {
      const res = await api(route.method, route.path, { body: route.body });
      expectStatus(res, 401, "anonymous");
    });
    for (const [what, cookie] of forgedTokens) {
      await check("E", `${what} ${label} -> 401`, async () => {
        const res = await api(route.method, route.path, { session: cookie, body: route.body });
        expectStatus(res, 401, what);
      });
    }
    if (route.method !== "GET") {
      await check("E", `missing x-audit-fitsm ${label} -> 403 with nosniff + CSP`, async () => {
        const res = await api(route.method, route.path, { session: adminSession, body: route.body, csrf: false });
        expectStatus(res, 403, "csrf");
        if (res.headers.get("x-content-type-options") !== "nosniff") fail("403 lacks x-content-type-options: nosniff");
        if (!res.headers.get("content-security-policy")) fail("403 lacks content-security-policy");
      });
    }
  }
  await check("E", "missing x-audit-fitsm POST /auth/login -> 403 with nosniff + CSP", async () => {
    const res = await api("POST", "/auth/login", { body: { email: adminEmail, password: "x" }, csrf: false });
    expectStatus(res, 403, "csrf login");
    if (res.headers.get("x-content-type-options") !== "nosniff") fail("403 lacks x-content-type-options: nosniff");
    if (!res.headers.get("content-security-policy")) fail("403 lacks content-security-policy");
  });
  await check("E", "deactivated/archived user's session -> 401", async () => {
    skip("no API endpoint deactivates or archives a user (users.is_active / archived_UTC are not reachable)");
  });

  // IDOR: org_admin of A against client B.
  const oaA = sessions.org_admin;
  const bUsersBefore = await api("GET", `/orgs/${orgB}/users`, { session: adminSession });
  const orgLevel = [403, 404];
  const idorCases: Array<[string, () => Promise<ApiResponse>, number[]]> = [
    ["GET /orgs/B/users", () => api("GET", `/orgs/${orgB}/users`, { session: oaA }), orgLevel],
    [
      "POST /orgs/B/users",
      () =>
        api("POST", `/orgs/${orgB}/users`, {
          session: oaA,
          body: { email: emailFor("idor.new"), password: USER_PASSWORD, displayName: "Adv idor", roles: ["viewer"] },
        }),
      orgLevel,
    ],
    [
      "PUT /orgs/B/users/:id/roles",
      () =>
        api("PUT", `/orgs/${orgB}/users/${userIds.B.viewer}/roles`, { session: oaA, body: { roles: ["org_admin"] } }),
      orgLevel,
    ],
    ["GET /orgs/B/audits", () => api("GET", `/orgs/${orgB}/audits`, { session: oaA }), orgLevel],
    ["GET /orgs/B/trends", () => api("GET", `/orgs/${orgB}/trends`, { session: oaA }), orgLevel],
    [
      "GET /orgs/B/exports/csv",
      () => api("GET", `/orgs/${orgB}/exports/csv?report=trends`, { session: oaA }),
      orgLevel,
    ],
    ["GET B workspace", () => api("GET", `/audits/${auditB}/workspace`, { session: oaA }), [404]],
    [
      "PUT B assessments",
      () =>
        api("PUT", `/audits/${auditB}/assessments`, {
          session: oaA,
          body: { items: [{ requirementCode: bReqCode, scoreLabel: "5", commentText: "idor" }] },
        }),
      [404],
    ],
    ["GET B assessment history", () => api("GET", `/assessments/${bAssessmentId}/history`, { session: oaA }), [404]],
    [
      "POST B assessment note",
      () => api("POST", `/assessments/${bAssessmentId}/notes`, { session: oaA, body: { noteText: "idor" } }),
      [404],
    ],
    ["POST B assessment archive", () => api("POST", `/assessments/${bAssessmentId}/archive`, { session: oaA }), [404]],
    ["GET B details", () => api("GET", `/audits/${auditB}/details`, { session: oaA }), [404]],
    ["GET B exports list", () => api("GET", `/audits/${auditB}/exports`, { session: oaA }), [404]],
    ["GET B exports csv", () => api("GET", `/audits/${auditB}/exports/csv?report=all`, { session: oaA }), [404]],
    ["POST B exports pdf", () => api("POST", `/audits/${auditB}/exports/pdf`, { session: oaA }), [404]],
    ["GET B results/all", () => api("GET", `/audits/${auditB}/results/all`, { session: oaA }), [404]],
    [
      "PUT B audit (edit)",
      () => api("PUT", `/audits/${auditB}`, { session: oaA, body: { name: `ADV idor ${stamp}` } }),
      [404],
    ],
    ["POST B audit archive", () => api("POST", `/audits/${auditB}/archive`, { session: oaA }), [404]],
    ["POST B audit restore", () => api("POST", `/audits/${auditB}/restore`, { session: oaA }), [404]],
    ["GET /orgs/B/audits?archived=1", () => api("GET", `/orgs/${orgB}/audits?archived=1`, { session: oaA }), [403]],
    ["PUT /clients/B (rename)", () => api("PUT", `/clients/${orgB}`, { session: oaA, body: { name: "idor" } }), [403]],
    ["POST /clients/B/archive", () => api("POST", `/clients/${orgB}/archive`, { session: oaA }), [403]],
    ["POST /clients/B/restore", () => api("POST", `/clients/${orgB}/restore`, { session: oaA }), [403]],
  ];
  for (const [name, call, expected] of idorCases) {
    await check("E", `IDOR org_admin(A) ${name} -> ${expected.join("|")}`, async () => {
      expectStatus(await call(), expected, name);
    });
  }
  await check("E", "IDOR left client B unchanged (users, roles, assessment)", async () => {
    const after = await api("GET", `/orgs/${orgB}/users`, { session: adminSession });
    if (JSON.stringify(after.json) !== JSON.stringify(bUsersBefore.json)) fail("client B user list/roles changed");
    const wsBAfter = await getWorkspace(auditB);
    const req = requirementOf(wsBAfter, bReqCode);
    if (req.commentText === "idor") fail("B assessment was written");
    if (wsBAfter.audit.name !== `ADV B audit ${stamp}`) fail(`B audit was renamed to ${wsBAfter.audit.name}`);
    const clients = await api("GET", "/clients", { session: adminSession });
    if (!clients.json.some((c: { id: number; name: string }) => c.id === orgB && c.name === `ADV B ${stamp}`)) {
      fail("client B was renamed or archived");
    }
  });

  await check("E", "takeover: org_admin(A) PUT roles on an unassigned user -> 404, not attached to A", async () => {
    const res = await api("PUT", `/orgs/${orgA}/users/${unassignedUserId}/roles`, {
      session: oaA,
      body: { roles: ["viewer"] },
    });
    const members = await api("GET", `/orgs/${orgA}/users`, { session: adminSession });
    const attached = (members.json as Array<{ id: number }>).some((u) => Number(u.id) === unassignedUserId);
    expectStatus(res, 404, "unassigned user");
    if (attached) fail("unassigned user became a member of A");
  });
  await check("E", "takeover: org_admin(A) PUT roles on the system admin -> 403|404, unchanged", async () => {
    const before = await api("GET", "/me", { session: adminSession });
    const res = await api("PUT", `/orgs/${orgA}/users/${adminId}/roles`, { session: oaA, body: { roles: ["viewer"] } });
    const after = await api("GET", "/me", { session: adminSession });
    expectStatus(res, [403, 404], "system admin");
    if (JSON.stringify(after.json?.orgRoles) !== JSON.stringify(before.json?.orgRoles))
      fail("system admin roles changed");
  });

  // ---------------------------------------------------------------- own display name
  await check(
    "A",
    "PUT /me/profile: CSRF 403, anonymous 401, bad names 400, success shows in /me, then restored",
    async () => {
      const session = sessions.viewer;
      const before = await api("GET", "/me", { session });
      expectOk(before, "me before");
      const original = String(before.json?.name);
      const put = (body: unknown, opts: { csrf?: boolean; session?: string | null } = {}) =>
        api("PUT", "/me/profile", {
          body,
          csrf: opts.csrf,
          session: opts.session === null ? undefined : (opts.session ?? session),
        });
      expectStatus(await put({ displayName: "Adv Profile" }, { csrf: false }), 403, "no CSRF");
      expectStatus(await put({ displayName: "Adv Profile" }, { session: null }), 401, "no session");
      for (const [label, body] of [
        ["too short", { displayName: "a" }],
        ["too long", { displayName: "x".repeat(192) }],
        ["whitespace only", { displayName: "   " }],
        ["one astral character", { displayName: "\u{1F512}" }],
        ["number", { displayName: 12345 }],
        ["null", { displayName: null }],
        ["missing", {}],
      ] as const) {
        expectStatus(await put(body), 400, label);
      }
      expectOk(await api("GET", "/me", { session }), "me after rejected names");
      if ((await api("GET", "/me", { session })).json?.name !== original) fail("a rejected name changed /me");

      try {
        const changed = await put({ displayName: "  Adv Renamed \u{1F512}  ", role: "system_admin", extra: 1 });
        expectOk(changed, "rename");
        if (changed.json?.displayName !== "Adv Renamed \u{1F512}") fail(`rename body: ${describe(changed)}`);
        const after = await api("GET", "/me", { session });
        if (after.json?.name !== "Adv Renamed \u{1F512}") fail(`/me name after rename: ${describe(after)}`);
        if (JSON.stringify(after.json?.orgRoles) !== JSON.stringify(before.json?.orgRoles))
          fail("extra keys changed roles");
        expectOk(await put({ displayName: "Adv Renamed \u{1F512}" }), "unchanged name");

        const astral100 = "\u{1F512}".repeat(100);
        const long = await put({ displayName: astral100 });
        expectOk(long, "100 astral characters (200 UTF-16 units)");
        if ((await api("GET", "/me", { session })).json?.name !== astral100) fail("100 astral characters not stored");
        expectStatus(await put({ displayName: "\u{1F512}".repeat(192) }), 400, "192 astral characters");
      } finally {
        const restored = await put({ displayName: original });
        if (restored.status !== 200) fail(`could not restore the original name: ${describe(restored)}`);
        if ((await api("GET", "/me", { session })).json?.name !== original) fail("original name not restored");
      }
    },
  );

  // ---------------------------------------------------------------- password change and admin reset
  // Login budget: the per-IP login bucket (30 per 15 min, every attempt counts) is shared with the readiness check
  // and the integration suite, so this block signs in only 4 times; the reset target reuses an existing session.
  const NEW_PASSWORD = "Adv-Changed-456!";
  const pwSelfEmail = emailFor("a.pwself");
  let pwSelfSession = "";
  await check("A", "PUT /me/password with a 7-character or 4-astral-character newPassword -> 400", async () => {
    for (const newPassword of ["1234567", "\u{1F512}".repeat(4)]) {
      const res = await api("PUT", "/me/password", {
        session: adminSession,
        body: { currentPassword: adminPassword, newPassword },
      });
      expectStatus(res, 400, `newPassword ${JSON.stringify(newPassword)}`);
    }
  });
  await check("A", "PUT /me/password with newPassword equal to currentPassword -> 400", async () => {
    const res = await api("PUT", "/me/password", {
      session: adminSession,
      body: { currentPassword: adminPassword, newPassword: adminPassword },
    });
    expectStatus(res, 400, "same password");
  });

  await check(
    "E",
    "password change: wrong current password -> 400, other sessions revoked, old password refused",
    async () => {
      const userId = await createUser(orgA, "a.pwself", ["auditor"]);
      const kept = await login(pwSelfEmail, USER_PASSWORD);
      const other = await login(pwSelfEmail, USER_PASSWORD);

      const wrong = await api("PUT", "/me/password", {
        session: kept,
        body: { currentPassword: "not-the-password", newPassword: NEW_PASSWORD },
      });
      expectStatus(wrong, 400, "wrong current password");
      if (wrong.json?.error !== "Current password is incorrect")
        fail(`wrong current password body: ${describe(wrong)}`);
      expectOk(await api("GET", "/me", { session: other }), "other session still valid after a failed change");

      const noCsrf = await api("PUT", "/me/password", {
        session: kept,
        body: { currentPassword: USER_PASSWORD, newPassword: NEW_PASSWORD },
        csrf: false,
      });
      expectStatus(noCsrf, 403, "missing CSRF header");
      const anonymous = await api("PUT", "/me/password", {
        body: { currentPassword: USER_PASSWORD, newPassword: NEW_PASSWORD },
      });
      expectStatus(anonymous, 401, "unauthenticated");

      const changed = await api("PUT", "/me/password", {
        session: kept,
        body: { currentPassword: USER_PASSWORD, newPassword: NEW_PASSWORD },
      });
      expectOk(changed, "change password");
      if (changed.json?.sessionKept !== true) fail(`sessionKept: ${describe(changed)}`);
      const renewed = sessionFrom(changed.headers) || fail("change set no new session cookie");
      const meRenewed = await api("GET", "/me", { session: renewed });
      expectOk(meRenewed, "renewed session");
      if (Number(meRenewed.json?.sub) !== userId) fail("renewed session is for another user");
      if (typeof meRenewed.json?.passwordChangedAt !== "string") fail("passwordChangedAt not set");
      if (jwtPayload(renewed).authTime !== jwtPayload(kept).authTime) fail("renewed session got a new authTime");
      expectStatus(await api("GET", "/me", { session: other }), 401, "other session after the change");
      expectStatus(await api("GET", "/me", { session: kept }), 401, "pre-change cookie of the same session");

      const oldLogin = await api("POST", "/auth/login", { body: { email: pwSelfEmail, password: USER_PASSWORD } });
      expectStatus(oldLogin, 401, "login with the old password");

      // The new password is the current one now (checked without spending another login).
      const back = await api("PUT", "/me/password", {
        session: renewed,
        body: { currentPassword: NEW_PASSWORD, newPassword: `${NEW_PASSWORD}x` },
      });
      expectOk(back, "change again with the new password as current");
      pwSelfSession = sessionFrom(back.headers) || fail("second change set no session cookie");
    },
  );

  // Admin reset. The target of the successful reset is lead_auditor(A), whose session is not used after this.
  const movedUserId = await createUser(orgA, "a.moved", ["viewer"]);
  expectOk(
    await api("PUT", `/orgs/${orgA}/users/${movedUserId}/roles`, { session: adminSession, body: { roles: [] } }),
    "archive a.moved in A",
  );
  expectOk(
    await api("PUT", `/orgs/${orgB}/users/${movedUserId}/roles`, {
      session: adminSession,
      body: { roles: ["viewer"] },
    }),
    "attach a.moved to B",
  );
  // Only an archived membership in A, no active role anywhere.
  const archivedOnlyUserId = await createUser(orgA, "a.archivedonly", ["viewer"]);
  expectOk(
    await api("PUT", `/orgs/${orgA}/users/${archivedOnlyUserId}/roles`, { session: adminSession, body: { roles: [] } }),
    "archive a.archivedonly in A",
  );
  const resetCases: Array<[string, () => Promise<ApiResponse>, number[]]> = [
    [
      "org_admin(A) resets a user whose only A membership is archived",
      () =>
        api("PUT", `/orgs/${orgA}/users/${archivedOnlyUserId}/password`, {
          session: oaA,
          body: { newPassword: NEW_PASSWORD },
        }),
      [403],
    ],
    [
      "viewer(A) resets auditor(A)",
      () =>
        api("PUT", `/orgs/${orgA}/users/${userIds.A.auditor}/password`, {
          session: sessions.viewer,
          body: { newPassword: NEW_PASSWORD },
        }),
      [403],
    ],
    [
      "org_admin(A) resets the system admin",
      () =>
        api("PUT", `/orgs/${orgA}/users/${adminId}/password`, { session: oaA, body: { newPassword: NEW_PASSWORD } }),
      [403, 404],
    ],
    [
      "org_admin(A) resets a former A member now active in B",
      () =>
        api("PUT", `/orgs/${orgA}/users/${movedUserId}/password`, {
          session: oaA,
          body: { newPassword: NEW_PASSWORD },
        }),
      [403],
    ],
    [
      "org_admin(A) resets viewer(B) through org B",
      () =>
        api("PUT", `/orgs/${orgB}/users/${userIds.B.viewer}/password`, {
          session: oaA,
          body: { newPassword: NEW_PASSWORD },
        }),
      [403],
    ],
    [
      "org_admin(A) resets viewer(B) through org A",
      () =>
        api("PUT", `/orgs/${orgA}/users/${userIds.B.viewer}/password`, {
          session: oaA,
          body: { newPassword: NEW_PASSWORD },
        }),
      [404],
    ],
    [
      "org_admin(A) resets their own password",
      () =>
        api("PUT", `/orgs/${orgA}/users/${userIds.A.org_admin}/password`, {
          session: oaA,
          body: { newPassword: NEW_PASSWORD },
        }),
      [403],
    ],
    [
      "system admin resets their own password",
      () =>
        api("PUT", `/orgs/${orgA}/users/${adminId}/password`, {
          session: adminSession,
          body: { newPassword: NEW_PASSWORD },
        }),
      [403],
    ],
    [
      "system admin resets in a missing org",
      () =>
        api("PUT", `/orgs/999999999/users/${userIds.A.auditor}/password`, {
          session: adminSession,
          body: { newPassword: NEW_PASSWORD },
        }),
      [404],
    ],
    [
      "system admin resets a missing user",
      () =>
        api("PUT", `/orgs/${orgA}/users/999999999/password`, {
          session: adminSession,
          body: { newPassword: NEW_PASSWORD },
        }),
      [404],
    ],
    [
      "org_admin(A) resets with a 7-character password",
      () =>
        api("PUT", `/orgs/${orgA}/users/${userIds.A.auditor}/password`, {
          session: oaA,
          body: { newPassword: "1234567" },
        }),
      [400],
    ],
  ];
  for (const [name, call, expected] of resetCases) {
    await check("E", `password reset: ${name} -> ${expected.join("|")}`, async () => {
      expectStatus(await call(), expected, name);
    });
  }
  await check(
    "E",
    "password reset: every org_admin denial answers the same 403 body, whatever the reason",
    async () => {
      const targets = [adminId, movedUserId, archivedOnlyUserId, userIds.A.org_admin];
      const bodies = new Set<string>();
      for (const target of targets) {
        const res = await api("PUT", `/orgs/${orgA}/users/${target}/password`, {
          session: oaA,
          body: { newPassword: NEW_PASSWORD },
        });
        // The system admin may hold no membership in A (then 404, like any user outside the org).
        if (target === adminId && res.status === 404) continue;
        expectStatus(res, 403, `target ${target}`);
        bodies.add(JSON.stringify(res.json));
      }
      const viaB = await api("PUT", `/orgs/${orgB}/users/${userIds.B.viewer}/password`, {
        session: oaA,
        body: { newPassword: NEW_PASSWORD },
      });
      expectStatus(viaB, 403, "not org_admin of B");
      bodies.add(JSON.stringify(viaB.json));
      if (bodies.size !== 1) fail(`403 bodies differ: ${[...bodies].join(" | ")}`);
    },
  );
  await check("E", "password reset: a system admin may reset a user with only an archived membership", async () => {
    const res = await api("PUT", `/orgs/${orgA}/users/${archivedOnlyUserId}/password`, {
      session: adminSession,
      body: { newPassword: NEW_PASSWORD },
    });
    expectOk(res, "system admin reset of a.archivedonly");
  });
  await check(
    "E",
    "password reset denials left the sessions of auditor(A), org_admin(A) and the system admin valid",
    async () => {
      expectOk(await api("GET", "/me", { session: sessions.auditor }), "auditor(A) session");
      expectOk(await api("GET", "/me", { session: sessions.org_admin }), "org_admin(A) session");
      expectOk(await api("GET", "/me", { session: adminSession }), "system admin session");
    },
  );
  await check(
    "E",
    "password reset: org_admin(A) sets a 600-emoji password on lead_auditor(A) -> 200, sessions revoked, login works",
    async () => {
      const list = await api("GET", `/orgs/${orgA}/users`, { session: oaA });
      expectOk(list, "list A users");
      const flags = new Map(
        (list.json as Array<{ id: number; can_reset_password: boolean }>).map((u) => [
          Number(u.id),
          u.can_reset_password,
        ]),
      );
      if (flags.get(userIds.A.lead_auditor) !== true) fail("can_reset_password false for lead_auditor(A)");
      if (flags.get(userIds.A.org_admin) !== false) fail("can_reset_password true for the caller itself");
      if (flags.get(movedUserId) !== false) fail("can_reset_password true for a user active in B");
      if (flags.get(archivedOnlyUserId) !== false) fail("can_reset_password true for an archived-only member");

      expectOk(await api("GET", "/me", { session: sessions.lead_auditor }), "target session before the reset");
      // 600 astral characters: 600 code points but 1200 UTF-16 units. Login measures length the same way as every
      // path that sets a password, so this password must sign in.
      const emojiPassword = "\u{1F511}".repeat(600);
      const res = await api("PUT", `/orgs/${orgA}/users/${userIds.A.lead_auditor}/password`, {
        session: oaA,
        body: { newPassword: emojiPassword },
      });
      expectOk(res, "reset");
      if (Number(res.json?.userId) !== userIds.A.lead_auditor) fail(`reset body: ${describe(res)}`);
      expectStatus(await api("GET", "/me", { session: sessions.lead_auditor }), 401, "target session after the reset");
      expectOk(await api("GET", "/me", { session: oaA }), "the resetting admin keeps their session");
      // The reset ended the old session; keep the new one so later checks still act as lead_auditor.
      sessions.lead_auditor = await login(emailFor("a.lead_auditor"), emojiPassword);
    },
  );

  await check("E", "email enumeration: conflicts look identical (B member, case variant, system admin)", async () => {
    const attempt = (email: string) =>
      api("POST", `/orgs/${orgA}/users`, {
        session: oaA,
        body: { email, password: USER_PASSWORD, displayName: "Adv enum", roles: ["viewer"] },
      });
    const bMember = await attempt(emailFor("b.auditor"));
    const caseVariant = await attempt(emailFor("b.auditor").toUpperCase());
    const sysAdmin = await attempt(adminEmail);
    const shape = (res: ApiResponse) => `${res.status} ${JSON.stringify(res.json?.error ?? null)}`;
    const shapes = [shape(bMember), shape(caseVariant), shape(sysAdmin)];
    if (new Set(shapes).size !== 1) fail(`responses differ: ${shapes.join(" | ")}`);
    if (bMember.status < 400) fail(`conflict was accepted: ${shapes[0]}`);
  });

  const cacheTargets: Array<[string, string]> = [
    ["/me", "/me"],
    ["/clients", "/clients"],
    ["/roles", "/roles"],
    ["/orgs/:id/users", `/orgs/${orgA}/users`],
    ["/orgs/:id/audits", `/orgs/${orgA}/audits`],
    ["workspace", `/audits/${auditProg}/workspace`],
    ["details", `/audits/${auditProg}/details`],
    ["conclusion", `/audits/${auditProg}/conclusion`],
    ["history", `/assessments/${anyReq.assessmentId}/history`],
    ["results/all", `/audits/${auditProg}/results/all`],
    ["trends", `/orgs/${orgA}/trends`],
    ["exports list", `/audits/${auditProg}/exports`],
    ["audit csv", `/audits/${auditProg}/exports/csv?report=all`],
    ["org csv", `/orgs/${orgA}/exports/csv?report=trends`],
    ["pdf download", `/audits/${auditProg}/exports/${exportIdForE}/download`],
  ];
  for (const [name, path] of cacheTargets) {
    await check("E", `cache-control no-store on authenticated ${name}`, async () => {
      const res = await api("GET", path, { session: adminSession });
      expectOk(res, name);
      const cc = res.headers.get("cache-control") ?? "";
      if (!cc.includes("no-store")) fail(`cache-control is ${JSON.stringify(cc)}`);
    });
  }
  await check("E", "cache-control no-store on POST pdf export response", async () => {
    if (pdfForE.status !== 201) fail(`pdf export failed: ${describe(pdfForE)}`);
    const cc = pdfForE.headers.get("cache-control") ?? "";
    if (!cc.includes("no-store")) fail(`cache-control is ${JSON.stringify(cc)}`);
  });

  // ================================================================ audit and client edit / archive / restore
  // Edit, archive and restore of an audit need lead_auditor (the roles that may change status); clients are system
  // admin only. Writes to an archived audit, or to any audit of an archived client, answer 404.
  const auditEdit = await createAudit(orgA, `ADV edit ${stamp}`);
  const auditEditOther = await createAudit(orgA, `ADV edit other ${stamp}`);
  const auditArch = await createAudit(orgA, `ADV archive ${stamp}`);
  await setStatus(auditArch, "in_progress");
  const archReq = allRequirements(await getWorkspace(auditArch))[0];
  const eventTypes = async (auditId: number): Promise<string[]> =>
    (await getWorkspace(auditId)).auditEvents.map((e) => e.event_type);

  for (const role of ["viewer", "auditor"] as const) {
    await check("B", `${role} PUT /audits/:id (edit) -> 403`, async () => {
      const res = await api("PUT", `/audits/${auditEdit}`, { session: sessions[role], body: { name: `x ${stamp}` } });
      expectStatus(res, 403, "edit");
    });
    await check("B", `${role} POST /audits/:id/archive -> 403`, async () => {
      expectStatus(await api("POST", `/audits/${auditEdit}/archive`, { session: sessions[role] }), 403, "archive");
    });
    await check("B", `${role} GET /orgs/:id/audits?archived=1 -> 403`, async () => {
      expectStatus(await api("GET", `/orgs/${orgA}/audits?archived=1`, { session: sessions[role] }), 403, "list");
    });
    await check("B", `${role} PUT /clients/:id, archive, restore, list archived -> 403`, async () => {
      const session = sessions[role];
      expectStatus(await api("PUT", `/clients/${orgA}`, { session, body: { name: `x ${stamp}` } }), 403, "rename");
      expectStatus(await api("POST", `/clients/${orgA}/archive`, { session }), 403, "archive");
      expectStatus(await api("POST", `/clients/${orgA}/restore`, { session }), 403, "restore");
      expectStatus(await api("GET", "/clients?archived=1", { session }), 403, "list archived");
    });
  }
  for (const role of ["lead_auditor", "org_admin"] as const) {
    await check("B", `${role} PUT /clients/:id (own client), archive, restore -> 403 (system admin only)`, async () => {
      const session = sessions[role];
      expectStatus(await api("PUT", `/clients/${orgA}`, { session, body: { name: `x ${stamp}` } }), 403, "rename");
      expectStatus(await api("POST", `/clients/${orgA}/archive`, { session }), 403, "archive");
      expectStatus(await api("POST", `/clients/${orgA}/restore`, { session }), 403, "restore");
      expectStatus(await api("GET", "/clients?archived=1", { session }), 403, "list archived");
    });
  }

  await check("B", "lead_auditor edits name and date -> 200, stored and logged", async () => {
    const res = await api("PUT", `/audits/${auditEdit}`, {
      session: sessions.lead_auditor,
      body: { name: `  ADV edited ${stamp}  `, auditDate: "2026-07-01" },
    });
    expectOk(res, "edit");
    if (res.json?.name !== `ADV edited ${stamp}` || res.json?.auditDate !== "2026-07-01") {
      fail(`response ${describe(res)}`);
    }
    const ws = await getWorkspace(auditEdit);
    if (ws.audit.name !== `ADV edited ${stamp}`) fail(`stored name ${ws.audit.name}`);
    if (!String(ws.audit.audit_date_UTC).startsWith("2026-07-01")) fail(`stored date ${ws.audit.audit_date_UTC}`);
    if (!ws.auditEvents.some((e) => e.event_type === "audit_updated")) fail("no audit_updated event");
  });
  await check("B", "org_admin edits only the date -> 200, name kept", async () => {
    const res = await api("PUT", `/audits/${auditEdit}`, {
      session: sessions.org_admin,
      body: { auditDate: "2026-07-02" },
    });
    expectOk(res, "edit date");
    if (res.json?.name !== `ADV edited ${stamp}`) fail(`name changed: ${describe(res)}`);
  });
  await check("A", "edit with no field, a bad date or a 256-char name -> 400", async () => {
    const bodies: unknown[] = [{}, { auditDate: "2026-02-30" }, { name: "x".repeat(256) }, { name: " " }];
    for (const body of bodies) {
      const res = await api("PUT", `/audits/${auditEdit}`, { session: adminSession, body });
      expectNoLeak(res, "edit");
      expectStatus(res, 400, `edit ${JSON.stringify(body).slice(0, 40)}`);
    }
  });
  await check("D", "rename onto another active audit's name -> 409, nothing changed", async () => {
    const res = await api("PUT", `/audits/${auditEdit}`, {
      session: sessions.lead_auditor,
      body: { name: `ADV edit other ${stamp}`, auditDate: "2026-08-08" },
    });
    expectStatus(res, 409, "duplicate rename");
    if ((await getWorkspace(auditEditOther)).audit.name !== `ADV edit other ${stamp}`) fail("other audit changed");
    const ws = await getWorkspace(auditEdit);
    if (ws.audit.name !== `ADV edited ${stamp}` || !String(ws.audit.audit_date_UTC).startsWith("2026-07-02")) {
      fail(`audit changed to ${ws.audit.name} ${ws.audit.audit_date_UTC}`);
    }
  });
  await check(
    "D",
    "completed audit: auditor edit -> 403, lead_auditor edit -> 200 (lead roles may write)",
    async () => {
      expectStatus(
        await api("PUT", `/audits/${auditDone}`, { session: sessions.auditor, body: { auditDate: "2026-06-16" } }),
        403,
        "auditor on completed",
      );
      const lead = await api("PUT", `/audits/${auditDone}`, {
        session: sessions.lead_auditor,
        body: { auditDate: "2026-06-16" },
      });
      expectOk(lead, "lead on completed");
      const back = await api("PUT", `/audits/${auditDone}`, {
        session: sessions.lead_auditor,
        body: { auditDate: "2026-06-15" },
      });
      expectOk(back, "lead revert");
      if ((await getWorkspace(auditDone)).audit.status !== "completed") fail("edit changed the status");
    },
  );
  await check("E", "outsider (client B) edit / archive / restore an audit of A -> 404", async () => {
    const session = sessions.outsider;
    expectStatus(await api("PUT", `/audits/${auditEdit}`, { session, body: { name: `x ${stamp}` } }), 404, "edit");
    expectStatus(await api("POST", `/audits/${auditEdit}/archive`, { session }), 404, "archive");
    expectStatus(await api("POST", `/audits/${auditEdit}/restore`, { session }), 404, "restore");
  });

  let archivedOk = false;
  await check("D", "lead_auditor archives an audit -> 200, gone from list, reads and exports", async () => {
    const res = await api("POST", `/audits/${auditArch}/archive`, { session: sessions.lead_auditor });
    expectOk(res, "archive");
    archivedOk = true;
    const list = await api("GET", `/orgs/${orgA}/audits`, { session: sessions.viewer });
    if (list.json.some((a: { id: number }) => a.id === auditArch)) fail("archived audit still listed");
    const archivedList = await api("GET", `/orgs/${orgA}/audits?archived=1`, { session: sessions.lead_auditor });
    expectOk(archivedList, "archived list");
    const row = archivedList.json.find((a: { id: number }) => a.id === auditArch);
    if (!row?.archived_UTC) fail("archived audit missing from archived=1 list");
    if (archivedList.json.some((a: { archived_UTC: string | null }) => !a.archived_UTC)) fail("active audit listed");
    for (const path of [
      `/audits/${auditArch}/workspace`,
      `/audits/${auditArch}/details`,
      `/audits/${auditArch}/conclusion`,
      `/audits/${auditArch}/results/all`,
      `/audits/${auditArch}/exports`,
      `/audits/${auditArch}/exports/csv?report=all`,
      `/assessments/${archReq.assessmentId}/history`,
    ]) {
      expectStatus(await api("GET", path, { session: adminSession }), 404, path.replace(/\d+/g, ":id"));
    }
  });
  await check("A", "GET /orgs/:id/audits?archived=yes and /clients?archived=2 -> 400", async () => {
    expectStatus(await api("GET", `/orgs/${orgA}/audits?archived=yes`, { session: adminSession }), 400, "audits");
    expectStatus(await api("GET", "/clients?archived=2", { session: adminSession }), 400, "clients");
  });

  const writesTo = (
    auditId: number,
    assessmentId: number,
    reqCode: string,
  ): Array<[string, () => Promise<ApiResponse>]> => [
    [
      "PUT /audits/:id",
      () => api("PUT", `/audits/${auditId}`, { session: adminSession, body: { name: `w ${stamp}` } }),
    ],
    ["POST archive", () => api("POST", `/audits/${auditId}/archive`, { session: adminSession })],
    [
      "PUT status",
      () => api("PUT", `/audits/${auditId}/status`, { session: adminSession, body: { status: "completed" } }),
    ],
    [
      "PUT assessments",
      () =>
        api("PUT", `/audits/${auditId}/assessments`, {
          session: adminSession,
          body: { items: [{ requirementCode: reqCode, scoreLabel: "1", commentText: "archived write" }] },
        }),
    ],
    [
      "PUT scope-targets",
      () =>
        api("PUT", `/audits/${auditId}/scope-targets`, {
          session: adminSession,
          body: { items: [{ processCode: processCodes[0], certGoalLevel: 2, scopeCode: "IN_SCOPE" }] },
        }),
    ],
    [
      "PUT details",
      () =>
        api("PUT", `/audits/${auditId}/details`, {
          session: adminSession,
          body: { items: [{ fieldKey: detailKey, responseText: "archived write" }] },
        }),
    ],
    [
      "PUT conclusion",
      () => api("PUT", `/audits/${auditId}/conclusion`, { session: adminSession, body: { conclusionText: "x" } }),
    ],
    [
      "POST note",
      () => api("POST", `/assessments/${assessmentId}/notes`, { session: adminSession, body: { noteText: "x" } }),
    ],
    ["POST assessment archive", () => api("POST", `/assessments/${assessmentId}/archive`, { session: adminSession })],
    ["POST assessment restore", () => api("POST", `/assessments/${assessmentId}/restore`, { session: adminSession })],
    ["POST pdf export", () => api("POST", `/audits/${auditId}/exports/pdf`, { session: adminSession })],
  ];
  for (const [name, call] of writesTo(auditArch, archReq.assessmentId, archReq.requirementCode)) {
    await check("D", `write to an archived audit: ${name} -> 404`, async () => {
      if (!archivedOk) fail("the archive case failed");
      const res = await call();
      expectNoLeak(res, name);
      expectStatus(res, 404, name);
    });
  }

  await check("B", "auditor restore of an archived audit -> 403; viewer of B -> 404", async () => {
    expectStatus(await api("POST", `/audits/${auditArch}/restore`, { session: sessions.auditor }), 403, "auditor");
    expectStatus(await api("POST", `/audits/${auditArch}/restore`, { session: sessions.outsider }), 404, "outsider");
  });
  await check("D", "restore onto a name now used by an active audit -> 409, then restore round-trip", async () => {
    if (!archivedOk) fail("the archive case failed");
    const clash = await createAudit(orgA, `ADV archive ${stamp}`);
    expectStatus(
      await api("POST", `/audits/${auditArch}/restore`, { session: sessions.lead_auditor }),
      409,
      "restore onto clash",
    );
    expectOk(await api("POST", `/audits/${clash}/archive`, { session: sessions.lead_auditor }), "archive clash");
    expectOk(await api("POST", `/audits/${auditArch}/restore`, { session: sessions.org_admin }), "restore");
    const ws = await getWorkspace(auditArch);
    if (ws.audit.status !== "in_progress") fail(`restored with status ${ws.audit.status}`);
    const r = requirementOf(ws, archReq.requirementCode);
    if (r.commentText === "archived write") fail("a write to the archived audit was stored");
    const types = await eventTypes(auditArch);
    if (!types.includes("audit_archived") || !types.includes("audit_restored")) fail(`events ${types.join(",")}`);
    expectStatus(
      await api("POST", `/audits/${auditArch}/restore`, { session: sessions.lead_auditor }),
      409,
      "restore of an active audit",
    );
  });

  // ================================================================ copy an audit from a previous one
  // POST /orgs/:orgId/audits with copyFromAuditId needs lead_auditor in the org; the source must be an audit of the
  // same client (it may be completed or archived). Any other source ID answers 404 with the same body.
  type CopyGroup = Group & { customGoalLevel: number | null; scopeCode: string };
  /** The parts of a workspace a copy carries over (and that must stay unchanged on the source). */
  const copySnapshot = (ws: Workspace) => ({
    scope: (ws.groupedProcesses as CopyGroup[]).map((g) => [
      g.processCode,
      g.certGoalLevel,
      g.customGoalLevel,
      g.scopeCode,
    ]),
    assessments: allRequirements(ws).map((r) => [r.requirementCode, r.scoreLabel, r.commentText, r.evidenceText]),
    details: ws.details.map((d) => [d.field_key, d.response_text, d.note_text]),
  });
  const sourceState = async (auditId: number) => {
    const ws = await getWorkspace(auditId);
    return JSON.stringify({
      audit: [ws.audit.name, ws.audit.status, ws.audit.audit_date_UTC],
      ...copySnapshot(ws),
      versions: [allRequirements(ws).map((r) => r.version), ws.details.map((d) => d.version ?? null)],
      conclusion: [ws.conclusion.conclusion_text, ws.conclusion.version ?? null],
    });
  };
  const copyAudit = (orgId: number, body: Record<string, unknown>, session = sessions.lead_auditor, csrf = true) =>
    api("POST", `/orgs/${orgId}/audits`, { session, body: { auditDate: "2027-06-15", ...body }, csrf });

  const copySrc = await createAudit(orgA, `ADV copy source ${stamp}`);
  // The scored requirements sit outside the process that is set out of scope.
  const copyProcess = processCodes[processCodes.length - 1];
  const copySrcReqs = (await getWorkspace(copySrc)).groupedProcesses
    .filter((g) => g.processCode !== copyProcess)
    .flatMap((g) => g.requirements);
  const [cReq1, cReq2, cReq3] = copySrcReqs;
  let copySeeded = false;
  await check("D", "copy: seed the source (scope, scores, texts, details, conclusion, completed)", async () => {
    expectOk(
      await api("PUT", `/audits/${copySrc}/scope-targets`, {
        session: adminSession,
        body: {
          items: [{ processCode: copyProcess, certGoalLevel: 2, customGoalLevel: 4, scopeCode: "OUT_OF_SCOPE" }],
        },
      }),
      "scope",
    );
    await setStatus(copySrc, "in_progress");
    expectOk(
      await api("PUT", `/audits/${copySrc}/assessments`, {
        session: adminSession,
        body: {
          items: [
            { requirementCode: cReq1.requirementCode, scoreLabel: "2", commentText: "src c1", evidenceText: "src e1" },
            { requirementCode: cReq2.requirementCode, scoreLabel: "3", commentText: "src c2", evidenceText: null },
            { requirementCode: cReq3.requirementCode, scoreLabel: "1", commentText: "src archived" },
          ],
        },
      }),
      "assessments",
    );
    expectOk(
      await api("POST", `/assessments/${cReq3.assessmentId}/archive`, { session: adminSession }),
      "archive one assessment",
    );
    expectOk(
      await api("PUT", `/audits/${copySrc}/details`, {
        session: adminSession,
        body: { items: [{ fieldKey: detailKey, responseText: "src response", noteText: "src note" }] },
      }),
      "details",
    );
    expectOk(
      await api("PUT", `/audits/${copySrc}/conclusion`, { session: adminSession, body: { conclusionText: "src end" } }),
      "conclusion",
    );
    await setStatus(copySrc, "completed");
    copySeeded = true;
  });

  for (const role of ["viewer", "auditor"] as const) {
    await check("B", `${role} copy of an audit of its own client -> 403`, async () => {
      const res = await copyAudit(
        orgA,
        { name: `ADV copy ${role} ${stamp}`, copyFromAuditId: copySrc },
        sessions[role],
      );
      expectStatus(res, 403, "copy");
    });
  }
  await check("E", "copy source in another client, or missing -> 404 with the same body (no oracle)", async () => {
    // Org admin of B copying A's audit into B, and a system admin doing the same.
    const cross = await copyAudit(
      orgB,
      { name: `ADV copy cross ${stamp}`, copyFromAuditId: copySrc },
      sessions.outsider,
    );
    expectStatus(cross, 404, "cross-client source (org_admin B)");
    const missing = await copyAudit(
      orgB,
      { name: `ADV copy cross ${stamp}`, copyFromAuditId: 999_999_999 },
      sessions.outsider,
    );
    expectStatus(missing, 404, "missing source");
    if (cross.text !== missing.text) fail(`bodies differ: ${short(cross.text)} vs ${short(missing.text)}`);
    const admin = await copyAudit(orgB, { name: `ADV copy cross ${stamp}`, copyFromAuditId: copySrc }, adminSession);
    expectStatus(admin, 404, "cross-client source (system admin)");
    if (admin.text !== missing.text) fail("system admin body differs");
    // Into A with no role there: the normal create answer.
    expectStatus(
      await copyAudit(orgA, { name: `ADV copy cross ${stamp}`, copyFromAuditId: copySrc }, sessions.outsider),
      403,
      "outsider into A",
    );
    const bList = await api("GET", `/orgs/${orgB}/audits`, { session: adminSession });
    if (bList.json.some((a: { name: string }) => a.name === `ADV copy cross ${stamp}`)) fail("an audit was created");
  });
  await check("E", "copy without the CSRF header -> 403, nothing created", async () => {
    const res = await copyAudit(
      orgA,
      { name: `ADV copy csrf ${stamp}`, copyFromAuditId: copySrc },
      sessions.lead_auditor,
      false,
    );
    expectStatus(res, 403, "no CSRF header");
    const list = await api("GET", `/orgs/${orgA}/audits`, { session: adminSession });
    if (list.json.some((a: { name: string }) => a.name === `ADV copy csrf ${stamp}`)) fail("an audit was created");
  });
  await check("A", "copyFromAuditId: 0, -1, 1.5, a string, null, 2^53 -> 400", async () => {
    for (const value of [0, -1, 1.5, String(copySrc), null, 2 ** 53]) {
      const res = await copyAudit(orgA, { name: `ADV copy bad ${stamp}`, copyFromAuditId: value }, adminSession);
      expectNoLeak(res, "copy");
      expectStatus(res, 400, `copyFromAuditId ${JSON.stringify(value)}`);
    }
  });

  let copyId = 0;
  let sourceBefore = "";
  await check(
    "D",
    "lead_auditor copies a completed audit -> 201, draft, content copied, source unchanged",
    async () => {
      if (!copySeeded) fail("the seed case failed");
      sourceBefore = await sourceState(copySrc);
      const res = await copyAudit(orgA, { name: `ADV copy ${stamp}`, copyFromAuditId: copySrc, certGoalLevel: 1 });
      expectStatus(res, 201, "copy");
      copyId = Number(res.json?.id);
      if (!Number.isSafeInteger(copyId) || copyId === copySrc) fail(`body ${describe(res)}`);
      const src = await getWorkspace(copySrc);
      const ws = await getWorkspace(copyId);
      if (ws.audit.status !== "draft") fail(`status ${ws.audit.status}`);
      if (ws.audit.name !== `ADV copy ${stamp}` || !String(ws.audit.audit_date_UTC).startsWith("2027-06-15")) {
        fail(`audit ${ws.audit.name} ${ws.audit.audit_date_UTC}`);
      }
      // cReq3 is archived on the source (so not in its workspace): the copy gets a fresh default row for it, like a
      // new audit. Every other row matches the source.
      const expected = copySnapshot(src);
      const got = copySnapshot(ws);
      if (JSON.stringify(got.scope) !== JSON.stringify(expected.scope)) fail("scope targets differ from the source");
      if (JSON.stringify(got.details) !== JSON.stringify(expected.details)) fail("details differ from the source");
      const srcRows = new Map(expected.assessments.map((row) => [row[0], row]));
      for (const row of got.assessments) {
        const want = row[0] === cReq3.requirementCode ? [row[0], "Select …", null, null] : srcRows.get(row[0]);
        if (JSON.stringify(row) !== JSON.stringify(want)) fail(`assessment ${row[0]}: ${JSON.stringify(row)}`);
      }
      if (got.assessments.length !== allRequirements(src).length + 1) {
        fail(`copy has ${got.assessments.length} assessments, source ${allRequirements(src).length} (+1 archived)`);
      }
      const r1 = requirementOf(ws, cReq1.requirementCode);
      if (r1.scoreLabel !== "2" || r1.commentText !== "src c1" || r1.evidenceText !== "src e1")
        fail("cReq1 not copied");
      if (allRequirements(ws).some((r) => r.version !== 1)) fail("copied assessments do not start at version 1");
      if (ws.details.some((d) => d.response_text !== null && d.version !== 1)) fail("copied details not at version 1");
      const group = (ws.groupedProcesses as CopyGroup[]).find((g) => g.processCode === copyProcess);
      if (group?.certGoalLevel !== 2 || group.customGoalLevel !== 4 || group.scopeCode !== "OUT_OF_SCOPE") {
        fail(`scope of ${copyProcess}: ${JSON.stringify(group)}`);
      }
      if (ws.conclusion.conclusion_text !== null) fail("the conclusion was copied");
      const events = ws.auditEvents;
      const copied = events.find((e) => e.event_type === "audit_copied") ?? fail(`events ${JSON.stringify(events)}`);
      if (events.some((e) => !["audit_copied", "audit_created"].includes(e.event_type))) fail("source events copied");
      const raw = copied.new_value_json;
      const value = typeof raw === "string" ? JSON.parse(raw) : (raw as Record<string, unknown>);
      if ("copiedFromName" in value) fail("the source name is in the activity log");
      if (value.copiedFromAuditId !== copySrc || value.assessments < 2 || value.detailResponses !== 1) {
        fail(`event value ${JSON.stringify(value)}`);
      }
      const exports = await api("GET", `/audits/${copyId}/exports`, { session: adminSession });
      expectOk(exports, "exports list");
      if (!Array.isArray(exports.json) || exports.json.length !== 0) fail("PDF exports were copied");
      if ((await sourceState(copySrc)) !== sourceBefore) fail("the source changed");
    },
  );
  await check("D", "the copy is independent: editing it leaves the source unchanged", async () => {
    if (!copyId) fail("the copy case failed");
    const ws = await getWorkspace(copyId);
    const r1 = requirementOf(ws, cReq1.requirementCode);
    expectOk(
      await api("PUT", `/audits/${copyId}/assessments`, {
        session: sessions.lead_auditor,
        body: {
          items: [
            {
              requirementCode: cReq1.requirementCode,
              scoreLabel: "4",
              commentText: "copy c1",
              baseVersion: r1.version,
            },
          ],
        },
      }),
      "assessment edit",
    );
    expectOk(
      await api("PUT", `/audits/${copyId}/details`, {
        session: sessions.lead_auditor,
        body: { items: [{ fieldKey: detailKey, responseText: "copy response" }] },
      }),
      "detail edit",
    );
    expectOk(
      await api("PUT", `/audits/${copyId}/scope-targets`, {
        session: sessions.lead_auditor,
        body: { items: [{ processCode: copyProcess, certGoalLevel: 3, customGoalLevel: null, scopeCode: "IN_SCOPE" }] },
      }),
      "scope edit",
    );
    expectOk(
      await api("POST", `/assessments/${requirementOf(ws, cReq2.requirementCode).assessmentId}/archive`, {
        session: sessions.lead_auditor,
      }),
      "assessment archive",
    );
    expectOk(
      await api("PUT", `/audits/${copyId}`, {
        session: sessions.lead_auditor,
        body: { name: `ADV copy renamed ${stamp}` },
      }),
      "rename",
    );
    if ((await sourceState(copySrc)) !== sourceBefore) fail("editing the copy changed the source");
    if (requirementOf(await getWorkspace(copyId), cReq1.requirementCode).commentText !== "copy c1") fail("edit lost");
  });
  await check("D", "copy onto an active audit's name -> 409, nothing created", async () => {
    const before = await api("GET", `/orgs/${orgA}/audits`, { session: adminSession });
    const res = await copyAudit(orgA, { name: `ADV copy source ${stamp}`, copyFromAuditId: copySrc });
    expectStatus(res, 409, "duplicate name");
    const after = await api("GET", `/orgs/${orgA}/audits`, { session: adminSession });
    if (after.json.length !== before.json.length) fail("an audit was created");
  });
  await check("D", "org_admin copies an archived source -> 201; restore round-trip keeps the source", async () => {
    if (!copySeeded) fail("the seed case failed");
    expectOk(await api("POST", `/audits/${copySrc}/archive`, { session: sessions.lead_auditor }), "archive source");
    const res = await copyAudit(
      orgA,
      { name: `ADV copy of archived ${stamp}`, copyFromAuditId: copySrc },
      sessions.org_admin,
    );
    expectStatus(res, 201, "copy of an archived source");
    const ws = await getWorkspace(Number(res.json?.id));
    if (requirementOf(ws, cReq1.requirementCode).commentText !== "src c1") fail("archived source not copied");
    // Viewers and auditors cannot copy it either, and a client B member still gets 404.
    expectStatus(
      await copyAudit(orgA, { name: `ADV copy x ${stamp}`, copyFromAuditId: copySrc }, sessions.auditor),
      403,
      "auditor",
    );
    expectStatus(
      await copyAudit(orgB, { name: `ADV copy x ${stamp}`, copyFromAuditId: copySrc }, sessions.outsider),
      404,
      "outsider",
    );
    expectOk(await api("POST", `/audits/${copySrc}/restore`, { session: sessions.lead_auditor }), "restore source");
    if ((await sourceState(copySrc)) !== sourceBefore) fail("the source changed");
  });

  await check("D", "parallel plain creates in two clients and copies -> all 201, no 5xx", async () => {
    const jobs: Array<Promise<ApiResponse>> = [];
    for (let i = 0; i < 6; i += 1) {
      for (const orgId of [orgA, orgB]) {
        jobs.push(
          api("POST", `/orgs/${orgId}/audits`, {
            session: adminSession,
            body: { name: `ADV parallel ${orgId}-${i} ${stamp}`, auditDate: "2027-01-01" },
          }),
        );
      }
    }
    for (let i = 0; i < 3; i += 1) {
      jobs.push(copyAudit(orgA, { name: `ADV parallel copy ${i} ${stamp}`, copyFromAuditId: copySrc }, adminSession));
    }
    const statuses = (await Promise.all(jobs)).map((res) => res.status);
    if (statuses.some((status) => status !== 201)) fail(`statuses ${statuses.join(",")}`);
  });

  // The certGoalLevel fallback and catalog drift need a source without a target for an active process, and archived
  // catalog rows. Neither has an API, so this case changes the database directly (and restores the catalog); it is
  // skipped when the suite has no database access.
  await check(
    "D",
    "copy: certGoalLevel fills processes without a source target; archived catalog rows drop or fall back",
    async () => {
      const sql = await directDb();
      const src = await createAudit(orgA, `ADV drift source ${stamp}`);
      const groups = (await getWorkspace(src)).groupedProcesses.filter((g) => g.requirements.length > 0);
      if (groups.length < 3) skip("needs three processes with requirements");
      const [noTarget, scored, dropped] = groups;
      const rScore = scored.requirements[0];
      const rDrop = dropped.requirements[0];
      expectOk(
        await api("PUT", `/audits/${src}/assessments`, {
          session: adminSession,
          body: {
            items: [
              { requirementCode: rScore.requirementCode, scoreLabel: "2", commentText: "drift kept" },
              { requirementCode: rDrop.requirementCode, scoreLabel: "3", commentText: "drift dropped" },
            ],
          },
        }),
        "seed",
      );
      await sql.query(
        `UPDATE audit_scope_targets SET archived_UTC = UTC_TIMESTAMP(3)
       WHERE audit_id = ? AND archived_UTC IS NULL
         AND process_id = (SELECT id FROM processes WHERE code = ? AND archived_UTC IS NULL)`,
        [src, noTarget.processCode],
      );
      const [scoreRows] = await sql.query(
        "SELECT id FROM capability_scores WHERE label = '2' AND archived_UTC IS NULL",
      );
      const [reqRows] = await sql.query("SELECT id FROM requirements WHERE code = ? AND archived_UTC IS NULL", [
        rDrop.requirementCode,
      ]);
      const scoreId = Number(scoreRows[0]?.id ?? fail("score 2 missing"));
      const reqId = Number(reqRows[0]?.id ?? fail("requirement missing"));
      let copyId = 0;
      try {
        await sql.query("UPDATE capability_scores SET archived_UTC = UTC_TIMESTAMP(3) WHERE id = ?", [scoreId]);
        await sql.query("UPDATE requirements SET archived_UTC = UTC_TIMESTAMP(3) WHERE id = ?", [reqId]);
        const res = await copyAudit(orgA, { name: `ADV drift copy ${stamp}`, copyFromAuditId: src, certGoalLevel: 1 });
        expectStatus(res, 201, "copy");
        copyId = Number(res.json?.id);
      } finally {
        await sql.query("UPDATE capability_scores SET archived_UTC = NULL WHERE id = ?", [scoreId]);
        await sql.query("UPDATE requirements SET archived_UTC = NULL WHERE id = ?", [reqId]);
      }
      const [targets] = await sql.query(
        `SELECT p.code, st.cert_goal_level FROM audit_scope_targets st JOIN processes p ON p.id = st.process_id
       WHERE st.audit_id = ? AND st.archived_UTC IS NULL`,
        [copyId],
      );
      const goalOf = new Map(
        (targets as Array<{ code: string; cert_goal_level: number }>).map((t) => [t.code, t.cert_goal_level]),
      );
      if (goalOf.get(noTarget.processCode) !== 1) fail(`no-target process goal ${goalOf.get(noTarget.processCode)}`);
      if (goalOf.get(scored.processCode) !== 3) fail(`copied process goal ${goalOf.get(scored.processCode)}`);
      const [rows] = await sql.query(
        `SELECT r.code, cs.label, aa.comment_text FROM audit_assessments aa
       JOIN requirements r ON r.id = aa.requirement_id
       LEFT JOIN capability_scores cs ON cs.id = aa.capability_score_id
       WHERE aa.audit_id = ? AND aa.archived_UTC IS NULL`,
        [copyId],
      );
      const byCode = new Map(
        (rows as Array<{ code: string; label: string; comment_text: string }>).map((r) => [r.code, r]),
      );
      const kept = byCode.get(rScore.requirementCode);
      if (kept?.label !== "Select …" || kept.comment_text !== "drift kept")
        fail(`archived score: ${JSON.stringify(kept)}`);
      if (byCode.has(rDrop.requirementCode)) fail("an assessment of an archived requirement was copied");
    },
  );

  // Clients. Client D holds one audit and one member, so archiving it never affects the other cases.
  const orgD = await createClient(`ADV D ${stamp}`);
  const auditD = await createAudit(orgD, `ADV D audit ${stamp}`);
  const dReq = allRequirements(await getWorkspace(auditD))[0];
  await createUser(orgD, "d.lead_auditor", ["lead_auditor"]);
  const dSession = await login(emailFor("d.lead_auditor"), USER_PASSWORD);
  // U is a second member of D, moved to client E while D is archived (D's lead stays for the restore round-trip).
  const dMover = await createUser(orgD, "d.mover", ["auditor"]);
  const orgE = await createClient(`ADV E ${stamp}`);

  await check("D", "system admin renames a client -> 200; onto another client's name -> 409", async () => {
    const res = await api("PUT", `/clients/${orgD}`, {
      session: adminSession,
      body: { name: ` ADV D renamed ${stamp} ` },
    });
    expectOk(res, "rename");
    if (res.json?.name !== `ADV D renamed ${stamp}`) fail(`response ${describe(res)}`);
    const clash = await api("PUT", `/clients/${orgD}`, { session: adminSession, body: { name: `ADV A ${stamp}` } });
    expectStatus(clash, 409, "duplicate rename");
    expectStatus(await api("PUT", `/clients/${orgD}`, { session: adminSession, body: { name: "" } }), 400, "empty");
    expectStatus(
      await api("PUT", "/clients/999999999", { session: adminSession, body: { name: `ADV none ${stamp}` } }),
      404,
      "missing client",
    );
  });

  let clientArchived = false;
  await check("D", "system admin archives client D -> 200; listed only with archived=1", async () => {
    expectOk(await api("GET", `/audits/${auditD}/workspace`, { session: dSession }), "member read before archive");
    expectOk(await api("POST", `/clients/${orgD}/archive`, { session: adminSession }), "archive");
    clientArchived = true;
    const active = await api("GET", "/clients", { session: adminSession });
    if (active.json.some((c: { id: number }) => c.id === orgD)) fail("archived client still listed");
    const archived = await api("GET", "/clients?archived=1", { session: adminSession });
    expectOk(archived, "archived list");
    if (!archived.json.some((c: { id: number; archived_UTC: string }) => c.id === orgD && c.archived_UTC)) {
      fail("archived client missing from archived=1 list");
    }
    expectStatus(await api("POST", `/clients/${orgD}/archive`, { session: adminSession }), 404, "archive again");
    expectStatus(
      await api("PUT", `/clients/${orgD}`, { session: adminSession, body: { name: `ADV D x ${stamp}` } }),
      404,
      "rename archived",
    );
  });
  await check("E", "archived client: its member loses access, keeps the account", async () => {
    if (!clientArchived) fail("the archive case failed");
    const me = await api("GET", "/me", { session: dSession });
    expectOk(me, "member /me");
    if (Object.keys(me.json?.orgRoles ?? {}).includes(String(orgD))) fail("member still has roles in client D");
    const clients = await api("GET", "/clients", { session: dSession });
    if (clients.json.some((c: { id: number }) => c.id === orgD)) fail("member still sees client D");
    expectStatus(await api("GET", `/audits/${auditD}/workspace`, { session: dSession }), 404, "member workspace");
    expectStatus(await api("GET", `/orgs/${orgD}/audits`, { session: dSession }), 403, "member audit list");
  });
  await check("E", "archived client: its audits are unreachable even for a system admin", async () => {
    if (!clientArchived) fail("the archive case failed");
    for (const path of [
      `/audits/${auditD}/workspace`,
      `/audits/${auditD}/details`,
      `/audits/${auditD}/results/all`,
      `/audits/${auditD}/exports/csv?report=all`,
      `/assessments/${dReq.assessmentId}/history`,
      `/orgs/${orgD}/audits`,
      `/orgs/${orgD}/audits?archived=1`,
      `/orgs/${orgD}/trends`,
      `/orgs/${orgD}/exports/csv?report=trends`,
    ]) {
      expectStatus(await api("GET", path, { session: adminSession }), 404, path.replace(/\d+/g, ":id"));
    }
  });
  for (const [name, call] of writesTo(auditD, dReq.assessmentId, dReq.requirementCode)) {
    await check("D", `write to an audit of an archived client: ${name} -> 404`, async () => {
      if (!clientArchived) fail("the archive case failed");
      const res = await call();
      expectNoLeak(res, name);
      expectStatus(res, 404, name);
    });
  }
  // Memberships in an archived client still count for the one-client rule (restoring it must not leave a user in
  // two clients), so its members stay stuck until a system admin clears their roles there.
  const attachMoverToE = () =>
    api("POST", `/orgs/${orgE}/users`, {
      session: adminSession,
      body: { email: emailFor("d.mover"), password: USER_PASSWORD, displayName: "Adv d.mover", roles: ["viewer"] },
    });
  await check("E", "member of an archived client cannot be attached to another client -> 409", async () => {
    if (!clientArchived) fail("the archive case failed");
    expectStatus(await attachMoverToE(), 409, "POST /orgs/E/users");
    expectStatus(
      await api("PUT", `/orgs/${orgE}/users/${dMover}/roles`, { session: adminSession, body: { roles: ["viewer"] } }),
      409,
      "PUT roles on E",
    );
  });
  await check(
    "E",
    "archived client: non-system-admins cannot list or clear its users (no role there -> 403)",
    async () => {
      if (!clientArchived) fail("the archive case failed");
      for (const [who, session] of [
        ["org_admin(A)", sessions.org_admin],
        ["D's own lead", dSession],
      ] as const) {
        const list = await api("GET", `/orgs/${orgD}/users`, { session });
        expectNoLeak(list, `${who} list`);
        expectStatus(list, 403, `${who} GET users`);
        const clear = await api("PUT", `/orgs/${orgD}/users/${dMover}/roles`, { session, body: { roles: [] } });
        expectStatus(clear, 403, `${who} clear roles`);
      }
    },
  );
  await check("D", "archived client: system admin non-empty roles PUT and password reset -> 404", async () => {
    if (!clientArchived) fail("the archive case failed");
    expectStatus(
      await api("PUT", `/orgs/${orgD}/users/${dMover}/roles`, { session: adminSession, body: { roles: ["viewer"] } }),
      404,
      "non-empty roles",
    );
    expectStatus(
      await api("PUT", `/orgs/${orgD}/users/${dMover}/password`, {
        session: adminSession,
        body: { newPassword: `Adv-${stamp}-reset!` },
      }),
      404,
      "password reset",
    );
    expectStatus(
      await api("PUT", `/orgs/999999999/users/${dMover}/roles`, { session: adminSession, body: { roles: [] } }),
      404,
      "clear on a missing client",
    );
  });
  await check("D", "system admin lists an archived client's users, clears U, then attaches U to client E", async () => {
    if (!clientArchived) fail("the archive case failed");
    const list = await api("GET", `/orgs/${orgD}/users`, { session: adminSession });
    expectOk(list, "list archived client users");
    const row = (list.json as Array<{ id: number; roles: string[]; can_reset_password: boolean }>).find(
      (u) => u.id === dMover,
    );
    if (!row?.roles.includes("auditor")) fail(`U missing from the list: ${describe(list)}`);
    if (row?.can_reset_password) fail("password reset offered in an archived client");
    const cleared = await api("PUT", `/orgs/${orgD}/users/${dMover}/roles`, {
      session: adminSession,
      body: { roles: [] },
    });
    expectOk(cleared, "clear roles");
    if (cleared.json?.archivedInOrg !== true) fail(`clear body: ${describe(cleared)}`);
    expectOk(await attachMoverToE(), "attach U to E");
    const eUsers = await api("GET", `/orgs/${orgE}/users`, { session: adminSession });
    const inE = (eUsers.json as Array<{ id: number; roles: string[] }>).find((u) => u.id === dMover);
    if (!inE?.roles.includes("viewer")) fail(`U not in E: ${describe(eUsers)}`);
  });
  await check("E", "copy from an archived client's audit into an active client -> 404 (cross-client)", async () => {
    if (!clientArchived) fail("the archive case failed");
    const intoA = await api("POST", `/orgs/${orgA}/audits`, {
      session: adminSession,
      body: { name: `ADV copy of D ${stamp}`, auditDate: "2027-06-15", copyFromAuditId: auditD },
    });
    expectStatus(intoA, 404, "system admin, source in archived client D, target A");
    const missing = await api("POST", `/orgs/${orgA}/audits`, {
      session: adminSession,
      body: { name: `ADV copy of D ${stamp}`, auditDate: "2027-06-15", copyFromAuditId: 999_999_999 },
    });
    if (intoA.text !== missing.text) fail(`bodies differ: ${short(intoA.text)} vs ${short(missing.text)}`);
  });
  await check("E", "copy inside an archived client -> 409 (system admin), 403 (its former lead)", async () => {
    if (!clientArchived) fail("the archive case failed");
    const body = { name: `ADV copy in D ${stamp}`, auditDate: "2027-06-15", copyFromAuditId: auditD };
    const admin = await api("POST", `/orgs/${orgD}/audits`, { session: adminSession, body });
    expectStatus(admin, 409, "system admin");
    if (admin.json?.error !== "Organisation is archived") fail(`body ${describe(admin)}`);
    expectStatus(await api("POST", `/orgs/${orgD}/audits`, { session: dSession, body }), 403, "former lead of D");
    const list = await api("GET", `/orgs/${orgD}/audits`, { session: adminSession });
    expectStatus(list, 404, "client D stays unreachable");
  });
  await check("D", "audit restore in an archived client -> 404", async () => {
    if (!clientArchived) fail("the archive case failed");
    expectStatus(await api("POST", `/audits/${auditD}/restore`, { session: adminSession }), 404, "restore");
  });
  await check("E", "creating an audit in an archived client -> 4xx", async () => {
    if (!clientArchived) fail("the archive case failed");
    const res = await api("POST", `/orgs/${orgD}/audits`, {
      session: adminSession,
      body: { name: `ADV in archived ${stamp}`, auditDate: "2026-06-15" },
    });
    expectStatus(res, [404, 409], "create in archived client");
  });
  await check("D", "client restore onto a taken name -> 409, then restore round-trip", async () => {
    if (!clientArchived) fail("the archive case failed");
    const clash = await createClient(`ADV D renamed ${stamp}`);
    expectStatus(await api("POST", `/clients/${orgD}/restore`, { session: adminSession }), 409, "restore onto clash");
    expectOk(await api("POST", `/clients/${clash}/archive`, { session: adminSession }), "archive clash");
    expectOk(await api("POST", `/clients/${orgD}/restore`, { session: adminSession }), "restore");
    expectStatus(await api("POST", `/clients/${orgD}/restore`, { session: adminSession }), 409, "restore again");
    expectStatus(await api("POST", "/clients/999999999/restore", { session: adminSession }), 404, "missing client");
    expectOk(await api("GET", `/audits/${auditD}/workspace`, { session: dSession }), "member regains access");
    const dUsers = await api("GET", `/orgs/${orgD}/users`, { session: adminSession });
    const mover = (dUsers.json as Array<{ id: number; roles: string[] }>).find((u) => u.id === dMover);
    if (mover?.roles.length) fail("the moved user got D's roles back on restore");
    expectOk(
      await api("PUT", `/audits/${auditD}`, { session: dSession, body: { auditDate: "2026-06-16" } }),
      "member write after restore",
    );
  });

  // ================================================================ evidence attachments
  // Raw octet-stream uploads, type sniffing, quotas, the per-user write limit and the download headers. Every user
  // here is fresh, so the per-user attachment bucket (EVIDENCE_UPLOAD_LIMIT, default 30 per 300 s) starts empty.
  await createUser(orgA, "att.auditor", ["auditor"]);
  const attAuditor = await login(emailFor("att.auditor"), USER_PASSWORD);
  await createUser(orgA, "att.auditor2", ["auditor"]);
  const attAuditor2 = await login(emailFor("att.auditor2"), USER_PASSWORD);
  await createUser(orgA, "att.lead", ["lead_auditor"]);
  const attLead = await login(emailFor("att.lead"), USER_PASSWORD);
  await createUser(orgA, "att.flood", ["auditor"]);
  const attFlood = await login(emailFor("att.flood"), USER_PASSWORD);
  const attViewer = sessions.viewer;
  const auditAtt = await createAudit(orgA, `ADV attachments ${stamp}`);
  await setStatus(auditAtt, "in_progress");
  const attReqs = allRequirements(await getWorkspace(auditAtt));
  const attA = attReqs[0].assessmentId;
  const attB = attReqs[1].assessmentId;
  const attArchiveReq = attReqs[2].assessmentId;
  const doneAssessmentId = allRequirements(await getWorkspace(auditDone))[0].assessmentId;
  const evidenceDir = process.env.EVIDENCE_DIR ?? "/workspace/data/evidence";

  const enc = (text: string) => new TextEncoder().encode(text);
  const cat = (...parts: Array<string | number[]>): Uint8Array => {
    const chunks = parts.map((p) => (typeof p === "string" ? enc(p) : Uint8Array.from(p)));
    const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    let at = 0;
    for (const c of chunks) {
      out.set(c, at);
      at += c.length;
    }
    return out;
  };
  const PDF_BYTES = enc(`%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n% adv ${stamp}\n%%EOF\n`);
  const JPEG_HEAD = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01];
  const ZIP_TAIL = [0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

  type UploadOptions = { csrf?: boolean; contentType?: string };
  const upload = async (
    assessmentId: number,
    fileName: string,
    data: Uint8Array | string | ReadableStream<Uint8Array>,
    session: string,
    options: UploadOptions = {},
  ): Promise<ApiResponse> => {
    const headers: Record<string, string> = { "content-type": options.contentType ?? "application/octet-stream" };
    if (options.csrf !== false) headers["x-audit-fitsm"] = "1";
    if (session) headers.cookie = session;
    const started = Date.now();
    const res = await fetch(
      `${apiBase}/assessments/${assessmentId}/attachments?fileName=${encodeURIComponent(fileName)}`,
      {
        method: "POST",
        headers,
        body: typeof data === "string" ? enc(data) : data,
        signal: AbortSignal.timeout(60_000),
        // @ts-expect-error duplex is needed for a streamed request body
        duplex: "half",
      },
    );
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: res.status, headers: res.headers, text, json, ms: Date.now() - started };
  };
  const listOf = async (assessmentId: number, session = adminSession) =>
    api("GET", `/assessments/${assessmentId}/attachments`, { session });
  const downloadOf = async (assessmentId: number, attachmentId: number, session = adminSession) =>
    fetch(`${apiBase}/assessments/${assessmentId}/attachments/${attachmentId}/download`, {
      headers: { cookie: session },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  const partFiles = async (): Promise<string[]> => {
    const { readdir } = await import("node:fs/promises");
    try {
      return (await readdir(`${evidenceDir}/.tmp`)).filter((n) => n.endsWith(".part"));
    } catch {
      return [];
    }
  };

  // Raw sockets, because Bun's fetch client sends a whole request body before it reads the response. rawRequest
  // writes the head at once; `write` sends more of the body until the status line has arrived.
  const { connect } = await import("node:net");
  const apiUrl = new URL(apiBase);
  const rawRequest = (head: string, timeoutMs = 15_000) => {
    let answered = false;
    const socket = connect(Number(apiUrl.port || 80), apiUrl.hostname);
    socket.write(head);
    const status = new Promise<string>((resolve, reject) => {
      let buf = "";
      const finish = (error: Error | null, line = "") => {
        if (answered) return;
        answered = true;
        socket.destroy();
        if (error) reject(error);
        else resolve(line);
      };
      socket.setTimeout(timeoutMs, () => finish(new Error("timeout")));
      socket.on("data", (d) => {
        buf += d.toString("latin1");
        if (buf.includes("\r\n")) finish(null, buf.split("\r\n")[0] ?? "");
      });
      socket.on("error", (error) => finish(error));
      socket.on("close", () => finish(new Error(`closed without a response (${JSON.stringify(buf.slice(0, 80))})`)));
    });
    const write = async (data: string | Buffer): Promise<void> => {
      if (answered || socket.destroyed) return;
      if (!socket.write(data)) await new Promise((r) => socket.once("drain", r));
    };
    return { status, write, answered: () => answered };
  };
  const uploadHead = (assessmentId: number, fileName: string, session: string, lengthHeader: string) =>
    `POST /assessments/${assessmentId}/attachments?fileName=${encodeURIComponent(fileName)} HTTP/1.1\r\n` +
    `Host: ${apiUrl.host}\r\nContent-Type: application/octet-stream\r\n${lengthHeader}\r\nx-audit-fitsm: 1\r\n` +
    `${session ? `cookie: ${session}\r\n` : ""}\r\n`;
  const chunkFrame = (data: string | Buffer): Buffer => {
    const bytes = Buffer.from(data);
    return Buffer.concat([Buffer.from(`${bytes.length.toString(16)}\r\n`), bytes, Buffer.from("\r\n")]);
  };
  const CHUNKED_END = "0\r\n\r\n";
  // Every over-cap case is followed by this: the API must still answer a request on a NEW connection.
  const expectAlive = async (after: string): Promise<void> => {
    const line = await rawRequest(
      `GET /health HTTP/1.1\r\nHost: ${apiUrl.host}\r\nConnection: close\r\n\r\n`,
    ).status.catch((error: unknown) => String(error));
    if (!/^HTTP\/1\.1 200/.test(line)) fail(`the API does not answer on a new connection after ${after}: ${line}`);
  };
  const maxFileBytes = Number(process.env.EVIDENCE_MAX_FILE_BYTES ?? 20 * 1024 * 1024);

  let pdfId = 0;
  await check(
    "D",
    "attachments: auditor uploads a PDF -> 201, listed, in the workspace and both event logs",
    async () => {
      const res = await upload(attA, "Policy scan.pdf", PDF_BYTES, attAuditor);
      expectStatus(res, 201, "upload");
      pdfId = Number(res.json?.id);
      if (res.json?.fileName !== "Policy scan.pdf" || res.json?.contentType !== "application/pdf") {
        fail(`unexpected view ${describe(res)}`);
      }
      if (res.json?.scanStatus !== "not_scanned" || res.json?.sizeBytes !== PDF_BYTES.length) fail(describe(res));
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(String(res.json?.createdUTC))) fail("createdUTC");
      const list = await listOf(attA, attViewer);
      expectOk(list, "viewer list");
      if (!(list.json as Array<{ id: number }>).some((a) => a.id === pdfId)) fail("not listed");
      const ws = await getWorkspace(auditAtt, attViewer);
      const req = allRequirements(ws).find((r) => r.assessmentId === attA) as any;
      if (!req?.attachments?.some((a: { id: number }) => a.id === pdfId)) fail("missing from the workspace payload");
      if (!(await historyOf(attA)).events.some((e) => e.event_type === "attachment_added")) fail("no assessment event");
      const auditEvents = ((ws as any).auditEvents ?? []) as Array<{ event_type: string }>;
      if (!auditEvents.some((e) => e.event_type === "attachment_added")) fail("no audit event");
    },
  );

  await check(
    "D",
    "attachments: download headers (type, filename*, nosniff, no-store, sandbox CSP) and bytes",
    async () => {
      if (!pdfId) fail("no upload to download");
      const res = await downloadOf(attA, pdfId, attViewer);
      if (res.status !== 200) fail(`download ${res.status}`);
      const h = res.headers;
      if (h.get("content-type") !== "application/pdf") fail(`content-type ${h.get("content-type")}`);
      const cd = h.get("content-disposition") ?? "";
      if (cd !== "attachment; filename=\"Policy scan.pdf\"; filename*=UTF-8''Policy%20scan.pdf") fail(`cd ${cd}`);
      if (h.get("x-content-type-options") !== "nosniff") fail("nosniff");
      if (!(h.get("cache-control") ?? "").includes("no-store")) fail(`cache-control ${h.get("cache-control")}`);
      if (h.get("content-security-policy") !== "default-src 'none'; sandbox")
        fail(`csp ${h.get("content-security-policy")}`);
      const body = new Uint8Array(await res.arrayBuffer());
      if (Buffer.compare(Buffer.from(body), Buffer.from(PDF_BYTES)) !== 0) fail("bytes differ");
    },
  );

  await check("D", "attachments: the same bytes again on the assessment -> 409", async () => {
    expectStatus(await upload(attA, "copy.pdf", PDF_BYTES, attAuditor), 409, "duplicate");
  });

  for (const [label, name, expected] of [
    ["../ traversal", "../../../etc/passwd.txt", "passwd.txt"],
    ["..\\ traversal", "..\\..\\windows\\system.ini.txt", "system.ini.txt"],
    ["NUL and RLO", "inv\u0000oice\u202efdp.txt", "invoicefdp.txt"],
    ["device name", "CON.txt", "_CON.txt"],
  ] as const) {
    await check("A", `attachments: fileName with ${label} is cleaned to '${expected}'`, async () => {
      const res = await upload(attA, name, `cleaned name ${label} ${stamp}\n`, attAuditor);
      expectStatus(res, 201, "upload");
      if (res.json?.fileName !== expected) fail(`stored as ${JSON.stringify(res.json?.fileName)}`);
    });
  }

  for (const [label, name, data] of [
    ["PDF+HTML", "report.pdf", cat("%PDF-1.4\n<html><script>alert(1)</script></html>")],
    ["SVG renamed to .png", "chart.png", enc('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>')],
    ["HTML as .txt", "notes.txt", enc("<!doctype html><script>alert(document.cookie)</script>")],
    ["JPEG+ZIP", "photo.jpg", cat(JPEG_HEAD, [0xff, 0xd9], "PK", [3, 4], "payload", ZIP_TAIL)],
    ["executable", "tool.txt", cat([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, 0, 0])],
    ["PNG named .pdf", "image.pdf", cat([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13], "IHDR")],
    ["empty file", "empty.txt", new Uint8Array(0)],
  ] as const) {
    await check("A", `attachments: ${label} -> 415, nothing stored`, async () => {
      const before = ((await listOf(attA)).json as unknown[]).length;
      expectStatus(await upload(attA, name, data, attAuditor), 415, "upload");
      if (((await listOf(attA)).json as unknown[]).length !== before) fail("a row was stored");
    });
  }

  await check("A", "attachments: Content-Type other than application/octet-stream -> 415", async () => {
    expectStatus(await upload(attA, "a.txt", "x", attAuditor, { contentType: "multipart/form-data" }), 415, "type");
  });

  await check("A", "attachments: declared Content-Length over the cap -> 413 before the body is read", async () => {
    // Just over the app's cap (its JSON 413) and far over Bun's native limit (Bun's own 413), each followed by a
    // request on a new connection: Bun 1.2.22 crashed on the request after its native 413.
    for (const length of [maxFileBytes + 1, 1024 * 1024 * 1024]) {
      const req = rawRequest(uploadHead(attA, "big.pdf", attAuditor, `Content-Length: ${length}`));
      await req.write("%PDF-1.4\n");
      const status = await req.status;
      if (!/^HTTP\/1\.1 413/.test(status)) fail(`Content-Length ${length}: got ${status}`);
      await expectAlive(`Content-Length ${length}`);
    }
  });

  await check("A", "attachments: 20-digit Content-Length values -> 400/413, and the API stays up", async () => {
    for (const length of [
      "18446744073709551616",
      "18446744073709551615",
      "99999999999999999999",
      "10000000000000000000",
    ]) {
      for (const [label, head] of [
        ["upload", uploadHead(attA, "huge.pdf", attAuditor, `Content-Length: ${length}`)],
        [
          "login",
          `POST /auth/login HTTP/1.1\r\nHost: ${apiUrl.host}\r\nContent-Type: application/json\r\n` +
            `Content-Length: ${length}\r\nx-audit-fitsm: 1\r\n\r\n{}`,
        ],
      ] as const) {
        const status = await rawRequest(head).status.catch((error: unknown) => String(error));
        if (!/^HTTP\/1\.1 (400|413)/.test(status)) fail(`${label} with Content-Length ${length}: got ${status}`);
        await expectAlive(`${label} with Content-Length ${length}`);
      }
    }
  });

  await check("A", "attachments: chunked body over the cap -> 413, no .part file left", async () => {
    // Chunks of 1 MiB go out one at a time (about 10 ms apart); the 413 must arrive before all 64 are written (the
    // server stopped reading at the cap).
    const frame = chunkFrame(Buffer.alloc(1024 * 1024, 0x61));
    const req = rawRequest(uploadHead(attA, "big.txt", attAuditor, "Transfer-Encoding: chunked"), 30_000);
    let written = 0;
    const feeding = (async () => {
      while (!req.answered() && written < 64) {
        await req.write(frame);
        written += 1;
        // Paced like a fast real client, so the server's 413 can arrive before loopback has sent everything.
        await Bun.sleep(10);
      }
      await req.write(CHUNKED_END);
    })();
    const status = await req.status;
    await feeding;
    if (!/^HTTP\/1\.1 413/.test(status)) fail(`got ${status}`);
    if (written >= 64) fail("all 64 MiB were written before the 413 arrived");
    await Bun.sleep(300);
    const left = await partFiles();
    if (left.length) fail(`.part files left: ${left.join(",")}`);
    await expectAlive("the chunked over-cap upload");
  });

  await check("A", "attachments: upload without a session cookie -> 401 before any body is read", async () => {
    // Only the head is sent: if the server waited for the declared 10 MiB or for chunks, this would time out.
    for (const lengthHeader of [`Content-Length: ${10 * 1024 * 1024}`, "Transfer-Encoding: chunked"]) {
      const status = await rawRequest(uploadHead(attA, "anon.pdf", "", lengthHeader), 5_000).status;
      if (!/^HTTP\/1\.1 401/.test(status)) fail(`${lengthHeader}: got ${status}`);
    }
    // An anonymous chunked upload that keeps sending is cut off too.
    const req = rawRequest(uploadHead(attA, "anon.txt", "", "Transfer-Encoding: chunked"), 10_000);
    const frame = chunkFrame(Buffer.alloc(1024 * 1024, 0x61));
    let written = 0;
    const feeding = (async () => {
      while (!req.answered() && written < 32) {
        await req.write(frame);
        written += 1;
        await Bun.sleep(10);
      }
    })();
    const status = await req.status;
    await feeding;
    if (!/^HTTP\/1\.1 401/.test(status)) fail(`streaming anonymous upload: got ${status}`);
    if (written >= 32) fail("all 32 MiB were written before the 401 arrived");
    await expectAlive("the anonymous uploads");
  });

  await check(
    "F",
    "attachments: in-flight uploads capped per user and in total -> 429, slots freed after",
    async () => {
      const perUser = Number(process.env.EVIDENCE_MAX_IN_FLIGHT_PER_USER ?? 2);
      const total = Number(process.env.EVIDENCE_MAX_IN_FLIGHT_TOTAL ?? 4);
      if (perUser < 1 || total < 1 || total > 12) {
        skip(`EVIDENCE_MAX_IN_FLIGHT_TOTAL=${total} is outside what this case drives`);
      }
      const slotUsers: string[] = [];
      for (let i = 0; i <= Math.ceil(total / perUser); i += 1) {
        await createUser(orgA, `att.slot${i}`, ["auditor"]);
        slotUsers.push(await login(emailFor(`att.slot${i}`), USER_PASSWORD));
      }
      // Hold `total` uploads open mid-body: each has sent one chunk and waits.
      const held = Array.from({ length: total }, (_, i) => {
        const session = slotUsers[Math.floor(i / perUser)] as string;
        const req = rawRequest(uploadHead(attA, `held${i}.txt`, session, "Transfer-Encoding: chunked"), 60_000);
        return { req, session };
      });
      for (const { req } of held) await req.write(chunkFrame(`held upload ${stamp}\n`));
      await Bun.sleep(500);
      try {
        const lastSession = slotUsers[slotUsers.length - 1] as string;
        const busy = await upload(attA, "busy.txt", `busy ${stamp}`, lastSession);
        expectStatus(busy, 429, "upload past the total cap");
        if (!String(busy.json?.error ?? "").includes("busy")) fail(`total-cap message ${describe(busy)}`);
        if (perUser <= total) {
          const own = await upload(attA, "own.txt", `own ${stamp}`, held[0]?.session as string);
          expectStatus(own, 429, "upload past the per-user cap");
          if (!String(own.json?.error ?? "").includes("in progress")) fail(`per-user message ${describe(own)}`);
        }
      } finally {
        // A NUL byte makes every held upload fail the type check (415): nothing is stored.
        for (const { req } of held) {
          await req.write(chunkFrame(Buffer.from([0x00])));
          await req.write(CHUNKED_END);
        }
      }
      const statuses = await Promise.all(held.map(({ req }) => req.status.catch((error: unknown) => String(error))));
      if (!statuses.every((line) => /^HTTP\/1\.1 415/.test(line))) fail(`held uploads ended ${statuses.join(" | ")}`);
      const after = await upload(
        attA,
        "after.txt",
        `after the held uploads ${stamp}\n`,
        slotUsers[slotUsers.length - 1] as string,
      );
      expectStatus(after, 201, "upload once the slots are free");
      await expectAlive("the held uploads");
    },
  );

  await check("A", "attachments: missing CSRF header -> 403, anonymous -> 401", async () => {
    expectStatus(await upload(attA, "a.txt", "csrf", attAuditor, { csrf: false }), 403, "no csrf");
    expectStatus(await upload(attA, "a.txt", "anon", ""), 401, "anonymous");
    const del = await api("DELETE", `/assessments/${attA}/attachments/${pdfId}`, { session: attAuditor, csrf: false });
    expectStatus(del, 403, "delete without csrf");
  });

  await check("B", "attachments: viewer upload -> 403, viewer list and download -> 200", async () => {
    expectStatus(await upload(attA, "v.txt", `viewer ${stamp}`, attViewer), 403, "viewer upload");
    expectOk(await listOf(attA, attViewer), "viewer list");
    if ((await downloadOf(attA, pdfId, attViewer)).status !== 200) fail("viewer download");
  });

  await check("B", "attachments: auditor upload to a completed audit -> 409", async () => {
    expectStatus(await upload(doneAssessmentId, "late.txt", `late ${stamp}`, attAuditor), 409, "completed");
  });

  await check("E", "attachments: other client's list, upload, download, delete -> the same 404", async () => {
    const outsider = sessions.outsider;
    const missing = await downloadOf(attA, 999_999_999, outsider);
    const missingText = await missing.text();
    const cross = await downloadOf(attA, pdfId, outsider);
    const crossText = await cross.text();
    if (cross.status !== 404 || missing.status !== 404 || crossText !== missingText) {
      fail(`download ${cross.status} ${crossText} vs ${missing.status} ${missingText}`);
    }
    expectStatus(await listOf(attA, outsider), 404, "list");
    expectStatus(await upload(attA, "x.txt", `outsider ${stamp}`, outsider), 404, "upload");
    expectStatus(
      await api("DELETE", `/assessments/${attA}/attachments/${pdfId}`, { session: outsider }),
      404,
      "delete",
    );
    expectStatus(await listOf(bAssessmentId, attAuditor), 404, "A's auditor lists B");
    expectStatus(
      await upload(bAssessmentId, "x.txt", `a into b ${stamp}`, attAuditor),
      404,
      "A's auditor uploads to B",
    );
  });

  await check("E", "attachments: mismatched assessment/attachment pair -> 404", async () => {
    if ((await downloadOf(attB, pdfId)).status !== 404) fail("download via another assessment of the same audit");
    if ((await downloadOf(bAssessmentId, pdfId)).status !== 404) fail("download via another client's assessment");
    expectStatus(
      await api("DELETE", `/assessments/${attB}/attachments/${pdfId}`, { session: adminSession }),
      404,
      "del",
    );
    if ((await downloadOf(attA, pdfId)).status !== 200) fail("the real pair no longer downloads");
  });

  await check(
    "D",
    "attachments: removal rules (other auditor 403, viewer 403, stale baseVersion 409, own 200)",
    async () => {
      const res = await upload(attB, "own.txt", `own file ${stamp}\n`, attAuditor);
      expectStatus(res, 201, "upload");
      const id = Number(res.json.id);
      const version = Number(res.json.rowVersion);
      const path = `/assessments/${attB}/attachments/${id}`;
      expectStatus(await api("DELETE", path, { session: attAuditor2 }), 403, "another auditor");
      expectStatus(await api("DELETE", path, { session: attViewer }), 403, "viewer");
      const stale = await api("DELETE", `${path}?baseVersion=${version + 5}`, { session: attAuditor });
      expectStatus(stale, 409, "stale");
      if (stale.json?.conflicts?.[0]?.attachmentId !== id) fail(`conflict body ${describe(stale)}`);
      expectStatus(await api("DELETE", `${path}?baseVersion=abc`, { session: attAuditor }), 400, "bad baseVersion");
      expectOk(await api("DELETE", `${path}?baseVersion=${version}`, { session: attAuditor }), "own removal");
      if ((await downloadOf(attB, id)).status !== 404) fail("still downloads after removal");
      expectStatus(await api("DELETE", path, { session: attAuditor }), 404, "second removal");
      if (!(await historyOf(attB)).events.some((e) => e.event_type === "attachment_removed")) fail("no removal event");
      const lead = await upload(attB, "by-auditor.txt", `lead removes ${stamp}\n`, attAuditor);
      expectStatus(lead, 201, "upload 2");
      expectOk(await api("DELETE", `/assessments/${attB}/attachments/${lead.json.id}`, { session: attLead }), "lead");
      const db = await directDb();
      const [rows] = await db.query(
        "SELECT storage_key, file_deleted_UTC FROM assessment_attachments WHERE id IN (?, ?)",
        [id, lead.json.id],
      );
      const { stat } = await import("node:fs/promises");
      for (const row of rows) {
        if (!row.file_deleted_UTC) fail("file_deleted_UTC not set");
        const gone = await stat(`${evidenceDir}/${orgA}/${auditAtt}/${row.storage_key}`).then(
          () => false,
          () => true,
        );
        if (!gone) fail("file still on disk");
      }
    },
  );

  await check("D", "attachments: archived assessment and audit -> 404; restore brings the file back", async () => {
    const res = await upload(attArchiveReq, "keep.txt", `kept across archive ${stamp}\n`, attAuditor);
    expectStatus(res, 201, "upload");
    const id = Number(res.json.id);
    expectOk(
      await api("POST", `/assessments/${attArchiveReq}/archive`, { session: adminSession }),
      "archive assessment",
    );
    if ((await downloadOf(attArchiveReq, id)).status !== 404) fail("download of an archived assessment");
    expectStatus(await listOf(attArchiveReq), 404, "list of an archived assessment");
    expectStatus(await upload(attArchiveReq, "n.txt", `n ${stamp}`, attAuditor), 404, "upload to archived");
    expectStatus(
      await api("DELETE", `/assessments/${attArchiveReq}/attachments/${id}`, { session: attLead }),
      404,
      "del",
    );
    expectOk(await api("POST", `/assessments/${attArchiveReq}/restore`, { session: adminSession }), "restore");
    if ((await downloadOf(attArchiveReq, id)).status !== 200) fail("not back after the assessment restore");

    expectOk(await api("POST", `/audits/${auditAtt}/archive`, { session: attLead }), "archive audit");
    if ((await downloadOf(attArchiveReq, id)).status !== 404) fail("download in an archived audit");
    expectStatus(await listOf(attArchiveReq), 404, "list in an archived audit");
    expectStatus(await upload(attArchiveReq, "n.txt", `n2 ${stamp}`, attAuditor), 404, "upload in archived audit");
    expectOk(await api("POST", `/audits/${auditAtt}/restore`, { session: attLead }), "restore audit");
    const back = await downloadOf(attArchiveReq, id);
    if (back.status !== 200 || (await back.text()) !== `kept across archive ${stamp}\n`) fail("not back after restore");
  });

  await check("D", "attachments: archived client -> 404; restore brings the file back", async () => {
    const orgAtt = await createClient(`ADV att client ${stamp}`);
    const auditC = await createAudit(orgAtt, `ADV att client audit ${stamp}`);
    const cAssessment = allRequirements(await getWorkspace(auditC))[0].assessmentId;
    const res = await upload(cAssessment, "client.txt", `client archive ${stamp}\n`, adminSession);
    expectStatus(res, 201, "upload");
    expectOk(await api("POST", `/clients/${orgAtt}/archive`, { session: adminSession }), "archive client");
    if ((await downloadOf(cAssessment, Number(res.json.id))).status !== 404) fail("download in an archived client");
    expectStatus(await listOf(cAssessment), 404, "list in an archived client");
    expectOk(await api("POST", `/clients/${orgAtt}/restore`, { session: adminSession }), "restore client");
    if ((await downloadOf(cAssessment, Number(res.json.id))).status !== 200) fail("not back after the restore");
  });

  await check("D", "attachments: copying an audit does not copy its attachments", async () => {
    const res = await api("POST", `/orgs/${orgA}/audits`, {
      session: attLead,
      body: { name: `ADV att copy ${stamp}`, auditDate: "2026-06-15", copyFromAuditId: auditAtt },
    });
    expectStatus(res, 201, "copy");
    const copied = allRequirements(await getWorkspace(Number(res.json.id))) as any[];
    if (copied.some((r) => r.attachments?.length)) fail("attachments were copied");
  });

  await check("D", "attachments: 21st file on one assessment -> 409 (EVIDENCE_MAX_PER_ASSESSMENT=20)", async () => {
    const quotaAudit = await createAudit(orgA, `ADV att count ${stamp}`);
    const target = allRequirements(await getWorkspace(quotaAudit))[0].assessmentId;
    for (let i = 0; i < 20; i += 1) {
      expectStatus(await upload(target, `f${i}.txt`, `file ${i} ${stamp}\n`, attLead), 201, `file ${i}`);
    }
    expectStatus(await upload(target, "f20.txt", `file 20 ${stamp}\n`, attLead), 409, "21st file");
  });

  await check("D", "attachments: audit byte quota -> 409, and a race for the last bytes has one winner", async () => {
    const db = await directDb();
    const quotaAudit = await createAudit(orgA, `ADV att quota ${stamp}`);
    const qReqs = allRequirements(await getWorkspace(quotaAudit));
    // A placeholder row (no file) takes all but 100 bytes of the default 500 MiB audit quota.
    const quotaBytes = Number(process.env.EVIDENCE_AUDIT_QUOTA_BYTES ?? 500 * 1024 * 1024);
    await db.query(
      `INSERT INTO assessment_attachments
         (audit_assessment_id, audit_id, org_id, storage_key, display_name, content_type, file_size_bytes,
          sha256_hex, uploaded_by)
       VALUES (?, ?, ?, UUID(), 'placeholder.pdf', 'application/pdf', ?, SHA2(?, 256), ?)`,
      [qReqs[0].assessmentId, quotaAudit, orgA, quotaBytes - 100, `placeholder ${stamp}`, adminId],
    );
    expectStatus(await upload(qReqs[1].assessmentId, "over.txt", "x".repeat(101), attLead), 409, "over quota");
    // Forced overlap: both uploads send half their body, wait until both handlers are streaming, then finish
    // together. Both passed every pre-check; the audit row lock lets exactly one take the last bytes.
    const racers = [
      rawRequest(uploadHead(qReqs[1].assessmentId, "race1.txt", attLead, "Transfer-Encoding: chunked"), 30_000),
      rawRequest(uploadHead(qReqs[2].assessmentId, "race2.txt", attAuditor2, "Transfer-Encoding: chunked"), 30_000),
    ];
    for (const [i, req] of racers.entries()) await req.write(chunkFrame(String(i).repeat(30)));
    await Bun.sleep(300);
    for (const [i, req] of racers.entries())
      await req.write(Buffer.concat([chunkFrame(String(i).repeat(30)), Buffer.from(CHUNKED_END)]));
    const statuses = (await Promise.all(racers.map((req) => req.status))).map((line) => line.split(" ")[1]).sort();
    if (statuses[0] !== "201" || statuses[1] !== "409") fail(`race statuses ${statuses.join(",")}`);
    await db.query(
      "UPDATE assessment_attachments SET archived_UTC = UTC_TIMESTAMP(3) WHERE audit_id = ? AND archived_UTC IS NULL",
      [quotaAudit],
    );
  });

  await check("D", "attachments: client byte quota across audits -> 409", async () => {
    const db = await directDb();
    const orgQuotaBytes = Number(process.env.EVIDENCE_ORG_QUOTA_BYTES ?? 5 * 1024 * 1024 * 1024);
    const holderAudit = await createAudit(orgA, `ADV att org quota holder ${stamp}`);
    const targetAudit = await createAudit(orgA, `ADV att org quota target ${stamp}`);
    const holder = allRequirements(await getWorkspace(holderAudit))[0].assessmentId;
    const target = allRequirements(await getWorkspace(targetAudit))[0].assessmentId;
    const [usedRows] = await db.query(
      "SELECT COALESCE(SUM(file_size_bytes), 0) AS used FROM assessment_attachments WHERE org_id = ? AND archived_UTC IS NULL",
      [orgA],
    );
    const used = Number((usedRows as Array<{ used: number | string }>)[0]?.used ?? 0);
    // A placeholder row in another audit takes all but 100 bytes of the client's quota.
    await db.query(
      `INSERT INTO assessment_attachments
         (audit_assessment_id, audit_id, org_id, storage_key, display_name, content_type, file_size_bytes,
          sha256_hex, uploaded_by)
       VALUES (?, ?, ?, UUID(), 'placeholder.pdf', 'application/pdf', ?, SHA2(?, 256), ?)`,
      [holder, holderAudit, orgA, orgQuotaBytes - used - 100, `org placeholder ${stamp}`, adminId],
    );
    try {
      const over = await upload(target, "over.txt", "x".repeat(101), attLead);
      expectStatus(over, 409, "over the client quota");
      if (!String(over.json?.error ?? "").includes("client")) fail(`message ${describe(over)}`);
      expectStatus(await upload(target, "fits.txt", "y".repeat(100), attLead), 201, "exactly at the client quota");
    } finally {
      await db.query(
        "UPDATE assessment_attachments SET archived_UTC = UTC_TIMESTAMP(3) WHERE audit_id IN (?, ?) AND archived_UTC IS NULL",
        [holderAudit, targetAudit],
      );
    }
  });

  await check("F", "attachments: per-user write limit -> 429 with retry-after (body unread)", async () => {
    // The bucket is checked before the assessment lookup, so a missing assessment still counts.
    const limit = Number(process.env.EVIDENCE_UPLOAD_LIMIT ?? 30);
    let limited: ApiResponse | null = null;
    for (let i = 0; i <= limit && !limited; i += 1) {
      const res = await upload(999_999_999, "f.txt", "x", attFlood);
      if (res.status === 429) limited = res;
      else if (res.status !== 404) fail(`attempt ${i + 1}: ${describe(res)}`);
    }
    if (!limited) fail(`no 429 after ${limit + 1} uploads`);
    if (!(limited as ApiResponse).headers.get("retry-after")) fail("429 lacks retry-after");
    // Removals share the bucket and say so.
    const del = await api("DELETE", `/assessments/${attA}/attachments/${pdfId}`, { session: attFlood });
    expectStatus(del, 429, "removal past the limit");
    if (!String(del.json?.error ?? "").includes("removal")) fail(`removal message ${describe(del)}`);
  });

  await check("D", "attachments: no .part files left after the attachment cases", async () => {
    const left = await partFiles();
    if (left.length) fail(`.part files left: ${left.join(",")}`);
  });

  // ================================================================ F. resource abuse (last)
  await check("F", "OPTIONS preflight carries x-content-type-options: nosniff", async () => {
    const res = await api("OPTIONS", "/clients", {
      headers: {
        origin: "http://127.0.0.1:1260",
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type,x-audit-fitsm",
      },
    });
    if (res.status >= 400) fail(`preflight failed: ${describe(res)}`);
    if (res.headers.get("x-content-type-options") !== "nosniff") fail("preflight lacks nosniff");
  });

  await check("F", "PDF export spam (15 rapid) -> at least one 429, no 5xx", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 15; i += 1) {
      const res = await api("POST", `/audits/${auditPdf}/exports/pdf`, {
        session: sessions.auditor,
        timeoutMs: 60_000,
      });
      statuses.push(res.status);
    }
    if (statuses.some((s) => s >= 500)) fail(`5xx among ${statuses.join(",")}`);
    if (!statuses.includes(429)) fail(`no 429 in ${statuses.join(",")}`);
  });
  await check("F", "stored PDFs per audit stay bounded (<= 10)", async () => {
    const res = await api("GET", `/audits/${auditPdf}/exports`, { session: adminSession });
    expectOk(res, "exports list");
    const count = Array.isArray(res.json) ? res.json.length : -1;
    if (count > 10 || count < 0) fail(`${count} stored PDFs`);
  });

  await check("F", "wrong current passwords on PUT /me/password -> 429 like failed logins, session kept", async () => {
    if (!pwSelfSession) skip("the password change case did not leave a session");
    // The (email, source) login bucket allows 10 failures per 15 min. The last successful change cleared it, so the
    // 11th wrong guess is the first refused one.
    let limited: ApiResponse | null = null;
    let attempts = 0;
    for (let i = 0; i < 12 && !limited; i += 1) {
      attempts += 1;
      const res = await api("PUT", "/me/password", {
        session: pwSelfSession,
        body: { currentPassword: `wrong-${i}`, newPassword: NEW_PASSWORD },
      });
      if (res.status === 429) limited = res;
      else if (res.status !== 400) fail(`attempt ${attempts}: ${describe(res)}`);
    }
    if (!limited) fail(`no 429 after ${attempts} wrong current passwords`);
    if (!(limited as ApiResponse).headers.get("retry-after")) fail("429 lacks retry-after");
    expectOk(await api("GET", "/me", { session: pwSelfSession }), "session after the limit");
  });

  await check("F", "login flood on a throwaway email -> 429 with retry-after, nosniff, CSP", async () => {
    if (skipLoginFlood) skip("ADVERSARIAL_SKIP_LOGIN_FLOOD=1");
    // The 429 can come from the per-IP or the per-(email, IP) bucket; both are persistent (MariaDB) and survive
    // an API restart. The throwaway email has no trusted sources, so the global email backstop applies as well.
    const email = emailFor("flood");
    let limited: ApiResponse | null = null;
    let attempts = 0;
    for (let i = 0; i < 31 && !limited; i += 1) {
      attempts += 1;
      const res = await api("POST", "/auth/login", { body: { email, password: `wrong-${i}` } });
      if (res.status === 429) limited = res;
      else if (res.status !== 401) fail(`attempt ${attempts}: ${describe(res)}`);
    }
    if (!limited) fail(`no 429 after ${attempts} failed logins`);
    const res = limited as ApiResponse;
    if (!res.headers.get("retry-after")) fail("429 lacks retry-after");
    if (res.headers.get("x-content-type-options") !== "nosniff") fail("429 lacks nosniff");
    if (!res.headers.get("content-security-policy")) fail("429 lacks content-security-policy");
  });

  let floodLimited: ApiResponse | null = null;
  await check("F", "general request flood (310 GET /health in 1 min) -> 429 with retry-after", async () => {
    // Defaults (config.ts): 300 requests per IP+method+route per 60 s, 1200 per IP overall.
    const total = 310;
    const statuses: number[] = [];
    for (let i = 0; i < total && !floodLimited; i += 50) {
      const batch = await Promise.all(
        Array.from({ length: Math.min(50, total - i) }, () => api("GET", "/health", { timeoutMs: 30_000 })),
      );
      for (const res of batch) {
        statuses.push(res.status);
        if (res.status === 429 && !floodLimited) floodLimited = res;
      }
    }
    if (statuses.some((s) => s >= 500)) fail("5xx during flood");
    if (!floodLimited) fail(`no 429 after ${statuses.length} requests`);
    if (!(floodLimited as ApiResponse).headers.get("retry-after")) fail("429 lacks retry-after");
  });
  await check("F", "general-limiter 429 carries nosniff + CSP", async () => {
    if (!floodLimited) fail("flood produced no 429 to inspect");
    const res = floodLimited as ApiResponse;
    if (res.headers.get("x-content-type-options") !== "nosniff") fail("429 lacks nosniff");
    if (!res.headers.get("content-security-policy")) fail("429 lacks content-security-policy");
  });
};

const printSummary = (): void => {
  const cats: Category[] = ["A", "B", "D", "E", "F"];
  console.log("");
  for (const r of results) {
    const tag = r.outcome === "PASS" ? "PASS" : r.outcome === "SKIP" ? "SKIP" : "FAIL";
    console.log(`${tag} [${r.category}] ${r.name}${r.detail ? `\n       -> ${r.detail}` : ""}`);
  }
  console.log("");
  console.log("Category | Pass | Fail | Skip");
  console.log("---------|------|------|-----");
  for (const cat of cats) {
    const of = (o: Outcome) => results.filter((r) => r.category === cat && r.outcome === o).length;
    console.log(
      `${cat.padEnd(8)} | ${String(of("PASS")).padStart(4)} | ${String(of("FAIL")).padStart(4)} | ${String(
        of("SKIP"),
      ).padStart(4)}`,
    );
  }
  const totals = (o: Outcome) => results.filter((r) => r.outcome === o).length;
  console.log(
    `Total    | ${String(totals("PASS")).padStart(4)} | ${String(totals("FAIL")).padStart(4)} | ${String(
      totals("SKIP"),
    ).padStart(4)}`,
  );
  console.log(`[adversarial] ${stampNow()} UTC done`);
};

let fatal = "";
try {
  await main();
} catch (error) {
  fatal = error instanceof Error ? `${error.message}` : String(error);
  console.error(`[adversarial] setup or suite aborted: ${fatal}`);
}
printSummary();
process.exit(fatal || results.some((r) => r.outcome === "FAIL") ? 1 : 0);

export {};
