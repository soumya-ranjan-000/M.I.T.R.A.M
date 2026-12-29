// Everything the chat view knows, and how each host event changes it.
//
// This used to be a 120-line switch over `setX` calls inside App.tsx, which meant it could only
// run inside a mounted React component in a browser — so none of it was tested. It is a reducer
// here: plain data in, plain data out. The VS Code webview is one caller; a desktop or mobile
// client reusing the same protocol is meant to be another.
//
// What is deliberately *not* here: anything the view owns rather than the conversation — plan
// mode, whether the MCP panel is open, which process is on screen, scroll position. Those are
// view state, they never come from the host, and putting them here would mean a mobile client
// inherited a VS Code panel's open/closed flag.

import type {
  Board,
  Capabilities,
  ChangedFileView,
  DiffPanelView,
  DisplayMessage,
  HostToWebview,
  McpPresetView,
  McpServerView,
  PauseReason,
  ProcessView,
  SessionSummary,
  TaskView,
} from './index';
import { MAX_LIVE_OUTPUT_CHARS, applyHostEvent } from './displayReducer';
import { emptyBoard } from '../agent/board';

export interface ErrorState {
  message: string;
  needsSetup: boolean;
}

/** Why a run stopped short, and how far it got. */
export interface Budget {
  reason: PauseReason;
  steps: number;
}

/** The MCP panel's data, as last sent by the host. */
export interface McpState {
  servers: McpServerView[];
  presets: McpPresetView[];
  problems: string[];
}

/** Token counts for the run just finished. */
export interface Usage {
  contextTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  contextWindow: number;
}

/** The live output of one background process. */
export interface ProcessLog {
  id: string;
  text: string;
}

export interface ChatState {
  messages: DisplayMessage[];
  sessions: SessionSummary[];
  activeId: string | null;
  busy: boolean;
  /** When the current run started, for the elapsed clock. */
  busySince: number;
  error: ErrorState | null;
  activeFile: string | null;
  hasSelection: boolean;
  hasWorkspace: boolean;
  /**
   * The folder being worked in and the branch it is on, for any view that names where work is
   * happening. Both null until the host says, and when there is no folder open.
   *
   * Separate from `hasWorkspace`, which an editor updates on every cursor move: this costs a
   * `git` process and arrives on its own schedule.
   */
  workspace: { name: string | null; branch: string | null };
  /** Files the last turn changed. */
  changedFiles: string[];
  /** Files this whole chat changed. */
  chatChanges: ChangedFileView[];
  usage: Usage | null;
  planReady: boolean;
  model: string;
  board: Board;
  budget: Budget | null;
  mcp: McpState | null;
  statusNote: string;
  collapseSteps: boolean;
  agenticMode: boolean;
  autoApproveAll: boolean;
  /** Other chats working, or finished, out of sight. */
  tasks: TaskView[];
  processes: ProcessView[];
  processLog: ProcessLog;
  /** Messages sent mid-run that the agent has not read yet. */
  steering: number;
  /**
   * Whether the run in progress was started in plan mode.
   *
   * Not view state, despite the name's similarity to the composer's plan toggle: this is a fact
   * about the *run*, which is why it survives the user toggling the composer mid-run. It is what
   * decides whether the run ending offers a plan to execute.
   */
  planTurn: boolean;
  /**
   * What the host can do, so the UI offers nothing that would not work.
   *
   * Starts empty, which means "nothing editor-specific", and the host opts in at `ready`. The
   * opposite default would give every new host a set of dead buttons until it said otherwise,
   * which is the failure this is here to prevent.
   */
  capabilities: Capabilities;
  /** The diff the host asked the UI to draw, while it is open. Only a host without a diff editor sends one. */
  diff: DiffPanelView | null;
}

export function initialChatState(): ChatState {
  return {
    messages: [],
    sessions: [],
    activeId: null,
    busy: false,
    busySince: 0,
    error: null,
    activeFile: null,
    hasSelection: false,
    hasWorkspace: true,
    workspace: { name: null, branch: null },
    changedFiles: [],
    chatChanges: [],
    usage: null,
    planReady: false,
    model: '',
    // A fresh board per state: a shared constant would be one `tasks` array behind every chat.
    board: emptyBoard(),
    budget: null,
    mcp: null,
    statusNote: '',
    collapseSteps: true,
    agenticMode: false,
    autoApproveAll: false,
    tasks: [],
    processes: [],
    processLog: { id: '', text: '' },
    steering: 0,
    planTurn: false,
    capabilities: {},
    diff: null,
  };
}

/**
 * The events applied to the transcript rather than to a field of their own.
 *
 * These are the ones that arrive fastest — a reply streams in word by word — so the caller
 * batches them and hands over a whole frame's worth at once.
 */
const TRANSCRIPT_EVENTS = new Set<HostToWebview['type']>([
  'streamDelta',
  'thinkingDelta',
  'toolStart',
  'toolUpdate',
  'toolAllowRule',
  'toolNote',
  'notice',
]);

export function isTranscriptEvent(event: HostToWebview): boolean {
  return TRANSCRIPT_EVENTS.has(event.type);
}

/** What the user did, as opposed to what the host said. */
export type ChatAction =
  /** One event from the host. */
  | { kind: 'host'; event: HostToWebview }
  /** A batch of transcript events, applied in order as one change. */
  | { kind: 'events'; events: HostToWebview[] }
  /** The user sent a message: it appears at once, and the run begins. */
  | { kind: 'sent'; message: DisplayMessage; plan: boolean; now: number }
  /** "Continue" or "Retry": a run begins with no new message of its own. */
  | { kind: 'resumed'; message?: DisplayMessage; now: number }
  /** The plan bar was dismissed with "Keep planning". */
  | { kind: 'dismissPlan' }
  /** The diff panel was closed. */
  | { kind: 'closeDiff' };

/**
 * Starting a run.
 *
 * The clock is only reset when nothing was running: a message sent mid-run joins the run already
 * under way, so restarting its clock would report the whole turn as having just begun.
 */
function startRun(state: ChatState, now: number): ChatState {
  return { ...state, budget: null, error: null, busy: true, busySince: state.busy ? state.busySince : now };
}

/** Applies one action, whether it came from the host or from the user. */
export function applyChatAction(state: ChatState, action: ChatAction): ChatState {
  switch (action.kind) {
    case 'host':
      return applyHostMessage(state, action.event);

    case 'events':
      return applyHostEvents(state, action.events);

    case 'sent':
      return {
        ...startRun({ ...state, messages: [...state.messages, action.message] }, action.now),
        planTurn: action.plan,
        planReady: false,
      };

    case 'resumed':
      return startRun(action.message ? { ...state, messages: [...state.messages, action.message] } : state, action.now);

    case 'dismissPlan':
      return { ...state, planReady: false };

    case 'closeDiff':
      return { ...state, diff: null };
  }
}

/**
 * Whether a tool call is still waiting for the user, anywhere in the transcript — a sub-agent's
 * calls included, since their approvals are asked in the same place.
 *
 * The diff panel asks this before offering Allow and Reject: once the call has been answered on
 * its card, or the run stopped, a decision from the panel would be answering nothing.
 */
export function isPendingApproval(messages: DisplayMessage[], id: string): boolean {
  for (const message of messages) {
    if (message.role !== 'tool') continue;
    if (message.id === id) return message.status === 'pending';
    const step = message.steps?.find((s) => s.id === id);
    if (step) return step.status === 'pending';
  }
  return false;
}

/**
 * Applies a batch of transcript events as one change.
 *
 * Separate from `applyHostEvent` because a fast stream delivers dozens of these per frame, and
 * folding them into one new state is what keeps that at one render instead of dozens.
 */
function applyHostEvents(state: ChatState, events: HostToWebview[]): ChatState {
  if (events.length === 0) return state;
  // Real output has begun, so a status note about what is coming no longer applies. A notice is
  // not the agent's own output, so a batch of nothing but notices leaves the note alone.
  const statusNote = events.some((event) => event.type !== 'notice') ? '' : state.statusNote;
  return { ...state, statusNote, messages: events.reduce((messages, event) => applyHostEvent(messages, event), state.messages) };
}

/**
 * Applies one event from the host.
 *
 * Transcript events are handled here too, so a caller that does not batch still behaves
 * correctly; a batching caller sends them as one `events` action instead.
 */
export function applyHostMessage(state: ChatState, event: HostToWebview): ChatState {
  // One event is just a batch of one, so the status-note rule lives in a single place.
  if (isTranscriptEvent(event)) return applyHostEvents(state, [event]);

  switch (event.type) {
    case 'statusNote':
      return { ...state, statusNote: event.text };

    case 'steering':
      return { ...state, steering: event.count };

    case 'capabilities':
      return { ...state, capabilities: event.capabilities };

    case 'streamEnd':
      return {
        ...state,
        statusNote: '',
        steering: 0,
        busy: false,
        // Only a run that was started in plan mode has a plan to offer.
        planReady: state.planTurn ? true : state.planReady,
      };

    case 'board':
      return { ...state, board: event.board };

    case 'runInProgress':
      // The view was reopened while the agent kept working: pick the run back up, including
      // whether it is a planning run, which decides what its ending offers.
      return { ...state, planTurn: event.plan, busySince: event.since, busy: true };

    case 'budgetReached':
      return { ...state, budget: { reason: event.reason, steps: event.steps } };

    case 'modelInfo':
      return { ...state, model: event.model };

    case 'displaySettings':
      return {
        ...state,
        collapseSteps: event.collapseToolCalls,
        agenticMode: event.agenticMode,
        autoApproveAll: event.autoApproveAll,
      };

    case 'tasks':
      return { ...state, tasks: event.tasks };

    case 'processes':
      return { ...state, processes: event.list };

    case 'processOutput': {
      const { id, text, reset } = event;
      // A different process, or an explicit reset, replaces the log; otherwise output is appended
      // and trimmed from the front, so a chatty server cannot grow it without bound.
      const processLog =
        reset || state.processLog.id !== id
          ? { id, text }
          : { id, text: (state.processLog.text + text).slice(-MAX_LIVE_OUTPUT_CHARS) };
      return { ...state, processLog };
    }

    case 'planReady':
      return { ...state, planReady: true };

    case 'error':
      return {
        ...state,
        statusNote: '',
        error: { message: event.message, needsSetup: !!event.needsSetup },
        steering: 0,
        busy: false,
        planReady: false,
      };

    case 'loadMessages':
      // A different chat is on screen. Everything describing the old one goes, rather than being
      // left to show against the new transcript — a stale error or usage bar would be wrong, and
      // a stale `busy` would leave the composer disabled with nothing running.
      return {
        ...state,
        messages: event.messages,
        statusNote: '',
        usage: null,
        planReady: false,
        budget: null,
        steering: 0,
        busy: false,
        error: null,
        // A diff belongs to the chat it was opened from.
        diff: null,
      };

    case 'usage':
      return {
        ...state,
        usage: {
          contextTokens: event.contextTokens,
          outputTokens: event.outputTokens,
          cacheReadTokens: event.cacheReadTokens,
          cacheWriteTokens: event.cacheWriteTokens,
          contextWindow: event.contextWindow,
        },
      };

    case 'checkpoint':
      return { ...state, changedFiles: event.files };

    case 'chatChanges':
      return { ...state, chatChanges: event.files };

    case 'sessions':
      return { ...state, sessions: event.list, activeId: event.activeId };

    case 'contextInfo':
      return { ...state, activeFile: event.file, hasSelection: event.hasSelection, hasWorkspace: event.hasWorkspace };

    case 'workspace':
      return { ...state, workspace: { name: event.name, branch: event.branch } };

    case 'mcpStatus':
      return { ...state, mcp: { servers: event.servers, presets: event.presets, problems: event.problems } };

    case 'diff':
      return { ...state, diff: event.diff };

    default:
      // Events this view does not act on (the composer handles its own) leave it unchanged.
      return state;
  }
}
