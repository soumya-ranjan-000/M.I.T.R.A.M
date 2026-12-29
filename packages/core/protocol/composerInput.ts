// What the composer decides before it touches the screen: where a mention is, which attachments
// fit, where the menu cursor lands, and what pressing Send actually means.
//
// Pure, over plain data: no React, no DOM, no transport. The VS Code webview is one caller; a
// mobile or desktop client reusing the same protocol is meant to be another.

import { FileAttachment, ImageAttachment, MAX_FILES, MAX_IMAGES, MAX_MESSAGE_ATTACHMENT_CHARS, attachmentChars } from './index';
import { SlashCommand, parseSlash } from './slashCommands';

/**
 * An "@" that starts a word, and everything typed after it up to the caret.
 *
 * The `(^|\s)` lead is what keeps "a@b" out: an address or a decorator is not a file mention.
 * The lead is captured so an insertion can put it back.
 */
export const MENTION_RE = /(^|\s)@([^\s@]*)$/;

/** Attachments are limited by their base64 size, not their count, once they are large. */
export const TOO_LARGE = 'Images and PDFs are limited to about 18 MB per message.';
export const TOO_MANY_FILES = `Up to ${MAX_FILES} files per message.`;
export const TOO_MANY_IMAGES = `Up to ${MAX_IMAGES} images per message.`;

/**
 * What is being typed after an "@" at the caret, or null when the caret is not in a mention.
 *
 * An empty string is a real answer — it means "@" with nothing after it yet, which should list
 * every file — so callers must compare against null rather than test for truthiness.
 */
export function mentionQuery(text: string, caret: number): string | null {
  const match = MENTION_RE.exec(text.slice(0, caret));
  return match ? match[2] : null;
}

/**
 * The text after choosing `file` for the mention at the caret.
 *
 * Only the part before the caret is rewritten, so anything typed after it survives; the trailing
 * space lets the next word be typed straight away (and ends the mention, so the menu closes).
 */
export function insertMention(text: string, caret: number, file: string): string {
  const before = text.slice(0, caret).replace(MENTION_RE, (_m, lead: string) => `${lead}@${file} `);
  return before + text.slice(caret);
}

/** The text after the "@" button: an "@" to type into, separated from any word already there. */
export function startMentionText(text: string): string {
  return text && !/\s$/.test(text) ? `${text} @` : `${text}@`;
}

/** Whether these attachments together stay inside one message's base64 budget. */
export function attachmentsFit(images: ImageAttachment[], files: FileAttachment[]): boolean {
  return attachmentChars(images, files) <= MAX_MESSAGE_ATTACHMENT_CHARS;
}

export interface FilesAccepted {
  /** The whole list to keep, existing ones first. Unchanged when nothing was accepted. */
  files: FileAttachment[];
  /** What to say went wrong, or null. See the note on `acceptFiles` for which complaint wins. */
  problem: string | null;
}

/**
 * Which arriving files to keep, and why any were left out.
 *
 * The two limits behave differently on purpose: the count limit ends the batch, because nothing
 * later can fit either, while a file that busts the byte budget is only skipped — a smaller one
 * after it still has a chance, which is why a big file in the middle of a drop does not throw
 * away the rest of it.
 *
 * When both go wrong in one batch the count limit is the message left standing, because it is
 * what stopped the batch and the one still true of the next file the person drags in.
 */
export function acceptFiles(existing: FileAttachment[], incoming: FileAttachment[], images: ImageAttachment[]): FilesAccepted {
  const files = [...existing];
  let problem: string | null = null;
  for (const file of incoming) {
    if (files.length >= MAX_FILES) {
      problem = TOO_MANY_FILES;
      break;
    }
    if (attachmentsFit(images, [...files, file])) files.push(file);
    else problem = TOO_LARGE;
  }
  return { files, problem };
}

export interface ImageRoom {
  /** How many of the arriving images are worth preparing at all. */
  room: number;
  /** Set when some are over the count limit and will not be looked at. */
  problem: string | null;
}

/**
 * How many more images this message can take, decided before any of them are resized: resizing
 * costs real work, so images that could not be kept anyway are never prepared.
 */
export function imageRoom(images: ImageAttachment[], incoming: number): ImageRoom {
  const room = Math.max(0, MAX_IMAGES - images.length);
  return { room, problem: incoming > room ? TOO_MANY_IMAGES : null };
}

/**
 * Whether one more resized image still fits the byte budget, counting the images already attached,
 * the ones accepted earlier in this batch and the files.
 */
export function imageFits(image: ImageAttachment, images: ImageAttachment[], added: ImageAttachment[], files: FileAttachment[]): boolean {
  return attachmentsFit([...images, ...added, image], files);
}

/** The image list after a batch, never past the count limit even if two batches overlapped. */
export function withImages(images: ImageAttachment[], added: ImageAttachment[]): ImageAttachment[] {
  return [...images, ...added].slice(0, MAX_IMAGES);
}

/** The complaint worth showing: the first thing that went wrong, or nothing if all went well. */
export function firstProblem(problems: string[]): string | null {
  return problems.length > 0 ? problems[0] : null;
}

/**
 * Where a cursor key moves in a menu of `length` items, wrapping at both ends.
 *
 * An empty list has no item to move to, and the obvious `(i + step + length) % length` quietly
 * produces NaN for it, which React then writes into aria-activedescendant.
 */
export function nextIndex(index: number, step: number, length: number): number {
  if (length <= 0) return 0;
  return (((index + step) % length) + length) % length;
}

/** What pressing Send does. */
export type SendPlan =
  /** Nothing to send: no text and nothing attached. */
  | { kind: 'none' }
  /** The whole message is a slash command, to run instead of sending. */
  | { kind: 'command'; command: SlashCommand }
  | { kind: 'message'; text: string; mentions: string[] };

/**
 * What to do with the composer's contents, given how many attachments are on the message.
 *
 * A slash command is only recognised on its own: with something attached, "/undo" is far more
 * likely to be a message about the file than a request to revert the last turn.
 *
 * Mentions are filtered down to the ones the final text still contains, so a file that was
 * mentioned and then deleted from the text is not quietly attached anyway.
 */
export function planSend(text: string, mentions: string[], attached: number): SendPlan {
  const trimmed = text.trim();
  if (!trimmed && attached === 0) return { kind: 'none' };
  const command = attached === 0 ? parseSlash(trimmed) : null;
  if (command) return { kind: 'command', command };
  return { kind: 'message', text: trimmed, mentions: mentions.filter((m) => trimmed.includes(`@${m}`)) };
}
