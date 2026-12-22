/**
 * A Slack modal task edit finds the row by id, then writes by title. Two
 * clients with the same title in the same week must not block the edit or
 * move the other client's row. Real helpers on the throwaway SQLite db;
 * the validator, Slack client, Inngest client and counters are stubbed.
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

const mockValidate = vi.fn();
vi.mock("@/lib/slack/modals/validate-submission", () => ({
  validateModalSubmission: (p: unknown) => mockValidate(p),
}));
vi.mock("@/lib/slack/modals/multi-detect", () => ({
  reEmitButtonsAfterParentSave: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/slack/modals/observability", () => ({
  recordProposalLifecycleTransition: vi.fn(),
  recordValidatorRejection: vi.fn(),
}));
vi.mock("@slack/web-api", () => {
  function FakeWebClient() {
    return {
      chat: {
        postMessage: vi.fn().mockResolvedValue({ ok: true, ts: "1.1" }),
        postEphemeral: vi.fn().mockResolvedValue({ ok: true }),
        update: vi.fn().mockResolvedValue({ ok: true }),
      },
    };
  }
  return { WebClient: FakeWebClient };
});

type Handler = (ctx: unknown) => Promise<unknown>;
let handler: Handler;
vi.mock("../client", () => ({
  inngest: {
    createFunction: (_c: unknown, _e: unknown, h: Handler) => {
      handler = h;
      return {};
    },
  },
}));

const WEEK = "2026-04-13";
const step = { run: async (_n: string, fn: () => Promise<unknown>) => fn() };
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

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
  mockValidate.mockReset();
  await import("./slack-modal-submit");
});

afterEach(() => {
  libsqlClient.close();
  cleanupTestDb(dbPath);
  vi.resetModules();
});

async function submitEdit(weekItemId: string, clientId: string) {
  const now = Math.floor(Date.now() / 1000);
  await libsqlClient.execute({
    sql: `INSERT INTO bot_modal_proposals (id, user_slack_id, channel_id, tool_name, kind, target_entity_id, target_entity_type, args, created_at, expires_at, status)
          VALUES (?, 'U_TEST', 'C_TEST', 'update_week_item', 'edit', ?, 'week_item', '{}', ?, ?, 'pending')`,
    args: [`prop-${weekItemId}`, weekItemId, now, now + 3600],
  });
  mockValidate.mockResolvedValue({
    ok: true,
    normalized: { clientId, title: "Client Review", owner: "Lane" },
    changedFields: ["owner"],
  });
  await handler({
    event: {
      data: {
        proposalId: `prop-${weekItemId}`,
        modalCallbackId: "runway_edit_task",
        stateValues: {},
        userId: "U_TEST",
        teamId: "T_TEST",
        channelId: "C_TEST",
        threadTs: null,
        triggerId: "trigger_test",
        submittedAt: new Date().toISOString(),
      },
    },
    step,
    logger,
  });
}

describe("slack modal task edit on a title another client shares", () => {
  for (const [id, clientId, other] of [
    ["wi-bon-cr", "cl-bonterra", "wi-cgx-cr"],
    ["wi-cgx-cr", "cl-convergix", "wi-bon-cr"],
  ]) {
    it(`editing ${id} changes only that row`, async () => {
      await submitEdit(id, clientId);
      expect((await getWeekItem(testDb, id))?.owner).toBe("Lane");
      expect((await getWeekItem(testDb, other))?.owner).not.toBe("Lane");
      const status = await libsqlClient.execute({
        sql: `SELECT status FROM bot_modal_proposals WHERE id = ?`,
        args: [`prop-${id}`],
      });
      expect(status.rows[0].status).toBe("submitted");
    });
  }
});
