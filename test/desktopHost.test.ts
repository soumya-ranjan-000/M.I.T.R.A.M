import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildMenuTemplate, README_URL } from '../packages/desktop/src/menu';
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

describe('which project a window says it is showing', () => {
  it('stops the page title replacing the window title', () => {
    /*
     * A regression found by probing a real launch, not by reading this file. The renderer ships
     * `<title>M.I.T.R.A.M</title>`, and a page title replaces the window title the moment the
     * document loads — so `setTitle` was silently undone a few milliseconds later and every
     * window came up named after the app, whatever project it held. With one window per project
     * that makes the taskbar a row of identical entries.
     */
    expect(main).toContain('page-title-updated');
    expect(main).toMatch(/page-title-updated[^)]*\)\s*=>\s*event\.preventDefault\(\)/);
  });

  it('names the window after the project it holds', () => {
    // The naming itself is `windowTitle`, tested properly in test/desktopProjects.test.ts. What
    // this file can check is that `main.ts` actually calls it rather than building a title of
    // its own — which it did until a probe showed two windows both called `api`.
    expect(main).toMatch(/setTitle\(windowTitle\(/);
  });

  it('renames every window when one opens or closes', () => {
    // A title depends on what else is open: `~/side/api` is what makes an existing `api` window
    // ambiguous, so the window that changed is not the only one whose name is now wrong.
    expect(main).toContain('retitleWindows');
    expect(main).toMatch(/'closed'[\s\S]{0,400}retitleWindows\(\)/);
  });

  it('does not touch a destroyed WebContents while cleaning up', () => {
    /*
     * A crash, not a cosmetic bug, and the user found it rather than my probe.
     *
     * The `closed` handler read `window.webContents.id` to delete its map entry. By then the
     * WebContents is gone, and `window.webContents` is a getter that *throws*
     * `Object has been destroyed` rather than returning undefined — so closing a second window
     * took down the main process with an uncaught exception. The id is captured before the
     * handler instead; a number outlives the object it came from.
     */
    const closed = main.match(/window\.on\('closed'[\s\S]*?\n {2}\}\);/)?.[0] ?? '';
    expect(closed, "main.ts should have a 'closed' handler").not.toBe('');
    expect(closed).not.toContain('window.webContents');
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

describe('the application menu', () => {
  const build = (over: Partial<Parameters<typeof buildMenuTemplate>[0]> = {}) =>
    buildMenuTemplate({
      isMac: false,
      showDevTools: false,
      appName: 'M.I.T.R.A.M',
      onOpenReadme: () => {},
      // The project-picker half of the template. Its own behaviour is checked in
      // test/desktopProjects.test.ts; here it only has to be present, so these tests keep
      // answering the question they were written for.
      onOpenFolder: () => {},
      recents: [],
      onOpenRecent: () => {},
      ...over,
    });

  /** Every `role` in the template, however deeply nested. */
  function roles(template: unknown[]): string[] {
    const out: string[] = [];
    for (const item of template as { role?: string; submenu?: unknown[] }[]) {
      if (item.role) out.push(item.role);
      if (Array.isArray(item.submenu)) out.push(...roles(item.submenu));
    }
    return out;
  }

  const labels = (template: unknown[]) => (template as { label?: string }[]).map((i) => i.label);

  it('keeps the clipboard roles, which is the whole reason there is a menu', () => {
    // Menu.setApplicationMenu(null) would have removed the menu bar and the accelerators with
    // it: on Linux and Windows these roles are what bind Ctrl+C, Ctrl+V and Ctrl+A. Losing them
    // means a user cannot copy out of the transcript or paste into the composer.
    for (const role of ['cut', 'copy', 'paste', 'selectAll', 'undo', 'redo']) {
      expect(roles(build()), `${role} binds a key the composer needs`).toContain(role);
    }
  });

  it('does not offer DevTools or Reload in a packaged build', () => {
    // Electron's *default* menu ships all three to every user, which is what this window was
    // doing until now — one keystroke from a blank window with no obvious way back.
    const packaged = roles(build({ showDevTools: false }));
    expect(packaged).not.toContain('toggleDevTools');
    expect(packaged).not.toContain('reload');
    expect(packaged).not.toContain('forceReload');
  });

  it('still offers them to developers, who need them', () => {
    const dev = roles(build({ showDevTools: true }));
    expect(dev).toContain('toggleDevTools');
    expect(dev).toContain('reload');
  });

  it('puts the application menu first on macOS, and nowhere else', () => {
    // macOS takes the first menu as the application menu whatever it contains, so without this
    // the File menu would be swallowed into it and come out mangled.
    expect(labels(build({ isMac: true }))[0]).toBe('M.I.T.R.A.M');
    expect(roles(build({ isMac: true }))).toContain('appMenu');
    expect(labels(build({ isMac: false }))[0]).toBe('&File');
    expect(roles(build({ isMac: false }))).not.toContain('appMenu');
  });

  it('offers Quit where each platform expects it', () => {
    // On macOS the OS puts Quit in the application menu, so a second one under File is wrong.
    expect(roles(build({ isMac: false }))).toContain('quit');
    const mac = build({ isMac: true }) as { label?: string; submenu?: { role?: string }[] }[];
    const file = mac.find((m) => m.label === '&File');
    expect(file?.submenu?.map((i) => i.role)).not.toContain('quit');
  });

  it('promises nothing the window cannot do', () => {
    // No "New chat" item: `newChat` is a message the renderer sends *to* the host, and there is
    // no host-to-renderer equivalent, so the item would have nothing to send. This window has no
    // session storage either.
    expect(JSON.stringify(build())).not.toMatch(/New chat/i);
  });

  it('opens a README link the allowlist will accept', () => {
    // It goes out through SystemPort.openExternal, so a file: path would be refused at runtime
    // and the Help item would silently do nothing.
    expect(isSafeExternal(README_URL)).toBe(true);
  });

  it('is labelled with a name a person would recognise', () => {
    /*
     * `app.getName()` falls back to `name` in package.json, which here is the npm scope
     * `@mitram/desktop` — so the Help item read "About @mitram/desktop" in a real launch until
     * `productName` was added. electron-builder.yml sets the same string, but only for packaged
     * builds, so dev and production disagreed.
     */
    const pkg = JSON.parse(readFileSync(join(DESKTOP, '..', 'package.json'), 'utf8'));
    expect(pkg.productName, 'without this Electron shows the npm scope to users').toBe('M.I.T.R.A.M');
    expect(pkg.productName).not.toMatch(/^@|\//);
  });
});
