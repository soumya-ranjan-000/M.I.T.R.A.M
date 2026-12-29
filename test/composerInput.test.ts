import { describe, expect, it } from 'vitest';
import { MAX_FILES, MAX_IMAGES, MAX_MESSAGE_ATTACHMENT_CHARS, type FileAttachment, type ImageAttachment } from '@mitram/core/protocol';
import {
  TOO_LARGE,
  TOO_MANY_FILES,
  TOO_MANY_IMAGES,
  acceptFiles,
  firstProblem,
  imageFits,
  imageRoom,
  insertMention,
  mentionQuery,
  nextIndex,
  planSend,
  startMentionText,
  withImages,
} from '@mitram/core/protocol/composerInput';

/**
 * The composer's decisions, with the screen taken away: where a mention is, what fits, where the
 * menu cursor goes and what Send means. Everything here used to live inside a React component,
 * where none of it could be tested; all of it is the logic another client would have to re-derive.
 */

/** A PDF of a given base64 size — only PDFs and images count against the message budget. */
function pdf(id: string, data: string): FileAttachment {
  return { id, name: `${id}.pdf`, kind: 'pdf', data, bytes: data.length, detail: '1 page', truncated: false };
}

/** A text file: it carries text, which costs nothing against the base64 budget. */
function textFile(id: string): FileAttachment {
  return { id, name: `${id}.txt`, kind: 'text', data: 'hello', bytes: 5, detail: '1 line', truncated: false };
}

function image(id: string, data = 'img'): ImageAttachment {
  return { id, mediaType: 'image/png', data, name: `${id}.png`, width: 10, height: 10, bytes: data.length };
}

// Two thirds of the budget each: one fits on its own, two never do.
const HEAVY = 'x'.repeat(Math.ceil(MAX_MESSAGE_ATTACHMENT_CHARS * 0.6));
const LIGHT = 'x'.repeat(1000);

describe('mentionQuery: is the caret inside an "@" mention, and what has been typed', () => {
  it('reads the word after an "@" that starts it', () => {
    expect(mentionQuery('open @comp', 10)).toBe('comp');
  });

  it('treats a bare "@" as a mention of nothing, which should list every file', () => {
    // '' and null mean opposite things here: '' opens the picker, null closes it. A caller that
    // tests truthiness instead of null-ness breaks the "@" button, which types exactly this.
    expect(mentionQuery('@', 1)).toBe('');
  });

  it('ignores an "@" in the middle of a word, so an email or a decorator is not a file search', () => {
    expect(mentionQuery('mail me@example', 15)).toBeNull();
    expect(mentionQuery('@decorator', 10)).toBe('decorator'); // but one at the start is a mention
  });

  it('is not a mention once the word has ended', () => {
    // The search follows the caret; a space closed the mention off.
    expect(mentionQuery('open @comp now', 14)).toBeNull();
  });

  it('looks only at the text before the caret, so editing earlier in a line still searches', () => {
    // Caret sits right after "@co", with "and later" still to its right.
    expect(mentionQuery('see @co and later', 7)).toBe('co');
  });
});

describe('insertMention: putting the chosen file into the text', () => {
  it('keeps everything typed after the caret', () => {
    // Picking a file mid-sentence must not truncate the rest of it.
    expect(insertMention('see @co and later', 7, 'src/core.ts')).toBe('see @src/core.ts  and later');
  });

  it('leaves a trailing space, so typing carries on and the mention is closed', () => {
    // Without the space the next keystroke would extend the file name and re-open the picker.
    expect(insertMention('open @comp', 10, 'a/b.ts')).toBe('open @a/b.ts ');
  });

  it('replaces only the half-typed mention, not the words before it', () => {
    expect(insertMention('look at @co', 11, 'x.ts')).toBe('look at @x.ts ');
  });
});

describe('startMentionText: the "@" button', () => {
  it('separates the "@" from a word already typed, so it starts a mention', () => {
    // Appended straight onto "hello" it would read as "hello@", which is not a mention at all.
    expect(startMentionText('hello')).toBe('hello @');
  });

  it('does not add a second space after one already there', () => {
    expect(startMentionText('hello ')).toBe('hello @');
    expect(startMentionText('')).toBe('@');
  });
});

describe('acceptFiles: which attached files to keep', () => {
  const existing = [textFile('a'), textFile('b')];

  it('keeps the files already attached and adds the new ones after them', () => {
    const { files, problem } = acceptFiles(existing, [textFile('c')], []);
    expect(files.map((f) => f.id)).toEqual(['a', 'b', 'c']);
    expect(problem).toBeNull();
  });

  it('stops at the file limit and says so', () => {
    const full = Array.from({ length: MAX_FILES }, (_, i) => textFile(`f${i}`));
    const { files, problem } = acceptFiles(full, [textFile('extra')], []);
    expect(files).toHaveLength(MAX_FILES);
    expect(files.map((f) => f.id)).not.toContain('extra');
    expect(problem).toBe(TOO_MANY_FILES);
  });

  it('skips one file that busts the size budget but still takes a smaller one after it', () => {
    // A big PDF in the middle of a drop must not throw away the rest of the drop.
    const { files, problem } = acceptFiles([], [pdf('big1', HEAVY), pdf('big2', HEAVY), pdf('small', LIGHT)], []);
    expect(files.map((f) => f.id)).toEqual(['big1', 'small']);
    expect(problem).toBe(TOO_LARGE);
  });

  it('counts the images already attached against the same budget', () => {
    // Images and PDFs share one message budget, so a PDF that fits alone may not fit beside them.
    const { files, problem } = acceptFiles([], [pdf('big', HEAVY)], [image('i1', HEAVY)]);
    expect(files).toEqual([]);
    expect(problem).toBe(TOO_LARGE);
  });

  it('reports the limit that ended the batch when both go wrong', () => {
    // Four files attached, one slot left. The oversized PDF is skipped, a small file takes the
    // last slot, and the next file hits the count limit — which is the complaint still true of
    // anything else the person drags in, so it is the one that stands.
    const four = Array.from({ length: MAX_FILES - 1 }, (_, i) => textFile(`f${i}`));
    const { files, problem } = acceptFiles(four, [pdf('huge', HEAVY), pdf('huge2', HEAVY), textFile('fits'), textFile('late')], [image('i1', HEAVY)]);
    expect(files.map((f) => f.id)).toEqual(['f0', 'f1', 'f2', 'f3', 'fits']);
    // Deliberately a different string from TOO_LARGE, so reporting the wrong one is visible.
    expect(problem).toBe(TOO_MANY_FILES);
    expect(problem).not.toBe(TOO_LARGE);
  });

  it('never mutates the list it was given', () => {
    const before = [...existing];
    acceptFiles(existing, [textFile('c')], []);
    expect(existing).toEqual(before);
  });
});

describe('imageRoom: how many images are worth resizing at all', () => {
  it('leaves room for the images not yet attached', () => {
    expect(imageRoom([image('a')], 2)).toEqual({ room: MAX_IMAGES - 1, problem: null });
  });

  it('complains when more arrive than can be kept, and caps the work at the room left', () => {
    // Resizing is expensive; images that could not be kept anyway are never prepared.
    expect(imageRoom([image('a')], MAX_IMAGES)).toEqual({ room: MAX_IMAGES - 1, problem: TOO_MANY_IMAGES });
  });

  it('reports no room at all rather than a negative one when the limit is already past', () => {
    // A negative room would make slice() cut from the end and silently keep the wrong images.
    const over = Array.from({ length: MAX_IMAGES + 2 }, (_, i) => image(`i${i}`));
    expect(imageRoom(over, 1)).toEqual({ room: 0, problem: TOO_MANY_IMAGES });
  });
});

describe('imageFits and withImages: the image side of the shared budget', () => {
  it('counts the images accepted earlier in the same batch, not just the attached ones', () => {
    // Each resize awaits, so without counting `added` a batch could add three "fitting" images
    // that together blow the budget.
    expect(imageFits(image('c', HEAVY), [], [image('b', HEAVY)], [])).toBe(false);
    expect(imageFits(image('c', HEAVY), [], [], [])).toBe(true);
  });

  it('counts the attached files too', () => {
    expect(imageFits(image('c', HEAVY), [], [], [pdf('p', HEAVY)])).toBe(false);
  });

  it('never grows the list past the image limit, even if two batches overlapped', () => {
    const attached = Array.from({ length: MAX_IMAGES - 1 }, (_, i) => image(`old${i}`));
    const kept = withImages(attached, [image('new1'), image('new2')]);
    expect(kept).toHaveLength(MAX_IMAGES);
    expect(kept[MAX_IMAGES - 1].id).toBe('new1');
  });
});

describe('firstProblem: which complaint to show', () => {
  it('shows the first thing that went wrong, not the last', () => {
    // Only one hint is on screen at a time; the first is the one that explains what the person
    // saw happen first. The two strings differ, so showing the wrong one fails here.
    expect(firstProblem([TOO_MANY_IMAGES, TOO_LARGE])).toBe(TOO_MANY_IMAGES);
    expect(firstProblem([TOO_LARGE, TOO_MANY_IMAGES])).toBe(TOO_LARGE);
  });

  it('says nothing when nothing went wrong', () => {
    expect(firstProblem([])).toBeNull();
  });
});

describe('nextIndex: moving the cursor through the menu', () => {
  it('wraps past the end back to the top', () => {
    expect(nextIndex(2, 1, 3)).toBe(0);
  });

  it('wraps before the start round to the bottom', () => {
    expect(nextIndex(0, -1, 3)).toBe(2);
  });

  it('moves one step at a time in between', () => {
    expect(nextIndex(0, 1, 3)).toBe(1);
    expect(nextIndex(2, -1, 3)).toBe(1);
  });

  it('stays at 0 for an empty menu instead of producing NaN', () => {
    // The obvious (i + step + length) % length divides by zero here, and NaN then reaches the
    // DOM through aria-activedescendant, where nothing complains but nothing works either.
    expect(nextIndex(0, 1, 0)).toBe(0);
    expect(nextIndex(3, -1, 0)).toBe(0);
    expect(Number.isNaN(nextIndex(0, 1, 0))).toBe(false);
  });
});

describe('planSend: what pressing Send means', () => {
  it('does nothing for a message with no text and nothing attached', () => {
    expect(planSend('   ', [], 0)).toEqual({ kind: 'none' });
  });

  it('sends a message with no text when something is attached', () => {
    // An image on its own is a perfectly good question.
    expect(planSend('', [], 1)).toEqual({ kind: 'message', text: '', mentions: [] });
  });

  it('runs a slash command typed on its own', () => {
    const plan = planSend(' /undo ', [], 0);
    expect(plan.kind).toBe('command');
    expect(plan.kind === 'command' && plan.command.name).toBe('undo');
  });

  it('sends "/undo" as ordinary text when something is attached', () => {
    // With a file on the message it is far more likely to be about the file than a request to
    // revert the last turn — and running it would throw the attachment away.
    expect(planSend('/undo', [], 1)).toEqual({ kind: 'message', text: '/undo', mentions: [] });
  });

  it('sends text that merely starts with a slash', () => {
    expect(planSend('/usr/local is missing', [], 0)).toEqual({ kind: 'message', text: '/usr/local is missing', mentions: [] });
  });

  it('drops a mention the person deleted from the text again', () => {
    // Picking a file then erasing the "@name" must not attach it anyway; only what is still
    // written is sent.
    expect(planSend('check src/a.ts please', ['src/a.ts', 'src/b.ts'], 0)).toEqual({ kind: 'message', text: 'check src/a.ts please', mentions: [] });
  });

  it('keeps the mentions the text still contains', () => {
    const plan = planSend('check @src/a.ts', ['src/a.ts', 'src/b.ts'], 0);
    expect(plan).toEqual({ kind: 'message', text: 'check @src/a.ts', mentions: ['src/a.ts'] });
  });

  it('trims the text it sends', () => {
    expect(planSend('  hello  ', [], 0)).toEqual({ kind: 'message', text: 'hello', mentions: [] });
  });
});
