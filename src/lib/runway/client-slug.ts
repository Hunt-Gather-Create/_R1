/**
 * Client slug for a client id. Writers that find a week item by id and then
 * write by title pass this slug, so a same-titled row in another client
 * does not make the write ambiguous.
 */

import { getAllClients } from "./operations-utils";

export async function getClientSlugById(clientId: string | null | undefined): Promise<string | undefined> {
  if (!clientId) return undefined;
  const all = await getAllClients();
  return all.find((c) => c.id === clientId)?.slug ?? undefined;
}
