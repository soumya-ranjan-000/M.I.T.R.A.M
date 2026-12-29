import { describe, expect, it } from 'vitest';
import {
  applyChatAction,
  applyHostMessage,
  initialChatState,
  isPendingApproval,
  isTranscriptEvent,
  type ChatState,
} from '@mitram/core/protocol/chatState';
import { MAX_LIVE_OUTPUT_CHARS } from '@mitram/core/protocol/displayReducer';
import type { DisplayMessage, HostToWebview } from '@mitram/core/protocol';

/** The state after a run of host events, starting from a fresh chat unless told otherwise. */
function after(events: HostToWebview[], from: ChatState = initialChatState()): ChatState {
  return events.reduce(applyHostMessage, from);
}

const user = (text: string): DisplayMessage => ({ role: 'user', text });

/** A chat with a run under way, started at `since`. */
const working = (since = 1000, plan = false): ChatState =>
  applyHostMessage(initialChatState(), { type: 'runInProgress', since, plan });

describe('the run clock', () => {
  it('starts when the user sends the first message', () => {
    const state = applyChatAction(initialChatState(), { kind: 'sent', message: user('hi'), plan: false, now: 500 });
    expect(state.busy).toBe(true);
    expect(state.busySince).toBe(500);
  });

  it('keeps running from when the turn began, for a message sent mid-run', () => {
    // A message sent while the agent works joins the run already under way. Restarting the clock
    // would report a turn that has been going for minutes as having just begun.
    const state = applyChatAction(working(1000), { kind: 'sent', message: user('also this'), plan: false, now: 9000 });
    expect(state.busySince).toBe(1000);
  });

  it('starts a fresh clock for a message sent once the run has finished', () => {
    const idle = after([{ type: 'streamEnd' }], working(1000));
    const state = applyChatAction(idle, { kind: 'sent', message: user('next'), plan: false, now: 9000 });
    expect(state.busySince).toBe(9000);
  });

  it('picks a run back up when the view is reopened while it works', () => {
    const state = after([{ type: 'runInProgress', since: 4242, plan: false }]);
    expect(state).toMatchObject({ busy: true, busySince: 4242 });
  });
});

describe('what a finished run offers', () => {
  it('offers the plan when the run that ended was a planning run', () => {
    const state = after([{ type: 'streamEnd' }], working(1000, true));
    expect(state.planReady).toBe(true);
  });

  it('offers nothing when the run that ended was an ordinary one', () => {
    // The bar invites the user to execute a plan. After a normal turn there is no plan to run,
    // and offering one would carry out something they never asked for.
    const state = after([{ type: 'streamEnd' }], working(1000, false));
    expect(state.planReady).toBe(false);
  });

  it('remembers the mode of the run, not of the composer', () => {
    // `sent` carries the mode the run started in. Toggling plan mode afterwards changes what the
    // *next* message does, and must not change what this run offers when it ends.
    const sent = applyChatAction(initialChatState(), { kind: 'sent', message: user('plan it'), plan: true, now: 1 });
    expect(after([{ type: 'streamEnd' }], sent).planReady).toBe(true);
  });

  it('puts the offer away when the user keeps planning', () => {
    const ready = after([{ type: 'planReady' }]);
    expect(applyChatAction(ready, { kind: 'dismissPlan' }).planReady).toBe(false);
  });

  it('withdraws the offer when the run fails', () => {
    // The plan bar is an invitation to execute. An error means there is nothing safe to execute.
    const ready = after([{ type: 'planReady' }]);
    expect(after([{ type: 'error', message: 'nope' }], ready).planReady).toBe(false);
  });
});

describe('a run ending', () => {
  it('stops the clock and forgets unread steering', () => {
    const busy = after([{ type: 'steering', count: 3 }], working());
    const state = after([{ type: 'streamEnd' }], busy);
    expect(state).toMatchObject({ busy: false, steering: 0, statusNote: '' });
  });

  it('stops the clock on an error too, and says what went wrong', () => {
    const state = after([{ type: 'error', message: 'no API key', needsSetup: true }], working());
    expect(state.busy).toBe(false);
    expect(state.error).toEqual({ message: 'no API key', needsSetup: true });
  });

  it('treats a plain error as one the user cannot fix in settings', () => {
    // `needsSetup` decides whether the "Set API key" button appears, so an absent flag must not
    // read as true and offer a fix for the wrong problem.
    const state = after([{ type: 'error', message: 'network down' }]);
    expect(state.error).toEqual({ message: 'network down', needsSetup: false });
  });
});

describe('loading a different chat', () => {
  it('shows the new transcript and nothing left from the old one', () => {
    // Everything here describes the chat being replaced. A stale `busy` would leave the composer
    // disabled with nothing running; a stale error or usage bar would simply be wrong.
    // The order matters, and not only for realism: `error` stops the run, so putting it last
    // would leave `busy` already false and this test would pass whether or not loading a chat
    // clears it. The run is restarted after the error so the chat is genuinely busy here.
    const messy = after([
      { type: 'error', message: 'old failure' },
      { type: 'runInProgress', since: 1000, plan: false },
      { type: 'steering', count: 2 },
      { type: 'budgetReached', reason: 'steps', steps: 50 },
      { type: 'usage', contextTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, contextWindow: 100 },
      { type: 'planReady' },
    ]);
    expect(messy).toMatchObject({ busy: true, planReady: true });

    const state = after([{ type: 'loadMessages', messages: [user('fresh')] }], messy);
    expect(state.messages).toEqual([user('fresh')]);
    expect(state).toMatchObject({ busy: false, error: null, usage: null, budget: null, steering: 0, planReady: false, statusNote: '' });
  });

  it('keeps what belongs to the window rather than the chat', () => {
    // The model and the agentic/approval switches are settings of the window: switching chats
    // must not silently turn auto-approval back on, or appear to change the model.
    const configured = after([
      { type: 'modelInfo', model: 'claude-opus-5-5' },
      { type: 'displaySettings', collapseToolCalls: false, agenticMode: true, autoApproveAll: true },
    ]);

    const state = after([{ type: 'loadMessages', messages: [] }], configured);
    expect(state).toMatchObject({ model: 'claude-opus-5-5', agenticMode: true, autoApproveAll: true, collapseSteps: false });
  });
});

describe('what the host says it can do', () => {
  it('offers nothing editor-specific until the host says otherwise', () => {
    // Absent means no, deliberately. A host that never sends this gets a reduced UI; the opposite
    // default would give every new host a set of buttons that do nothing when pressed.
    expect(initialChatState().capabilities).toEqual({});
  });

  it('records what the host offers', () => {
    const state = after([{ type: 'capabilities', capabilities: { insertAtCursor: true, openFile: true } }]);
    expect(state.capabilities).toEqual({ insertAtCursor: true, openFile: true });
  });

  it('replaces the set rather than merging into it', () => {
    // A host that stops offering something must be able to say so. Merging would make a
    // capability impossible to withdraw once granted.
    const was = after([{ type: 'capabilities', capabilities: { insertAtCursor: true, openFile: true } }]);
    const now = after([{ type: 'capabilities', capabilities: { openFile: true } }], was);
    expect(now.capabilities).toEqual({ openFile: true });
    expect(now.capabilities.insertAtCursor).toBeUndefined();
  });

  it('keeps them when a different chat is loaded', () => {
    // Capabilities belong to the host, not the conversation. Dropping them on a chat switch
    // would make the editor buttons vanish halfway through a session.
    const able = after([{ type: 'capabilities', capabilities: { openInTerminal: true } }]);
    expect(after([{ type: 'loadMessages', messages: [] }], able).capabilities).toEqual({ openInTerminal: true });
  });

  it('is not a transcript event, so it is never batched behind a stream', () => {
    // It is sent first, before any content. Routing it through the batcher would delay it by a
    // frame and let a transcript render with the wrong buttons.
    expect(isTranscriptEvent({ type: 'capabilities', capabilities: {} })).toBe(false);
  });
});

describe('the status note', () => {
  it('is cleared once the agent produces real output', () => {
    const noted = after([{ type: 'statusNote', text: 'Searching the workspace…' }]);
    expect(after([{ type: 'streamDelta', text: 'Here' }], noted).statusNote).toBe('');
  });

  it('survives a notice, which is not the agent speaking', () => {
    // A notice is the app telling the user something ("context trimmed"), not the reply starting,
    // so whatever the agent is still busy doing is still worth showing.
    const noted = after([{ type: 'statusNote', text: 'Searching the workspace…' }]);
    expect(after([{ type: 'notice', text: 'Context trimmed.' }], noted).statusNote).toBe('Searching the workspace…');
  });

  it('is cleared by a batch that contains real output as well as notices', () => {
    const noted = after([{ type: 'statusNote', text: 'Thinking…' }]);
    const state = applyChatAction(noted, {
      kind: 'events',
      events: [
        { type: 'notice', text: 'Context trimmed.' },
        { type: 'streamDelta', text: 'Here' },
      ],
    });
    expect(state.statusNote).toBe('');
  });
});

describe('batched transcript events', () => {
  it('applies a burst in order, as one new state', () => {
    const state = applyChatAction(initialChatState(), {
      kind: 'events',
      events: [
        { type: 'streamDelta', text: 'Hel' },
        { type: 'streamDelta', text: 'lo ' },
        { type: 'streamDelta', text: 'world' },
      ],
    });
    expect(state.messages).toEqual([{ role: 'assistant', text: 'Hello world' }]);
  });

  it('leaves the state untouched for an empty batch', () => {
    // The batcher only delivers a non-empty batch, but an identity result here means a caller
    // that re-renders on state identity does not re-render for nothing.
    const before = initialChatState();
    expect(applyChatAction(before, { kind: 'events', events: [] })).toBe(before);
  });

  it('agrees with applying the same events one at a time', () => {
    const events: HostToWebview[] = [
      { type: 'streamDelta', text: 'one ' },
      { type: 'streamDelta', text: 'two' },
    ];
    const batched = applyChatAction(initialChatState(), { kind: 'events', events });
    expect(batched.messages).toEqual(after(events).messages);
  });
});

describe('which events are transcript events', () => {
  it('counts the ones that stream fastest', () => {
    // These are what the batcher collects; getting the set wrong either costs a render per word
    // or routes an event into the transcript that belongs in a field.
    for (const type of ['streamDelta', 'thinkingDelta', 'toolStart', 'toolUpdate', 'toolAllowRule', 'toolNote', 'notice'] as const) {
      expect(isTranscriptEvent({ type } as HostToWebview), type).toBe(true);
    }
  });

  it('does not count events that end or describe a run', () => {
    expect(isTranscriptEvent({ type: 'streamEnd' })).toBe(false);
    expect(isTranscriptEvent({ type: 'planReady' })).toBe(false);
    expect(isTranscriptEvent({ type: 'statusNote', text: '' })).toBe(false);
  });
});

describe('a background process log', () => {
  const output = (id: string, text: string, reset?: boolean): HostToWebview => ({ type: 'processOutput', id, text, reset });

  it('appends more output from the same process', () => {
    const state = after([output('p1', 'first\n'), output('p1', 'second\n')]);
    expect(state.processLog).toEqual({ id: 'p1', text: 'first\nsecond\n' });
  });

  it('replaces the log when a different process is watched', () => {
    // The panel shows one process. Appending another's output would interleave two logs into
    // something that never happened.
    const state = after([output('p1', 'from p1\n'), output('p2', 'from p2\n')]);
    expect(state.processLog).toEqual({ id: 'p2', text: 'from p2\n' });
  });

  it('replaces the log when the host says to reset it', () => {
    // A restarted process keeps its id, so only the flag can say "this is a new run of it".
    const state = after([output('p1', 'old run\n'), output('p1', 'new run\n', true)]);
    expect(state.processLog).toEqual({ id: 'p1', text: 'new run\n' });
  });

  it('keeps only the most recent output of a chatty process', () => {
    // A dev server can print for hours; the log is capped so the window cannot be grown out of
    // memory. The newest output is what is kept.
    const state = after([output('p1', 'x'.repeat(MAX_LIVE_OUTPUT_CHARS)), output('p1', 'TAIL')]);
    expect(state.processLog.text.length).toBe(MAX_LIVE_OUTPUT_CHARS);
    expect(state.processLog.text.endsWith('TAIL')).toBe(true);
  });
});

describe('starting a run', () => {
  it('shows the user their message at once, without waiting for the host', () => {
    const state = applyChatAction(initialChatState(), { kind: 'sent', message: user('hello'), plan: false, now: 1 });
    expect(state.messages).toEqual([user('hello')]);
  });

  it('clears the pause from the run before it', () => {
    // The "Paused after 50 steps" bar carries a Continue button. Leaving it up beside a run that
    // is already going would offer to continue something that needs no continuing.
    const paused = after([{ type: 'budgetReached', reason: 'steps', steps: 50 }]);
    expect(applyChatAction(paused, { kind: 'sent', message: user('go on'), plan: false, now: 1 }).budget).toBeNull();
  });

  it('clears the error from the run before it', () => {
    const failed = after([{ type: 'error', message: 'timed out' }]);
    expect(applyChatAction(failed, { kind: 'resumed', now: 1 }).error).toBeNull();
  });

  it('adds no message when a run is retried', () => {
    // Retry replaces the attempt that failed. Adding a message would put a request in the
    // transcript that the user never made.
    const failed = after([{ type: 'error', message: 'timed out' }], working());
    const state = applyChatAction(failed, { kind: 'resumed', now: 5 });
    expect(state.messages).toEqual([]);
    expect(state.busy).toBe(true);
  });
});

describe('what the host reports', () => {
  it('keeps the session list and which one is open together', () => {
    const state = after([{ type: 'sessions', list: [{ id: 'a', title: 'First', updatedAt: 1 }], activeId: 'a' }]);
    expect(state.sessions).toHaveLength(1);
    expect(state.activeId).toBe('a');
  });

  it('records the editor context the next message would attach', () => {
    const state = after([{ type: 'contextInfo', file: 'src/a.ts', hasSelection: true, hasWorkspace: true }]);
    expect(state).toMatchObject({ activeFile: 'src/a.ts', hasSelection: true, hasWorkspace: true });
  });

  it('starts out assuming there is a folder open', () => {
    // The "no folder open" banner is only correct once the host has said so. Defaulting to true
    // keeps it from flashing up in the moment before the first contextInfo arrives.
    expect(initialChatState().hasWorkspace).toBe(true);
  });

  it('ignores an event it has no field for', () => {
    // The composer handles its own messages. Those reaching this reducer must leave it alone
    // rather than fall through to something that happens to be nearby.
    const before = initialChatState();
    expect(applyHostMessage(before, { type: 'fileResults', query: 'a', files: ['a.ts'] })).toBe(before);
  });
});

describe('the state is not shared between chats', () => {
  it('gives each new state its own board', () => {
    // A board held as a module-level constant would be one `tasks` array shared by every chat in
    // the window, so adding a task to one would add it to all of them.
    const first = initialChatState();
    const second = initialChatState();
    expect(first.board).not.toBe(second.board);
  });

  it('leaves the previous state untouched when an event is applied', () => {
    const before = after([{ type: 'statusNote', text: 'Thinking…' }]);
    after([{ type: 'streamDelta', text: 'Hello' }], before);
    expect(before.statusNote).toBe('Thinking…');
    expect(before.messages).toEqual([]);
  });
});

describe('the diff panel', () => {
  const diff = { path: 'a.ts', what: 'proposed change', before: 'x', after: 'y', approvalId: 'call-1' };

  it('opens on the host\u2019s diff and closes when asked', () => {
    const open = after([{ type: 'diff', diff }]);
    expect(open.diff).toEqual(diff);
    expect(applyChatAction(open, { kind: 'closeDiff' }).diff).toBeNull();
  });

  it('closes when a different chat is loaded, since it belongs to the one it was opened from', () => {
    const open = after([{ type: 'diff', diff }]);
    expect(after([{ type: 'loadMessages', messages: [] }], open).diff).toBeNull();
  });
});

describe('isPendingApproval', () => {
  const tool = (id: string, status: 'pending' | 'ok', steps?: { id: string; status: 'pending' | 'ok' }[]): DisplayMessage =>
    ({ role: 'tool', id, name: 'edit_file', summary: '', status, ...(steps ? { steps: steps.map((s) => ({ ...s, name: 'edit_file', summary: '' })) } : {}) }) as DisplayMessage;

  it('is true only while the call is waiting', () => {
    expect(isPendingApproval([tool('a', 'pending')], 'a')).toBe(true);
    expect(isPendingApproval([tool('a', 'ok')], 'a')).toBe(false);
  });

  it('finds a sub-agent\u2019s call too, whose approval is asked in the same place', () => {
    expect(isPendingApproval([tool('sub', 'ok', [{ id: 'inner', status: 'pending' }])], 'inner')).toBe(true);
  });

  it('is false for an id the transcript does not hold', () => {
    expect(isPendingApproval([tool('a', 'pending')], 'other')).toBe(false);
  });
});
