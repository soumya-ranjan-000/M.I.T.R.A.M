import type { ProcessView } from '../protocol';
import type { ProcessInfo } from '../tools/processes';

/**
 * What to show in the process panel.
 *
 * Processes outlive the chat that started them, so each one says which chat that was and whether
 * it was the one on screen. Without that, a command left running by another chat looks like one
 * the user started here, and stopping it looks safe when it is not.
 */
export function buildProcessList(
  processes: readonly ProcessInfo[],
  current: { id: string; title: string },
  titleOf: (owner: string) => string | undefined,
): ProcessView[] {
  return processes.map((p) => ({
    id: p.id,
    command: p.command,
    status: p.status,
    exitCode: p.exitCode,
    startedAt: p.startedAt,
    endedAt: p.endedAt,
    // The chat on screen may not be saved yet, so it has a title here but none in the store.
    // Anything else with no title has been deleted while its process ran on; say so rather than
    // showing a blank.
    chat: titleOf(p.owner) ?? (p.owner === current.id ? current.title : 'a deleted chat'),
    mine: p.owner === current.id,
  }));
}
