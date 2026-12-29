import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { SettingsMessage } from './settingsSpec';

/**
 * The settings window's half of the security boundary: a third preload, for the same reason
 * `promptPreload.ts` is a second one.
 *
 * This window writes the endpoint that receives the API key, and the key itself. The chat window
 * renders Markdown from places we do not control, so it must have no name for these channels;
 * if it shared a preload, one script injected there could point the endpoint at a server of its
 * own choosing and the next chat would deliver the key to it.
 *
 * The bridge is write-only for secrets. There is no request that returns a key: the window is
 * told whether one is set, and can replace or clear it. It cannot read one back, not even one it
 * has just been given.
 *
 *     settings --[ mitram:settings-ready ]--> main      "my scripts have run, send the view"
 *     settings --[ mitram:settings-send  ]--> main      save, clearKey, test, openFile
 *     settings <--[ mitram:settings-view  ]-- main      the view, test results, problems
 */
const bridge = {
  ready(): void {
    ipcRenderer.send('mitram:settings-ready');
  },

  /** Checked again in the main process by `readRequest`: a renderer is not trusted because its preload is small. */
  send(request: unknown): void {
    ipcRenderer.send('mitram:settings-send', request);
  },

  /** The event object is dropped, exactly as in the other two preloads. */
  receive(handler: (message: SettingsMessage) => void): void {
    ipcRenderer.on('mitram:settings-view', (_event: IpcRendererEvent, message: SettingsMessage) => handler(message));
  },
};

contextBridge.exposeInMainWorld('__settings__', bridge);
