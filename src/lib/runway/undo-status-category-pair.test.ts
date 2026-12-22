/**
 * A one-call cancel or complete writes a status row and a linked category
 * row. One undo must restore both, whichever row sorts first. Real helpers
 * on the throwaway SQLite db from test-db.ts.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Client as LibsqlClient } from "@libsql/client";
import {
  createTestDb,
  seedTestDb,
  cleanupTestDb,
  getProject,
  getAuditRecords,
  countAuditRecords,
  type TestDb,
} from "@/lib/runway/test-db";

let testDb: TestDb;
let libsqlClient: LibsqlClient;
let dbPath: string;

vi.mock("@/lib/db/runway", () => ({
  getRunwayDb: () => testDb,
}));

beforeEach(async () => {
  const created = await createTestDb();
  testDb = created.db;
  libsqlClient = created.client;
  dbPath = created.dbPath;
  await seedTestDb(libsqlClient);
});

afterEach(() => {
  libsqlClient.close();
  cleanupTestDb(dbPath);
  vi.resetModules();
});

const USER = "tester";

async function setStatus(newStatus: string, newCategory?: string, by = USER) {
  const { updateProjectStatus } = await import("./operations");
  const r = await updateProjectStatus({
    clientSlug: "convergix",
    projectName: "CDS Messaging",
    newStatus,
    newCategory,
    updatedBy: by,
  });
  expect(r.ok, JSON.stringify(r)).toBe(true);
}

async function undo() {
  const { undoLastChange } = await import("./operations");
  return undoLastChange({ updatedBy: USER });
}

async function pairRows() {
  const status = (await getAuditRecords(testDb, { updateType: "status-change" })).at(-1)!;
  const category = (await getAuditRecords(testDb, { updateType: "field-change" })).find(
    (r) => r.triggeredByUpdateId === status.id,
  );
  return { status, category };
}

// Same second for both rows, ids chosen so the given row sorts first under
// the undo scan's desc createdAt, desc id order.
async function forceOrder(first: "status" | "category") {
  const { status, category } = await pairRows();
  expect(category).toBeDefined();
  const statusId = first === "status" ? "zz-status" : "aa-status";
  const categoryId = first === "status" ? "aa-category" : "zz-category";
  await libsqlClient.execute({
    sql: `UPDATE updates SET created_at = 4102444800 WHERE id IN (?, ?)`,
    args: [status.id, category!.id],
  });
  await libsqlClient.execute({ sql: `UPDATE updates SET id = ? WHERE id = ?`, args: [categoryId, category!.id] });
  await libsqlClient.execute({ sql: `UPDATE updates SET id = ? WHERE id = ?`, args: [statusId, status.id] });
  await libsqlClient.execute({
    sql: `UPDATE updates SET triggered_by_update_id = ? WHERE id = ?`,
    args: [statusId, categoryId],
  });
}

describe("undo of a one-call status and category write", () => {
  it("links the category row to the status row", async () => {
    await setStatus("canceled");
    const { category } = await pairRows();
    expect(category?.metadata).toBe(JSON.stringify({ field: "category" }));
  });

  for (const terminal of ["canceled", "completed"]) {
    for (const first of ["status", "category"] as const) {
      it(`one undo after ${terminal} restores status and category, ${first} row sorting first`, async () => {
        await setStatus(terminal);
        await forceOrder(first);
        const r = await undo();
        expect(r.ok, JSON.stringify(r)).toBe(true);
        const row = await getProject(testDb, "pj-cds");
        expect(row?.status).toBe("in-production");
        expect(row?.category).toBe("active");
        const undos = await getAuditRecords(testDb, { updateType: "undo" });
        expect(undos).toHaveLength(2);
        const again = await undo();
        expect(again.ok).toBe(false);
      });
    }
  }

  it("one undo after a reopen restores canceled and canceled", async () => {
    await setStatus("canceled");
    await setStatus("in-production", "active");
    await forceOrder("category");
    const r = await undo();
    expect(r.ok, JSON.stringify(r)).toBe(true);
    const row = await getProject(testDb, "pj-cds");
    expect(row?.status).toBe("canceled");
    expect(row?.category).toBe("canceled");
  });

  it("refuses and writes nothing when the restored pair would be invalid", async () => {
    await setStatus("canceled");
    const { status } = await pairRows();
    await libsqlClient.execute({
      sql: `UPDATE updates SET previous_value = 'completed' WHERE id = ?`,
      args: [status.id],
    });
    const before = await countAuditRecords(testDb);
    const r = await undo();
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/Cannot undo/);
    const row = await getProject(testDb, "pj-cds");
    expect(row?.status).toBe("canceled");
    expect(row?.category).toBe("canceled");
    expect(await countAuditRecords(testDb)).toBe(before);
  });

  it("a status change with no category change still undoes one row", async () => {
    await setStatus("awaiting-client");
    const r = await undo();
    expect(r.ok).toBe(true);
    const row = await getProject(testDb, "pj-cds");
    expect(row?.status).toBe("in-production");
    expect(row?.category).toBe("active");
    expect(await getAuditRecords(testDb, { updateType: "undo" })).toHaveLength(1);
  });

  it("an unrelated single field change undoes as before", async () => {
    const { updateProjectField } = await import("./operations");
    const w = await updateProjectField({
      clientSlug: "convergix",
      projectName: "CDS Messaging",
      field: "owner",
      newValue: "Lane",
      updatedBy: USER,
    });
    expect(w.ok).toBe(true);
    const r = await undo();
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.data?.revertedTo).toBe("Kathy");
    const row = await getProject(testDb, "pj-cds");
    expect(row?.owner).toBe("Kathy");
    expect(row?.status).toBe("in-production");
    expect(await getAuditRecords(testDb, { updateType: "undo" })).toHaveLength(1);
  });
});

// Push another writer's rows a few seconds later, so "newer" never rests on
// a same-second id tiebreak.
async function laterRowsFor(by: string) {
  await libsqlClient.execute({
    sql: `UPDATE updates SET created_at = created_at + 10 WHERE updated_by = ?`,
    args: [by],
  });
}

describe("undo of a status and category pair refuses when another writer moved on", () => {
  it("refuses when another writer later changed the category, and leaves the project as it is", async () => {
    // Category can only change alone on a non-terminal status, so the pair here is one.
    await setStatus("awaiting-client", "awaiting-client");
    const { updateProjectField } = await import("./operations");
    const w = await updateProjectField({
      clientSlug: "convergix",
      projectName: "CDS Messaging",
      field: "category",
      newValue: "active",
      updatedBy: "other",
    });
    expect(w.ok, JSON.stringify(w)).toBe(true);
    await laterRowsFor("other");
    const before = await countAuditRecords(testDb);
    const r = await undo();
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/modified since/);
    const row = await getProject(testDb, "pj-cds");
    expect(row?.status).toBe("awaiting-client");
    expect(row?.category).toBe("active");
    expect(await countAuditRecords(testDb)).toBe(before);
  });

  it("refuses when another writer later changed the status, and leaves the project as it is", async () => {
    await setStatus("canceled");
    await setStatus("awaiting-client", "active", "other");
    await laterRowsFor("other");
    const before = await countAuditRecords(testDb);
    const r = await undo();
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/modified since/);
    const row = await getProject(testDb, "pj-cds");
    expect(row?.status).toBe("awaiting-client");
    expect(row?.category).toBe("active");
    expect(await countAuditRecords(testDb)).toBe(before);
  });
});
