import { describe, expect, it } from 'vitest';
import { addMcpServer, parseCommandLine, validateServerUrl, examplePath } from '@mitram/core/mcp/addServerFlow';
import type { McpServerEntry } from '@mitram/core/mcp/config';
import { fakePrompts, type FakePromptsScript } from './fakes/ports';

/**
 * The "Add MCP server" wizard.
 *
 * The rule these tests exist for: a server's API key is typed into a native password box and goes
 * straight to secret storage. It must never be written into the settings entry, and must never be
 * returned to the caller, because the caller posts to the webview.
 */
const KEY = 'ghp_secret_token_value_123456';

function harness(script: FakePromptsScript = {}, over: { taken?: string[]; isDirectory?: boolean; platform?: string; env?: Record<string, string | undefined> } = {}) {
  const prompts = fakePrompts(script);
  const taken = new Set(over.taken ?? []);
  /** Everything written, in order, so a test can assert the key is saved before the entry. */
  const writes: ({ kind: 'add'; id: string; entry: McpServerEntry } | { kind: 'key'; id: string; key: string })[] = [];

  const run = () =>
    addMcpServer({
      prompts,
      store: {
        freeId: (name) => {
          const base = name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
          return taken.has(base) ? `${base}-2` : base;
        },
        add: async (id, entry) => void writes.push({ kind: 'add', id, entry }),
      },
      saveKey: async (id, key) => void writes.push({ kind: 'key', id, key }),
      pathEnv: { platform: over.platform ?? 'linux', home: '/home/you', base: '/home/you/project', env: {} },
      isDirectory: () => over.isDirectory ?? true,
      platform: over.platform ?? 'linux',
      env: over.env ?? { DISPLAY: ':0' },
    });

  const added = () => writes.filter((w) => w.kind === 'add') as { kind: 'add'; id: string; entry: McpServerEntry }[];
  const keys = () => writes.filter((w) => w.kind === 'key') as { kind: 'key'; id: string; key: string }[];
  return { prompts, run, writes, added, keys };
}

/** The items the user was offered at the nth pick. */
const pickItems = (prompts: ReturnType<typeof fakePrompts>, n: number) =>
  (prompts.calls.filter((c) => c.kind === 'pick')[n]?.detail as { items: string[] }).items;

describe('addMcpServer: the key never reaches the renderer', () => {
  it('saves the key to secret storage and nowhere else', async () => {
    const { run, added, keys } = harness({ picks: ['preset:github'], inputs: [KEY] });
    const id = await run();

    expect(id).toBe('github');
    expect(keys()).toEqual([{ kind: 'key', id: 'github', key: KEY }]);
    // The entry is what gets written to settings.json, so the key must appear nowhere in it.
    expect(JSON.stringify(added()[0].entry)).not.toContain(KEY);
  });

  it('returns only the server id, so the caller has nothing to leak', async () => {
    // The caller posts the result to the webview. A key in the return value would end up there.
    const { run } = harness({ picks: ['preset:github'], inputs: [KEY] });
    expect(await run()).toBe('github');
  });

  it('always hides the key while it is typed', async () => {
    const { prompts, run } = harness({ picks: ['preset:github'], inputs: [KEY] });
    await run();

    const asked = prompts.calls.filter((c) => c.kind === 'input').map((c) => c.detail as { password?: boolean });
    expect(asked.at(-1)?.password).toBe(true);
  });

  it('keeps the key out of the entry on the custom path too', async () => {
    const { run, added, keys } = harness({
      picks: ['custom', 'remote', 'key', 'bearer'],
      inputs: ['my server', 'https://mcp.example.com/mcp', KEY],
    });
    await run();

    expect(keys()[0].key).toBe(KEY);
    expect(JSON.stringify(added()[0].entry)).not.toContain(KEY);
    // The entry says how to send the key, not what it is.
    expect(added()[0].entry.auth).toEqual({ kind: 'header', name: 'Authorization', format: 'Bearer {key}' });
  });

  it('saves the key before writing the server', async () => {
    // The other order leaves a server in settings that starts, fails to authenticate, and
    // reports an error the user has no obvious way to connect to what they just did.
    const { run, writes } = harness({ picks: ['preset:github'], inputs: [KEY] });
    await run();
    expect(writes.map((w) => w.kind)).toEqual(['key', 'add']);
  });
});

describe('addMcpServer: backing out writes nothing', () => {
  const cases: { what: string; script: FakePromptsScript }[] = [
    { what: 'the server picker', script: { picks: [undefined] } },
    { what: 'a preset key prompt', script: { picks: ['preset:github'], inputs: [undefined] } },
    { what: 'a preset field', script: { picks: ['preset:filesystem'], inputs: [undefined] } },
    { what: 'a preset choice', script: { picks: ['preset:playwright', undefined] } },
    { what: 'the custom local-or-remote picker', script: { picks: ['custom', undefined] } },
    { what: 'the custom name', script: { picks: ['custom', 'local'], inputs: [undefined] } },
    { what: 'the custom command', script: { picks: ['custom', 'local'], inputs: ['my server', undefined] } },
    { what: 'the custom URL', script: { picks: ['custom', 'remote'], inputs: ['my server', undefined] } },
    { what: 'the authentication picker', script: { picks: ['custom', 'local', undefined], inputs: ['my server', 'npx thing'] } },
    { what: 'the env variable name', script: { picks: ['custom', 'local', 'key'], inputs: ['my server', 'npx thing', undefined] } },
    { what: 'the custom key', script: { picks: ['custom', 'local', 'key'], inputs: ['my server', 'npx thing', 'API_TOKEN', undefined] } },
    /*
     * The two steps the header question added. A wizard abandoned here must leave no server and
     * no orphan key, exactly like every step before it.
     *
     * Both scripts deliberately supply a key *after* the cancelled step. Without it these tests
     * could not fail: the mutation check showed that ignoring the cancellation still wrote
     * nothing, because the flow carried on to the key prompt, ran out of scripted answers, and
     * abandoned the wizard there instead. The extra input means the only thing stopping a write
     * is the cancellation itself.
     */
    {
      what: 'the header-style picker',
      script: { picks: ['custom', 'remote', 'key', undefined], inputs: ['my server', 'https://mcp.example.com/mcp', KEY] },
    },
    {
      what: 'the custom header name',
      script: { picks: ['custom', 'remote', 'key', 'custom'], inputs: ['my server', 'https://mcp.example.com/mcp', undefined, KEY] },
    },
  ];

  for (const { what, script } of cases) {
    it(`leaves nothing behind when the user cancels at ${what}`, async () => {
      const { run, writes } = harness(script);
      expect(await run()).toBeUndefined();
      // Neither half of the pair: no entry in settings, no orphan key in secret storage.
      expect(writes).toEqual([]);
    });
  }
});

describe('addMcpServer: presets', () => {
  it('fills the entry from the answers', async () => {
    const { run, added } = harness({ picks: ['preset:filesystem'], inputs: ['/home/you/projects'] });
    await run();
    expect(added()[0].entry.args).toEqual(['-y', '@modelcontextprotocol/server-filesystem', '/home/you/projects']);
  });

  it('writes a folder in the form this platform expects', async () => {
    // People paste "Copy as path", which brings quotes and a trailing slash with it.
    const { run, added } = harness({ picks: ['preset:filesystem'], inputs: ['"/home/you/projects/"'] });
    await run();
    expect(added()[0].entry.args?.[2]).toBe('/home/you/projects');
  });

  it('refuses a folder that is not on this machine', async () => {
    // Caught while the prompt is open, so the server is never written at all.
    const { run, writes } = harness({ picks: ['preset:filesystem'], inputs: ['/nope'] }, { isDirectory: false });
    expect(await run()).toBeUndefined();
    expect(writes).toEqual([]);
  });

  it('suggests the open project for a folder', async () => {
    const { prompts, run } = harness({ picks: ['preset:filesystem'], inputs: ['/home/you/projects'] });
    await run();
    const field = prompts.calls.find((c) => c.kind === 'input')!.detail as { value?: string };
    expect(field.value).toBe('/home/you/project');
  });

  it('takes a choice answer as the value, not the label', async () => {
    const { run, added } = harness({ picks: ['preset:playwright', 'true'] });
    await run();
    expect(added()[0].entry.env).toEqual({ PLAYWRIGHT_MCP_HEADLESS: 'true' });
  });

  it('sends a Figma token the way Figma demands', async () => {
    /*
     * Figma rejects a personal access token sent the ordinary way, answering
     * "figd_ tokens must be passed via X-Figma-Token header, not Authorization" — verified
     * against the live server. With `Authorization: Bearer` the connection fails however correct
     * the token is, so the header name and the bare `{key}` format are the whole preset.
     */
    const { run, added, keys } = harness({ picks: ['preset:figma'], inputs: [KEY] });
    const id = await run();

    expect(id).toBe('figma');
    expect(added()[0].entry.auth).toEqual({ kind: 'header', name: 'X-Figma-Token', format: '{key}' });
    // No `Bearer ` prefix: that header carries the token by itself, and a prefix would be sent
    // to Figma as part of the credential.
    expect(added()[0].entry.auth?.format).not.toContain('Bearer');
    expect(keys()[0].key).toBe(KEY);
    expect(JSON.stringify(added()[0].entry)).not.toContain(KEY);
  });

  it('warns before writing an option this machine cannot run', async () => {
    // A visible browser on a machine with no display fails later, mid-conversation, where the
    // reason is far less obvious. Better to say so now.
    const { prompts, run, added } = harness({ picks: ['preset:playwright', 'false'], confirms: [true] }, { platform: 'linux', env: {} });
    await run();

    expect(prompts.calls.some((c) => c.kind === 'confirm')).toBe(true);
    expect(added()[0].entry.env).toEqual({ PLAYWRIGHT_MCP_HEADLESS: 'false' });
  });

  it('abandons that option when the warning is declined', async () => {
    const { run, writes } = harness({ picks: ['preset:playwright', 'false'], confirms: [false] }, { platform: 'linux', env: {} });
    expect(await run()).toBeUndefined();
    expect(writes).toEqual([]);
  });

  it('does not warn where the machine has a display', async () => {
    const { prompts, run } = harness({ picks: ['preset:playwright', 'false'] }, { platform: 'linux', env: { DISPLAY: ':0' } });
    await run();
    expect(prompts.calls.some((c) => c.kind === 'confirm')).toBe(false);
  });

  it('says up front which servers need an account', async () => {
    const { prompts, run } = harness({ picks: [undefined] });
    await run();
    const items = prompts.calls[0].detail as { items: string[] };
    expect(items.items).toContain('preset:github');
    expect(items.items).toContain('custom');
  });
});

describe('addMcpServer: custom servers', () => {
  it('splits a typed command line into the program and its arguments', async () => {
    const { run, added } = harness({ picks: ['custom', 'local', 'none'], inputs: ['my server', 'npx -y @playwright/mcp@latest'] });
    await run();
    expect(added()[0].entry).toEqual({ command: 'npx', args: ['-y', '@playwright/mcp@latest'] });
  });

  it('keeps a bare command as just a command', async () => {
    const { run, added } = harness({ picks: ['custom', 'local', 'none'], inputs: ['my server', 'my-server-binary'] });
    await run();
    expect(added()[0].entry).toEqual({ command: 'my-server-binary' });
  });

  it('turns the typed name into an id that is free', async () => {
    // Two servers with the same name must not overwrite each other.
    const { run, added, keys } = harness({ picks: ['custom', 'remote', 'key', 'bearer'], inputs: ['My Server', 'https://mcp.example.com', KEY] }, { taken: ['my-server'] });
    await run();

    expect(added()[0].id).toBe('my-server-2');
    // The key is filed under the same id, or the server would start without one.
    expect(keys()[0].id).toBe('my-server-2');
  });

  it('lets a server name the header its key goes in', async () => {
    /*
     * Until this existed, every custom remote server was written with
     * `Authorization: Bearer {key}` and there was no way to say otherwise short of hand-editing
     * settings.json. Figma is the case that proved it matters: it answers a token sent that way
     * with "figd_ tokens must be passed via X-Figma-Token header, not Authorization".
     */
    const { run, added } = harness({
      picks: ['custom', 'remote', 'key', 'custom'],
      inputs: ['my server', 'https://mcp.example.com/mcp', 'X-Figma-Token', KEY],
    });
    await run();

    // Bare `{key}`: that header carries the token by itself, and a prefix would be sent to the
    // server as part of the credential.
    expect(added()[0].entry.auth).toEqual({ kind: 'header', name: 'X-Figma-Token', format: '{key}' });
    expect(JSON.stringify(added()[0].entry)).not.toContain(KEY);
  });

  it('still defaults to Authorization: Bearer, which is what most servers want', async () => {
    // The common path must stay one keypress, or this question is a tax on everyone to help the
    // few servers that need it.
    const { run, added } = harness({
      picks: ['custom', 'remote', 'key', 'bearer'],
      inputs: ['my server', 'https://mcp.example.com/mcp', KEY],
    });
    await run();
    expect(added()[0].entry.auth).toEqual({ kind: 'header', name: 'Authorization', format: 'Bearer {key}' });
  });

  it('refuses a header name that would make a malformed request', async () => {
    // A space or a colon produces a request the server rejects as malformed, which surfaces far
    // from here as a connection failure with no obvious cause.
    const { prompts, run } = harness({
      picks: ['custom', 'remote', 'key', 'custom'],
      inputs: ['my server', 'https://mcp.example.com/mcp', 'X-Figma-Token', KEY],
    });
    await run();

    const asked = prompts.calls.filter((c) => c.kind === 'input').at(-2)!.detail as {
      validate?: (text: string) => string | undefined;
    };
    for (const bad of ['X-Api Key', 'Authorization:', 'a b', '']) {
      expect(asked.validate?.(bad), bad).toBeTruthy();
    }
    for (const good of ['X-Figma-Token', 'X-API-Key', 'Authorization']) {
      expect(asked.validate?.(good), good).toBeUndefined();
    }
  });

  it('offers browser sign-in only for a remote server', async () => {
    // A local command has no browser to sign in with.
    const remote = harness({ picks: ['custom', 'remote', 'none'], inputs: ['a', 'https://mcp.example.com'] });
    await remote.run();
    expect(pickItems(remote.prompts, 2)).toEqual(['none', 'key', 'oauth']);

    const local = harness({ picks: ['custom', 'local', 'none'], inputs: ['a', 'thing'] });
    await local.run();
    expect(pickItems(local.prompts, 2)).toEqual(['none', 'key']);
  });

  it('records OAuth as the way in, with no key to store', async () => {
    const { run, added, keys } = harness({ picks: ['custom', 'remote', 'oauth'], inputs: ['a', 'https://mcp.example.com'] });
    await run();
    expect(added()[0].entry.auth).toEqual({ kind: 'oauth' });
    expect(keys()).toEqual([]);
  });

  it('asks a local server which environment variable carries the key', async () => {
    const { run, added } = harness({ picks: ['custom', 'local', 'key'], inputs: ['a', 'thing', 'API_TOKEN', KEY] });
    await run();
    expect(added()[0].entry.auth).toEqual({ kind: 'env', name: 'API_TOKEN' });
  });

  it('writes no authentication when none was asked for', async () => {
    const { run, added, keys } = harness({ picks: ['custom', 'local', 'none'], inputs: ['a', 'thing'] });
    await run();
    expect(added()[0].entry.auth).toBeUndefined();
    expect(keys()).toEqual([]);
  });
});

describe('validateServerUrl', () => {
  it('accepts https', () => {
    expect(validateServerUrl('https://mcp.example.com/mcp')).toBeUndefined();
  });

  it('refuses plain http to another machine', () => {
    // The key, and everything the server returns, would be readable in transit.
    expect(validateServerUrl('http://mcp.example.com')).toContain('https');
  });

  it('allows plain http to this machine, which has no wire to tap', () => {
    expect(validateServerUrl('http://localhost:3000/mcp')).toBeUndefined();
    expect(validateServerUrl('http://127.0.0.1:3000/mcp')).toBeUndefined();
  });

  it('refuses a host that merely looks local', () => {
    // "localhost.evil.com" resolves wherever its owner wants it to.
    expect(validateServerUrl('http://localhost.evil.com')).toContain('https');
    expect(validateServerUrl('http://127.0.0.1.evil.com')).toContain('https');
  });

  it('refuses something that is not a URL at all', () => {
    expect(validateServerUrl('not a url')).toContain('valid URL');
    expect(validateServerUrl('   ')).toContain('required');
  });
});

describe('parseCommandLine', () => {
  it('splits the program from its arguments', () => {
    expect(parseCommandLine('npx -y thing')).toEqual({ command: 'npx', args: ['-y', 'thing'] });
  });

  it('leaves a bare program with no argument list', () => {
    expect(parseCommandLine('  server  ')).toEqual({ command: 'server' });
  });

  it('copes with the extra spaces people paste', () => {
    expect(parseCommandLine('npx   -y    thing')).toEqual({ command: 'npx', args: ['-y', 'thing'] });
  });
});

describe('examplePath', () => {
  it('matches the platform it is shown on', () => {
    expect(examplePath('win32')).toBe('C:\\Users\\you\\projects');
    expect(examplePath('linux')).toBe('/home/you/projects');
  });
});
