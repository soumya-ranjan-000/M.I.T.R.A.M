import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatSessions, type ChatSessionsDeps } from '@mitram/core/session/ChatSessions';
import { newChatRun } from '@mitram/core/session/runState';
import { SessionStore, newSession, type Session } from '@mitram/core/storage/sessions';
import type { ApprovalDecision } from '@mitram/core/protocol';

/**
 * Which chat is open, which exist, and which are working.
 *
 * The real `SessionStore` is used on a temp directory: it is plain Node, and the rules here are
 * about what survives a reload, so a fake store would test the fake.
 */
let dir: string;
let store: SessionStore;

interface Harness {
  sessions: ChatSessions;
  store: SessionStore;
  shown: number;
  sessionsPosted: number;
  tasksPosted: number;
  stopped: string[];
  resolved: { id: string; decision: ApprovalDecision }[];
  errors: string[];
  logs: string[];
  pruned: string[][];
  removed: string[];
}

function harness(over: Partial<ChatSessionsDeps> = {}): Harness {
  const h = {
    store,
    shown: 0,
    sessionsPosted: 0,
    tasksPosted: 0,
    stopped: [] as string[],
    resolved: [] as { id: string; decision: ApprovalDecision }[],
    errors: [] as string[],
    logs: [] as string[],
    pruned: [] as string[][],
    removed: [] as string[],
  };
  const sessions = new ChatSessions({
    store,
    chatChanges: {
      remove: async (id) => void h.removed.push(id),
      prune: async (ids) => void h.pruned.push(ids),
    },
    stopProcesses: (id) => void h.stopped.push(id),
    log: (m) => void h.logs.push(m),
    logError: (m) => void h.errors.push(m),
    onShow: () => void h.shown++,
    onSessions: () => void h.sessionsPosted++,
    onTasks: () => void h.tasksPosted++,
    resolvePending: (chat, decision) => void h.resolved.push({ id: chat.session.id, decision }),
    progressSaveMs: 0,
    ...over,
  });
  // Object.assign, not a spread: a spread would copy the counters by value, so the callbacks
  // would keep incrementing the inner object while the returned one stayed at zero.
  return Object.assign(h, { sessions });
}

/** A saved chat, as one that has been used would look. */
async function saved(title: string, extra: Partial<Session> = {}): Promise<Session> {
  const session = { ...newSession(), title, ...extra };
  await store.save(session);
  return session;
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mitram-sessions-'));
  store = new SessionStore(dir);
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('ChatSessions: opening the window', () => {
  it('opens the chat the user was last in', async () => {
    const chat = await saved('earlier work');
    const fresh = new SessionStore(dir);
    store = fresh;
    const { sessions } = harness();
    await sessions.load();
    expect(sessions.session.id).toBe(chat.id);
  });

  it('reads the saved chats once, however often it is asked', async () => {
    await saved('one');
    store = new SessionStore(dir);
    const spy = vi.spyOn(store, 'load');
    const { sessions } = harness();
    await Promise.all([sessions.load(), sessions.load(), sessions.load()]);
    await sessions.load();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('does not pull the user back when they opened another chat while it loaded', async () => {
    // The view can be shown and clicked before the file has been read.
    const stored = await saved('stored');
    store = new SessionStore(dir);
    const { sessions } = harness();
    const loading = sessions.load();
    await sessions.newChat();
    const openedByUser = sessions.session.id;
    await loading;
    expect(sessions.session.id).toBe(openedByUser);
    expect(sessions.session.id).not.toBe(stored.id);
  });

  it('forgets content kept for chats that no longer exist', async () => {
    const live = await saved('live');
    store = new SessionStore(dir);
    const h = harness();
    await h.sessions.load();
    expect(h.pruned).toEqual([[live.id]]);
  });

  it('starts on an empty chat when nothing has been saved', async () => {
    const { sessions } = harness();
    await sessions.load();
    expect(sessions.session.history).toEqual([]);
    expect(store.get(sessions.session.id)).toBeUndefined();
  });
});

describe('ChatSessions: a run cut off by a reload', () => {
  it('stops it spinning and offers to continue', async () => {
    await saved('was working', { running: true });
    store = new SessionStore(dir);
    const h = harness();
    await h.sessions.load();

    const [session] = store.list();
    expect(session.running).toBe(false);
    const chat = h.sessions.runs.get(session.id);
    expect(chat?.ended).toEqual({ kind: 'paused', reason: 'interrupted', steps: 0 });
    expect(chat?.unread).toBe(true);
    expect(h.logs.join(' ')).toContain('interrupted');
  });

  it('leaves chats that were not running alone', async () => {
    await saved('idle');
    store = new SessionStore(dir);
    const h = harness();
    await h.sessions.load();
    expect(h.sessions.runs.size).toBe(0);
  });
});

describe('ChatSessions: moving between chats', () => {
  it('shows a new chat before waiting for anything to be written', async () => {
    // A slow or failing save must not keep the new chat from opening.
    let release = () => {};
    const blocked = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(store, 'setActive').mockImplementation(() => blocked);
    const h = harness();

    const pending = h.sessions.newChat();
    expect(h.shown).toBe(1);
    release();
    await pending;
  });

  it('reports a failed save instead of throwing at the user', async () => {
    vi.spyOn(store, 'setActive').mockRejectedValue(new Error('disk full'));
    const h = harness();
    await expect(h.sessions.newChat()).resolves.toBeUndefined();
    expect(h.errors.join(' ')).toContain('disk full');
  });

  it('prefers the live copy of a chat still working in the background', async () => {
    // The stored copy can be older than what the run has produced since.
    const stored = await saved('working');
    const h = harness();
    await h.sessions.load();
    const live = { ...stored, title: 'newer, still in memory' };
    h.sessions.runs.set(stored.id, newChatRun(live));

    await h.sessions.switchTo(stored.id);
    expect(h.sessions.session).toBe(live);
  });

  it('falls back to the stored copy for a chat that is not running', async () => {
    const stored = await saved('idle');
    const h = harness();
    await h.sessions.load();
    await h.sessions.switchTo(stored.id);
    expect(h.sessions.session.id).toBe(stored.id);
  });

  it('ignores a chat that is not there', async () => {
    const h = harness();
    await h.sessions.load();
    const before = h.sessions.session;
    await h.sessions.switchTo('no-such-chat');
    expect(h.sessions.session).toBe(before);
    expect(h.shown).toBe(0);
  });
});

describe('ChatSessions: deleting', () => {
  it('stops the run before it can save the chat back', async () => {
    const session = await saved('doomed');
    const h = harness();
    await h.sessions.load();
    const chat = h.sessions.chatRun(session);
    chat.abort = new AbortController();

    await h.sessions.delete(session.id);

    // Marked before the abort, so the run sees it on the way out and does not re-save.
    expect(chat.deleted).toBe(true);
    expect(chat.abort.signal.aborted).toBe(true);
    expect(h.sessions.runs.has(session.id)).toBe(false);
    expect(store.get(session.id)).toBeUndefined();
  });

  it('answers whatever the run was waiting on, so it does not hang', async () => {
    const session = await saved('asking');
    const h = harness();
    await h.sessions.load();
    h.sessions.chatRun(session);
    await h.sessions.delete(session.id);
    expect(h.resolved).toEqual([{ id: session.id, decision: 'reject' }]);
  });

  it('takes its dev servers and kept content with it', async () => {
    const session = await saved('with processes');
    const h = harness();
    await h.sessions.load();
    await h.sessions.delete(session.id);
    expect(h.stopped).toEqual([session.id]);
    expect(h.removed).toEqual([session.id]);
  });

  it('opens an empty chat when the one on screen is deleted', async () => {
    const session = await saved('on screen');
    store = new SessionStore(dir);
    const h = harness();
    await h.sessions.load();
    expect(h.sessions.session.id).toBe(session.id);

    await h.sessions.delete(session.id);
    expect(h.sessions.session.id).not.toBe(session.id);
    expect(h.sessions.session.history).toEqual([]);
  });

  it('stays where it is when another chat is deleted', async () => {
    // Saved first, so the second one is the chat that opens: this deletes the other one.
    const other = await saved('other');
    await saved('on screen');
    store = new SessionStore(dir);
    const h = harness();
    await h.sessions.load();
    const before = h.sessions.session;
    expect(before.id).not.toBe(other.id);

    await h.sessions.delete(other.id);
    expect(h.sessions.session).toBe(before);
    // The list and the task cards both need refreshing.
    expect(h.sessionsPosted).toBe(1);
    expect(h.tasksPosted).toBe(1);
  });

  it('copes with deleting a chat that never ran', async () => {
    const session = await saved('never ran');
    const h = harness();
    await h.sessions.load();
    await expect(h.sessions.delete(session.id)).resolves.toBeUndefined();
    expect(h.resolved).toEqual([]);
  });
});

describe('ChatSessions: the chat list', () => {
  it('selects nothing while the open chat has never been saved', async () => {
    const h = harness();
    await h.sessions.load();
    expect(h.sessions.listView().activeId).toBeNull();
  });

  it('selects the open chat once it exists', async () => {
    const session = await saved('saved');
    store = new SessionStore(dir);
    const h = harness();
    await h.sessions.load();
    const view = h.sessions.listView();
    expect(view.activeId).toBe(session.id);
    expect(view.list.map((s) => s.title)).toEqual(['saved']);
  });
});

describe('ChatSessions: saving while a run works', () => {
  it('saves once for a burst of events', async () => {
    vi.useFakeTimers();
    try {
      const session = await saved('working');
      const h = harness({ progressSaveMs: 5000 });
      const chat = h.sessions.chatRun(session);
      chat.abort = new AbortController();
      const spy = vi.spyOn(store, 'save').mockResolvedValue();

      for (let i = 0; i < 20; i++) h.sessions.saveProgress(chat);
      vi.advanceTimersByTime(5000);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not save a chat deleted while the save was waiting', async () => {
    vi.useFakeTimers();
    try {
      const session = await saved('doomed');
      const h = harness({ progressSaveMs: 5000 });
      const chat = h.sessions.chatRun(session);
      chat.abort = new AbortController();
      const spy = vi.spyOn(store, 'save').mockResolvedValue();

      h.sessions.saveProgress(chat);
      chat.deleted = true;
      vi.advanceTimersByTime(5000);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not save a run that has since finished', async () => {
    vi.useFakeTimers();
    try {
      const session = await saved('finished');
      const h = harness({ progressSaveMs: 5000 });
      const chat = h.sessions.chatRun(session);
      chat.abort = new AbortController();
      const spy = vi.spyOn(store, 'save').mockResolvedValue();

      h.sessions.saveProgress(chat);
      chat.abort = undefined;
      vi.advanceTimersByTime(5000);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('can be cancelled when the run is saved for good', async () => {
    vi.useFakeTimers();
    try {
      const session = await saved('ending');
      const h = harness({ progressSaveMs: 5000 });
      const chat = h.sessions.chatRun(session);
      chat.abort = new AbortController();
      const spy = vi.spyOn(store, 'save').mockResolvedValue();

      h.sessions.saveProgress(chat);
      h.sessions.cancelProgressSave(session.id);
      vi.advanceTimersByTime(5000);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('can schedule again after one has fired', async () => {
    vi.useFakeTimers();
    try {
      const session = await saved('long run');
      const h = harness({ progressSaveMs: 5000 });
      const chat = h.sessions.chatRun(session);
      chat.abort = new AbortController();
      const spy = vi.spyOn(store, 'save').mockResolvedValue();

      h.sessions.saveProgress(chat);
      vi.advanceTimersByTime(5000);
      h.sessions.saveProgress(chat);
      vi.advanceTimersByTime(5000);
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('marks a chat working out of sight as not the one to reopen', async () => {
    vi.useFakeTimers();
    try {
      const background = await saved('background');
      const h = harness({ progressSaveMs: 5000 });
      await h.sessions.load();
      await h.sessions.newChat();
      const chat = h.sessions.chatRun(background);
      chat.abort = new AbortController();
      const spy = vi.spyOn(store, 'save').mockResolvedValue();

      h.sessions.saveProgress(chat);
      vi.advanceTimersByTime(5000);
      // activate=false: it is not on screen, so it must not become the chat that opens next time.
      expect(spy).toHaveBeenCalledWith(background, false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('ChatSessions: run state', () => {
  it('gives a chat the same run state each time', async () => {
    const session = await saved('one');
    const h = harness();
    expect(h.sessions.chatRun(session)).toBe(h.sessions.chatRun(session));
  });

  it('reports the run of the chat on screen', async () => {
    const session = await saved('on screen');
    store = new SessionStore(dir);
    const h = harness();
    await h.sessions.load();
    expect(h.sessions.activeRun()).toBeUndefined();
    const chat = h.sessions.chatRun(h.sessions.session);
    expect(h.sessions.activeRun()).toBe(chat);
    expect(session.id).toBe(h.sessions.session.id);
  });
});
