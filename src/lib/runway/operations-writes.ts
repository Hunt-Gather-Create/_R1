/**
 * Runway Write Operations — project status changes
 *
 * Handles status updates with idempotency checks and audit logging.
 * Uses shared queries from operations.ts for client/project lookup.
 *
 * See also: operations-add.ts for addProject and addUpdate.
 */

import { getRunwayDb } from "@/lib/db/runway";
import { projects, weekItems } from "@/lib/db/runway-schema";
import { eq } from "drizzle-orm";
import {
  CASCADE_STATUSES,
  CASCADE_STATUS_MAP,
  L1_PROJECT_STATUSES_ARR,
  TERMINAL_ITEM_STATUSES,
  generateIdempotencyKey,
  generateId,
  getClientOrFail,
  resolveProjectOrFail,
  checkDuplicate,
  insertAuditRecord,
  validateStatusCategoryCompatibility,
} from "./operations-utils";
import type {
  AuditEvent,
  AuditSource,
} from "./operations-utils";
import { getLinkedWeekItems } from "./operations-reads-week";
import { L1_PROJECT_CATEGORIES } from "./project-categories";
import type {
  CascadedItemInfo,
  MutationResponse,
  UpdateProjectStatusData,
} from "./mutation-response";

// ── Types ────────────────────────────────────────────────

export interface UpdateProjectStatusParams {
  clientSlug: string;
  projectName: string;
  newStatus: string;
  /**
   * Category to write with the status. Omitted on completed or canceled, it
   * follows the status; omitted otherwise, the stored category stays.
   */
  newCategory?: string;
  updatedBy: string;
  notes?: string;
  /**
   * Wave 0b §A4 / Wave 0d: optional callback fired on successful status
   * update. Wave 14 intercept-miss alert subscribes here. Pre-modal-era
   * callers omit it.
   */
  auditObserver?: (event: AuditEvent) => void;
  /**
   * Wave 0b §"Wave 0b" #7 / Wave 0d: write provenance. Pre-modal-era callers
   * pass null/omit. Modal Phase 1 surfaces pass `slack-modal-bot` /
   * `slack-modal-slash`.
   */
  source?: AuditSource;
}

// ── Write Operation ─────────────────────────────────────

export async function updateProjectStatus(
  params: UpdateProjectStatusParams
): Promise<MutationResponse<UpdateProjectStatusData>> {
  const { clientSlug, projectName, newStatus, newCategory, updatedBy, notes, auditObserver, source } = params;
  const db = getRunwayDb();

  // Issue #4b: whitelist newStatus against the L1 enum. Closes the
  // "writes garbage silently" loophole, per the Hemingway note "L1 and L2
  // status are two different enum lists with no shared values, and the L1
  // field has no validator". Runs before client/project lookup so invalid
  // statuses fail fast.
  if (!(L1_PROJECT_STATUSES_ARR as readonly string[]).includes(newStatus)) {
    return {
      ok: false,
      error: `Invalid project status '${newStatus}'. Allowed: ${L1_PROJECT_STATUSES_ARR.join(", ")}.`,
    };
  }
  if (newCategory !== undefined && !L1_PROJECT_CATEGORIES.has(newCategory)) {
    return {
      ok: false,
      error: `Invalid project category '${newCategory}'. Allowed: ${[...L1_PROJECT_CATEGORIES].join(", ")}.`,
    };
  }

  const lookup = await getClientOrFail(clientSlug);
  if (!lookup.ok) return lookup;
  const { client } = lookup;

  const projectLookup = await resolveProjectOrFail(client.id, client.name, projectName);
  if (!projectLookup.ok) return projectLookup;
  const project = projectLookup.project;

  // Terminal statuses carry their category along; otherwise the caller's
  // newCategory or the stored one. The pair is checked as it will be stored.
  // Soft warn, blocked plus active, passes; only hard rejects block the write.
  const isTerminal = newStatus === "completed" || newStatus === "canceled";
  const targetCategory = newCategory ?? (isTerminal ? newStatus : project.category);
  const categoryChanges = targetCategory !== project.category;
  if (targetCategory) {
    const compat = validateStatusCategoryCompatibility(newStatus, targetCategory);
    if (!compat.ok && !compat.soft) {
      return { ok: false, error: compat.error };
    }
  }

  const previousStatus = project.status;
  const idemKey = generateIdempotencyKey(
    "status-change",
    project.id,
    newStatus,
    updatedBy
  );

  const dup = await checkDuplicate(idemKey, {
    ok: true,
    message: "Update already applied (duplicate request).",
    data: {
      clientName: client.name,
      projectName: project.name,
      previousStatus,
      newStatus,
      cascadedItems: [],
      cascadeDetail: [],
    },
  });
  if (dup) return dup as MutationResponse<UpdateProjectStatusData>;

  // Pre-generate the parent audit id so cascade children can link via triggeredByUpdateId.
  const parentAuditId = generateId();

  // Cascade to ALL linked week items for terminal/blocking statuses (v4 §7:
  // cascade applies to every L2 category, not just `deadline`).
  //
  // Chunk 5 debt §12.2: capture (id, title, previousStatus) tuples inside the
  // transaction so post-commit audit rows don't need to re-query
  // getLinkedWeekItems. The second query could race against concurrent writes
  // and would be vulnerable to title collisions within a single project.
  // `previousStatus` feeds the structured `cascadeDetail` emitted to MCP
  // consumers (PR #86).
  const cascaded: Array<{ id: string; title: string; previousStatus: string | null }> = [];
  const shouldCascade = (CASCADE_STATUSES as readonly string[]).includes(newStatus);

  // Issue #5: collapse the L1 status to the L2 enum at the cascade boundary.
  // Without this, `on-hold` (a valid L1 value, NOT in WEEK_ITEM_STATUSES) was
  // written verbatim to L2 rows, silently corrupting the column. A throw
  // catches the case where a future L1 status is added to CASCADE_STATUSES
  // without a paired CASCADE_STATUS_MAP entry, making the drift loud.
  let cascadedStatus: string | undefined;
  if (shouldCascade) {
    cascadedStatus = CASCADE_STATUS_MAP[newStatus];
    if (!cascadedStatus) {
      throw new Error(
        `CASCADE_STATUSES violation: L1 status "${newStatus}" cascades but is not in CASCADE_STATUS_MAP. ` +
        `Add a mapping or remove from CASCADE_STATUSES.`
      );
    }
  }

  await db.transaction(async (tx) => {
    await tx
      .update(projects)
      .set({
        status: newStatus,
        ...(categoryChanges ? { category: targetCategory } : {}),
        updatedAt: new Date(),
      })
      .where(eq(projects.id, project.id));

    if (shouldCascade && cascadedStatus) {
      // MED-1 (TP holistic review): pass tx so the read snapshot sits
      // inside the cascade transaction's read-write set. Closes the same
      // TOCTOU pattern fixed in updateProjectField's cascade-duedate path.
      // Chunk 5 debt §12.2 (above) is now partially retired.
      const linkedItems = await getLinkedWeekItems(project.id, tx);
      for (const item of linkedItems) {
        const itemAlreadyTerminal = (TERMINAL_ITEM_STATUSES as readonly string[]).includes(item.status ?? "");
        if (!itemAlreadyTerminal) {
          await tx
            .update(weekItems)
            .set({ status: cascadedStatus, updatedAt: new Date() })
            .where(eq(weekItems.id, item.id));
          cascaded.push({
            id: item.id,
            title: item.title,
            previousStatus: item.status ?? null,
          });
        }
      }
    }

    // Parent audit row, in the same transaction as the status and category.
    // Its pre-generated id lets cascade rows and the category row link to it.
    await insertAuditRecord(
      {
        id: parentAuditId,
        idempotencyKey: idemKey,
        projectId: project.id,
        clientId: client.id,
        updatedBy,
        updateType: "status-change",
        previousValue: previousStatus,
        newValue: newStatus,
        summary: `${client.name} / ${project.name}: ${previousStatus} -> ${newStatus}${notes ? `. ${notes}` : ""}`,
        source: source ?? null,
      },
      tx,
    );

    // Category moved with the status: its own field-change row, linked to the
    // status row so one undo reverts both.
    if (categoryChanges) {
      await insertAuditRecord(
        {
          idempotencyKey: generateIdempotencyKey("field-change", parentAuditId, "category", targetCategory ?? "(null)"),
          projectId: project.id,
          clientId: client.id,
          updatedBy,
          updateType: "field-change",
          previousValue: project.category,
          newValue: targetCategory,
          summary: `${client.name} / ${project.name}: category changed from "${project.category}" to "${targetCategory}"`,
          metadata: JSON.stringify({ field: "category" }),
          triggeredByUpdateId: parentAuditId,
          source: source ?? null,
        },
        tx,
      );
    }
  });

  // v4 §8: write a cascade audit row per affected L2, linked to the parent update.
  // This gives the updates channel + undo tooling an explicit trail. Capture
  // each child's audit id so we can surface it in the structured
  // `cascadeDetail` response (PR #86).
  const cascadeDetail: CascadedItemInfo[] = [];
  for (const { id: itemId, title, previousStatus: itemPrev } of cascaded) {
    const childIdemKey = generateIdempotencyKey(
      "cascade-status",
      parentAuditId,
      itemId,
      newStatus
    );
    // Issue #5: child audit row + cascadeDetail report the L2 truth
    // (cascadedStatus), not the raw L1 value. The parent audit row above
    // still records the L1 transition (previousStatus -> newStatus). This
    // keeps the audit trail unambiguous: L1 went to `on-hold`, L2s went to
    // `blocked` because that is what the cascade rule writes.
    const childAuditId = await insertAuditRecord({
      idempotencyKey: childIdemKey,
      projectId: project.id,
      clientId: client.id,
      updatedBy,
      updateType: "cascade-status",
      previousValue: null,
      newValue: cascadedStatus ?? newStatus,
      summary: `Cascaded from ${project.name} status change: ${title} → ${cascadedStatus ?? newStatus}`,
      metadata: JSON.stringify({ weekItemId: itemId, field: "status" }),
      triggeredByUpdateId: parentAuditId,
      source: source ?? null,
    });
    cascadeDetail.push({
      itemId,
      itemTitle: title,
      field: "status",
      previousValue: itemPrev,
      newValue: cascadedStatus ?? newStatus,
      auditId: childAuditId,
    });
  }

  // Wave 0b §A4 / Wave 0d: emit AuditEvent for downstream observers (Wave
  // 14 intercept-miss alert). Source nullable per pre-plan §A4 — pre-modal-
  // era callers that don't pass `source` see null.
  if (auditObserver) {
    auditObserver({
      source: source ?? null,
      entityId: project.id,
      entityType: "project",
      updatedBy,
    });
  }

  return {
    ok: true,
    message: `Updated ${client.name} / ${project.name}: ${previousStatus} -> ${newStatus}`,
    data: {
      clientName: client.name,
      projectName: project.name,
      previousStatus,
      newStatus,
      cascadedItems: cascaded.map((c) => c.title),
      cascadeDetail,
      auditId: parentAuditId,
    },
  };
}
