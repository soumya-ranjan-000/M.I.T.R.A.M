import { useEffect, useMemo, useReducer, useState } from 'react';
import type { DisplayMessage, HostToWebview } from '@mitram/core/protocol';
import {
  applyChatAction,
  initialChatState,
  isTranscriptEvent,
  type ChatState,
} from '@mitram/core/protocol/chatState';
import { createBatcher } from './batcher';
import { useHostMessage, usePost } from './TransportContext';

interface Options {
  /**
   * A different chat has been loaded.
   *
   * The reducer cannot do this part: following the transcript to the bottom is a scroll position,
   * which only the component holding the element knows about.
   */
  onLoad?: () => void;
}

export interface ChatSession {
  state: ChatState;
  /** Sends a message and shows it at once, without waiting for the host to echo it back. */
  send(message: DisplayMessage, plan: boolean, post: () => void): void;
  /** Picks a run back up ("Continue", "Retry"), optionally showing a message for it. */
  resume(message: DisplayMessage | undefined, post: () => void): void;
  /** "Keep planning": puts the plan bar away without starting anything. */
  dismissPlan(): void;
  /** Closes the diff panel. */
  closeDiff(): void;
}

/**
 * The chat's state, driven by what the host sends.
 *
 * The decisions all live in `core/protocol/chatState`, which is plain data in and plain data out.
 * What is left here is the three things that are genuinely React: holding the state, subscribing
 * for as long as the view is mounted, and batching bursts into one render.
 */
export function useChatSession({ onLoad }: Options = {}): ChatSession {
  const [state, dispatch] = useReducer(applyChatAction, undefined, initialChatState);
  const post = usePost();

  // Transcript events are applied once per frame, in order, instead of once each: a fast stream
  // or a burst of tool updates then costs one render, not dozens.
  const [transcript] = useState(() => createBatcher<HostToWebview>((events) => dispatch({ kind: 'events', events })));

  // Declared before the 'ready' effect below so the subscription is in place first: effects run
  // in the order they are written, and a reply to 'ready' must not arrive before we listen.
  useHostMessage((event) => {
    if (isTranscriptEvent(event)) {
      transcript.add(event);
      return;
    }
    // Whatever is queued belongs *before* this event: a run that has ended must not have text
    // arrive after its "finished" state, and a transcript being replaced must not inherit the
    // old one's events.
    if (event.type === 'loadMessages') {
      transcript.discard();
      onLoad?.();
    } else {
      transcript.flush();
    }
    dispatch({ kind: 'host', event });
  });

  useEffect(() => {
    post({ type: 'ready' });
    // Anything still queued describes a view that is going away.
    return () => transcript.discard();
  }, [post, transcript]);

  return useMemo(
    () => ({
      state,
      send(message, plan, send) {
        dispatch({ kind: 'sent', message, plan, now: Date.now() });
        send();
      },
      resume(message, send) {
        dispatch({ kind: 'resumed', message, now: Date.now() });
        send();
      },
      dismissPlan() {
        dispatch({ kind: 'dismissPlan' });
      },
      closeDiff() {
        dispatch({ kind: 'closeDiff' });
      },
    }),
    [state],
  );
}
