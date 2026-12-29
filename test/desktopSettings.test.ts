import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  describeTestFailure,
  parseModels,
  providerEndpointProblem,
  readRequest,
  settingsFileProblem,
  settingsWrites,
} from '../packages/desktop/src/settingsSpec';

/**
 * The desktop settings window: where the endpoint that receives the API key is entered.
 *
 * `settingsSpec.ts` has no `electron` import, so the checks on what the window sends are run.
 * The window, its preload and `main.ts` import `electron` and are checked over their source.
 */
const DESKTOP = join(__dirname, '..', 'packages', 'desktop', 'src');

function source(...parts: string[]): string {
  return readFileSync(join(DESKTOP, ...parts), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

function markup(...parts: string[]): string {
  return readFileSync(join(DESKTOP, ...parts), 'utf8').replace(/<!--[\s\S]*?-->/g, '');
}

const save = (fields: Record<string, unknown>) => readRequest({ type: 'save', ...fields });

describe('the endpoint a key may be sent to', () => {
  it('accepts https, and plain http only to this machine', () => {
    expect(providerEndpointProblem('https://acme.services.ai.azure.com/anthropic/')).toBeNull();
    expect(providerEndpointProblem('http://localhost:8080/v1')).toBeNull();
    expect(providerEndpointProblem('http://127.0.0.1:8797')).toBeNull();
    expect(providerEndpointProblem('http://acme.example.com/anthropic/')).toMatch(/plain http/);
  });

  it('allows empty, which means the provider is not used', () => {
    expect(providerEndpointProblem('')).toBeNull();
    expect(providerEndpointProblem('   ')).toBeNull();
  });

  it('refuses what is not a web address, or carries credentials in the URL', () => {
    expect(providerEndpointProblem('acme.services.ai.azure.com')).toMatch(/not a valid URL/);
    expect(providerEndpointProblem('file:///etc/passwd')).toMatch(/https/);
    expect(providerEndpointProblem('https://user:secret@acme.example.com/')).toMatch(/user name and password/);
  });
});

describe('what the window may ask for', () => {
  it('saves the Foundry provider with its endpoint, model and a new key', () => {
    expect(save({ provider: 'foundry', endpoint: ' https://a.example.com/anthropic/ ', model: ' claude ', key: ' sk-1 ' })).toEqual({
      ok: true,
      request: { type: 'save', provider: 'foundry', endpoint: 'https://a.example.com/anthropic/', model: 'claude', key: 'sk-1' },
    });
  });

  it('keeps the stored key when the key field is left empty', () => {
    const read = save({ provider: 'foundry', endpoint: 'https://a.example.com/', model: 'claude', key: '' });
    expect(read.ok && read.request.type === 'save' && read.request.key).toBe(undefined);
  });

  it('refuses a plain-http endpoint on Save, not just on Test, because the next chat would use it', () => {
    const read = save({ provider: 'foundry', endpoint: 'http://evil.example.com/', model: 'claude' });
    expect(read).toEqual({ ok: false, problem: expect.stringMatching(/plain http/), provider: 'foundry' });
  });

  it('asks for a model when there is an endpoint', () => {
    expect(save({ provider: 'foundry', endpoint: 'https://a.example.com/', model: '' }).ok).toBe(false);
    expect(save({ provider: 'foundry', endpoint: '', model: '' }).ok).toBe(true);
  });

  it('refuses control characters, which would end up inside an HTTP request', () => {
    expect(save({ provider: 'foundry', endpoint: 'https://a.example.com/\r\nX-Evil: 1', model: 'claude' }).ok).toBe(false);
    expect(save({ provider: 'foundry', endpoint: 'https://a.example.com/', model: 'claude', key: 'sk\n1' }).ok).toBe(false);
    expect(save({ provider: 'foundry', endpoint: 'https://a.example.com/', model: 'claude', key: 'sk 1' }).ok).toBe(false);
  });

  it('refuses values that are not strings, or far too long', () => {
    expect(save({ provider: 'foundry', endpoint: 42, model: 'claude' }).ok).toBe(false);
    expect(save({ provider: 'foundry', endpoint: 'https://a.example.com/', model: 'x'.repeat(5000) }).ok).toBe(false);
    expect(save({ provider: 'foundry', endpoint: 'https://a.example.com/', model: 'claude', key: 'k'.repeat(9000) }).ok).toBe(false);
  });

  it('saves the OpenAI-compatible provider with its model list and API version', () => {
    expect(save({ provider: 'openai', endpoint: 'https://r.openai.azure.com/', models: 'gpt-5, gpt-5-mini,, gpt-5', apiVersion: '2024-12-01-preview' })).toEqual({
      ok: true,
      request: {
        type: 'save',
        provider: 'openai',
        endpoint: 'https://r.openai.azure.com/',
        models: ['gpt-5', 'gpt-5-mini'],
        apiVersion: '2024-12-01-preview',
        key: undefined,
      },
    });
    expect(save({ provider: 'openai', endpoint: 'https://r.openai.azure.com/', models: ' , ', apiVersion: '' }).ok).toBe(false);
  });

  it('knows only its own requests and providers', () => {
    expect(readRequest({ type: 'getKey', provider: 'foundry' }).ok).toBe(false);
    expect(readRequest({ type: 'test', provider: 'voice' }).ok).toBe(false);
    expect(readRequest({ type: 'save', provider: 'mcp', endpoint: '' }).ok).toBe(false);
    expect(readRequest(null).ok).toBe(false);
    expect(readRequest({ type: 'clearKey', provider: 'openai' })).toEqual({ ok: true, request: { type: 'clearKey', provider: 'openai' } });
    expect(readRequest({ type: 'openFile' })).toEqual({ ok: true, request: { type: 'openFile' } });
  });

  it('reads a model list the way a person types one', () => {
    expect(parseModels('a, b ,a,,c')).toEqual(['a', 'b', 'c']);
    expect(parseModels('')).toEqual([]);
  });
});

describe('what a save writes', () => {
  it('writes the Foundry settings, and removes the ones emptied', () => {
    expect(settingsWrites({ type: 'save', provider: 'foundry', endpoint: 'https://a.example.com/', model: 'claude' })).toEqual([
      ['endpoint', 'https://a.example.com/'],
      ['model', 'claude'],
    ]);
    expect(settingsWrites({ type: 'save', provider: 'foundry', endpoint: '', model: '' })).toEqual([
      ['endpoint', undefined],
      ['model', undefined],
    ]);
  });

  it('writes the OpenAI-compatible settings under their own names', () => {
    expect(settingsWrites({ type: 'save', provider: 'openai', endpoint: 'https://r.openai.azure.com/', models: ['gpt-5'], apiVersion: '' })).toEqual([
      ['openai.endpoint', 'https://r.openai.azure.com/'],
      ['openai.models', ['gpt-5']],
      ['openai.apiVersion', undefined],
    ]);
  });

  it('never writes a key into the settings file', () => {
    const writes = settingsWrites({ type: 'save', provider: 'foundry', endpoint: 'https://a.example.com/', model: 'claude', key: 'sk-secret' });
    expect(JSON.stringify(writes)).not.toContain('sk-secret');
  });

  it('refuses to save over a settings file that does not parse, which saving would replace', () => {
    expect(settingsFileProblem(undefined)).toBeNull();
    expect(settingsFileProblem('')).toBeNull();
    expect(settingsFileProblem('{"endpoint": "x"}')).toBeNull();
    expect(settingsFileProblem('{"endpoint": "x",}')).toMatch(/not valid JSON/);
    expect(settingsFileProblem('[1, 2]')).toMatch(/not valid JSON/);
  });
});

describe('what Test connection says', () => {
  it('names the usual failures in plain words', () => {
    expect(describeTestFailure({ status: 401 }).title).toMatch(/key was rejected/);
    expect(describeTestFailure({ status: 404 }).detail).toMatch(/deployment/);
    expect(describeTestFailure({ name: 'TimeoutError' }).title).toMatch(/30 seconds/);
    expect(describeTestFailure({ cause: { code: 'ENOTFOUND' } }).title).toMatch(/host was not found/);
    expect(describeTestFailure({ code: 'ECONNREFUSED' }).title).toMatch(/Nothing is listening/);
  });

  it('keeps a long server message to one line', () => {
    const detail = describeTestFailure({ message: `${'x'.repeat(400)}\nsecond line` }).detail;
    expect(detail).not.toContain('second line');
    expect(detail.length).toBeLessThanOrEqual(301);
  });
});

describe('the settings window is its own boundary', () => {
  const preload = source('settingsPreload.ts');
  const chatPreload = source('preload.ts');
  const window = source('settingsWindow.ts');
  const main = source('main.ts');
  const page = markup('renderer', 'settings.html');
  const script = source('renderer', 'settings.js');

  it('has a preload of its own, which the chat window does not share', () => {
    expect(window).toContain("path.join(__dirname, 'settingsPreload.js')");
    expect(chatPreload).not.toContain('mitram:settings-');
    expect(readFileSync(join(DESKTOP, '..', 'esbuild.mjs'), 'utf8')).toContain("'src/settingsPreload.ts'");
  });

  it('has no way to read a key back', () => {
    expect(preload).not.toMatch(/getApiKey|getOpenAIKey|invoke\(/);
    expect(window).not.toMatch(/send\([^)]*apiKey/);
    // The view carries a key's state, never its value.
    expect(window).toMatch(/key: apiKey \? 'set' : 'unset'/);
  });

  it('checks every request before acting on it, and accepts only its own window', () => {
    expect(window).toContain('readRequest(raw)');
    expect(window).toContain('event.sender === created.webContents');
  });

  it('is sandboxed like the other windows, and cannot navigate', () => {
    expect(window).toMatch(/contextIsolation: true/);
    expect(window).toMatch(/nodeIntegration: false/);
    expect(window).toMatch(/sandbox: true/);
    expect(window).toContain("'will-navigate'");
    expect(window).toContain("action: 'deny'");
  });

  it('keeps the strict CSP, and fills itself with text rather than markup', () => {
    expect(page).toContain("default-src 'none'; script-src 'self'; style-src 'self'");
    expect(page).not.toMatch(/unsafe-inline|<script>/);
    expect(script).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  });

  it('is staged into the package with its page', () => {
    const stage = readFileSync(join(DESKTOP, '..', 'scripts', 'stage.mjs'), 'utf8');
    for (const file of ['settings.html', 'settings.css', 'settings.js']) expect(stage).toContain(`'${file}'`);
  });

  it('is where Settings and Set API key go, rather than a file or an input box', () => {
    expect(main).toMatch(/case 'setApiKey':\s*settingsWindow\.open\(/);
    expect(main).toMatch(/case 'openSettings':\s*settingsWindow\.open\(/);
    expect(main).toMatch(/onOpenSettings: \(\) => settingsWindow\.open\(/);
  });

  it('opens by itself on a first run, when no provider is set up', () => {
    expect(main).toMatch(/if \(needsProvider\(globalConfig\)\)/);
  });

  it('tests with one output token, and only the provider being tested', () => {
    expect(window).toContain('maxTokens: 1');
    expect(window).toMatch(/provider === 'foundry'\s*\?\s*\{ \.\.\.settings, openai: \{ \.\.\.settings\.openai, endpoint: '' \} \}/);
    // A key never goes to a plain-http endpoint to find out whether it works.
    expect(window.indexOf('providerEndpointProblem(endpoint)')).toBeLessThan(window.indexOf('resolveProvider('));
  });
});
