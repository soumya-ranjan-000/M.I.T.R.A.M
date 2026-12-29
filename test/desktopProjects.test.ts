import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildMenuTemplate } from '../packages/desktop/src/menu';
import {
  addRecent,
  folderFromArgv,
  MAX_RECENTS,
  pruneMissing,
  readRecents,
  recentLabels,
  RECENTS_KEY,
  windowTitle,
} from '../packages/desktop/src/projects';

/**
 * The recently-opened projects list.
 *
 * `projects.ts` imports no `electron` and takes `exists` as a parameter rather than calling
 * `fs`, so these are real tests of the real functions. The electron-shaped half — the native
 * dialog, the window per project — lives in `main.ts` and is checked by running the app.
 */

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mitram-projects-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('reading the list back from storage', () => {
  it('survives a file someone edited by hand', () => {
    /*
     * `KeyValuePort.get` returns `unknown`, and the JSON behind it is editable. This matters more
     * than it looks: `Menu.buildFromTemplate` throws on a bad label, and an exception inside
     * `installMenu()` would leave the app with *no* menu — which on Linux and Windows also means
     * no Ctrl+C and no Ctrl+V, because those accelerators are bound by the menu.
     */
    expect(readRecents(undefined)).toEqual([]);
    expect(readRecents(null)).toEqual([]);
    expect(readRecents('/some/path')).toEqual([]);
    expect(readRecents({ 0: '/a' })).toEqual([]);
    expect(readRecents(42)).toEqual([]);
  });

  it('keeps the usable entries and drops the rest', () => {
    // Partial junk is the realistic case: one bad entry should not cost the whole list.
    expect(readRecents(['/a', 42, null, '/b', '', { path: '/c' }])).toEqual(['/a', '/b']);
  });
});

describe('adding a project', () => {
  it('puts the newest first', () => {
    expect(addRecent(['/a', '/b'], '/c')).toEqual(['/c', '/a', '/b']);
  });

  it('moves an existing entry up rather than repeating it', () => {
    expect(addRecent(['/a', '/b', '/c'], '/c')).toEqual(['/c', '/a', '/b']);
  });

  it('recognises the same folder written differently', () => {
    // Identity is `projectKey`, not the string, so a trailing slash is not a second project.
    const repo = join(dir, 'repo');
    mkdirSync(repo, { recursive: true });

    expect(addRecent([`${repo}/`], repo)).toEqual([repo]);
  });

  it('recognises a symlinked checkout as the project already listed', () => {
    const real = join(dir, 'real');
    const link = join(dir, 'link');
    mkdirSync(real, { recursive: true });
    symlinkSync(real, link, 'dir');

    // One entry, and it is the spelling the user just opened.
    expect(addRecent([real], link)).toEqual([link]);
  });

  it('treats two spellings of one Windows path as one project', () => {
    // Dead code on the machine running this suite, so it takes the platform as an argument.
    expect(addRecent(['C:\\Work\\Api'], 'c:\\work\\api', { platform: 'win32' })).toEqual(['c:\\work\\api']);
    expect(addRecent(['/Work/Api'], '/work/api', { platform: 'linux' })).toEqual(['/work/api', '/Work/Api']);
  });

  it('stays a menu rather than growing into a list', () => {
    const many = Array.from({ length: MAX_RECENTS + 5 }, (_, i) => `/p${i}`);
    const after = addRecent(many, '/new');

    expect(after).toHaveLength(MAX_RECENTS);
    expect(after[0]).toBe('/new');
    // The oldest fell off the end, not the newest.
    expect(after).not.toContain(`/p${MAX_RECENTS + 4}`);
  });
});

describe('forgetting folders that are gone', () => {
  it('drops an entry whose folder was deleted', () => {
    // The list outlives the folders in it: projects get deleted, renamed, or sit on a drive that
    // is not mounted today. An entry that opens an empty window helps nobody.
    const exists = (p: string) => p === '/kept';
    expect(pruneMissing(['/kept', '/gone'], exists)).toEqual(['/kept']);
  });

  it('keeps the order of what remains', () => {
    const exists = (p: string) => p !== '/b';
    expect(pruneMissing(['/a', '/b', '/c'], exists)).toEqual(['/a', '/c']);
  });
});

describe('labelling the menu items', () => {
  it('shows just the folder name when that is unambiguous', () => {
    expect(recentLabels(['/home/me/work/api', '/home/me/site'])).toEqual(['api', 'site']);
  });

  it('adds the parent only where two projects share a name', () => {
    // Without this, `~/work/api` and `~/side/api` are two identical menu items that do different
    // things — and `work/api` would be noise when there is only one `api`.
    expect(recentLabels(['/home/me/work/api', '/home/me/side/api', '/home/me/notes'])).toEqual([
      'work/api',
      'side/api',
      'notes',
    ]);
  });

  it('gives every entry a label, even a path with no parent', () => {
    // An empty label would be an invisible, unclickable menu item.
    for (const label of recentLabels(['/', 'C:\\', '/home/me/repo'])) {
      expect(label.length).toBeGreaterThan(0);
    }
  });

  it('produces one label per entry, in order', () => {
    const list = ['/a/x', '/b/x', '/c/y'];
    expect(recentLabels(list)).toHaveLength(list.length);
  });
});

describe('the File menu', () => {
  const build = (recents: { label: string; path: string }[] = [], onOpenRecent = (_: string) => {}) =>
    buildMenuTemplate({
      isMac: false,
      showDevTools: false,
      appName: 'M.I.T.R.A.M',
      onOpenReadme: () => {},
      onOpenFolder: () => {},
      recents,
      onOpenRecent,
      onNewChat: () => {},
      onOpenSettings: () => {},
      onSetVoiceKey: () => {},
    });

  const fileMenu = (template: unknown[]) =>
    (template as { label?: string; submenu?: Record<string, unknown>[] }[]).find((m) => m.label === '&File')?.submenu ?? [];

  it('offers Open Folder on the key every application uses for it', () => {
    const open = fileMenu(build()).find((i) => String(i.label).startsWith('Open Folder'));
    expect(open?.accelerator).toBe('CmdOrCtrl+O');
  });

  it('starts a chat on Ctrl+N, and a window only on Ctrl+O', () => {
    // The two keys mean different things here, and the difference is the whole model: a window
    // is a project, a chat is a piece of work inside one. Ctrl+N making a second window would
    // say projects are cheap and chats are not, which is backwards.
    const newChat = fileMenu(build()).find((i) => i.label === 'New Chat');
    expect(newChat?.accelerator).toBe('CmdOrCtrl+N');
  });

  it('offers Settings before anything has gone wrong', () => {
    // The renderer offers Settings too, but its other entry point is an error box — and the one
    // setting with no default, `endpoint`, is the reason that error appears. A first run should
    // not have to fail in order to find where settings live.
    const settings = fileMenu(build()).find((i) => String(i.label).startsWith('Settings'));
    expect(settings?.accelerator).toBe('CmdOrCtrl+,');
  });

  it('runs the handler it was given when New Chat is clicked', () => {
    // The menu is one object for the whole app while a chat belongs to a window, so the item
    // must call out rather than capture anything at build time.
    let started = 0;
    const template = buildMenuTemplate({
      isMac: false,
      showDevTools: false,
      appName: 'M.I.T.R.A.M',
      onOpenReadme: () => {},
      onOpenFolder: () => {},
      recents: [],
      onOpenRecent: () => {},
      onNewChat: () => void started++,
      onOpenSettings: () => {},
      onSetVoiceKey: () => {},
    });

    const item = fileMenu(template).find((i) => i.label === 'New Chat') as { click: () => void };
    item.click();
    expect(started).toBe(1);
  });

  it('greys out Open Recent rather than hiding it when there is nothing yet', () => {
    // A menu that is a different shape on a first run than on every run after looks broken; a
    // greyed item explains itself where a missing one does not.
    const recent = fileMenu(build()).find((i) => i.label === 'Open Recent');
    expect(recent).toBeDefined();
    expect(recent?.enabled).toBe(false);
  });

  it('lists the recents and opens the one that was clicked', () => {
    const opened: string[] = [];
    const template = build(
      [
        { label: 'api', path: '/home/me/work/api' },
        { label: 'notes', path: '/home/me/notes' },
      ],
      (p) => opened.push(p),
    );

    const recent = fileMenu(template).find((i) => i.label === 'Open Recent');
    expect(recent?.enabled).toBe(true);

    const items = recent?.submenu as { label: string; click: () => void }[];
    expect(items.map((i) => i.label)).toEqual(['api', 'notes']);

    // The path, not the label: the label is deliberately lossy, so clicking must not use it.
    items[1].click();
    expect(opened).toEqual(['/home/me/notes']);
  });
});

describe('what a window calls itself', () => {
  it('names the window after its project', () => {
    expect(windowTitle('/home/me/work/api', [], 'M.I.T.R.A.M')).toBe('api — M.I.T.R.A.M');
  });

  it('is just the app name when no folder is open', () => {
    // A window with no project is a real state, not a missing argument.
    expect(windowTitle(undefined, [], 'M.I.T.R.A.M')).toBe('M.I.T.R.A.M');
  });

  it('tells two open projects with the same name apart', () => {
    /*
     * Found by probing a real launch: opening `~/work/api` and `~/side/api` gave two windows
     * both called `api — M.I.T.R.A.M`. One window per project is the whole feature, so a
     * taskbar that cannot tell two of them apart undoes it. The menu labels already avoided
     * this; the title did not.
     */
    const others = ['/home/me/side/api'];
    expect(windowTitle('/home/me/work/api', others, 'M.I.T.R.A.M')).toBe('work/api — M.I.T.R.A.M');
  });

  it('does not lengthen a name because of a project that is merely in the recents', () => {
    // `others` is what is open *now*. A window should not grow a prefix because of something
    // closed last week, which is why this takes the open projects rather than the recents list.
    expect(windowTitle('/home/me/work/api', [], 'M.I.T.R.A.M')).toBe('api — M.I.T.R.A.M');
  });
});

describe('where the list is kept', () => {
  it('is global rather than per-project', () => {
    // A recents list in project storage would only ever hold the project it is in.
    expect(RECENTS_KEY).toBe('recentProjects');
  });
});

describe('a folder named on the command line', () => {
  it('reads the last argument after the app, in a packaged build and in development', () => {
    expect(folderFromArgv(['/opt/mitram/mitram', '/work/api'], '/home/me', true)).toBe('/work/api');
    // Development: [electron, appPath, ...args]. The app path is not a project.
    expect(folderFromArgv(['/x/electron', 'packages/desktop', '/work/api'], '/home/me', false)).toBe('/work/api');
    expect(folderFromArgv(['/x/electron', 'packages/desktop'], '/home/me', false)).toBeUndefined();
  });

  it('ignores switches, which Chromium adds to a second instance\u2019s argv', () => {
    expect(folderFromArgv(['/opt/mitram/mitram', '--allow-file-access-from-files', '--user-data-dir=/tmp/x'], '/home/me', true)).toBeUndefined();
    expect(folderFromArgv(['/opt/mitram/mitram', '--no-sandbox', '/work/api', '--enable-logging'], '/home/me', true)).toBe('/work/api');
  });

  it('resolves a relative folder against where the command was run, so `mitram .` means that folder', () => {
    expect(folderFromArgv(['/opt/mitram/mitram', '.'], '/home/me/side/api', true)).toBe('/home/me/side/api');
    expect(folderFromArgv(['/opt/mitram/mitram', '../web'], '/home/me/side/api', true)).toBe('/home/me/side/web');
  });

  it('opens nothing when no folder is named', () => {
    expect(folderFromArgv(['/opt/mitram/mitram'], '/home/me', true)).toBeUndefined();
    expect(folderFromArgv([], '/home/me', true)).toBeUndefined();
  });
});

describe('one copy of the app', () => {
  const DESKTOP = join(__dirname, '..', 'packages', 'desktop');
  const main = readFileSync(join(DESKTOP, 'src', 'main.ts'), 'utf8');

  it('takes the single-instance lock, and hands a second launch\u2019s folder to the first', () => {
    // Two copies would share one user-data directory and write over each other's chats.
    expect(main).toContain('app.requestSingleInstanceLock()');
    expect(main).toMatch(/'second-instance'[\s\S]{0,200}folderFromArgv\(argv, workingDirectory/);
  });

  it('opens a folder named on the first launch through openProject, so it is checked and remembered', () => {
    expect(main).toMatch(/folderFromArgv\(process\.argv, process\.cwd\(\), app\.isPackaged\)[\s\S]{0,80}openProject\(named\)/);
  });

  it('packages without source maps, which would ship the source the package config keeps out', () => {
    const esbuild = readFileSync(join(DESKTOP, 'esbuild.mjs'), 'utf8');
    expect(esbuild).toContain('sourcemap: !production');
    const pkg = JSON.parse(readFileSync(join(DESKTOP, 'package.json'), 'utf8'));
    expect(pkg.scripts.package).toContain('--production');
  });
});
