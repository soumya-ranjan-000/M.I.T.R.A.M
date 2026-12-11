import * as path from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';
import type { ChatMessage, ModelProvider, StopReason, ToolUse, Usage } from '../providers/ModelProvider';
import { FilePort, Tool, ToolContext, ToolPreview, ToolRegistry, truncateMiddle } from '../tools/Tool';
import type { ApprovalDecision, Board, ToolStatus } from '../webview/protocol';
import { renderBoardForModel } from './board';
import { estimateTokens, manageContextAsync } from './contextManager';
import { RunTracker, ToolOutcome } from './runTracker';
import { summarizeMessages } from './summarize';

const MAX_RESULT_CHARS = 30_000;
const MAX_UI_OUTPUT_CHARS = 4_000;

export type AgentEvent =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'tool_start'; id: string; name: string; summary: string; detail?: string; badge?: string; status: ToolStatus }
  | { type: 'tool_update'; id: string; status: ToolStatus; output?: string }
  /** Output a running tool produced since its last report. */
  | { type: 'tool_output'; id: string; text: string }
  | { type: 'notice'; text: string }
  /** The run stopped early but can be continued: out of steps or time, or going in circles. */
  | { type: 'budget'; reason: 'steps' | 'time' | 'stuck'; steps: number }
  | { type: 'usage'; usage: Usage };

/** A file one tool call wrote: what it held before (null if it did not exist) and what it holds now. */
export interface FileChange {
  /** The tool call that made the change. */
  callId: string;
  abs: string;
  before: string | null;
  after: string;
}

export interface ApprovalRequest {
  id: string;
  tool: Tool;
  input: unknown;
  summary: string;
  detail?: string;
}

export interface AgentOptions {
  provider: ModelProvider;
  system: string;
  /** Mutated in place: assistant and tool-result messages are appended. */
  history: ChatMessage[];
  registry: ToolRegistry;
  ctx: ToolContext;
  maxIterations: number;
  /** The model's context window in tokens. When set, old context is trimmed to fit. */
  contextWindow?: number;
  /** Summarise old turns when context runs out, instead of just dropping them. */
  summarizeContext?: boolean;
  /** The agent's board. Shown to the model at the end of every request, and checked before it may finish. */
  getBoard?: () => Board;
  /** Before finishing, make the agent check files it changed and finish its board tasks. */
  verifyBeforeDone?: boolean;
  /** Stop (resumably) after this long. 0 or unset means no time limit. */
  maxRunMs?: number;
  /** Clock, replaceable in tests. */
  now?: () => number;
  onEvent: (event: AgentEvent) => void;
  /** Called after each file write, so the chat can show what the call changed. */
  onFileChange?: (change: FileChange) => void;
  /** Return true to run a tool that normally needs approval without asking. */
  isAutoApproved?: (tool: Tool, input: unknown) => boolean;
  requestApproval: (request: ApprovalRequest) => Promise<ApprovalDecision>;
  /** Messages the user sent while the run was working. Called between steps; the model reads them next. */
  takeMessages?: () => ChatMessage[];
  /**
   * The signal that a message is waiting in `takeMessages`: it aborts when one arrives, and a fresh
   * one is returned once they have been taken. Long tool calls hand back control when it fires, and
   * calls not yet started are skipped, so the agent reads the message promptly.
   */
  interrupt?: () => AbortSignal;
  /**
   * Asks the loop to finish early when `signal` aborts: `message` is added to the conversation,
   * tool calls give way as for `interrupt`, the finish checks no longer send it back to work, and
   * after `steps` more model turns it stops. Used to bring a sub-agent back when the user writes.
   */
  wrapUp?: { signal: AbortSignal; message: string; steps: number };
  /**
   * Runs calls that need approval (the prompt and the call itself) one at a time across every
   * agent sharing it, so parallel sub-agents never write at once or stack up approval prompts.
   */
  exclusive?: <T>(fn: () => Promise<T>) => Promise<T>;
}

class AbortedError extends Error {
  override name = 'AbortError';
}

/**
 * Runs the model/tool loop until the model stops calling tools, the user cancels,
 * or the iteration limit is reached.
 *
 * Invariant: every tool_use block pushed to `history` is followed by a user message
 * holding a tool_result for each one (even when cancelled), so the history stays valid.
 */
export async function runAgent(options: AgentOptions): Promise<void> {
  const { provider, system, history, registry, ctx, maxIterations, onEvent } = options;
  const tools = registry.size > 0 ? registry.definitions() : undefined;
  const fixedTokens = estimateTokens(system) + estimateTokens(JSON.stringify(tools ?? []));
  const tracker = new RunTracker();
  const now = options.now ?? Date.now;
  const startedAt = now();
  // The user has just said something: answer it before pausing for time.
  let steered = false;
  /** Model turns left once wrapping up; undefined until then. */
  let wrapUpLeft: number | undefined;
  const interrupt = options.wrapUp ? () => options.wrapUp!.signal : options.interrupt;
  const takeMessages = (): boolean => {
    const sent = options.takeMessages?.() ?? [];
    history.push(...sent);
    return sent.length > 0;
  };

  for (let iteration = 0; iteration < maxIterations; iteration++) {
    let text = '';
    const toolUses: ToolUse[] = [];
    let stop: StopReason = 'other';

    if (options.maxRunMs && !steered && now() - startedAt >= options.maxRunMs) {
      const minutes = Math.max(1, Math.round(options.maxRunMs / 60_000));
      onEvent({ type: 'notice', text: `Paused after ${minutes} minute${minutes === 1 ? '' : 's'}. Press Continue to keep going.` });
      onEvent({ type: 'budget', reason: 'time', steps: iteration });
      return;
    }
    steered = false;

    if (options.wrapUp?.signal.aborted) {
      if (wrapUpLeft === undefined) {
        wrapUpLeft = options.wrapUp.steps;
        history.push({ role: 'user', content: options.wrapUp.message });
        onEvent({ type: 'notice', text: 'Asked to wrap up and report.' });
      } else if (--wrapUpLeft <= 0) {
        onEvent({ type: 'notice', text: 'Stopped while wrapping up.' });
        return;
      }
    }

    if (options.contextWindow) {
      const trimmed = await manageContextAsync(history, {
        windowTokens: options.contextWindow,
        fixedTokens,
        summarize: options.summarizeContext ? (turns) => summarizeMessages(provider, turns, ctx.signal) : undefined,
        onSummarizing: () => onEvent({ type: 'notice', text: 'Summarising the earlier conversation to free up context…' }),
      });
      if (trimmed.changed) {
        const k = (n: number) => `${Math.round(n / 1000)}k`;
        onEvent({
          type: 'notice',
          text: `${trimmed.summarized ? 'Summarised' : 'Trimmed'} older context to stay within the model's limit (about ${k(trimmed.before)} → ${k(trimmed.after)} tokens).`,
        });
      }
    }

    // The board and run status go at the very end, outside the cached history, so they are
    // always current and survive any trimming.
    const volatileContext =
      [options.getBoard ? renderBoardForModel(options.getBoard()) : '', tracker.noteForModel()].filter(Boolean).join('\n') || undefined;

    try {
      for await (const event of provider.stream({ system, messages: history, tools, signal: ctx.signal, volatileContext })) {
        if (event.type === 'text_delta') {
          text += event.text;
          onEvent({ type: 'text', text: event.text });
        } else if (event.type === 'thinking_delta') {
          onEvent({ type: 'thinking', text: event.text });
        } else if (event.type === 'tool_use') {
          toolUses.push(event.toolUse);
        } else if (event.type === 'usage') {
          onEvent({ type: 'usage', usage: event.usage });
        } else if (event.type === 'stop') {
          stop = event.reason;
        }
      }
    } catch (error) {
      if (ctx.signal.aborted && text) history.push({ role: 'assistant', content: text });
      throw error;
    }

    const content: Anthropic.ContentBlockParam[] = [];
    if (text) content.push({ type: 'text', text });
    for (const use of toolUses) {
      content.push({ type: 'tool_use', id: use.id, name: use.name, input: use.input });
    }
    const reply: ChatMessage = { role: 'assistant', content };
    if (content.length > 0) history.push(reply);

    if (stop === 'refusal') {
      onEvent({ type: 'notice', text: 'The model declined to continue with this request.' });
      return;
    }
    if (toolUses.length === 0) {
      // A message sent while the model was replying: answer it instead of finishing.
      if (takeMessages()) {
        steered = true;
        continue;
      }
      if (stop === 'max_tokens') {
        onEvent({ type: 'notice', text: 'The response was cut off (max tokens reached).' });
        return;
      }
      // Asked to wrap up: its report is what is wanted now, not more work.
      if (wrapUpLeft !== undefined) return;
      // The model wants to stop: make sure it has checked its work and finished its plan.
      const check = tracker.checkFinish(options.getBoard?.(), { verify: options.verifyBeforeDone ?? false });
      if (check.action === 'nudge') {
        history.push({ role: 'user', content: check.message });
        onEvent({ type: 'notice', text: `Not finished yet (${check.reason}). Asking the agent to carry on.` });
        continue;
      }
      if (check.action === 'finish-with-warning') {
        onEvent({ type: 'notice', text: `Finished with open items: ${check.warning}` });
      }
      return;
    }

    const results: Anthropic.ToolResultBlockParam[] = [];
    let stuck = false;
    // Calls to tools that change nothing (reads, searches, sub-agents) run at the same time;
    // the others run one by one, in the order the model asked for them.
    const batches = batchCalls(toolUses, registry);
    for (const [index, batch] of batches.entries()) {
      if (ctx.signal.aborted) {
        for (const use of batch) results.push(toolResult(use.id, 'Cancelled by the user.', true));
        continue;
      }
      // The user said something since these calls were planned: let the model read it before it
      // does any more. The first batch still runs, so a message never stops all progress.
      if (index > 0 && interrupt?.().aborted) {
        for (const use of batch) {
          results.push(
            toolResult(use.id, 'Not run: the user sent a new message before this call started. Read it first, and make this call again only if it still fits what they want.', true),
          );
        }
        continue;
      }
      if (stop === 'max_tokens') {
        // The call may have been cut off mid-input, so never run it.
        for (const use of batch) {
          results.push(toolResult(use.id, 'The response was cut off before this call completed. Retry with smaller steps.', true));
        }
        continue;
      }
      // Every call must get a result, even if running it fails in a way the tool did not catch.
      const runs = await Promise.all(
        batch.map((use) => executeTool(use, { ...options, interrupt }).catch((error) => finished(use.id, (error as Error)?.message || 'Tool failed.', 'error'))),
      );
      batch.forEach((use, i) => {
        const done = runs[i];
        const verdict = tracker.record(use.name, use.input, done.outcome, done.output, done.changed);
        if (verdict === 'warn' || verdict === 'stop') {
          done.block.content = `${done.block.content}\n\n[Note: this exact call has now given the same result several times. Do something different: change the approach, or mark the task blocked and ask the user.]`;
        }
        if (verdict === 'stop') stuck = true;
        results.push(done.block);
      });
    }
    // A cancelled call can take a while to stop. If a newer run has moved the history on meanwhile
    // (and answered these calls for us), results added now would answer nothing.
    if (history[history.length - 1] === reply) history.push({ role: 'user', content: results });

    if (ctx.signal.aborted) throw new AbortedError('Aborted');
    steered = takeMessages();
    // Guidance from the user is the way out of a loop, so let the model read it.
    if (stuck && !steered) {
      onEvent({
        type: 'notice',
        text: 'Stopped: the same action kept giving the same result. Tell me how to proceed, or press Continue to let me try a different approach.',
      });
      onEvent({ type: 'budget', reason: 'stuck', steps: iteration + 1 });
      return;
    }
  }

  onEvent({ type: 'notice', text: `Paused after ${maxIterations} steps. Press Continue to keep going.` });
  onEvent({ type: 'budget', reason: 'steps', steps: maxIterations });
}

function toolResult(id: string, content: string, isError: boolean): Anthropic.ToolResultBlockParam {
  return { type: 'tool_result', tool_use_id: id, content, ...(isError ? { is_error: true } : {}) };
}

interface ToolRun {
  block: Anthropic.ToolResultBlockParam & { content: string };
  outcome: ToolOutcome;
  /** The text of the result, for the run tracker. */
  output: string;
  /** Workspace-relative paths of the files the call wrote, including through a sub-agent it started. */
  changed?: string[];
}

/** Groups calls to run at once: consecutive calls to tools that change nothing share a group. */
function batchCalls(uses: ToolUse[], registry: ToolRegistry): ToolUse[][] {
  const batches: ToolUse[][] = [];
  let previousSafe = false;
  for (const use of uses) {
    const safe = registry.get(use.name)?.requiresApproval === false;
    if (safe && previousSafe) batches[batches.length - 1].push(use);
    else batches.push([use]);
    previousSafe = safe;
  }
  return batches;
}

/** Wraps a FilePort so the absolute path of every file written through it is added to `into`. */
export function recordWrites(inner: FilePort, into: Set<string>): FilePort {
  return {
    ...inner,
    async writeText(abs, content) {
      await inner.writeText(abs, content);
      into.add(abs);
    },
  };
}

/** Like {@link recordWrites}, and also reports what each write replaced. */
function reportWrites(inner: FilePort, into: Set<string>, callId: string, report?: (change: FileChange) => void): FilePort {
  if (!report) return recordWrites(inner, into);
  return {
    ...inner,
    async writeText(abs, content) {
      const before = (await inner.exists(abs)) ? await inner.readText(abs) : null;
      await inner.writeText(abs, content);
      into.add(abs);
      report({ callId, abs, before, after: content });
    },
  };
}

const runDirectly = <T>(fn: () => Promise<T>): Promise<T> => fn();

function finished(id: string, content: string, outcome: ToolOutcome): ToolRun {
  return { block: toolResult(id, content, outcome !== 'ok') as ToolRun['block'], outcome, output: content };
}

async function executeTool(use: ToolUse, options: AgentOptions): Promise<ToolRun> {
  const { registry, onEvent } = options;
  const tool = registry.get(use.name);
  if (!tool) {
    onEvent({ type: 'tool_start', id: use.id, name: use.name, summary: use.name, status: 'error' });
    onEvent({ type: 'tool_update', id: use.id, status: 'error', output: `Unknown tool: ${use.name}` });
    return finished(use.id, `Unknown tool "${use.name}".`, 'error');
  }

  const written = new Set<string>();
  // Tools report everything so far; the card is sent only what is new.
  let reported = 0;
  const ctx: ToolContext = {
    ...options.ctx,
    // Only this loop reads the user's messages: a sub-agent's calls must not give way to them.
    interrupt: options.interrupt?.(),
    callId: use.id,
    files: reportWrites(options.ctx.files, written, use.id, options.onFileChange),
    progress: (output) => {
      const text = output.slice(reported);
      reported = output.length;
      if (text) onEvent({ type: 'tool_output', id: use.id, text });
    },
  };

  let preview: ToolPreview = { summary: tool.name };
  try {
    preview = tool.preview(use.input);
  } catch {
    // Malformed input: run() will report a precise error to the model.
  }

  let blocked: string | null = null;
  try {
    blocked = tool.policy?.(use.input, ctx) ?? null;
  } catch {
    // Malformed input: run() will report a precise error to the model.
  }
  if (blocked) {
    onEvent({ type: 'tool_start', id: use.id, name: tool.name, summary: preview.summary, status: 'error' });
    onEvent({ type: 'tool_update', id: use.id, status: 'error', output: `Blocked: ${blocked}` });
    return finished(use.id, `Blocked by safety policy: ${blocked} Do not retry this; choose a safer approach or ask the user.`, 'error');
  }

  const exclusive = tool.requiresApproval && options.exclusive ? options.exclusive : runDirectly;
  const done = await exclusive(() => approveAndRun(tool, use, preview, ctx, options));
  const changed = [...written].map((abs) => path.relative(ctx.root, abs));
  return changed.length ? { ...done, changed } : done;
}

async function approveAndRun(tool: Tool, use: ToolUse, preview: ToolPreview, ctx: ToolContext, options: AgentOptions): Promise<ToolRun> {
  const { onEvent } = options;
  // Decide before showing the card, so auto-approved actions never flash approval buttons.
  const needsPrompt = tool.requiresApproval && !options.isAutoApproved?.(tool, use.input);

  onEvent({
    type: 'tool_start',
    id: use.id,
    name: tool.name,
    summary: preview.summary,
    detail: preview.detail,
    ...(preview.badge ? { badge: preview.badge } : {}),
    status: needsPrompt ? 'pending' : 'running',
  });

  if (needsPrompt) {
    const decision = await options.requestApproval({ id: use.id, tool, input: use.input, summary: preview.summary, detail: preview.detail });
    if (decision === 'reject') {
      onEvent({ type: 'tool_update', id: use.id, status: 'rejected' });
      return finished(use.id, 'The user rejected this action. Do not retry it; ask what they want instead.', 'rejected');
    }
    onEvent({ type: 'tool_update', id: use.id, status: 'running' });
  }

  try {
    const output = await tool.run(use.input, ctx);
    onEvent({ type: 'tool_update', id: use.id, status: 'ok', output: truncateMiddle(output, MAX_UI_OUTPUT_CHARS) });
    return { ...finished(use.id, truncateMiddle(output, MAX_RESULT_CHARS) || '(empty result)', 'ok'), output };
  } catch (error) {
    const message = (error as Error).message || 'Tool failed.';
    onEvent({ type: 'tool_update', id: use.id, status: 'error', output: message });
    return finished(use.id, message, 'error');
  }
}
