// Typed messages exchanged between the extension host and the webview.
// This file is imported by both sides, so keep it free of vscode/node imports.

import { MAX_VOICE_AUDIO_BYTES } from '../voice/wav';

export type BoardStatus = 'pending' | 'in_progress' | 'done' | 'blocked';

export interface BoardTask {
  title: string;
  status: BoardStatus;
  note?: string;
}

/** The agent's working plan for a chat: a task list plus free-form notes. */
export interface Board {
  tasks: BoardTask[];
  notes: string;
}

export type ToolStatus = 'pending' | 'running' | 'ok' | 'error' | 'rejected';
export type ApprovalDecision = 'approve' | 'reject' | 'always';
/**
 * Why a run ended before its work was done, so it can be continued: out of steps or time, going
 * in circles, stopped by the user, or cut off because the window closed or reloaded.
 */
export type PauseReason = 'steps' | 'time' | 'stuck' | 'stopped' | 'interrupted';

/** The tool that hands a task to a sub-agent. Its card shows the sub-agent's own tool calls. */
export const SUBAGENT_TOOL = 'delegate_task';

/** Connection state of one MCP server, as shown in the MCP panel. */
export type McpStatusKind = 'idle' | 'connecting' | 'ready' | 'failed' | 'disabled' | 'needs-auth';

/**
 * One MCP server, for the panel. Carries no API key: the key stays in the host's secret storage
 * and `hasKey` only says whether one has been set.
 */
export interface McpServerView {
  id: string;
  status: McpStatusKind;
  /** Why it failed, when it did. */
  error?: string;
  toolCount: number;
  /** The command or URL, so the user can tell two servers apart. */
  description: string;
  /** This server authenticates with an API key. */
  needsKey: boolean;
  /** A key has been stored for it. */
  hasKey: boolean;
  /** This server signs the user in through their browser (OAuth). */
  oauth: boolean;
  /** Saved sign-in credentials exist, so Sign out has something to forget. */
  signedIn: boolean;
  enabled: boolean;
}

/** An entry in the "Add server" picker. */
export interface McpPresetView {
  id: string;
  label: string;
  description: string;
  needsKey: boolean;
}

/** Images per message. */
export const MAX_IMAGES = 5;
/** Largest image we send, before base64 (5 MB once encoded, the API's limit per image). */
export const MAX_IMAGE_BYTES = 3_750_000;
export const IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;
export type ImageMediaType = (typeof IMAGE_MEDIA_TYPES)[number];

/** An image attached to a message, already resized by the webview. */
export interface ImageAttachment {
  id: string;
  mediaType: ImageMediaType;
  /** Base64 with no "data:" prefix. Empty for an old image that was not kept when the chat was saved. */
  data: string;
  name: string;
  width: number;
  height: number;
  bytes: number;
}

/** Other files per message: PDFs, documents, spreadsheets, text. */
export const MAX_FILES = 5;
/** Largest PDF we send. PDFs go to the model as they are, and a whole request is capped at 32 MB. */
export const MAX_PDF_BYTES = 15_000_000;
/** Text kept from one document, spreadsheet or text file (about 55k tokens). */
export const MAX_FILE_TEXT_CHARS = 200_000;
/** Base64 of the images and PDFs in one message, well inside the API's request limit. */
export const MAX_MESSAGE_ATTACHMENT_CHARS = 24_000_000;
/** Largest file the host will read to attach. */
export const MAX_UPLOAD_BYTES = 50_000_000;

/**
 * A file attached to a message. A PDF goes to the model as a document; anything else (Word, Excel,
 * PowerPoint, OpenDocument, text) as the text read from it.
 */
export interface FileAttachment {
  id: string;
  name: string;
  kind: 'pdf' | 'text';
  /** Base64 for a PDF, the text otherwise. Empty in the transcript, which keeps only the details. */
  data: string;
  /** Size of the original file. */
  bytes: number;
  /** For the chip, e.g. "12 pages" or "3 sheets · 1,204 rows". */
  detail: string;
  /** The text was cut at MAX_FILE_TEXT_CHARS. */
  truncated: boolean;
}

/** An image file the host read for the webview, before it is resized. */
export interface RawImage {
  name: string;
  mediaType: ImageMediaType;
  data: string;
}

/** A file the pre-analysis search attached to a message, and the lines it pointed at. */
export interface RetrievedRef {
  path: string;
  startLine: number;
  endLine: number;
}

/** One tool call: the agent's own, or one a sub-agent made. */
export interface ToolCall {
  id: string;
  name: string;
  summary: string;
  detail?: string;
  status: ToolStatus;
  output?: string;
  /**
   * For a command awaiting approval: the rule "Always allow" would save, e.g. "npm test *".
   * `usesShell` means the command has pipes, chaining and so on, so only this exact text is saved.
   */
  allowRule?: { label: string; usesShell: boolean };
  /** A short label shown next to the summary, e.g. "read-only" on a sub-agent or "MCP". */
  badge?: string;
  /** Shown with an approval prompt, e.g. another chat is changing the same file. */
  warning?: string;
}

export type DisplayMessage =
  | { role: 'user'; text: string; images?: ImageAttachment[]; files?: FileAttachment[] }
  /** Files the extension's own search attached to the message above, before the model ran. */
  | { role: 'retrieved'; files: RetrievedRef[] }
  | { role: 'assistant'; text: string }
  /** `startedAt` and `endedAt` are when its first and latest pieces arrived, on the host's clock. */
  | { role: 'thinking'; text: string; startedAt?: number; endedAt?: number }
  | ({ role: 'tool' } & ToolCall & {
      /** For a sub-agent: what it is waiting for, when that is not one of its own calls. */
      note?: string;
      /** For a sub-agent: the tool calls it has made, in order. */
      steps?: ToolCall[];
    });

/** A file the chat changed, compared with before the chat. Counts are missing when they are not known. */
export interface ChangedFileView {
  /** Workspace-relative. */
  path: string;
  kind: 'created' | 'modified' | 'deleted';
  added?: number;
  removed?: number;
  revertible: boolean;
}

/**
 * What the host can actually do, so the UI only offers what will work.
 *
 * Every flag here answers "would pressing this button do anything?". The UI hides the affordance
 * when the answer is no, rather than sending a message nobody handles — which looks to the user
 * like the app is broken, and is worse than the feature simply not being there.
 *
 * Absent means "no", deliberately: a host that forgets to send this gets a UI with nothing
 * editor-specific in it, which is merely reduced. The opposite default would give every new host
 * a set of dead buttons, and that is the failure this message exists to prevent.
 *
 * One flag per real gap, and each one is added only when a host actually lacks the feature.
 * `showDiff` was deliberately left out when this was written, on the grounds that every host
 * could show a diff — true while VS Code was the only host. The Electron window has no diff
 * viewer, so the flag exists now. The rule it illustrates is worth keeping: a flag is earned by
 * a host that cannot do the thing, not invented in advance for one that might not.
 */
export interface Capabilities {
  /** Paste a code block into the editor the user was last in. */
  insertAtCursor?: boolean;
  /** Open a file from a card, at a line. */
  openFile?: boolean;
  /** Attach a background process to a real terminal the user can type into. */
  openInTerminal?: boolean;
  /** Show a proposed change in a diff viewer. */
  showDiff?: boolean;
}

/** A diff with both sides already read, for the in-app diff panel. */
export interface DiffPanelView {
  /** Workspace-relative. */
  path: string;
  /** "proposed change", "new file", "changes in this chat". */
  what: string;
  before: string;
  after: string;
  /**
   * Set when this previews a change still waiting for approval. The panel covers the card that
   * asked, so it offers Allow and Reject itself, answering this id.
   */
  approvalId?: string;
  /** Too large to send. Both sides are then empty, and this is the larger side's size in bytes. */
  tooLarge?: number;
}

/** A background process, for the terminals panel. */
export interface ProcessView {
  id: string;
  command: string;
  status: 'running' | 'exited' | 'stopped';
  exitCode: number | null;
  startedAt: number;
  endedAt?: number;
  /** Title of the chat that started it. */
  chat: string;
  /** Started from the chat on screen. */
  mine: boolean;
}

export type ProcessAction = 'stop' | 'restart' | 'terminal' | 'remove';
const PROCESS_ACTIONS: readonly string[] = ['stop', 'restart', 'terminal', 'remove'] satisfies ProcessAction[];

/** A chat other than the one on screen whose agent is working, or finished while you were away. */
export interface TaskView {
  /** The chat's session id. */
  id: string;
  title: string;
  status: 'working' | 'waiting' | 'queued' | 'done' | 'paused' | 'error';
  /** What it is doing, or how it ended. */
  label: string;
  /** When its latest run started. */
  since: number;
}

export interface SessionSummary {
  id: string;
  title: string;
  updatedAt: number;
}

export type WebviewToHost =
  | { type: 'ready' }
  | {
      type: 'sendMessage';
      text: string;
      includeActive: boolean;
      mentions: string[];
      plan: boolean;
      images: ImageAttachment[];
      files: FileAttachment[];
    }
  | { type: 'retry' }
  | { type: 'stop' }
  | { type: 'openSettings' }
  | { type: 'setApiKey' }
  /**
   * A window of its own draws its title bar, so the menus a frame would hold open from there: the
   * app's menu from its name, the folder menu from the folder pill. `x`/`y` are where to open it,
   * in the window's own coordinates. Only the desktop host sends these.
   */
  | { type: 'showAppMenu'; x: number; y: number }
  | { type: 'showWorkspaceMenu'; x: number; y: number }
  | { type: 'newChat' }
  | { type: 'switchSession'; id: string }
  | { type: 'deleteSession'; id: string }
  | { type: 'insertCode'; code: string }
  | { type: 'copyCode'; code: string }
  | { type: 'searchFiles'; query: string }
  | { type: 'approval'; id: string; decision: ApprovalDecision }
  | { type: 'viewDiff'; id: string }
  /** Open what a finished edit_file or create_file call changed, as a diff. */
  | { type: 'viewChange'; id: string }
  | { type: 'openFile'; path: string; line: number }
  | { type: 'revert' }
  /** Open the diff of one file from before the chat to now. */
  | { type: 'viewChatChange'; path: string }
  | { type: 'revertChatFile'; path: string }
  /** Put every file the chat changed back as it was. */
  | { type: 'revertChat' }
  /** Accept the chat's changes: forget them and the last turn's revert point. */
  | { type: 'keepChatChanges' }
  /** Stream this process's output to the panel; no id stops streaming. */
  | { type: 'watchProcess'; id?: string }
  | { type: 'processAction'; id: string; action: ProcessAction }
  | { type: 'pickModel' }
  | { type: 'setAgenticMode'; enabled: boolean }
  | { type: 'setAutoApproveAll'; enabled: boolean }
  | { type: 'clearBoard' }
  | { type: 'continueRun' }
  | { type: 'managePermissions' }
  | { type: 'pickFiles' }
  /** Start a voice prompt: the host opens a page in the browser to listen. */
  | { type: 'voiceStart' }
  | { type: 'voiceCancel' }
  /**
   * A recording the window made itself, after the host asked for one with `voiceRecord`: a WAV
   * file, base64. Only a host that can use the microphone directly asks, which today is desktop.
   */
  | { type: 'voiceAudio'; data: string }
  /** Open the MCP panel: the host replies with an `mcpStatus`. */
  | { type: 'mcpRefresh' }
  /** Start the "Add MCP server" wizard, which runs entirely in the host. */
  | { type: 'mcpAdd' }
  | { type: 'mcpRemove'; id: string }
  | { type: 'mcpEnable'; id: string; enabled: boolean }
  /** Ask the host to prompt for this server's API key. The key never passes through the webview. */
  | { type: 'mcpSetKey'; id: string }
  | { type: 'mcpRestart'; id?: string }
  /** Open the browser to sign in to a server that uses OAuth. The credentials never pass through the webview. */
  | { type: 'mcpSignIn'; id: string }
  | { type: 'mcpSignOut'; id: string }
  /** file:// URIs copied or dragged from a file manager, for the host to read. */
  | { type: 'readFiles'; uris: string[] }
  /** A file dropped or pasted into the webview that is not an image: the host works out what it is. */
  | { type: 'attachFileData'; name: string; data: string };

export type HostToWebview =
  | { type: 'streamDelta'; text: string }
  /** `at` is when the piece arrived, so the reasoning can say how long it took. */
  | { type: 'thinkingDelta'; text: string; at?: number }
  | { type: 'streamEnd' }
  /** `parentId` is set for a sub-agent's call: the id of the delegate_task call that started it. */
  | { type: 'toolStart'; id: string; name: string; summary: string; detail?: string; status: ToolStatus; badge?: string; parentId?: string }
  | { type: 'toolUpdate'; id: string; status: ToolStatus; output?: string; parentId?: string }
  /** More output from a running command, appended to its card. */
  | { type: 'toolOutput'; id: string; text: string; parentId?: string }
  | { type: 'toolAllowRule'; id: string; label: string; usesShell: boolean; parentId?: string }
  /** A warning for an approval prompt. */
  | { type: 'toolWarning'; id: string; text: string; parentId?: string }
  /** Sets or clears (empty text) a sub-agent card's note. */
  | { type: 'toolNote'; id: string; note: string }
  | { type: 'notice'; text: string }
  /** A passing status for the working line, such as "Connecting to MCP servers…". Not part of the transcript; empty text clears it. */
  | { type: 'statusNote'; text: string }
  /** How many messages sent mid-run are waiting for the agent to read them after its current step. */
  | { type: 'steering'; count: number }
  | { type: 'retrieved'; files: RetrievedRef[] }
  | { type: 'checkpoint'; files: string[] }
  /** Every file this chat changed, for the panel above the composer. */
  | { type: 'chatChanges'; files: ChangedFileView[] }
  /**
   * A diff for the UI to draw itself, from a host with no diff editor of its own.
   *
   * Only sent by a host that claims `showDiff` and answers it this way: the extension opens VS
   * Code's diff editor instead and never sends this.
   */
  | { type: 'diff'; diff: DiffPanelView }
  | { type: 'modelInfo'; model: string }
  /** How the transcript is drawn, from the user's settings. */
  | { type: 'displaySettings'; collapseToolCalls: boolean; agenticMode: boolean; autoApproveAll: boolean }
  /** What this host can do, so the UI offers nothing that would not work. Sent first, at `ready`. */
  | { type: 'capabilities'; capabilities: Capabilities }
  | { type: 'board'; board: Board }
  | { type: 'budgetReached'; reason: PauseReason; steps: number }
  /** Every background process in the window. */
  | { type: 'processes'; list: ProcessView[] }
  /** Output of the watched process: appended, or replacing what the panel has when `reset`. */
  | { type: 'processOutput'; id: string; text: string; reset?: boolean }
  /** Chats working, or finished, out of sight. */
  | { type: 'tasks'; tasks: TaskView[] }
  /** This chat's last run was a plan that finished while it was out of sight: offer to carry it out. */
  | { type: 'planReady' }
  /** A run is still going for this chat: sent when the view is opened again, which resets it. */
  | { type: 'runInProgress'; since: number; plan: boolean }
  | {
      type: 'usage';
      /** Tokens in the prompt of the latest request (uncached + cache reads + cache writes). */
      contextTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      contextWindow: number;
    }
  | { type: 'error'; message: string; needsSetup?: boolean }
  | { type: 'contextInfo'; file: string | null; hasSelection: boolean; hasWorkspace: boolean }
  /**
   * The folder being worked in, and the branch it is on.
   *
   * Separate from `contextInfo`, which an editor sends whenever the cursor moves: finding the
   * branch costs a `git` process, and spending one per keystroke to learn something that changes
   * a few times a day would be absurd. This is sent when the folder changes and when a run ends,
   * which is when a branch realistically moves.
   *
   * Both are null when there is no folder open, or when it is not a git repository.
   */
  | { type: 'workspace'; name: string | null; branch: string | null }
  | { type: 'fileResults'; query: string; files: string[] }
  /** Files the host read: images still to be resized by the webview, and files ready to attach. */
  | { type: 'attachmentsPicked'; images: RawImage[]; files: FileAttachment[] }
  | { type: 'sessions'; list: SessionSummary[]; activeId: string | null }
  /** The configured MCP servers and their connection state, for the MCP panel. */
  | { type: 'mcpStatus'; servers: McpServerView[]; presets: McpPresetView[]; problems: string[] }
  /** Whether the host is waiting for speech. */
  | { type: 'voiceState'; state: 'listening' | 'idle' }
  /**
   * Record from the microphone in this window and send the audio back as `voiceAudio`. Sent
   * instead of opening a browser page, by a host whose window can use the microphone. Recording
   * stops by itself after a pause in speech, or after `maxSeconds`.
   */
  | { type: 'voiceRecord'; maxSeconds: number }
  /** What the user said, to add to the message box. */
  | { type: 'voiceResult'; text: string }
  | { type: 'voiceError'; message: string }
  | { type: 'loadMessages'; messages: DisplayMessage[] };

const NO_PAYLOAD = new Set([
  'ready',
  'retry',
  'stop',
  'openSettings',
  'setApiKey',
  'newChat',
  'revert',
  'pickModel',
  'clearBoard',
  'continueRun',
  'managePermissions',
  'pickFiles',
  'voiceStart',
  'voiceCancel',
  'mcpRefresh',
  'mcpAdd',
  'revertChat',
  'keepChatChanges',
]);
const STRING_FIELD: Record<string, string> = {
  switchSession: 'id',
  deleteSession: 'id',
  insertCode: 'code',
  copyCode: 'code',
  searchFiles: 'query',
  viewDiff: 'id',
  viewChange: 'id',
  viewChatChange: 'path',
  revertChatFile: 'path',
  mcpRemove: 'id',
  mcpSetKey: 'id',
  mcpSignIn: 'id',
  mcpSignOut: 'id',
};

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Decoded size of base64 data. */
export function base64Bytes(data: string): number {
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return (data.length / 4) * 3 - padding;
}

// The webview is the other side of a trust boundary, so attachments get a real check, not a cast.
function isImage(value: unknown): value is ImageAttachment {
  if (typeof value !== 'object' || value === null) return false;
  const i = value as Record<string, unknown>;
  return (
    typeof i.id === 'string' &&
    typeof i.name === 'string' &&
    IMAGE_MEDIA_TYPES.includes(i.mediaType as ImageMediaType) &&
    typeof i.data === 'string' &&
    i.data.length > 0 &&
    i.data.length % 4 === 0 &&
    BASE64.test(i.data) &&
    base64Bytes(i.data) <= MAX_IMAGE_BYTES &&
    Number.isFinite(i.width) &&
    Number.isFinite(i.height) &&
    Number.isFinite(i.bytes)
  );
}

function isFile(value: unknown): value is FileAttachment {
  if (typeof value !== 'object' || value === null) return false;
  const f = value as Record<string, unknown>;
  if (typeof f.id !== 'string' || typeof f.name !== 'string' || typeof f.detail !== 'string') return false;
  if (typeof f.truncated !== 'boolean' || !Number.isFinite(f.bytes) || typeof f.data !== 'string' || !f.data) return false;
  if (f.kind === 'text') return f.data.length <= MAX_FILE_TEXT_CHARS;
  return (
    f.kind === 'pdf' &&
    f.data.startsWith('JVBERi0') && // "%PDF-"
    f.data.length % 4 === 0 &&
    BASE64.test(f.data) &&
    base64Bytes(f.data) <= MAX_PDF_BYTES
  );
}

/** Base64 characters of a message's images and PDFs. */
export function attachmentChars(images: ImageAttachment[], files: FileAttachment[]): number {
  return images.reduce((n, i) => n + i.data.length, 0) + files.reduce((n, f) => n + (f.kind === 'pdf' ? f.data.length : 0), 0);
}

export function isWebviewToHost(value: unknown): value is WebviewToHost {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  if (typeof v.type !== 'string') return false;
  if (NO_PAYLOAD.has(v.type)) return true;
  if (v.type === 'sendMessage') {
    return (
      typeof v.text === 'string' &&
      typeof v.includeActive === 'boolean' &&
      typeof v.plan === 'boolean' &&
      Array.isArray(v.mentions) &&
      v.mentions.every((m) => typeof m === 'string') &&
      Array.isArray(v.images) &&
      v.images.length <= MAX_IMAGES &&
      v.images.every(isImage) &&
      Array.isArray(v.files) &&
      v.files.length <= MAX_FILES &&
      v.files.every(isFile) &&
      attachmentChars(v.images, v.files) <= MAX_MESSAGE_ATTACHMENT_CHARS
    );
  }
  if (v.type === 'setAgenticMode' || v.type === 'setAutoApproveAll') return typeof v.enabled === 'boolean';
  if (v.type === 'showAppMenu' || v.type === 'showWorkspaceMenu') {
    return Number.isFinite(v.x) && Number.isFinite(v.y) && (v.x as number) >= 0 && (v.y as number) >= 0 && (v.x as number) < 100_000 && (v.y as number) < 100_000;
  }
  if (v.type === 'readFiles') {
    return Array.isArray(v.uris) && v.uris.length <= 50 && v.uris.every((u) => typeof u === 'string');
  }
  if (v.type === 'attachFileData') {
    return (
      typeof v.name === 'string' &&
      typeof v.data === 'string' &&
      v.data.length % 4 === 0 &&
      base64Bytes(v.data) <= MAX_UPLOAD_BYTES &&
      BASE64.test(v.data)
    );
  }
  if (v.type === 'voiceAudio') {
    // "UklGR" is "RIFF" in base64: anything else is not a WAV file, and is not forwarded to an
    // endpoint with the user's key attached.
    return (
      typeof v.data === 'string' &&
      v.data.startsWith('UklGR') &&
      v.data.length % 4 === 0 &&
      base64Bytes(v.data) <= MAX_VOICE_AUDIO_BYTES &&
      BASE64.test(v.data)
    );
  }
  if (v.type === 'openFile') {
    return typeof v.path === 'string' && v.path.length <= 1024 && Number.isInteger(v.line) && (v.line as number) >= 1;
  }
  if (v.type === 'approval') {
    return typeof v.id === 'string' && (v.decision === 'approve' || v.decision === 'reject' || v.decision === 'always');
  }
  if (v.type === 'mcpEnable') {
    return typeof v.id === 'string' && typeof v.enabled === 'boolean';
  }
  if (v.type === 'watchProcess') return v.id === undefined || typeof v.id === 'string';
  if (v.type === 'processAction') return typeof v.id === 'string' && typeof v.action === 'string' && PROCESS_ACTIONS.includes(v.action);
  if (v.type === 'mcpRestart') {
    // No id means "reconnect everything".
    return v.id === undefined || typeof v.id === 'string';
  }
  const field = STRING_FIELD[v.type];
  return field !== undefined && typeof v[field] === 'string';
}
