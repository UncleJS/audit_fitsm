// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS
import { beforeAll, describe, expect, it } from "bun:test";
import type { Queryable } from "../db";

// config.ts reads the environment at import time, so it is set before the dynamic import below. No database
// connection is opened: every query goes to the fake connection.
process.env.JWT_SECRET ??= "orgs-test-secret-not-for-production";
process.env.DB_PASSWORD ??= "orgs-test-password";

type OrgsModule = typeof import("./orgs");
let orgs: OrgsModule;
let isDuplicateKeyError: (error: unknown) => boolean;

beforeAll(async () => {
  orgs = await import("./orgs");
  ({ isDuplicateKeyError } = await import("../db"));
});

type Call = { sql: string; params: unknown[] };
type Responder = (sql: string, params: unknown[]) => unknown;

/** Records every statement and answers it with `respond` (rows for SELECT, a result header otherwise). */
const fakeConn = (respond: Responder) => {
  const calls: Call[] = [];
  const run = async (sql: unknown, params: unknown = []) => {
    const call = { sql: String(sql).replace(/\s+/g, " ").trim(), params: params as unknown[] };
    calls.push(call);
    return [respond(call.sql, call.params), []];
  };
  return { calls, conn: { query: run, execute: run } as unknown as Queryable };
};

const input = (overrides: Partial<import("./orgs").OrgUserCreateInput> = {}) => ({
  orgId: 3,
  email: "new.user@example.test",
  displayName: "New User",
  passwordHash: "$argon2id$hash",
  roleIds: [11, 12],
  createdBy: 1,
  callerIsSystemAdmin: false,
  ...overrides,
});

const isLockingRead = (sql: string) => /^SELECT/i.test(sql) && /FOR UPDATE/i.test(sql);

const noRevoke = async (): Promise<void> => undefined;

/** The one answer for every "cannot be added" case, so the reason never leaks. */
const expectGenericConflict = async (outcome: Promise<unknown>) => {
  let error: unknown = null;
  try {
    await outcome;
  } catch (rejection) {
    error = rejection;
  }
  expect(error).toBeInstanceOf(orgs.OrgWriteRejected);
  const rejected = error as InstanceType<OrgsModule["OrgWriteRejected"]>;
  expect(rejected.httpStatus).toBe(409);
  expect(rejected.body).toEqual({ error: "A user with this email address cannot be added to this client" });
};

describe("createOrAttachOrgUser", () => {
  it("inserts a new email without any locking read (no gap lock to deadlock on)", async () => {
    const { calls, conn } = fakeConn((sql) => {
      if (sql.startsWith("SELECT id FROM users WHERE active_email")) return [];
      if (sql.startsWith("INSERT INTO users")) return { insertId: 42, affectedRows: 1 };
      return { affectedRows: 1 };
    });
    let revoked = false;
    const result = await orgs.createOrAttachOrgUser(conn, input(), async () => {
      revoked = true;
    });

    expect(result).toEqual({ userId: 42, existingUser: false });
    expect(calls.some((call) => isLockingRead(call.sql))).toBe(false);
    expect(calls.filter((call) => call.sql.startsWith("INSERT INTO users"))).toHaveLength(1);
    const roleInserts = calls.filter((call) => call.sql.startsWith("INSERT INTO org_user_roles"));
    expect(roleInserts.map((call) => call.params)).toEqual([
      [3, 42, 11, 1],
      [3, 42, 12, 1],
    ]);
    expect(revoked).toBe(false);
  });

  it("lets the duplicate-key error of a lost race propagate (the route answers the generic 409)", async () => {
    const duplicate = Object.assign(new Error("Duplicate entry"), { code: "ER_DUP_ENTRY", errno: 1062 });
    const { calls, conn } = fakeConn((sql) => {
      if (sql.startsWith("SELECT id FROM users WHERE active_email")) return [];
      if (sql.startsWith("INSERT INTO users")) throw duplicate;
      return { affectedRows: 1 };
    });

    await expect(orgs.createOrAttachOrgUser(conn, input(), noRevoke)).rejects.toBe(duplicate);
    expect(isDuplicateKeyError(duplicate)).toBe(true);
    expect(calls.some((call) => call.sql.startsWith("INSERT INTO org_user_roles"))).toBe(false);
  });

  it("locks an existing account by primary key, grants roles and revokes its sessions", async () => {
    const { calls, conn } = fakeConn((sql) => {
      if (sql.startsWith("SELECT id FROM users WHERE active_email")) return [{ id: 7 }];
      if (sql.startsWith("SELECT id, (active_email = ?) AS still_active")) return [{ id: 7, still_active: 1 }];
      if (sql.includes("FROM org_user_roles our")) {
        return [{ org_id: 3, membership_archived_UTC: "2026-01-01 00:00:00", role_code: "auditor" }];
      }
      return { affectedRows: 1 };
    });
    const revoked: number[] = [];
    const result = await orgs.createOrAttachOrgUser(conn, input({ email: "Existing@Example.test" }), async (id) => {
      revoked.push(id);
    });

    expect(result).toEqual({ userId: 7, existingUser: true });
    const userLock = calls.find((call) => call.sql.startsWith("SELECT id, (active_email = ?) AS still_active"));
    expect(userLock?.sql).toContain("WHERE id = ? FOR UPDATE");
    expect(userLock?.params).toEqual(["Existing@Example.test", 7]);
    // The email lookup itself takes no lock.
    expect(isLockingRead(calls[0]?.sql ?? "")).toBe(false);
    expect(calls.some((call) => call.sql.startsWith("INSERT INTO users"))).toBe(false);
    expect(calls.filter((call) => call.sql.startsWith("INSERT INTO org_user_roles"))).toHaveLength(2);
    expect(revoked).toEqual([7]);
  });

  it("answers the generic 409 when the account stopped holding the email before it was locked", async () => {
    const { calls, conn } = fakeConn((sql) => {
      if (sql.startsWith("SELECT id FROM users WHERE active_email")) return [{ id: 7 }];
      if (sql.startsWith("SELECT id, (active_email = ?) AS still_active")) return [{ id: 7, still_active: null }];
      return { affectedRows: 1 };
    });

    await expectGenericConflict(orgs.createOrAttachOrgUser(conn, input(), noRevoke));
    expect(calls.some((call) => call.sql.startsWith("INSERT"))).toBe(false);
  });

  it("refuses an account that is active in another client with the same generic 409", async () => {
    const { calls, conn } = fakeConn((sql) => {
      if (sql.startsWith("SELECT id FROM users WHERE active_email")) return [{ id: 8 }];
      if (sql.startsWith("SELECT id, (active_email = ?) AS still_active")) return [{ id: 8, still_active: 1 }];
      if (sql.includes("FROM org_user_roles our")) {
        return [{ org_id: 99, membership_archived_UTC: null, role_code: "auditor", role_archived_UTC: null }];
      }
      return { affectedRows: 1 };
    });

    await expectGenericConflict(orgs.createOrAttachOrgUser(conn, input(), noRevoke));
    expect(calls.some((call) => call.sql.startsWith("INSERT"))).toBe(false);
  });
});
