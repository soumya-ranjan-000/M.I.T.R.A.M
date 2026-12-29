import type { KeyValuePort } from '../ports';

const KEY = 'mitram.mcpTrusted';

/**
 * Whether the user has agreed to run MCP servers in this workspace.
 *
 * An MCP server is an arbitrary program, so the answer is kept per project in extension state —
 * never in .vscode/settings.json, which a cloned repository could ship pre-approved.
 */
export class McpTrustStore {
  constructor(private readonly state: KeyValuePort) {}

  /** undefined means the user has not been asked yet. */
  get(): boolean | undefined {
    const saved = this.state.get<unknown>(KEY);
    return typeof saved === 'boolean' ? saved : undefined;
  }

  async set(trusted: boolean): Promise<void> {
    await this.state.set(KEY, trusted);
  }

  /** Forgets the answer, so the next run asks again. */
  async clear(): Promise<void> {
    await this.state.set(KEY, undefined);
  }
}
