/**
 * Runway Write Operations — client create and field updates
 *
 * Create new clients and update individual fields (team, contractStatus, etc.)
 * with idempotency checks and audit logging.
 */

import { getRunwayDb } from "@/lib/db/runway";
import { clients } from "@/lib/db/runway-schema";
import { eq } from "drizzle-orm";
import {
  CLIENT_FIELDS,
  CLIENT_FIELD_TO_COLUMN,
  generateIdempotencyKey,
  generateId,
  getClientOrFail,
  getClientBySlug,
  invalidateClientCache,
  checkDuplicate,
  insertAuditRecord,
  validateAndResolveField,
  getPreviousValue,
  normalizeResourcesString,
} from "./operations-utils";
import type { MutationResponse } from "./mutation-response";

// ── Create Client ───────────────────────────────────────

export const CLIENT_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export interface CreateClientParams {
  name: string;
  slug: string;
  nicknames?: string;
  team?: string;
  contractValue?: string;
  contractTerm?: string;
  contractStatus?: string;
  clientContacts?: string;
  updatedBy: string;
}

export async function createClient(
  params: CreateClientParams
): Promise<MutationResponse<{ clientName: string; slug: string }>> {
  const {
    name,
    slug,
    nicknames,
    team,
    contractValue,
    contractTerm,
    contractStatus,
    clientContacts,
    updatedBy,
  } = params;
  const db = getRunwayDb();

  // Slugs go in URLs and lookups: lowercase letters, digits, single hyphens.
  if (!CLIENT_SLUG_PATTERN.test(slug)) {
    return {
      ok: false,
      error: `Invalid client slug '${slug}'. Use lowercase letters, digits and single hyphens, e.g. 'acme-co'.`,
    };
  }

  // Check for existing client with same slug
  const existing = await getClientBySlug(slug);
  if (existing) {
    return {
      ok: false,
      error: `A client with slug '${slug}' already exists (${existing.name}).`,
    };
  }

  const idemKey = generateIdempotencyKey(
    "create-client",
    slug,
    updatedBy
  );

  const dup = await checkDuplicate(idemKey, {
    ok: true,
    message: "Client already created (duplicate request).",
    data: { clientName: name, slug },
  });
  if (dup) return dup as MutationResponse<{ clientName: string; slug: string }>;

  const clientId = generateId();
  // v4 (Chunk 5 debt §14.1): normalize `team` on write — mirrors
  // updateClientField so create/update paths store canonical roster format.
  const normalizedTeam = team ? normalizeResourcesString(team) : null;
  await db.insert(clients).values({
    id: clientId,
    name,
    slug,
    nicknames: nicknames ?? null,
    team: normalizedTeam,
    contractValue: contractValue ?? null,
    contractTerm: contractTerm ?? null,
    contractStatus: contractStatus ?? null,
    clientContacts: clientContacts ?? null,
  });

  // Invalidate the client cache so subsequent lookups find the new client.
  // Post-#44 semantics: no-op outside a `withClientsCache` scope; clears the
  // per-request slot when the caller wrapped its handler body.
  invalidateClientCache();

  await insertAuditRecord({
    idempotencyKey: idemKey,
    clientId,
    updatedBy,
    updateType: "new-client",
    newValue: name,
    summary: `New client added: ${name} (${slug})`,
  });

  return {
    ok: true,
    message: `Added client '${name}'.`,
    data: { clientName: name, slug },
  };
}

// ── Update Client Field ─────────────────────────────────

export interface UpdateClientFieldParams {
  clientSlug: string;
  field: string;
  newValue: string;
  updatedBy: string;
}

export async function updateClientField(
  params: UpdateClientFieldParams
): Promise<
  MutationResponse<{
    clientName: string;
    field: string;
    previousValue: string;
    newValue: string;
  }>
> {
  const { clientSlug, field, newValue, updatedBy } = params;
  const db = getRunwayDb();

  const fieldResult = validateAndResolveField(field, CLIENT_FIELDS, CLIENT_FIELD_TO_COLUMN);
  if (!fieldResult.ok) return fieldResult;
  const { typedField, columnKey } = fieldResult;

  const lookup = await getClientOrFail(clientSlug);
  if (!lookup.ok) return lookup;
  const { client } = lookup;

  const previousValue = getPreviousValue(client, columnKey);

  // v4 (Chunk 5): normalize `team` on write — it uses the same role-prefix
  // roster format as L1/L2 resources.
  const effectiveNewValue =
    typedField === "team" ? normalizeResourcesString(newValue) : newValue;

  const idemKey = generateIdempotencyKey(
    "client-field-change",
    client.id,
    field,
    effectiveNewValue,
    updatedBy
  );

  const dup = await checkDuplicate(idemKey, {
    ok: true,
    message: "Update already applied (duplicate request).",
    data: { clientName: client.name, field, previousValue, newValue: effectiveNewValue },
  });
  if (dup)
    return dup as MutationResponse<{
      clientName: string;
      field: string;
      previousValue: string;
      newValue: string;
    }>;

  await db
    .update(clients)
    .set({ [columnKey]: effectiveNewValue, updatedAt: new Date() })
    .where(eq(clients.id, client.id));

  // Invalidate cache since client data changed. Post-#44 semantics:
  // no-op outside a `withClientsCache` scope; clears the per-request slot
  // when the caller wrapped its handler body.
  invalidateClientCache();

  await insertAuditRecord({
    idempotencyKey: idemKey,
    clientId: client.id,
    updatedBy,
    updateType: "client-field-change",
    previousValue,
    newValue: effectiveNewValue,
    summary: `${client.name}: ${field} changed from "${previousValue}" to "${effectiveNewValue}"`,
    metadata: JSON.stringify({ field }),
  });

  return {
    ok: true,
    message: `Updated ${field} for ${client.name}.`,
    data: { clientName: client.name, field, previousValue, newValue: effectiveNewValue },
  };
}
