/** create_client MCP tool, a thin wrapper over the createClient helper. */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { createClient, getBatchId } from "@/lib/runway/operations";
import { postMutationUpdate } from "@/lib/slack/updates-channel";
import { mutationResult } from "./runway-tool-results";

export function registerCreateClientTool(server: McpServer) {
  server.tool(
    "create_client",
    "Create a new client. The slug must be lowercase letters, digits and single hyphens, and must not already exist. Writes a new-client audit row. Also runs inside batch_apply.",
    {
      name: z.string().describe("Client display name (e.g. 'Convergix')"),
      slug: z.string().describe("Unique slug (e.g. 'convergix'). Lowercase letters, digits, single hyphens."),
      nicknames: z.string().optional().describe("JSON array of nicknames (e.g. '[\"CGX\"]')"),
      team: z.string().optional().describe("Team roster, normalized on write (e.g. 'AM: Kathy, PM: Ronan')"),
      contractValue: z.string().optional(),
      contractTerm: z.string().optional(),
      contractStatus: z.string().optional().describe("signed | unsigned | expired"),
      clientContacts: z.string().optional().describe("Client-side contacts, JSON"),
      updatedBy: z.string().default("mcp").describe("Person making the update"),
    },
    async (params) => {
      const result = await createClient(params);
      if (!getBatchId()) {
        await postMutationUpdate({
          result,
          fallbackClientName: params.name,
          updateText: `New client: ${params.name}`,
          updatedBy: params.updatedBy,
        });
      }
      return mutationResult(result);
    },
  );
}
