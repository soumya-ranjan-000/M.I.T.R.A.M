import { describe, expect, it } from 'vitest';
import { parseServers } from '@mitram/core/mcp/config';
import { MCP_PRESETS, buildEntry, findPreset, hasDesktopDisplay } from '@mitram/core/mcp/presets';

describe('the preset catalogue', () => {
  it('offers the servers the user asked for', () => {
    const ids = MCP_PRESETS.map((p) => p.id);
    expect(ids).toEqual(expect.arrayContaining(['playwright', 'github', 'filesystem', 'atlassian', 'postgres', 'figma', 'openpencil']));
  });

  it('has unique ids and a label and description each', () => {
    expect(new Set(MCP_PRESETS.map((p) => p.id)).size).toBe(MCP_PRESETS.length);
    for (const p of MCP_PRESETS) {
      expect(p.label.trim()).not.toBe('');
      expect(p.description.trim()).not.toBe('');
    }
  });

  it('finds a preset by id', () => {
    expect(findPreset('playwright')?.label).toBe('Playwright');
    expect(findPreset('nope')).toBeUndefined();
  });

  // A preset must never ship a credential, and must not invite one into settings.json.
  it('contains no secrets', () => {
    const text = JSON.stringify(MCP_PRESETS.map((p) => p.entry));
    expect(text).not.toMatch(/sk-|ghp_|Bearer [A-Za-z0-9]/);
  });

  it('declares a secret prompt exactly when the entry needs a key', () => {
    for (const p of MCP_PRESETS) {
      // OAuth signs in through the browser, so it has no key to ask for.
      expect(!!p.secret).toBe(!!p.entry.auth && p.entry.auth.kind !== 'oauth');
    }
  });

  it('asks for every placeholder it uses, and uses every field it asks for', () => {
    for (const p of MCP_PRESETS) {
      const text = JSON.stringify(p.entry);
      const used = new Set([...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).filter((n) => n !== 'key'));
      const asked = new Set((p.fields ?? []).map((f) => f.id));
      expect([...used].sort()).toEqual([...asked].sort());
    }
  });
});

describe('buildEntry', () => {
  it('fills placeholders in args', () => {
    const entry = buildEntry(findPreset('filesystem')!, { directory: '/home/me/code' });
    expect(entry.args).toEqual(['-y', '@modelcontextprotocol/server-filesystem', '/home/me/code']);
  });

  it('fills a placeholder in a url', () => {
    const entry = buildEntry({ ...findPreset('atlassian')!, entry: { url: 'https://{host}/mcp' } }, { host: 'example.com' });
    expect(entry.url).toBe('https://example.com/mcp');
  });

  // {key} is substituted at connect time from secret storage, so it must survive this step.
  it('leaves {key} in auth.format alone', () => {
    const entry = buildEntry(findPreset('sentry')!, {});
    expect(entry.auth).toEqual({ kind: 'header', name: 'Authorization', format: 'Bearer {key}' });
  });

  it('keeps the preset itself unchanged', () => {
    const preset = findPreset('filesystem')!;
    const before = JSON.stringify(preset.entry);
    buildEntry(preset, { directory: '/tmp' });
    expect(JSON.stringify(preset.entry)).toBe(before);
  });

  it('leaves an unanswered placeholder in place rather than emptying it', () => {
    const entry = buildEntry(findPreset('filesystem')!, {});
    expect(entry.args).toContain('{directory}');
  });
});

describe('every preset produces a valid server', () => {
  // Sample answers good enough to validate the shape of each preset.
  const answers: Record<string, string> = {
    directory: '/home/me/code',
    connection: 'postgresql://me@localhost:5432/db',
    url: 'https://mcp.atlassian.com/v1/sse',
  };

  it.each(MCP_PRESETS.map((p) => [p.id, p] as const))('%s passes parseServers', (id, preset) => {
    const { servers, problems } = parseServers({ [id]: buildEntry(preset, answers) }, {});
    expect(problems).toEqual([]);
    expect(servers).toHaveLength(1);
    expect(servers[0].enabled).toBe(true);
  });

  it('signs Atlassian in through the browser: streamable HTTP, OAuth, nothing to paste', () => {
    const preset = findPreset('atlassian')!;
    expect(preset.secret).toBeUndefined();
    expect(preset.fields).toBeUndefined();
    const { servers, problems } = parseServers({ atlassian: buildEntry(preset, answers) }, {});
    expect(problems).toEqual([]);
    expect(servers[0].url).toBe('https://mcp.atlassian.com/v1/mcp');
    expect(servers[0].transport).toBe('http');
    expect(servers[0].auth?.kind).toBe('oauth');
  });

  it('signs Figma in through the browser: streamable HTTP, OAuth, nothing to paste', () => {
    const preset = findPreset('figma')!;
    expect(preset.secret).toBeUndefined();
    expect(preset.fields).toBeUndefined();
    const { servers, problems } = parseServers({ figma: buildEntry(preset, answers) }, {});
    expect(problems).toEqual([]);
    expect(servers[0].url).toBe('https://mcp.figma.com/mcp');
    expect(servers[0].transport).toBe('http');
    expect(servers[0].auth?.kind).toBe('oauth');
  });

  it('pairs with OpenPencil in the browser without an API key', () => {
    const preset = findPreset('openpencil')!;
    expect(preset.secret).toBeUndefined();
    const { servers, problems } = parseServers({ openpencil: buildEntry(preset, answers) }, {});
    expect(problems).toEqual([]);
    expect(servers[0].url).toBe('https://cloud.openpencil.dev/mcp');
    expect(servers[0].transport).toBe('http');
    expect(servers[0].auth?.kind).toBe('oauth');
  });

  it('gives GitHub an env-var token on a stdio server', () => {
    const { servers } = parseServers({ github: buildEntry(findPreset('github')!, answers) }, {});
    expect(servers[0].transport).toBe('stdio');
    expect(servers[0].auth).toEqual({ kind: 'env', name: 'GITHUB_PERSONAL_ACCESS_TOKEN', format: '{key}' });
  });
});

describe('choice fields', () => {
  it('gives every choice field at least two options, each with a label', () => {
    for (const preset of MCP_PRESETS) {
      for (const field of preset.fields ?? []) {
        if (field.kind !== 'choice') continue;
        expect(field.choices?.length ?? 0).toBeGreaterThan(1);
        for (const choice of field.choices!) expect(choice.label.trim()).not.toBe('');
      }
    }
  });

  it('only offers choices on fields that declare them', () => {
    for (const preset of MCP_PRESETS) {
      for (const field of preset.fields ?? []) {
        if (field.choices) expect(field.kind).toBe('choice');
      }
    }
  });
});

describe('the Playwright preset', () => {
  const preset = () => findPreset('playwright')!;

  // The bug this guards: left unset, Playwright runs headless on Linux whenever DISPLAY is
  // missing, and the user never learns why no window appeared.
  it('states the browser mode outright instead of letting the server guess', () => {
    const headed = buildEntry(preset(), { headless: 'false' });
    expect(headed.env?.PLAYWRIGHT_MCP_HEADLESS).toBe('false');

    const hidden = buildEntry(preset(), { headless: 'true' });
    expect(hidden.env?.PLAYWRIGHT_MCP_HEADLESS).toBe('true');
  });

  it('offers a visible window as the first choice, flagged as needing a display', () => {
    const field = preset().fields!.find((f) => f.id === 'headless')!;
    expect(field.kind).toBe('choice');
    expect(field.choices![0].value).toBe('false');
    expect(field.choices![0].requiresDisplay).toBe(true);
    // The hidden option must not demand a display, or it could never be offered on a server.
    expect(field.choices![1].requiresDisplay).toBeFalsy();
  });

  it('pins the viewport, so screenshots do not depend on the machine', () => {
    expect(buildEntry(preset(), { headless: 'false' }).args).toContain('--viewport-size');
    expect(buildEntry(preset(), { headless: 'false' }).args).toContain('1280x720');
  });

  it('keeps the persistent profile, so a sign-in done once survives', () => {
    expect(buildEntry(preset(), { headless: 'false' }).args).not.toContain('--isolated');
  });
});

describe('hasDesktopDisplay', () => {
  it('needs DISPLAY on Linux, where a headed Chromium needs an X server', () => {
    expect(hasDesktopDisplay('linux', { DISPLAY: ':0' })).toBe(true);
    expect(hasDesktopDisplay('linux', {})).toBe(false);
  });

  // A Wayland session without XWayland has no DISPLAY, and Playwright's Chromium is an X11 client.
  it('does not accept WAYLAND_DISPLAY on its own', () => {
    expect(hasDesktopDisplay('linux', { WAYLAND_DISPLAY: 'wayland-0' })).toBe(false);
  });

  it('assumes a display on macOS and Windows', () => {
    expect(hasDesktopDisplay('darwin', {})).toBe(true);
    expect(hasDesktopDisplay('win32', {})).toBe(true);
  });
});
