import { McpServerConfig, McpServerEntry, parseServers } from './config';
import type { ConfigPort } from '../ports';

const KEY = 'mcpServers';

export type { McpServerEntry };

/**
 * Reads and writes `mitram.mcpServers`.
 *
 * Always the user-level (Global) value: a workspace must not be able to make M.I.T.R.A.M start a
 * process. The MCP panel edits through here, so hand-editing settings.json stays equivalent.
 * API keys never pass through this store; they live in `SecretStore`.
 */
export class McpConfigStore {
  constructor(private readonly config: ConfigPort) {}

  /** The raw map as the user wrote it, straight from user settings. */
  private raw(): Record<string, McpServerEntry> {
    return { ...this.config.getUser<Record<string, McpServerEntry>>(KEY, {}) };
  }

  /** The validated servers, plus the reasons any entry was rejected. */
  list(): { servers: McpServerConfig[]; problems: string[] } {
    return parseServers(this.raw(), process.env);
  }

  has(id: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.raw(), id);
  }

  /** A server id based on `name` that is not taken yet, e.g. `github-2`. */
  freeId(name: string): string {
    const base = name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'server';
    if (!this.has(base)) return base;
    for (let n = 2; ; n++) {
      const candidate = `${base.slice(0, 37)}-${n}`;
      if (!this.has(candidate)) return candidate;
    }
  }

  private async write(servers: Record<string, McpServerEntry>): Promise<void> {
    // The port always writes the user scope, which is the invariant this store depends on.
    await this.config.update(KEY, servers);
  }

  async add(id: string, entry: McpServerEntry): Promise<void> {
    await this.write({ ...this.raw(), [id]: entry });
  }

  /**
   * Converts older Figma remote-server entries from personal-token auth to OAuth.
   * Figma's hosted MCP server now requires users to sign in through the browser.
   */
  async migrateLegacyFigmaAuth(): Promise<string[]> {
    const servers = this.raw();
    const migrated: string[] = [];

    for (const [id, entry] of Object.entries(servers)) {
      if (typeof entry?.url !== 'string' || entry.auth?.kind === 'oauth') continue;
      let url: URL;
      try {
        url = new URL(entry.url);
      } catch {
        continue;
      }
      if (url.protocol !== 'https:' || url.hostname !== 'mcp.figma.com' || url.pathname.replace(/\/+$/, '') !== '/mcp') continue;
      servers[id] = { ...entry, transport: 'http', auth: { kind: 'oauth' } };
      migrated.push(id);
    }

    if (migrated.length) await this.write(servers);
    return migrated;
  }

  async remove(id: string): Promise<void> {
    const servers = this.raw();
    if (!Object.prototype.hasOwnProperty.call(servers, id)) return;
    delete servers[id];
    await this.write(servers);
  }

  async setEnabled(id: string, enabled: boolean): Promise<void> {
    const servers = this.raw();
    const entry = servers[id];
    if (!entry) return;
    await this.write({ ...servers, [id]: { ...entry, enabled } });
  }
}
