// The catalogue behind "Add MCP server". Pure data plus small helpers, so tests can use it
// without vscode. Keep it free of vscode/node imports.

import type { McpServerEntry } from './config';

/** One option of a `choice` field. */
export interface PresetChoice {
  /** What the answer becomes, e.g. `"false"` for an environment variable the server reads. */
  value: string;
  label: string;
  detail?: string;
  /**
   * This option only works where the machine has a desktop display, so the wizard warns before
   * writing it on a machine without one. A visible browser is the case that matters.
   */
  requiresDisplay?: boolean;
}

/** A value the user must supply before a preset can be used. */
export interface PresetField {
  /** Where the answer goes: an argument placeholder, or an env/header value. */
  id: string;
  label: string;
  placeholder?: string;
  /** Shown under the prompt, e.g. where to create the token. */
  hint?: string;
  /**
   * A folder: the wizard suggests the workspace and writes it in this platform's form.
   * A choice: the wizard offers `choices` instead of a text box.
   */
  kind?: 'directory' | 'choice';
  /** The options for `kind: 'choice'`. The first is the default. */
  choices?: PresetChoice[];
}

export interface McpPreset {
  /** Suggested server id; the store makes it unique if taken. */
  id: string;
  label: string;
  description: string;
  /** The settings entry, with `{field}` placeholders filled in from the answers. */
  entry: McpServerEntry;
  /** Plain values the user is asked for, e.g. a directory or a site URL. */
  fields?: PresetField[];
  /** Set when the server needs an API key, which is stored as a secret. Not used for OAuth, which signs in through the browser. */
  secret?: {
    label: string;
    hint: string;
  };
}

/**
 * Servers offered in the picker. Each is a published MCP server; the commands are the ones from
 * their own documentation. Nothing here contains a credential.
 */
export const MCP_PRESETS: McpPreset[] = [
  {
    id: 'playwright',
    label: 'Playwright',
    description: 'Drive a real browser: navigate, click, type, read pages and take screenshots.',
    entry: {
      command: 'npx',
      // A fixed viewport, so screenshots and page layout do not depend on the machine.
      args: ['-y', '@playwright/mcp@latest', '--viewport-size', '1280x720'],
      // Said outright rather than left to the server to guess. Left unset, Playwright runs headless
      // on Linux whenever DISPLAY is missing, so the user silently loses the window they asked for;
      // set, a browser that cannot open a window fails loudly instead, which is the better failure.
      env: { PLAYWRIGHT_MCP_HEADLESS: '{headless}' },
    },
    fields: [
      {
        id: 'headless',
        label: 'How should the browser run?',
        kind: 'choice',
        choices: [
          {
            value: 'false',
            label: 'Visible window',
            detail: 'Watch the agent work, and sign in to sites yourself. Needs a desktop session.',
            requiresDisplay: true,
          },
          { value: 'true', label: 'Headless', detail: 'No window at all. For a server, or when you never need to see the page.' },
        ],
      },
    ],
  },
  {
    id: 'github',
    label: 'GitHub',
    description: 'Issues, pull requests, code search and file contents on GitHub.',
    entry: {
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      auth: { kind: 'env', name: 'GITHUB_PERSONAL_ACCESS_TOKEN' },
    },
    secret: {
      label: 'GitHub personal access token',
      hint: 'Create one at github.com/settings/tokens. Stored in VS Code secret storage, never in settings.json.',
    },
  },
  {
    id: 'filesystem',
    label: 'Filesystem',
    description: 'Read and write files in one directory you choose, through the server.',
    entry: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '{directory}'] },
    fields: [
      {
        id: 'directory',
        label: 'Directory the server may access',
        placeholder: '/home/you/projects',
        hint: 'The server can read and write anything under this path.',
        kind: 'directory',
      },
    ],
  },
  {
    id: 'atlassian',
    label: 'Atlassian (Jira and Confluence)',
    description: 'Search and update Jira issues and Confluence pages. You sign in with your Atlassian account in the browser.',
    // Atlassian's hosted server uses OAuth 2.1 with dynamic client registration: nothing to paste.
    entry: { url: 'https://mcp.atlassian.com/v1/mcp', transport: 'http', auth: { kind: 'oauth' } },
  },
  {
    id: 'postgres',
    label: 'PostgreSQL',
    description: 'Inspect schemas and run read-only queries against a database.',
    entry: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-postgres', '{connection}'] },
    fields: [
      {
        id: 'connection',
        label: 'Connection string',
        placeholder: 'postgresql://user@localhost:5432/mydb',
        hint: 'Prefer a read-only user. It is stored in settings.json, so leave the password out if you can.',
      },
    ],
  },
  {
    id: 'figma',
    label: 'Figma',
    description: 'Read designs, components and styles from your Figma files.',
    entry: {
      url: 'https://mcp.figma.com/mcp',
      transport: 'http',
      /*
       * `X-Figma-Token`, not the usual `Authorization: Bearer`.
       *
       * Figma rejects a personal access token sent the ordinary way, with
       * "figd_ tokens must be passed via X-Figma-Token header, not Authorization" — so a server
       * added by hand with the Bearer default could never connect, whatever the user did with
       * the key.
       *
       * The key goes through whole, with no prefix, which is why `format` is bare `{key}`.
       */
      auth: { kind: 'header', name: 'X-Figma-Token', format: '{key}' },
    },
    secret: {
      label: 'Figma personal access token',
      hint: 'Create one in Figma under Settings → Security → Personal access tokens. Stored in secret storage, never in settings.json.',
    },
  },
  {
    id: 'sentry',
    label: 'Sentry',
    description: 'Look up issues and stack traces from your Sentry projects.',
    entry: {
      url: 'https://mcp.sentry.dev/mcp',
      auth: { kind: 'header', name: 'Authorization', format: 'Bearer {key}' },
    },
    secret: {
      label: 'Sentry auth token',
      hint: 'Create one under Settings → Auth Tokens in Sentry. Stored in VS Code secret storage.',
    },
  },
];

/**
 * Whether a headed browser could open here. On Linux that needs an X server, which XWayland
 * provides on a Wayland desktop; macOS and Windows always have one. Chromium also needs the
 * credentials in `XAUTHORITY` where the display is XWayland's, but that is the child environment's
 * job, not this check's: see `DISPLAY_ENV_VARS`.
 */
export function hasDesktopDisplay(platform: string, env: Record<string, string | undefined>): boolean {
  return platform !== 'linux' || !!env.DISPLAY;
}

/** The preset with this id, if any. */
export function findPreset(id: string): McpPreset | undefined {
  return MCP_PRESETS.find((p) => p.id === id);
}

const PLACEHOLDER = /\{([a-zA-Z0-9_]+)\}/g;

/** Replaces `{field}` placeholders in a string with the user's answers. */
function fill(value: string, answers: Record<string, string>): string {
  // `{key}` belongs to auth.format and is filled in at connect time from the secret store.
  return value.replace(PLACEHOLDER, (match, name: string) => (name === 'key' ? match : (answers[name] ?? match)));
}

/** The settings entry for a preset, with the user's answers filled in. */
export function buildEntry(preset: McpPreset, answers: Record<string, string>): McpServerEntry {
  const entry = preset.entry;
  const out: McpServerEntry = {};
  if (entry.command) out.command = entry.command;
  if (entry.args) out.args = entry.args.map((a) => fill(a, answers));
  if (entry.url) out.url = fill(entry.url, answers);
  if (entry.transport) out.transport = entry.transport;
  if (entry.env) {
    out.env = Object.fromEntries(Object.entries(entry.env).map(([k, v]) => [k, fill(v, answers)]));
  }
  if (entry.headers) {
    out.headers = Object.fromEntries(Object.entries(entry.headers).map(([k, v]) => [k, fill(v, answers)]));
  }
  if (entry.auth) out.auth = { ...entry.auth };
  return out;
}
