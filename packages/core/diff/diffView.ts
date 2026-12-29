// What to compare, and what to call it, for each of the three diffs M.I.T.R.A.M can open.
//
// Pure: no vscode, no disk. Showing the result is the host's job (`EditorPort.showDiff`), and
// deciding what goes on each side is this module's.

import type { DiffSide, DiffView } from '../ports';
import type { LoggedChange } from '../protocol/changeLog';
import type { ProposedChange } from '../tools/Tool';

const text = (value: string): DiffSide => ({ kind: 'text', text: value });
const file = (abs: string): DiffSide => ({ kind: 'file', abs });

/**
 * A change a tool is asking to make, shown before it runs.
 *
 * The left side is the live file, so the preview keeps up with anything the user changes while
 * they decide. A file the call would create has no left side yet, so it is an empty snapshot
 * rather than a path that does not exist.
 */
export function proposedChangeView(change: ProposedChange, approvalId: string): DiffView {
  return {
    title: `${change.path} (proposed change)`,
    what: 'proposed change',
    path: change.path,
    // The approval owns this preview: once the call is approved or rejected it is over, and
    // whatever the host kept for it can go.
    key: approvalId,
    left: change.before === null ? text('') : file(change.abs),
    right: text(change.after),
  };
}

/**
 * What a finished tool call changed.
 *
 * Both sides are snapshots taken when the call ran, so the diff still shows what the call did
 * even if the file has been edited since.
 */
export function loggedChangeView(change: LoggedChange, callId: string): DiffView {
  const what = change.before === null ? 'new file' : 'changed by M.I.T.R.A.M';
  return {
    title: `${change.path} (${what})`,
    what,
    path: change.path,
    key: callId,
    left: text(change.before ?? ''),
    right: text(change.after),
  };
}

/**
 * Everything one chat changed in a file, from before the chat to now.
 *
 * The right side is the live file, so the user can edit in the diff and keep the result. A file
 * the chat deleted has nothing live to show, so that side is an empty snapshot instead.
 *
 * `original` is `null` when the chat created the file, which is why it is not merged with the
 * empty-string case: "created in this chat" and "changed in this chat" read very differently.
 */
export function chatChangeView(options: { path: string; abs: string; original: string | null; exists: boolean; chatId: string }): DiffView {
  const { path, abs, original, exists, chatId } = options;
  const what = original === null ? 'created in this chat' : exists ? 'changes in this chat' : 'deleted in this chat';
  return {
    title: `${path} (${what})`,
    what,
    path,
    // Owned by the chat: these snapshots stay useful for as long as the chat does.
    key: `chat-${chatId}`,
    left: text(original ?? ''),
    right: exists ? file(abs) : text(''),
  };
}
