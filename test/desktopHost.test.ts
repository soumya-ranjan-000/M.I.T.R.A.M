import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isSafeExternal } from '../packages/desktop/src/safety';

/**
 * The desktop host: the rules that decide whether something unsafe happens, and the promise that
 * it only claims capabilities it actually has.
 *
 * `safety.ts` is imported and run. The port modules around it cannot be: they import `electron`,
 * which outside the Electron runtime resolves to the path of a binary rather than the API, so
 * the runner cannot load them at all. That is the reason the safety rules were split into a
 * module of their own — the decisions worth testing are kept where a test can reach them, and
 * what is left is thin enough to read.
 *
 * The rest is checked over the source text, which is the only tool available for a file that
 * cannot be imported, and is enough for the questions that matter here: which flags are claimed,
 * and whether the dangerous call is the one being made.
 */
const DESKTOP = join(__dirname, '..', 'packages', 'desktop', 'src');

/**
 * Reads a source file with its comments removed.
 *
 * Without this the prose explaining a rule counts as the rule. Every one of these files
 * documents what it deliberately does *not* do — "never unlinks", "there is nowhere to insert" —
 * so a search for `unlink` or `insertAtCursor` over the raw text matches the explanation and
 * fails on a file that is correct. The same mistake caught me in test/layout.test.ts.
 */
function source(...parts: string[]): string {
  return readFileSync(join(DESKTOP, ...parts), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
}

const main = source('main.ts');
const system = source('ports', 'system.ts');
const editor = source('ports', 'editor.ts');

describe('opening a URL outside the app', () => {
  it('allows the three schemes a link can reasonably use', () => {
    expect(isSafeExternal('https://example.com')).toBe(true);
    expect(isSafeExternal('http://localhost:3000')).toBe(true);
    expect(isSafeExternal('mailto:someone@example.com')).toBe(true);
  });

  it('refuses javascript:, which hands execution back to whoever wrote the link', () => {
    // These URLs come from rendered Markdown — someone else's README, a tool result, a model's
    // own output — so "the user clicked it" is not evidence that the user meant it.
    expect(isSafeExternal('javascript:alert(1)')).toBe(false);
    expect(isSafeExternal('JavaScript:alert(1)')).toBe(false);
  });

  it('refuses file:, which would open anything on disk', () => {
    expect(isSafeExternal('file:///etc/passwd')).toBe(false);
    expect(isSafeExternal('file://localhost/etc/shadow')).toBe(false);
  });

  it('refuses schemes belonging to other installed applications', () => {
    // shell.openExternal hands the string to the OS, which will act on whatever is registered.
    expect(isSafeExternal('vscode://file/etc/passwd')).toBe(false);
    expect(isSafeExternal('smb://host/share')).toBe(false);
    expect(isSafeExternal('data:text/html,<script>alert(1)</script>')).toBe(false);
  });

  it('refuses anything that is not a URL at all', () => {
    // `new URL` throws on these rather than returning something with a protocol.
    expect(isSafeExternal('')).toBe(false);
    expect(isSafeExternal('not a url')).toBe(false);
    expect(isSafeExternal('/etc/passwd')).toBe(false);
    expect(isSafeExternal('example.com')).toBe(false);
  });

  it('is an allowlist, so a new scheme is refused until someone adds it', () => {
    // The point of the shape, not an incidental property: the dangerous schemes are the ones
    // nobody thought of, so the default has to be "no".
    expect(isSafeExternal('totally-made-up-scheme://whatever')).toBe(false);
  });
});

describe('deleting a file', () => {
  it('moves to the recycle bin and never unlinks', () => {
    // The whole reason SystemPort.trash exists: core asks for a deletion it can be wrong about,
    // and the recycle bin is what makes being wrong survivable. A fallback to fs.unlink when
    // trashing fails would quietly turn a recoverable mistake into a permanent one.
    expect(system).toContain('shell.trashItem');
    expect(system).not.toMatch(/\bunlink\b|\brm\b|\brmSync\b/);
  });
});

describe('the capabilities the desktop host claims', () => {
  /** What `main.ts` sends to the renderer. */
  function claimed(): Record<string, boolean> {
    const match = main.match(/capabilities:\s*\{([^}]*)\}/);
    expect(match, 'main.ts should send a capabilities message').toBeTruthy();
    const out: Record<string, boolean> = {};
    for (const [, key, value] of match![1].matchAll(/(\w+)\s*:\s*(true|false)/g)) out[key] = value === 'true';
    return out;
  }

  it('claims openFile, which it really can do', () => {
    // shell.openPath hands the file to whatever the OS uses for it.
    expect(claimed().openFile).toBe(true);
    expect(editor).toContain('shell.openPath');
  });

  it('does not claim insertAtCursor, because there is no editor to insert into', () => {
    // A stub returning false would be worse than an absent method: the flag would be claimed,
    // and the user would get a button that silently does nothing.
    expect(claimed().insertAtCursor).toBeUndefined();
    expect(editor).not.toContain('insertAtCursor');
  });

  it('does not claim showDiff, because the window has no diff viewer', () => {
    // This flag did not exist until the desktop host needed it. Capabilities was written when
    // VS Code was the only host, and left showDiff out on the grounds that every host could
    // show a diff. The first host that could not made that false.
    expect(claimed().showDiff).toBeUndefined();
    expect(editor).not.toContain('showDiff');
  });

  it('does not claim openInTerminal, which needs a terminal emulator it does not have', () => {
    expect(claimed().openInTerminal).toBeUndefined();
  });

  it('claims nothing that EditorPort does not implement', () => {
    // The invariant behind all of the above: every editor-shaped flag has a method behind it.
    // Capabilities is a promise to the UI, and the UI removes buttons rather than disabling
    // them, so a false claim is a button that does nothing at all.
    for (const [flag, value] of Object.entries(claimed())) {
      if (!value || flag === 'openInTerminal') continue;
      expect(editor, `${flag} is claimed, so EditorPort must implement it`).toContain(flag);
    }
  });
});

describe('the View diff button', () => {
  const toolCard = readFileSync(
    join(__dirname, '..', 'packages', 'ui', 'src', 'components', 'ToolCard.tsx'),
    'utf8',
  );

  it('is gated on the capability', () => {
    // It was unconditional until the desktop host existed, which would have given an Electron
    // window a button that posts a message nothing handles.
    expect(toolCard).toMatch(/showDiff\s*&&/);
    expect(toolCard).toContain('useCapabilities');
  });

  it('is still offered by the extension, which does have a diff viewer', () => {
    // Gating without claiming would have removed the button from VS Code too — a silent
    // regression in the host that works.
    const provider = readFileSync(join(__dirname, '..', 'src', 'webview', 'ChatViewProvider.ts'), 'utf8');
    expect(provider).toMatch(/capabilities:\s*\{[^}]*showDiff:\s*true/);
  });
});
