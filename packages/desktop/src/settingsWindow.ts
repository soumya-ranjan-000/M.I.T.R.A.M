import * as path from 'node:path';
import { readFile } from 'node:fs/promises';
import { BrowserWindow, ipcMain, type IpcMainEvent } from 'electron';
import type { ConfigPort } from '@mitram/core/ports';
import { resolveProvider } from '@mitram/core/agent/resolveProvider';
import type { SecretStore } from '@mitram/core/storage/secrets';
import { readSettings } from '@mitram/core/storage/settings';
import {
  describeTestFailure,
  notificationsWrite,
  providerEndpointProblem,
  readRequest,
  settingsFileProblem,
  settingsWrites,
  type ProviderId,
  type RuleView,
  type SectionId,
  type SettingsMessage,
  type SettingsView,
  type TestResult,
} from './settingsSpec';

/**
 * The settings window: where a user enters the endpoint, the model and the key, without editing
 * JSON. The design is Decision 2 in `docs/desktop-design.md`.
 *
 * It is a window of its own with its own preload (`settingsPreload.ts`), because what it writes
 * decides where the API key is sent. The chat window renders untrusted Markdown and has no route
 * to anything here. This file owns every write: the page only reports what was typed, and each
 * request is checked by `readRequest` before it touches the settings file or the keychain.
 *
 * It edits the user scope only, through the same `ConfigPort` the agent reads, so a saved
 * endpoint is used by the next message in every window. A project's `.mitram/settings.json` is
 * never written.
 */

const PAGE = path.join(__dirname, 'settings.html');
const PRELOAD = path.join(__dirname, 'settingsPreload.js');
/** One test request, one output token. Long enough for a cold deployment, short enough to wait for. */
const TEST_TIMEOUT_MS = 30_000;

export interface SettingsWindowDeps {
  /** The user-scope settings, shared by every window. */
  config: ConfigPort;
  /** The file behind `config`, read before a save to make sure saving cannot destroy it. */
  userFile: string;
  secrets: SecretStore;
  /** Whether the OS can encrypt. False disables the key fields: a key is never stored in the clear. */
  keychainAvailable: () => boolean;
  /** Registers a key so no log line can contain it. */
  addSecret: (value: string) => void;
  log: (message: string) => void;
  /** "Open settings file…", for everything this window does not cover. */
  openSettingsFile: () => Promise<void>;
  /** Called after a save, so open windows can pick up a changed model or approval switch. */
  onSaved: () => void;
  /**
   * The always-allowed commands of the project shown in `from`, the window the settings were
   * opened from. Undefined when that window has no project: rules belong to one.
   */
  rulesFor: (from: BrowserWindow | undefined) => ProjectRules | undefined;
}

/** One project's always-allowed commands. */
export interface ProjectRules {
  /** The folder's name, for the heading. */
  project: string;
  list(): RuleView[];
  remove(rule: RuleView): Promise<void>;
}

export interface SettingsWindow {
  /**
   * Opens the window, or brings it forward. `focus` puts the cursor in that provider's key field;
   * `section` opens another screen (`/permissions` opens Approvals). `parent` is also the window
   * whose project's command rules the Approvals screen lists.
   */
  open(parent?: BrowserWindow, focus?: ProviderId, section?: SectionId): void;
  /** Redraws an open window, after a setting it shows changed somewhere else (the composer). */
  refresh(): void;
}

/** Whether neither provider has an endpoint: the window then opens with its welcome. */
export function needsProvider(config: ConfigPort): boolean {
  const settings = readSettings(config);
  return !settings.endpoint && !settings.openai.endpoint;
}

export function createSettingsWindow(deps: SettingsWindowDeps): SettingsWindow {
  let window: BrowserWindow | undefined;
  let focus: ProviderId | undefined;
  let section: SectionId | undefined;
  /** Counts `open` calls, so the page moves to `focus` and `section` once per open, not on every redraw. */
  let opened = 0;
  /** The chat window the settings were last opened from, whose project's rules are listed. */
  let source: BrowserWindow | undefined;

  function rules(): ProjectRules | undefined {
    return source && !source.isDestroyed() ? deps.rulesFor(source) : undefined;
  }

  async function view(): Promise<SettingsView> {
    const settings = readSettings(deps.config);
    const [apiKey, openAIKey] = await Promise.all([deps.secrets.getApiKey(), deps.secrets.getOpenAIKey()]);
    return {
      foundry: {
        endpoint: deps.config.getUser<string>('endpoint', ''),
        // The default model is shown as a value, not a placeholder, so Save writes what is on screen.
        model: settings.model,
        key: apiKey ? 'set' : 'unset',
      },
      openai: {
        endpoint: deps.config.getUser<string>('openai.endpoint', ''),
        models: settings.openai.models.join(', '),
        apiVersion: settings.openai.apiVersion,
        key: openAIKey ? 'set' : 'unset',
      },
      keychain: deps.keychainAvailable(),
      firstRun: !settings.endpoint && !settings.openai.endpoint,
      focus,
      section,
      opened,
      approvals: {
        // From user scope only, as the agent reads them: what is shown is what applies.
        agenticMode: settings.agenticMode,
        autoApproveAll: settings.autoApproveAll,
        rules: rules()?.list() ?? null,
        project: rules()?.project,
      },
      editor: { command: deps.config.getUser<string>('editorCommand', '') },
      notifications: settings.notifications !== 'off',
    };
  }

  function send(message: SettingsMessage): void {
    if (window && !window.isDestroyed()) window.webContents.send('mitram:settings-view', message);
  }

  async function sendView(): Promise<void> {
    send({ type: 'view', view: await view() });
  }

  /**
   * One request with `max_tokens: 1` to the provider just saved. Run on Save and on Test, never at
   * start-up and never in the background, since it spends the user's tokens.
   */
  async function test(provider: ProviderId): Promise<TestResult> {
    const settings = readSettings(deps.config);
    const endpoint = provider === 'foundry' ? settings.endpoint : settings.openai.endpoint;
    const model = provider === 'foundry' ? settings.model : settings.openai.models[0];
    const skipped = (title: string, detail: string): TestResult => ({ provider, state: 'skipped', title, detail });

    if (!endpoint) return skipped('Not tested.', 'Enter an endpoint first.');
    const problem = providerEndpointProblem(endpoint);
    // Nothing is sent: a key is not sent to a plain-http host to find out whether it works.
    if (problem) return skipped('Not tested. Nothing was sent.', problem);
    if (!model) return skipped('Not tested.', 'Enter a model first.');

    // Only this provider's endpoint, so `resolveProvider` cannot route the test to the other one.
    const only =
      provider === 'foundry'
        ? { ...settings, openai: { ...settings.openai, endpoint: '' } }
        : { ...settings, endpoint: '' };
    const choice = await resolveProvider({
      settings: { ...only, maxTokens: 1, showReasoning: false, promptCaching: false },
      model,
      secrets: deps.secrets,
    });
    if (!choice.ok) return skipped('Not tested.', 'Add the API key first.');

    const started = Date.now();
    try {
      const events = choice.provider.stream({
        messages: [{ role: 'user', content: 'Reply with OK.' }],
        maxTokens: 1,
        reasoning: false,
        signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
      });
      for await (const event of events) if (event.type === 'stop') break;
      return { provider, state: 'ok', title: 'Connected.', detail: `${model} answered in ${Date.now() - started} ms.` };
    } catch (error) {
      const { title, detail } = describeTestFailure(error);
      // A server's error text is shown, and a badly behaved one could echo the request back.
      return { provider, state: 'fail', title, detail: detail.split(choice.apiKey).join('••••') };
    }
  }

  async function runTest(provider: ProviderId): Promise<void> {
    send({ type: 'result', result: { provider, state: 'testing', title: 'Testing the connection…', detail: 'Sending one request with max_tokens: 1.' } });
    const result = await test(provider).catch(
      (error: unknown): TestResult => ({ provider, state: 'fail', title: 'Could not test.', detail: String(error) }),
    );
    deps.log(`settings: ${provider} test ${result.state}`);
    send({ type: 'result', result });
  }

  /** Why the user's settings file must not be written over, or null. */
  async function fileProblem(): Promise<string | null> {
    return settingsFileProblem(await readFile(deps.userFile, 'utf8').catch(() => undefined));
  }

  /** Writes settings for one of the other screens, refusing a file that would be destroyed. */
  async function writeOther(at: Exclude<SectionId, 'providers'>, writes: [string, unknown][], done: string): Promise<void> {
    const problem = await fileProblem();
    if (problem) {
      send({ type: 'notice', section: at, text: problem, ok: false });
      await sendView();
      return;
    }
    for (const [key, value] of writes) await deps.config.update(key, value);
    deps.log(`settings: ${at} saved`);
    deps.onSaved();
    await sendView();
    send({ type: 'notice', section: at, text: done, ok: true });
  }

  async function handle(raw: unknown): Promise<void> {
    const read = readRequest(raw);
    if (!read.ok) {
      if (read.provider) send({ type: 'problem', provider: read.provider, problem: read.problem });
      if (read.section) send({ type: 'notice', section: read.section, text: read.problem, ok: false });
      return;
    }
    const request = read.request;

    switch (request.type) {
      case 'openFile':
        await deps.openSettingsFile();
        return;

      case 'test':
        await runTest(request.provider);
        return;

      case 'setToggle': {
        if (request.key === 'notifications') {
          const value = notificationsWrite(request.value, deps.config.getUser<string>('notifications', 'whenAway'));
          await writeOther('notifications', [['notifications', value]], request.value ? 'Notifications are on.' : 'Notifications are off.');
          return;
        }
        // Approvals are written false as no value, so a user file holds only what was turned on.
        await writeOther('approvals', [[request.key, request.value ? true : undefined]], 'Saved.');
        return;
      }

      case 'removeRule': {
        const project = rules();
        if (!project) return;
        // `remove` matches on the rule itself, so a rule the project does not have changes nothing.
        await project.remove(request.rule);
        deps.log('settings: an always-allowed command was removed');
        await sendView();
        return;
      }

      case 'saveEditor':
        await writeOther('editor', [['editorCommand', request.command || undefined]], request.command ? 'Saved. Click a file name on a card to try it.' : 'Saved. Files open with your system\u2019s default app.');
        return;

      case 'clearKey':
        await (request.provider === 'foundry' ? deps.secrets.clearApiKey() : deps.secrets.clearOpenAIKey());
        deps.log(`settings: ${request.provider} key cleared`);
        await sendView();
        return;

      case 'save': {
        const problem = await fileProblem();
        if (problem) {
          send({ type: 'problem', provider: request.provider, problem });
          return;
        }

        if (request.key !== undefined) {
          if (!deps.keychainAvailable()) {
            send({ type: 'problem', provider: request.provider, problem: 'This machine has no keychain, so the key was not stored.' });
            return;
          }
          try {
            await (request.provider === 'foundry' ? deps.secrets.setApiKey(request.key) : deps.secrets.setOpenAIKey(request.key));
            deps.addSecret(request.key);
          } catch (error) {
            send({ type: 'problem', provider: request.provider, problem: `The key could not be saved: ${String(error)}` });
            return;
          }
        }

        for (const [key, value] of settingsWrites(request)) await deps.config.update(key, value);
        deps.log(`settings: ${request.provider} saved${request.key !== undefined ? ' with a new key' : ''}`);
        deps.onSaved();
        focus = undefined;
        section = undefined;
        await sendView();

        // Tested straight away once there is something to test, so a wrong endpoint shows up here
        // rather than as an error in the middle of the first chat.
        if (request.endpoint) await runTest(request.provider);
        return;
      }
    }
  }

  return {
    refresh() {
      if (window && !window.isDestroyed()) void sendView();
    },

    open(parent, focusOn, sectionOn) {
      opened += 1;
      focus = focusOn;
      section = sectionOn ?? (focusOn ? 'providers' : undefined);
      // Kept when opened from the menu with no window in front, so the list does not vanish.
      if (parent) source = parent;
      if (window && !window.isDestroyed()) {
        void sendView();
        window.show();
        window.focus();
        return;
      }

      const created = new BrowserWindow({
        width: 760,
        height: 680,
        minWidth: 560,
        minHeight: 480,
        parent,
        title: 'Settings — M.I.T.R.A.M',
        show: false,
        minimizable: false,
        fullscreenable: false,
        autoHideMenuBar: true,
        webPreferences: {
          preload: PRELOAD,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          webSecurity: true,
          allowRunningInsecureContent: false,
        },
      });
      window = created;

      /** Only this window's messages: the chat windows have no preload for these channels, but a check is cheap. */
      const mine = (event: IpcMainEvent) => !created.isDestroyed() && event.sender === created.webContents;
      const onReady = (event: IpcMainEvent) => {
        if (!mine(event)) return;
        void sendView().then(() => created.show());
      };
      const onSend = (event: IpcMainEvent, raw: unknown) => {
        if (!mine(event)) return;
        handle(raw).catch((error: unknown) => deps.log(`settings: request failed: ${String(error)}`));
      };
      ipcMain.on('mitram:settings-ready', onReady);
      ipcMain.on('mitram:settings-send', onSend);

      // A single page: any navigation is a bug or an attempt to replace it.
      created.webContents.on('will-navigate', (event) => event.preventDefault());
      created.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      // The page title would otherwise replace the window title, as it did in the chat window.
      created.on('page-title-updated', (event) => event.preventDefault());
      // The composer can turn a switch while this window is open, and a run can add a rule.
      created.on('focus', () => void sendView());

      created.on('closed', () => {
        ipcMain.off('mitram:settings-ready', onReady);
        ipcMain.off('mitram:settings-send', onSend);
        if (window === created) window = undefined;
      });

      void created.loadFile(PAGE);
    },
  };
}
