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
}

export function buildMenuTemplate({
  isMac,
  showDevTools,
  appName,
  onOpenReadme,
  onOpenFolder,
  recents,
  onOpenRecent,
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
        // No "New chat" item. `newChat` is a message the renderer sends *to* the host, and there
        // is no host-to-renderer equivalent — so an item here would have nothing to send. This
        // window has no session storage either, so it would be a menu entry promising something
        // the app cannot yet do.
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
