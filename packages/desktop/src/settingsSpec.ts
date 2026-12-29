/**
 * What the settings window is told, and what it is believed about.
 *
 * The window edits the settings that decide where an API key is sent, so it is the counterpart of
 * `promptSpec.ts`: the page draws and reports, and every value it sends is checked here before it
 * reaches the settings file or the keychain. No `electron` import, so all of it is tested.
 *
 * Two providers, as in the extension: Azure AI Foundry (Claude) through `endpoint` and `model`,
 * and an OpenAI-compatible endpoint through `openai.endpoint`, `openai.models` and
 * `openai.apiVersion`. Each has its own key.
 *
 * Three more screens, each one switch or field over a setting the extension already has, or one the
 * desktop app adds: Approvals (`agenticMode`, `autoApproveAll`, and this project's always-allowed
 * commands), Editor (`editorCommand`) and Notifications (`notifications`).
 */

import { editorCommandProblem } from './editorCommand';

/** The screens, in the order the window lists them. */
export const SECTIONS = ['providers', 'approvals', 'editor', 'notifications'] as const;
export type SectionId = (typeof SECTIONS)[number];

/** A switch the window may turn. Each is a user setting read from user scope only, or harmless. */
export type ToggleKey = 'agenticMode' | 'autoApproveAll' | 'notifications';

/** An always-allowed command, as `CommandRuleStore` keeps it. */
export interface RuleView {
  command: string;
  anyArgs: boolean;
}

export type ProviderId = 'foundry' | 'openai';

/** A key's state. The value itself never leaves the main process, in either direction but in. */
export type KeyState = 'set' | 'unset';

/** Everything the window draws. Built by the main process from settings and the keychain. */
export interface SettingsView {
  foundry: { endpoint: string; model: string; key: KeyState };
  openai: { endpoint: string; models: string; apiVersion: string; key: KeyState };
  /** False when the OS cannot encrypt: the key fields are disabled rather than stored in the clear. */
  keychain: boolean;
  /** Nothing is set up yet, so the window shows its three-step welcome. */
  firstRun: boolean;
  /** Which card to open on and put the cursor in, when the window was opened for a key. */
  focus?: ProviderId;
  /** The screen to show, when the window was opened for one (`/permissions` opens Approvals). */
  section?: SectionId;
  /**
   * Which opening of the window this view belongs to. The page moves to `focus` and `section`
   * only when it changes, so a redraw (the window regaining focus) does not move the user.
   */
  opened: number;
  approvals: {
    agenticMode: boolean;
    autoApproveAll: boolean;
    /**
     * The always-allowed commands of the project in the window the settings were opened from, or
     * null with no project there: rules belong to a project, so there is no list to show.
     */
    rules: RuleView[] | null;
    /** That project's folder name, so the list says whose it is. */
    project?: string;
  };
  editor: { command: string };
  /** False only when the user turned notifications off. */
  notifications: boolean;
}

/** The result of Test connection, in the words the window shows. */
export interface TestResult {
  provider: ProviderId;
  state: 'testing' | 'ok' | 'fail' | 'skipped';
  title: string;
  detail: string;
}

/** Main process to window. */
export type SettingsMessage =
  | { type: 'view'; view: SettingsView }
  | { type: 'result'; result: TestResult }
  | { type: 'problem'; provider: ProviderId; problem: string }
  /** A request outside the provider cards failed: shown on the screen it came from. */
  | { type: 'notice'; section: Exclude<SectionId, 'providers'>; text: string; ok: boolean };

/** Window to main process, once validated. */
export type SettingsRequest =
  | {
      type: 'save';
      provider: 'foundry';
      endpoint: string;
      model: string;
      /** A new key to store, or undefined to keep the one there is. */
      key?: string;
    }
  | {
      type: 'save';
      provider: 'openai';
      endpoint: string;
      models: string[];
      apiVersion: string;
      key?: string;
    }
  | { type: 'clearKey'; provider: ProviderId }
  | { type: 'test'; provider: ProviderId }
  | { type: 'openFile' }
  | { type: 'setToggle'; key: ToggleKey; value: boolean }
  | { type: 'removeRule'; rule: RuleView }
  | { type: 'saveEditor'; command: string };

/** Longer than any real URL or deployment name, short enough that a pasted file is refused. */
const MAX_FIELD = 2048;
/** Keys are long (Azure's are 84 characters, some tokens several hundred) but not this long. */
const MAX_KEY = 8192;
const MAX_MODELS = 50;

/**
 * Why an endpoint cannot be saved, or null. Empty is allowed: it means "not using this provider".
 *
 * The rule core already applies to the OpenAI endpoint and to voice: `https`, unless it points at
 * this machine. Checked on Save, not just on Test, because the next chat would send the key there.
 */
export function providerEndpointProblem(endpoint: string): string | null {
  const value = endpoint.trim();
  if (value === '') return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'This is not a valid URL. It should start with https://';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'The endpoint must be an https:// address.';
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  if (url.protocol === 'http:' && !local) {
    return 'This endpoint uses plain http. A key is only sent over https, or to this machine.';
  }
  if (url.username || url.password) return 'Leave the user name and password out of the URL; the key goes in the API key field.';
  return null;
}

/** A single-line text value, or null. Control characters would end up inside an HTTP request. */
function line(value: unknown, max: number): string | null {
  if (typeof value !== 'string' || value.length > max) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) return null;
  return value.trim();
}

/** `openai.models` is a list; the window edits it as one comma-separated line. */
export function parseModels(text: string): string[] {
  const seen = new Set<string>();
  for (const part of text.split(',')) {
    const name = part.trim();
    if (name) seen.add(name);
  }
  return [...seen];
}

/**
 * Checks a request from the window. The window is a renderer, so its messages are not trusted
 * because its preload is small: a malformed one is refused here, with the reason, rather than
 * repaired.
 */
export function readRequest(
  raw: unknown,
): { ok: true; request: SettingsRequest } | { ok: false; problem: string; provider?: ProviderId; section?: 'editor' } {
  if (raw === null || typeof raw !== 'object') return { ok: false, problem: 'Not a request.' };
  const message = raw as Record<string, unknown>;
  const provider: ProviderId | undefined = message.provider === 'foundry' || message.provider === 'openai' ? message.provider : undefined;

  switch (message.type) {
    case 'openFile':
      return { ok: true, request: { type: 'openFile' } };
    case 'setToggle': {
      const key = message.key;
      if (key !== 'agenticMode' && key !== 'autoApproveAll' && key !== 'notifications') return { ok: false, problem: 'Unknown switch.' };
      if (typeof message.value !== 'boolean') return { ok: false, problem: 'A switch is on or off.' };
      return { ok: true, request: { type: 'setToggle', key, value: message.value } };
    }
    case 'removeRule': {
      const rule = message.rule as Record<string, unknown> | null;
      const command = rule && typeof rule === 'object' ? line(rule.command, MAX_FIELD) : null;
      if (!command || typeof rule?.anyArgs !== 'boolean') return { ok: false, problem: 'Not a rule.' };
      return { ok: true, request: { type: 'removeRule', rule: { command, anyArgs: rule.anyArgs } } };
    }
    case 'saveEditor': {
      const command = line(message.command, MAX_FIELD);
      if (command === null) return { ok: false, problem: 'The command must be a single line.', section: 'editor' };
      const problem = editorCommandProblem(command);
      if (problem) return { ok: false, problem, section: 'editor' };
      return { ok: true, request: { type: 'saveEditor', command } };
    }
    case 'clearKey':
    case 'test':
      if (!provider) return { ok: false, problem: 'Unknown provider.' };
      return { ok: true, request: { type: message.type, provider } };
    case 'save':
      break;
    default:
      return { ok: false, problem: 'Unknown request.' };
  }

  if (!provider) return { ok: false, problem: 'Unknown provider.' };
  const known: ProviderId = provider;
  const fail = (problem: string) => ({ ok: false as const, problem, provider: known });

  const endpoint = line(message.endpoint, MAX_FIELD);
  if (endpoint === null) return fail('The endpoint must be a single line of text.');
  const endpointProblem = providerEndpointProblem(endpoint);
  if (endpointProblem) return fail(endpointProblem);

  let key: string | undefined;
  if (message.key !== undefined && message.key !== '') {
    const typed = line(message.key, MAX_KEY);
    if (typed === null) return fail('The API key must be a single line.');
    // Spaces inside a key are always a paste accident, never part of a real key.
    if (/\s/.test(typed)) return fail('The API key contains a space. Paste it again.');
    key = typed || undefined;
  }

  if (provider === 'foundry') {
    const model = line(message.model, MAX_FIELD);
    if (model === null) return fail('The model must be a single line of text.');
    if (endpoint && !model) return fail('Enter the model, which is your deployment name.');
    return { ok: true, request: { type: 'save', provider, endpoint, model, key } };
  }

  const modelsText = line(message.models, MAX_FIELD);
  if (modelsText === null) return fail('The models must be a single line, separated by commas.');
  const models = parseModels(modelsText);
  if (models.length > MAX_MODELS) return fail(`At most ${MAX_MODELS} models.`);
  if (endpoint && models.length === 0) return fail('List at least one model (deployment name) served by this endpoint.');
  const apiVersion = line(message.apiVersion, 64);
  if (apiVersion === null) return fail('The API version must be a single line of text.');
  return { ok: true, request: { type: 'save', provider, endpoint, models, apiVersion, key } };
}

/**
 * The settings a save writes, as `ConfigPort.update` calls. An empty value removes the key, so
 * the file keeps only what the user actually set.
 */
export function settingsWrites(request: Extract<SettingsRequest, { type: 'save' }>): [string, unknown][] {
  const value = (v: string) => (v === '' ? undefined : v);
  if (request.provider === 'foundry') {
    return [
      ['endpoint', value(request.endpoint)],
      ['model', value(request.model)],
    ];
  }
  return [
    ['openai.endpoint', value(request.endpoint)],
    ['openai.models', request.models.length ? request.models : undefined],
    ['openai.apiVersion', value(request.apiVersion)],
  ];
}

/**
 * Why the user's settings file cannot be saved over, or null.
 *
 * `ConfigPort.update` writes the whole file from what it parsed, and a file that does not parse
 * reads as empty. Saving over it would silently replace a hand-edited file that has one trailing
 * comma with two settings. So the window refuses, and says where the file is.
 */
export function settingsFileProblem(text: string | undefined): string | null {
  if (text === undefined || text.trim() === '') return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return null;
  } catch {
    // Falls through to the same answer.
  }
  return 'Your settings file is not valid JSON, so saving here would replace it. Fix it with "Open settings file…" first.';
}

/** What a failed test request means, in plain words. Never includes the key, or the request. */
export function describeTestFailure(error: unknown): { title: string; detail: string } {
  const e = error as { status?: number; message?: string; name?: string; code?: string; cause?: { code?: string } } | null;
  const status = typeof e?.status === 'number' ? e.status : undefined;
  if (status === 401 || status === 403) {
    return { title: `The key was rejected (${status}).`, detail: 'Check the key, and that it belongs to this resource.' };
  }
  if (status === 404) {
    return { title: 'Not found (404).', detail: 'Check the endpoint URL, and that the model is the name of a deployment on it.' };
  }
  if (status === 429) return { title: 'Rate limited (429).', detail: 'The endpoint and key work; the service is busy. Try again shortly.' };
  if (status !== undefined && status >= 500) return { title: `The service returned an error (${status}).`, detail: 'Try again shortly.' };
  if (status !== undefined) return { title: `The request failed (${status}).`, detail: oneLine(e?.message) };
  if (e?.name === 'AbortError' || e?.name === 'APIUserAbortError' || e?.name === 'TimeoutError') {
    return { title: 'No answer within 30 seconds.', detail: 'Check the endpoint URL, and that this machine can reach it.' };
  }
  const code = e?.code ?? e?.cause?.code;
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return { title: 'The endpoint\u2019s host was not found.', detail: 'Check the endpoint URL.' };
  if (code === 'ECONNREFUSED') return { title: 'Nothing is listening at the endpoint.', detail: 'Check the endpoint URL and port.' };
  if (typeof code === 'string' && /CERT|SSL|TLS/.test(code)) {
    return { title: 'The endpoint\u2019s certificate was not accepted.', detail: oneLine(e?.message) };
  }
  return { title: 'Could not connect.', detail: oneLine(e?.message) };
}

function oneLine(text: string | undefined): string {
  if (!text) return '';
  const first = text.split('\n')[0].trim();
  return first.length > 300 ? `${first.slice(0, 300)}…` : first;
}

/**
 * The value `notifications` takes when the switch is turned. Off is `off`. On keeps `always` for
 * someone who chose it in the file, and is otherwise the default, `whenAway`, written as no value
 * so the file keeps only what the user changed.
 */
export function notificationsWrite(on: boolean, current: unknown): string | undefined {
  if (!on) return 'off';
  return current === 'always' ? 'always' : undefined;
}

/** How a rule is labelled, as in the design: a prefix rule matches any further arguments. */
export function ruleScope(rule: RuleView): string {
  return rule.anyArgs ? 'exact prefix' : 'exact';
}
