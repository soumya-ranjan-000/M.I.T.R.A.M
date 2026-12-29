import type { PromptsPort } from '../ports';
import type { McpTrustStore } from '../storage/mcpTrust';
import { describeServer, type McpServerConfig } from './config';

/** The two answers that are remembered. Anything else, a dismissal included, is "not now". */
export const START_SERVERS = 'Start servers';
export const NEVER_FOR_PROJECT = 'Never for this project';

/**
 * Asks once per project whether its MCP servers may run, and remembers a real answer.
 *
 * An MCP server is an arbitrary program running with the user's permissions, so the question is
 * asked before any is started, and the answer lives in per-project host state rather than in a
 * settings file a cloned repository could ship pre-approved.
 *
 * Three outcomes, not two. **Start** and **Never** are remembered. A **dismissal** starts nothing
 * and is not remembered, so the next run asks again: a dialog closed by accident must neither run
 * a program nor silently switch MCP off for the project for good.
 *
 * Host-neutral, through `PromptsPort`. The extension's own version asks the same question with a
 * modal `showWarningMessage`; this one is what the desktop host uses.
 */
export async function confirmMcpTrust(
  servers: McpServerConfig[],
  deps: { trust: McpTrustStore; prompts: PromptsPort; log?: (message: string) => void },
): Promise<boolean> {
  const saved = deps.trust.get();
  if (saved !== undefined) return saved;

  const list = servers.map((s) => `• ${s.id} — ${describeServer(s)}`).join('\n');
  const choice = await deps.prompts.message(
    'warn',
    `Start ${servers.length} MCP server${servers.length === 1 ? '' : 's'} for this project?\n\n${list}\n\n` +
      'Each runs as a program with your permissions and can use its tools on your behalf. Only continue if you trust them.',
    START_SERVERS,
    NEVER_FOR_PROJECT,
  );

  if (choice === START_SERVERS) {
    await deps.trust.set(true);
    deps.log?.(`mcp: trusted for this project (${servers.map((s) => s.id).join(', ')})`);
    return true;
  }
  if (choice === NEVER_FOR_PROJECT) {
    await deps.trust.set(false);
    deps.log?.('mcp: refused for this project');
    return false;
  }
  deps.log?.('mcp: trust prompt dismissed; not starting servers');
  return false;
}
