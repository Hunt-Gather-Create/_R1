/**
 * Week item lookups must not pick one of two rows that share an exact title.
 * Kept apart from the shared fuzzyMatch, which projects and the Slack bot use.
 */

export function exactTitleTwinsError<T extends { title: string }>(
  items: T[],
  searchTerm: string,
  normalize: (text: string) => string,
  contextLabel: string,
): { ok: false; error: string; available: string[] } | null {
  const term = normalize(searchTerm);
  const twins = items.filter((i) => normalize(i.title) === term);
  if (twins.length < 2) return null;
  return {
    ok: false,
    error: `Multiple week items titled '${searchTerm}' ${contextLabel}. Pass clientSlug to pick one.`,
    available: twins.map((i) => i.title),
  };
}
