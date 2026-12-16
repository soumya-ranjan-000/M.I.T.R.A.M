import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, shell, type IpcMainEvent } from 'electron';
import { isWebviewToHost, type HostToWebview, type WebviewToHost } from '@mitram/core/protocol';
import { buildMenuTemplate, README_URL } from './menu';
import { addRecent, MAX_RECENTS, pruneMissing, readRecents, recentLabels, RECENTS_KEY, windowTitle } from './projects';
import { isSafeExternal } from './safety';
import { createEditorPort } from './ports/editor';
import { createKeyValuePort, createPathsPort, ensureStorageDirs, projectKey } from './ports/storage';
import { createSystemPort } from './ports/system';

/**
 * The Electron main process.
 *
 * Still a shell, but no longer an empty one. It opens a window, loads the same renderer bundle
 * the extension loads, and now holds real `EditorPort` and `SystemPort` implementations — so
 * copying text, opening a file and moving one to the recycle bin work here. What is still
 * missing is the agent: nothing in `packages/core` is started, so a message is not answered by
 * a model. See the README next to this file.
 *
 * Wiring a half-working agent in would be worse than wiring none: a window that answers some
 * messages and silently ignores others is far harder to reason about than one that says plainly
 * what it cannot do.
 */

/** Built once. Both are stateless, so there is no reason for a window to own them. */
const editor = createEditorPort();
const system = createSystemPort();

/** Where the staged renderer lives, next to the compiled main process. See `scripts/stage.mjs`. */
const RENDERER = path.join(__dirname, 'index.html');
const PRELOAD = path.join(__dirname, 'preload.js');

/**
 * Which project each window is showing.
 *
 * Keyed by `WebContents.id` rather than the window, because that is what a message arriving on
 * IPC identifies itself by: `handleMessage` gets an event, not a window. One window per project
 * is the whole point — two projects open at once must not share storage — so this is what makes
 * a window's `PathsPort` its own rather than the app's.
 */
const projectByWebContents = new Map<number, string>();

/** Shared by every project on this machine: the recents list, and nothing else yet. */
let globalState: ReturnType<typeof createKeyValuePort>;

function recents(): string[] {
  // Pruned on every read. The list outlives the folders in it — projects get deleted, renamed,
  // or sit on a drive that is not mounted today — and an entry that opens an empty window helps
  // nobody. `existsSync` is the one filesystem call; `pruneMissing` itself stays testable.
  return pruneMissing(readRecents(globalState.get(RECENTS_KEY)), existsSync);
}

/**
 * Records a project as most-recently-opened and rebuilds the menu.
 *
 * The menu has to be rebuilt rather than updated: Electron's menu is a static structure once
 * `setApplicationMenu` has taken it, so a new entry in Open Recent is only visible after a fresh
 * template. Cheap, and it happens once per folder opened.
 */
function rememberProject(projectRoot: string): void {
  void globalState.set(RECENTS_KEY, addRecent(recents(), projectRoot, { max: MAX_RECENTS }));
  installMenu();
}

/**
 * Brings an already-open project to the front instead of opening it twice.
 *
 * Identity is `projectKey`, not the string, so a folder reached through a symlink or typed with
 * a different trailing slash is recognised as the one already on screen. Two windows on one
 * project would mean two views of the same chat history, each overwriting the other.
 */
function windowShowing(projectRoot: string): BrowserWindow | undefined {
  const key = projectKey(projectRoot);
  for (const window of BrowserWindow.getAllWindows()) {
    const open = projectByWebContents.get(window.webContents.id);
    if (open !== undefined && projectKey(open) === key) return window;
  }
  return undefined;
}

/** The projects open in every window but this one, which is what a title disambiguates against. */
function openProjects(except?: BrowserWindow): string[] {
  return BrowserWindow.getAllWindows()
    .filter((window) => window !== except)
    .map((window) => projectByWebContents.get(window.webContents.id))
    .filter((projectRoot): projectRoot is string => projectRoot !== undefined);
}

/**
 * Renames every window, because a title depends on what else is open.
 *
 * Opening `~/side/api` is what makes an existing `api` window ambiguous, so the window that
 * changed is not the only one whose name is now wrong. Closing one has the same effect in
 * reverse: a window keeping a `work/` prefix it no longer needs is clutter rather than a bug,
 * but it is just as easy to fix here.
 */
function retitleWindows(): void {
  for (const window of BrowserWindow.getAllWindows()) {
    const projectRoot = projectByWebContents.get(window.webContents.id);
    window.setTitle(windowTitle(projectRoot, openProjects(window), app.getName()));
  }
}

/**
 * Opens a project, or focuses the window already showing it.
 *
 * The folder is checked here rather than trusted: a recents entry can name a folder that was
 * deleted since, and `showOpenDialog` cannot return one but a stale menu can.
 */
function openProject(projectRoot: string): void {
  if (!existsSync(projectRoot)) {
    // Dropped from the list by the next `recents()` call; rebuilding the menu is what makes the
    // dead entry disappear rather than sitting there failing silently.
    installMenu();
    void dialog.showMessageBox({
      type: 'warning',
      message: 'That folder is no longer there.',
      detail: projectRoot,
    });
    return;
  }

  const existing = windowShowing(projectRoot);
  if (existing) {
    if (existing.isMinimized()) existing.restore();
    existing.focus();
    return;
  }

  rememberProject(projectRoot);
  createWindow(projectRoot);
}

/** The folder picker. Native, so there is no UI to build and no new protocol message. */
async function promptForProject(): Promise<void> {
  const { canceled, filePaths } = await dialog.showOpenDialog({
    title: 'Open Folder',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (canceled || !filePaths[0]) return;
  openProject(filePaths[0]);
}

/**
 * One window, showing one project.
 *
 * `projectRoot` is optional because a window with no folder open is a real state, not a missing
 * argument: the app starts that way on a first run, and `PathsPort` is documented to still
 * return somewhere writable. That bucket is shared, which is the one case where two windows do
 * use the same storage — and they are both the same "no project", so that is correct.
 */
function createWindow(projectRoot?: string): BrowserWindow {
  // Made before the window, so a failure to create the directories happens here rather than
  // after a window is already on screen with nowhere to write.
  const paths = createPathsPort({ userDataDir: app.getPath('userData'), projectRoot });
  ensureStorageDirs(paths);

  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 680,
    minHeight: 520,
    // Hidden until the first paint, so the window never shows an unstyled flash.
    show: false,
    /*
     * Matched to the OS, because the stylesheet is.
     *
     * `standalone.css` sets `color-scheme: light dark` and builds every colour with
     * `light-dark()`, so with no theme class the page follows the system preference. A hardcoded
     * value is therefore right only by luck: on a machine whose preference is the other way it
     * paints one colour and then flips to the other, which is the flash `backgroundColor` exists
     * to prevent, pointing backwards.
     *
     * The two values are `--vscode-editor-background` from that file, which is what this stands
     * in for until the first paint.
     */
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1f1f1f' : '#ffffff',
    webPreferences: {
      preload: PRELOAD,

      // The three that matter, all at their safe setting and all stated explicitly rather than
      // left to a default that could change between Electron majors:
      //
      //   contextIsolation  the preload and the page get separate JavaScript worlds, so the page
      //                     cannot reach or patch anything the preload holds.
      //   nodeIntegration   no `require`, no `process`, no filesystem from page scripts.
      //   sandbox           the renderer runs in an OS-level sandbox, which is what contains a
      //                     renderer that has already been compromised.
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,

      // Off: this app has no need to reach another origin, and leaving it on would let a bug in
      // rendered content make requests with the window's authority.
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });

  window.once('ready-to-show', () => window.show());

  /*
   * Captured now, not read inside the handler below.
   *
   * By the time `closed` fires the WebContents is gone, and `window.webContents` is a getter
   * that throws `Object has been destroyed` rather than returning undefined — so reading the id
   * there crashed the main process with an uncaught exception the moment a second window was
   * closed. The number is just a number and outlives the object it came from.
   */
  const webContentsId = window.webContents.id;

  if (projectRoot !== undefined) projectByWebContents.set(webContentsId, projectRoot);
  window.on('closed', () => {
    // Removed rather than left to accumulate: `windowShowing` walks the live windows and asks
    // this map what each one holds, so a stale entry for a closed window would be a leak that
    // never answers anything.
    projectByWebContents.delete(webContentsId);
    // Closing `~/side/api` is what lets the remaining `work/api` go back to plain `api`.
    retitleWindows();
  });

  /*
   * The title is the only place the window says which project it is. With several open at once —
   * the whole point of a window per project — the taskbar is otherwise a row of identical
   * entries.
   *
   * Two bugs here, both found by probing a real launch rather than by reading this file.
   *
   * `preventDefault` is what makes the title stick: the renderer carries
   * `<title>M.I.T.R.A.M</title>`, and a page title replaces the window title the moment the
   * document loads, so `setTitle` alone was silently undone a few milliseconds later and every
   * window came up named after the app whatever project it held.
   *
   * And a bare basename is not enough. Opening `~/work/api` and `~/side/api` gave two windows
   * both called `api — M.I.T.R.A.M`, which is the same mistake the menu labels already avoid.
   * `windowTitle` disambiguates against the projects that are open *now*.
   */
  window.on('page-title-updated', (event) => event.preventDefault());
  window.setTitle(windowTitle(projectRoot, openProjects(window), app.getName()));

  // The other windows' titles are now possibly wrong in the same way: the one just opened may be
  // what makes an existing `api` ambiguous. Retitling every window keeps them consistent.
  retitleWindows();

  // Nothing in this app should ever navigate. The renderer is a single page: any navigation is
  // either a bug or an attempt to replace the UI with someone else's. Links that look like they
  // should open a browser do so, in the user's browser, outside this window's authority.
  window.webContents.on('will-navigate', (event, url) => {
    event.preventDefault();
    if (isSafeExternal(url)) void shell.openExternal(url);
  });

  window.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternal(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });

  void window.loadFile(RENDERER);
  return window;
}

/**
 * The host half of the protocol.
 *
 * What this host claims is exactly what it implements. `openFile` is offered because
 * `shell.openPath` really does open a file; the other three are left absent because they are
 * not possible here — there is no cursor to insert at, no terminal emulator, and no diff
 * viewer. By the rule set in 10.22 the UI reads an absent flag as "no" and removes those
 * buttons rather than disabling them, so what remains is a window with no dead affordances.
 *
 * The messages that need an agent are still unanswered. That is the honest state: a window that
 * acknowledged them would look functional when it is not.
 */
function handleMessage(event: IpcMainEvent, raw: unknown): void {
  // Everything arriving here crossed a process boundary from the renderer, so it is checked
  // rather than trusted. `isWebviewToHost` is the same validator the extension uses — a
  // compromised renderer gets no more reach over IPC than it has over `postMessage`.
  if (!isWebviewToHost(raw)) return;
  const message: WebviewToHost = raw;

  const reply = (response: HostToWebview) => {
    if (!event.sender.isDestroyed()) event.sender.send('mitram:to-renderer', response);
  };

  switch (message.type) {
    case 'ready':
      reply({ type: 'capabilities', capabilities: { openFile: true } });
      reply({
        type: 'error',
        message: 'This window is a shell: the agent is not wired up yet. See packages/desktop/README.md.',
      });
      return;

    // The three below need no agent: they are the host doing something on the user's behalf,
    // which is precisely what the ports are for.
    case 'openFile':
      void editor.openFile?.(message.path, message.line);
      return;

    case 'copyCode':
      void system.copyText(message.code);
      return;

    default:
      // Deliberately silent. Every other message needs an agent behind it, and acknowledging
      // them would make the window look functional when it is not.
      return;
  }
}

/**
 * Replaces Electron's built-in menu.
 *
 * Without this call the default template ships, and it offers every user Reload, Force Reload
 * and Toggle DevTools — one keystroke from a blank window with no obvious way back, or a
 * developer pane nobody asked for. Those three are kept only in an unpackaged build.
 *
 * Setting `null` instead would be worse than either: on Linux and Windows the menu is what binds
 * the clipboard accelerators, so removing it stops Ctrl+C and Ctrl+V working in the composer.
 */
function installMenu(): void {
  const list = recents();
  const labels = recentLabels(list);

  const template = buildMenuTemplate({
    isMac: process.platform === 'darwin',
    showDevTools: !app.isPackaged,
    appName: app.getName(),
    // Through the port, so the scheme allowlist applies to this URL like any other.
    onOpenReadme: () => void system.openExternal(README_URL),
    onOpenFolder: () => void promptForProject(),
    recents: list.map((projectRoot, index) => ({ label: labels[index] ?? projectRoot, path: projectRoot })),
    onOpenRecent: openProject,
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.whenReady().then(() => {
  // Global storage first: the menu reads the recents list out of it, so it has to exist before
  // the first `installMenu`.
  const paths = createPathsPort({ userDataDir: app.getPath('userData') });
  ensureStorageDirs(paths);
  globalState = createKeyValuePort(path.join(paths.globalStorageDir(), 'state.json'));

  ipcMain.on('mitram:to-host', handleMessage);
  installMenu();

  // Reopens whatever was open last. A window with no project is a real state rather than a
  // failure, so a first run — or a recents list whose folders have all gone — still gets a
  // window, and it is the one that explains what this app cannot do yet.
  const [last] = recents();
  createWindow(last);

  // macOS keeps the process alive with no windows; clicking the dock icon reopens one.
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow(recents()[0]);
  });
});

// Everywhere except macOS, closing the last window quits.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
