import { shell } from 'electron';
import type { EditorPort } from '@mitram/core/ports';

/**
 * `EditorPort` for the desktop app, which has no editor.
 *
 * Every member of this interface is optional, and that is load-bearing here: a method left off
 * is a feature the host does not have, and core already asks before calling. So this implements
 * the one thing a window without an editor can honestly do, and leaves the rest absent rather
 * than present-but-useless.
 *
 * Deliberately **not** implemented:
 *
 *   activeContext   there is no cursor and no selection to report.
 *   openTabs        there are no tabs; the model would be told the user has nothing open.
 *   insertAtCursor  there is nowhere to insert. A stub returning false would be worse than
 *                   absent: `Capabilities` is derived from what exists, so a stub would claim
 *                   the feature and give the user a button that silently does nothing.
 *   showDiff        a desktop window has no diff viewer yet. See the note in main.ts about the
 *                   capability flag this required.
 */
export function createEditorPort(): EditorPort {
  return {
    /**
     * Opens a file with whatever the operating system uses for it.
     *
     * The line number cannot be honoured: `shell.openPath` hands the path to the OS and there is
     * no way to say "line 48" to an unknown application. It is accepted and ignored rather than
     * refused, because landing in the right file is most of the value, and the alternative is a
     * button that does nothing at all.
     *
     * `openPath` resolves with an error *string* rather than rejecting, which is easy to miss:
     * the promise succeeds even when nothing opened.
     */
    async openFile(abs: string) {
      const problem = await shell.openPath(abs);
      if (problem) throw new Error(`Could not open ${abs}: ${problem}`);
    },
  };
}
