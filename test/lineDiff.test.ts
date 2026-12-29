import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { countChanges, diffLines, toHunks, toSplitRows, type DiffLine } from '../packages/core/diff/lineDiff';
import { diffCounts } from '../packages/core/safety/chatChanges';

/**
 * The line diff behind the desktop diff panel.
 *
 * The property that matters most is that the diff is *faithful*: read one way it is the file as
 * it was, read the other way it is the file as it is. A panel that showed a plausible diff of
 * something else would be worse than none, because the user is deciding whether to allow it.
 */
const lines = (...xs: string[]) => xs.join('\n') + '\n';
const oldSide = (d: DiffLine[]) => d.filter((l) => l.kind !== 'added').map((l) => l.text);
const newSide = (d: DiffLine[]) => d.filter((l) => l.kind !== 'removed').map((l) => l.text);

describe('diffLines', () => {
  it('marks only what changed', () => {
    const d = diffLines(lines('a', 'b', 'c'), lines('a', 'B', 'c'));
    expect(d.map((l) => `${l.kind[0]}${l.text}`)).toEqual(['sa', 'rb', 'aB', 'sc']);
  });

  it('puts a removed line before the line that replaced it', () => {
    const d = diffLines(lines('x'), lines('y'));
    expect(d.map((l) => l.kind)).toEqual(['removed', 'added']);
  });

  it('numbers each side by its own lines', () => {
    const d = diffLines(lines('a', 'b', 'c'), lines('a', 'new', 'b', 'c'));
    const added = d.find((l) => l.kind === 'added')!;
    expect(added).toEqual({ kind: 'added', text: 'new', newNo: 2 });
    const c = d[d.length - 1];
    expect(c).toMatchObject({ text: 'c', oldNo: 3, newNo: 4 });
  });

  it('treats a new file as every line added, and a deleted one as every line removed', () => {
    expect(diffLines('', lines('a', 'b')).every((l) => l.kind === 'added')).toBe(true);
    expect(diffLines(lines('a', 'b'), '').every((l) => l.kind === 'removed')).toBe(true);
  });

  it('finds matches inside the changed block, not only at its ends', () => {
    // A naive "trim the ends, then everything else changed" would show all five as changed.
    const d = diffLines(lines('1', 'keep', '2'), lines('one', 'keep', 'two'));
    expect(d.find((l) => l.text === 'keep')?.kind).toBe('same');
  });

  it('ignores Windows line endings, so a CRLF file does not diff as every line changed', () => {
    expect(countChanges(diffLines('a\r\nb\r\n', 'a\nb\n'))).toEqual({ added: 0, removed: 0 });
  });

  it('rebuilds both files exactly, and agrees with diffCounts, on random edits', () => {
    // Deterministic pseudo-random, so a failure is reproducible.
    let seed = 7;
    const rand = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n);
    for (let round = 0; round < 300; round++) {
      const before = Array.from({ length: rand(25) }, () => 'abcde'[rand(5)]);
      const after = [...before];
      for (let k = rand(6); k > 0; k--) {
        const at = rand(after.length + 1);
        if (rand(2)) after.splice(at, 1);
        else after.splice(at, 0, 'xyz'[rand(3)]);
      }
      const a = before.length ? lines(...before) : '';
      const b = after.length ? lines(...after) : '';
      const d = diffLines(a, b);
      expect(oldSide(d)).toEqual(before);
      expect(newSide(d)).toEqual(after);
      // Same minimal size as the counter the changed-files panel already shows.
      expect(countChanges(d)).toEqual(diffCounts(a, b));
    }
  });
});

describe('toHunks', () => {
  const file = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);

  it('keeps three lines of context and writes the header as diff -u does', () => {
    const after = [...file];
    after[14] = 'changed';
    const [hunk, ...rest] = toHunks(diffLines(lines(...file), lines(...after)));
    expect(rest).toEqual([]);
    expect(hunk.header).toBe('@@ -12,7 +12,7 @@');
    expect(hunk.lines[0].text).toBe('line 12');
    expect(hunk.lines[hunk.lines.length - 1].text).toBe('line 18');
  });

  it('splits changes far apart into separate hunks, and joins close ones', () => {
    const far = [...file];
    far[2] = 'x';
    far[25] = 'y';
    expect(toHunks(diffLines(lines(...file), lines(...far)))).toHaveLength(2);

    const near = [...file];
    near[10] = 'x';
    near[15] = 'y';
    expect(toHunks(diffLines(lines(...file), lines(...near)))).toHaveLength(1);
  });

  it('writes an empty old side as -0,0 for a new file', () => {
    expect(toHunks(diffLines('', lines('a', 'b')))[0].header).toBe('@@ -0,0 +1,2 @@');
  });

  it('has nothing to show when nothing changed', () => {
    expect(toHunks(diffLines(lines('a'), lines('a')))).toEqual([]);
  });
});

describe('toSplitRows', () => {
  it('pairs a replaced line with its replacement, and leaves the short side empty', () => {
    const rows = toSplitRows(diffLines(lines('a', 'old1', 'old2', 'z'), lines('a', 'new1', 'z')));
    expect(rows.map((r) => [r.left?.text, r.right?.text])).toEqual([
      ['a', 'a'],
      ['old1', 'new1'],
      ['old2', undefined],
      ['z', 'z'],
    ]);
  });
});

describe('the panel that draws it', () => {
  it('sets column widths in a colgroup, not on cells', () => {
    // A fixed-layout table takes its widths from the first row, which is a hunk header spanning
    // every column. Found in the running window: without the colgroup, the line numbers took a
    // sixth of the panel each and the code started a third of the way across.
    const panel = readFileSync(join(__dirname, '..', 'packages', 'ui', 'src', 'components', 'DiffPanel.tsx'), 'utf8');
    expect(panel).toContain('<colgroup>');
    expect(panel).toContain('diff-col-no');
  });
});
