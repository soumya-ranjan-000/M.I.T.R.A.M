// Folds the agent's working steps (tool calls, reasoning, attached files) into groups, so the
// transcript reads as the conversation with one line of "what it did" between replies.
import { SUBAGENT_TOOL, type DisplayMessage, type ToolCall } from './protocol';

export type StepMessage = Extract<DisplayMessage, { role: 'tool' | 'thinking' | 'retrieved' }>;

/** A message with its position in the list it came from. */
export interface Indexed<T extends DisplayMessage = DisplayMessage> {
  message: T;
  index: number;
}

export type TranscriptItem = ({ kind: 'message' } & Indexed) | { kind: 'steps'; steps: Indexed<StepMessage>[] };

export type StepsStatus = 'pending' | 'running' | 'error' | 'ok';

export function isStep(m: DisplayMessage): m is StepMessage {
  return m.role === 'tool' || m.role === 'thinking' || m.role === 'retrieved';
}

/**
 * Splits a transcript into messages and runs of steps. A run shorter than `minSize` stays as
 * plain messages: a group around a single card hides nothing and adds a click.
 */
export function groupSteps(messages: DisplayMessage[], minSize = 2): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  let run: Indexed<StepMessage>[] = [];
  const close = () => {
    if (run.length >= minSize) items.push({ kind: 'steps', steps: run });
    else for (const s of run) items.push({ kind: 'message', ...s });
    run = [];
  };
  messages.forEach((message, index) => {
    if (isStep(message)) {
      run.push({ message, index });
    } else {
      close();
      items.push({ kind: 'message', message, index });
    }
  });
  close();
  return items;
}

/** The exit code of a finished run_command call, or null if it did not run to an exit. */
export function commandExit(tool: Pick<ToolCall, 'name' | 'status' | 'output'>): number | null {
  if (tool.name !== 'run_command' || tool.status !== 'ok' || !tool.output) return null;
  const m = /^exit code (\d+)/.exec(tool.output);
  return m ? Number(m[1]) : null;
}

/** A step is waiting for the user: its own approval, or one a sub-agent asked for. */
export function isWaiting(m: StepMessage): boolean {
  return m.role === 'tool' && (m.status === 'pending' || !!m.steps?.some((s) => s.status === 'pending'));
}

/** One status for a group: anything waiting wins, then anything running, then any failure. */
export function stepsStatus(steps: StepMessage[]): StepsStatus {
  const tools = steps.filter((s): s is Extract<StepMessage, { role: 'tool' }> => s.role === 'tool');
  if (steps.some(isWaiting)) return 'pending';
  if (tools.some((t) => t.status === 'running')) return 'running';
  if (tools.some((t) => t.status === 'error' || (commandExit(t) ?? 0) !== 0)) return 'error';
  return 'ok';
}

const READS = new Set(['read_file']);
const SEARCHES = new Set(['list_dir', 'search_files', 'find_files']);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What a group did, in a few words: "Read 3 files, ran 2 commands". */
export function describeSteps(steps: StepMessage[]): string {
  const count = (test: (name: string) => boolean) =>
    steps.filter((s) => s.role === 'tool' && test(s.name)).length;
  const parts: string[] = [];
  const reads = count((n) => READS.has(n));
  const searches = count((n) => SEARCHES.has(n));
  const edits = count((n) => n === 'edit_file');
  const creates = count((n) => n === 'create_file');
  const commands = count((n) => n === 'run_command');
  const diagnostics = count((n) => n === 'get_diagnostics');
  const agents = count((n) => n === SUBAGENT_TOOL);
  const mcp = count((n) => n.startsWith('mcp__'));
  const known = reads + searches + edits + creates + commands + diagnostics + agents + mcp;
  const other = steps.filter((s) => s.role === 'tool').length - known;

  if (reads) parts.push(`read ${plural(reads, 'file')}`);
  if (searches) parts.push(plural(searches, 'search', 'searches'));
  if (edits) parts.push(`edited ${plural(edits, 'file')}`);
  if (creates) parts.push(`created ${plural(creates, 'file')}`);
  if (commands) parts.push(`ran ${plural(commands, 'command')}`);
  if (diagnostics) parts.push('checked problems');
  if (agents) parts.push(plural(agents, 'sub-agent'));
  if (mcp) parts.push(plural(mcp, 'MCP call'));
  if (other) parts.push(plural(other, 'other step'));
  if (parts.length === 0) {
    if (steps.some((s) => s.role === 'thinking')) parts.push('reasoned');
    if (steps.some((s) => s.role === 'retrieved')) parts.push('attached related files');
  }
  const text = parts.join(', ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * The steps a working group keeps on screen while folded: whatever waits for the user or is
 * running, and reasoning that is still streaming. With none of those, the latest step.
 */
export function liveSteps<T extends Indexed<StepMessage>>(steps: T[]): T[] {
  const live = steps.filter(({ message: m }) => isWaiting(m) || (m.role === 'tool' && m.status === 'running'));
  const last = steps[steps.length - 1];
  if (last?.message.role === 'thinking' && !live.includes(last)) live.push(last);
  return live.length ? live : last ? [last] : [];
}

/** Earlier work in a turn, folded to one line: the steps and messages before the agent's latest message. */
export type WorkItem = { kind: 'work'; items: TranscriptItem[] };
export type FoldedItem = TranscriptItem | WorkItem;

/** A line the host adds (paused, trimmed context…), as opposed to something the agent said. */
export function isNotice(m: DisplayMessage): boolean {
  return m.role === 'assistant' && /^_[\s\S]*_$/.test(m.text.trim());
}

/** What the agent said: an assistant message that is not a notice. */
function isReply(item: TranscriptItem): boolean {
  return item.kind === 'message' && item.message.role === 'assistant' && !isNotice(item.message);
}

/** The first message an item shows, for headers and keys. */
export function firstOf(item: FoldedItem): Indexed {
  if (item.kind === 'work') return firstOf(item.items[0]);
  return item.kind === 'steps' ? item.steps[0] : item;
}

/** Every step an item holds, however it is grouped. */
export function stepsOf(item: FoldedItem): StepMessage[] {
  if (item.kind === 'work') return item.items.flatMap(stepsOf);
  if (item.kind === 'steps') return item.steps.map((s) => s.message);
  return isStep(item.message) ? [item.message] : [];
}

/**
 * Folds each turn (what follows one of the user's messages) so it reads as its latest message:
 * everything before the agent's newest message (its earlier messages, tool calls and reasoning)
 * becomes one line that opens on click. While the agent works, that leaves its newest message
 * and what it is doing now; when it is done, its answer and any notice after it. A turn with
 * nothing to fold, or only one thing, is left as it is.
 */
export function foldTurns(items: TranscriptItem[]): FoldedItem[] {
  const out: FoldedItem[] = [];
  let turn: TranscriptItem[] = [];
  const flush = () => {
    if (turn.length === 0) return;
    let tail = -1;
    for (let i = turn.length - 1; i >= 0; i--) {
      if (isReply(turn[i])) {
        tail = i;
        break;
      }
    }
    // No message from the agent yet: keep only the latest item in view.
    if (tail < 0) tail = turn.length - 1;
    const head = turn.slice(0, tail);
    if (head.length >= 2) out.push({ kind: 'work', items: head }, ...turn.slice(tail));
    else out.push(...turn);
    turn = [];
  };
  for (const item of items) {
    if (item.kind === 'message' && item.message.role === 'user') {
      flush();
      out.push(item);
    } else {
      turn.push(item);
    }
  }
  flush();
  return out;
}

/** The folded line's text: what was done, and how many messages it holds. "Read 3 files, ran 2 commands · 2 messages". */
export function describeWork(work: WorkItem): string {
  const steps = stepsOf(work);
  const said = work.items.filter(isReply).length;
  const parts = [steps.some((s) => s.role === 'tool') ? describeSteps(steps) : ''];
  if (said) parts.push(plural(said, 'message'));
  return parts.filter(Boolean).join(' · ') || 'Earlier work';
}
