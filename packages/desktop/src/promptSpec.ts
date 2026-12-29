// What a prompt window is told to draw, and what it is allowed to say back.
//
// No `electron` import, so the test runner can load this file. That is the same split as
// `safety.ts`, `menu.ts` and `projects.ts`, and it matters as much here: these functions decide
// whether a message arriving from a renderer may be believed, and `ports/prompts.ts` is left thin
// enough to read.
//
// `PromptsPort` exists because of security invariant #4 — an API key must never traverse the
// renderer on its way to secret storage. `confirm`, `message` and `openFiles` map onto Electron's
// own `dialog`, which is native and needs nothing from this file. `pick` and `input` have no
// native equivalent anywhere in Electron, so they are drawn by a small window of their own, and
// everything that window is told and everything it replies passes through here.

import type { InputOptions, PickItem } from '@mitram/core/ports';

/** One row of a `pick`, flattened to what the window needs in order to draw it. */
export interface PromptChoice {
  label: string;
  description?: string;
  detail?: string;
}

/**
 * What the window renders.
 *
 * Deliberately not the caller's own options object. `PickItem` carries an `id` the window has no
 * use for, and `InputOptions` carries a `validate` function that cannot cross a process boundary
 * at all — sending either as-is would mean the window held more than it needs, and the `id` is
 * precisely the thing a compromised renderer must not be able to name. See {@link chosen}.
 */
export type PromptSpec =
  | {
      kind: 'input';
      title: string;
      prompt?: string;
      placeholder?: string;
      value: string;
      /** Masks the field. Always true for an API key. */
      password: boolean;
    }
  | { kind: 'pick'; title: string; placeholder?: string; choices: PromptChoice[] };

/** What the window sends back. Validated by {@link readReply} before anything acts on it. */
export type PromptReply =
  | { kind: 'cancel' }
  | { kind: 'submit'; value: string }
  | { kind: 'choose'; index: number };

export function specForInput(options: InputOptions): PromptSpec {
  return {
    kind: 'input',
    // A window with no title bar text looks broken, where a generic one reads as deliberate.
    title: options.title ?? options.prompt ?? 'M.I.T.R.A.M',
    prompt: options.prompt,
    placeholder: options.placeholder,
    value: options.value ?? '',
    password: options.password === true,
  };
}

export function specForPick(items: PickItem[], options?: { title?: string; placeholder?: string }): PromptSpec {
  return {
    kind: 'pick',
    title: options?.title ?? 'M.I.T.R.A.M',
    placeholder: options?.placeholder,
    // `id` is dropped on purpose: see `chosen`.
    choices: items.map((item) => ({ label: item.label, description: item.description, detail: item.detail })),
  };
}

/**
 * Reads a reply from the prompt window, or undefined if it is not one.
 *
 * The window is a renderer, so what arrives here crossed a process boundary and is checked rather
 * than trusted — the same rule `isWebviewToHost` applies to the chat window. An unparseable reply
 * is not repaired into a plausible one: the caller treats undefined as a dismissal, which is the
 * safe reading of "the user did not answer".
 */
export function readReply(raw: unknown): PromptReply | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const reply = raw as Record<string, unknown>;

  if (reply.kind === 'cancel') return { kind: 'cancel' };
  if (reply.kind === 'submit' && typeof reply.value === 'string') return { kind: 'submit', value: reply.value };
  if (reply.kind === 'choose' && typeof reply.index === 'number') {
    // A float or a NaN would pass `typeof` and then index an array with nonsense.
    if (!Number.isInteger(reply.index)) return undefined;
    return { kind: 'choose', index: reply.index };
  }
  return undefined;
}

/**
 * The item a reply chose, taken from the caller's own array.
 *
 * The window is sent labels and answers with an **index**, never an id, and the item is looked up
 * here rather than reconstructed from what came back. So the worst a compromised prompt renderer
 * can do is choose a different one of the options the user was actually shown — it cannot name a
 * choice that was never offered, which is what sending an id back would have allowed.
 *
 * An out-of-range index is a dismissal, not a clamp: picking the first item because the reply was
 * malformed would be choosing on the user's behalf.
 */
export function chosen<T>(items: T[], reply: PromptReply | undefined): T | undefined {
  if (reply?.kind !== 'choose') return undefined;
  return reply.index >= 0 && reply.index < items.length ? items[reply.index] : undefined;
}

/**
 * The value a reply submitted, once the caller's own validation has accepted it.
 *
 * Validation runs in the main process on submit rather than in the window on every keystroke.
 * The rule belongs to the flow in core, which cannot be shipped across a process boundary, and a
 * round trip per character would be a lot of traffic to answer a question nobody asked. Returning
 * a message keeps the window open, which is exactly what the port specifies.
 */
export function accept(
  reply: PromptReply | undefined,
  validate?: (value: string) => string | undefined,
): { ok: true; value: string } | { ok: false; problem?: string } {
  if (reply?.kind !== 'submit') return { ok: false };
  const problem = validate?.(reply.value);
  return problem ? { ok: false, problem } : { ok: true, value: reply.value };
}

/**
 * The buttons of a native `message` dialog, and which one a dismissal answers.
 *
 * A dialog with actions gets a **Cancel** of its own, and Escape answers that. The first version
 * pointed `cancelId` at the last action instead, which made a dismissal indistinguishable from
 * choosing it: closing "Start servers / Never for this project" with Escape would have switched
 * MCP off for the project for good. In the extension a dismissed message resolves to undefined,
 * and the port promises the same here.
 *
 * With no actions it is a notification and gets the one button a dialog must have.
 */
export function messageButtons(actions: string[]): { buttons: string[]; cancelId: number } {
  const buttons = actions.length > 0 ? [...actions, 'Cancel'] : ['OK'];
  return { buttons, cancelId: buttons.length - 1 };
}

/** The action a dialog's answer stands for, or undefined for a dismissal or a notification. */
export function messageAnswer(actions: string[], response: number): string | undefined {
  return response >= 0 && response < actions.length ? actions[response] : undefined;
}
