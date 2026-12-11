import { applyHostEvent } from '../protocol/displayReducer';
import type { HostToWebview } from '../protocol';
import type { Session } from '../storage/sessions';

/** How long streamed text is gathered before it is sent to the UI. Short enough to read as live. */
export const DELTA_FLUSH_MS = 40;

type DeltaEvent = Extract<HostToWebview, { type: 'streamDelta' | 'thinkingDelta' }>;

export interface DeltaBatcherDeps {
  /** Send an event to the UI. Called only for the chat the user is looking at. */
  send: (event: HostToWebview) => void;
  /** Whether this chat's transcript is the one on screen. */
  isOnScreen: (session: Session) => boolean;
  /** Overridable so tests do not have to wait for real time to pass. */
  flushMs?: number;
}

/**
 * Joins streamed text before it reaches the UI.
 *
 * Text arrives a few words at a time, often dozens of times a second. Each piece used to cost a
 * message to the UI, a re-render and a copy of the transcript, so pieces of the same kind are
 * gathered and sent every {@link DELTA_FLUSH_MS} instead.
 *
 * Two things hold whatever the host is: the transcript is always updated, even for a chat working
 * out of sight, and only the chat on screen is sent anything.
 */
export class DeltaBatcher {
  private pending?: { session: Session; type: DeltaEvent['type']; text: string; at?: number };
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly deps: DeltaBatcherDeps) {}

  /** Add a piece of streamed text. Pieces of a different kind, or for another chat, are sent first. */
  queue(session: Session, event: DeltaEvent): void {
    const pending = this.pending;
    if (pending && (pending.session !== session || pending.type !== event.type)) this.flush();
    const at = event.type === 'thinkingDelta' ? event.at : undefined;
    if (this.pending) {
      this.pending.text += event.text;
      // A piece without a timestamp must not erase the one the run started with.
      this.pending.at = at ?? this.pending.at;
    } else {
      this.pending = { session, type: event.type, text: event.text, at };
    }
    this.timer ??= setTimeout(() => this.flush(), this.deps.flushMs ?? DELTA_FLUSH_MS);
  }

  /**
   * Send whatever is waiting, now.
   *
   * Call before any other message so the order events happened in survives: text gathered a
   * moment ago must not arrive after the tool call that followed it.
   */
  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const pending = this.pending;
    if (!pending) return;
    this.pending = undefined;
    const event: HostToWebview =
      pending.type === 'thinkingDelta' ? { type: 'thinkingDelta', text: pending.text, at: pending.at } : { type: 'streamDelta', text: pending.text };
    // The transcript is kept for every chat; only the one on screen is sent anything.
    pending.session.display = applyHostEvent(pending.session.display, event);
    if (this.deps.isOnScreen(pending.session)) this.deps.send(event);
  }
}
