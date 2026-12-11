import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gatherContext } from '@mitram/core/agent/gatherContext';
import type { ActiveEditorContext } from '@mitram/core/ports';

/**
 * Until Phase 10B this took a `vscode.TextEditor` and read the workspace root from the editor,
 * so it needed a running VS Code. It now takes what the host already knows: the active file as
 * an `ActiveEditorContext`, and the root.
 */
let root: string;

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'mitram-context-'));
  await fs.writeFile(path.join(root, 'a.ts'), 'export const a = 1;\n');
  await fs.mkdir(path.join(root, 'src'));
  await fs.writeFile(path.join(root, 'src', 'b.ts'), 'export const b = 2;\n');
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const active: ActiveEditorContext = { path: 'open.ts', text: 'export const open = true;\n' };

describe('gatherContext: the active file', () => {
  it('includes it when asked', async () => {
    const parts = await gatherContext({ includeActive: true, active, mentions: [], root });
    expect(parts).toEqual([{ kind: 'file', path: 'open.ts', text: active.text, truncated: false }]);
  });

  it('leaves it out when not asked', async () => {
    expect(await gatherContext({ includeActive: false, active, mentions: [], root })).toEqual([]);
  });

  it('prefers the selection over the whole file', async () => {
    const withSelection: ActiveEditorContext = {
      ...active,
      selection: { startLine: 2, endLine: 4, text: 'const picked = 1;' },
    };
    const parts = await gatherContext({ includeActive: true, active: withSelection, mentions: [], root });
    expect(parts).toEqual([{ kind: 'selection', path: 'open.ts', startLine: 2, endLine: 4, text: 'const picked = 1;' }]);
  });

  it('copes with a host that has no editor at all', async () => {
    // A desktop or web host passes undefined; only mentions are read.
    const parts = await gatherContext({ includeActive: true, active: undefined, mentions: ['a.ts'], root });
    expect(parts.map((p) => p.kind)).toEqual(['file']);
  });

  it('truncates a very large file and says so', async () => {
    const huge: ActiveEditorContext = { path: 'big.ts', text: 'x'.repeat(70_000) };
    const [part] = await gatherContext({ includeActive: true, active: huge, mentions: [], root });
    expect(part).toMatchObject({ kind: 'file', truncated: true });
    expect((part as { text: string }).text.length).toBeLessThan(70_000);
  });
});

describe('gatherContext: mentions', () => {
  it('reads mentioned files from the workspace', async () => {
    const parts = await gatherContext({ includeActive: false, active: undefined, mentions: ['a.ts', 'src/b.ts'], root });
    expect(parts).toEqual([
      { kind: 'file', path: 'a.ts', text: 'export const a = 1;\n', truncated: false },
      { kind: 'file', path: 'src/b.ts', text: 'export const b = 2;\n', truncated: false },
    ]);
  });

  it('does not read the active file twice', async () => {
    const sameFile: ActiveEditorContext = { path: 'a.ts', text: 'from the editor, not from disk' };
    const parts = await gatherContext({ includeActive: true, active: sameFile, mentions: ['a.ts'], root });
    // The editor's copy wins: it may hold unsaved changes.
    expect(parts).toEqual([{ kind: 'file', path: 'a.ts', text: 'from the editor, not from disk', truncated: false }]);
  });

  it('skips a mention that does not exist instead of failing', async () => {
    const parts = await gatherContext({ includeActive: false, active: undefined, mentions: ['gone.ts', 'a.ts'], root });
    expect(parts.map((p) => 'path' in p && p.path)).toEqual(['a.ts']);
  });

  it('refuses a mention that points outside the workspace', async () => {
    // The same guard every file tool uses; a mention must not become a way out of the project.
    const parts = await gatherContext({
      includeActive: false,
      active: undefined,
      mentions: ['../escape.ts', '/etc/passwd'],
      root,
    });
    expect(parts).toEqual([]);
  });

  it('reads nothing when there is no workspace', async () => {
    const parts = await gatherContext({ includeActive: false, active: undefined, mentions: ['a.ts'], root: undefined });
    expect(parts).toEqual([]);
  });
});
