import { describe, expect, it, vi } from 'vitest';
import { DeltaBatcher } from '@mitram/core/session/deltaBatcher';
import { newSession, type Session } from '@mitram/core/storage/sessions';
import type { HostToWebview } from '@mitram/core/protocol';

/**
 * Streamed text arrives a few words at a time, dozens of times a second. This joins it, so a fast
 * run costs one message per flush rather than one per word.
 *
 * `flushMs: 0` everywhere below: these test what is joined and what is sent, not the delay.
 */
function setup(options: { onScreen?: Session } = {}) {
  const sent: HostToWebview[] = [];
  const batcher = new DeltaBatcher({
    send: (event) => void sent.push(event),
    isOnScreen: (session) => (options.onScreen ? session === options.onScreen : true),
    flushMs: 0,
  });
  return { batcher, sent };
}

const text = (events: HostToWebview[]) => events.map((e) => ('text' in e ? e.text : ''));

describe('DeltaBatcher: joining', () => {
  it('joins pieces of the same kind into one message', () => {
    const session = newSession();
    const { batcher, sent } = setup();
    batcher.queue(session, { type: 'streamDelta', text: 'Hel' });
    batcher.queue(session, { type: 'streamDelta', text: 'lo ' });
    batcher.queue(session, { type: 'streamDelta', text: 'world' });
    batcher.flush();
    expect(text(sent)).toEqual(['Hello world']);
  });

  it('sends what is waiting before switching kind', () => {
    // Thinking and answer text are separate messages; joining them would merge the two.
    const session = newSession();
    const { batcher, sent } = setup();
    batcher.queue(session, { type: 'thinkingDelta', text: 'hmm', at: 5 });
    batcher.queue(session, { type: 'streamDelta', text: 'answer' });
    batcher.flush();
    expect(sent).toEqual([
      { type: 'thinkingDelta', text: 'hmm', at: 5 },
      { type: 'streamDelta', text: 'answer' },
    ]);
  });

  it('sends what is waiting before switching chat', () => {
    // Two chats can stream at once; their text must not be joined together.
    const a = newSession();
    const b = newSession();
    const { batcher, sent } = setup();
    batcher.queue(a, { type: 'streamDelta', text: 'from a' });
    batcher.queue(b, { type: 'streamDelta', text: 'from b' });
    batcher.flush();
    expect(text(sent)).toEqual(['from a', 'from b']);
    expect(a.display).not.toEqual(b.display);
  });

  it('does nothing when there is nothing waiting', () => {
    const { batcher, sent } = setup();
    batcher.flush();
    batcher.flush();
    expect(sent).toEqual([]);
  });

  it('keeps the timestamp the thinking started with', () => {
    // Only the first piece carries `at`; a later one without it must not erase it.
    const session = newSession();
    const { batcher, sent } = setup();
    batcher.queue(session, { type: 'thinkingDelta', text: 'first', at: 42 });
    batcher.queue(session, { type: 'thinkingDelta', text: ' second' });
    batcher.flush();
    expect(sent).toEqual([{ type: 'thinkingDelta', text: 'first second', at: 42 }]);
  });
});

describe('DeltaBatcher: who sees it', () => {
  it('records the transcript of a chat working out of sight, but sends nothing', () => {
    // The chat keeps filling in while another is on screen, so switching to it shows the text.
    const onScreen = newSession();
    const background = newSession();
    const { batcher, sent } = setup({ onScreen });
    batcher.queue(background, { type: 'streamDelta', text: 'quietly working' });
    batcher.flush();
    expect(sent).toEqual([]);
    expect(JSON.stringify(background.display)).toContain('quietly working');
  });

  it('both records and sends for the chat on screen', () => {
    const onScreen = newSession();
    const { batcher, sent } = setup({ onScreen });
    batcher.queue(onScreen, { type: 'streamDelta', text: 'visible' });
    batcher.flush();
    expect(text(sent)).toEqual(['visible']);
    expect(JSON.stringify(onScreen.display)).toContain('visible');
  });
});

describe('DeltaBatcher: timing', () => {
  it('sends on its own after the flush delay', async () => {
    vi.useFakeTimers();
    try {
      const session = newSession();
      const sent: HostToWebview[] = [];
      const batcher = new DeltaBatcher({ send: (e) => void sent.push(e), isOnScreen: () => true, flushMs: 40 });
      batcher.queue(session, { type: 'streamDelta', text: 'tick' });
      expect(sent).toEqual([]);
      vi.advanceTimersByTime(40);
      expect(text(sent)).toEqual(['tick']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends once for a burst, not once per piece', async () => {
    vi.useFakeTimers();
    try {
      const session = newSession();
      const sent: HostToWebview[] = [];
      const batcher = new DeltaBatcher({ send: (e) => void sent.push(e), isOnScreen: () => true, flushMs: 40 });
      for (let i = 0; i < 50; i++) batcher.queue(session, { type: 'streamDelta', text: 'x' });
      vi.advanceTimersByTime(40);
      // The point of the batcher: 50 pieces, one message.
      expect(sent).toHaveLength(1);
      expect(text(sent)).toEqual(['x'.repeat(50)]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not send twice when flushed by hand before the timer fires', async () => {
    vi.useFakeTimers();
    try {
      const session = newSession();
      const sent: HostToWebview[] = [];
      const batcher = new DeltaBatcher({ send: (e) => void sent.push(e), isOnScreen: () => true, flushMs: 40 });
      batcher.queue(session, { type: 'streamDelta', text: 'once' });
      batcher.flush();
      vi.advanceTimersByTime(100);
      expect(sent).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
