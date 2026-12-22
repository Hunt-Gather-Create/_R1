/**
 * batch_apply: runs a sequence of write ops under one batch id.
 *
 * Each op calls the same helper its single tool calls, so every validator
 * runs. withBatchId tags the audit rows with the batch id. Helpers never post
 * to Slack; only the single tool wrappers do, and a batch skips them.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  updateProjectStatus,
  addProject,
  updateProjectField,
  overrideProjectDate,
  setProjectParent,
  createWeekItem,
  updateWeekItemField,
  deleteProject,
  deleteWeekItem,
  createClient,
  updateClientField,
  createPipelineItem,
  updatePipelineItem,
  deletePipelineItem,
  createTeamMember,
  updateTeamMember,
} from "@/lib/runway/operations";
import { withBatchId } from "@/lib/runway/runway-als";
import { textResult } from "./runway-tool-results";

export type BatchOpHandler = (args: Record<string, unknown>) => Promise<{
  ok: boolean;
  message?: string;
  error?: string;
  data?: unknown;
}>;

type ArgsOf<F extends (...a: never[]) => unknown> = Parameters<F>[0];

export const BATCH_DISPATCH: Record<string, BatchOpHandler> = {
  update_project_field: (args) =>
    updateProjectField(args as unknown as ArgsOf<typeof updateProjectField>),
  update_project_status: (args) =>
    updateProjectStatus(args as unknown as ArgsOf<typeof updateProjectStatus>),
  add_project: (args) => addProject(args as unknown as ArgsOf<typeof addProject>),
  delete_project: (args) => deleteProject(args as unknown as ArgsOf<typeof deleteProject>),
  create_week_item: (args) => createWeekItem(args as unknown as ArgsOf<typeof createWeekItem>),
  update_week_item: (args) =>
    updateWeekItemField(args as unknown as ArgsOf<typeof updateWeekItemField>),
  delete_week_item: (args) => deleteWeekItem(args as unknown as ArgsOf<typeof deleteWeekItem>),
  override_project_date: (args) =>
    overrideProjectDate(args as unknown as ArgsOf<typeof overrideProjectDate>),
  set_project_parent: (args) =>
    setProjectParent(args as unknown as ArgsOf<typeof setProjectParent>),
  create_client: (args) => createClient(args as unknown as ArgsOf<typeof createClient>),
  update_client_field: (args) =>
    updateClientField(args as unknown as ArgsOf<typeof updateClientField>),
  create_pipeline_item: (args) =>
    createPipelineItem(args as unknown as ArgsOf<typeof createPipelineItem>),
  update_pipeline_item: (args) =>
    updatePipelineItem(args as unknown as ArgsOf<typeof updatePipelineItem>),
  delete_pipeline_item: (args) =>
    deletePipelineItem(args as unknown as ArgsOf<typeof deletePipelineItem>),
  // The single tool tags source mcp on team creates; the batch op does the same.
  create_team_member: (args) =>
    createTeamMember({ ...args, source: "mcp" } as unknown as ArgsOf<typeof createTeamMember>),
  update_team_member: (args) =>
    updateTeamMember(args as unknown as ArgsOf<typeof updateTeamMember>),
};

export function registerBatchApplyTool(server: McpServer) {
  server.tool(
    "batch_apply",
    "Apply a sequence of mutation tools under a single batch_id. Audit rows are tagged with the batchId; Slack updates are suppressed for the batch. Ops execute sequentially to preserve audit ordering. Per-op MutationResponses are captured into results[]. haltOnError defaults true (abort on first failure); pass false to run every op regardless of failures. Recursive batch_apply is not allowed.",
    {
      batchId: z.string().describe("Unique batch identifier (e.g. 'wrapper-rebalance-2026-04-25')"),
      updatedBy: z.string().describe("Default updatedBy applied to every op (per-op args.updatedBy overrides)"),
      ops: z
        .array(
          z.object({
            tool: z.string().describe("Tool name from BATCH_DISPATCH (excludes batch_apply)"),
            args: z
              .record(z.string(), z.unknown())
              .describe("Arguments object for the tool"),
          }),
        )
        .describe("Sequence of operations"),
      haltOnError: z
        .boolean()
        .optional()
        .default(true)
        .describe("Abort on first failure (default true)"),
    },
    async ({ batchId, updatedBy, ops, haltOnError }) => {
      const results: Array<{
        tool: string;
        ok: boolean;
        message?: string;
        error?: string;
        data?: unknown;
      }> = [];
      // AsyncLocalStorage scopes the batch id to this async chain, so
      // concurrent batches never tag each other's audit rows.
      await withBatchId(batchId, async () => {
        for (const op of ops) {
          const handler = BATCH_DISPATCH[op.tool];
          if (!handler) {
            results.push({
              tool: op.tool,
              ok: false,
              error: `Unknown tool '${op.tool}' in batch dispatch.`,
            });
            if (haltOnError) break;
            continue;
          }
          const mergedArgs = { updatedBy, ...op.args };
          let r;
          try {
            r = await handler(mergedArgs);
          } catch (err) {
            results.push({
              tool: op.tool,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
            if (haltOnError) break;
            continue;
          }
          results.push({
            tool: op.tool,
            ok: r.ok,
            message: r.message,
            error: r.error,
            data: r.data,
          });
          if (!r.ok && haltOnError) break;
        }
      });
      const allOk = results.length > 0 && results.every((r) => r.ok);
      const failureCount = results.filter((r) => !r.ok).length;
      const payload = {
        ok: allOk,
        message: allOk
          ? `Batch '${batchId}' applied ${results.length} ops successfully.`
          : `Batch '${batchId}' completed with ${failureCount} failure(s) across ${results.length} op(s).`,
        data: { results },
      };
      return textResult(payload);
    },
  );
}
