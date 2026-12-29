import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeTheme,
  Notification,
  safeStorage,
  session,
  shell,
  type BrowserWindowConstructorOptions,
  type IpcMainEvent,
} from 'electron';
import { Logger } from '@mitram/core/logging';
import { McpConfigStore } from '@mitram/core/mcp/McpConfigStore';
import type { ConfigPort } from '@mitram/core/ports';
import { isWebviewToHost, type WebviewToHost } from '@mitram/core/protocol';
import { usesOpenAI } from '@mitram/core/providers/OpenAIProvider';
import { SecretStore } from '@mitram/core/storage/secrets';
import { readSettings } from '@mitram/core/storage/settings';
import { DesktopAgent } from './agent';
import { editorArgv, startDetached } from './editorCommand';
import { noticeText, shouldNotify } from './notify';
import type { AgentNotice } from './agent';
import { buildMenuTemplate, buildWorkspaceMenuTemplate, README_URL } from './menu';
import { addRecent, folderFromArgv, MAX_RECENTS, pruneMissing, readRecents, recentLabels, RECENTS_KEY, windowTitle } from './projects';
import { isSafeExternal, permissionAllowed } from './safety';
import { createConfigPort, PROJECT_SETTINGS } from './ports/config';
import { createEditorPort } from './ports/editor';
import { createPromptsPort } from './ports/prompts';
import { createSecretsPort } from './ports/secrets';
import { createKeyValuePort, createPathsPort, ensureStorageDirs, projectKey } from './ports/storage';
import { createSystemPort } from './ports/system';
import { loginShellPath } from './shellPath';
import { createSettingsWindow, needsProvider, type SettingsWindow } from './settingsWindow';

/**
 * The Electron main process.
 *
 * It opens a window, loads the same renderer bundle the extension loads, and runs the agent from
 * `packages/core` behind it. A window now answers a message with a model, reads and edits files
 * under the project it holds, and asks before anything that changes the machine.
 *
 * What it still does not have is listed in `agent.ts`, and absent rather than stubbed: a terminal
 * emulator and a diff viewer. The rule from when this was a shell still
 * applies — a window that acknowledged a message it cannot serve would look functional when it is
 * not — so those are the capabilities this host does not claim.
 */

/** Built once. Both are stateless, so there is no reason for a window to own them. */
const editor = createEditorPort();
const system = createSystemPort();

/**
 * Prompts belong to the window that raised them, so a prompt is modal to the right project.
 *
 * Raised while another project's window has focus, a prompt parented to that one would block the
 * window the user is working in and leave the window that asked sitting there unanswered.
 */
const prompts = createPromptsPort(() => BrowserWindow.getFocusedWindow() ?? undefined);

/** Where the staged renderer lives, next to the compiled main process. See `scripts/stage.mjs`. */
const RENDERER = path.join(__dirname, 'index.html');
const PRELOAD = path.join(__dirname, 'preload.js');

/**
 * Which project each window is showing.
 *
 * Keyed by `WebContents.id` rather than the window, because that is what a message arriving on
 * IPC identifies itself by: `handleMessage` gets an event, not a window. One window per project
 * is the whole point — two projects open at once must not share storage — so this is what makes
 * a window's `PathsPort` its own rather than the app's.
 */
const projectByWebContents = new Map<number, string>();

/**
 * The agent behind each window, keyed the same way and for the same reason.
 *
 * One per window, because one window is one project: the agent holds that project's chats, its
 * "always allow" rules and the processes it started, none of which may leak into another
 * project. It also keeps the app inside an assumption core still makes — see the note on
 * module-level state in `agent.ts`.
 */
const agentByWebContents = new Map<number, DesktopAgent>();

/**
 * The windows that may use the microphone right now: those whose agent has started a recording
 * and not yet received it. Read by the permission handler, so a window that was not asked to
 * record is refused the microphone even if its renderer asks.
 */
const micAllowed = new Set<number>();

/** Shared by every project on this machine: the recents list, and nothing else yet. */
let globalState: ReturnType<typeof createKeyValuePort>;

/**
 * Settings with no project behind them.
 *
 * Used only when a key is asked for from a window that has no agent — a window still opening, or
 * one being closed. It reads the user scope alone, which is the right scope for the model name
 * anyway: no project may change where an API key is sent.
 */
let globalConfig: ConfigPort;

/**
 * Secrets are the app's, not a project's.
 *
 * An API key belongs to the person, so opening a second folder must not ask for it again. The
 * store is shared; everything else a window holds is its own.
 */
let secrets: SecretStore;

/**
 * Where the endpoint, the model and the keys are entered. One for the app, like the settings it
 * edits: the endpoint is the person's, not a project's.
 */
let settingsWindow: SettingsWindow;

/** Local diagnostics. Redacts anything key-shaped, including the key itself once it is known. */
const logger = new Logger({
  info: (message) => console.log(`[mitram] ${message}`),
  warn: (message) => console.warn(`[mitram] ${message}`),
  error: (message) => console.error(`[mitram] ${message}`),
});

/** The windows showing a project (or no project), as opposed to the settings and prompt windows. */
function projectWindows(): BrowserWindow[] {
  return BrowserWindow.getAllWindows().filter((window) => agentByWebContents.has(window.webContents.id));
}

/** `window`, if it is a project window. A dialog must not become the parent of the settings window. */
function projectWindow(window: BrowserWindow | null): BrowserWindow | undefined {
  return window && agentByWebContents.has(window.webContents.id) ? window : undefined;
}

function recents(): string[] {
  // Pruned on every read. The list outlives the folders in it — projects get deleted, renamed,
  // or sit on a drive that is not mounted today — and an entry that opens an empty window helps
  // nobody. `existsSync` is the one filesystem call; `pruneMissing` itself stays testable.
  return pruneMissing(readRecents(globalState.get(RECENTS_KEY)), existsSync);
}

/**
 * Records a project as most-recently-opened and rebuilds the menu.
 *
 * The menu has to be rebuilt rather than updated: Electron's menu is a static structure once
 * `setApplicationMenu` has taken it, so a new entry in Open Recent is only visible after a fresh
 * template. Cheap, and it happens once per folder opened.
 */
function rememberProject(projectRoot: string): void {
  void globalState.set(RECENTS_KEY, addRecent(recents(), projectRoot, { max: MAX_RECENTS }));
  installMenu();
}

/**
 * Brings an already-open project to the front instead of opening it twice.
 *
 * Identity is `projectKey`, not the string, so a folder reached through a symlink or typed with
 * a different trailing slash is recognised as the one already on screen. Two windows on one
 * project would mean two views of the same chat history, each overwriting the other.
 */
function windowShowing(projectRoot: string): BrowserWindow | undefined {
  const key = projectKey(projectRoot);
  for (const window of BrowserWindow.getAllWindows()) {
    const open = projectByWebContents.get(window.webContents.id);
    if (open !== undefined && projectKey(open) === key) return window;
  }
  return undefined;
}

/** The projects open in every window but this one, which is what a title disambiguates against. */
function openProjects(except?: BrowserWindow): string[] {
  return BrowserWindow.getAllWindows()
    .filter((window) => window !== except)
    .map((window) => projectByWebContents.get(window.webContents.id))
    .filter((projectRoot): projectRoot is string => projectRoot !== undefined);
}

/**
 * Renames every window, because a title depends on what else is open.
 *
 * Opening `~/side/api` is what makes an existing `api` window ambiguous, so the window that
 * changed is not the only one whose name is now wrong. Closing one has the same effect in
 * reverse: a window keeping a `work/` prefix it no longer needs is clutter rather than a bug,
 * but it is just as easy to fix here.
 */
function retitleWindows(): void {
  // Project windows only: the settings and prompt windows have titles of their own.
  for (const window of projectWindows()) {
    const projectRoot = projectByWebContents.get(window.webContents.id);
    window.setTitle(windowTitle(projectRoot, openProjects(window), app.getName()));
  }
}

/**
 * Opens a project, or focuses the window already showing it.
 *
 * The folder is checked here rather than trusted: a recents entry can name a folder that was
 * deleted since, and `showOpenDialog` cannot return one but a stale menu can.
 */
function openProject(projectRoot: string): void {
  if (!existsSync(projectRoot)) {
    // Dropped from the list by the next `recents()` call; rebuilding the menu is what makes the
    // dead entry disappear rather than sitting there failing silently.
    installMenu();
    void dialog.showMessageBox({
      type: 'warning',
      message: 'That folder is no longer there.',
      detail: projectRoot,
    });
    return;
  }

  const existing = windowShowing(projectRoot);
  if (existing) {
    if (existing.isMinimized()) existing.restore();
    existing.focus();
    return;
  }

  rememberProject(projectRoot);
  createWindow(projectRoot);
}

/** The folder picker. Native, so there is no UI to build and no new protocol message. */
async function promptForProject(): Promise<void> {
  const { canceled, filePaths } = await dialog.showOpenDialog({
    title: 'Open Folder',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (canceled || !filePaths[0]) return;
  openProject(filePaths[0]);
}

/**
 * One window, showing one project.
 *
 * `projectRoot` is optional because a window with no folder open is a real state, not a missing
 * argument: the app starts that way on a first run, and `PathsPort` is documented to still
 * return somewhere writable. That bucket is shared, which is the one case where two windows do
 * use the same storage — and they are both the same "no project", so that is correct.
 */
function createWindow(projectRoot?: string): BrowserWindow {
  // Made before the window, so a failure to create the directories happens here rather than
  // after a window is already on screen with nowhere to write.
  const paths = createPathsPort({ userDataDir: app.getPath('userData'), projectRoot });
  ensureStorageDirs(paths);

  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 680,
    minHeight: 520,
    // Hidden until the first paint, so the window never shows an unstyled flash.
    show: false,
    /*
     * Matched to the OS, because the stylesheet is.
     *
     * `standalone.css` sets `color-scheme: light dark` and builds every colour with
     * `light-dark()`, so with no theme class the page follows the system preference. A hardcoded
     * value is therefore right only by luck: on a machine whose preference is the other way it
     * paints one colour and then flips to the other, which is the flash `backgroundColor` exists
     * to prevent, pointing backwards.
     *
     * The two values are `--vscode-editor-background` from that file, which is what this stands
     * in for until the first paint.
     */
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1f1f1f' : '#ffffff',
    /*
     * No OS title bar: the page draws its own (TitleBar.tsx), with the app name, the folder pill
     * and the menus a frame would hold. The window controls stay the platform's: on macOS the
     * traffic lights, inset into the page's bar; elsewhere Electron's overlay, coloured to match
     * it. Neither re-implements minimise, maximise, close, snapping or double-click.
     */
    ...titleBarOptions(),
    webPreferences: {
      preload: PRELOAD,

      // The three that matter, all at their safe setting and all stated explicitly rather than
      // left to a default that could change between Electron majors:
      //
      //   contextIsolation  the preload and the page get separate JavaScript worlds, so the page
      //                     cannot reach or patch anything the preload holds.
      //   nodeIntegration   no `require`, no `process`, no filesystem from page scripts.
      //   sandbox           the renderer runs in an OS-level sandbox, which is what contains a
      //                     renderer that has already been compromised.
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,

      // Off: this app has no need to reach another origin, and leaving it on would let a bug in
      // rendered content make requests with the window's authority.
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });

  window.once('ready-to-show', () => window.show());
  // The menu bar went with the frame. Its accelerators stay, since the application menu is still
  // set; the menu itself opens from the app name in the title bar.
  if (process.platform !== 'darwin') window.setMenuBarVisibility(false);

  /*
   * Captured now, not read inside the handler below.
   *
   * By the time `closed` fires the WebContents is gone, and `window.webContents` is a getter
   * that throws `Object has been destroyed` rather than returning undefined — so reading the id
   * there crashed the main process with an uncaught exception the moment a second window was
   * closed. The number is just a number and outlives the object it came from.
   */
  const webContentsId = window.webContents.id;

  if (projectRoot !== undefined) projectByWebContents.set(webContentsId, projectRoot);

  /*
   * The agent for this window.
   *
   * Built here rather than on the first message so the window owns it for its whole life, which
   * is what makes `closed` able to stop it. Its ports are this project's: settings resolve
   * against the folder's `.mitram/settings.json`, and chats and rules are stored under this
   * project's key. Only the secrets are shared, because a key belongs to the person.
   */
  const storageDir = paths.projectStorageDir();
  agentByWebContents.set(
    webContentsId,
    new DesktopAgent({
      projectRoot,
      paths,
      config: createConfigPort({
        userFile: path.join(paths.globalStorageDir(), 'settings.json'),
        projectFile: projectRoot === undefined ? undefined : path.join(projectRoot, PROJECT_SETTINGS),
      }),
      projectState: createKeyValuePort(path.join(storageDir, 'state.json')),
      secrets,
      logger,
      prompts,
      openExternal: (url) => system.openExternal(url),
      // The agent confines the path to the project first; see `DesktopAgent.openFile`.
      openFile: (abs, line) => openInEditor(window, abs, line),
      trash: (abs) => system.trash(abs),
      allowMic: (on) => (on ? micAllowed.add(webContentsId) : micAllowed.delete(webContentsId)),
      browserProfilesDir: path.join(paths.globalStorageDir(), 'browser-profiles'),
      // The server list is user-scope, shared by every window, and a write through one window's
      // config port is not seen by the others' listeners. So the host tells them.
      // Turned from this window's composer: every window's buttons, waiting prompts and the
      // settings window follow, since the switches are the user's and not this project's.
      onApprovalSettingsChanged: () => approvalSettingsChanged(),
      openApprovals: () => settingsWindow.open(window, undefined, 'approvals'),
      notify: (notice) => showNotice(window, webContentsId, notice),
      onMcpServersChanged: () => {
        for (const [id, other] of agentByWebContents) {
          if (id !== webContentsId) void other.refreshMcp().catch((error) => logger.error(`mcp refresh failed: ${String(error)}`));
        }
      },
      send: (response) => {
        // The window can be gone before an in-flight run notices: a send to a destroyed
        // WebContents throws, and that throw would surface inside the agent loop as a tool
        // failure rather than as what it is.
        if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
          window.webContents.send('mitram:to-renderer', response);
        }
      },
    }),
  );

  window.on('closed', () => {
    /*
     * Stop the agent before forgetting it.
     *
     * A run in progress holds an abort controller and possibly a dev server it started. Dropping
     * the map entry without `dispose` would leave both running with no window to reach them —
     * the process keeps going, invisible, until the app quits.
     */
    agentByWebContents.get(webContentsId)?.dispose();
    agentByWebContents.delete(webContentsId);
    micAllowed.delete(webContentsId);

    // Removed rather than left to accumulate: `windowShowing` walks the live windows and asks
    // this map what each one holds, so a stale entry for a closed window would be a leak that
    // never answers anything.
    projectByWebContents.delete(webContentsId);
    // Closing `~/side/api` is what lets the remaining `work/api` go back to plain `api`.
    retitleWindows();
  });

  /*
   * The title is the only place the window says which project it is. With several open at once —
   * the whole point of a window per project — the taskbar is otherwise a row of identical
   * entries.
   *
   * Two bugs here, both found by probing a real launch rather than by reading this file.
   *
   * `preventDefault` is what makes the title stick: the renderer carries
   * `<title>M.I.T.R.A.M</title>`, and a page title replaces the window title the moment the
   * document loads, so `setTitle` alone was silently undone a few milliseconds later and every
   * window came up named after the app whatever project it held.
   *
   * And a bare basename is not enough. Opening `~/work/api` and `~/side/api` gave two windows
   * both called `api — M.I.T.R.A.M`, which is the same mistake the menu labels already avoid.
   * `windowTitle` disambiguates against the projects that are open *now*.
   */
  window.on('page-title-updated', (event) => event.preventDefault());
  window.setTitle(windowTitle(projectRoot, openProjects(window), app.getName()));

  // The other windows' titles are now possibly wrong in the same way: the one just opened may be
  // what makes an existing `api` ambiguous. Retitling every window keeps them consistent.
  retitleWindows();

  // Nothing in this app should ever navigate. The renderer is a single page: any navigation is
  // either a bug or an attempt to replace the UI with someone else's. Links that look like they
  // should open a browser do so, in the user's browser, outside this window's authority.
  window.webContents.on('will-navigate', (event, url) => {
    event.preventDefault();
    if (isSafeExternal(url)) void shell.openExternal(url);
  });

  window.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternal(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });

  void window.loadFile(RENDERER);
  return window;
}

/**
 * The host half of the protocol.
 *
 * What this host claims is exactly what it implements: `openFile`, through `shell.openPath` once
 * the agent has confined the path to the project, and `showDiff`, answered by a panel the UI draws
 * itself. The other two are absent because they are not possible here — there is no cursor to
 * insert at and no terminal to attach to — and by the rule set in 10.22 the UI removes those
 * buttons rather than disabling them.
 *
 * Most messages now go to the window's agent. The few handled here are the ones that are the
 * host doing something on the user's behalf, which is precisely what the ports are for.
 */
function handleMessage(event: IpcMainEvent, raw: unknown): void {
  // Everything arriving here crossed a process boundary from the renderer, so it is checked
  // rather than trusted. `isWebviewToHost` is the same validator the extension uses — a
  // compromised renderer gets no more reach over IPC than it has over `postMessage`.
  if (!isWebviewToHost(raw)) return;
  const message: WebviewToHost = raw;

  /*
   * The agent belonging to the window this message came from.
   *
   * Looked up by the sender's own id rather than by which window has focus: a run started in one
   * project must not be answered by another project's agent because the user clicked away while
   * it worked.
   */
  const agent = agentByWebContents.get(event.sender.id);

  switch (message.type) {
    case 'copyCode':
      void system.copyText(message.code);
      return;

    case 'setApiKey':
      // The settings window, on the card for the provider that serves this project's model, so
      // the key is typed into a window of its own and reaches the keychain without passing
      // through this renderer. That is security invariant #4, and the reason this message is
      // handled here rather than inside the agent.
      settingsWindow.open(BrowserWindow.fromWebContents(event.sender) ?? undefined, providerFor(agent));
      return;

    case 'openSettings':
      settingsWindow.open(BrowserWindow.fromWebContents(event.sender) ?? undefined);
      return;

    case 'showAppMenu': {
      // The application menu, opened from the app name: the frame that held the menu bar is gone.
      const window = BrowserWindow.fromWebContents(event.sender);
      if (window) Menu.getApplicationMenu()?.popup({ window, x: message.x, y: message.y });
      return;
    }

    case 'showWorkspaceMenu': {
      const window = BrowserWindow.fromWebContents(event.sender);
      if (window) showWorkspaceMenu(window, message.x, message.y);
      return;
    }

    default:
      // Dropped only when the window has no agent, which means it is closing.
      void agent?.handle(message).catch((error) => logger.error(`handling ${message.type} failed: ${String(error)}`));
      return;
  }
}

/**
 * Which provider's key a "Set API key" means: the one serving the model in use. An OpenAI-compatible
 * endpoint needs its own key, and storing an Azure key under the OpenAI name would fail at the next
 * request with an authentication error that points nowhere near the cause.
 */
function providerFor(agent: DesktopAgent | undefined): 'foundry' | 'openai' {
  const settings = readSettings(agent?.config ?? globalConfig);
  return usesOpenAI(settings, settings.model) ? 'openai' : 'foundry';
}

/** The transcription endpoint's key, through the key window, into the keychain. */
async function askForVoiceKey(): Promise<void> {
  const key = await prompts.input({
    title: 'M.I.T.R.A.M: Voice API Key',
    prompt: 'For the transcription endpoint in "voice.endpoint". Stored in your operating system\u2019s keychain.',
    password: true,
    validate: (value) => (value.trim().length === 0 ? 'Enter a key, or press Escape to cancel.' : undefined),
  });
  if (key === undefined) return;
  try {
    await secrets.setVoiceKey(key.trim());
    logger.addSecret(key.trim());
    await prompts.message('info', 'The voice API key has been saved.');
  } catch (error) {
    await prompts.message('error', `The key could not be saved: ${String(error)}`);
  }
}

/** The folder menu under the title bar's pill. Built when opened, so it is never stale. */
function showWorkspaceMenu(window: BrowserWindow, x: number, y: number): void {
  const current = projectByWebContents.get(window.webContents.id);
  const openRoots = projectWindows()
    .map((w) => projectByWebContents.get(w.webContents.id))
    .filter((root): root is string => root !== undefined);
  const openLabels = recentLabels(openRoots);
  const recentList = recents();
  const recentLabelList = recentLabels(recentList);
  const template = buildWorkspaceMenuTemplate({
    open: openRoots.map((root, i) => ({ label: openLabels[i] ?? root, path: root, current: root === current })),
    recents: recentList.map((root, i) => ({ label: recentLabelList[i] ?? root, path: root })),
    onOpen: openProject,
    onOpenFolder: () => void promptForProject(),
  });
  Menu.buildFromTemplate(template).popup({ window, x, y });
}

/** Colours for the window controls Electron draws over the title bar: `--vscode-sideBar-*` from standalone.css. */
function titleBarOverlay(): { color: string; symbolColor: string; height: number } {
  const dark = nativeTheme.shouldUseDarkColors;
  // One less than the bar's 36px, so the page's bottom border shows under the controls too.
  return { color: dark ? '#181818' : '#f8f8f8', symbolColor: dark ? '#cccccc' : '#3b3b3b', height: 35 };
}

function titleBarOptions(): Pick<BrowserWindowConstructorOptions, 'titleBarStyle' | 'titleBarOverlay' | 'trafficLightPosition'> {
  if (process.platform === 'darwin') return { titleBarStyle: 'hidden', trafficLightPosition: { x: 12, y: 11 } };
  return { titleBarStyle: 'hidden', titleBarOverlay: titleBarOverlay() };
}

/**
 * Opens the settings file in whatever the machine uses for JSON.
 *
 * The settings window covers the providers. Everything else is reached through this file, from
 * the window's "Open settings file…" link.
 *
 * It is written first when missing. An empty file is a better destination than a path that does
 * not exist — the OS would refuse to open it — and the keys it names are the two a first run
 * needs, since `endpoint` has no default and nothing else in the app asks for one.
 *
 * The API key is deliberately not in here. It goes to the keychain through the settings window,
 * which is a separate window for a reason, and a file is exactly where a key should not be.
 */
/**
 * Notifications on screen. Electron drops a notification's click handler when the object is
 * garbage collected, which on Linux can be before the user clicks; holding them here prevents it.
 */
const shownNotices = new Set<Notification>();

/**
 * A system notification for an agent's notice, when the setting and the window's focus say so.
 * Clicking it brings the window forward on that chat.
 */
function showNotice(window: BrowserWindow, webContentsId: number, notice: AgentNotice): void {
  if (window.isDestroyed() || !Notification.isSupported()) return;
  const show = shouldNotify({
    kind: notice.kind,
    mode: globalConfig.getUser<string>('notifications', 'whenAway'),
    windowFocused: window.isFocused(),
    onScreen: notice.onScreen,
    runMs: notice.runMs,
  });
  if (!show) return;

  const shown = new Notification({
    title: noticeText(notice.title, 'title', process.platform),
    body: noticeText(notice.body, 'body', process.platform),
  });
  shownNotices.add(shown);
  const forget = () => shownNotices.delete(shown);
  shown.on('close', forget);
  shown.on('failed', forget);
  shown.on('click', () => {
    forget();
    if (window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    void agentByWebContents.get(webContentsId)?.handle({ type: 'switchSession', id: notice.sessionId });
  });
  shown.show();
  logger.info(`notified: ${notice.kind}`);
}

/** Every window's composer and waiting prompts, and the settings window, after a switch changed. */
function approvalSettingsChanged(): void {
  for (const agent of agentByWebContents.values()) agent.settingsChanged();
  settingsWindow.refresh();
}

/**
 * Opens a project file from a card: in the user's editor command at the line, or with the OS's
 * default app when none is set.
 *
 * Read from user scope only, so a project cannot choose the program (`editorCommand` is in
 * `USER_ONLY_SETTINGS`), and started without a shell; see `editorCommand.ts`. A command that will
 * not start is reported, with an offer of the default app, rather than quietly replaced by it:
 * otherwise a typo in the setting would look like the setting being ignored.
 */
async function openInEditor(window: BrowserWindow, abs: string, line: number): Promise<void> {
  const template = globalConfig.getUser<string>('editorCommand', '').trim();
  const argv = editorArgv(template, abs, line);
  if (!argv) {
    if (template) logger.warn('editor command is not usable; opening with the default app');
    await (editor.openFile?.(abs) ?? Promise.resolve());
    return;
  }
  try {
    await startDetached(argv, path.dirname(abs));
  } catch (error) {
    logger.warn(`editor command failed to start: ${String(error)}`);
    if (window.isDestroyed()) return;
    const { response } = await dialog.showMessageBox(window, {
      type: 'warning',
      message: 'Your editor command could not be started.',
      detail: `${template}\n\n${error instanceof Error ? error.message : String(error)}\n\nChange it in Settings, under Editor.`,
      buttons: ['Open with Default App', 'Cancel'],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    });
    if (response === 0) await (editor.openFile?.(abs) ?? Promise.resolve());
  }
}

async function openSettingsFile(): Promise<void> {
  // Rebuilt rather than captured: the port is stateless, and `whenReady` already constructs one
  // this way for the same directory. Holding a module-level copy would be a second source of
  // truth for a path that is derived from `userData` anyway.
  const paths = createPathsPort({ userDataDir: app.getPath('userData') });
  const file = path.join(paths.globalStorageDir(), 'settings.json');

  try {
    if (!existsSync(file)) {
      await writeFile(
        file,
        `${JSON.stringify(
          {
            endpoint: '',
            model: readSettings(globalConfig).model,
          },
          null,
          2,
        )}\n`,
        'utf8',
      );
    }

    // `openPath` resolves with an error *string* rather than rejecting — the promise succeeds
    // even when nothing opened. Same trap as `EditorPort.openFile`.
    const problem = await shell.openPath(file);
    if (problem) throw new Error(problem);
  } catch (error) {
    // Worth saying out loud: the whole point of the button is to reach this file, so failing
    // silently would leave someone with no endpoint and no way to find where one goes.
    await prompts.message('error', `Could not open ${file}: ${String(error)}`);
  }
}

/**
 * Replaces Electron's built-in menu.
 *
 * Without this call the default template ships, and it offers every user Reload, Force Reload
 * and Toggle DevTools — one keystroke from a blank window with no obvious way back, or a
 * developer pane nobody asked for. Those three are kept only in an unpackaged build.
 *
 * Setting `null` instead would be worse than either: on Linux and Windows the menu is what binds
 * the clipboard accelerators, so removing it stops Ctrl+C and Ctrl+V working in the composer.
 */
function installMenu(): void {
  const list = recents();
  const labels = recentLabels(list);

  const template = buildMenuTemplate({
    isMac: process.platform === 'darwin',
    showDevTools: !app.isPackaged,
    appName: app.getName(),
    // Through the port, so the scheme allowlist applies to this URL like any other.
    onOpenReadme: () => void system.openExternal(README_URL),
    onOpenFolder: () => void promptForProject(),
    recents: list.map((projectRoot, index) => ({ label: labels[index] ?? projectRoot, path: projectRoot })),
    onOpenRecent: openProject,
    // The menu is one object for the whole app, but a chat belongs to a window — so the agent is
    // found when the item is clicked, not when the menu is built. `handle` is the same entry the
    // renderer's own New Chat button goes through, so both routes do exactly one thing.
    onNewChat: () => {
      const window = BrowserWindow.getFocusedWindow();
      if (!window) return;
      const agent = agentByWebContents.get(window.webContents.id);
      void agent
        ?.handle({ type: 'newChat' })
        .catch((error) => logger.error(`handling newChat failed: ${String(error)}`));
    },
    // No project needed: the settings are the app's, not a project's, which is why this one works
    // even with every window closed — on macOS, where the menu outlives them, that is the normal case.
    onOpenSettings: () => settingsWindow.open(projectWindow(BrowserWindow.getFocusedWindow())),
    onSetVoiceKey: () => void askForVoiceKey(),
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/*
 * One copy of the app per user.
 *
 * Two copies would share one user-data directory: both would hold the recents list, the secrets
 * file and each project's chats, writing over each other — and a project opened in both would be
 * the two-windows-one-history problem `windowShowing` exists to prevent, across processes where
 * it cannot. So a second launch hands its command line to this one and quits. `mitram ~/side/api`
 * from a terminal then opens that folder here (or focuses it, if it is already open); a bare
 * `mitram` brings the app to the front.
 *
 * The lock is per user-data directory, which is also what lets a test run its own copy beside the
 * user's with `--user-data-dir`.
 */
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv, workingDirectory) => {
    if (!app.isReady()) return;
    const folder = folderFromArgv(argv, workingDirectory, app.isPackaged);
    if (folder !== undefined) {
      openProject(folder);
      return;
    }
    const window = projectWindow(BrowserWindow.getFocusedWindow()) ?? projectWindows()[0];
    if (!window) {
      createWindow(recents()[0]);
      return;
    }
    if (window.isMinimized()) window.restore();
    window.focus();
  });
}

/*
 * macOS: a folder dropped on the Dock icon, or `open -a M.I.T.R.A.M ~/work/api`. Arrives as an
 * event rather than in argv, and can arrive before the app is ready, in which case it is kept for
 * the first window.
 */
let openedBeforeReady: string | undefined;
app.on('open-file', (event, file) => {
  event.preventDefault();
  if (app.isReady()) openProject(file);
  else openedBeforeReady = file;
});

app.whenReady().then(async () => {
  // Lost the lock: this process is only here to hand its arguments over, which has happened.
  if (!app.hasSingleInstanceLock()) return;

  // Global storage first: the menu reads the recents list out of it, so it has to exist before
  // the first `installMenu`.
  const paths = createPathsPort({ userDataDir: app.getPath('userData') });
  ensureStorageDirs(paths);
  globalState = createKeyValuePort(path.join(paths.globalStorageDir(), 'state.json'));
  globalConfig = createConfigPort({ userFile: path.join(paths.globalStorageDir(), 'settings.json') });

  /*
   * Secrets are the app's: a key belongs to the person, not to a folder.
   *
   * `safeStorage` is only meaningful once the app is ready, which is why this is here rather than
   * beside the other module-level ports.
   */
  secrets = new SecretStore(createSecretsPort(path.join(paths.globalStorageDir(), 'secrets.json'), safeStorage));

  settingsWindow = createSettingsWindow({
    config: globalConfig,
    userFile: path.join(paths.globalStorageDir(), 'settings.json'),
    secrets,
    keychainAvailable: () => safeStorage.isEncryptionAvailable(),
    addSecret: (value) => logger.addSecret(value),
    log: (message) => logger.info(message),
    openSettingsFile,
    // Each window's config port watches the same file; this is for the model name on screen.
    onSaved: () => {
      for (const agent of agentByWebContents.values()) agent.settingsChanged();
    },
    rulesFor: (from) => {
      const agent = from ? agentByWebContents.get(from.webContents.id) : undefined;
      const root = from ? projectByWebContents.get(from.webContents.id) : undefined;
      if (!agent || root === undefined) return undefined;
      return {
        project: path.basename(root),
        list: () => agent.allowedCommands(),
        remove: (rule) => agent.forgetCommand(rule),
      };
    },
  });

  /*
   * Figma's hosted server stopped accepting personal access tokens. An entry written before
   * that is moved to browser sign-in, and its now-useless token forgotten — once, for the whole
   * app, because the server list is the user's and not a project's. Same step as `activate()`.
   */
  try {
    const migrated = await new McpConfigStore(globalConfig).migrateLegacyFigmaAuth();
    await Promise.all(migrated.map((id) => secrets.clearMcpKey(id)));
    if (migrated.length) logger.info(`mcp: moved ${migrated.join(', ')} to browser sign-in`);
  } catch (error) {
    logger.error(`mcp: could not migrate Figma authentication: ${String(error)}`);
  }

  /*
   * Adopt the PATH a terminal would have, before any window exists.
   *
   * A GUI launch has not read the user's shell files, so `node`, `python` and anything installed
   * by a version manager are missing from PATH — and the agent's first `run_command` fails on a
   * machine where the same command works in a terminal. Awaited rather than left in flight: a
   * run started in the first second must not get the unfixed environment.
   *
   * Capped at five seconds inside `loginShellPath`, and every failure leaves the process with the
   * PATH it already had. Blocking startup on a shell that hangs would trade a degraded app for
   * no app at all.
   */
  const resolvedPath = await loginShellPath();
  if (resolvedPath !== undefined) {
    process.env.PATH = resolvedPath;
    logger.info('adopted PATH from the login shell');
  }

  /*
   * Electron grants every permission by default — measured: `getUserMedia` got the microphone
   * with no prompt and no handler. See `permissionAllowed` for the rule that replaces it. Both
   * handlers, because Chromium asks two ways: a request when a page calls an API, and a check when
   * it only wants to know (enumerating devices, for one).
   */
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    const mediaTypes = (details as { mediaTypes?: string[] }).mediaTypes;
    callback(permissionAllowed(permission, mediaTypes, micAllowed.has(contents.id)));
  });
  session.defaultSession.setPermissionCheckHandler((contents, permission, _origin, details) =>
    permissionAllowed(permission, details.mediaType ? [details.mediaType] : undefined, !!contents && micAllowed.has(contents.id)),
  );

  ipcMain.on('mitram:to-host', handleMessage);
  installMenu();

  // The page follows the OS theme by itself; the controls Electron draws over its title bar do not.
  if (process.platform !== 'darwin') {
    nativeTheme.on('updated', () => {
      for (const window of projectWindows()) window.setTitleBarOverlay(titleBarOverlay());
    });
  }

  // Reopens whatever was open last. A window with no project is a real state rather than a
  // failure, so a first run — or a recents list whose folders have all gone — still gets a
  // window, and it is the one that explains what this app cannot do yet.
  //
  // A folder named on the command line comes first, then the most recent project. It goes
  // through `openProject` so it is recorded in recents and checked for existence like any other.
  const named = openedBeforeReady ?? folderFromArgv(process.argv, process.cwd(), app.isPackaged);
  if (named !== undefined) openProject(named);
  if (BrowserWindow.getAllWindows().length === 0) createWindow(recents()[0]);

  // First run: nothing to talk to yet, so the settings window opens over the first window, once
  // that one is on screen. Never again once an endpoint is saved.
  if (needsProvider(globalConfig)) {
    const first = projectWindows()[0];
    if (first?.isVisible()) settingsWindow.open(first);
    else first?.once('show', () => settingsWindow.open(first));
  }

  // macOS keeps the process alive with no windows; clicking the dock icon reopens one.
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow(recents()[0]);
  });
});

// Everywhere except macOS, closing the last window quits.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
