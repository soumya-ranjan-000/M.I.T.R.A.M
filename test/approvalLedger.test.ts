import { describe, expect, it, vi } from 'vitest';
import { ApprovalLedger } from '@mitram/core/safety/approvalLedger';
import { newChatRun, type ChatRun } from '@mitram/core/session/runState';
import { newSession } from '@mitram/core/storage/sessions';
import type { CommandRule } from '@mitram/core/safety/commandPolicy';
import type { ApprovalRequest } from '@mitram/core/agent/AgentLoop';

/**
 * The tool calls waiting for the user's answer.
 *
 * A run is blocked while a call waits here, so two things have to hold whatever the user does:
 * every request settles exactly once, and nothing is left waiting for ever. A second answer must
 * not run the tool twice, and stopping a run must answer everything it was waiting on.
 */
function harness() {
  const settled: string[] = [];
  const remembered: CommandRule[] = [];
  const chat = newChatRun(newSession());
  const ledger = new ApprovalLedger({
    onSettle: (id) => settled.push(id),
    rememberRule: (rule) => remembered.push(rule),
  });

  /** Starts a request and leaves it waiting, exactly as a blocked tool call does. */
  const ask = (over: { id?: string; toolName?: string; rule?: CommandRule | null; signal?: AbortSignal } = {}) => {
    const signal = over.signal ?? new AbortController().signal;
    // A real request is parked in pendingTools too, so the UI can show it.
    chat.pendingTools.set(over.id ?? 'call-1', { id: over.id ?? 'call-1' } as unknown as ApprovalRequest);
    return ledger.wait({
      chat,
      id: over.id ?? 'call-1',
      toolName: over.toolName ?? 'edit_file',
      rule: over.rule,
      signal,
    });
  };

  return { ledger, chat, ask, settled, remembered };
}

/** Lets anything already queued as a microtask run, so a settled promise is observable. */
const settle = () => new Promise<void>((r) => setTimeout(r, 0));

describe('ApprovalLedger: a request settles exactly once', () => {
  it('resolves with the answer the user gave', async () => {
    const { ledger, chat, ask } = harness();
    const waiting = ask();
    expect(ledger.answer(chat, 'call-1', 'approve')).toBe(true);
    await expect(waiting).resolves.toBe('approve');
  });

  it('ignores a second answer, so a double click cannot run the tool twice', async () => {
    // The failure this prevents: the UI sends 'approve' twice and the call runs twice.
    const { ledger, chat, ask } = harness();
    const waiting = ask();

    expect(ledger.answer(chat, 'call-1', 'approve')).toBe(true);
    expect(ledger.answer(chat, 'call-1', 'reject')).toBe(false);
    expect(ledger.answer(chat, 'call-1', 'approve')).toBe(false);
    // The first answer stands; the later ones changed nothing.
    await expect(waiting).resolves.toBe('approve');
  });

  it('ignores an answer for a call that was never waiting', () => {
    const { ledger, chat } = harness();
    expect(ledger.answer(chat, 'no-such-call', 'approve')).toBe(false);
  });

  it('removes the waiter before calling it, so a throwing waiter cannot be called twice', async () => {
    // Order matters: delete first, then call. The other order would leave it answerable again.
    const { ledger, chat, ask } = harness();
    const waiting = ask();
    const seen: string[] = [];
    const real = chat.pendingApprovals.get('call-1')!;
    chat.pendingApprovals.set('call-1', (d) => {
      seen.push(d);
      expect(chat.pendingApprovals.has('call-1')).toBe(false);
      real(d);
    });

    ledger.answer(chat, 'call-1', 'approve');
    expect(seen).toEqual(['approve']);
    await expect(waiting).resolves.toBe('approve');
  });
});

describe('ApprovalLedger: a stopped run never hangs', () => {
  it('rejects what it was waiting on when the run is aborted', async () => {
    const abort = new AbortController();
    const { ask } = harness();
    const waiting = ask({ signal: abort.signal });

    abort.abort();
    await expect(waiting).resolves.toBe('reject');
  });

  it('keeps the answer that arrived before the stop', async () => {
    const abort = new AbortController();
    const { ledger, chat, ask, settled } = harness();
    const waiting = ask({ signal: abort.signal });

    ledger.answer(chat, 'call-1', 'approve');
    abort.abort();

    // The decision stands, though that alone proves little: a promise keeps its first value, so
    // a stray second resolve could not have changed it anyway.
    await expect(waiting).resolves.toBe('approve');
    // This is what the guard actually protects. Without it the abort settles the request a
    // second time, and the UI is told to clear a card it has already cleared.
    expect(settled).toEqual(['call-1']);
  });

  it('settles a request only once even if the signal was already aborted', async () => {
    const abort = new AbortController();
    abort.abort();
    const { ask, settled } = harness();
    await expect(ask({ signal: abort.signal })).resolves.toBe('reject');
    expect(settled).toEqual(['call-1']);
  });

  it('answers everything the chat is waiting on', async () => {
    const { ledger, chat, ask } = harness();
    const first = ask({ id: 'a' });
    const second = ask({ id: 'b' });
    const third = ask({ id: 'c' });

    ledger.answerAll(chat, 'reject');
    await expect(Promise.all([first, second, third])).resolves.toEqual(['reject', 'reject', 'reject']);
    expect(chat.pendingApprovals.size).toBe(0);
  });

  it('leaves nothing waiting after the run ends', async () => {
    const { ledger, chat, ask } = harness();
    const abort = new AbortController();
    const waiting = ask({ signal: abort.signal });

    // How a run really ends: the signal settles the waiters, then the chat is tidied up.
    abort.abort();
    await expect(waiting).resolves.toBe('reject');
    ledger.forget(chat);
    expect(chat.pendingApprovals.size).toBe(0);
    expect(chat.pendingTools.size).toBe(0);
  });
});

describe('ApprovalLedger: what "always allow" remembers', () => {
  it('remembers a command as a rule, not as permission to run any command', async () => {
    // The failure this prevents: approving "npm test" once allows every later run_command call.
    const rule: CommandRule = { command: 'npm test', anyArgs: false };
    const { ledger, chat, ask, remembered } = harness();
    const waiting = ask({ toolName: 'run_command', rule });

    ledger.answer(chat, 'call-1', 'always');
    await waiting;
    expect(remembered).toEqual([rule]);
    expect(chat.alwaysAllowed.has('run_command')).toBe(false);
  });

  it('never allows run_command for the chat even when there is no rule to save', async () => {
    // A command that cannot be reduced to a rule must still not allow all commands.
    const { ledger, chat, ask, remembered } = harness();
    const waiting = ask({ toolName: 'run_command', rule: null });

    ledger.answer(chat, 'call-1', 'always');
    await waiting;
    expect(remembered).toEqual([]);
    expect(chat.alwaysAllowed.has('run_command')).toBe(false);
  });

  it('allows any other tool for the rest of the chat', async () => {
    const { ledger, chat, ask } = harness();
    const waiting = ask({ toolName: 'edit_file' });

    ledger.answer(chat, 'call-1', 'always');
    await waiting;
    expect(chat.alwaysAllowed.has('edit_file')).toBe(true);
  });

  it('keeps that permission to the one chat', async () => {
    // Allowing a tool in one chat must not allow it in another.
    const { ledger, chat, ask } = harness();
    const other: ChatRun = newChatRun(newSession());
    const waiting = ask({ toolName: 'edit_file' });

    ledger.answer(chat, 'call-1', 'always');
    await waiting;
    expect(other.alwaysAllowed.has('edit_file')).toBe(false);
  });

  it('remembers nothing when the answer is a plain approve', async () => {
    const { ledger, chat, ask, remembered } = harness();
    const waiting = ask({ toolName: 'edit_file', rule: { command: 'npm test', anyArgs: false } });

    ledger.answer(chat, 'call-1', 'approve');
    await waiting;
    expect(remembered).toEqual([]);
    expect(chat.alwaysAllowed.size).toBe(0);
  });
});

describe('ApprovalLedger: telling the UI a request is over', () => {
  it('clears what the UI was showing, however the request settled', async () => {
    for (const end of ['answer', 'abort'] as const) {
      const abort = new AbortController();
      const { ledger, chat, ask, settled } = harness();
      const waiting = ask({ signal: abort.signal });

      if (end === 'answer') ledger.answer(chat, 'call-1', 'approve');
      else abort.abort();
      await waiting;

      expect(settled).toEqual(['call-1']);
      // The request is no longer on screen either.
      expect(chat.pendingTools.has('call-1')).toBe(false);
    }
  });

  it('clears it once per request, not once per chat', async () => {
    const { ledger, chat, ask, settled } = harness();
    const first = ask({ id: 'a' });
    const second = ask({ id: 'b' });

    ledger.answerAll(chat, 'approve');
    await Promise.all([first, second]);
    expect(settled.sort()).toEqual(['a', 'b']);
  });

  it('does not tell the UI anything when an answer is ignored', async () => {
    const { ledger, chat, ask, settled } = harness();
    const waiting = ask();
    ledger.answer(chat, 'call-1', 'approve');
    await waiting;

    settled.length = 0;
    ledger.answer(chat, 'call-1', 'reject');
    await settle();
    expect(settled).toEqual([]);
  });
});

describe('ApprovalLedger: keeping chats apart', () => {
  it('answers only the chat it was asked about', async () => {
    const settled: string[] = [];
    const ledger = new ApprovalLedger({ onSettle: (id) => settled.push(id), rememberRule: vi.fn() });
    const one = newChatRun(newSession());
    const two = newChatRun(newSession());
    const first = ledger.wait({ chat: one, id: 'shared-id', toolName: 'edit_file', signal: new AbortController().signal });
    let secondSettled = false;
    void ledger
      .wait({ chat: two, id: 'shared-id', toolName: 'edit_file', signal: new AbortController().signal })
      .then(() => (secondSettled = true));

    // The same id in two chats: answering one must not answer the other.
    ledger.answer(one, 'shared-id', 'approve');
    await expect(first).resolves.toBe('approve');
    await settle();
    expect(secondSettled).toBe(false);
    expect(two.pendingApprovals.size).toBe(1);
  });
});
