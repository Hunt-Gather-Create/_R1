/**
 * updateProjectStatus moves status and category together, so one write can
 * cancel, complete or reopen a project. Runs the real helpers on the
 * throwaway SQLite db from test-db.ts; only the db factory and Slack are mocked.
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

vi.mock("@/lib/slack/updates-channel", () => ({
  postMutationUpdate: vi.fn().mockResolvedValue(undefined),
}));

type ToolHandler = (params: Record<string, unknown>) => Promise<{
  content: [{ type: "text"; text: string }];
}>;
let batchApply: ToolHandler;

vi.mock("@modelcontextprotocol/sdk/server/mcp.js", () => ({
  McpServer: class {
    tool(name: string, _desc: string, _schema: unknown, handler: ToolHandler) {
      if (name === "batch_apply") batchApply = handler;
    }
  },
}));

beforeEach(async () => {
  const created = await createTestDb();
  testDb = created.db;
  libsqlClient = created.client;
  dbPath = created.dbPath;
  await seedTestDb(libsqlClient);
  const { registerRunwayTools } = await import("@/lib/mcp/runway-tools");
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  registerRunwayTools(new McpServer({ name: "test", version: "1.0.0" }));
});

afterEach(() => {
  libsqlClient.close();
  cleanupTestDb(dbPath);
  vi.resetModules();
});

async function setStatus(params: Record<string, unknown>) {
  const { updateProjectStatus } = await import("./operations");
  return updateProjectStatus({
    clientSlug: "convergix",
    projectName: "CDS Messaging",
    updatedBy: "tester",
    ...params,
  } as Parameters<typeof updateProjectStatus>[0]);
}

async function categoryAudits() {
  const rows = await getAuditRecords(testDb, { updateType: "field-change" });
  return rows.filter((r) => r.metadata === JSON.stringify({ field: "category" }));
}

describe("updateProjectStatus terminal moves", () => {
  it("cancels an in-production and active project in one call", async () => {
    const result = await setStatus({ newStatus: "canceled" });
    expect(result.ok).toBe(true);
    const row = await getProject(testDb, "pj-cds");
    expect(row?.status).toBe("canceled");
    expect(row?.category).toBe("canceled");
  });

  it("completes an in-production and active project in one call", async () => {
    const result = await setStatus({ newStatus: "completed" });
    expect(result.ok).toBe(true);
    const row = await getProject(testDb, "pj-cds");
    expect(row?.status).toBe("completed");
    expect(row?.category).toBe("completed");
  });

  it("writes a status-change row and a category field-change row on cancel", async () => {
    await setStatus({ newStatus: "canceled" });
    const status = await getAuditRecords(testDb, { updateType: "status-change" });
    expect(status).toHaveLength(1);
    expect(status[0].previousValue).toBe("in-production");
    expect(status[0].newValue).toBe("canceled");
    const cat = await categoryAudits();
    expect(cat).toHaveLength(1);
    expect(cat[0].previousValue).toBe("active");
    expect(cat[0].newValue).toBe("canceled");
    expect(cat[0].projectId).toBe("pj-cds");
    expect(cat[0].updatedBy).toBe("tester");
  });

  it("reopens a canceled project with newStatus plus newCategory", async () => {
    await setStatus({ newStatus: "canceled" });
    const result = await setStatus({ newStatus: "in-production", newCategory: "active" });
    expect(result.ok).toBe(true);
    const row = await getProject(testDb, "pj-cds");
    expect(row?.status).toBe("in-production");
    expect(row?.category).toBe("active");
    const cat = await categoryAudits();
    expect(cat.map((r) => r.newValue)).toEqual(expect.arrayContaining(["canceled", "active"]));
  });

  it("still rejects a reopen out of canceled that leaves the category canceled", async () => {
    await setStatus({ newStatus: "canceled" });
    const result = await setStatus({ newStatus: "in-production" });
    expect(result.ok).toBe(false);
    const row = await getProject(testDb, "pj-cds");
    expect(row?.status).toBe("canceled");
  });

  it("rejects a mismatched explicit pair and writes nothing", async () => {
    const before = await countAuditRecords(testDb);
    const result = await setStatus({ newStatus: "canceled", newCategory: "active" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/incompatible|requires/i);
    const row = await getProject(testDb, "pj-cds");
    expect(row?.status).toBe("in-production");
    expect(row?.category).toBe("active");
    expect(await countAuditRecords(testDb)).toBe(before);
  });

  it("rejects an unknown newCategory value", async () => {
    const result = await setStatus({ newStatus: "blocked", newCategory: "garbage" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("garbage");
    const row = await getProject(testDb, "pj-cds");
    expect(row?.category).toBe("active");
  });

  it("treats a repeat cancel as a duplicate and adds no audit rows", async () => {
    await setStatus({ newStatus: "canceled" });
    const after1 = await countAuditRecords(testDb);
    const second = await setStatus({ newStatus: "canceled" });
    expect(second.ok).toBe(true);
    if (second.ok) expect(second.message).toMatch(/duplicate/i);
    expect(await countAuditRecords(testDb)).toBe(after1);
  });

  it("keeps the category and writes no category row for a non-terminal status", async () => {
    const result = await setStatus({ newStatus: "awaiting-client" });
    expect(result.ok).toBe(true);
    const row = await getProject(testDb, "pj-cds");
    expect(row?.status).toBe("awaiting-client");
    expect(row?.category).toBe("active");
    expect(await categoryAudits()).toHaveLength(0);
  });

  it("writes no category row when the category already matches", async () => {
    await libsqlClient.execute(`UPDATE projects SET category = 'completed', status = 'blocked' WHERE id = 'pj-cds'`);
    const result = await setStatus({ newStatus: "completed" });
    expect(result.ok).toBe(true);
    expect(await categoryAudits()).toHaveLength(0);
  });

  it("cancels through batch_apply with the batch id on both audit rows", async () => {
    const res = await batchApply({
      batchId: "cancel-batch-1",
      updatedBy: "pat:cancel-batch-1",
      ops: [
        {
          tool: "update_project_status",
          args: { clientSlug: "convergix", projectName: "CDS Messaging", newStatus: "canceled" },
        },
      ],
    });
    const parsed = JSON.parse(res.content[0].text);
    expect(parsed.ok).toBe(true);
    const row = await getProject(testDb, "pj-cds");
    expect(row?.category).toBe("canceled");
    const tagged = (await getAuditRecords(testDb)).filter((r) => r.batchId === "cancel-batch-1");
    expect(tagged.map((r) => r.updateType).sort()).toEqual(["field-change", "status-change"]);
    expect(tagged.every((r) => r.updatedBy === "pat:cancel-batch-1")).toBe(true);
  });
});
