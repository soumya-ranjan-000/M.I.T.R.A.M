import type { MenuItemConstructorOptions } from 'electron';

/**
 * The application menu.
 *
 * Built as a pure function so it can be tested: this module imports *types* from `electron` and
 * nothing else, and `import type` is erased at compile time, so the test runner can load it.
 * The same trick as `safety.ts`, and the same reason — the interesting decisions here are about
 * what is exposed, which is worth pinning down.
 *
 * There is a menu at all because of what removing it would cost. `Menu.setApplicationMenu(null)`
 * takes the menu bar away, and on Linux and Windows it takes the standard accelerators with it:
 * the clipboard roles below are what bind Ctrl+C, Ctrl+V and Ctrl+A. Without them a user cannot
 * copy out of the transcript or paste into the composer, which is a far worse outcome than a
 * menu bar nobody looks at.
 */

/** The project page. `https`, so it passes the allowlist in `safety.ts`. */
export const README_URL = 'https://github.com/soumya-ranjan-000/M.I.T.R.A.M';

interface MenuOptions {
  /** macOS needs an application menu first, or the File and Edit menus come out mangled. */
  isMac: boolean;
  /**
   * Whether to offer Reload and Toggle DevTools.
   *
   * False in a packaged build. Electron's *default* menu ships them to everyone, which is how
   * this window was behaving until now — an end user one keystroke away from a blank window
   * they have no obvious way out of, or a DevTools pane they did not ask for.
   */
  showDevTools: boolean;
  appName: string;
  onOpenReadme: () => void;
  /** Opens the folder picker. */
  onOpenFolder: () => void;
  /**
   * The recently-opened projects, most recent first, already labelled.
   *
   * Labels come from `recentLabels` rather than being derived here, because telling `~/work/api`
   * from `~/side/api` needs the whole list, not one entry at a time.
   */
  recents: readonly { label: string; path: string }[];
  onOpenRecent: (projectRoot: string) => void;
  /** Starts a new chat in the focused window. */
  onNewChat: () => void;
  /** Opens the settings file. */
  onOpenSettings: () => void;
  /**
   * Asks for the transcription endpoint's key. The extension has a command for this; here there
   * is no command palette, and the key must go through the key window rather than a settings file.
   */
  onSetVoiceKey: () => void;
}

export function buildMenuTemplate({
  isMac,
  showDevTools,
  appName,
  onOpenReadme,
  onOpenFolder,
  recents,
  onOpenRecent,
  onNewChat,
  onOpenSettings,
  onSetVoiceKey,
}: MenuOptions): MenuItemConstructorOptions[] {
  const viewItems: MenuItemConstructorOptions[] = [
    { role: 'resetZoom' },
    { role: 'zoomIn' },
    { role: 'zoomOut' },
    { type: 'separator' },
    { role: 'togglefullscreen' },
  ];

  if (showDevTools) {
    viewItems.unshift({ role: 'reload' }, { role: 'forceReload' }, { role: 'toggleDevTools' }, { type: 'separator' });
  }

  return [
    // On macOS the first menu is the application menu, whatever it is called, and the OS puts
    // Quit and Services in it. Everywhere else Quit belongs under File.
    ...(isMac ? ([{ role: 'appMenu', label: appName }] as MenuItemConstructorOptions[]) : []),
    {
      label: '&File',
      submenu: [
        // Ctrl+N starts a chat rather than opening a window, which is the reading the rest of
        // the app supports: a window is a project, and a chat is a piece of work inside one.
        // A second window is `Open Folder…` below, because that is the only thing that makes
        // one — one folder per window, deliberately.
        { label: 'New Chat', accelerator: 'CmdOrCtrl+N', click: onNewChat },
        { type: 'separator' },
        { label: 'Open Folder…', accelerator: 'CmdOrCtrl+O', click: onOpenFolder },
        {
          label: 'Open Recent',
          // Disabled rather than hidden when empty: an item that appears only sometimes makes the
          // menu a different shape on a first run than on every run after, and a greyed entry
          // explains itself ("nothing here yet") where a missing one looks like a bug.
          enabled: recents.length > 0,
          submenu: recents.map(({ label, path }) => ({ label, click: () => onOpenRecent(path) })),
        },
        { type: 'separator' },
        // Reachable before anything goes wrong. The renderer offers Settings too, but its other
        // entry point is an error box — and the one setting with no default, `endpoint`, is the
        // reason that error appears. A first run should not have to fail to find it.
        //
        // macOS would put this under the app menu rather than File. That menu is built by
        // Electron's `appMenu` role, which takes no extra items, so it lives here on every
        // platform instead of being absent on one.
        { label: 'Settings…', accelerator: 'CmdOrCtrl+,', click: onOpenSettings },
        { label: 'Set Voice API Key…', click: onSetVoiceKey },
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit' },
      ],
    },
    {
      label: '&Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    { label: '&View', submenu: viewItems },
    { label: '&Window', submenu: [{ role: 'minimize' }, ...(isMac ? [] : ([{ role: 'close' }] as MenuItemConstructorOptions[]))] },
    {
      label: '&Help',
      submenu: [{ label: `About ${appName}`, click: onOpenReadme }],
    },
  ];
}

interface WorkspaceMenuOptions {
  /** Folders open in a window right now, already labelled; `current` is the window asking. */
  open: readonly { label: string; path: string; current: boolean }[];
  /** Recently opened folders, most recent first, already labelled. Ones that are open are dropped here. */
  recents: readonly { label: string; path: string }[];
  /** Opens a folder, or focuses the window already showing it. */
  onOpen: (projectRoot: string) => void;
  onOpenFolder: () => void;
}

/**
 * The folder menu under the title bar's pill: how a second project is opened from inside a window.
 *
 * Open folders first, then recents, then Open Folder…. Choosing one opens or focuses *that*
 * project's window; it never re-points the window it was chosen from, because a run in progress
 * and its approvals belong to this window's folder. The window asking is shown but not offered,
 * named "this window" rather than ticked: a tick would suggest several could be ticked, which is
 * the multi-root idea one-folder-per-window rejects.
 */
export function buildWorkspaceMenuTemplate({ open, recents, onOpen, onOpenFolder }: WorkspaceMenuOptions): MenuItemConstructorOptions[] {
  const openPaths = new Set(open.map((entry) => entry.path));
  const closedRecents = recents.filter((entry) => !openPaths.has(entry.path));
  const items: MenuItemConstructorOptions[] = [];

  if (open.length > 0) {
    items.push({ label: 'Open folders', enabled: false });
    // The current window first, so the list starts with where you are.
    for (const entry of [...open].sort((a, b) => Number(b.current) - Number(a.current))) {
      items.push(
        entry.current
          ? { label: `${entry.label} — this window`, enabled: false }
          : { label: entry.label, click: () => onOpen(entry.path) },
      );
    }
  }

  if (closedRecents.length > 0) {
    if (items.length > 0) items.push({ type: 'separator' });
    items.push({ label: 'Recent', enabled: false });
    for (const entry of closedRecents) items.push({ label: entry.label, click: () => onOpen(entry.path) });
  }

  if (items.length > 0) items.push({ type: 'separator' });
  // Shown for its shortcut only: the application menu owns Ctrl+O, and a popup does not register it.
  items.push({ label: 'Open Folder…', accelerator: 'CmdOrCtrl+O', registerAccelerator: false, click: onOpenFolder });
  return items;
}
