import type { ApprovalRequest } from '../agent/AgentLoop';
import type { ApprovalDecision, FileAttachment, HostToWebview, ImageAttachment, PauseReason } from '../protocol';
import type { ChatMessage } from '../providers/ModelProvider';
import type { Session } from '../storage/sessions';

/** One thing the user asked for, with everything the run needs to answer it. */
export interface Run {
  text: string;
  includeActive: boolean;
  mentions: string[];
  plan: boolean;
  images: ImageAttachment[];
  files: FileAttachment[];
  /** A resumed run: keep the earlier revert point so the whole task can be undone together. */
  continueTask?: boolean;
  /** Already in the transcript: sent while an earlier run worked, which did not get to read it. */
  shown?: boolean;
}

/** One run that answers several messages, as if they had been sent together. */
export function mergeRuns(runs: Run[]): Run {
  return {
    text: runs.map((r) => r.text).filter(Boolean).join('\n\n'),
    includeActive: runs.some((r) => r.includeActive),
    mentions: [...new Set(runs.flatMap((r) => r.mentions))],
    plan: runs[0].plan,
    images: runs.flatMap((r) => r.images),
    files: runs.flatMap((r) => r.files),
    continueTask: runs[0].continueTask,
    shown: true,
  };
}

/**
 * One chat's runs: everything that has to outlive switching to another chat, so the agent keeps
 * working there. Each chat's runs go one at a time; different chats run side by side.
 */
export interface ChatRun {
  session: Session;
  /** The run in progress, if any. */
  abort?: AbortController;
  /** Settles when the chat's latest run has finished. Runs share the history, so they go one at a time. */
  running: Promise<void>;
  /** Runs waiting for the one before them to stop. */
  queuedRuns: number;
  /** Messages sent while a run was working, for it to read before its next step. */
  steering: { run: Run; content: ChatMessage['content'] }[];
  /** Aborted when a message is added to `steering`, so a long tool call gives way; renewed when they are read. */
  steerSignal: AbortController;
  lastRun?: Run;
  pendingApprovals: Map<string, (d: ApprovalDecision) => void>;
  pendingTools: Map<string, ApprovalRequest>;
  /** Tools the user allowed for the rest of this chat. */
  alwaysAllowed: Set<string>;
  startedAt: number;
  plan: boolean;
  /** Waiting for another chat's run to finish (`mitram.maxConcurrentRuns`). */
  queuedForSlot: boolean;
  /** Files the run in progress wrote, so another chat's edit to one of them comes with a warning. */
  touched: Set<string>;
  usage?: Extract<HostToWebview, { type: 'usage' }>;
  /** How the last run ended, shown again when the chat is opened. Cleared when the next run starts. */
  ended?: { kind: 'done' } | { kind: 'paused'; reason: PauseReason; steps: number } | { kind: 'error'; message: string; needsSetup: boolean };
  /** It ended while another chat was on screen and has not been opened since. */
  unread: boolean;
  /** The chat was deleted: its run must not save it back. */
  deleted: boolean;
}

export function newChatRun(session: Session): ChatRun {
  return {
    session,
    running: Promise.resolve(),
    queuedRuns: 0,
    steering: [],
    steerSignal: new AbortController(),
    pendingApprovals: new Map(),
    pendingTools: new Map(),
    alwaysAllowed: new Set(),
    startedAt: 0,
    plan: false,
    queuedForSlot: false,
    touched: new Set(),
    unread: false,
    deleted: false,
  };
}
