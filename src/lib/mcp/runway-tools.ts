/** Runway MCP Tool Registrations — thin formatting layer over shared operations. */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  getClientsWithCounts,
  getClientDetail,
  getProjectsFiltered,
  getWeekItemsData,
  getWeekItemsByProject,
  getWeekItemsInRange,
  getOrphanWeekItems,
  getPersonWorkload,
  getProjectStatus,
  getPipelineData,
  getUpdatesData,
  findUpdates,
  getUpdateChain,
  getTeamMembersData,
  getClientContacts,
  getFlags,
  getDataHealth,
  getCurrentBatch,
  getBatchContents,
  getCascadeLog,
  getRowsChangedSince,
  updateProjectStatus,
  addProject,
  addUpdate,
  updateProjectField,
  overrideProjectDate,
  setProjectParent,
  createWeekItem,
  updateWeekItemField,
  undoLastChange,
  deleteProject,
  deleteWeekItem,
  getSectionsForProject,
  getWeekItemsForSection,
  createSection,
  updateSectionField,
  deleteSection,
  reparentWeekItemToSection,
  createPipelineItem,
  updatePipelineItem,
  deletePipelineItem,
  updateClientField,
  createTeamMember,
  updateTeamMember,
  getBatchId,
  validateEngagementType,
  validateIsoDateShape,
  validateWeekItemStatus,
  validateWeekItemCategory,
} from "@/lib/runway/operations";
import { getRetainerTeam } from "@/lib/runway/operations-reads-retainers";
import {
  foldChildDateRange,
  isSectionActionable,
} from "@/lib/runway/section-utils";
import { postMutationUpdate } from "@/lib/slack/updates-channel";
import { generateGanttShare } from "@/lib/runway/gantt/share-orchestrator";
import { withBatchId } from "@/lib/runway/runway-als";
import { L1_PROJECT_CATEGORIES_ARR } from "@/lib/runway/project-categories";

function textResult(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function textMessage(message: string) {
  return { content: [{ type: "text" as const, text: message }] };
}

function operationResultMessage(result: { ok: boolean; message?: string; error?: string }) {
  return textMessage(result.ok ? result.message! : result.error!);
}

/**
 * Mutation tool response helper — returns the human-readable message AND, when
 * a mutation produced structured data (cascadeDetail, reverseCascadeDetail,
 * auditId, before/after values), a JSON-encoded summary so callers can parse
 * the cascade outcome without scraping prose.
 *
 * Shape on success:
 *   "<message>\n\n<JSON.stringify({ data })>"
 * The JSON block is omitted when data is undefined. Error responses keep the
 * legacy plain-error-text contract. v4 convention (2026-04-21 / PR #86).
 */
function mutationResult(result: {
  ok: boolean;
  message?: string;
  error?: string;
  available?: string[];
  data?: Record<string, unknown>;
}) {
  if (!result.ok) return textMessage(result.error!);
  if (!result.data) return textMessage(result.message!);
  const payload = { message: result.message, data: result.data };
  return textResult(payload);
}

// Tool-boundary value validators are imported from
// @/lib/runway/operations (which re-exports from operations-utils):
//   - validateEngagementType — enum + clear sentinel
//   - validateIsoDateShape   — strict ISO YYYY-MM-DD + clear sentinel
//   - validateWeekItemStatus / validateWeekItemCategory — week-item enums
//
// The same validators run inside each helper, so a `batch_apply` op that
// bypasses the wrapper still gets full enforcement. One source of truth per
// concern — see operations-utils.ts §"Shared value validators".

export function registerRunwayTools(server: McpServer) {
  // ── Read tools ──────────────────────────────────────────

  server.tool(
    "get_clients",
    "List all clients. Returns objects with { id, name, slug, contractValue, contractStatus, contractTerm, team, projectCount, updatedAt }. Pass includeProjects=true to include a nested `projects` array with each client's full v4-enriched project rows (id, name, client, status, category, owner, resources, waitingOn, notes, staleDays, dueDate, startDate, endDate, engagementType, contractStart, contractEnd, updatedAt).",
    {
      includeProjects: z
        .boolean()
        .optional()
        .describe("When true, include each client's nested projects[] array. Default false."),
    },
    async ({ includeProjects }) => textResult(await getClientsWithCounts({ includeProjects })),
  );

  server.tool(
    "get_projects",
    "List L1 projects, optionally filtered. Returns { id, name, client, status, category, owner, resources, waitingOn, notes, staleDays, dueDate, startDate, endDate, engagementType, contractStart, contractEnd, parentProjectId, updatedAt }. Filter by clientSlug, exact status, owner substring, waitingOn substring, engagementType (exact — pass '__null__' to match projects with NULL engagement_type), or parentProjectId (exact — pass '__null__' to match top-level projects, or a wrapper's id to list its children).",
    {
      clientSlug: z.string().optional().describe("Filter by client slug (e.g. 'convergix')"),
      status: z.string().optional().describe("Exact status match (e.g. 'in-production', 'blocked', 'awaiting-client')"),
      owner: z.string().optional().describe("Filter by owner name (case-insensitive substring, e.g. 'Kathy')"),
      waitingOn: z.string().optional().describe("Filter by waitingOn name (case-insensitive substring, e.g. 'Daniel')"),
      engagementType: z
        .string()
        .optional()
        .describe(
          "Exact match on engagement_type (e.g. 'retainer', 'project', 'one-off'). Pass the sentinel '__null__' to narrow to projects with NULL engagement_type.",
        ),
      parentProjectId: z
        .string()
        .optional()
        .describe(
          "Exact match on parent_project_id (wrapper linkage — retainer or project umbrella). Pass a wrapper's id to list its child projects. Pass '__null__' to narrow to top-level L1s that are not nested under a wrapper.",
        ),
    },
    async ({ clientSlug, status, owner, waitingOn, engagementType, parentProjectId }) =>
      textResult(
        await getProjectsFiltered({ clientSlug, status, owner, waitingOn, engagementType, parentProjectId }),
      ),
  );

  server.tool(
    "get_retainer_team",
    "Return the deduplicated team across all deliverable L1s under a retainer wrapper. Input is the wrapper's id (get it from get_projects with engagementType='retainer'). Returns { wrapperId, wrapperName, clientName, childProjectCount, owner, team: [{ name, roles[], childProjectIds[] }] } or { error } if the id isn't a retainer. The wrapper's own `owner` is returned separately so callers can distinguish 'Retainer managed by <name>' from the working team. Use for questions like 'who's on the Convergix Retainer team.' Do NOT use for non-retainer projects — for those, read the project's resources field directly.",
    {
      wrapperId: z
        .string()
        .describe(
          "The retainer wrapper's project id (get it from get_projects with engagementType='retainer').",
        ),
    },
    async ({ wrapperId }) => textResult(await getRetainerTeam(wrapperId)),
  );

  server.tool(
    "get_week_items",
    "Get L2 week items for a specific week. Returns { id, projectId, clientId, date, dayOfWeek, title, account, category, status, owner, resources, notes, startDate, endDate, blockedBy, updatedAt }. Filter by person (owner OR resource — preferred for plate queries), owner only, resource only, status, or clientSlug. When weekOf is omitted, returns all weeks. All filters AND together.",
    {
      weekOf: z.string().optional().describe("ISO date of the Monday (e.g. '2026-04-06'). Omit to return all weeks."),
      owner: z.string().optional().describe("Filter by owner name only (case-insensitive substring, e.g. 'Kathy')"),
      resource: z.string().optional().describe("Filter by resource name only (case-insensitive substring, e.g. 'Roz')"),
      person: z.string().optional().describe("Filter where the person is owner OR resource (use this for plate queries, e.g. 'Kathy')"),
      status: z
        .string()
        .optional()
        .describe(
          "Exact status match. Valid values: 'in-progress', 'blocked', 'at-risk', 'completed', 'canceled', 'scheduled'. 'scheduled' is the default for new L2s (PR 88 Chunk D) and also matches legacy NULL-status rows during the rollout backfill (status IS NULL OR status = 'scheduled').",
        ),
      clientSlug: z
        .string()
        .optional()
        .describe("Narrow to week items whose client resolves from this slug (e.g. 'convergix')."),
    },
    async ({ weekOf, owner, resource, person, status, clientSlug }) =>
      textResult(await getWeekItemsData(weekOf, owner, resource, person, status, clientSlug)),
  );

  server.tool("get_week_items_by_project", "List all non-completed week items (L2s) under a given project id. Use for drill-down 'what's left on Convergix / CDS?' queries.", {
    projectId: z.string().describe("Project id (L1 id)"),
  }, async ({ projectId }) => textResult(await getWeekItemsByProject(projectId)));

  server.tool("get_pipeline", "List all pipeline/unsigned SOWs", {},
    async () => textResult(await getPipelineData()));

  server.tool(
    "get_updates",
    "Get recent update history. Returns an array of { client, updatedBy, updateType, previousValue, newValue, summary, createdAt }. Filter by clientSlug, a createdAt range via since/until (ISO), batchId (audit tag), updateType (exact), or projectName (substring).",
    {
      clientSlug: z.string().optional().describe("Filter by client slug"),
      limit: z.number().optional().default(20).describe("Max updates to return (default 20)"),
      since: z
        .string()
        .optional()
        .describe("ISO lower bound on createdAt (inclusive). e.g. '2026-04-01' or full ISO timestamp."),
      until: z
        .string()
        .optional()
        .describe("ISO upper bound on createdAt (inclusive)."),
      batchId: z
        .string()
        .optional()
        .describe("Exact match on updates.batch_id. Useful for inspecting a prior batch."),
      updateType: z
        .string()
        .optional()
        .describe(
          "Exact match on updates.update_type (e.g. 'status-change', 'field-change', 'cascade-status-change', 'cascade-date-change').",
        ),
      projectName: z
        .string()
        .optional()
        .describe("Case-insensitive substring match against the linked project name."),
    },
    async ({ clientSlug, limit, since, until, batchId, updateType, projectName }) =>
      textResult(
        await getUpdatesData({ clientSlug, limit, since, until, batchId, updateType, projectName }),
      ),
  );

  server.tool("get_team_members", "List team members, roles, and what they track", {},
    async () => textResult(await getTeamMembersData()));

  server.tool(
    "get_person_workload",
    "Get a person's workload bucketed per the v4 convention. Returns { person, ownedProjects: { inProgress, awaitingClient, blocked, onHold, completed } (L1s they own only — not items they resource on), weekItems: { overdue, thisWeek, nextWeek, later } (L2s they own OR resource on, with stub-filter hiding L2s whose parent L1 is awaiting-client), flags: { contractExpired (ClientRow[]), retainerRenewalDue (ProjectRow[]) }, totalProjects, totalActiveWeekItems }. Date buckets are Chicago-anchored. Use for 'what's on X's plate' questions — present the L2 buckets first, roll up L1 count at end, surface flags prominently.",
    { personName: z.string().describe("Person's name (e.g. 'Kathy', 'Roz')") },
    async ({ personName }) => textResult(await getPersonWorkload(personName)),
  );

  server.tool("get_project_status", "Drill down on a single engagement. Returns structured data: owner, status, engagement type, contract range, blockers, in-flight and upcoming L2s, team, recent updates, suggested actions.", {
    clientSlug: z.string().describe("Client slug (e.g. 'convergix')"),
    projectName: z.string().describe("Project name (fuzzy match)"),
  }, async ({ clientSlug, projectName }) => {
    const result = await getProjectStatus({ clientSlug, projectName });
    if (!result.ok) return textMessage(result.error);
    return textResult(result.status);
  });

  server.tool("get_client_contacts", "Get client-side contacts for a given client",
    { clientSlug: z.string().describe("Client slug") },
    async ({ clientSlug }) => {
      const result = await getClientContacts(clientSlug);
      if (!result) return textMessage(`Client '${clientSlug}' not found.`);
      return textResult(result);
    });

  // ── Tier 2 reads — deep views + audit drill-downs ───────

  server.tool(
    "get_client_detail",
    "Deep view of a single client. Returns { id, name, slug, nicknames, contractValue, contractTerm, contractStatus, team, clientContacts, createdAt, updatedAt, projects[] (full v4 rows with dueDate/startDate/endDate/engagementType/contractStart/contractEnd), pipelineItems[], recentUpdates[] (id, projectId, updatedBy, updateType, summary, previousValue, newValue, batchId, createdAt) }. Returns an error message when the slug is unknown.",
    {
      slug: z.string().describe("Client slug (e.g. 'convergix')"),
      recentUpdatesLimit: z
        .number()
        .optional()
        .describe("Cap on recentUpdates[]. Default 20."),
    },
    async ({ slug, recentUpdatesLimit }) => {
      const result = await getClientDetail(slug, { recentUpdatesLimit });
      if (!result) return textMessage(`Client '${slug}' not found.`);
      return textResult(result);
    },
  );

  server.tool(
    "get_orphan_week_items",
    "List week items whose projectId is null (unlinked L2s). Returns raw WeekItemRow[] with id, title, weekOf, date/startDate/endDate, owner, resources, status, category, clientId, etc. Useful for finding L2s that drifted off their parent L1 during imports or cascades.",
    {
      clientSlug: z
        .string()
        .optional()
        .describe("Narrow to orphan L2s for a single client slug (optional)."),
    },
    async ({ clientSlug }) => textResult(await getOrphanWeekItems(clientSlug)),
  );

  server.tool(
    "get_week_items_range",
    "List week items whose start_date (fallback to legacy `date`) falls within [fromDate, toDate] inclusive. Returns raw WeekItemRow[]. Filters: clientSlug (slug), owner (substring on owner column), category (exact enum match: delivery, review, kickoff, deadline, approval, launch).",
    {
      fromDate: z.string().describe("Inclusive lower bound — ISO YYYY-MM-DD."),
      toDate: z.string().describe("Inclusive upper bound — ISO YYYY-MM-DD."),
      clientSlug: z.string().optional().describe("Narrow to one client slug."),
      owner: z
        .string()
        .optional()
        .describe("Owner name substring (case-insensitive)."),
      category: z
        .string()
        .optional()
        .describe("Exact category (delivery, review, kickoff, deadline, approval, launch)."),
    },
    async ({ fromDate, toDate, clientSlug, owner, category }) =>
      textResult(await getWeekItemsInRange(fromDate, toDate, clientSlug, owner, category)),
  );

  server.tool(
    "find_updates",
    "Audit-trail search over the updates table. Returns AuditUpdate[] with { id, clientName, projectName, updatedBy, updateType, summary, previousValue, newValue, batchId, triggeredByUpdateId, createdAt }. All filters optional — lets callers walk the audit log by time window, batch, update type, person, or project name. Use this (not get_updates) when you need the update `id` or `triggeredByUpdateId` to follow a cascade.",
    {
      since: z.string().optional().describe("Inclusive lower bound on createdAt (ISO)."),
      until: z.string().optional().describe("Inclusive upper bound on createdAt (ISO)."),
      clientSlug: z.string().optional().describe("Narrow to one client slug."),
      updatedBy: z
        .string()
        .optional()
        .describe("Case-insensitive substring match on updates.updated_by."),
      updateType: z
        .string()
        .optional()
        .describe(
          "Exact match (e.g. 'status-change', 'field-change', 'cascade-status-change', 'cascade-date-change').",
        ),
      batchId: z.string().optional().describe("Exact match on updates.batch_id."),
      projectName: z
        .string()
        .optional()
        .describe("Case-insensitive substring match against the linked project's name."),
      limit: z.number().optional().describe("Hard cap on returned rows. Default 100."),
    },
    async (params) => textResult(await findUpdates(params)),
  );

  server.tool(
    "get_update_chain",
    "Walk the cascade audit linkage for a given update id. Returns { root: AuditUpdate | null, chain: AuditUpdate[] } — root is the ancestor with no triggeredByUpdateId, chain is every row from root to leaf ordered by createdAt ascending. Returns { root: null, chain: [] } when the id is missing.",
    {
      updateId: z
        .string()
        .describe("updates.id to follow. Typically obtained from find_updates or a mutation response's data.auditId."),
    },
    async ({ updateId }) => textResult(await getUpdateChain(updateId)),
  );

  // ── Tier 3 reads — observability & flags ────────────────

  server.tool(
    "get_flags",
    "Aggregate surface for every soft flag the board and bot raise: past-end L2s, stale L1s, waitingOn bottlenecks, today/tomorrow deadlines, resource conflicts, retainer renewals, expired contracts. Returns { flags: RunwayFlag[], retainerRenewalDue: RetainerRenewalPill[], contractExpired: ContractExpiredPill[] }. Narrow to one client via clientSlug or one person via personName (substring match on owner/waitingOn).",
    {
      clientSlug: z.string().optional().describe("Narrow to one client slug (matches Account.slug)."),
      personName: z
        .string()
        .optional()
        .describe("Narrow to flags where the owner or waitingOn person matches (substring)."),
    },
    async ({ clientSlug, personName }) => textResult(await getFlags({ clientSlug, personName })),
  );

  server.tool(
    "get_data_health",
    "Health snapshot of the Runway DB. Returns { totals: { projects, weekItems, clients, updates, pipelineItems }, orphans: { weekItemsWithoutProject, projectsWithoutClient, updatesWithDanglingTriggeredBy }, stale: { staleProjects (>=14d, excl. completed/on-hold), pastEndL2s (in-progress past end_date) }, batch: { activeBatchId, distinctBatchIdsLast7Days }, lastUpdateAt }. Use before/after cleanup batches to measure drift.",
    {},
    async () => textResult(await getDataHealth()),
  );

  server.tool(
    "get_current_batch",
    "Return the currently-active batch for THIS process. Returns { active: false } when not batching, otherwise { active: true, batchId, itemCount, startedAt, startedBy, mostRecentAt }. Batch state lives in module memory (not the DB), so this reflects the current request's scope.",
    {},
    async () => textResult(await getCurrentBatch()),
  );

  server.tool(
    "get_batch_contents",
    "Retrieve every audit row tagged with the given batchId, grouped by (client, project) and sorted within each group by createdAt ascending. Returns { batchId, totalUpdates, groups: [{ clientName, projectName, updates: BatchUpdateEntry[] }] }. Use to review what a batch did before/after publishing.",
    { batchId: z.string().describe("Batch id to inspect (e.g. 'cleanup-2026-04-18').") },
    async ({ batchId }) => textResult(await getBatchContents(batchId)),
  );

  server.tool(
    "get_cascade_log",
    "Recent cascade-generated audit rows within a time window, grouped by parent update id. Returns { windowMinutes, since, totalCascadeRows, groups: [{ parentUpdateId, parent, children: CascadeChildEntry[] }] }. Children are cascade-* updateType rows ordered by createdAt asc; groups ordered by most-recent child desc.",
    {
      windowMinutes: z
        .number()
        .optional()
        .describe("Look-back window in minutes. Default 60."),
    },
    async ({ windowMinutes }) => textResult(await getCascadeLog(windowMinutes)),
  );

  server.tool(
    "get_rows_changed_since",
    "Drift detection. Return rows in projects / weekItems / clients / pipelineItems whose updated_at is >= `since` (inclusive ISO timestamp). Returns { since, counts: { projects, weekItems, clients, pipelineItems }, projects: ProjectRow[], weekItems: WeekItemRow[], clients: ClientRow[], pipelineItems: PipelineItemRow[] } with full raw columns. Use to answer 'what changed since <timestamp>?' after a cleanup batch or to detect drift from a known snapshot. Narrow with `tables` (subset) or `clientSlug` (client_id match for the three scoped tables, slug match for clients).",
    {
      since: z
        .string()
        .describe("ISO timestamp. Inclusive >= comparison against each table's updated_at."),
      tables: z
        .array(z.enum(["projects", "weekItems", "clients", "pipelineItems"]))
        .optional()
        .describe("Optional subset of tables to query. Default: all four. Tables outside the filter return []."),
      clientSlug: z
        .string()
        .optional()
        .describe("Narrow to one client. Filters projects/weekItems/pipelineItems by client_id; filters clients by slug."),
    },
    async ({ since, tables, clientSlug }) =>
      textResult(await getRowsChangedSince(since, { tables, clientSlug })),
  );

  // ── Mutation tools — project ────────────────────────────

  server.tool(
    "update_project_status",
    "Change a project's status and log the update. On success returns { message, data } where data includes { clientName, projectName, previousStatus, newStatus, cascadedItems (string[] — legacy), cascadeDetail ([{ itemId, itemTitle, field, previousValue, newValue, auditId }]), auditId }. Status changes to terminal statuses (completed, canceled, on-hold) cascade to linked L2 week items.",
    {
      clientSlug: z.string().describe("Client slug (e.g. 'convergix')"),
      projectName: z.string().describe("Project name (fuzzy match)"),
      newStatus: z
        .enum([
          "in-production",
          "awaiting-client",
          "not-started",
          "blocked",
          "on-hold",
          "completed",
          "canceled",
        ])
        .describe("New status value"),
      newCategory: z
        .enum(L1_PROJECT_CATEGORIES_ARR)
        .optional()
        .describe("Category to write with the status. Omit on completed or canceled and it follows the status. Pass it to reopen, e.g. in-production plus active."),
      updatedBy: z.string().default("mcp").describe("Person making the update"),
      notes: z.string().optional().describe("Additional context"),
    },
    async (params) => {
      const result = await updateProjectStatus({ ...params, source: "mcp" });
      if (result.ok && !getBatchId()) {
        await postMutationUpdate({
          result,
          fallbackClientName: params.clientSlug,
          projectName: result.data?.projectName as string,
          updateText: `Status: ${result.data?.previousStatus} → ${result.data?.newStatus}`,
          updatedBy: params.updatedBy,
        });
      }
      return mutationResult(result);
    },
  );

  server.tool(
    "update_project_field",
    "Update a specific field on a project. On success returns { message, data } where data includes { clientName, projectName, field, previousValue, newValue, cascadedItems, cascadeDetail ([{ itemId, itemTitle, field: 'date', previousValue, newValue, auditId }] — only populated when field='dueDate'), auditId }. Setting `parentProjectId` nests a project under a wrapper (retainer or project umbrella — one-off parents rejected); pass an empty string to clear it. `engagementType` accepts 'retainer' | 'project' | 'one-off' | '' (clear); 'retainer' is L1-only — rejected on any project with a parent link (L2-never-retainer). `contractStart` / `contractEnd` accept ISO YYYY-MM-DD or '' (clear); helper enforces start < end when both are set.",
    {
      clientSlug: z.string().describe("Client slug"),
      projectName: z.string().describe("Project name (fuzzy match)"),
      field: z
        .enum([
          "name",
          "dueDate",
          "owner",
          "resources",
          "waitingOn",
          "notes",
          "parentProjectId",
          "engagementType",
          "contractStart",
          "contractEnd",
        ])
        .describe("Field to update"),
      newValue: z
        .string()
        .describe(
          "New value. Pass empty string to clear parentProjectId / engagementType / contractStart / contractEnd."
        ),
      updatedBy: z.string().default("mcp").describe("Person making the update"),
    },
    async (params) => {
      // Tool-boundary value validation — defense in depth ahead of dispatch.
      // Helper revalidates with the same shared validators so batch_apply
      // (which bypasses this wrapper) is also covered.
      if (params.field === "engagementType") {
        const v = validateEngagementType(params.newValue);
        if (!v.ok) return mutationResult({ ok: false, error: v.error });
      }
      if (params.field === "contractStart" || params.field === "contractEnd") {
        const v = validateIsoDateShape(params.newValue, params.field);
        if (!v.ok) return mutationResult({ ok: false, error: v.error });
      }

      const result = await updateProjectField({ ...params, source: "mcp" });
      if (result.ok && !getBatchId()) {
        await postMutationUpdate({
          result,
          fallbackClientName: params.clientSlug,
          projectName: result.data?.projectName as string,
          updateText: `${params.field} updated`,
          updatedBy: params.updatedBy,
        });
      }
      return mutationResult(result);
    },
  );

  server.tool("delete_project", "Delete a project from a client", {
    clientSlug: z.string().describe("Client slug"),
    projectName: z.string().describe("Project name (fuzzy match)"),
    updatedBy: z.string().default("mcp").describe("Person making the update"),
  }, async (params) => {
    const result = await deleteProject(params);
    if (!getBatchId()) {
      await postMutationUpdate({
        result,
        fallbackClientName: params.clientSlug,
        updateText: `Deleted project: ${params.projectName}`,
        updatedBy: params.updatedBy,
      });
    }
    return operationResultMessage(result);
  });

  server.tool("add_project", "Create a new project under a client. Optional v4 metadata: resources, waitingOn, engagementType ('retainer' | 'project' | 'one-off'), contractStart / contractEnd (ISO; helper enforces start < end), startDate / endDate (ISO), parentProjectId (retainer or project wrapper in the same client; cycle-checked; a nested project cannot itself be 'retainer').", {
    clientSlug: z.string().describe("Client slug"),
    name: z.string().describe("Project name"),
    status: z.string().optional().default("not-started"),
    category: z.string().optional().default("active"),
    owner: z.string().optional(),
    resources: z.string().optional(),
    waitingOn: z.string().optional(),
    notes: z.string().optional(),
    engagementType: z.string().optional().describe("'retainer' | 'project' | 'one-off'"),
    contractStart: z.string().optional().describe("ISO YYYY-MM-DD"),
    contractEnd: z.string().optional().describe("ISO YYYY-MM-DD"),
    startDate: z.string().optional().describe("ISO YYYY-MM-DD"),
    endDate: z.string().optional().describe("ISO YYYY-MM-DD"),
    parentProjectId: z.string().optional().describe("Wrapper project id (retainer or project umbrella, same client, no cycle)"),
    updatedBy: z.string().default("mcp").describe("Person adding the project"),
  }, async (params) => {
    // Tool-boundary validation — defense in depth. Helper revalidates with
    // the same shared validators so batch_apply (which bypasses this
    // wrapper) is also covered. Cross-field invariant + parentProjectId
    // validators still run inside the helper transaction.
    if (params.engagementType !== undefined) {
      const v = validateEngagementType(params.engagementType);
      if (!v.ok) return operationResultMessage({ ok: false, error: v.error });
    }
    for (const field of ["contractStart", "contractEnd", "startDate", "endDate"] as const) {
      const value = params[field];
      if (value !== undefined) {
        const v = validateIsoDateShape(value, field);
        if (!v.ok) return operationResultMessage({ ok: false, error: v.error });
      }
    }

    const result = await addProject({ ...params, source: "mcp" });
    if (!getBatchId()) {
      await postMutationUpdate({
        result,
        fallbackClientName: params.clientSlug,
        updateText: `New project: ${params.name}`,
        updatedBy: params.updatedBy,
      });
    }
    return operationResultMessage(result);
  });

  // ── Mutation tools — week items ─────────────────────────

  server.tool("create_week_item", "Add a new item to the weekly calendar. Multi-day spans use startDate + endDate; single-day items can use either `date` or `startDate`. blockedBy is a JSON array of week_item ids this item is blocked by.", {
    clientSlug: z.string().optional().describe("Client slug (if related to a client)"),
    projectName: z.string().optional().describe("Project name (fuzzy match)"),
    weekOf: z.string().optional().describe("ISO Monday date (auto-calculated from date if omitted)"),
    date: z.string().optional().describe("Exact date (ISO format)"),
    dayOfWeek: z.string().optional().describe("Day of the week (e.g. 'tuesday')"),
    title: z.string().describe("Week item title"),
    status: z.string().optional(),
    category: z.string().optional().describe("Category (delivery, review, kickoff, deadline, approval, launch)"),
    owner: z.string().optional(),
    resources: z.string().optional(),
    notes: z.string().optional(),
    startDate: z.string().optional().describe("ISO YYYY-MM-DD; takes precedence over `date` for v4 spans"),
    endDate: z.string().optional().describe("ISO YYYY-MM-DD; multi-day end"),
    blockedBy: z.string().optional().describe("JSON array of week_item ids this item is blocked by"),
    sectionId: z.string().optional().describe("Parent L3 section id. When set, the task's project/client are taken from the section (invariant 1); a conflicting clientSlug/projectName rejects."),
    taskNo: z.string().optional().describe("Sheet task number (e.g. '3.2'). Omit for Runway-born tasks — auto-appends when the section has numbered siblings, else stays null until sheet reconciliation."),
    updatedBy: z.string().default("mcp").describe("Person making the update"),
  }, async (params) => {
    // Tool-boundary date validation — defense in depth. Helper revalidates
    // with the same shared validators so batch_apply is also covered.
    for (const field of ["date", "startDate", "endDate"] as const) {
      const value = params[field];
      if (value !== undefined) {
        const v = validateIsoDateShape(value, field);
        if (!v.ok) return operationResultMessage({ ok: false, error: v.error });
      }
    }
    const result = await createWeekItem({ ...params, source: "mcp" });
    if (result.ok && !getBatchId() && result.data?.clientName) {
      await postMutationUpdate({
        result,
        fallbackClientName: params.clientSlug ?? "Calendar",
        updateText: `New week item: ${params.title}`,
        updatedBy: params.updatedBy,
      });
    }
    return operationResultMessage(result);
  });

  server.tool(
    "update_week_item",
    "Update a field on an existing week item. On success returns { message, data } where data includes { weekItemTitle, field, previousValue, newValue, clientName, reverseCascaded (boolean — legacy), reverseCascadeDetail ({ projectId, projectName, field: 'dueDate', previousDueDate, newDueDate, auditId } | null) for deadline-category date changes that back-propagate to the parent project, auditId }. Status enum: scheduled | in-progress | blocked | at-risk | completed | canceled (or empty string for null/scheduled). Category enum: delivery | review | kickoff | deadline | approval | launch.",
    {
      weekOf: z.string().describe("ISO Monday date"),
      weekItemTitle: z.string().describe("Week item title (fuzzy match)"),
      field: z
        .enum([
          "title",
          "status",
          "date",
          "dayOfWeek",
          "owner",
          "resources",
          "notes",
          "category",
          "startDate",
          "endDate",
          "blockedBy",
        ])
        .describe("Field to update"),
      newValue: z.string().describe("New value (empty string clears null-able fields)"),
      clientSlug: z.string().optional().describe("Narrow the title lookup to one client. Needed when two clients share a title that week."),
      updatedBy: z.string().default("mcp").describe("Person making the update"),
    },
    async (params) => {
      // Tool-boundary value validation — defense in depth ahead of dispatch.
      // Helper revalidates with the same shared validators so batch_apply
      // (which bypasses this wrapper) is also covered.
      if (params.field === "status") {
        const v = validateWeekItemStatus(params.newValue);
        if (!v.ok) return mutationResult({ ok: false, error: v.error });
      }
      if (params.field === "category") {
        const v = validateWeekItemCategory(params.newValue);
        if (!v.ok) return mutationResult({ ok: false, error: v.error });
      }
      if (
        params.field === "date" ||
        params.field === "startDate" ||
        params.field === "endDate"
      ) {
        const v = validateIsoDateShape(params.newValue, params.field);
        if (!v.ok) return mutationResult({ ok: false, error: v.error });
      }

      const result = await updateWeekItemField({ ...params, source: "mcp" });
      if (!getBatchId()) {
        await postMutationUpdate({
          result,
          fallbackClientName: "Calendar",
          updateText: `Week item "${params.weekItemTitle}": ${params.field} updated`,
          updatedBy: params.updatedBy,
        });
      }
      return mutationResult(result);
    },
  );

  server.tool("delete_week_item", "Remove a week item from the calendar", {
    weekOf: z.string().optional().describe("ISO Monday date"),
    weekItemTitle: z.string().optional().describe("Week item title (fuzzy match)"),
    clientSlug: z.string().optional().describe("Narrow the title lookup to one client"),
    id: z.string().optional().describe("Direct week item ID"),
    updatedBy: z.string().default("mcp").describe("Person making the update"),
  }, async (params) => {
    const result = await deleteWeekItem(params);
    if (!getBatchId()) {
      await postMutationUpdate({
        result,
        fallbackClientName: "Calendar",
        updateText: `Removed: ${params.weekItemTitle ?? params.id}`,
        updatedBy: params.updatedBy,
      });
    }
    return operationResultMessage(result);
  });

  // ── Section tools (L3, 4-level hierarchy) ───────────────

  server.tool(
    "get_sections",
    "List a project's L3 sections in sortOrder, each with its child tasks. A section with all 5 actionable fields (status, owner, resources, startDate, endDate) null is a pure grouping band; the response includes derivedStartDate/derivedEndDate (child rollup, computed at read time) for those. Any set field means the section is actionable and its own values stand.",
    {
      projectId: z.string().describe("Project id (L1 or L2)"),
    },
    async ({ projectId }) => {
      const rows = await getSectionsForProject(projectId);
      const enriched = await Promise.all(
        rows.map(async (s) => {
          const children = await getWeekItemsForSection(s.id);
          // Derive the range from the children already fetched — one query
          // per section, and the same fold the dashboard renders.
          const derived = foldChildDateRange(children);
          return {
            ...s,
            actionable: isSectionActionable(s),
            derivedStartDate: derived.startDate,
            derivedEndDate: derived.endDate,
            taskCount: children.length,
            tasks: children.map((c) => ({
              id: c.id, title: c.title, taskNo: c.taskNo, status: c.status,
              startDate: c.startDate, endDate: c.endDate, owner: c.owner,
            })),
          };
        }),
      );
      return textResult(enriched);
    },
  );

  server.tool(
    "create_section",
    "Create an L3 section under a project. Sections group tasks (e.g. 'Discovery', 'Design'). The 5 actionable fields are optional — set any of them to make the section actionable; omit all for a pure grouping band. Section status reuses the task enum: scheduled | in-progress | blocked | at-risk | completed | canceled.",
    {
      projectId: z.string().describe("Parent project id (L1 or L2)"),
      title: z.string().describe("Section title"),
      sortOrder: z.number().int().optional().describe("Position among the project's sections (default 0)"),
      notes: z.string().optional(),
      status: z.string().optional().describe("Actionable-optional; task enum reuse"),
      owner: z.string().optional().describe("Actionable-optional; also inherited by new child tasks (owner chain)"),
      resources: z.string().optional().describe("Actionable-optional; comma-separated with role tags"),
      startDate: z.string().optional().describe("Actionable-optional; ISO YYYY-MM-DD, manual only"),
      endDate: z.string().optional().describe("Actionable-optional; ISO YYYY-MM-DD, manual only"),
      updatedBy: z.string().default("mcp").describe("Person making the update"),
    },
    async (params) => {
      for (const field of ["startDate", "endDate"] as const) {
        const value = params[field];
        if (value !== undefined) {
          const v = validateIsoDateShape(value, field);
          if (!v.ok) return operationResultMessage({ ok: false, error: v.error });
        }
      }
      if (params.status !== undefined) {
        const v = validateWeekItemStatus(params.status);
        if (!v.ok) return operationResultMessage({ ok: false, error: v.error });
      }
      const result = await createSection({ ...params, source: "mcp" });
      return mutationResult(result);
    },
  );

  server.tool(
    "update_section",
    "Update a field on an L3 section. Setting any of status / owner / resources / startDate / endDate promotes the section to actionable (no separate promote verb); clearing them all (empty string) demotes it back to pure grouping. status='canceled' is a STATUS FLIP, not a delete — child tasks stay attached and the response reports how many open tasks remain (cancel them, move them, or leave them).",
    {
      sectionId: z.string().describe("Section id"),
      field: z
        .enum(["title", "sortOrder", "notes", "status", "owner", "resources", "startDate", "endDate"])
        .describe("Field to update"),
      newValue: z.string().describe("New value (empty string clears null-able fields)"),
      updatedBy: z.string().default("mcp").describe("Person making the update"),
    },
    async (params) => {
      if (params.field === "status" && params.newValue !== "") {
        const v = validateWeekItemStatus(params.newValue);
        if (!v.ok) return mutationResult({ ok: false, error: v.error });
      }
      if ((params.field === "startDate" || params.field === "endDate") && params.newValue !== "") {
        const v = validateIsoDateShape(params.newValue, params.field);
        if (!v.ok) return mutationResult({ ok: false, error: v.error });
      }
      const result = await updateSectionField({ ...params, source: "mcp" });
      return mutationResult(result);
    },
  );

  server.tool(
    "delete_section",
    "Delete an L3 section. Its child tasks are NEVER deleted — they demote to loose tasks (sectionId cleared) in the same transaction. To cancel a section while keeping its grouping, use update_section with status='canceled' instead.",
    {
      sectionId: z.string().describe("Section id"),
      updatedBy: z.string().default("mcp").describe("Person making the update"),
    },
    async (params) => {
      const result = await deleteSection({ ...params, source: "mcp" });
      return mutationResult(result);
    },
  );

  server.tool(
    "reparent_week_item_to_section",
    "Move a task into an L3 section (or out, with sectionId=null). Assigning a section atomically rewrites the task's projectId/clientId to match the section's project (invariant 1) — a task can never point at a section from a different project.",
    {
      weekItemId: z.string().describe("Week item id"),
      sectionId: z.string().nullable().describe("Target section id, or null to detach into a loose task"),
      updatedBy: z.string().default("mcp").describe("Person making the update"),
    },
    async (params) => {
      const result = await reparentWeekItemToSection({ ...params, source: "mcp" });
      return mutationResult(result);
    },
  );

  // ── Mutation tools — pipeline ───────────────────────────

  server.tool("create_pipeline_item", "Create a new pipeline item (SOW, new business opportunity)", {
    clientSlug: z.string().describe("Client slug"),
    name: z.string().describe("Pipeline item name"),
    owner: z.string().optional(),
    status: z.string().optional().describe("Status (scoping, proposal, negotiation, signed)"),
    estimatedValue: z.string().optional(),
    waitingOn: z.string().optional(),
    notes: z.string().optional(),
    updatedBy: z.string().default("mcp").describe("Person making the update"),
  }, async (params) => {
    const result = await createPipelineItem(params);
    if (!getBatchId()) {
      await postMutationUpdate({
        result,
        fallbackClientName: params.clientSlug,
        updateText: `New pipeline item: ${params.name}`,
        updatedBy: params.updatedBy,
      });
    }
    return operationResultMessage(result);
  });

  server.tool("update_pipeline_item", "Update a field on a pipeline item", {
    clientSlug: z.string().describe("Client slug"),
    pipelineName: z.string().describe("Pipeline item name (fuzzy match)"),
    field: z.enum(["name", "owner", "status", "estimatedValue", "waitingOn", "notes"]).describe("Field to update"),
    newValue: z.string().describe("New value"),
    updatedBy: z.string().default("mcp").describe("Person making the update"),
  }, async (params) => {
    const result = await updatePipelineItem(params);
    if (!getBatchId()) {
      await postMutationUpdate({
        result,
        fallbackClientName: params.clientSlug,
        updateText: `Pipeline ${params.pipelineName}: ${params.field} updated`,
        updatedBy: params.updatedBy,
      });
    }
    return operationResultMessage(result);
  });

  server.tool("delete_pipeline_item", "Remove a pipeline item", {
    clientSlug: z.string().describe("Client slug"),
    pipelineName: z.string().describe("Pipeline item name (fuzzy match)"),
    updatedBy: z.string().default("mcp").describe("Person making the update"),
  }, async (params) => {
    const result = await deletePipelineItem(params);
    if (!getBatchId()) {
      await postMutationUpdate({
        result,
        fallbackClientName: params.clientSlug,
        updateText: `Removed pipeline item: ${params.pipelineName}`,
        updatedBy: params.updatedBy,
      });
    }
    return operationResultMessage(result);
  });

  // ── Mutation tools — client ─────────────────────────────

  server.tool("update_client_field", "Update a field on a client record", {
    clientSlug: z.string().describe("Client slug"),
    field: z.enum(["name", "team", "contractValue", "contractTerm", "contractStatus", "clientContacts", "nicknames"]).describe("Field to update"),
    newValue: z.string().describe("New value"),
    updatedBy: z.string().default("mcp").describe("Person making the update"),
  }, async (params) => {
    const result = await updateClientField(params);
    if (!getBatchId()) {
      await postMutationUpdate({
        result,
        fallbackClientName: params.clientSlug,
        updateText: `${params.field} updated`,
        updatedBy: params.updatedBy,
      });
    }
    return operationResultMessage(result);
  });

  // ── Mutation tools — team ───────────────────────────────

  server.tool("create_team_member", "Add a new team member", {
    name: z.string().describe("Short name (e.g. 'Lane')"),
    firstName: z.string().optional(),
    fullName: z.string().optional().describe("Full name (e.g. 'Lane Davis')"),
    title: z.string().optional().describe("Job title"),
    roleCategory: z.string().optional().describe("Role category (am, pm, creative, dev)"),
    updatedBy: z.string().default("mcp").describe("Person making the update"),
  }, async (params) => {
    const result = await createTeamMember({ ...params, source: "mcp" });
    if (!getBatchId()) {
      await postMutationUpdate({
        result,
        fallbackClientName: "Team",
        updateText: `New member: ${params.name}`,
        updatedBy: params.updatedBy,
      });
    }
    return operationResultMessage(result);
  });

  server.tool("update_team_member", "Update a field on a team member", {
    memberName: z.string().describe("Team member name (fuzzy match)"),
    field: z.enum(["title", "fullName", "slackUserId", "roleCategory", "accountsLed", "isActive", "nicknames", "channelPurpose"]).describe("Field to update"),
    newValue: z.string().describe("New value"),
    updatedBy: z.string().default("mcp").describe("Person making the update"),
  }, async (params) => {
    const result = await updateTeamMember(params);
    if (!getBatchId()) {
      await postMutationUpdate({
        result,
        fallbackClientName: "Team",
        updateText: `${params.memberName}: ${params.field} updated`,
        updatedBy: params.updatedBy,
      });
    }
    return operationResultMessage(result);
  });

  // ── Mutation tools — notes & undo ───────────────────────

  server.tool("add_update", "Log a free-form update for a client or project", {
    clientSlug: z.string().describe("Client slug"),
    projectName: z.string().optional().describe("Project name (fuzzy match)"),
    summary: z.string().describe("The update text"),
    updatedBy: z.string().default("mcp").describe("Person making the update"),
  }, async (params) => {
    const result = await addUpdate(params);
    if (!getBatchId()) {
      await postMutationUpdate({
        result,
        fallbackClientName: params.clientSlug,
        projectName: params.projectName,
        updateText: params.summary,
        updatedBy: params.updatedBy,
      });
    }
    return operationResultMessage(result);
  });

  server.tool("undo_last_change", "Undo the most recent change", {
    updatedBy: z.string().default("mcp").describe("Person who made the change to undo"),
  }, async (params) => {
    const result = await undoLastChange(params);
    return operationResultMessage(result);
  });

  // ── Batch mode ──────────────────────────────────────────

  server.tool(
    "set_batch_mode",
    "Deprecated under #17 per-request batch scoping. The standalone 'set the flag, fire separate calls, clear the flag' model cannot survive AsyncLocalStorage — separate MCP calls run in separate async contexts. Use `batch_apply` with a batchId to scope multiple ops under one batch.",
    {
      batchId: z.string().nullable().describe("Ignored. Retained for schema compatibility."),
    },
    async (_args) => {
      return textMessage(
        "set_batch_mode is deprecated under #17 per-request batch scoping. Use `batch_apply` with a `batchId` to scope multiple ops under one batch.",
      );
    },
  );

  // ── Date override (raw drizzle past PROJECT_FIELDS whitelist) ──────────

  server.tool(
    "override_project_date",
    "Force-write project.start_date or project.end_date past the PROJECT_FIELDS whitelist. Audit row uses update_type='date-override' with both old and new values; idempotency key includes oldValue so revert+retry doesn't poison the key. On retainer wrappers (engagementType='retainer' + EXISTS L1 children), bypassGuard=true is required or the call rejects.",
    {
      clientSlug: z.string().describe("Client slug"),
      projectName: z.string().describe("Project name (fuzzy match)"),
      field: z.enum(["startDate", "endDate"]).describe("Which derived date column to override"),
      newValue: z
        .string()
        .nullable()
        .describe("ISO YYYY-MM-DD or null (clears)"),
      updatedBy: z.string().default("mcp").describe("Person making the override"),
      bypassGuard: z
        .boolean()
        .optional()
        .describe("Required true to override on a retainer wrapper L1"),
    },
    async (params) => {
      // Tool-boundary date validation — helper revalidates with the same
      // shared validator so batch_apply is also covered.
      if (params.newValue !== null) {
        const v = validateIsoDateShape(params.newValue, params.field);
        if (!v.ok) return mutationResult({ ok: false, error: v.error });
      }
      const result = await overrideProjectDate(params);
      if (result.ok && !getBatchId()) {
        await postMutationUpdate({
          result,
          fallbackClientName: params.clientSlug,
          projectName: result.data?.projectName as string,
          updateText: `${params.field} override`,
          updatedBy: params.updatedBy,
        });
      }
      return mutationResult(result);
    },
  );

  // ── Set project parent (resolves by name + reuses shared validator) ────

  server.tool(
    "set_project_parent",
    "Attach a project to a wrapper (retainer or project umbrella), or clear the link. Resolves the parent by name within the same client and routes through update_project_field, which calls validateParentProjectIdAssignment (parent exists, parent not one-off, same client_id, child not retainer-typed, no cycle, max depth 2).",
    {
      clientSlug: z.string().describe("Client slug"),
      projectName: z.string().describe("Child project name (fuzzy match)"),
      parentProjectName: z
        .string()
        .nullable()
        .describe("Parent (wrapper) project name in the same client, or null to clear"),
      updatedBy: z.string().default("mcp").describe("Person making the change"),
    },
    async (params) => {
      const result = await setProjectParent(params);
      if (result.ok && !getBatchId()) {
        await postMutationUpdate({
          result,
          fallbackClientName: params.clientSlug,
          projectName: result.data?.projectName as string,
          updateText:
            params.parentProjectName === null
              ? "Cleared parentProjectId"
              : `Set parentProjectId -> ${params.parentProjectName}`,
          updatedBy: params.updatedBy,
        });
      }
      return mutationResult(result);
    },
  );

  // ── Mutation tools — gantt share ─────────────────────────────────────

  server.tool(
    "render_client_gantt",
    "Generate a hosted-URL share link for a client's full project rundown (all top-level projects, retainer wrappers + their L1 children, sorted with content-bearing sections first). Returns { shareUrl, expiresAt, summary } where summary includes clientName, sectionCount, rowCount, severity rollup. URL is a 7-day-TTL signed link served by R2; anyone with the URL can fetch the HTML (no auth wall — do not share with untrusted parties). Default theme is 'light-branded' (client-facing, brand palette + logo, no internal alerts). Use 'light-internal' to mint a CLI-equivalent rundown with the data-integrity panel included. The 'dark-account-view' theme is RSC-only and is rejected here.",
    {
      clientSlugOrId: z
        .string()
        .describe("Client slug, name, or id (fuzzy-matched against the clients table)."),
      theme: z
        .enum(["light-internal", "light-branded"])
        .optional()
        .default("light-branded")
        .describe(
          "Render theme. 'light-branded' = client-facing (default). 'light-internal' = full internal CLI variant. 'dark-account-view' is rejected — use the Runway Account View RSC for that theme.",
        ),
    },
    async ({ clientSlugOrId, theme }) => {
      try {
        const result = await generateGanttShare({
          clientSlug: clientSlugOrId,
          theme: theme ?? "light-branded",
        });
        return textResult(result);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return textMessage(`Error: ${message}`);
      }
    },
  );

  server.tool(
    "render_project_gantt",
    "Generate a hosted-URL share link for a single-project triage gantt (one L1 project, or a retainer wrapper rendered as a wrapper-shape with its child L1s). Returns { shareUrl, expiresAt, summary } where summary includes clientName, projectName, rowCount, severity rollup. URL is a 7-day-TTL signed link; anyone with the URL can fetch (no auth wall — do not share with untrusted parties). Default theme is 'light-branded'. The 'dark-account-view' theme is RSC-only and is rejected here. Caller must supply the project's client; the resolver verifies the project belongs to that client.",
    {
      clientSlugOrId: z
        .string()
        .describe("Client slug, name, or id that owns the project (fuzzy-matched)."),
      projectSlugOrId: z
        .string()
        .describe(
          "Project name or id (fuzzy-matched against projects.name within the client; can also be a retainer wrapper).",
        ),
      theme: z
        .enum(["light-internal", "light-branded"])
        .optional()
        .default("light-branded")
        .describe(
          "Render theme. 'light-branded' = client-facing (default). 'light-internal' = full internal CLI variant. 'dark-account-view' is rejected — use the Runway Account View RSC.",
        ),
    },
    async ({ clientSlugOrId, projectSlugOrId, theme }) => {
      try {
        const result = await generateGanttShare({
          clientSlug: clientSlugOrId,
          projectSlug: projectSlugOrId,
          theme: theme ?? "light-branded",
        });
        return textResult(result);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return textMessage(`Error: ${message}`);
      }
    },
  );

  // ── Batch apply (dispatch table, sequential) ──────────────────────────

  // Dispatch table: tool name → underlying helper. Calls go through helpers,
  // so semantic invariants (parentProjectId validators, contract-date
  // invariant, recompute guard) all run. withBatchId tags audit rows; Slack
  // updates are suppressed for ops in this batch because helpers do not
  // post (only the MCP wrapper does, and we bypass it here).
  type BatchOpHandler = (args: Record<string, unknown>) => Promise<{
    ok: boolean;
    message?: string;
    error?: string;
    data?: unknown;
  }>;
  const BATCH_DISPATCH: Record<string, BatchOpHandler> = {
    update_project_field: (args) =>
      updateProjectField(args as unknown as Parameters<typeof updateProjectField>[0]),
    update_project_status: (args) =>
      updateProjectStatus(args as unknown as Parameters<typeof updateProjectStatus>[0]),
    add_project: (args) => addProject(args as unknown as Parameters<typeof addProject>[0]),
    delete_project: (args) =>
      deleteProject(args as unknown as Parameters<typeof deleteProject>[0]),
    create_week_item: (args) =>
      createWeekItem(args as unknown as Parameters<typeof createWeekItem>[0]),
    update_week_item: (args) =>
      updateWeekItemField(args as unknown as Parameters<typeof updateWeekItemField>[0]),
    delete_week_item: (args) =>
      deleteWeekItem(args as unknown as Parameters<typeof deleteWeekItem>[0]),
    override_project_date: (args) =>
      overrideProjectDate(args as unknown as Parameters<typeof overrideProjectDate>[0]),
    set_project_parent: (args) =>
      setProjectParent(args as unknown as Parameters<typeof setProjectParent>[0]),
  };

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
      // #17: scope the batch id to this async chain via AsyncLocalStorage.
      // Concurrent batch_apply requests on Fluid Compute no longer leak into
      // each other's audit rows or Slack-suppression checks.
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
