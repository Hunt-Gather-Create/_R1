/** Shared MCP response shapes for the Runway tools. */

export function textResult(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

export function textMessage(message: string) {
  return { content: [{ type: "text" as const, text: message }] };
}

export function operationResultMessage(result: { ok: boolean; message?: string; error?: string }) {
  return textMessage(result.ok ? result.message! : result.error!);
}

/**
 * Mutation response: the message, plus a JSON block with structured data such
 * as cascadeDetail or auditId when the helper returned any. Errors stay plain text.
 */
export function mutationResult(result: {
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
