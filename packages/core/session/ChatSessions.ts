import { settleInterrupted } from '../protocol/displayReducer';
import { describeError } from '../providers/ModelProvider';
import { Session, SessionStore, newSession } from '../storage/sessions';
import { ChatRun, newChatRun } from './runState';
import type { ApprovalDecision } from '../protocol';

/** How often a working chat is saved, so a crash or reload loses at most this much of the transcript. */
export const PROGRESS_SAVE_MS = 5000;

export interface ChatSessionsDeps {
  store: SessionStore;
  /** Earlier file content, kept per chat so a whole chat can be reverted. */
  chatChanges: { remove(sessionId: string): Promise<void>; prune(liveIds: string[]): Promise<void> };
  /** Stop a deleted chat's dev servers and watchers. */
  stopProcesses: (sessionId: string) => void;
  log: (message: string) => void;
  logError: (message: string) => void;
  /** Send the UI everything about the chat now on screen. */
  onShow: () => void;
  /** The list of chats changed. */
  onSessions: () => void;
  /** What chats are doing out of sight changed. */
  onTasks: () => void;
  /** Answer a deleted chat's outstanding approval requests, so its run stops waiting. */
  resolvePending: (chat: ChatRun, decision: ApprovalDecision) => void;
  /** Overridable so tests do not have to wait for real time to pass. */
  progressSaveMs?: number;
}

/**
 * Which chat is open, which chats exist, and which are working.
 *
 * A run belongs to a chat, not to the screen: switching away leaves it working, and its transcript
 * keeps filling in. That is why the live `ChatRun` for a chat outranks the stored copy, and why
 * deleting a chat has to stop its run before the run can save it back.
 */
export class ChatSessions {
  /** The chat on screen. */
  private current: Session = newSession();
  /** Run state per chat, for every chat that has ever run in this window. */
  readonly runs = new Map<string, ChatRun>();
  /** Set once the saved chats have been read, so opening the view again does not reload them. */
  private loaded?: Promise<void>;
  /** The user opened a chat before the saved ones loaded: loading must not switch back. */
  private navigated = false;
  /** Pending saves of working chats, by session id. */
  private readonly progressSaves = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly deps: ChatSessionsDeps) {}

  get session(): Session {
    return this.current;
  }

  /**
   * Read the saved chats, once.
   *
   * The host calls this every time the view is shown; only the first call does the work, and the
   * rest wait for it. Awaiting it is what makes "open the chat the user was last in" reliable.
   */
  async load(): Promise<void> {
    this.loaded ??= this.deps.store.load().then(() => {
      this.recoverInterrupted();
      const active = this.deps.store.activeId ? this.deps.store.get(this.deps.store.activeId) : undefined;
      // Unless the user already opened another chat (or a new one) while this loaded.
      if (active && !this.navigated) this.current = active;
      // Earlier content kept for chats that have since been deleted or dropped from the list.
      void this.deps.chatChanges.prune(this.deps.store.list().map((s) => s.id));
    });
    await this.loaded;
  }

  /**
   * Chats whose run was cut off by the window closing or reloading: their cards stop spinning, and
   * they offer Continue. The history needs no repair here; the next run repairs unanswered calls.
   */
  private recoverInterrupted(): void {
    for (const session of this.deps.store.list()) {
      if (!session.running) continue;
      session.running = false;
      session.display = settleInterrupted(session.display);
      const chat = this.chatRun(session);
      chat.ended = { kind: 'paused', reason: 'interrupted', steps: 0 };
      chat.unread = true;
      this.deps.log(`chat ${session.id}: its last run was interrupted by a reload`);
      void this.deps.store.save(session, false).catch(() => undefined);
    }
  }

  /** Opens an empty chat. A run in the chat being left keeps going. */
  async newChat(): Promise<void> {
    this.navigated = true;
    this.current = newSession();
    // The screen first: the save waits behind any other chat's save, and may fail, and neither
    // may keep the new chat from opening.
    this.deps.onShow();
    await this.persistActive(null);
  }

  /** Shows another chat. A run in the chat being left keeps going. */
  async switchTo(id: string): Promise<void> {
    const target = this.deps.store.get(id);
    if (!target) return;
    this.navigated = true;
    // A chat working in the background holds the live copy; the stored one can be older.
    this.current = this.runs.get(id)?.session ?? target;
    this.deps.onShow();
    await this.persistActive(id);
  }

  async delete(id: string): Promise<void> {
    const chat = this.runs.get(id);
    if (chat) {
      // Marked before the run is stopped, so it cannot save the chat back on its way out.
      chat.deleted = true;
      chat.abort?.abort();
      this.deps.resolvePending(chat, 'reject');
      this.runs.delete(id);
    }
    // Its dev servers and watchers go with it.
    this.deps.stopProcesses(id);
    await this.deps.store.delete(id);
    void this.deps.chatChanges.remove(id);
    if (this.current.id === id) {
      await this.newChat();
    } else {
      this.deps.onSessions();
      this.deps.onTasks();
    }
  }

  /** Remembers which chat to open next time. Failing to is not worth interrupting the user for. */
  private async persistActive(id: string | null): Promise<void> {
    try {
      await this.deps.store.setActive(id);
    } catch (error) {
      this.deps.logError(`could not save the active chat: ${describeError(error)}`);
    }
  }

  /** The run state of a chat, created the first time it is needed. */
  chatRun(session: Session): ChatRun {
    let chat = this.runs.get(session.id);
    if (!chat) {
      chat = newChatRun(session);
      this.runs.set(session.id, chat);
    }
    return chat;
  }

  /** The chat on screen, when it has run in this window. */
  activeRun(): ChatRun | undefined {
    return this.runs.get(this.current.id);
  }

  /** True while this chat is the one on screen. */
  isOnScreen(session: Session): boolean {
    return session === this.current;
  }

  /** The chat list as the UI shows it, and which entry is selected. */
  listView(): { list: { id: string; title: string; updatedAt: number }[]; activeId: string | null } {
    return {
      list: this.deps.store.list().map(({ id, title, updatedAt }) => ({ id, title, updatedAt })),
      // A chat that has never been saved is not in the list, so nothing is selected.
      activeId: this.deps.store.get(this.current.id) ? this.current.id : null,
    };
  }

  /**
   * Saves a working chat soon, at most every {@link PROGRESS_SAVE_MS}, so closing or reloading the
   * window mid-run keeps what it has done so far (and the chat can be continued after).
   */
  saveProgress(chat: ChatRun): void {
    const { session } = chat;
    if (this.progressSaves.has(session.id)) return;
    this.progressSaves.set(
      session.id,
      setTimeout(() => {
        this.progressSaves.delete(session.id);
        // Re-checked here, not when scheduled: the run may have ended or the chat been deleted.
        if (chat.deleted || !chat.abort) return;
        this.deps.store
          .save(session, this.isOnScreen(session))
          .catch((error) => this.deps.logError(`could not save progress: ${describeError(error)}`));
      }, this.deps.progressSaveMs ?? PROGRESS_SAVE_MS),
    );
  }

  /** Drops a pending progress save, for when the run has just been saved for good. */
  cancelProgressSave(sessionId: string): void {
    clearTimeout(this.progressSaves.get(sessionId));
    this.progressSaves.delete(sessionId);
  }
}
