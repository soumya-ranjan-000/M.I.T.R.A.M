import * as path from 'node:path';
import { app, BrowserWindow, ipcMain, Menu, nativeTheme, shell, type IpcMainEvent } from 'electron';
import { isWebviewToHost, type HostToWebview, type WebviewToHost } from '@mitram/core/protocol';
import { buildMenuTemplate, README_URL } from './menu';
import { isSafeExternal } from './safety';
import { createEditorPort } from './ports/editor';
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

function createWindow(): BrowserWindow {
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
  const template = buildMenuTemplate({
    isMac: process.platform === 'darwin',
    showDevTools: !app.isPackaged,
    appName: app.getName(),
    // Through the port, so the scheme allowlist applies to this URL like any other.
    onOpenReadme: () => void system.openExternal(README_URL),
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.whenReady().then(() => {
  ipcMain.on('mitram:to-host', handleMessage);
  installMenu();
  createWindow();

  // macOS keeps the process alive with no windows; clicking the dock icon reopens one.
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

// Everywhere except macOS, closing the last window quits.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
