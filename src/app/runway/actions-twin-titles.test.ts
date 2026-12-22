/**
 * Dashboard saves look the row up by id, then write by title. Two clients
 * with the same title in the same week must not block a save on either.
 * Real helpers on the throwaway SQLite db from test-db.ts.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Client as LibsqlClient } from "@libsql/client";
import {
  createTestDb,
  seedTestDb,
  cleanupTestDb,
  getWeekItem,
  type TestDb,
} from "@/lib/runway/test-db";

let testDb: TestDb;
let libsqlClient: LibsqlClient;
let dbPath: string;

vi.mock("@/lib/db/runway", () => ({
  getRunwayDb: () => testDb,
}));
vi.mock("@/lib/runway/require-gate", () => ({ requireRunwayGate: vi.fn(async () => {}) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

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
     ('wi-bon-cr', 'pj-impact', 'cl-bonterra', '${WEEK}', '2026-04-15', 'Client Review', 'review', 'Jill', 6, 0, 0)`,
  );
});

afterEach(() => {
  libsqlClient.close();
  cleanupTestDb(dbPath);
  vi.resetModules();
});

describe("dashboard saves on a title another client shares", () => {
  for (const [id, other] of [["wi-bon-cr", "wi-cgx-cr"], ["wi-cgx-cr", "wi-bon-cr"]]) {
    it(`the field save on ${id} succeeds and changes only that row`, async () => {
      const { updateWeekItemFieldsAction } = await import("./actions");
      const r = await updateWeekItemFieldsAction({
        weekItemId: id,
        fields: { owner: "Lane", notes: "moved" },
        updatedBy: "runway:dashboard:Pat",
      } as Parameters<typeof updateWeekItemFieldsAction>[0]);
      expect(r.ok, JSON.stringify(r)).toBe(true);
      const row = await getWeekItem(testDb, id);
      expect(row?.owner).toBe("Lane");
      expect(row?.notes).toBe("moved");
      const twin = await getWeekItem(testDb, other);
      expect(twin?.owner).not.toBe("Lane");
      expect(twin?.notes).toBeNull();
    });

    it(`the status checkbox on ${id} succeeds and changes only that row`, async () => {
      const { setWeekItemStatusAction } = await import("./actions");
      const r = await setWeekItemStatusAction({
        weekItemId: id,
        newStatus: "completed",
        editorName: "Pat",
      } as Parameters<typeof setWeekItemStatusAction>[0]);
      expect(r.ok, JSON.stringify(r)).toBe(true);
      expect((await getWeekItem(testDb, id))?.status).toBe("completed");
      expect((await getWeekItem(testDb, other))?.status).toBeNull();
    });
  }
});
