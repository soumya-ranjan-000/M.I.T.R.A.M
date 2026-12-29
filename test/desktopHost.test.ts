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
/*
 * The window's agent, which is what answers `ready` now that there is one.
 *
 * The capabilities claim used to be made in `main.ts`, back when a window was a shell and the
 * reply was a hardcoded "the agent is not wired up yet". It moved with the handler, so the tests
 * below follow it: the question they ask — does this host claim only what it can do — is
 * unchanged, and the file that answers it is not.
 */
const agent = source('agent.ts');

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
  /** What the window's agent sends to the renderer when it answers `ready`. */
  function claimed(): Record<string, boolean> {
    const match = agent.match(/capabilities:\s*\{([^}]*)\}/);
    expect(match, 'agent.ts should send a capabilities message').toBeTruthy();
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

  it('claims showDiff, and answers it with a panel the UI draws itself', () => {
    // There is no diff editor here, so `showDiff` is not an EditorPort method: the agent reads
    // both sides and sends them as a `diff` message. All three ways to ask for one are answered,
    // because the flag turns on every "View diff" button at once.
    expect(claimed().showDiff).toBe(true);
    expect(agent).toContain("type: 'diff'");
    for (const message of ['viewDiff', 'viewChange', 'viewChatChange']) expect(agent).toContain(`case '${message}'`);
  });

  it('answers revert and keep, so the changed-files panel is not a row of dead buttons', () => {
    for (const message of ['revert', 'revertChatFile', 'revertChat', 'keepChatChanges']) expect(agent).toContain(`case '${message}'`);
    // And it sends what that panel draws from.
    expect(agent).toContain("type: 'checkpoint'");
    expect(agent).toContain("type: 'chatChanges'");
  });

  it('does not claim openInTerminal, which needs a terminal emulator it does not have', () => {
    expect(claimed().openInTerminal).toBeUndefined();
  });

  it('claims nothing that EditorPort does not implement', () => {
    // The invariant behind all of the above: every editor-shaped flag has a method behind it.
    // Capabilities is a promise to the UI, and the UI removes buttons rather than disabling
    // them, so a false claim is a button that does nothing at all.
    for (const [flag, value] of Object.entries(claimed())) {
      // showDiff is the agent's own panel, checked above, not an editor method.
      if (!value || flag === 'openInTerminal' || flag === 'showDiff') continue;
      expect(editor, `${flag} is claimed, so EditorPort must implement it`).toContain(flag);
    }
  });
});

describe('opening a file the renderer names', () => {
  /*
   * `shell.openPath` opens whatever it is given with the OS's default handler, and on Windows
   * that runs an executable. The path arrives from the renderer, which renders Markdown nobody
   * here controls, so it must be confined to the project before it reaches the OS.
   */
  it('confines the path to the project before opening it', () => {
    const openFile = agent.slice(agent.indexOf('private async openFile('));
    const body = openFile.slice(0, openFile.indexOf('\n  }\n'));
    expect(body).toContain('resolveInWorkspace');
    expect(body.indexOf('resolveInWorkspace')).toBeLessThan(body.indexOf('this.deps.openFile'));
  });

  it('never hands the renderer\u2019s path to the OS directly from the main process', () => {
    expect(main).not.toMatch(/openFile\?\.\(message\.path/);
    expect(main).not.toMatch(/case 'openFile'/);
  });
});

describe('the process panel in the desktop window', () => {
  /*
   * A process the agent starts keeps printing long after the tool call that started it returned.
   * The panel is how that output stays visible without the transcript scrolling it away.
   *
   * The protocol, the reducer and the panel already existed — the extension has answered these
   * two messages since the panel was written. The desktop window did not, so it drew an empty
   * panel and the buttons on it posted messages nothing read.
   */
  it('answers the two messages the panel sends', () => {
    expect(agent).toContain("case 'watchProcess'");
    expect(agent).toContain("case 'processAction'");
  });

  it('sends the list when the window loads, not only when a process changes', () => {
    // A reloaded window is not a restarted app: processes started before the reload are still
    // running, and a panel that waited for the next event would look empty while they ran.
    const onReady = agent.match(/private async onReady\([\s\S]*?\n  \}/)?.[0] ?? '';
    expect(onReady, 'onReady should publish the process list').toContain('this.postProcesses()');
  });

  it('gathers output on a timer rather than sending every write', () => {
    // A build tool writes in small pieces many times a second. One message per write is hundreds
    // a second for output that is read by eye.
    expect(agent).toContain('PROCESS_FLUSH_MS');
    expect(agent).toMatch(/processTimer\s*\?\?=\s*setTimeout/);
  });

  it('sends the buffer already printed when the pane opens', () => {
    // Opening the pane on a process that has been running for ten minutes should show those ten
    // minutes, not only what happens next. `reset` tells the pane to replace rather than append.
    const watch = agent.match(/private watchProcess\([\s\S]*?\n  \}/)?.[0] ?? '';
    expect(watch).toContain('this.processes.read(id)');
    expect(watch).toContain('reset: true');
    // The tail only: an hour of output is far more than a pane can show, and more than a message
    // should carry.
    expect(watch).toContain('MAX_LIVE_OUTPUT_CHARS');
  });

  it('does not handle the terminal action, which this host cannot do', () => {
    // The capability is unclaimed, so ProcessPanel draws no terminal button and the message is
    // never sent. Handling it would be answering something the renderer has no way to ask.
    const action = agent.match(/private async processAction\([\s\S]*?\n  \}/)?.[0] ?? '';
    expect(action, 'processAction should exist').toContain("case 'stop'");
    expect(action).not.toContain("case 'terminal'");
  });

  it('stops listening and drops pending output when the window closes', () => {
    // The listener holds the agent alive through a manager it no longer owns, and a pending
    // flush would reach a window that has gone.
    const dispose = agent.match(/dispose\(\): void \{[\s\S]*?\n  \}/)?.[0] ?? '';
    expect(dispose).toContain('clearTimeout(this.processTimer)');
    expect(dispose).toContain('this.offProcessEvents');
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
      onNewChat: () => {},
      onOpenSettings: () => {},
      onSetVoiceKey: () => {},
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

  it('offers New Chat, which the window can now do', () => {
    /*
     * This test used to assert the opposite, and the comment beside it explained why: `newChat`
     * was a message the renderer sent *to* the host with no host-to-renderer equivalent, so a
     * menu item would have had nothing to send, and the window had no session storage anyway.
     *
     * Both halves stopped being true. The menu is built in the main process, which is where the
     * agents live (`agentByWebContents`), so the item calls `handle` directly — the same entry
     * the renderer's own button goes through, no protocol message required. And the window has
     * had a `SessionStore` since sessions were added.
     *
     * Kept rather than deleted: the item exists *because* those two things changed, and a test
     * that only checked for a label would not say so.
     */
    expect(JSON.stringify(build())).toMatch(/New Chat/);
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
