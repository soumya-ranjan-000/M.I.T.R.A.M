// The "Add MCP server" wizard: which question comes next, what counts as a valid answer, and
// what gets written where.
//
// The questions themselves are asked by the host through `PromptsPort`, natively in both hosts.
// That is deliberate and is the point of this module: a server's API key is typed into a native
// password box and goes straight to secret storage, so it never passes through the renderer and
// never reaches settings.

import type { PathEnv } from './paths';
import type { McpAuth, McpServerEntry } from './config';
import type { PickItem, PromptsPort } from '../ports';
import { normalizeDirectory } from './paths';
import { MCP_PRESETS, type McpPreset, type PresetField, buildEntry, hasDesktopDisplay } from './presets';

export interface AddServerDeps {
  prompts: PromptsPort;
  /** Where the server entry is written. Only the two methods the wizard needs. */
  store: {
    freeId(name: string): string;
    add(id: string, entry: McpServerEntry): Promise<void>;
  };
  /** Saves the server's key where only the host can read it. Never the settings file. */
  saveKey(id: string, key: string): Promise<void>;
  /** For turning a typed path into the form this platform's programs expect. */
  pathEnv: PathEnv;
  /** Whether a folder exists on this machine. Injected so the flow stays testable off-disk. */
  isDirectory(dir: string): boolean;
  platform: string;
  env: Record<string, string | undefined>;
}

/** Cancelling any question abandons the whole wizard, so every step returns this. */
const CANCELLED = undefined;

/** A sample folder in this platform's own style, for prompts and error messages. */
export function examplePath(platform: string): string {
  return platform === 'win32' ? 'C:\\Users\\you\\projects' : '/home/you/projects';
}

/**
 * Splits a typed command line into the program and its arguments.
 *
 * Whitespace is good enough for the `program arg arg` form these commands take; anything that
 * needs quoting is better set up in the settings file by hand.
 */
export function parseCommandLine(text: string): { command: string; args?: string[] } {
  const parts = text.trim().split(/\s+/);
  return parts.length > 1 ? { command: parts[0], args: parts.slice(1) } : { command: parts[0] };
}

/**
 * Rejects a server URL that is neither https nor a loopback address.
 *
 * Plain http to another machine would put the key, and everything the server returns, on the
 * wire in the clear. Loopback is allowed because a server on this machine has no wire to tap.
 */
export function validateServerUrl(text: string): string | undefined {
  const value = text.trim();
  if (!value) return 'A URL is required.';
  try {
    const parsed = new URL(value);
    const local = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
    return parsed.protocol === 'https:' || local ? undefined : 'The URL must use https, unless it points at localhost.';
  } catch {
    return 'That is not a valid URL.';
  }
}

const required = (label: string) => (text: string) => (text.trim() ? undefined : `${label} is required.`);

/**
 * Runs the wizard. Resolves with the new server's id, or undefined if the user backed out.
 *
 * Nothing is written until every question has been answered: a wizard abandoned halfway leaves
 * no half-configured server behind.
 */
export async function addMcpServer(deps: AddServerDeps): Promise<string | undefined> {
  const items: PickItem[] = [
    ...MCP_PRESETS.map((preset) => ({
      id: `preset:${preset.id}`,
      label: preset.label,
      detail: preset.description,
      // Said up front, so nobody picks a server and then finds they need an account.
      description: preset.secret ? 'needs an API key' : undefined,
    })),
    { id: 'custom', label: 'Custom…', detail: 'Enter a command or URL yourself.' },
  ];
  const picked = await deps.prompts.pick(items, { title: 'Add MCP server', placeholder: 'Choose a server to add' });
  if (!picked) return CANCELLED;

  if (picked.id === 'custom') return addCustomServer(deps);
  const preset = MCP_PRESETS.find((p) => `preset:${p.id}` === picked.id);
  return preset ? addFromPreset(deps, preset) : CANCELLED;
}

/** Asks for a preset's fields and key, then writes it. */
async function addFromPreset(deps: AddServerDeps, preset: McpPreset): Promise<string | undefined> {
  const answers: Record<string, string> = {};
  for (const field of preset.fields ?? []) {
    const answer = field.kind === 'choice' ? await askChoice(deps, preset, field) : await askText(deps, preset, field);
    if (answer === CANCELLED) return CANCELLED;
    answers[field.id] = answer;
  }

  const id = deps.store.freeId(preset.id);
  // The key is saved under the id before the entry exists, so a server is never written to
  // settings in a state where it would start, fail to authenticate and report an error.
  if (preset.secret && !(await askKey(deps, id, preset.secret.label, preset.secret.hint))) return CANCELLED;

  await deps.store.add(id, buildEntry(preset, answers));
  return id;
}

/** A text or folder field. */
async function askText(deps: AddServerDeps, preset: McpPreset, field: PresetField): Promise<string | undefined> {
  const folder = field.kind === 'directory';
  const sample = examplePath(deps.platform);
  const value = await deps.prompts.input({
    title: `Add ${preset.label}`,
    prompt: field.label,
    placeholder: folder ? sample : field.placeholder,
    // A folder defaults to the open project, which is what people almost always mean.
    value: folder ? deps.pathEnv.base : field.id === 'url' ? field.placeholder : undefined,
    validate: (text) => {
      if (!text.trim()) return `${field.label} is required.`;
      if (!folder) return undefined;
      const dir = normalizeDirectory(text, deps.pathEnv);
      if (!dir) return `Enter the full path of a folder, e.g. ${sample}`;
      return deps.isDirectory(dir) ? undefined : `"${dir}" is not a folder that exists on this machine.`;
    },
  });
  if (value === undefined) return CANCELLED;
  // Written the way this platform's programs expect: no quotes, one kind of slash, no trailing one.
  return folder ? (normalizeDirectory(value, deps.pathEnv) ?? value.trim()) : value.trim();
}

/**
 * Offers a `choice` field's options.
 *
 * An option that needs a desktop display is confirmed first on a machine without one, because
 * the server would otherwise be written now and fail later, in the middle of a conversation,
 * where the reason is far less obvious.
 */
async function askChoice(deps: AddServerDeps, preset: McpPreset, field: PresetField): Promise<string | undefined> {
  const choices = field.choices ?? [];
  const picked = await deps.prompts.pick(
    choices.map((choice) => ({ id: choice.value, label: choice.label, detail: choice.detail })),
    { title: `Add ${preset.label}`, placeholder: field.label },
  );
  if (!picked) return CANCELLED;

  const choice = choices.find((c) => c.value === picked.id);
  if (choice?.requiresDisplay && !hasDesktopDisplay(deps.platform, deps.env)) {
    const ok = await deps.prompts.confirm(
      `This machine has no desktop display, so "${choice.label}" cannot open one. The server will report an error instead of falling back to a hidden browser.`,
      { confirmLabel: 'Add anyway', destructive: true },
    );
    if (!ok) return CANCELLED;
  }
  return picked.id;
}

/** The "Custom…" path: a command line or a URL, typed by the user. */
async function addCustomServer(deps: AddServerDeps): Promise<string | undefined> {
  const kind = await deps.prompts.pick(
    [
      { id: 'local', label: 'Local command', detail: 'Run a server on this machine, e.g. npx -y @playwright/mcp@latest' },
      { id: 'remote', label: 'Remote URL', detail: 'Connect to a server over https' },
    ],
    { title: 'Add MCP server', placeholder: 'How should M.I.T.R.A.M reach this server?' },
  );
  if (!kind) return CANCELLED;
  const local = kind.id === 'local';

  const name = await deps.prompts.input({
    title: 'Add MCP server',
    prompt: 'A short name for this server',
    placeholder: 'my-server',
    validate: required('A name'),
  });
  if (name === undefined) return CANCELLED;

  const entry: McpServerEntry = {};
  if (local) {
    const command = await deps.prompts.input({
      title: 'Add MCP server',
      prompt: 'The command that starts the server',
      placeholder: 'npx -y @playwright/mcp@latest',
      validate: required('A command'),
    });
    if (command === undefined) return CANCELLED;
    Object.assign(entry, parseCommandLine(command));
  } else {
    const url = await deps.prompts.input({
      title: 'Add MCP server',
      prompt: 'The server URL',
      placeholder: 'https://mcp.example.com/mcp',
      validate: validateServerUrl,
    });
    if (url === undefined) return CANCELLED;
    entry.url = url.trim();
  }

  const id = deps.store.freeId(name);
  const auth = await deps.prompts.pick(
    [
      { id: 'none', label: 'No authentication' },
      { id: 'key', label: 'API key', detail: 'Stored in secret storage, never in settings.json' },
      // OAuth signs in through the browser, which a local command has no way to do.
      ...(local ? [] : [{ id: 'oauth', label: 'Sign in with your browser (OAuth)', detail: 'For servers such as Atlassian and Sentry that offer it. No key to paste' }]),
    ],
    { title: `Add ${id}`, placeholder: 'Does this server need an API key?' },
  );
  if (!auth) return CANCELLED;

  if (auth.id === 'oauth') entry.auth = { kind: 'oauth' };

  if (auth.id === 'key') {
    if (local) {
      const variable = await deps.prompts.input({
        title: `Add ${id}`,
        prompt: 'Name of the environment variable that holds the key',
        placeholder: 'API_TOKEN',
        validate: required('A name'),
      });
      if (variable === undefined) return CANCELLED;
      entry.auth = { kind: 'env', name: variable.trim() };
    } else {
      const header = await askHeader(deps, id);
      if (header === CANCELLED) return CANCELLED;
      entry.auth = header;
    }
    if (!(await askKey(deps, id, `API key for ${id}`, 'Stored in secret storage, never in settings.json.'))) return CANCELLED;
  }

  await deps.store.add(id, entry);
  return id;
}

/**
 * Asks how a remote server wants its key sent.
 *
 * This used to be assumed: every custom remote server was written with
 * `Authorization: Bearer {key}`, which is what most servers want and what nearly everyone would
 * choose. The trouble is that it was the *only* thing the wizard could produce, so a server
 * wanting any other header could not be added through the UI at all — the user had to find
 * `settings.json` and know that `auth.name` and `auth.format` existed.
 *
 * Figma is a real example: it refuses a token sent the usual way, answering
 * "figd_ tokens must be passed via X-Figma-Token header, not Authorization", so a server added
 * here could never connect however correct the key was.
 *
 * The default is still Bearer and is one keypress away, so the common path is unchanged.
 */
async function askHeader(deps: AddServerDeps, id: string): Promise<McpAuth | undefined> {
  const style = await deps.prompts.pick(
    [
      { id: 'bearer', label: 'Authorization: Bearer <key>', detail: 'What most servers expect' },
      { id: 'custom', label: 'A different header…', detail: 'For example X-Figma-Token or X-API-Key' },
    ],
    { title: `Add ${id}`, placeholder: 'How should the key be sent?' },
  );
  if (!style) return CANCELLED;
  if (style.id === 'bearer') return { kind: 'header', name: 'Authorization', format: 'Bearer {key}' };

  const name = await deps.prompts.input({
    title: `Add ${id}`,
    prompt: 'Name of the header that carries the key',
    placeholder: 'X-Figma-Token',
    validate: (text) => {
      const value = text.trim();
      if (!value) return 'A header name is required.';
      // A header name with a space or a colon in it produces a request the server rejects as
      // malformed, which surfaces far from here as a connection failure with no obvious cause.
      return /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(value) ? undefined : 'A header name cannot contain spaces or punctuation such as ":".';
    },
  });
  if (name === undefined) return CANCELLED;
  // The key goes through whole: a header like `X-Figma-Token` carries the token by itself, and a
  // prefix would be sent to the server as part of the credential.
  return { kind: 'header', name: name.trim(), format: '{key}' };
}

/**
 * Asks for a server's API key and stores it.
 *
 * `password` is always set: the key is typed into a native box, goes straight to secret storage,
 * and is never returned to the caller, so there is no path by which it could reach the renderer
 * or be written into the settings entry.
 */
async function askKey(deps: AddServerDeps, id: string, label: string, hint: string): Promise<boolean> {
  const key = await deps.prompts.input({
    title: label,
    prompt: hint,
    password: true,
    validate: required('A key'),
  });
  if (key === undefined) return false;
  await deps.saveKey(id, key.trim());
  return true;
}
