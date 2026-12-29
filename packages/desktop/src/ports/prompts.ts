import * as path from 'node:path';
import { BrowserWindow, dialog, ipcMain, type IpcMainEvent } from 'electron';
import type { PickItem, PromptsPort } from '@mitram/core/ports';
import { accept, chosen, messageAnswer, messageButtons, readReply, specForInput, specForPick, type PromptSpec } from '../promptSpec';

/**
 * `PromptsPort` for the desktop app.
 *
 * This is the port security invariant #4 is about: an API key must never traverse the renderer on
 * its way to secret storage. In the extension that is free, because `showInputBox` is the
 * editor's own window. Here it has to be built, and the split is:
 *
 *   confirm, message, openFiles   Electron's native `dialog`, which is the OS's own.
 *   pick, input                   a small window of this app's, because Electron has no native
 *                                 equivalent of either and the alternative is the chat renderer.
 *
 * Asking in the chat window was the tempting shortcut and is the one thing that cannot be done:
 * a key typed into the React UI has already passed through the process that renders untrusted
 * Markdown. So `pick` and `input` get a window with its own preload, its own channels, and no
 * access to the chat's bridge. See `promptPreload.ts`.
 *
 * Nothing here decides anything — which question comes next and what counts as a valid answer
 * belong to the flow in core. This renders them and reports what the user said.
 */

/** Where the prompt window's files are staged, next to the compiled main process. */
const RENDERER = path.join(__dirname, 'prompt.html');
const PRELOAD = path.join(__dirname, 'promptPreload.js');

/**
 * Runs one prompt window and resolves with what the user did.
 *
 * `validate` is applied here rather than in the window: the rule is a function belonging to a
 * flow in core, and a function cannot cross a process boundary. A rejected value keeps the window
 * open with the reason shown, which is what `InputOptions.validate` specifies.
 *
 * Every exit path goes through `finish`, which closes the window and unsubscribes. An early
 * return that forgot one would leave a modal window on screen with its parent disabled — the
 * worst failure this file can have, since the user cannot get back to the app.
 */
function ask(
  spec: PromptSpec,
  parent: BrowserWindow | undefined,
  onReply: (raw: unknown, retry: (problem: string) => void) => { done: true; value: unknown } | { done: false },
): Promise<unknown> {
  return new Promise((resolve) => {
    const window = new BrowserWindow({
      // Tall enough for a list, short enough to read as a dialog rather than a second app window.
      width: 520,
      height: spec.kind === 'pick' ? 420 : 200,
      parent,
      // Modal only with a parent: a modal window with none is a window nothing can dismiss.
      modal: parent !== undefined,
      show: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      // No menu bar on a dialog; the app's accelerators belong to the window behind it.
      autoHideMenuBar: true,
      webPreferences: {
        preload: PRELOAD,
        // The same three as the chat window, for the same reasons, stated rather than defaulted.
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
      },
    });

    let settled = false;
    const finish = (value: unknown) => {
      if (settled) return;
      settled = true;
      ipcMain.off('mitram:prompt-ready', onReady);
      ipcMain.off('mitram:prompt-reply', onIncoming);
      // `destroy` rather than `close`: `close` is cancellable and fires events this window has no
      // handlers for, and there is nothing here to save.
      if (!window.isDestroyed()) window.destroy();
      resolve(value);
    };

    /** Only this window's messages. Two prompts can be open at once across two projects. */
    const mine = (event: IpcMainEvent) => !window.isDestroyed() && event.sender === window.webContents;

    const onReady = (event: IpcMainEvent) => {
      if (!mine(event)) return;
      event.sender.send('mitram:prompt-spec', { type: 'spec', spec });
      window.show();
    };

    const onIncoming = (event: IpcMainEvent, raw: unknown) => {
      if (!mine(event)) return;
      const outcome = onReply(raw, (problem) => {
        if (!window.isDestroyed()) window.webContents.send('mitram:prompt-spec', { type: 'problem', problem });
      });
      if (outcome.done) finish(outcome.value);
    };

    ipcMain.on('mitram:prompt-ready', onReady);
    ipcMain.on('mitram:prompt-reply', onIncoming);

    // Closing the window with the titlebar button, or by any other route, is a dismissal. Without
    // this the promise never settles and the flow waiting on it hangs forever.
    window.on('closed', () => finish(undefined));

    void window.loadFile(RENDERER);
  });
}

/**
 * @param owner The window the prompt belongs to, so it is modal to the right project. A prompt
 * raised while another project's window has focus must not block that one instead.
 */
export function createPromptsPort(owner: () => BrowserWindow | undefined = () => BrowserWindow.getFocusedWindow() ?? undefined): PromptsPort {
  return {
    async pick(items: PickItem[], options) {
      // An empty list has nothing to choose: showing a window with no rows would be a dead end
      // the user has to cancel out of.
      if (items.length === 0) return undefined;
      const picked = await ask(specForPick(items, options), owner(), (raw) => ({
        done: true,
        // The reply carries an index; the item comes from the caller's own array, so a
        // compromised renderer cannot name a choice that was never offered.
        value: chosen(items, readReply(raw)),
      }));
      return picked as PickItem | undefined;
    },

    async input(options) {
      const value = await ask(specForInput(options), owner(), (raw, retry) => {
        const outcome = accept(readReply(raw), options.validate);
        if (outcome.ok) return { done: true, value: outcome.value };
        // A problem means the flow rejected the value: keep the window open and say why. No
        // problem means a cancel, which ends it.
        if (outcome.problem !== undefined) {
          retry(outcome.problem);
          return { done: false };
        }
        return { done: true, value: undefined };
      });
      return value as string | undefined;
    },

    async confirm(message, options) {
      const confirmLabel = options?.confirmLabel ?? 'OK';
      const { response } = await dialog.showMessageBox({
        type: options?.destructive ? 'warning' : 'question',
        message,
        detail: options?.detail,
        buttons: [confirmLabel, 'Cancel'],
        defaultId: 0,
        // Escape and the window close button both answer Cancel. Without this, dismissing the
        // dialog resolves as index 0 — a destructive action confirmed by pressing Escape.
        cancelId: 1,
      });
      return response === 0;
    },

    async message(kind, text, ...actions) {
      // See `messageButtons`: a dismissal must answer Cancel, never the caller's last action.
      const { buttons, cancelId } = messageButtons(actions);
      const { response } = await dialog.showMessageBox({
        type: kind === 'error' ? 'error' : kind === 'warn' ? 'warning' : 'info',
        message: text,
        buttons,
        defaultId: 0,
        cancelId,
      });
      return messageAnswer(actions, response);
    },

    async openFiles(options) {
      const properties: ('openFile' | 'openDirectory' | 'multiSelections')[] = options?.folders
        ? ['openDirectory']
        : ['openFile'];
      if (options?.many) properties.push('multiSelections');

      const { canceled, filePaths } = await dialog.showOpenDialog({ title: options?.title, properties });
      // Cancelled is undefined, not an empty array: the port distinguishes "chose nothing" from
      // "did not answer", and a caller treating [] as a selection would act on no files.
      return canceled ? undefined : filePaths;
    },
  };
}
