/** How many suggestions an `@`-mention offers at once. */
export const MAX_MENTION_RESULTS = 8;

/**
 * Picks the files to suggest for an `@`-mention, best first.
 *
 * People type the file's name, not its folder, so a match in the name beats one anywhere in the
 * path: typing `index` should offer `src/index.ts` before `src/index/helpers.ts`, whose name does
 * not contain the query at all.
 *
 * Among equally good matches the shortest path wins, which puts `src/app.ts` ahead of
 * `src/vendor/generated/app.ts` — the nearer file is nearly always the one meant.
 */
export function rankFileMatches(files: readonly string[], query: string, limit = MAX_MENTION_RESULTS): string[] {
  const q = query.toLowerCase();
  const base = (p: string) => p.slice(p.lastIndexOf('/') + 1).toLowerCase();
  // 0: the name starts with it, 1: the name contains it, 2: only the folder does.
  const rank = (p: string) => (base(p).startsWith(q) ? 0 : base(p).includes(q) ? 1 : 2);

  return files
    .filter((p) => p.toLowerCase().includes(q))
    .sort((a, b) => rank(a) - rank(b) || a.length - b.length)
    .slice(0, limit);
}
