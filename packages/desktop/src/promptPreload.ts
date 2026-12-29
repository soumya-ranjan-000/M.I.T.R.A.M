import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { PromptReply, PromptSpec } from './promptSpec';

/**
 * The prompt window's half of the security boundary, and the reason it is a second file rather
 * than a flag on `preload.ts`.
 *
 * This window asks for API keys. The chat window renders Markdown from places we do not control —
 * someone else's README, a tool result, a model's output — so it is the one with a realistic
 * route to a cross-site-scripting bug. Sharing a preload would have put the channel that carries
 * a typed key on `window` in that renderer too, and an exposed bridge is reachable by any script
 * running in the page. Separate preloads mean the chat window has no name for this channel at
 * all, which is a stronger guarantee than any check inside a shared handler.
 *
 * Three channels, scoped to this window:
 *
 *     prompt --[ mitram:prompt-ready ]--> main     "my scripts have run, send the spec"
 *     prompt <--[ mitram:prompt-spec  ]-- main     what to draw, and any rejection
 *     prompt --[ mitram:prompt-reply  ]--> main    the answer, validated on arrival
 */

/** What the main process sends: first the spec, then a rejection if the flow refused the value. */
type PromptMessage = { type: 'spec'; spec: PromptSpec } | { type: 'problem'; problem: string };

const bridge = {
  /** Asks for the spec. Held until now so nothing is sent into a page whose scripts have not run. */
  ready(): void {
    ipcRenderer.send('mitram:prompt-ready');
  },

  /**
   * The answer. Validated again in the main process by `readReply`: a renderer is not trusted
   * because its preload is small.
   */
  send(reply: PromptReply): void {
    ipcRenderer.send('mitram:prompt-reply', reply);
  },

  /**
   * The Electron event object is dropped rather than forwarded, exactly as in `preload.ts`: it
   * carries `sender` and other main-process handles, and handing those to renderer code would
   * undo the isolation this file exists to provide.
   */
  receive(handler: (message: PromptMessage) => void): void {
    ipcRenderer.on('mitram:prompt-spec', (_event: IpcRendererEvent, message: PromptMessage) => handler(message));
  },
};

contextBridge.exposeInMainWorld('__prompt__', bridge);
