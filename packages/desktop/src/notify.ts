/**
 * Whether an agent's notice becomes a system notification, and what it says. No `electron`
 * import, so all of it is tested; `main.ts` shows the result.
 *
 * The rule is the extension's (`chooseChannel` in core), with two desktop answers:
 *
 * - **Never remote.** The app runs on the machine whose screen the user is looking at.
 * - **No in-app channel.** The extension's "a VS Code message when the window is in front but the
 *   chat is hidden" has no counterpart here: with the window in front the user is looking at the
 *   app, and the chat list shows which chat is working. So that case stays quiet.
 */

import { chooseChannel, parseMode, type NotifyKind } from '@mitram/core/notifications/policy';

/** Long enough for a chat title and a one-line summary, short enough for any notification server. */
const MAX_BODY = 200;
const MAX_TITLE = 80;

export interface NoticeInput {
  kind: NotifyKind;
  /** The `notifications` setting, as written: anything unknown means the default, `whenAway`. */
  mode: unknown;
  /** The window this chat belongs to has the keyboard focus. */
  windowFocused: boolean;
  /** The chat is the one that window shows. */
  onScreen: boolean;
  runMs: number;
}

/** True when the notice should be shown as a system notification. */
export function shouldNotify(input: NoticeInput): boolean {
  const channel = chooseChannel(
    parseMode(input.mode),
    input.kind,
    { windowFocused: input.windowFocused, viewVisible: input.onScreen, remote: false },
    input.runMs,
  );
  return channel === 'os';
}

/**
 * Text for a notification: one line, cut to length, and with markup escaped on Linux.
 *
 * The body carries a chat title and a tool summary, which the model wrote. On Linux the
 * notification server reads the body as a small subset of HTML, so `<a href=…>` or `<img>` in a
 * title would be drawn as a link or an image. Elsewhere it is plain text and is left alone.
 */
export function noticeText(text: string, max: 'title' | 'body', platform: NodeJS.Platform): string {
  const limit = max === 'title' ? MAX_TITLE : MAX_BODY;
  // eslint-disable-next-line no-control-regex
  let flat = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (flat.length > limit) flat = `${flat.slice(0, limit - 1)}…`;
  if (platform === 'linux' && max === 'body') {
    flat = flat.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  return flat;
}
