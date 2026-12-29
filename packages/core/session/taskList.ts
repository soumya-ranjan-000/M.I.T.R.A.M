import type { TaskView } from '../protocol';
import { describeActivity } from '../protocol/activity';
import type { ChatRun } from './runState';

/** Why a run has not started yet. Shown both in the task list and as the chat's own status. */
export const SLOT_NOTE = 'Waiting for another chat to finish…';

/**
 * What to show in the task list: the other chats, and what each is doing.
 *
 * The chat on screen is never listed — it is already in front of the user, and showing it twice
 * reads as a second, parallel run. A deleted chat is dropped even if its run is still winding
 * down, because there is nothing left to open.
 *
 * A finished chat appears only while it is unread. That is what makes the list drain as the user
 * looks at each result, rather than growing for the rest of the session.
 */
export function buildTaskList(runs: Iterable<ChatRun>, current: { id: string }): TaskView[] {
  const tasks: TaskView[] = [];
  for (const chat of runs) {
    if (chat.session.id === current.id || chat.deleted) continue;
    const { session, ended } = chat;
    const base = { id: session.id, title: session.title, since: chat.startedAt };

    // A live run is reported from what it is doing now; `ended` describes the last one, and
    // would be stale.
    if (chat.abort) {
      if (chat.queuedForSlot) {
        tasks.push({ ...base, status: 'queued', label: SLOT_NOTE });
      } else {
        const activity = describeActivity(session.display);
        tasks.push({ ...base, status: activity.waitingForUser ? 'waiting' : 'working', label: activity.label });
      }
    } else if (chat.unread && ended) {
      if (ended.kind === 'error') tasks.push({ ...base, status: 'error', label: ended.message });
      else if (ended.kind === 'paused') tasks.push({ ...base, status: 'paused', label: 'Paused: open the chat to continue' });
      else tasks.push({ ...base, status: 'done', label: chat.plan ? 'Plan ready' : 'Finished' });
    }
  }
  return tasks;
}
