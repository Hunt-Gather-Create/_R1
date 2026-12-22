/**
 * Undo for a status write that also moved the category. updateProjectStatus
 * links the category field-change row to its status-change row, and undo
 * reverts the two together so the restored pair is one the validator allows.
 */

import { projects, updates } from "@/lib/db/runway-schema";
import { and, eq, gt, or } from "drizzle-orm";
import type { getRunwayDb } from "@/lib/db/runway";
import {
  generateIdempotencyKey,
  insertAuditRecord,
  validateStatusCategoryCompatibility,
} from "./operations-utils";

type UpdateRow = typeof updates.$inferSelect;
type Tx = Parameters<Parameters<ReturnType<typeof getRunwayDb>["transaction"]>[0]>[0];

export interface StatusCategoryPair {
  status: UpdateRow;
  category: UpdateRow;
}

function isCategoryRow(row: UpdateRow): boolean {
  if (row.updateType !== "field-change" || !row.metadata) return false;
  try {
    return JSON.parse(row.metadata)?.field === "category";
  } catch {
    return false;
  }
}

/** The linked status and category rows for the selected row, or null. */
export async function findStatusCategoryPair(
  tx: Tx,
  row: UpdateRow,
): Promise<StatusCategoryPair | null> {
  if (row.updateType === "status-change") {
    const children = await tx.select().from(updates).where(eq(updates.triggeredByUpdateId, row.id));
    const category = children.find(isCategoryRow);
    return category ? { status: row, category } : null;
  }
  if (isCategoryRow(row) && row.triggeredByUpdateId) {
    const parents = await tx.select().from(updates).where(eq(updates.id, row.triggeredByUpdateId));
    const status = parents[0];
    return status?.updateType === "status-change" ? { status, category: row } : null;
  }
  return null;
}

/** True when a later write outside the pair touched status or category. */
async function pairIsStale(tx: Tx, pair: StatusCategoryPair): Promise<boolean> {
  const pairIds = new Set([pair.status.id, pair.category.id]);
  for (const anchor of [pair.status, pair.category]) {
    const newer = await tx
      .select()
      .from(updates)
      .where(
        and(
          eq(updates.projectId, anchor.projectId!),
          or(
            gt(updates.createdAt, anchor.createdAt!),
            and(eq(updates.createdAt, anchor.createdAt!), gt(updates.id, anchor.id)),
          ),
        ),
      );
    const clash = newer.some(
      (r) => !pairIds.has(r.id) && (r.updateType === "status-change" || isCategoryRow(r)),
    );
    if (clash) return true;
  }
  return false;
}

/** Revert both rows in the caller's transaction, or refuse and write nothing. */
export async function undoStatusCategoryPair(
  tx: Tx,
  pair: StatusCategoryPair,
  updatedBy: string,
  staleMessage: string,
) {
  if (await pairIsStale(tx, pair)) return { ok: false as const, error: staleMessage };

  const restoredStatus = pair.status.previousValue ?? "not-started";
  const restoredCategory = pair.category.previousValue || null;
  const compat = validateStatusCategoryCompatibility(restoredStatus, restoredCategory ?? "");
  if (!compat.ok && !compat.soft) {
    return { ok: false as const, error: `Cannot undo: the restored pair is not allowed. ${compat.error}` };
  }

  await tx
    .update(projects)
    .set({ status: restoredStatus, category: restoredCategory, updatedAt: new Date() })
    .where(eq(projects.id, pair.status.projectId!));

  for (const row of [pair.status, pair.category]) {
    await insertAuditRecord(
      {
        idempotencyKey: generateIdempotencyKey("undo", row.id, updatedBy),
        projectId: row.projectId,
        clientId: row.clientId,
        updatedBy,
        updateType: "undo",
        previousValue: row.newValue,
        newValue: row.previousValue,
        summary: `Undo: ${row.summary}`,
      },
      tx,
    );
  }

  return {
    ok: true as const,
    message: `Undone: reverted status from "${pair.status.newValue}" back to "${restoredStatus}" and category from "${pair.category.newValue}" back to "${restoredCategory}".`,
    data: {
      undoneUpdateId: pair.status.id,
      revertedFrom: pair.status.newValue,
      revertedTo: pair.status.previousValue,
    },
  };
}
