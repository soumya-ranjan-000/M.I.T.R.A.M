// A line diff for showing a change in a panel, for hosts that have no diff editor of their own.
//
// Pure, no DOM and no Node, so the UI can import it and a test can run it. The algorithm is the
// one `diffCounts` in `safety/chatChanges.ts` already trusts — trim the common ends, then a
// longest common subsequence over what is left — extended to say *which* lines changed rather
// than only how many.

/** One line of a diff. Numbers are 1-based; a removed line has no `newNo`, an added one no `oldNo`. */
export interface DiffLine {
  kind: 'same' | 'removed' | 'added';
  text: string;
  oldNo?: number;
  newNo?: number;
}

/** A run of changes with a little unchanged text around it, as `diff -u` groups them. */
export interface Hunk {
  /** `@@ -12,7 +12,9 @@`, so the header reads the way every diff tool writes it. */
  header: string;
  lines: DiffLine[];
}

/** One row of a side-by-side view: what was there, beside what replaced it. */
export interface SplitRow {
  left?: DiffLine;
  right?: DiffLine;
}

/**
 * Above this many line pairs the exact alignment is not worth the time or the memory: the
 * changed block is shown as removed in full, then added in full. Still correct, only coarser —
 * and only for changes of thousands of lines on both sides at once.
 */
const MAX_DIFF_CELLS = 4_000_000;

/** Lines of context kept around each change. Three, as `diff -u` and every code review tool use. */
export const CONTEXT_LINES = 3;

const splitLines = (text: string): string[] => (text === '' ? [] : text.replace(/\r?\n$/, '').split(/\r?\n/));

/** Every line of `after` against `before`, in order. */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = splitLines(before);
  const b = splitLines(after);

  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const out: DiffLine[] = [];
  for (let i = 0; i < start; i++) out.push({ kind: 'same', text: a[i], oldNo: i + 1, newNo: i + 1 });

  const n = endA - start;
  const m = endB - start;
  if (n === 0 || m === 0 || n * m > MAX_DIFF_CELLS) {
    for (let i = start; i < endA; i++) out.push({ kind: 'removed', text: a[i], oldNo: i + 1 });
    for (let j = start; j < endB; j++) out.push({ kind: 'added', text: b[j], newNo: j + 1 });
  } else {
    // The full table rather than the two rows `diffCounts` keeps, because walking back through it
    // is what recovers which lines matched. Bounded by MAX_DIFF_CELLS above.
    const width = m + 1;
    const table = new Int32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i--) {
      const line = a[start + i];
      for (let j = m - 1; j >= 0; j--) {
        table[i * width + j] =
          line === b[start + j] ? table[(i + 1) * width + j + 1] + 1 : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
      }
    }
    // `table[i][j]` is the common length of what follows `i` and `j`. Walking forward through it,
    // a tie goes to the removal, so a replaced line reads as "this, then what replaced it".
    const rest = (i: number, j: number) => table[i * width + j];
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && a[start + i] === b[start + j]) {
        out.push({ kind: 'same', text: a[start + i], oldNo: start + i + 1, newNo: start + j + 1 });
        i++;
        j++;
      } else if (j === m || (i < n && rest(i + 1, j) >= rest(i, j + 1))) {
        out.push({ kind: 'removed', text: a[start + i], oldNo: start + i + 1 });
        i++;
      } else {
        out.push({ kind: 'added', text: b[start + j], newNo: start + j + 1 });
        j++;
      }
    }
  }

  for (let i = endA, j = endB; i < a.length; i++, j++) out.push({ kind: 'same', text: a[i], oldNo: i + 1, newNo: j + 1 });
  return out;
}

/**
 * The changes, each with `context` unchanged lines either side; changes closer together than
 * that share one hunk, so no unchanged line is shown twice.
 */
export function toHunks(lines: DiffLine[], context = CONTEXT_LINES): Hunk[] {
  const changed = lines.map((line, index) => (line.kind === 'same' ? -1 : index)).filter((index) => index >= 0);
  if (changed.length === 0) return [];

  const ranges: [number, number][] = [];
  for (const index of changed) {
    const from = Math.max(0, index - context);
    const to = Math.min(lines.length - 1, index + context);
    const last = ranges[ranges.length - 1];
    if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to);
    else ranges.push([from, to]);
  }

  return ranges.map(([from, to]) => {
    const slice = lines.slice(from, to + 1);
    const oldLines = slice.filter((l) => l.kind !== 'added');
    const newLines = slice.filter((l) => l.kind !== 'removed');
    // An empty side starts at the line before, as `diff -u` writes it: `-0,0` for a new file.
    const before = lines.slice(0, from).reverse();
    const oldStart = oldLines[0]?.oldNo ?? before.find((l) => l.oldNo)?.oldNo ?? 0;
    const newStart = newLines[0]?.newNo ?? before.find((l) => l.newNo)?.newNo ?? 0;
    return { header: `@@ -${oldStart},${oldLines.length} +${newStart},${newLines.length} @@`, lines: slice };
  });
}

/**
 * A hunk's lines as side-by-side rows. Within each run of changes the removed lines are paired
 * with the added ones in order, so a replaced line sits beside its replacement; a run with more
 * on one side leaves the other side empty for the remainder.
 */
export function toSplitRows(lines: DiffLine[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i].kind === 'same') {
      rows.push({ left: lines[i], right: lines[i] });
      i++;
      continue;
    }
    const removed: DiffLine[] = [];
    const added: DiffLine[] = [];
    while (i < lines.length && lines[i].kind !== 'same') {
      (lines[i].kind === 'removed' ? removed : added).push(lines[i]);
      i++;
    }
    for (let k = 0; k < Math.max(removed.length, added.length); k++) rows.push({ left: removed[k], right: added[k] });
  }
  return rows;
}

/** Lines added and removed, for the header. */
export function countChanges(lines: DiffLine[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.kind === 'added') added++;
    else if (line.kind === 'removed') removed++;
  }
  return { added, removed };
}
