/**
 * Two clients with the same week item title in one week. A title-only write
 * must refuse as ambiguous; clientSlug narrows the lookup to one client.
 * Real helpers on the throwaway SQLite db from test-db.ts.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Client as LibsqlClient } from "@libsql/client";
import {
  createTestDb,
  seedTestDb,
  cleanupTestDb,
  getWeekItem,
  countAuditRecords,
  getAuditRecords,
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
const tools = new Map<string, ToolHandler>();

vi.mock("@modelcontextprotocol/sdk/server/mcp.js", () => ({
  McpServer: class {
    tool(name: string, _desc: string, _schema: unknown, handler: ToolHandler) {
      tools.set(name, handler);
    }
  },
}));

const WEEK = "2026-04-13";

beforeEach(async () => {
  const created = await createTestDb();
  testDb = created.db;
  libsqlClient = created.client;
  dbPath = created.dbPath;
  await seedTestDb(libsqlClient);
  await libsqlClient.execute(
    `INSERT INTO week_items (id, project_id, client_id, week_of, date, title, category, owner, sort_order, created_at, updated_at) VALUES
     ('wi-cgx-cr', 'pj-cds', 'cl-convergix', '${WEEK}', '2026-04-14', 'Client Review', 'review', 'Kathy', 5, 0, 0),
     ('wi-bon-cr', 'pj-impact', 'cl-bonterra', '${WEEK}', '2026-04-15', 'Client  review', 'review', 'Jill', 6, 0, 0)`,
  );
  tools.clear();
  const { registerRunwayTools } = await import("@/lib/mcp/runway-tools");
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  registerRunwayTools(new McpServer({ name: "test", version: "1.0.0" }));
});

afterEach(() => {
  libsqlClient.close();
  cleanupTestDb(dbPath);
  vi.resetModules();
});

async function ops() {
  return import("./operations");
}

describe("week item title collisions across clients", () => {
  it("refuses a title-only update when two clients share the exact title, and writes nothing", async () => {
    const { updateWeekItemField } = await ops();
    const before = await countAuditRecords(testDb);
    const result = await updateWeekItemField({
      weekOf: WEEK,
      weekItemTitle: "Client Review",
      field: "owner",
      newValue: "Lane",
      updatedBy: "tester",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/Multiple week items/);
      expect(result.error).toContain("clientSlug");
    }
    expect((await getWeekItem(testDb, "wi-cgx-cr"))?.owner).toBe("Kathy");
    expect((await getWeekItem(testDb, "wi-bon-cr"))?.owner).toBe("Jill");
    expect(await countAuditRecords(testDb)).toBe(before);
  });

  it("refuses a title-only delete when two clients share the exact title", async () => {
    const { deleteWeekItem } = await ops();
    const result = await deleteWeekItem({ weekOf: WEEK, weekItemTitle: "client review", updatedBy: "tester" });
    expect(result.ok).toBe(false);
    expect(await getWeekItem(testDb, "wi-cgx-cr")).not.toBeNull();
    expect(await getWeekItem(testDb, "wi-bon-cr")).not.toBeNull();
  });

  it("clientSlug narrows the update to that client's row", async () => {
    const { updateWeekItemField } = await ops();
    const result = await updateWeekItemField({
      weekOf: WEEK,
      weekItemTitle: "Client Review",
      clientSlug: "bonterra",
      field: "owner",
      newValue: "Lane",
      updatedBy: "tester",
    });
    expect(result.ok).toBe(true);
    expect((await getWeekItem(testDb, "wi-bon-cr"))?.owner).toBe("Lane");
    expect((await getWeekItem(testDb, "wi-cgx-cr"))?.owner).toBe("Kathy");
  });

  it("clientSlug narrows the delete to that client's row", async () => {
    const { deleteWeekItem } = await ops();
    const result = await deleteWeekItem({
      weekOf: WEEK,
      weekItemTitle: "Client Review",
      clientSlug: "convergix",
      updatedBy: "tester",
    });
    expect(result.ok).toBe(true);
    expect(await getWeekItem(testDb, "wi-cgx-cr")).toBeNull();
    expect(await getWeekItem(testDb, "wi-bon-cr")).not.toBeNull();
  });

  it("an unknown clientSlug errors and writes nothing", async () => {
    const { updateWeekItemField } = await ops();
    const before = await countAuditRecords(testDb);
    const result = await updateWeekItemField({
      weekOf: WEEK,
      weekItemTitle: "Client Review",
      clientSlug: "no-such-client",
      field: "owner",
      newValue: "Lane",
      updatedBy: "tester",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("no-such-client");
    expect(await countAuditRecords(testDb)).toBe(before);
  });

  it("a unique exact title still resolves without clientSlug", async () => {
    const { updateWeekItemField } = await ops();
    const result = await updateWeekItemField({
      weekOf: WEEK,
      weekItemTitle: "CDS Copy Review",
      field: "owner",
      newValue: "Lane",
      updatedBy: "tester",
    });
    expect(result.ok).toBe(true);
    expect((await getWeekItem(testDb, "wi-cds-review"))?.owner).toBe("Lane");
  });

  it("update_week_item MCP tool passes clientSlug through", async () => {
    const res = await tools.get("update_week_item")!({
      weekOf: WEEK,
      weekItemTitle: "Client Review",
      clientSlug: "bonterra",
      field: "owner",
      newValue: "Ronan",
      updatedBy: "tester",
    });
    expect(res.content[0].text).not.toMatch(/Multiple week items/);
    expect((await getWeekItem(testDb, "wi-bon-cr"))?.owner).toBe("Ronan");
  });

  it("delete_week_item MCP tool passes clientSlug through", async () => {
    await tools.get("delete_week_item")!({
      weekOf: WEEK,
      weekItemTitle: "Client Review",
      clientSlug: "bonterra",
      updatedBy: "tester",
    });
    expect(await getWeekItem(testDb, "wi-bon-cr")).toBeNull();
    expect(await getWeekItem(testDb, "wi-cgx-cr")).not.toBeNull();
  });

  it("batch_apply update_week_item halts on the collision and resolves with clientSlug", async () => {
    const batch = tools.get("batch_apply")!;
    const refused = JSON.parse(
      (await batch({
        batchId: "wi-collide-1",
        updatedBy: "pat:wi-collide-1",
        ops: [{ tool: "update_week_item", args: { weekOf: WEEK, weekItemTitle: "Client Review", field: "owner", newValue: "Lane" } }],
      })).content[0].text,
    );
    expect(refused.ok).toBe(false);
    const applied = JSON.parse(
      (await batch({
        batchId: "wi-collide-2",
        updatedBy: "pat:wi-collide-2",
        ops: [{ tool: "update_week_item", args: { weekOf: WEEK, weekItemTitle: "Client Review", clientSlug: "convergix", field: "owner", newValue: "Lane" } }],
      })).content[0].text,
    );
    expect(applied.ok).toBe(true);
    expect((await getWeekItem(testDb, "wi-cgx-cr"))?.owner).toBe("Lane");
    expect((await getWeekItem(testDb, "wi-bon-cr"))?.owner).toBe("Jill");
    const tagged = (await getAuditRecords(testDb)).filter((r) => r.batchId === "wi-collide-2");
    expect(tagged.length).toBeGreaterThan(0);
  });
});
