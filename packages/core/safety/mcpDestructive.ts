// Agentic mode runs MCP tools without asking, except calls that look destructive. This decides
// which those are. Pure, so it can be tested without vscode.
//
// The server's own `destructiveHint` is not used: the MCP spec makes it default to true for every
// tool that is not read-only, so servers set it on nearly everything (Playwright marks click,
// type and navigate destructive). Trusting it would make agentic mode ask for every action. What a
// call is about to do is judged from the tool's name and, for a few kinds of tool, its arguments.

/** Words in a tool's name that mean it deletes, publishes, pays or otherwise cannot be undone. */
const DESTRUCTIVE_VERBS = new Set([
  // Not "drop": in a browser it drags files onto a page. A database DROP is caught from the query.
  'delete', 'del', 'remove', 'rm', 'destroy', 'erase', 'purge', 'truncate', 'wipe',
  'revoke', 'terminate', 'kill', 'uninstall', 'unpublish', 'overwrite', 'rollback', 'revert', 'reset',
  'force', 'merge', 'push', 'publish', 'deploy', 'release', 'transfer', 'send', 'upload',
  'pay', 'purchase', 'charge', 'refund', 'ban', 'deactivate',
]);

/** Words that mean the tool runs code it is handed: there is no telling what it will do. */
const CODE_RUNNERS = new Set(['eval', 'evaluate', 'exec', 'execute', 'unsafe', 'shell', 'script', 'command']);

/** Words that mark a database query tool, whose arguments say whether it writes. */
const QUERY_WORDS = new Set(['sql', 'query', 'statement', 'database', 'db']);

/** SQL that changes data or schema. */
const WRITING_SQL = /\b(drop|delete|truncate|alter|update|insert|merge|grant|revoke|create|replace|rename|vacuum)\b/i;

/** Words for tools that act on a page: what they act on is described in their arguments. */
const PAGE_ACTIONS = new Set(['click', 'press', 'tap', 'submit', 'select', 'check', 'drag', 'drop', 'dblclick']);

/** What a page action's target says when clicking it deletes, pays or cannot be taken back. */
const DESTRUCTIVE_TARGET =
  /\b(delete|destroy|erase|wipe|deactivate|unsubscribe|purchase|pay( now)?|buy now|place (the )?order|complete (the )?order|confirm (the )?(payment|purchase|order)|submit (the )?(payment|order)|transfer|close (my |the )?account|permanently)\b/i;

/** The tool part of `mcp__<server>__<tool>`, split into lower-case words. */
function toolWords(name: string): string[] {
  const tool = name.startsWith('mcp__') ? name.slice(name.indexOf('__', 5) + 2) : name;
  return tool
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** The short string values in a call's arguments, at any depth: where a target or query is described. */
function strings(value: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > 4 || out.length > 50) return out;
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const v of value) strings(v, out, depth + 1);
  else if (value && typeof value === 'object') for (const v of Object.values(value)) strings(v, out, depth + 1);
  return out;
}

/**
 * Why agentic mode should still ask before this MCP call, or null if it can run without asking.
 * `readOnly` lists tools the server marks read-only: those never count as destructive.
 */
export function mcpDestructiveReason(name: string, input: unknown, readOnly?: ReadonlySet<string>): string | null {
  if (readOnly?.has(name)) return null;
  const words = toolWords(name);

  const verb = words.find((w) => DESTRUCTIVE_VERBS.has(w));
  if (verb) return `its name says "${verb}"`;

  if (words.some((w) => QUERY_WORDS.has(w))) {
    const sql = strings(input).find((s) => WRITING_SQL.test(s));
    if (sql) return `the query changes data (${WRITING_SQL.exec(sql)![1].toUpperCase()})`;
    return null;
  }

  const runner = words.find((w) => CODE_RUNNERS.has(w));
  if (runner) return 'it runs code it is given, which could do anything';

  if (words.some((w) => PAGE_ACTIONS.has(w))) {
    const target = strings(input).find((s) => s.length <= 300 && DESTRUCTIVE_TARGET.test(s));
    if (target) return `it acts on "${target.length > 60 ? `${target.slice(0, 59)}…` : target}"`;
  }
  return null;
}
