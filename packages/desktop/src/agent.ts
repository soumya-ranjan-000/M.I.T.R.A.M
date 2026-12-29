import { existsSync, statSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { runAgent, type AgentEvent, type ApprovalRequest } from '@mitram/core/agent/AgentLoop';
import { buildUserContent } from '@mitram/core/agent/ContextBuilder';
import { buildSystemPrompt } from '@mitram/core/agent/SystemPrompt';
import { emptyBoard } from '@mitram/core/agent/board';
import { chatChangeView, loggedChangeView, proposedChangeView } from '@mitram/core/diff/diffView';
import { repairToolPairs } from '@mitram/core/agent/contextManager';
import { gatherContext } from '@mitram/core/agent/gatherContext';
import { gitBranch } from '@mitram/core/agent/gatherEnvironment';
import { loadProjectInstructions } from '@mitram/core/agent/projectInstructions';
import { resolveProvider } from '@mitram/core/agent/resolveProvider';
import type { Logger } from '@mitram/core/logging';
import { addMcpServer } from '@mitram/core/mcp/addServerFlow';
import { McpConfigStore } from '@mitram/core/mcp/McpConfigStore';
import { McpManager } from '@mitram/core/mcp/McpManager';
import { isMcpToolName } from '@mitram/core/mcp/naming';
import { MCP_PRESETS } from '@mitram/core/mcp/presets';
import { confirmMcpTrust } from '@mitram/core/mcp/trustPrompt';
import type { ConfigPort, DiffSide, DiffView, KeyValuePort, PathsPort, PromptsPort } from '@mitram/core/ports';
import { ChangeLog } from '@mitram/core/protocol/changeLog';
import { MAX_LIVE_OUTPUT_CHARS, applyHostEvent } from '@mitram/core/protocol/displayReducer';
import type { ApprovalDecision, HostToWebview, ProcessAction, WebviewToHost } from '@mitram/core/protocol';
import { describeError } from '@mitram/core/providers/ModelProvider';
import { ApprovalLedger } from '@mitram/core/safety/approvalLedger';
import { resolveInWorkspace } from '@mitram/core/safety/workspaceGuard';
import { ChatChangeStore } from '@mitram/core/safety/chatChanges';
import { Checkpoint, withCheckpoint } from '@mitram/core/safety/checkpoints';
import { compileAnchoredPatterns, compilePatterns, describeRule, hasShellSyntax, suggestCommandRule } from '@mitram/core/safety/commandPolicy';
import type { CommandRule } from '@mitram/core/safety/commandPolicy';
import type { NotifyKind } from '@mitram/core/notifications/policy';
import { mcpDestructiveReason } from '@mitram/core/safety/mcpDestructive';
import { createAutoApproval } from '@mitram/core/safety/autoApproval';
import { ChatSessions } from '@mitram/core/session/ChatSessions';
import { DeltaBatcher } from '@mitram/core/session/deltaBatcher';
import { buildProcessList } from '@mitram/core/session/processList';
import { RunQueue } from '@mitram/core/session/RunQueue';
import type { ChatRun, Run } from '@mitram/core/session/runState';
import { CommandRuleStore } from '@mitram/core/storage/commandRules';
import { McpTrustStore } from '@mitram/core/storage/mcpTrust';
import { SecretStore } from '@mitram/core/storage/secrets';
import type { Session } from '@mitram/core/storage/sessions';
import { SessionStore, titleFrom } from '@mitram/core/storage/sessions';
import { readSettings } from '@mitram/core/storage/settings';
import { createDefaultRegistry, createRegistry } from '@mitram/core/tools';
import { nodeFilePort } from '@mitram/core/tools/NodeFilePort';
import { ProcessManager } from '@mitram/core/tools/processes';
import { endpointProblem, transcribe } from '@mitram/core/voice/transcribe';
import { MAX_LISTEN_SECONDS, startVoiceSession, type VoiceSession } from '@mitram/core/voice/voiceServer';
import { looksLikeWav } from '@mitram/core/voice/wav';

/**
 * How often a watched process's output reaches the renderer.
 *
 * A build tool writes in small pieces, many times a second. Sending each one is hundreds of
 * messages a second for output that is read by eye, so they are gathered and sent on a timer —
 * the same 200ms the extension uses, for the same reason.
 */
const PROCESS_FLUSH_MS = 200;

/** A burst of edits is answered once, a moment after the last, since listing changes reads every file. */
const CHANGES_DEBOUNCE_MS = 300;

/**
 * Largest side a diff panel is sent, in characters.
 *
 * Both sides cross IPC and are laid out as a table row per line, so a generated file of several
 * megabytes would stall the window for nothing anyone reads. Past this the panel says the change
 * is too large instead, and Allow and Reject still work.
 */
export const MAX_DIFF_PANEL_CHARS = 1_000_000;

/**
 * The agent, for one window.
 *
 * This is the desktop host's composition root: the counterpart of `activate()` in
 * `src/extension.ts`, and the thing whose absence made this app a shell. It builds the same core
 * pieces that file builds, in the same order, and answers the protocol messages that need a model
 * behind them.
 *
 * What it is **not** is a port of `ChatViewProvider`. That class is 1811 lines and most of them
 * are editor work — diff viewers, tabs, the cursor, a webview's lifecycle — which is why the
 * reusable parts were moved into `core/session` first. This holds the host-shaped remainder:
 * which chat is on screen, how a turn is run, and how the answer reaches the renderer.
 *
 * One of these per window, because one window is one project. That also keeps the app inside an
 * assumption core still makes in a few places: `heldHere` in `mcp/browserProfile.ts`,
 * `thinkingRejected` in `AnthropicProvider.ts` and `tokenCache` in `agent/attachments.ts` are
 * module-level state that would be shared by two agents in one process. Two windows are two
 * processes' worth of isolation only because Electron gives each its own renderer — the main
 * process is shared, so this is a real constraint rather than a note. Running two projects
 * through one `DesktopAgent` would need those three audited first.
 *
 * MCP is wired the way the extension wires it, one `McpManager` per window. That is safe in a
 * shared main process: `heldHere` in `browserProfile.ts` is module-level precisely so that two
 * servers in one process never claim the same browser profile, and here that is two windows.
 * The server list is user-scope settings, shared by every project; whether a project may *run*
 * them is per project, asked once through `confirmMcpTrust`.
 *
 * Deliberately not wired yet, and absent rather than stubbed:
 *
 *   sub-agents     they inherit the registry, so they arrive with it.
 *   retrieval      `Retriever` is host-neutral and cheap to add, but it indexes on first use and
 *                  that deserves its own measurement on a desktop-sized project.
 *
 * Diffs are drawn by the UI itself: there is no diff editor here, so `showDiff` is answered with a
 * `diff` message carrying both sides as text, and the panel is read-only.
 */

/** Everything a window's agent needs from the host around it. */
export interface DesktopAgentDeps {
  /** The project this window shows, or undefined when none is open. */
  projectRoot?: string;
  paths: PathsPort;
  config: ConfigPort;
  /** Per-project state: the "always allow" command rules. */
  projectState: KeyValuePort;
  secrets: SecretStore;
  logger: Logger;
  /** Native dialogs and the key window, for MCP's trust prompt, wizard and keys. */
  prompts: PromptsPort;
  /** The user's browser, for MCP sign-in. Goes through the scheme allowlist. */
  openExternal: (url: string) => Promise<void>;
  /** Shared by every window, so each claims its own numbered Playwright profile in it. */
  browserProfilesDir: string;
  /**
   * This window changed the MCP server list. The list is user-scope and shared, so the other
   * windows' panels are now stale; the host tells them.
   */
  onMcpServersChanged?: () => void;
  /**
   * Opens a file: in the user's editor command at `line` if one is set, otherwise in the OS's
   * default app. Only ever given a path already confined to the project.
   */
  openFile: (abs: string, line: number) => Promise<void>;
  /**
   * Lets this window use the microphone, or stops it. Off unless a recording is in progress: the
   * host's permission handler denies the microphone to a window that has not been asked to record.
   */
  allowMic: (on: boolean) => void;
  /** Moves a file to the recycle bin, for reverting a file the chat created. */
  trash: (abs: string) => Promise<void>;
  /**
   * The approval switches changed, from this window's composer. The host tells every window,
   * because the settings are the user's and every window's buttons and waiting prompts follow them.
   */
  onApprovalSettingsChanged?: () => void;
  /** `/permissions` and the composer's "Manage": the settings window, on its Approvals screen. */
  openApprovals?: () => void;
  /**
   * Something happened the user may want to hear about while looking elsewhere. The host decides
   * whether it becomes a system notification, from the setting and whether the window is in
   * front; the agent only says what happened, in which chat, and whether that chat is on screen.
   */
  notify?: (event: AgentNotice) => void;
  /** Send one message to this window's renderer. */
  send: (message: HostToWebview) => void;
}

/** One thing worth a notification, as the extension words it. */
export interface AgentNotice {
  kind: NotifyKind;
  title: string;
  body: string;
  sessionId: string;
  /** The chat is the one this window shows. */
  onScreen: boolean;
  /** How long the run took, for `done`: a quick answer is not worth a notification. */
  runMs: number;
}

const PAUSED_TEXT: Record<'steps' | 'time' | 'stuck', string> = {
  steps: 'It used all of its steps. Open the chat to continue.',
  time: 'It reached the time limit. Open the chat to continue.',
  stuck: 'It kept repeating one action. Open the chat to guide it.',
};

export class DesktopAgent {
  private readonly store: SessionStore;
  private readonly chatChanges: ChatChangeStore;
  private readonly commandRules: CommandRuleStore;
  private readonly sessions: ChatSessions;
  private readonly queue: RunQueue;
  private readonly approvals: ApprovalLedger;
  private readonly deltas: DeltaBatcher;
  private readonly processes = new ProcessManager();
  private readonly mcpConfig: McpConfigStore;
  private readonly mcpTrust: McpTrustStore;
  private readonly mcp: McpManager;
  /** Servers already asked to sign in, so a run is never held up by the same browser twice. */
  private readonly signInOffered = new Set<string>();
  /** A dictation in the user's browser, in browser mode. */
  private voicePage?: VoiceSession;
  /** Set from asking the window to record until its audio arrives, in endpoint mode. */
  private recording?: NodeJS.Timeout;
  /** A transcription in flight, so a cancel can stop it. */
  private transcribing?: AbortController;
  /** What each finished edit changed, by call id, for "View diff" on its card. */
  private readonly changes = new ChangeLog();
  private changesTimer?: NodeJS.Timeout;
  /** Revert points, per chat, so a whole task can be undone. */
  private readonly checkpoints = new Map<string, Checkpoint>();
  /** The context window of the run in progress, for the usage readout. */
  private contextWindow = 0;
  /** Chats whose run paused, so its end is reported as a pause and not also as finished. */
  private readonly paused = new Set<string>();

  /** The process whose output the panel is showing, or undefined while it is closed. */
  private watchedProcess?: string;
  /** Output waiting to be sent, so a chatty process costs one message rather than hundreds. */
  private processText = '';
  private processTimer?: NodeJS.Timeout;
  /** Stops listening to the process manager when the window closes. */
  private offProcessEvents?: () => void;

  /**
   * This project's settings.
   *
   * Exposed because the key prompt is raised by the host, not by the agent — the key must reach
   * the keychain without passing through the renderer — and which key to ask for depends on the
   * model this project is configured with.
   */
  get config(): ConfigPort {
    return this.deps.config;
  }

  constructor(private readonly deps: DesktopAgentDeps) {
    const storageDir = deps.paths.projectStorageDir();
    this.store = new SessionStore(storageDir);
    this.chatChanges = new ChatChangeStore(path.join(storageDir, 'changes'));
    this.commandRules = new CommandRuleStore(deps.projectState);

    // The server list is the user's; trust is this project's, in host state a repository cannot
    // ship. Both exactly as the extension keeps them.
    this.mcpConfig = new McpConfigStore(deps.config);
    this.mcpTrust = new McpTrustStore(deps.projectState);
    const secrets = deps.secrets;
    this.mcp = new McpManager({
      servers: () => readSettings(deps.config).mcpServers,
      getApiKey: (id) => Promise.resolve(secrets.getMcpKey(id)),
      blocked: () => compileAnchoredPatterns(readSettings(deps.config).blockedMcpTools),
      toolLimit: () => readSettings(deps.config).mcpToolLimit,
      oauth: {
        store: (id) => ({
          load: () => Promise.resolve(secrets.getMcpOAuth(id)),
          save: (json) => Promise.resolve(secrets.setMcpOAuth(id, json)),
          clear: () => Promise.resolve(secrets.clearMcpOAuth(id)),
        }),
        // The loopback redirect is on this machine, so no forwarding: there is no remote window.
        openBrowser: (url) => deps.openExternal(url),
      },
      browserProfilesDir: deps.browserProfilesDir,
      confirmTrust: (servers) => confirmMcpTrust(servers, { trust: this.mcpTrust, prompts: deps.prompts, log: (m) => deps.logger.info(m) }),
      log: (message) => deps.logger.info(message),
      onChange: () => this.postMcpStatus(),
    });

    this.deltas = new DeltaBatcher({
      send: (event) => this.deps.send(event),
      isOnScreen: (session) => this.sessions.isOnScreen(session),
    });

    this.sessions = new ChatSessions({
      store: this.store,
      chatChanges: this.chatChanges,
      stopProcesses: (id) => void this.processes.stopOwner(id),
      log: (message) => this.deps.logger.info(message),
      logError: (message) => this.deps.logger.error(message),
      onShow: () => this.showSession(),
      onSessions: () => this.postSessions(),
      // The task list shows what chats are doing out of sight. This window draws one chat at a
      // time, so there is nothing to update; left as a no-op rather than faked.
      onTasks: () => {},
      resolvePending: (chat, decision) => this.approvals.answerAll(chat, decision),
    });

    this.queue = new RunQueue({
      run: (session, run, isRetry) => this.run(session, run, isRetry),
      chatRun: (session) => this.sessions.chatRun(session),
      resolvePending: (chat, decision) => this.approvals.answerAll(chat, decision),
      onSteering: (chat) => this.postFor(chat.session, { type: 'steering', count: chat.steering.length }),
    });

    this.approvals = new ApprovalLedger({
      // Nothing to clear: with no diff viewer there is no proposal document behind a request.
      onSettle: () => {},
      rememberRule: (rule) => void this.commandRules.add(rule).catch(() => undefined),
    });

    // A process the agent started keeps printing long after the tool call that made it has
    // returned. The panel is how that output stays visible without the transcript scrolling it
    // away, so the list is republished whenever a process starts, exits or is removed.
    this.offProcessEvents = this.processes.onEvent((event) => {
      if (event.type === 'output' && event.id === this.watchedProcess) {
        this.queueProcessOutput(event.text);
        return;
      }
      this.postProcesses();
      // A restart reuses the id but starts a fresh buffer, so the pane has to be reset rather
      // than appended to — otherwise the old run's output stays above the new one.
      if (event.type === 'start' && event.info.id === this.watchedProcess) {
        this.watchProcess(event.info.id);
      }
    });
  }

  // ---------------------------------------------------------------- messages

  /**
   * The host half of the protocol, for everything that needs a model.
   *
   * Messages this host cannot serve are not acknowledged, exactly as before: a window that
   * answers some messages and silently drops others is harder to reason about than one that says
   * plainly what it cannot do. The difference now is that the list of what it cannot do is short.
   */
  async handle(message: WebviewToHost): Promise<void> {
    switch (message.type) {
      case 'ready':
        await this.onReady();
        return;

      case 'sendMessage': {
        const run: Run = {
          text: message.text,
          // There is no editor here, so there is never an active file to include.
          includeActive: false,
          mentions: message.mentions,
          plan: message.plan,
          images: message.images,
          files: message.files,
        };
        await this.send_(run);
        return;
      }

      case 'stop': {
        const chat = this.sessions.activeRun();
        if (!chat) return;
        chat.abort?.abort();
        this.approvals.answerAll(chat, 'reject');
        return;
      }

      case 'approval': {
        const chat = this.sessions.activeRun();
        if (chat) this.approvals.answer(chat, message.id, message.decision);
        return;
      }

      case 'retry': {
        const chat = this.sessions.activeRun();
        const last = chat?.lastRun;
        if (last) await this.queue.start(this.sessions.session, last, true);
        return;
      }

      case 'newChat':
        await this.sessions.newChat();
        return;

      case 'switchSession':
        await this.sessions.switchTo(message.id);
        return;

      case 'deleteSession': {
        // Asked first here, unlike the sidebar: the window puts a delete button on every row of
        // the chat list, where a stray click is easy, and deleting also stops that chat's run and
        // its processes.
        const title = this.sessions.listView().list.find((s) => s.id === message.id)?.title;
        const sure = await this.deps.prompts.confirm('Delete this chat?', {
          detail: title ? `"${title}" and its history will be deleted. Anything it is running is stopped.` : undefined,
          confirmLabel: 'Delete',
          destructive: true,
        });
        if (sure) await this.sessions.delete(message.id);
        return;
      }

      case 'clearBoard': {
        const session = this.sessions.session;
        session.board = emptyBoard();
        await this.store.save(session, true);
        this.deps.send({ type: 'board', board: session.board });
        return;
      }

      case 'watchProcess':
        this.watchProcess(message.id);
        return;

      case 'processAction':
        await this.processAction(message.id, message.action);
        return;

      case 'openFile':
        await this.openFile(message.path, message.line);
        return;
      case 'viewDiff':
        await this.viewDiff(message.id);
        return;
      case 'viewChange':
        await this.viewChange(message.id);
        return;
      case 'viewChatChange':
        await this.viewChatChange(message.path);
        return;
      case 'revert':
        await this.revert();
        return;
      case 'revertChatFile':
        await this.revertChat(message.path);
        return;
      case 'revertChat':
        await this.revertChat();
        return;
      case 'keepChatChanges':
        await this.keepChatChanges();
        return;

      case 'voiceStart':
        await this.startVoice();
        return;
      case 'voiceAudio':
        await this.onVoiceAudio(message.data);
        return;
      case 'voiceCancel':
        this.cancelVoice();
        return;

      case 'mcpRefresh':
        this.postMcpStatus();
        return;
      case 'mcpAdd':
        await this.addMcpServer();
        return;
      case 'mcpRemove':
        await this.removeMcpServer(message.id);
        return;
      case 'mcpEnable':
        await this.mcpConfig.setEnabled(message.id, message.enabled);
        this.deps.onMcpServersChanged?.();
        await this.refreshMcp();
        return;
      case 'mcpSetKey':
        await this.setMcpKey(message.id);
        return;
      case 'mcpSignIn':
        await this.mcp.signIn(message.id);
        this.postMcpStatus();
        return;
      case 'mcpSignOut':
        await this.mcp.signOut(message.id);
        this.postMcpStatus();
        return;
      case 'mcpRestart':
        await this.mcp.restart(message.id);
        this.postMcpStatus();
        return;

      case 'setAgenticMode':
      case 'setAutoApproveAll':
        // `update` always writes the user's own settings: both are read from user scope only, so
        // a repository can neither set them nor be the place they get written.
        await this.deps.config.update(message.type === 'setAgenticMode' ? 'agenticMode' : 'autoApproveAll', message.enabled);
        this.deps.onApprovalSettingsChanged?.();
        return;

      case 'managePermissions':
        this.deps.openApprovals?.();
        return;

      default:
        // Everything else belongs to a feature this host does not have yet.
        return;
    }
  }

  /** First contact: what this host can do, then the chats it already has. */
  private async onReady(): Promise<void> {
    this.deps.send({ type: 'capabilities', capabilities: { openFile: true, showDiff: true } });
    const settings = readSettings(this.deps.config);
    this.deps.send({ type: 'modelInfo', model: settings.model });
    this.postDisplaySettings();
    this.deps.send({
      type: 'contextInfo',
      file: null,
      hasSelection: false,
      hasWorkspace: this.deps.projectRoot !== undefined,
    });
    // Not awaited: first contact should not wait on a `git` process. Until it answers the window
    // shows what it already knows, which is the same as a folder outside a repository shows.
    void this.postWorkspace();

    try {
      await this.sessions.load();
    } catch (error) {
      this.deps.logger.error(`could not load saved chats: ${describeError(error)}`);
    }
    this.showSession();
    this.postSessions();
    this.postMcpStatus();
    // A reloaded window is not a restarted app: processes started before it are still running,
    // and the panel has to say so rather than look empty until the next one starts.
    this.postProcesses();

    // Said once, plainly, rather than left for the user to discover by sending a message into
    // silence. A window with no folder can still hold a conversation, but no tool can run.
    if (this.deps.projectRoot === undefined) {
      this.deps.send({
        type: 'notice',
        text: 'No folder is open, so the agent cannot read or change files. Use File ▸ Open Folder.',
      });
    }
  }

  /** Starts a run for what the user typed, or hands it to the run already working. */
  private async send_(run: Run): Promise<void> {
    const session = this.sessions.session;
    const chat = this.sessions.chatRun(session);

    // A message sent mid-run goes to that run when it can still read it, which is what makes
    // steering feel immediate rather than queued behind the whole turn.
    if (this.queue.canSteer(chat, run)) {
      const active = chat.abort;
      const parts = await gatherContext({
        includeActive: false,
        active: undefined,
        mentions: run.mentions,
        root: this.deps.projectRoot,
      });
      const content = buildUserContent(run.text, parts, '', run.images, run.files);
      this.recordUserMessage(session, run);
      if (this.queue.addSteering(chat, active, run, content)) return;
      // The run ended while that was prepared: fall through and start one of our own.
    }

    await this.queue.start(session, run, false);
  }

  // -------------------------------------------------------------------- runs

  /**
   * One turn, start to finish.
   *
   * Trimmed from `ChatViewProvider.run`, and the shape is deliberately the same so the two can be
   * compared: resolve the provider, build the context, run the loop, record how it ended.
   */
  private async run(session: Session, run: Run, isRetry: boolean): Promise<void> {
    const chat = this.sessions.chatRun(session);
    const settings = readSettings(this.deps.config);
    const root = this.deps.projectRoot;

    const choice = await resolveProvider({ settings, model: settings.model, secrets: this.deps.secrets });
    if (!choice.ok) {
      // `needsSetup` is what makes the UI offer the key prompt instead of just showing red text.
      chat.ended = { kind: 'error', message: choice.message, needsSetup: true };
      this.postFor(session, { type: 'error', message: choice.message, needsSetup: true });
      return;
    }
    // So a key can never appear in a log line, whatever logs it.
    this.deps.logger.addSecret(choice.apiKey);

    const abort = new AbortController();
    chat.abort = abort;
    chat.startedAt = Date.now();
    chat.plan = run.plan;
    chat.lastRun = run;
    chat.ended = undefined;
    chat.touched.clear();
    this.contextWindow = settings.contextWindow;

    const instructionsPromise = root ? loadProjectInstructions(root) : undefined;
    const parts = await gatherContext({ includeActive: false, active: undefined, mentions: run.mentions, root });

    // A run cut off mid-call leaves calls unanswered, and the API rejects every later request in
    // the chat until they are answered.
    const repaired = repairToolPairs(session.history);
    if (repaired > 0) this.deps.logger.info(`repaired ${repaired} unanswered tool call(s) in the history`);

    session.history.push({ role: 'user', content: buildUserContent(run.text, parts, '', run.images, run.files) });
    session.running = true;
    this.sessions.saveProgress(chat);
    if (!isRetry && !run.shown) this.recordUserMessage(session, run);
    // Saved now rather than when the run ends, so the chat is in the list while it works.
    if (!this.store.get(session.id)) {
      void this.store.save(session, this.sessions.isOnScreen(session)).then(() => this.postSessions());
    }

    // MCP servers connect on the first run that needs them, and a failed server costs only its own
    // tools. Not without a folder: no tool runs there, and starting programs for it would be odd.
    // Plan mode keeps read-only tools, and every MCP tool asks for approval, so `readOnly()`
    // leaves them all out.
    const connecting = root !== undefined && this.mcp.configured;
    if (connecting) this.postFor(session, { type: 'statusNote', text: 'Connecting to MCP servers…' });
    const fullRegistry = root !== undefined ? await createRegistry(this.mcp) : createDefaultRegistry();
    if (connecting) {
      this.postFor(session, { type: 'statusNote', text: '' });
      this.offerSignIn();
      this.postMcpStatus();
    }
    const registry = run.plan ? fullRegistry.readOnly() : fullRegistry;
    session.board ??= emptyBoard();
    // A resumed run keeps the earlier revert point, so one long task undoes as a whole.
    const existing = this.checkpoints.get(session.id);
    const checkpoint = run.continueTask && existing ? existing : new Checkpoint();
    this.checkpoints.set(session.id, checkpoint);

    const autoApprove = createAutoApproval({
      settings,
      // Read again per call, so a decision made mid-run applies to the next tool call.
      commandRules: () => this.commandRules.list(),
      mcpReadOnlyTools: () => this.mcp.readOnlyToolNames(),
      liveSettings: () => readSettings(this.deps.config),
      alwaysAllowed: chat.alwaysAllowed,
    });

    this.postFor(session, { type: 'runInProgress', since: chat.startedAt, plan: run.plan });
    this.deps.logger.info(`run start: model=${settings.model} api=${choice.kind} plan=${run.plan} tools=${registry.size}`);

    try {
      await runAgent({
        provider: choice.provider,
        system: buildSystemPrompt({
          root: root ?? null,
          platform: process.platform,
          date: new Date().toISOString().slice(0, 10),
          projectInstructions: instructionsPromise ? await instructionsPromise : null,
          planMode: run.plan,
          subagents: false,
          // Not "inside Visual Studio Code": the model says where it is running when asked.
          host: 'desktop',
          mcpServers: this.mcp.status().filter((s) => s.status === 'ready' && s.toolCount > 0).map((s) => s.id),
        }),
        history: session.history,
        registry,
        ctx: {
          root: root ?? '',
          signal: abort.signal,
          // The checkpoint wrapper is what makes Revert possible: it keeps what each file held
          // before the run touched it.
          files: withCheckpoint(nodeFilePort, checkpoint),
          blockedCommandPatterns: compilePatterns(settings.blockedCommandPatterns),
          board: {
            get: () => session.board ?? emptyBoard(),
            set: (board) => {
              session.board = board;
              this.postFor(session, { type: 'board', board });
            },
          },
          processes: root
            ? {
                owner: session.id,
                start: (command) => this.processes.start(command, root, session.id),
                read: (id, since) => this.processes.read(id, since),
                stop: (id) => this.processes.stop(id),
                list: () => this.processes.list(),
                adopt: (child, command, output, startedAt) =>
                  this.processes.adopt(child, command, root, session.id, output, startedAt),
                write: (id, text) => this.processes.write(id, text),
                restart: (id) => this.processes.restart(id),
              }
            : undefined,
        },
        maxIterations: settings.maxIterations,
        maxRunMs: settings.maxRunMinutes * 60_000,
        verifyBeforeDone: settings.verifyBeforeDone,
        summarizeContext: settings.summarizeContext,
        contextWindow: settings.contextWindow,
        getBoard: () => session.board ?? emptyBoard(),
        onEvent: (event) => this.onAgentEvent(session, event),
        onFileChange: ({ callId, abs, before, after }) => {
          chat.touched.add(abs);
          this.changes.record(callId, { path: this.relative(abs), abs, before, after });
          void this.chatChanges.record(session, abs, before).then(() => {
            if (this.sessions.isOnScreen(session)) this.postChatChanges();
          });
        },
        isAutoApproved: autoApprove,
        requestApproval: (request) => this.askApproval(chat, request, abort.signal),
        interrupt: () => chat.steerSignal.signal,
        takeMessages: () => this.queue.takeSteering(chat).map(({ content }) => ({ role: 'user', content })),
      });
      chat.lastRun = undefined;
      chat.ended = { kind: 'done' };
      if (!this.paused.delete(session.id)) this.notify(session, 'done', 'M.I.T.R.A.M finished', session.title, Date.now() - chat.startedAt);
    } catch (error) {
      const message = describeError(error);
      // A stop is the user's own doing, not a failure to report as one.
      if (!abort.signal.aborted) {
        this.deps.logger.error(`run failed: ${message}`);
        chat.ended = { kind: 'error', message, needsSetup: false };
        this.postFor(session, { type: 'error', message });
        this.notify(session, 'error', 'M.I.T.R.A.M hit an error', `${session.title}: ${message}`);
      }
      this.paused.delete(session.id);
    } finally {
      // Whatever happened, the chat must stop looking busy and must be saved.
      if (chat.abort === abort) chat.abort = undefined;
      session.running = false;
      this.deltas.flush();
      this.sessions.cancelProgressSave(session.id);
      this.approvals.forget(chat);
      this.postFor(session, { type: 'streamEnd' });
      if (!chat.deleted) {
        await this.store
          .save(session, this.sessions.isOnScreen(session))
          .catch((error) => this.deps.logger.error(`could not save the chat: ${describeError(error)}`));
        this.postSessions();
      }
      if (this.sessions.isOnScreen(session)) {
        this.postCheckpoint();
        this.postChatChanges();
      }
      // A run is the one thing that plausibly moved the branch — the agent may have switched it
      // itself. Not awaited, for the same reason as on first contact.
      void this.postWorkspace();
    }
  }

  /**
   * Asks the user about one tool call.
   *
   * The command rule is worked out here and sent as a label, so the UI can only accept or decline
   * the rule this host suggested rather than naming one of its own.
   */
  private askApproval(chat: ChatRun, request: ApprovalRequest, signal: AbortSignal): Promise<ApprovalDecision> {
    const name = request.tool.name;
    const rule =
      name === 'run_command'
        ? suggestCommandRule(String((request.input as { command?: unknown } | null)?.command ?? ''))
        : null;
    if (rule) {
      this.emit(chat.session, {
        type: 'toolAllowRule',
        id: request.id,
        label: describeRule(rule),
        usesShell: hasShellSyntax(rule.command),
      });
    }
    // Agentic mode let every other MCP call through: say why this one still asks.
    if (isMcpToolName(name) && readSettings(this.deps.config).agenticMode) {
      const reason = mcpDestructiveReason(name, request.input, this.mcp.readOnlyToolNames());
      if (reason) this.emit(chat.session, { type: 'toolWarning', id: request.id, text: `Agentic mode still asks for this call: ${reason}.` });
    }
    chat.pendingTools.set(request.id, request);
    // The agent is blocked until the user answers, so they are told even from another window.
    const onScreen = this.sessions.isOnScreen(chat.session);
    this.notify(chat.session, 'approval', 'M.I.T.R.A.M needs your approval', onScreen ? request.summary : `${chat.session.title}: ${request.summary}`);
    return this.approvals.wait({ chat, id: request.id, toolName: name, rule, signal });
  }

  /** Agent events, translated into what the UI draws. */
  private onAgentEvent(session: Session, event: AgentEvent): void {
    switch (event.type) {
      case 'text':
        this.emit(session, { type: 'streamDelta', text: event.text });
        return;
      case 'thinking':
        this.emit(session, { type: 'thinkingDelta', text: event.text, at: Date.now() });
        return;
      case 'tool_start':
        this.emit(session, { ...event, type: 'toolStart' });
        return;
      case 'tool_update':
        this.emit(session, { ...event, type: 'toolUpdate' });
        return;
      case 'tool_output':
        this.emit(session, { ...event, type: 'toolOutput' });
        return;
      case 'notice':
        this.emit(session, { type: 'notice', text: event.text });
        return;
      case 'budget':
        this.deps.logger.info(`run paused: ${event.reason} after ${event.steps} steps`);
        this.postFor(session, { type: 'budgetReached', reason: event.reason, steps: event.steps });
        this.paused.add(session.id);
        this.notify(session, 'paused', 'M.I.T.R.A.M paused', `${session.title}: ${PAUSED_TEXT[event.reason]}`);
        return;
      case 'usage': {
        const u = event.usage;
        this.postFor(session, {
          type: 'usage',
          contextTokens: u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens,
          outputTokens: u.outputTokens,
          cacheReadTokens: u.cacheReadTokens,
          cacheWriteTokens: u.cacheWriteTokens,
          contextWindow: this.contextWindow,
        });
        return;
      }
    }
  }

  // ------------------------------------------------------------------ to the UI

  /**
   * Records an event in the transcript and sends it on.
   *
   * The transcript is updated whether or not the chat is on screen — that is what lets a chat
   * keep filling in while the user looks at another one — and only the chat on screen is sent
   * anything. Streamed text goes through the batcher instead, which does the same two things.
   */
  private emit(session: Session, event: HostToWebview): void {
    if (event.type === 'streamDelta' || event.type === 'thinkingDelta') {
      this.deltas.queue(session, event);
      return;
    }
    this.deltas.flush();
    session.display = applyHostEvent(session.display, event);
    if (this.sessions.isOnScreen(session)) this.deps.send(event);
  }

  /** Sends only if this chat is the one on screen. For messages that are not transcript. */
  private postFor(session: Session, message: HostToWebview): void {
    if (this.sessions.isOnScreen(session)) this.deps.send(message);
  }

  /**
   * Puts what the user said into the transcript.
   *
   * Pushed straight onto `display` rather than sent as an event, because there is no host event
   * for it: the UI has already drawn the message optimistically, and this is the host's copy for
   * when the chat is reloaded. The attached file contents are dropped on the way in — the
   * transcript only shows that something was attached, and the data is in the history.
   */
  private recordUserMessage(session: Session, run: Run): void {
    session.display.push({
      role: 'user',
      text: run.text,
      ...(run.images.length ? { images: run.images } : {}),
      ...(run.files.length ? { files: run.files.map((f) => ({ ...f, data: '' })) } : {}),
    });
    // The first message names the chat, which is what the user picks it out by in the list.
    if (session.display.length === 1) session.title = titleFrom(run.text || run.files[0]?.name || 'Image');
  }

  /** Draws the chat now on screen, from the top. */
  private showSession(): void {
    const session = this.sessions.session;
    this.deltas.flush();
    this.deps.send({ type: 'loadMessages', messages: session.display });
    this.deps.send({ type: 'board', board: session.board ?? emptyBoard() });
    const chat = this.sessions.runs.get(session.id);
    if (chat?.abort) this.deps.send({ type: 'runInProgress', since: chat.startedAt, plan: chat.plan });
    if (chat) chat.unread = false;
    this.postCheckpoint();
    this.postChatChanges();
  }

  private postSessions(): void {
    const { list, activeId } = this.sessions.listView();
    this.deps.send({ type: 'sessions', list, activeId });
  }

  /**
   * The folder this window is working in, and the branch it is on.
   *
   * Sent on first contact and again when a run ends, which is when a branch realistically moves —
   * the agent itself may have switched one. Not awaited by its callers: the title should not wait
   * on a `git` process, and until it answers the window shows the folder with no branch, which is
   * what a folder outside a repository shows anyway.
   */
  private async postWorkspace(): Promise<void> {
    const root = this.deps.projectRoot;
    if (root === undefined) {
      this.deps.send({ type: 'workspace', name: null, branch: null });
      return;
    }
    // `basename` of a path with a trailing separator is empty, and a root directory has no name
    // at all; in both cases the full path says more than an empty pill would.
    const name = path.basename(root) || root;
    const branch = await gitBranch(root).catch(() => undefined);
    this.deps.send({ type: 'workspace', name, branch: branch ?? null });
  }

  /**
   * The processes this window owns, as the panel shows them.
   *
   * Each carries the title of the chat that started it, so a process outliving the conversation
   * that asked for it can still be traced back to one.
   */
  private postProcesses(): void {
    const list = buildProcessList(this.processes.list(), this.sessions.session, (owner) => this.store.get(owner)?.title);
    this.deps.send({ type: 'processes', list });
  }

  /**
   * Follows one process's output, or none when the pane is closed.
   *
   * The buffer held by the manager is sent first, with `reset`, so opening the pane shows what
   * has already been printed rather than only what happens next. Anything pending from a process
   * watched before is dropped: it belongs to a different pane.
   */
  private watchProcess(id?: string): void {
    clearTimeout(this.processTimer);
    this.processTimer = undefined;
    this.processText = '';
    this.watchedProcess = id;
    if (id === undefined) return;

    const output = this.processes.read(id);
    if (!output) return;
    this.deps.send({
      type: 'processOutput',
      id,
      // A process that has been running for an hour can hold far more than a pane can show, so
      // only the tail is sent — the same limit the transcript uses for live output.
      text: output.text.slice(-MAX_LIVE_OUTPUT_CHARS),
      reset: true,
    });
  }

  /** Gathers output and sends it on a timer, rather than once per write. */
  private queueProcessOutput(text: string): void {
    this.processText += text;
    this.processTimer ??= setTimeout(() => {
      this.processTimer = undefined;
      const id = this.watchedProcess;
      const pending = this.processText;
      this.processText = '';
      if (id !== undefined && pending) this.deps.send({ type: 'processOutput', id, text: pending });
    }, PROCESS_FLUSH_MS);
  }

  /**
   * What the buttons on a process row do.
   *
   * `terminal` is missing on purpose. It opens a process in the editor's terminal, which this
   * host has none of — so it is not claimed in `capabilities`, and the panel draws no button for
   * it. Handling it here would be answering a message the renderer has no way to send.
   */
  private async processAction(id: string, action: ProcessAction): Promise<void> {
    switch (action) {
      case 'stop':
        await this.processes.stop(id);
        return;
      case 'restart':
        await this.processes.restart(id);
        return;
      case 'remove':
        // Stopping and exiting raise events of their own; forgetting a dead process does not.
        if (this.processes.remove(id)) this.postProcesses();
        return;
      default:
        return;
    }
  }

  /**
   * Stops everything this window owns.
   *
   * The processes matter most: a dev server the agent started is a child of this app, and
   * closing the window without stopping it leaves it running with no way to reach it.
   */
  dispose(): void {
    for (const chat of this.sessions.runs.values()) {
      chat.abort?.abort();
      this.approvals.answerAll(chat, 'reject');
    }
    this.deltas.flush();
    // Both before the manager goes: a pending flush would reach a window that has gone, and the
    // listener holds this agent alive through the manager it no longer owns.
    clearTimeout(this.processTimer);
    clearTimeout(this.changesTimer);
    this.offProcessEvents?.();
    this.processes.dispose();
    // Stdio servers are child processes of this app; a window closing must not leave them behind.
    void this.mcp.dispose();
    // And a dictation must not keep a page, a server or the microphone open.
    this.cancelVoice(false);
  }

  // ------------------------------------------------------------------- voice

  /**
   * Starts a dictation, deciding per press from the settings as they are now.
   *
   * **Endpoint mode records in this window.** That is what a desktop app buys over a webview: the
   * page can use the microphone itself, so there is no localhost server and no browser tab. The
   * window records and sends a WAV; this process adds the key and transcribes it, so the key never
   * reaches the renderer.
   *
   * **Browser mode still opens a page in the user's browser**, the same one the extension uses.
   * Chromium's speech recognition exists in Electron but does not work — it starts, then fails
   * with `network`, because it depends on keys only Google's own Chrome builds carry. Measured in
   * this window, not assumed.
   */
  private async startVoice(): Promise<void> {
    this.cancelVoice(false);
    const { voice } = readSettings(this.deps.config);
    const configured = voice.endpoint ? endpointProblem(voice.endpoint) === null : false;

    if (voice.provider === 'endpoint') {
      if (!configured) {
        this.deps.send({ type: 'voiceError', message: endpointProblem(voice.endpoint) ?? 'No transcription endpoint is set.' });
        return;
      }
      this.deps.allowMic(true);
      // The window stops itself at the limit; this covers a window that never answers at all,
      // so the microphone cannot stay allowed for ever.
      this.recording = setTimeout(() => this.cancelVoice(), (MAX_LISTEN_SECONDS + 30) * 1000);
      this.deps.send({ type: 'voiceState', state: 'listening' });
      this.deps.send({ type: 'voiceRecord', maxSeconds: MAX_LISTEN_SECONDS });
      return;
    }

    const apiKey = configured ? await this.deps.secrets.getVoiceKey() : undefined;
    if (apiKey) this.deps.logger.addSecret(apiKey);
    let session: VoiceSession;
    try {
      session = await startVoiceSession({
        mode: 'browser',
        language: voice.language,
        // The endpoint is the page's fallback for a browser with no speech recognition.
        transcribe: configured
          ? (wav, signal) => transcribe(wav, { endpoint: voice.endpoint, apiKey, model: voice.model, language: voice.language.split('-')[0] }, signal)
          : undefined,
      });
    } catch (error) {
      this.deps.logger.error(`voice: could not start (${describeError(error)})`);
      this.deps.send({ type: 'voiceError', message: 'Could not start voice input on this machine.' });
      return;
    }
    this.voicePage = session;
    try {
      await this.deps.openExternal(session.url);
    } catch {
      session.cancel();
      this.voicePage = undefined;
      this.deps.send({ type: 'voiceError', message: 'Could not open your browser.' });
      return;
    }
    this.deps.send({ type: 'voiceState', state: 'listening' });
    session.result
      .then(
        (text) => {
          if (this.voicePage === session) this.deps.send({ type: 'voiceResult', text });
        },
        (error: Error) => {
          // A cancel is the user's own choice, not a failure.
          if (this.voicePage === session && error.message !== 'Cancelled') this.deps.send({ type: 'voiceError', message: error.message });
        },
      )
      .finally(() => {
        if (this.voicePage !== session) return;
        this.voicePage = undefined;
        this.deps.send({ type: 'voiceState', state: 'idle' });
      });
  }

  /**
   * The window's recording, transcribed here.
   *
   * Accepted only while one was asked for: a renderer cannot make this process send audio to an
   * endpoint, with the user's key attached, just by posting some. The bytes are checked again even
   * though the protocol validator already has, because this is the last stop before the network.
   */
  private async onVoiceAudio(data: string): Promise<void> {
    if (this.recording === undefined) return;
    clearTimeout(this.recording);
    this.recording = undefined;
    this.deps.allowMic(false);

    const wav = Buffer.from(data, 'base64');
    if (!looksLikeWav(wav)) {
      this.deps.send({ type: 'voiceError', message: 'The recording could not be read.' });
      this.deps.send({ type: 'voiceState', state: 'idle' });
      return;
    }

    const { voice } = readSettings(this.deps.config);
    const apiKey = await this.deps.secrets.getVoiceKey();
    if (apiKey) this.deps.logger.addSecret(apiKey);
    const abort = new AbortController();
    this.transcribing = abort;
    try {
      const text = await transcribe(wav, { endpoint: voice.endpoint, apiKey, model: voice.model, language: voice.language.split('-')[0] }, abort.signal);
      if (this.transcribing === abort) this.deps.send({ type: 'voiceResult', text });
    } catch (error) {
      if (this.transcribing === abort && !abort.signal.aborted) this.deps.send({ type: 'voiceError', message: describeError(error) });
    } finally {
      if (this.transcribing === abort) {
        this.transcribing = undefined;
        this.deps.send({ type: 'voiceState', state: 'idle' });
      }
    }
  }

  /** Stops whatever dictation is in progress, and always gives the microphone back. */
  private cancelVoice(notify = true): void {
    const active = this.voicePage !== undefined || this.recording !== undefined || this.transcribing !== undefined;
    this.voicePage?.cancel();
    this.voicePage = undefined;
    clearTimeout(this.recording);
    this.recording = undefined;
    this.transcribing?.abort();
    this.transcribing = undefined;
    this.deps.allowMic(false);
    if (active && notify) this.deps.send({ type: 'voiceState', state: 'idle' });
  }

  // ------------------------------------------------------- changes and diffs

  /** Project-relative, for what the UI shows and sends back. */
  private relative(abs: string): string {
    const root = this.deps.projectRoot;
    return root ? path.relative(root, abs) : abs;
  }

  /**
   * Opens a project file in the OS's default app.
   *
   * The path comes from the renderer, so it is confined to the project before anything reaches
   * the OS. `shell.openPath` opens whatever it is given with the default handler, and on Windows
   * that *runs* an executable — so an unconfined path would let a compromised renderer start any
   * program on the machine. The extension resolves the same way, for the same reason.
   */
  private async openFile(rel: string, line: number): Promise<void> {
    const root = this.deps.projectRoot;
    const abs = root ? await resolveInWorkspace(root, rel).catch(() => null) : null;
    if (!abs || !existsSync(abs)) return;
    await this.deps.openFile(abs, line).catch((error) => this.deps.logger.warn(`could not open ${rel}: ${describeError(error)}`));
  }

  /** The files the last turn changed, for the Revert button. */
  private postCheckpoint(): void {
    const checkpoint = this.checkpoints.get(this.sessions.session.id);
    const root = this.deps.projectRoot;
    this.deps.send({ type: 'checkpoint', files: checkpoint && root ? checkpoint.paths().map((p) => path.relative(root, p)) : [] });
  }

  /** Every file the chat on screen changed, debounced: working it out reads each file. */
  private postChatChanges(): void {
    clearTimeout(this.changesTimer);
    this.changesTimer = setTimeout(() => void this.sendChatChanges(), CHANGES_DEBOUNCE_MS);
  }

  private async sendChatChanges(): Promise<void> {
    const session = this.sessions.session;
    try {
      const files = await this.chatChanges.summarize(session, nodeFilePort);
      // The user may have switched chats while the files were read.
      if (!this.sessions.isOnScreen(session)) return;
      this.deps.send({ type: 'chatChanges', files: files.map(({ abs, ...rest }) => ({ path: this.relative(abs), ...rest })) });
    } catch (error) {
      this.deps.logger.error(`could not list the chat's changes: ${describeError(error)}`);
    }
  }

  /** The chat's entry for a path the UI sent back. Only files the chat recorded can be named. */
  private chatEntry(rel: string): string | undefined {
    return this.sessions.session.changes?.find((c) => this.relative(c.abs) === rel)?.abs;
  }

  /** A change still waiting for approval, as it would be if allowed. */
  private async viewDiff(id: string): Promise<void> {
    const request = this.sessions.runs.get(this.sessions.session.id)?.pendingTools.get(id);
    const root = this.deps.projectRoot;
    if (!request?.tool.propose || !root) return;
    try {
      const change = await request.tool.propose(request.input, { root, signal: new AbortController().signal, files: nodeFilePort });
      await this.showDiff(proposedChangeView(change, id), id);
    } catch (error) {
      await this.deps.prompts.message('warn', `Can't preview this change: ${describeError(error)}`);
    }
  }

  /** What a finished edit changed. Both sides are snapshots from when it ran. */
  private async viewChange(id: string): Promise<void> {
    const [change] = this.changes.get(id);
    if (!change) {
      await this.deps.prompts.message(
        'info',
        'This change is no longer available. Diffs are kept until the window is closed, and are skipped for very large files.',
      );
      return;
    }
    await this.showDiff(loggedChangeView(change, id));
  }

  /** One file, from before the chat to now. */
  private async viewChatChange(rel: string): Promise<void> {
    const abs = this.chatEntry(rel);
    if (!abs) return;
    const original = await this.chatChanges.original(this.sessions.session, abs);
    if (original === undefined) {
      await this.deps.prompts.message('info', `${rel} was too large to keep its earlier version, so there is no diff.`);
      return;
    }
    await this.showDiff(chatChangeView({ path: rel, abs, original, exists: existsSync(abs), chatId: this.sessions.session.id }));
  }

  /**
   * Draws a diff in the window, which has no editor to open one in.
   *
   * A side that is the live file is read now, so this is a snapshot: the panel is read-only, and
   * that is the one thing the extension's diff editor can do that this cannot.
   */
  private async showDiff(view: DiffView, approvalId?: string): Promise<void> {
    const sizeOf = async (side: DiffSide) =>
      side.kind === 'text' ? side.text.length : await stat(side.abs).then((s) => s.size, () => 0);
    const largest = Math.max(await sizeOf(view.left), await sizeOf(view.right));
    const base = { path: view.path, what: view.what, ...(approvalId ? { approvalId } : {}) };
    if (largest > MAX_DIFF_PANEL_CHARS) {
      this.deps.send({ type: 'diff', diff: { ...base, before: '', after: '', tooLarge: largest } });
      return;
    }
    const read = async (side: DiffSide) => (side.kind === 'text' ? side.text : await readFile(side.abs, 'utf8').catch(() => ''));
    const [before, after] = await Promise.all([read(view.left), read(view.right)]);
    this.deps.send({ type: 'diff', diff: { ...base, before, after } });
  }

  /** Undoes the last turn's edits, leaving alone any file changed since. */
  private async revert(): Promise<void> {
    const session = this.sessions.session;
    const checkpoint = this.checkpoints.get(session.id);
    const root = this.deps.projectRoot;
    if (!checkpoint || !root || checkpoint.size === 0) return;

    const rel = (paths: string[]) => paths.map((p) => path.relative(root, p));
    const { restored, conflicts } = await checkpoint.restore(nodeFilePort);

    const parts: string[] = [];
    if (restored.length) parts.push(`Reverted ${restored.length} file${restored.length === 1 ? '' : 's'}: ${rel(restored).join(', ')}.`);
    if (conflicts.length) {
      parts.push(
        `Left ${rel(conflicts).join(', ')} alone because ${conflicts.length === 1 ? 'it was' : 'they were'} changed after the agent edited ${conflicts.length === 1 ? 'it' : 'them'}.`,
      );
    }
    this.emit(session, { type: 'notice', text: parts.join(' ') });
    if (restored.length) {
      // Told to the model, so it does not build on edits that are gone.
      session.history.push({
        role: 'user',
        content: `[The user reverted your file changes from the previous turn: ${rel(restored).join(', ')}. Those files are back to their earlier content.]`,
      });
    }
    if (checkpoint.size === 0) this.checkpoints.delete(session.id);
    await this.store.save(session);
    this.postCheckpoint();
    this.postChatChanges();
  }

  /**
   * Puts one file, or every file, back as it was before the chat. Files the chat created go to
   * the recycle bin rather than being deleted, so a mistaken revert can still be recovered.
   */
  private async revertChat(rel?: string): Promise<void> {
    const session = this.sessions.session;
    if (this.sessions.runs.get(session.id)?.abort) {
      await this.deps.prompts.message('info', 'Stop the agent or wait for it to finish before reverting.');
      return;
    }
    const targets = rel === undefined ? (session.changes ?? []).map((c) => c.abs) : [this.chatEntry(rel)].filter((a): a is string => !!a);
    if (targets.length === 0) return;
    if (rel === undefined) {
      const ok = await this.deps.prompts.confirm(
        `Revert ${targets.length} file${targets.length === 1 ? '' : 's'} to how ${targets.length === 1 ? 'it was' : 'they were'} before this chat?`,
        {
          confirmLabel: 'Revert',
          detail: 'Edits you made to these files since are reverted too. Files this chat created are moved to the recycle bin.',
          destructive: true,
        },
      );
      if (!ok) return;
    }

    const port = { ...nodeFilePort, remove: (abs: string) => this.deps.trash(abs) };
    const reverted: string[] = [];
    const skipped: string[] = [];
    for (const abs of targets) {
      try {
        if (await this.chatChanges.revert(session, abs, port)) reverted.push(this.relative(abs));
        else skipped.push(this.relative(abs));
      } catch (error) {
        this.deps.logger.error(`revert ${this.relative(abs)} failed: ${describeError(error)}`);
        skipped.push(this.relative(abs));
      }
    }

    const parts: string[] = [];
    if (reverted.length) parts.push(`Reverted ${reverted.length} file${reverted.length === 1 ? '' : 's'} to before this chat: ${reverted.join(', ')}.`);
    if (skipped.length) parts.push(`Could not revert ${skipped.join(', ')}.`);
    this.emit(session, { type: 'notice', text: parts.join(' ') });
    if (reverted.length) {
      session.history.push({
        role: 'user',
        content: `[The user reverted these files to how they were before this conversation: ${reverted.join(', ')}. Your earlier changes to them are gone.]`,
      });
    }
    // The last turn's revert point would now try to undo changes that are no longer there.
    if (rel === undefined) this.checkpoints.delete(session.id);
    await this.store.save(session);
    this.postCheckpoint();
    this.postChatChanges();
  }

  /** Accepts the chat's changes as they are: the list and the last turn's revert point are cleared. */
  private async keepChatChanges(): Promise<void> {
    const session = this.sessions.session;
    await this.chatChanges.forget(session);
    this.checkpoints.delete(session.id);
    await this.store.save(session);
    this.postCheckpoint();
    this.postChatChanges();
  }

  /**
   * The settings window saved. The next run reads settings fresh anyway; this keeps the model
   * name on screen right, since this project may not override it.
   */
  settingsChanged(): void {
    this.deps.send({ type: 'modelInfo', model: readSettings(this.deps.config).model });
    this.postDisplaySettings();
    // Prompts already on screen would otherwise keep waiting for an answer the user has just said
    // they no longer want to give. Every chat in this window, not only the one on screen.
    if (readSettings(this.deps.config).autoApproveAll) {
      for (const chat of this.sessions.runs.values()) this.approvals.answerAll(chat, 'approve');
    }
  }

  private notify(session: Session, kind: NotifyKind, title: string, body: string, runMs = 0): void {
    this.deps.notify?.({ kind, title, body, sessionId: session.id, onScreen: this.sessions.isOnScreen(session), runMs });
  }

  /** The composer's Agentic and Auto buttons, and how tool calls are drawn. */
  private postDisplaySettings(): void {
    const settings = readSettings(this.deps.config);
    this.deps.send({
      type: 'displaySettings',
      collapseToolCalls: settings.collapseToolCalls,
      agenticMode: settings.agenticMode,
      autoApproveAll: settings.autoApproveAll,
    });
  }

  /** This project's "always allow" command rules, for the settings window's Approvals screen. */
  allowedCommands(): CommandRule[] {
    return this.commandRules.list();
  }

  /** Forgets one rule. Given the rule itself, never an index the renderer chose. */
  async forgetCommand(rule: CommandRule): Promise<void> {
    await this.commandRules.remove(rule);
  }

  // --------------------------------------------------------------------- MCP

  /** Reconnects after the server list changed, here or in another window, and redraws the panel. */
  async refreshMcp(): Promise<void> {
    await this.mcp.refresh();
    this.postMcpStatus();
  }

  /** Sends the MCP panel fresh data. Called by the manager whenever a server's state changes. */
  private postMcpStatus(): void {
    const servers = this.mcp.status();
    const ids = servers.map((s) => s.id);
    void Promise.all([this.deps.secrets.mcpKeysPresent(ids), this.deps.secrets.mcpOAuthPresent(ids)])
      .then(([stored, signedIn]) => {
        this.deps.send({
          type: 'mcpStatus',
          servers: servers.map((s) => ({ ...s, hasKey: stored.has(s.id), signedIn: signedIn.has(s.id) })),
          presets: MCP_PRESETS.map(({ id, label, description, secret }) => ({ id, label, description, needsKey: !!secret })),
          problems: this.mcpConfig.list().problems,
        });
      })
      .catch((error) => this.deps.logger.error(`mcp: could not read stored keys: ${describeError(error)}`));
  }

  /**
   * The "Add MCP server" wizard, through native dialogs and the key window.
   *
   * The flow is core's, the same one the extension runs. Its key prompt is `PromptsPort.input`,
   * which on this host is a window of its own, so a server's key never passes through the chat
   * renderer on its way to the keychain.
   */
  private async addMcpServer(): Promise<void> {
    const added = await addMcpServer({
      prompts: this.deps.prompts,
      store: this.mcpConfig,
      saveKey: (id, key) => this.deps.secrets.setMcpKey(id, key),
      pathEnv: { platform: process.platform, home: os.homedir(), env: process.env, base: this.deps.projectRoot },
      isDirectory,
      platform: process.platform,
      env: process.env,
    });
    if (!added) return;

    // A server the user just added is one they mean to run, in this project.
    this.mcp.resetTrust();
    await this.mcpTrust.set(true);
    this.deps.onMcpServersChanged?.();
    await this.refreshMcp();
    // Signing in now rather than on the first message, which would stall a run on a browser.
    if (this.mcpConfig.list().servers.find((s) => s.id === added)?.auth?.kind === 'oauth') {
      await this.mcp.signIn(added);
      this.postMcpStatus();
    }
  }

  /** Sets or replaces one server's key, through the key window, then reconnects it. */
  private async setMcpKey(id: string): Promise<void> {
    if (!this.mcp.status().some((s) => s.id === id)) return;
    const key = await this.deps.prompts.input({
      title: `API key for ${id}`,
      prompt: 'Stored in your operating system\u2019s keychain, never in settings.json.',
      password: true,
      validate: (text) => (text.trim() ? undefined : 'A key is required.'),
    });
    if (key === undefined) return;
    await this.deps.secrets.setMcpKey(id, key.trim());
    this.deps.logger.addSecret(key.trim());
    await this.mcp.restart(id);
    this.postMcpStatus();
  }

  /** Removes a server after asking, and forgets its key and sign-in. */
  private async removeMcpServer(id: string): Promise<void> {
    if (!this.mcpConfig.has(id)) return;
    const ok = await this.deps.prompts.confirm(`Remove the MCP server "${id}"?`, {
      confirmLabel: 'Remove',
      detail: 'Its settings entry and any stored API key are deleted. You can add it again later.',
      destructive: true,
    });
    if (!ok) return;
    await this.mcpConfig.remove(id);
    // A key left behind would quietly reauthenticate a server added again under the same name.
    await this.deps.secrets.clearMcpKey(id);
    await this.deps.secrets.clearMcpOAuth(id);
    this.deps.onMcpServersChanged?.();
    await this.refreshMcp();
  }

  /** Servers that need a sign-in, offered once each, never awaited by the run that found them. */
  private offerSignIn(): void {
    for (const server of this.mcp.status()) {
      if (server.status !== 'needs-auth' || this.signInOffered.has(server.id)) continue;
      this.signInOffered.add(server.id);
      void this.deps.prompts
        .message('info', `The MCP server "${server.id}" needs you to sign in. Its tools are off until you do.`, 'Sign in')
        .then((choice) => {
          if (choice === 'Sign in') return this.mcp.signIn(server.id).then(() => this.postMcpStatus());
        })
        .catch((error) => this.deps.logger.error(`mcp: sign-in for ${server.id} failed: ${describeError(error)}`));
    }
  }
}

function isDirectory(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}
