import type { HostToWebview, WebviewToHost } from '@mitram/core/protocol';

/**
 * How the renderer reaches whatever is hosting it.
 *
 * Deliberately the smallest shape that works: one way to send, one way to listen. Everything the
 * UI needs beyond that is the protocol, which both hosts already share.
 */
export interface Transport {
  post(message: WebviewToHost): void;
  /** Returns a function that stops listening. */
  subscribe(handler: (message: HostToWebview) => void): () => void;
}

/**
 * The part of a host that differs. A webview has `postMessage` and `window`; Electron has a
 * preload bridge. Injected rather than reached for, so a transport can be driven by a test
 * without a DOM.
 */
export interface Bridge {
  post(message: WebviewToHost): void;
  listen(handler: (message: HostToWebview) => void): () => void;
}

/** Wraps a bridge as a {@link Transport}. */
export function createTransport(bridge: Bridge): Transport {
  return {
    post: (message) => bridge.post(message),
    subscribe: (handler) => bridge.listen(handler),
  };
}

/** The VS Code webview API, as much of it as the renderer uses. */
interface VsCodeApi {
  postMessage(message: WebviewToHost): void;
}
declare function acquireVsCodeApi(): VsCodeApi;

/**
 * What the Electron preload puts on `window`, and the whole of it.
 *
 * Two functions, no `ipcRenderer`. A renderer handed `ipcRenderer` can send on *any* channel,
 * which turns one cross-site-scripting bug in rendered Markdown into arbitrary IPC; the preload
 * exposes these two instead, so the renderer can only speak this protocol.
 */
export interface ElectronBridge {
  send(message: WebviewToHost): void;
  /** Registers a handler and returns a function that removes it. */
  receive(handler: (message: HostToWebview) => void): () => void;
}

declare global {
  interface Window {
    mitram?: ElectronBridge;
  }
}

/**
 * The transport for the Electron desktop app.
 *
 * Throws when the bridge is missing rather than returning a transport that silently drops
 * everything: that means the preload failed to load, and a window where no button does anything
 * is far harder to diagnose than one that says why on the first message.
 */
export function createElectronTransport(bridge = globalThis.window?.mitram): Transport {
  if (!bridge) throw new Error('No Electron bridge on window.mitram: the preload script did not run.');
  return createTransport({ post: (message) => bridge.send(message), listen: (handler) => bridge.receive(handler) });
}

/**
 * Picks the transport for whichever host this is.
 *
 * The presence of the preload bridge is the signal, not a build flag or an environment variable.
 * One bundle is shipped to both hosts — the extension loads the very same `index.js` an Electron
 * window would — so the choice has to be made at runtime, by asking what is actually there.
 *
 * Electron is checked first because it is the one that can be detected without side effects:
 * `acquireVsCodeApi` throws outside a webview, and it may only be called once inside one, so it
 * cannot be probed. Looking for `window.mitram` costs nothing and is unambiguous.
 */
export function createHostTransport(bridge = globalThis.window?.mitram): Transport {
  return bridge ? createElectronTransport(bridge) : createWebviewTransport();
}

/**
 * The transport for a VS Code webview.
 *
 * `acquireVsCodeApi` is called here rather than at module load, which is what the old
 * `vscode.ts` did. Loading a module must not depend on which host is running: outside a webview
 * that call throws, and it threw before React had started, so the window went blank with no way
 * to say why. Now the renderer loads anywhere and only this function needs a webview.
 */
export function createWebviewTransport(): Transport {
  const api = acquireVsCodeApi();
  return createTransport({
    post: (message) => api.postMessage(message),
    listen: (handler) => {
      const listener = (event: MessageEvent<HostToWebview>) => handler(event.data);
      window.addEventListener('message', listener);
      return () => window.removeEventListener('message', listener);
    },
  });
}
