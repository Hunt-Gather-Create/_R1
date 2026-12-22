/**
 * The L1 project category enum. Its own module so writers and the MCP schema
 * share one list without importing all of operations-utils.
 */

export const L1_PROJECT_CATEGORIES_ARR = [
  "active",
  "awaiting-client",
  "pipeline",
  "on-hold",
  "completed",
  "canceled",
] as const;

export const L1_PROJECT_CATEGORIES = new Set<string>(L1_PROJECT_CATEGORIES_ARR);
