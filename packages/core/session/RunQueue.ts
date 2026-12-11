import type { ChatMessage } from '../providers/ModelProvider';
import type { ApprovalDecision } from '../protocol';
import type { Session } from '../storage/sessions';
import { ChatRun, Run, mergeRuns } from './runState';

/** How long a new run waits for the one before it to stop before going ahead regardless. */
export const STOP_WAIT_MS = 5000;

export interface RunQueueDeps {
  /** Do one run, start to finish. */
  run: (session: Session, run: Run, isRetry: boolean) => Promise<void>;
  /** The run state of a chat, created if this is its first run. */
  chatRun: (session: Session) => ChatRun;
  /** Answer whatever a run was waiting on, so it stops waiting. */
  resolvePending: (chat: ChatRun, decision: ApprovalDecision) => void;
  /** The number of messages waiting for a run changed. */
  onSteering: (chat: ChatRun) => void;
  /** Overridable so tests do not have to wait for real time to pass. */
  stopWaitMs?: number;
}

/**
 * The order runs happen in, within one chat.
 *
 * Runs of a chat share its history, so they go one at a time; different chats run side by side.
 * What makes this subtle is that a message sent mid-run has three possible homes, and the right
 * one depends on a race:
 *
 *   - the run in progress, if it can still read it ("steering");
 *   - a run of its own, once the one in progress has stopped;
 *   - straight into the history, if a newer run is already waiting to start, so that run reads it
 *     in the order it was sent.
 *
 * Getting this wrong loses a message or shows it out of order, which is why it is all here rather
 * than spread through the host.
 */
export class RunQueue {
  constructor(private readonly deps: RunQueueDeps) {}

  /**
   * Starts a run once the one before it has stopped.
   *
   * A message sent mid-run interrupts it, and the interrupted run must record its tool results
   * before the new message is added after them. If it will not stop, this goes ahead anyway after
   * {@link STOP_WAIT_MS} rather than leaving the user with a chat that ignores them.
   */
  async start(session: Session, run: Run, isRetry: boolean): Promise<void> {
    const chat = this.deps.chatRun(session);
    chat.abort?.abort();
    this.deps.resolvePending(chat, 'reject');
    const previous = chat.running;
    // Counted before anything is awaited, so a run already waiting is visible to the one in
    // progress: that is how it knows to leave the UI alone and let this one take over.
    chat.queuedRuns++;
    const current = (async () => {
      try {
        await Promise.race([previous, new Promise((resolve) => setTimeout(resolve, this.deps.stopWaitMs ?? STOP_WAIT_MS))]);
      } finally {
        chat.queuedRuns--;
      }
      // Messages sent too late for a run to read them start the one after it.
      for (let next: Run | undefined = run, retry = isRetry; next; next = this.takeLeftover(chat), retry = false) {
        await this.deps.run(session, next, retry);
      }
    })();
    // The chain must survive a failed run, but the caller still hears about it.
    chat.running = current.catch(() => undefined);
    await current;
  }

  /** True once a newer run of the same chat has taken over, or is waiting to: this one must leave the UI to it. */
  handedOver(chat: ChatRun, abort: AbortController): boolean {
    return chat.abort !== abort || chat.queuedRuns > 0;
  }

  /** A message sent while a run works on this chat goes to that run, unless it switches plan mode. */
  canSteer(chat: ChatRun, run: Run): boolean {
    return !!chat.abort && !chat.abort.signal.aborted && chat.queuedRuns === 0 && run.plan === chat.plan;
  }

  /**
   * Hands a message to the run in progress, if it is still the one that was asked.
   *
   * Preparing a message reads files, so the run can end while that happens. Returns false if it
   * did, and the caller starts a run of its own instead; the alternative is a message that is
   * silently dropped.
   */
  addSteering(chat: ChatRun, active: AbortController | undefined, run: Run, content: ChatMessage['content']): boolean {
    if (chat.abort !== active || active?.signal.aborted) return false;
    chat.steering.push({ run, content });
    // A command or wait in progress gives way, so the agent reads this now, not when it ends.
    chat.steerSignal.abort();
    this.deps.onSteering(chat);
    return true;
  }

  /** Removes and returns the messages waiting for the chat's run. */
  takeSteering(chat: ChatRun): { run: Run; content: ChatMessage['content'] }[] {
    const taken = chat.steering;
    // Renewed even when nothing is waiting: the signal is aborted once and would otherwise stay
    // aborted, cutting the next tool call short the moment it starts.
    if (chat.steerSignal.signal.aborted) chat.steerSignal = new AbortController();
    if (taken.length === 0) return [];
    chat.steering = [];
    this.deps.onSteering(chat);
    return taken;
  }

  /** The run for messages a finished run did not read, if they should get one of their own. */
  takeLeftover(chat: ChatRun): Run | undefined {
    const left = this.takeSteering(chat);
    if (left.length === 0) return undefined;
    if (chat.queuedRuns > 0) {
      // A newer message is about to run: these go in first, so it reads everything in order.
      for (const s of left) chat.session.history.push({ role: 'user', content: s.content });
      return undefined;
    }
    return mergeRuns(left.map((s) => s.run));
  }
}
