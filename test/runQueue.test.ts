import { describe, expect, it } from 'vitest';
import { RunQueue, type RunQueueDeps } from '@mitram/core/session/RunQueue';
import { newChatRun, type ChatRun, type Run } from '@mitram/core/session/runState';
import { newSession, type Session } from '@mitram/core/storage/sessions';
import type { ApprovalDecision } from '@mitram/core/protocol';

/**
 * The order runs happen in within a chat, and where a message sent mid-run goes.
 *
 * This is the subtlest logic in the project and had no coverage at all, because it was welded
 * into a class that only runs inside VS Code. These tests describe what it does today, so the
 * rest of the split cannot change it by accident.
 *
 * The fake run sets and clears `chat.abort` exactly as the host's real one does: without that,
 * `canSteer` and `addSteering` would be tested against a state that never happens.
 */
function makeRun(over: Partial<Run> = {}): Run {
  return { text: 'do the thing', includeActive: false, mentions: [], plan: false, images: [], files: [], ...over };
}

function harness(over: Partial<RunQueueDeps> = {}) {
  const session = newSession();
  const chat = newChatRun(session);
  const started: { text: string; isRetry: boolean }[] = [];
  const finished: string[] = [];
  const declined: ApprovalDecision[] = [];
  const steeringNotices: number[] = [];
  /** What a run does while it works. Replaced per test. */
  let behaviour: (chat: ChatRun, run: Run) => Promise<void> = async () => {};

  const queue = new RunQueue({
    run: async (_session: Session, run: Run, isRetry: boolean) => {
      started.push({ text: run.text, isRetry });
      // The host's run() owns the controller; a steering message is only possible while it is set.
      chat.abort = new AbortController();
      try {
        await behaviour(chat, run);
      } finally {
        chat.abort = undefined;
        finished.push(run.text);
      }
    },
    chatRun: () => chat,
    resolvePending: (_chat, decision) => void declined.push(decision),
    onSteering: (c) => void steeringNotices.push(c.steering.length),
    stopWaitMs: 50,
    ...over,
  });

  return {
    queue,
    session,
    chat,
    started,
    finished,
    declined,
    steeringNotices,
    setBehaviour(next: (chat: ChatRun, run: Run) => Promise<void>) {
      behaviour = next;
    },
  };
}

/** Lets anything already scheduled run, without waiting on real time. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('RunQueue.start: making room for the new message', () => {
  it('stops the run in progress and declines what it was waiting on', async () => {
    const h = harness();
    const first = new AbortController();
    h.chat.abort = first;

    await h.queue.start(h.session, makeRun(), false);

    expect(first.signal.aborted).toBe(true);
    // A prompt still on screen would otherwise keep the old run waiting for an answer.
    expect(h.declined).toEqual(['reject']);
  });

  it('runs one message at a time, in the order they were sent', async () => {
    const h = harness();
    h.setBehaviour(async () => void (await settle()));

    await Promise.all([
      h.queue.start(h.session, makeRun({ text: 'first' }), false),
      h.queue.start(h.session, makeRun({ text: 'second' }), false),
    ]);

    expect(h.started.map((s) => s.text)).toEqual(['first', 'second']);
    // Runs of one chat share its history, so the second must not begin before the first is done.
    expect(h.finished).toEqual(['first', 'second']);
  });

  it('goes ahead anyway when the run it interrupted will not stop', async () => {
    // A command can hold its run open. Waiting for ever would leave the chat ignoring the user.
    const h = harness({ stopWaitMs: 20 });
    // Only the first run hangs: the one overtaking it must be able to finish.
    h.setBehaviour(async (_chat, run) => {
      if (run.text === 'stuck') await new Promise<void>(() => {});
    });

    void h.queue.start(h.session, makeRun({ text: 'stuck' }), false);
    await settle();
    await h.queue.start(h.session, makeRun({ text: 'overtakes' }), false);

    expect(h.started.map((s) => s.text)).toEqual(['stuck', 'overtakes']);
  });

  it('keeps the chat usable after a run fails', async () => {
    const h = harness();
    h.setBehaviour(async (_chat, run) => {
      if (run.text === 'boom') throw new Error('provider died');
    });

    await expect(h.queue.start(h.session, makeRun({ text: 'boom' }), false)).rejects.toThrow('provider died');
    // The chain must survive it: the next message still runs.
    await h.queue.start(h.session, makeRun({ text: 'after' }), false);
    expect(h.started.map((s) => s.text)).toEqual(['boom', 'after']);
  });

  it('passes retry to the message being retried', async () => {
    const h = harness();
    await h.queue.start(h.session, makeRun({ text: 'again' }), true);
    expect(h.started).toEqual([{ text: 'again', isRetry: true }]);
  });

  it('counts a waiting run before it waits, so the one in progress knows to stand down', async () => {
    const h = harness();
    const inProgress = new AbortController();
    h.setBehaviour(async () => void (await settle()));

    void h.queue.start(h.session, makeRun({ text: 'first' }), false);
    h.chat.abort = inProgress;
    // Not awaited: the count must already be up by the time start() returns control.
    const second = h.queue.start(h.session, makeRun({ text: 'second' }), false);

    expect(h.chat.queuedRuns).toBeGreaterThan(0);
    expect(h.queue.handedOver(h.chat, inProgress)).toBe(true);
    expect(h.queue.canSteer(h.chat, makeRun())).toBe(false);
    await second;
  });

  it('stops counting the wait once the run begins', async () => {
    const h = harness();
    await h.queue.start(h.session, makeRun(), false);
    expect(h.chat.queuedRuns).toBe(0);
  });

  it('stops counting even when the run throws', async () => {
    const h = harness();
    h.setBehaviour(async () => {
      throw new Error('failed');
    });
    await expect(h.queue.start(h.session, makeRun(), false)).rejects.toThrow();
    // A count left high would make every later message think it had been overtaken.
    expect(h.chat.queuedRuns).toBe(0);
  });
});

describe('RunQueue.handedOver', () => {
  it('is false for the run that still owns the chat', () => {
    const h = harness();
    const mine = new AbortController();
    h.chat.abort = mine;
    expect(h.queue.handedOver(h.chat, mine)).toBe(false);
  });

  it('is true once a newer run has taken the chat over', () => {
    const h = harness();
    const mine = new AbortController();
    h.chat.abort = new AbortController();
    expect(h.queue.handedOver(h.chat, mine)).toBe(true);
  });

  it('is true while another run is waiting to start', () => {
    const h = harness();
    const mine = new AbortController();
    h.chat.abort = mine;
    h.chat.queuedRuns = 1;
    expect(h.queue.handedOver(h.chat, mine)).toBe(true);
  });
});

describe('RunQueue.canSteer: does this message go to the run in progress', () => {
  it('yes, while a run is working on the same kind of task', () => {
    const h = harness();
    h.chat.abort = new AbortController();
    expect(h.queue.canSteer(h.chat, makeRun())).toBe(true);
  });

  it('no, when nothing is running', () => {
    const h = harness();
    expect(h.queue.canSteer(h.chat, makeRun())).toBe(false);
  });

  it('no, when the run has been stopped', () => {
    const h = harness();
    const abort = new AbortController();
    abort.abort();
    h.chat.abort = abort;
    expect(h.queue.canSteer(h.chat, makeRun())).toBe(false);
  });

  it('no, when another run is already waiting', () => {
    const h = harness();
    h.chat.abort = new AbortController();
    h.chat.queuedRuns = 1;
    expect(h.queue.canSteer(h.chat, makeRun())).toBe(false);
  });

  it('no, when it switches plan mode', () => {
    // Plan mode changes what the agent may do, so it needs a run of its own.
    const h = harness();
    h.chat.abort = new AbortController();
    h.chat.plan = false;
    expect(h.queue.canSteer(h.chat, makeRun({ plan: true }))).toBe(false);
  });
});

describe('RunQueue.addSteering: handing a message to the run in progress', () => {
  it('adds it and makes the run look at it now', () => {
    const h = harness();
    const active = new AbortController();
    h.chat.abort = active;
    const before = h.chat.steerSignal;

    expect(h.queue.addSteering(h.chat, active, makeRun({ text: 'actually, stop' }), 'actually, stop')).toBe(true);
    expect(h.chat.steering.map((s) => s.run.text)).toEqual(['actually, stop']);
    // A command or wait in progress gives way, rather than the message being read when it ends.
    expect(before.signal.aborted).toBe(true);
    expect(h.steeringNotices).toEqual([1]);
  });

  it('refuses when the run ended while the message was being prepared', () => {
    // Preparing a message reads files, which takes time. Returning false is what stops it vanishing.
    const h = harness();
    const active = new AbortController();
    h.chat.abort = undefined;
    expect(h.queue.addSteering(h.chat, active, makeRun(), 'too late')).toBe(false);
    expect(h.chat.steering).toEqual([]);
  });

  it('refuses when the run it was meant for has been stopped', () => {
    const h = harness();
    const active = new AbortController();
    h.chat.abort = active;
    active.abort();
    expect(h.queue.addSteering(h.chat, active, makeRun(), 'too late')).toBe(false);
  });

  it('refuses when a newer run has taken the chat over', () => {
    const h = harness();
    const active = new AbortController();
    h.chat.abort = new AbortController();
    expect(h.queue.addSteering(h.chat, active, makeRun(), 'too late')).toBe(false);
    expect(h.chat.steering).toEqual([]);
  });
});

describe('RunQueue.takeSteering', () => {
  it('hands over what was waiting and empties the queue', () => {
    const h = harness();
    const active = new AbortController();
    h.chat.abort = active;
    h.queue.addSteering(h.chat, active, makeRun({ text: 'one' }), 'one');
    h.queue.addSteering(h.chat, active, makeRun({ text: 'two' }), 'two');

    expect(h.queue.takeSteering(h.chat).map((s) => s.run.text)).toEqual(['one', 'two']);
    expect(h.chat.steering).toEqual([]);
    expect(h.steeringNotices.at(-1)).toBe(0);
  });

  it('renews the interrupt signal even when nothing was waiting', () => {
    // The signal is aborted once. Left aborted, it would cut the next tool call short at once.
    const h = harness();
    h.chat.steerSignal.abort();
    h.queue.takeSteering(h.chat);
    expect(h.chat.steerSignal.signal.aborted).toBe(false);
  });

  it('says nothing to the UI when there was nothing waiting', () => {
    const h = harness();
    expect(h.queue.takeSteering(h.chat)).toEqual([]);
    expect(h.steeringNotices).toEqual([]);
  });
});

describe('RunQueue.takeLeftover: messages the run never read', () => {
  it('is nothing when the run read everything', () => {
    const h = harness();
    expect(h.queue.takeLeftover(h.chat)).toBeUndefined();
  });

  it('gives them a run of their own, as one message', () => {
    const h = harness();
    const active = new AbortController();
    h.chat.abort = active;
    h.queue.addSteering(h.chat, active, makeRun({ text: 'one', mentions: ['a.ts'] }), 'one');
    h.queue.addSteering(h.chat, active, makeRun({ text: 'two', mentions: ['b.ts'] }), 'two');

    const leftover = h.queue.takeLeftover(h.chat);
    expect(leftover?.text).toBe('one\n\ntwo');
    expect(leftover?.mentions).toEqual(['a.ts', 'b.ts']);
    // Already in the transcript: they were shown when they were sent.
    expect(leftover?.shown).toBe(true);
  });

  it('puts them into the history instead when a newer message is about to run', async () => {
    // Otherwise they would run after the newer message, and the chat would read out of order.
    const h = harness();
    const active = new AbortController();
    h.chat.abort = active;
    h.queue.addSteering(h.chat, active, makeRun({ text: 'earlier' }), 'earlier');
    h.chat.queuedRuns = 1;

    expect(h.queue.takeLeftover(h.chat)).toBeUndefined();
    expect(h.session.history).toEqual([{ role: 'user', content: 'earlier' }]);
  });
});

describe('RunQueue: a message that arrives too late to be read', () => {
  it('gets a run of its own, without being asked twice', async () => {
    const h = harness();
    h.setBehaviour(async (chat, run) => {
      // Sent while the first run worked, but after it had stopped reading.
      if (run.text === 'first') {
        chat.steering.push({ run: makeRun({ text: 'late', shown: true }), content: 'late' });
      }
    });

    await h.queue.start(h.session, makeRun({ text: 'first' }), false);

    expect(h.started.map((s) => s.text)).toEqual(['first', 'late']);
    // Only the message actually being retried carries the retry flag.
    expect(h.started.map((s) => s.isRetry)).toEqual([false, false]);
  });

  it('keeps going for as long as messages keep arriving late', async () => {
    const h = harness();
    let sent = 0;
    h.setBehaviour(async (chat) => {
      if (sent < 3) {
        sent++;
        chat.steering.push({ run: makeRun({ text: `late ${sent}` }), content: `late ${sent}` });
      }
    });

    await h.queue.start(h.session, makeRun({ text: 'first' }), false);
    expect(h.started.map((s) => s.text)).toEqual(['first', 'late 1', 'late 2', 'late 3']);
  });
});
