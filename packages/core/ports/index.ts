/**
 * The ports a host must fill.
 *
 * Core decides *what* should happen; a host decides *how* it looks. These interfaces are the
 * whole of that boundary, so adding a host (Electron, a web client) means implementing what is
 * here and nothing else. `FilePort` and `ProcessPort` are the two older ports and live with the
 * tools that use them, in `tools/Tool.ts`.
 *
 * Keep each one small. A port exists to be implemented twice; anything that only one host could
 * ever answer belongs behind an optional method, not in a shared interface.
 */

/** Undo a subscription. Matches `vscode.Disposable` structurally, so the host can pass one straight back. */
export interface Disposable {
  dispose(): void;
}

/**
 * API keys and OAuth blobs, under keys like `mitram.apiKey` and `mitram.mcpSecret.<server>`.
 *
 * This is exactly VS Code's `SecretStorage` surface, so a host backed by the OS keychain is a
 * direct pass-through. Values must never be written to settings, which sync between machines.
 * Keys are looked up explicitly: nothing enumerates this store.
 */
export interface SecretsPort {
  get(key: string): Promise<string | undefined>;
  store(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

/**
 * Settings, with the two scopes the security model depends on.
 *
 * `user` is config this machine's owner wrote. `project` is config that travels with the folder
 * and may therefore have been written by whoever the repository was cloned from. Most settings
 * read the effective value; the few that could hand a repository control over what runs read the
 * user scope only. See `readSettings` for which, and why.
 */
export interface ConfigPort {
  /** Effective value: project scope wins over user scope, as an editor would resolve it. */
  get<T>(key: string, fallback: T): T;
  /**
   * User scope only, ignoring anything the project ships.
   * Use for any setting that decides what may run or whether approvals apply.
   */
  getUser<T>(key: string, fallback: T): T;
  /** Always writes the user scope: M.I.T.R.A.M never edits a project's own settings file. */
  update(key: string, value: unknown): Promise<void>;
  /** Fires when any of the above may have changed, so a run picks up new values. */
  onChange(listener: () => void): Disposable;
}

/**
 * Small persisted values that are not settings and must not live in the project folder:
 * "always allow this command", "MCP servers are trusted here", the chosen model.
 *
 * Two instances exist. The project-scoped one is keyed per workspace, so approvals granted in one
 * project never apply to another; the global one is shared. A cloned repository must never be
 * able to ship either, which is why this is not a file in the project.
 */
export interface KeyValuePort {
  get<T>(key: string): T | undefined;
  /** `undefined` deletes the key. */
  set(key: string, value: unknown): Promise<void>;
}

/** Where chat history, per-chat change backups and browser profiles are kept. */
export interface PathsPort {
  /**
   * Storage for the open project. Must differ for every project, or two projects would share
   * chat history. A host with no project open still returns somewhere writable.
   */
  projectStorageDir(): string;
  /** Storage shared by every project on this machine. */
  globalStorageDir(): string;
  /** The open folder, or undefined when there is none. */
  workspaceRoot(): string | undefined;
}

export interface PickItem {
  /** Identifies the choice to the caller; not necessarily shown. */
  id: string;
  label: string;
  description?: string;
  detail?: string;
}

export interface InputOptions {
  title?: string;
  prompt?: string;
  placeholder?: string;
  value?: string;
  /** Hide what is typed. Always true for an API key. */
  password?: boolean;
  /** Return a message to reject the value and keep the prompt open. */
  validate?: (value: string) => string | undefined;
}

/**
 * Questions put to the user outside the chat.
 *
 * These must be native to the host, never rendered in the chat UI: an API key typed into a
 * webview would pass through the renderer on its way to secret storage. Every method resolves
 * undefined (or false) when the user dismisses the prompt.
 */
export interface PromptsPort {
  pick(items: PickItem[], options?: { title?: string; placeholder?: string }): Promise<PickItem | undefined>;
  input(options: InputOptions): Promise<string | undefined>;
  confirm(message: string, options?: { confirmLabel?: string; detail?: string; destructive?: boolean }): Promise<boolean>;
  /** A message with optional actions; resolves with the action chosen, if any. */
  message(kind: 'info' | 'warn' | 'error', text: string, ...actions: string[]): Promise<string | undefined>;
  /** Native file picker. Absolute paths. */
  openFiles(options?: { title?: string; many?: boolean; folders?: boolean }): Promise<string[] | undefined>;
}

/** Odds and ends only the host can answer. */
export interface SystemPort {
  copyText(text: string): Promise<void>;
  openExternal(url: string): Promise<void>;
  /** Delete to the recycle bin where the host has one, rather than permanently. */
  trash(absPath: string): Promise<void>;
  /** The app window has focus, so a desktop notification would be redundant. */
  isWindowFocused(): boolean;
  /** Running against a remote machine (SSH, container, WSL), where a local browser cannot reach a loopback port. */
  isRemote(): boolean;
  /** Host version, for the environment block shown to the model. */
  version(): string;
}

/** The file open in front of the user, when the host has an editor at all. */
export interface ActiveEditorContext {
  /** Workspace-relative, with forward slashes. */
  path: string;
  text: string;
  /** Present only when the user has selected something. Lines are 1-based and inclusive. */
  selection?: { startLine: number; endLine: number; text: string };
}

/**
 * Everything that only exists where M.I.T.R.A.M runs inside an editor.
 *
 * Every method is optional: a desktop or web host implements what it can and leaves the rest
 * undefined, and the UI hides the affordances that are missing rather than sending a message
 * nobody handles.
 */
/**
 * One side of a diff.
 *
 * `file` means the real file on disk, not a copy of its text: a host that can do so should open
 * it as the live document, so the user can edit in the diff and have it stick. `text` is a
 * snapshot, which is the only honest option for content that no longer exists anywhere — the
 * file as it was before a change, or a file since deleted.
 */
export type DiffSide = { kind: 'text'; text: string } | { kind: 'file'; abs: string };

/** A diff to show: what to call it, and what goes on each side. */
export interface DiffView {
  title: string;
  /** What this diff is, in a few words — "proposed change", "new file" — for a panel's caption. */
  what: string;
  /** Workspace-relative, for naming the panes. */
  path: string;
  /**
   * What this diff belongs to, so a host that has to hold its snapshots somewhere can drop them
   * again when that thing is over — an approval id for a proposed change, the chat for a chat
   * diff. Diffs opened twice for the same key replace each other rather than piling up.
   */
  key: string;
  left: DiffSide;
  right: DiffSide;
}

export interface EditorPort {
  activeContext?(): ActiveEditorContext | undefined;
  /** Workspace-relative paths of the files the user has open. */
  openTabs?(): string[];
  openFile?(abs: string, line?: number): Promise<void>;
  insertAtCursor?(text: string): Promise<boolean>;
  /**
   * Shows a diff. What to compare is decided in core; this only displays it.
   *
   * Takes a {@link DiffView} rather than two strings so a side can be the live file. The earlier
   * `(title, before, after, path)` shape could not express that, and would have quietly turned
   * the editable chat diff into a read-only pair of snapshots.
   */
  showDiff?(view: DiffView): Promise<void>;
}

/**
 * Current errors and warnings, formatted for the model, optionally for one workspace-relative path.
 *
 * Only an editor has these for free. Elsewhere they come from running a type-checker or linter,
 * or not at all: `get_diagnostics` already reports that they are unavailable.
 */
export type DiagnosticsPort = (relPath?: string) => Promise<string>;

/** Everything a host provides, in one bag. Optional members are features a host may not have. */
export interface HostPorts {
  secrets: SecretsPort;
  config: ConfigPort;
  /** Scoped to the open project. */
  projectState: KeyValuePort;
  /** Shared by every project on this machine. */
  globalState: KeyValuePort;
  paths: PathsPort;
  prompts: PromptsPort;
  system: SystemPort;
  editor?: EditorPort;
  diagnostics?: DiagnosticsPort;
}
