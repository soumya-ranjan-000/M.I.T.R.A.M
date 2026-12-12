import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { HostToWebview, WebviewToHost } from '@mitram/core/protocol';

/**
 * The security boundary. This is the only code that can see both the renderer and Node.
 *
 * It exposes exactly two functions, and deliberately not `ipcRenderer` itself. A renderer handed
 * `ipcRenderer` can send on *any* channel, so one cross-site-scripting bug in rendered Markdown
 * — someone else's README, a tool result, a model's output — becomes arbitrary IPC into the main
 * process. Here the worst such a bug can do is send a protocol message the host already expects
 * and validates, which is the same authority the VS Code webview has.
 *
 * Two channels, one each way, with no channel name ever coming from the renderer:
 *
 *     renderer --[ mitram:to-host ]--> main
 *     renderer <--[ mitram:to-renderer ]-- main
 *
 * The shape matches `ElectronBridge` in `packages/ui/src/transport.ts`, which is what
 * `createHostTransport()` looks for on `window.mitram` to decide which host it is running in.
 * If these two ever disagree the window loads and then does nothing, so they are kept in step by
 * the shared protocol types above rather than by memory.
 */
const bridge = {
  /** Renderer to host. The message is a `WebviewToHost`; the host validates it again on arrival. */
  send(message: WebviewToHost): void {
    ipcRenderer.send('mitram:to-host', message);
  },

  /**
   * Host to renderer. Returns a function that removes the listener.
   *
   * The Electron event object is dropped rather than passed on: it carries `sender` and other
   * main-process handles, and handing those to renderer code would quietly undo the isolation
   * this file exists to provide. Only the message crosses.
   */
  receive(handler: (message: HostToWebview) => void): () => void {
    const listener = (_event: IpcRendererEvent, message: HostToWebview) => handler(message);
    ipcRenderer.on('mitram:to-renderer', listener);
    return () => void ipcRenderer.off('mitram:to-renderer', listener);
  },
};

// `exposeInMainWorld` deep-freezes what it copies, so the renderer cannot reassign these to
// intercept traffic. The name matches `window.mitram` in the UI's transport.
contextBridge.exposeInMainWorld('mitram', bridge);
