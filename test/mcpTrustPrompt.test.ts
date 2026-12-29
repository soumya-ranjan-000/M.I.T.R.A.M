import { describe, expect, it } from 'vitest';
import { confirmMcpTrust, NEVER_FOR_PROJECT, START_SERVERS } from '../packages/core/mcp/trustPrompt';
import type { McpServerConfig } from '../packages/core/mcp/config';
import { McpTrustStore } from '../packages/core/storage/mcpTrust';
import { fakeKeyValue, fakePrompts } from './fakes/ports';

/**
 * The question asked before any MCP server runs on the desktop host.
 *
 * Three outcomes matter, and the one that is easy to get wrong is the third: a dismissal starts
 * nothing *and is not remembered*, so a dialog closed by accident neither runs a program nor
 * turns MCP off for the project for good.
 */
const servers = [
  { id: 'playwright', transport: 'stdio', command: 'npx', args: ['@playwright/mcp'], enabled: true },
] as unknown as McpServerConfig[];

function setup(messages: (string | undefined)[]) {
  const trust = new McpTrustStore(fakeKeyValue());
  const prompts = fakePrompts({ messages });
  return { trust, prompts };
}

describe('confirmMcpTrust', () => {
  it('starts the servers and remembers it when the user says so', async () => {
    const { trust, prompts } = setup([START_SERVERS]);
    expect(await confirmMcpTrust(servers, { trust, prompts })).toBe(true);
    expect(trust.get()).toBe(true);
  });

  it('refuses and remembers the refusal for this project', async () => {
    const { trust, prompts } = setup([NEVER_FOR_PROJECT]);
    expect(await confirmMcpTrust(servers, { trust, prompts })).toBe(false);
    expect(trust.get()).toBe(false);
  });

  it('starts nothing on a dismissal, and asks again next time', async () => {
    const { trust, prompts } = setup([undefined]);
    expect(await confirmMcpTrust(servers, { trust, prompts })).toBe(false);
    expect(trust.get()).toBeUndefined();
  });

  it('does not ask again once answered', async () => {
    const { trust, prompts } = setup([]);
    await trust.set(true);
    expect(await confirmMcpTrust(servers, { trust, prompts })).toBe(true);
    expect(prompts.calls).toHaveLength(0);
  });

  it('names every server and what it runs, so the user knows what they are trusting', async () => {
    const { trust, prompts } = setup([undefined]);
    await confirmMcpTrust(servers, { trust, prompts });
    const { text, actions } = prompts.calls[0].detail as { text: string; actions: string[] };
    expect(text).toContain('playwright');
    expect(text).toContain('npx @playwright/mcp');
    expect(actions).toEqual([START_SERVERS, NEVER_FOR_PROJECT]);
  });
});
