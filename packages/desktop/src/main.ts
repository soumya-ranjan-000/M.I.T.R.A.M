import * as path from 'node:path';
import { app, BrowserWindow, ipcMain, shell, type IpcMainEvent } from 'electron';
import type { HostToWebview, WebviewToHost } from '@mitram/core/protocol';

/**
 * The Electron main process.
 *
 * A SHELL, deliberately. It opens a window, loads the same renderer bundle the extension loads,
 * and speaks the protocol — but it is not wired to an agent. Nothing in `packages/core` is
 * started here, because the desktop host has no `EditorPort` or `SystemPort` implementations
 * yet; see the README next to this file for exactly what is missing.
 *
 * Wiring a half-working agent in would be worse than wiring none: a window that answers some
 * messages and silently ignores others is far harder to reason about than one that says plainly
 * what it cannot do.
 */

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
    backgroundColor: '#1f1f1f',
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
 * Whether a URL is safe to hand to the user's browser.
 *
 * Checked against an allowlist of schemes rather than a denylist: `file:` would open a local
 * file, and `javascript:` hands execution straight back to the page it came from. Anything not
 * named here is dropped rather than guessed at.
 */
function isSafeExternal(url: string): boolean {
  try {
    return ['https:', 'http:', 'mailto:'].includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

/**
 * The host half of the protocol.
 *
 * Only `ready` is answered, and the answer is the honest one: this host can do nothing
 * editor-specific, so it sends `capabilities: {}`. By the rule set in 10.22 the UI reads an
 * absent flag as "no" and hides those affordances, which is why the window shows no "Insert at
 * cursor" and no "Open in terminal" rather than buttons that do nothing when pressed.
 */
function handleMessage(event: IpcMainEvent, message: WebviewToHost): void {
  const reply = (response: HostToWebview) => {
    if (!event.sender.isDestroyed()) event.sender.send('mitram:to-renderer', response);
  };

  switch (message.type) {
    case 'ready':
      reply({ type: 'capabilities', capabilities: {} });
      reply({
        type: 'error',
        message: 'This window is a shell: the agent is not wired up yet. See packages/desktop/README.md.',
      });
      return;

    default:
      // Deliberately silent. Every other message needs an agent and the ports behind it, and
      // acknowledging them would make the window look functional when it is not.
      return;
  }
}

app.whenReady().then(() => {
  ipcMain.on('mitram:to-host', handleMessage);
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
