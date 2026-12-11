import type { ProcessInfo } from './processes';
import { Tool, ToolContext, ToolInputError, optInt, reqString } from './Tool';

/** Output returned per read: the newest part, which is what a log is read for. */
const MAX_READ_CHARS = 30_000;
/** The longest one read may wait for output, so a run never hangs on a silent process. */
const MAX_WAIT_S = 300;
const WAIT_POLL_MS = 250;
/** With `until`, the wait keeps going through output that does not match. Without it, output this quiet ends the wait. */
const QUIET_MS = 1500;

/** Ends when `signal` aborts or after `ms`. */
function sleep(ms: number, ...signals: (AbortSignal | undefined)[]): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      for (const s of signals) s?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    for (const s of signals) s?.addEventListener('abort', done, { once: true });
  });
}

function optString(input: unknown, key: string): string | undefined {
  const value = (input as Record<string, unknown> | null)?.[key];
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw new ToolInputError(`${key} must be a string.`);
  return value;
}

function compileUntil(source: string | undefined): RegExp | undefined {
  if (!source) return undefined;
  try {
    return new RegExp(source, 'im');
  } catch (error) {
    throw new ToolInputError(`until is not a valid regular expression: ${(error as Error).message}`);
  }
}

/**
 * Waits on a running process: for `until` to match its new output, or (without `until`) for new
 * output to arrive and then go quiet. Always ends when the process does, on the time limit, or when
 * the user cancels or sends a message. Says why it ended.
 */
async function waitForOutput(
  processes: NonNullable<ToolContext['processes']>,
  id: string,
  since: number,
  waitMs: number,
  until: RegExp | undefined,
  ctx: ToolContext,
): Promise<string> {
  const deadline = Date.now() + waitMs;
  let lastSize = since;
  let quietSince = Date.now();
  for (;;) {
    const out = processes.read(id, since);
    if (!out) return '';
    if (out.info.status !== 'running') return 'it ended';
    if (until && until.test(out.text)) return `its output matched ${until.source}`;
    if (out.next !== lastSize) {
      lastSize = out.next;
      quietSince = Date.now();
      ctx.progress?.(out.text);
    } else if (!until && out.next > since && Date.now() - quietSince >= QUIET_MS) {
      return 'new output arrived';
    }
    if (ctx.signal.aborted) return 'cancelled';
    if (ctx.interrupt?.aborted) return 'a new message arrived';
    if (Date.now() >= deadline) return until ? `the wait ran out before ${until.source} appeared` : 'the wait ran out';
    await sleep(Math.min(WAIT_POLL_MS, deadline - Date.now()), ctx.signal, ctx.interrupt);
  }
}

function port(ctx: ToolContext) {
  if (!ctx.processes) throw new ToolInputError('Background processes are not available here.');
  return ctx.processes;
}

function ago(ms: number): string {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : `${Math.round(s / 3600)}h ago`;
}

function describe(p: ProcessInfo, owner: string): string {
  const state =
    p.status === 'running'
      ? `running, started ${ago(p.startedAt)}`
      : p.status === 'stopped'
        ? `stopped ${ago(p.endedAt ?? p.startedAt)}`
        : `exited with code ${p.exitCode ?? 'unknown'} ${ago(p.endedAt ?? p.startedAt)}`;
  return `${p.id} (${state}${p.owner === owner ? '' : ', started from another chat'}): ${p.command}`;
}

export const readProcessOutputTool: Tool = {
  name: 'read_process_output',
  description:
    'Read the output of a background process started with run_command (background: true): whether it is still running, its exit code, ' +
    'and its output. Pass the "next" offset from your previous read as since to get only what is new. ' +
    'To wait for a build, test run or server instead of reading again and again, set wait_seconds: the call waits for new output ' +
    '(or, with until, for output matching that regular expression, e.g. "ready|error") or for the process to end, whichever comes first.',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'The process id, e.g. "p3".' },
      since: { type: 'integer', description: 'Only output after this offset, from a previous read.' },
      wait_seconds: { type: 'integer', description: `Wait up to this long (max ${MAX_WAIT_S}) for new output or for the process to end.` },
      until: { type: 'string', description: 'With wait_seconds: keep waiting until new output matches this regular expression (case-insensitive).' },
    },
    required: ['id'],
  },
  requiresApproval: false,
  preview: (input) => {
    const i = (input ?? {}) as { id?: unknown; wait_seconds?: unknown; until?: unknown };
    const id = String(i.id ?? 'process');
    if (typeof i.wait_seconds !== 'number' || i.wait_seconds <= 0) return { summary: `Read output of ${id}` };
    return { summary: `Wait for ${id}${typeof i.until === 'string' && i.until ? `: ${i.until}` : ''}`, badge: `≤${i.wait_seconds}s` };
  },
  async run(input, ctx) {
    const processes = port(ctx);
    const id = reqString(input, 'id');
    const since = optInt(input, 'since') ?? 0;
    const waitS = Math.min(MAX_WAIT_S, Math.max(0, optInt(input, 'wait_seconds') ?? 0));
    const until = compileUntil(optString(input, 'until'));
    if (!processes.read(id, since)) throw new ToolInputError(`No background process "${id}". Use list_processes to see them.`);
    const ended = waitS > 0 ? await waitForOutput(processes, id, since, waitS * 1000, until, ctx) : '';
    const out = processes.read(id, since);
    if (!out) throw new ToolInputError(`No background process "${id}". Use list_processes to see them.`);
    let text = out.text;
    const cut = text.length > MAX_READ_CHARS;
    if (cut) text = text.slice(-MAX_READ_CHARS);
    const notes = [
      ended ? `[stopped waiting: ${ended}]` : '',
      out.dropped ? '[older output was dropped]' : '',
      cut ? `[showing the last ${MAX_READ_CHARS} characters]` : '',
    ].filter(Boolean);
    return [describe(out.info, processes.owner), ...notes, text.trimEnd() || '(no new output)', `next: ${out.next}`].join('\n');
  },
};

export const listProcessesTool: Tool = {
  name: 'list_processes',
  description: 'List the background processes in this window: running ones and ones that have ended, with their ids and commands.',
  inputSchema: { type: 'object', properties: {} },
  requiresApproval: false,
  preview: () => ({ summary: 'List background processes' }),
  async run(_input, ctx) {
    const processes = port(ctx);
    const list = processes.list();
    return list.length ? list.map((p) => describe(p, processes.owner)).join('\n') : 'No background processes.';
  },
};

export const stopProcessTool: Tool = {
  name: 'stop_process',
  description:
    'Stop a background process and everything it started. Stop the ones you started once they are no longer needed, unless the user wants them left running. ' +
    'Do not stop a process another chat started unless the user asks.',
  inputSchema: {
    type: 'object',
    properties: { id: { type: 'string', description: 'The process id, e.g. "p3".' } },
    required: ['id'],
  },
  requiresApproval: true,
  preview: (input) => ({ summary: `Stop process ${String((input as { id?: unknown } | null)?.id ?? '')}` }),
  async run(input, ctx) {
    const processes = port(ctx);
    const id = reqString(input, 'id');
    const before = processes.list().find((p) => p.id === id);
    if (!before) throw new ToolInputError(`No background process "${id}". Use list_processes to see them.`);
    if (before.status !== 'running') return `${id} is not running: ${describe(before, processes.owner)}`;
    await processes.stop(id);
    return `Stopped ${id}: ${before.command}`;
  },
};

export const writeProcessInputTool: Tool = {
  name: 'write_process_input',
  description:
    'Type into a background process started with run_command (background: true), e.g. a key a dev server or test watcher listens for ' +
    '("r" to reload, "q" to quit, "a" to run all tests). Add "\\n" for Enter. Not for commands started without background, which take no input.',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'The process id, e.g. "p3".' },
      text: { type: 'string', description: 'What to send. Include "\\n" to press Enter.' },
    },
    required: ['id', 'text'],
  },
  requiresApproval: true,
  preview: (input) => {
    const i = (input ?? {}) as { id?: unknown; text?: unknown };
    return { summary: `Type into ${String(i.id ?? 'process')}: ${JSON.stringify(String(i.text ?? '')).slice(0, 40)}` };
  },
  async run(input, ctx) {
    const processes = port(ctx);
    const id = reqString(input, 'id');
    const text = reqString(input, 'text');
    const before = processes.list().find((p) => p.id === id);
    if (!before) throw new ToolInputError(`No background process "${id}". Use list_processes to see them.`);
    if (before.status !== 'running') return `${id} is not running: ${describe(before, processes.owner)}`;
    if (!processes.write?.(id, text)) {
      throw new ToolInputError(`${id} does not accept input (it was started in the foreground and moved to the background). Restart it with run_command and background: true if it needs input.`);
    }
    return `Sent ${JSON.stringify(text)} to ${id}. Use read_process_output with wait_seconds to see how it responded.`;
  },
};

export const restartProcessTool: Tool = {
  name: 'restart_process',
  description:
    'Stop a background process and run the same command again under the same id, with fresh output. ' +
    'Use it after changing configuration a dev server only reads at start, or when a process has crashed.',
  inputSchema: {
    type: 'object',
    properties: { id: { type: 'string', description: 'The process id, e.g. "p3".' } },
    required: ['id'],
  },
  requiresApproval: true,
  preview: (input) => ({ summary: `Restart process ${String((input as { id?: unknown } | null)?.id ?? '')}` }),
  async run(input, ctx) {
    const processes = port(ctx);
    const id = reqString(input, 'id');
    if (!processes.restart) throw new ToolInputError('Restarting processes is not available here.');
    const info = await processes.restart(id);
    if (!info) throw new ToolInputError(`No background process "${id}". Use list_processes to see them.`);
    return `Restarted ${id}: ${info.command}\nUse read_process_output with id "${id}" and wait_seconds to follow its start-up.`;
  },
};
