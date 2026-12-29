import { describe, expect, it, vi } from 'vitest';
import { resolveProvider } from '@mitram/core/agent/resolveProvider';
import { Logger, redact } from '@mitram/core/logging';
import { SecretStore } from '@mitram/core/storage/secrets';
import { readSettings } from '@mitram/core/storage/settings';
import { fakeConfig, fakeSecrets } from './fakes/ports';

/**
 * Which provider a run talks to, and the key it uses.
 *
 * The rule these tests exist for: the API key is read from secret storage and goes straight into
 * the provider. It must never travel through the UI, never be written to settings, and never
 * appear in a message shown to the user or written to the log.
 */
const KEY = 'sk-secret-key-value-123456';

/** Real settings, built the way the app builds them, so these cannot drift from the real shape. */
const settings = (over: Record<string, unknown> = {}) => readSettings(fakeConfig(over));

const store = (secrets: Record<string, string>) => new SecretStore(fakeSecrets(secrets));

describe('resolveProvider: the key never leaks', () => {
  it('reads the key from secret storage and hands it to the provider', async () => {
    const chosen = await resolveProvider({
      settings: settings({ endpoint: 'https://azure.example.com' }),
      model: 'claude-sonnet-4',
      secrets: store({ 'mitram.apiKey': KEY }),
    });
    expect(chosen.ok).toBe(true);
    // Returned only so the caller can register it as a value to redact.
    if (chosen.ok) expect(chosen.apiKey).toBe(KEY);
  });

  it('never puts the key in a message meant for the user', async () => {
    // Every failure message here ends up on screen, so none of them may carry the key.
    const cases: { settings: ReturnType<typeof settings>; secrets: Record<string, string> }[] = [
      { settings: settings({ endpoint: '' }), secrets: { 'mitram.apiKey': KEY } },
      { settings: settings({ 'openai.endpoint': 'http://evil.example.com', 'openai.models': ['gpt-4o'] }), secrets: { 'mitram.openaiApiKey': KEY } },
      { settings: settings({ 'openai.endpoint': 'not a url', 'openai.models': ['gpt-4o'] }), secrets: { 'mitram.openaiApiKey': KEY } },
    ];
    for (const c of cases) {
      const chosen = await resolveProvider({ settings: c.settings, model: 'gpt-4o', secrets: store(c.secrets) });
      expect(chosen.ok).toBe(false);
      if (!chosen.ok) expect(chosen.message).not.toContain(KEY);
    }
  });

  it('is redacted everywhere once registered with the logger', async () => {
    // What the host does with the returned key, and the reason it is returned at all.
    const lines: string[] = [];
    const logger = new Logger({ info: (m) => lines.push(m), warn: (m) => lines.push(m), error: (m) => lines.push(m) });
    const chosen = await resolveProvider({
      settings: settings({ endpoint: 'https://azure.example.com' }),
      model: 'claude-sonnet-4',
      secrets: store({ 'mitram.apiKey': KEY }),
    });
    if (!chosen.ok) throw new Error('expected a provider');
    logger.addSecret(chosen.apiKey);

    logger.info(`request failed with key ${KEY}`);
    logger.error(`Authorization: Bearer ${KEY}`);
    expect(lines.join('\n')).not.toContain(KEY);
    expect(redact(KEY, [KEY])).not.toContain(KEY);
  });

  it('does not fetch the key for the provider it is not using', async () => {
    // An Azure key must never be sent to OpenAI, or the other way round.
    const secrets = store({ 'mitram.apiKey': 'azure-key-aaaaaa', 'mitram.openaiApiKey': 'openai-key-bbbbbb' });
    const anthropicKey = vi.spyOn(secrets, 'getApiKey');
    const openaiKey = vi.spyOn(secrets, 'getOpenAIKey');

    await resolveProvider({ settings: settings({ endpoint: 'https://azure.example.com' }), model: 'claude-sonnet-4', secrets });
    expect(anthropicKey).toHaveBeenCalledTimes(1);
    expect(openaiKey).not.toHaveBeenCalled();

    anthropicKey.mockClear();
    await resolveProvider({
      settings: settings({ 'openai.endpoint': 'https://api.openai.com', 'openai.models': ['gpt-4o'] }),
      model: 'gpt-4o',
      secrets,
    });
    expect(openaiKey).toHaveBeenCalledTimes(1);
    expect(anthropicKey).not.toHaveBeenCalled();
  });
});

describe('resolveProvider: which provider', () => {
  it('uses OpenAI for a model listed as an OpenAI one', async () => {
    const chosen = await resolveProvider({
      settings: settings({ endpoint: 'https://azure.example.com', 'openai.endpoint': 'https://api.openai.com', 'openai.models': ['gpt-4o'] }),
      model: 'gpt-4o',
      secrets: store({ 'mitram.openaiApiKey': KEY }),
    });
    expect(chosen.ok && chosen.kind).toBe('openai');
  });

  it('uses Anthropic for a model that is not an OpenAI one', async () => {
    const chosen = await resolveProvider({
      settings: settings({ endpoint: 'https://azure.example.com', 'openai.endpoint': 'https://api.openai.com', 'openai.models': ['gpt-4o'] }),
      model: 'claude-sonnet-4',
      secrets: store({ 'mitram.apiKey': KEY }),
    });
    expect(chosen.ok && chosen.kind).toBe('anthropic');
  });

  it('uses OpenAI for any model when no Azure endpoint is set', async () => {
    const chosen = await resolveProvider({
      settings: settings({ 'openai.endpoint': 'https://api.openai.com', 'openai.models': [] }),
      model: 'some-deployment',
      secrets: store({ 'mitram.openaiApiKey': KEY }),
    });
    expect(chosen.ok && chosen.kind).toBe('openai');
  });
});

describe('resolveProvider: what to tell the user', () => {
  it('asks for the right key when none is set', async () => {
    const anthropic = await resolveProvider({
      settings: settings({ endpoint: 'https://azure.example.com' }),
      model: 'claude-sonnet-4',
      secrets: store({}),
    });
    expect(anthropic.ok).toBe(false);
    if (!anthropic.ok) expect(anthropic.message).toContain('Set API Key');

    const openai = await resolveProvider({
      settings: settings({ 'openai.endpoint': 'https://api.openai.com', 'openai.models': ['gpt-4o'] }),
      model: 'gpt-4o',
      secrets: store({}),
    });
    expect(openai.ok).toBe(false);
    if (!openai.ok) expect(openai.message).toContain('Set OpenAI API Key');
  });

  it('says what to set when there is no endpoint at all', async () => {
    const chosen = await resolveProvider({ settings: settings(), model: 'claude-sonnet-4', secrets: store({ 'mitram.apiKey': KEY }) });
    expect(chosen.ok).toBe(false);
    if (!chosen.ok) expect(chosen.message).toContain('mitram.endpoint');
  });

  it('refuses an http endpoint that is not this machine', async () => {
    // A key sent over plain http to another host would be readable in transit.
    const chosen = await resolveProvider({
      settings: settings({ 'openai.endpoint': 'http://api.example.com', 'openai.models': ['gpt-4o'] }),
      model: 'gpt-4o',
      secrets: store({ 'mitram.openaiApiKey': KEY }),
    });
    expect(chosen.ok).toBe(false);
    if (!chosen.ok) expect(chosen.message).toContain('https');
  });

  it('allows plain http to this machine, for a local model', async () => {
    const chosen = await resolveProvider({
      settings: settings({ 'openai.endpoint': 'http://localhost:1234/v1', 'openai.models': ['local-model'] }),
      model: 'local-model',
      secrets: store({ 'mitram.openaiApiKey': KEY }),
    });
    expect(chosen.ok).toBe(true);
  });

  it('reports an unusable endpoint before a missing key', async () => {
    // Fixing the key first would not help: the endpoint has to be right either way.
    const chosen = await resolveProvider({
      settings: settings({ 'openai.endpoint': 'not a url', 'openai.models': ['gpt-4o'] }),
      model: 'gpt-4o',
      secrets: store({}),
    });
    expect(chosen.ok).toBe(false);
    if (!chosen.ok) expect(chosen.message).toContain('valid URL');
  });
});
