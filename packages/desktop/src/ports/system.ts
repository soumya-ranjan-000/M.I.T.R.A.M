import { app, BrowserWindow, clipboard, shell } from 'electron';
import type { SystemPort } from '@mitram/core/ports';
import { isSafeExternal } from '../safety';

/**
 * `SystemPort` for the desktop app.
 *
 * Every method here has a real answer on a desktop, which is not true of the editor-shaped ports
 * next door. The interesting decisions are the two that could do damage.
 */
export function createSystemPort(): SystemPort {
  return {
    async copyText(text) {
      clipboard.writeText(text);
    },

    /**
     * Refuses anything that is not `http`, `https` or `mailto`.
     *
     * `shell.openExternal` hands the string to the operating system, which will happily act on
     * `file:` and on schemes registered by other installed applications. The URLs reaching this
     * method come from rendered Markdown — someone else's README, a tool result, a model's own
     * output — so the check is not optional. See `isSafeExternal`, which is tested.
     */
    async openExternal(url) {
      if (!isSafeExternal(url)) throw new Error(`Refusing to open a URL with an unsupported scheme: ${url}`);
      await shell.openExternal(url);
    },

    /**
     * Moves to the recycle bin, never unlinks.
     *
     * `shell.trashItem` is the whole reason this port exists: core asks for a deletion it can be
     * wrong about, and the recycle bin is what makes being wrong survivable. A fallback to
     * `fs.unlink` when trashing fails would quietly turn a recoverable mistake into a permanent
     * one, so a failure is reported instead.
     */
    async trash(absPath) {
      await shell.trashItem(absPath);
    },

    /**
     * Whether any window of this app has focus.
     *
     * Used to decide whether a desktop notification would be redundant. `getFocusedWindow`
     * returns null when the focused window belongs to another application, which is exactly the
     * case where a notification is worth showing.
     */
    isWindowFocused() {
      return BrowserWindow.getFocusedWindow() !== null;
    },

    /**
     * Always false, and that is a statement rather than a stub.
     *
     * "Remote" means the UI is running somewhere other than the machine the work happens on —
     * VS Code's SSH, container and WSL modes — where a local browser cannot reach a loopback
     * port the agent opened. This app runs on the machine it works on, so a loopback port is
     * always reachable. If that ever stops being true, this is the one line to revisit.
     */
    isRemote() {
      return false;
    },

    /** Shown to the model in the environment block, so it says which app and which version. */
    version() {
      return `M.I.T.R.A.M Desktop ${app.getVersion()} (Electron ${process.versions.electron})`;
    },
  };
}
