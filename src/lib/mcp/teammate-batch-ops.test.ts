/**
 * Teammate write ops: create_client as a tool, and client, pipeline and team
 * writes inside batch_apply. Real helpers on the throwaway SQLite db from
 * test-db.ts; only the db factory and the Slack post are mocked.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Client as LibsqlClient } from "@libsql/client";
import {
  createTestDb,
  seedTestDb,
  cleanupTestDb,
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

const postMutationUpdate = vi.fn().mockResolvedValue(undefined);
vi.mock("@/lib/slack/updates-channel", () => ({
  postMutationUpdate: (...args: unknown[]) => postMutationUpdate(...args),
}));

type ToolHandler = (params: Record<string, unknown>) => Promise<{
  content: [{ type: "text"; text: string }];
}>;
const tools = new Map<string, ToolHandler>();

vi.mock("@modelcontextprotocol/sdk/server/mcp.js", () => ({
  McpServer: class {
    tool(name: string, _desc: string, _schema: unknown, handler: ToolHandler) {
      tools.set(name, handler);
    }
  },
}));

beforeEach(async () => {
  const created = await createTestDb();
  testDb = created.db;
  libsqlClient = created.client;
  dbPath = created.dbPath;
  await seedTestDb(libsqlClient);
  postMutationUpdate.mockClear();
  tools.clear();
  const { registerRunwayTools } = await import("./runway-tools");
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  registerRunwayTools(new McpServer({ name: "test", version: "1.0.0" }));
});

afterEach(() => {
  libsqlClient.close();
  cleanupTestDb(dbPath);
  vi.resetModules();
});

async function batch(batchId: string, ops: Array<{ tool: string; args: Record<string, unknown> }>) {
  const res = await tools.get("batch_apply")!({ batchId, updatedBy: `pat:${batchId}`, ops, haltOnError: true });
  return JSON.parse(res.content[0].text);
}

async function sql(query: string) {
  return (await libsqlClient.execute(query)).rows;
}

// One good op per new dispatch entry, the audit type it writes, and a bad
// variant the helper rejects.
const CASES: Array<{
  tool: string;
  args: Record<string, unknown>;
  updateType: string;
  bad: Record<string, unknown>;
}> = [
  {
    tool: "create_client",
    args: { name: "Acme Co", slug: "acme-co" },
    updateType: "new-client",
    bad: { name: "Dup", slug: "convergix" },
  },
  {
    tool: "update_client_field",
    args: { clientSlug: "convergix", field: "contractStatus", newValue: "signed" },
    updateType: "client-field-change",
    bad: { clientSlug: "no-such-client", field: "contractStatus", newValue: "signed" },
  },
  {
    tool: "create_pipeline_item",
    args: { clientSlug: "bonterra", name: "Phase 2 SOW", status: "scoping" },
    updateType: "new-pipeline-item",
    bad: { clientSlug: "no-such-client", name: "X" },
  },
  {
    tool: "update_pipeline_item",
    args: { clientSlug: "convergix", pipelineName: "SOW Expansion", field: "status", newValue: "signed" },
    updateType: "pipeline-field-change",
    bad: { clientSlug: "convergix", pipelineName: "Nothing Like It", field: "status", newValue: "signed" },
  },
  {
    tool: "delete_pipeline_item",
    args: { clientSlug: "bonterra", pipelineName: "Annual Renewal" },
    updateType: "delete-pipeline-item",
    bad: { clientSlug: "bonterra", pipelineName: "Nothing Like It" },
  },
  {
    tool: "create_team_member",
    args: { name: "Pat", fullName: "Pat Quinn", roleCategory: "pm" },
    updateType: "new-team-member",
    bad: { name: "Kathy" },
  },
  {
    tool: "update_team_member",
    args: { memberName: "Lane", field: "title", newValue: "Executive Creative Director" },
    updateType: "team-member-change",
    bad: { memberName: "Nobody Atall", field: "title", newValue: "X" },
  },
];

describe("create_client tool", () => {
  it("creates the client and writes a new-client audit row", async () => {
    const res = await tools.get("create_client")!({ name: "Acme Co", slug: "acme-co", updatedBy: "tester" });
    expect(res.content[0].text).toContain("Acme Co");
    expect(await sql(`SELECT name FROM clients WHERE slug = 'acme-co'`)).toHaveLength(1);
    const audit = await getAuditRecords(testDb, { updateType: "new-client" });
    expect(audit).toHaveLength(1);
    expect(audit[0].updatedBy).toBe("tester");
    expect(postMutationUpdate).toHaveBeenCalledTimes(1);
  });

  it("rejects a malformed slug and writes nothing", async () => {
    const before = await countAuditRecords(testDb);
    for (const slug of ["Acme Co", "ACME", "acme--co", "-acme", "acme_co", ""]) {
      const res = await tools.get("create_client")!({ name: "Acme", slug, updatedBy: "tester" });
      expect(res.content[0].text).toMatch(/Invalid client slug/);
    }
    expect(await sql(`SELECT id FROM clients`)).toHaveLength(4);
    expect(await countAuditRecords(testDb)).toBe(before);
  });

  it("rejects a slug that already exists", async () => {
    const res = await tools.get("create_client")!({ name: "Again", slug: "convergix", updatedBy: "tester" });
    expect(res.content[0].text).toMatch(/already exists/);
    expect(await sql(`SELECT id FROM clients WHERE slug = 'convergix'`)).toHaveLength(1);
  });
});

describe("new batch_apply dispatch entries", () => {
  for (const c of CASES) {
    it(`${c.tool}: audit row carries the batch id and updatedBy, and nothing posts to Slack`, async () => {
      const batchId = `teammate-${c.tool}`;
      const out = await batch(batchId, [{ tool: c.tool, args: c.args }]);
      expect(out.ok, JSON.stringify(out)).toBe(true);
      const rows = (await getAuditRecords(testDb, { updateType: c.updateType })).filter(
        (r) => r.batchId === batchId,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].updatedBy).toBe(`pat:${batchId}`);
      expect(postMutationUpdate).not.toHaveBeenCalled();

      const { getBatchContents, findUpdates } = await import("@/lib/runway/operations");
      const contents = await getBatchContents(batchId);
      expect(contents.totalUpdates).toBe(1);
      const found = await findUpdates({ batchId });
      expect(found.map((u) => u.updateType)).toEqual([c.updateType]);
    });

    it(`${c.tool}: a helper error halts the batch before the next op`, async () => {
      const batchId = `teammate-halt-${c.tool}`;
      const out = await batch(batchId, [
        { tool: c.tool, args: c.bad },
        { tool: "update_client_field", args: { clientSlug: "lppc", field: "contractTerm", newValue: "12 months" } },
      ]);
      expect(out.ok).toBe(false);
      expect(out.data.results).toHaveLength(1);
      expect(out.data.results[0].ok).toBe(false);
      // The helper rejected it; an unknown-tool refusal would not count.
      expect(out.data.results[0].error).not.toMatch(/Unknown tool/);
      expect(await sql(`SELECT contract_term FROM clients WHERE slug = 'lppc'`)).toEqual([
        expect.objectContaining({ contract_term: null }),
      ]);
      expect((await getAuditRecords(testDb)).filter((r) => r.batchId === batchId)).toHaveLength(0);
    });
  }

  it("runs a mixed teammate batch in order with one batch id", async () => {
    const batchId = "teammate-mixed";
    const out = await batch(batchId, [
      { tool: "create_client", args: { name: "Acme Co", slug: "acme-co" } },
      { tool: "create_pipeline_item", args: { clientSlug: "acme-co", name: "Pilot SOW" } },
      { tool: "update_client_field", args: { clientSlug: "acme-co", field: "contractStatus", newValue: "unsigned" } },
    ]);
    expect(out.ok, JSON.stringify(out)).toBe(true);
    const { findUpdates } = await import("@/lib/runway/operations");
    const found = await findUpdates({ batchId });
    expect(found.map((u) => u.updateType).sort()).toEqual(
      ["client-field-change", "new-client", "new-pipeline-item"],
    );
    expect(postMutationUpdate).not.toHaveBeenCalled();
  });

  it("create_team_member in a batch tags its audit row with source mcp, like the single tool", async () => {
    const out = await batch("teammate-source", [{ tool: "create_team_member", args: { name: "Pat" } }]);
    expect(out.ok, JSON.stringify(out)).toBe(true);
    const rows = (await getAuditRecords(testDb, { updateType: "new-team-member" })).filter(
      (r) => r.batchId === "teammate-source",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].source).toBe("mcp");
  });
});
