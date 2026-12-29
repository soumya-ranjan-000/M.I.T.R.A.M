import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  accept,
  chosen,
  messageAnswer,
  messageButtons,
  readReply,
  specForInput,
  specForPick,
  type PromptReply,
} from '../packages/desktop/src/promptSpec';

/**
 * The desktop `PromptsPort`: the port security invariant #4 is about.
 *
 * "API keys never traverse the renderer" is free in the extension, where `showInputBox` is the
 * editor's own window. On desktop it had to be built, so the decisions that make it true are
 * worth testing rather than asserting in a comment.
 *
 * `promptSpec.ts` is imported and run: it has no `electron` import, which is the same split as
 * `safety.ts`, `menu.ts` and `projects.ts` and the reason the untrusted-input handling lives
 * there rather than inside the port. `ports/prompts.ts` and the preload cannot be imported — they
 * import `electron`, which outside the runtime resolves to the path of a binary — so those are
 * checked over their source text, which is enough for the questions that matter: which window
 * carries a typed key, and whether a dismissal can be mistaken for a choice.
 */
const DESKTOP = join(__dirname, '..', 'packages', 'desktop', 'src');

/**
 * Source with comments stripped.
 *
 * Without this the prose explaining a rule counts as the rule. Every one of these files documents
 * what it deliberately does *not* do, so a search for `ipcRenderer` or `innerHTML` matches the
 * explanation and passes on a file that is wrong. The same trap is noted in desktopHost.test.ts.
 */
function source(...parts: string[]): string {
  return readFileSync(join(DESKTOP, ...parts), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
}

/**
 * Markup with its comments removed, which is the same trap in the other comment syntax.
 *
 * Both of these files explain the rule they follow — "no 'unsafe-inline' anywhere", "assigning a
 * label to innerHTML would run it" — so reading them raw fails on a file that is correct. That is
 * not hypothetical: it is what the first run of this suite did.
 */
function markup(...parts: string[]): string {
  return readFileSync(join(DESKTOP, ...parts), 'utf8').replace(/<!--[\s\S]*?-->/g, '');
}

describe('what the prompt window is told', () => {
  it('never sends the ids of the things it is choosing between', () => {
    /*
     * The core of the design. The window is given labels and answers with an index, so the item
     * is looked up in the caller's own array afterwards. If it were sent ids and sent one back,
     * a compromised prompt renderer could name a choice the user was never shown — picking an
     * MCP preset nobody offered, for instance.
     */
    const spec = specForPick([
      { id: 'secret-preset', label: 'Playwright' },
      { id: 'other', label: 'Sentry' },
    ]);
    expect(JSON.stringify(spec)).not.toContain('secret-preset');
    expect(JSON.stringify(spec)).not.toContain('"id"');
  });

  it('does not try to send the validate function, which cannot cross a process boundary', () => {
    // It is applied in the main process on submit instead. A spec carrying a function would
    // arrive as undefined after structured cloning, silently dropping the rule.
    const spec = specForInput({ title: 'Key', validate: () => 'no' });
    expect(spec).not.toHaveProperty('validate');
    expect(JSON.stringify(spec)).not.toContain('validate');
  });

  it('carries the password flag, because that is what masks an API key', () => {
    expect(specForInput({ title: 'Key', password: true })).toMatchObject({ password: true });
    // Absent must mean false rather than undefined: the window reads it to pick the input type,
    // and `undefined` there would render a key in plain text.
    expect(specForInput({ title: 'Name' })).toMatchObject({ password: false });
  });

  it('always has a title, so the window is never nameless', () => {
    expect(specForInput({ prompt: 'The key for this server' }).title).toBe('The key for this server');
    expect(specForInput({}).title).toBe('M.I.T.R.A.M');
    expect(specForPick([{ id: 'a', label: 'A' }]).title).toBe('M.I.T.R.A.M');
  });
});

describe('reading what the prompt window says back', () => {
  it('accepts the three replies it can legitimately send', () => {
    expect(readReply({ kind: 'cancel' })).toEqual({ kind: 'cancel' });
    expect(readReply({ kind: 'submit', value: 'abc' })).toEqual({ kind: 'submit', value: 'abc' });
    expect(readReply({ kind: 'choose', index: 2 })).toEqual({ kind: 'choose', index: 2 });
  });

  it('refuses anything that is not one of them', () => {
    // This crossed a process boundary, so it is checked rather than trusted — the same rule
    // `isWebviewToHost` applies to the chat window.
    expect(readReply(undefined)).toBeUndefined();
    expect(readReply(null)).toBeUndefined();
    expect(readReply('cancel')).toBeUndefined();
    expect(readReply(42)).toBeUndefined();
    expect(readReply({})).toBeUndefined();
    expect(readReply({ kind: 'submit' })).toBeUndefined();
    expect(readReply({ kind: 'submit', value: 123 })).toBeUndefined();
    expect(readReply({ kind: 'choose' })).toBeUndefined();
    expect(readReply({ kind: 'choose', index: '0' })).toBeUndefined();
  });

  it('refuses an index that is not a whole number', () => {
    // `typeof NaN === 'number'`, so a bare typeof check would let these through and then index
    // an array with nonsense.
    expect(readReply({ kind: 'choose', index: 1.5 })).toBeUndefined();
    expect(readReply({ kind: 'choose', index: Number.NaN })).toBeUndefined();
    expect(readReply({ kind: 'choose', index: Number.POSITIVE_INFINITY })).toBeUndefined();
  });

  it('does not repair a malformed reply into a plausible one', () => {
    // Undefined is read as a dismissal by the caller, which is the safe reading of "the user did
    // not answer". Defaulting to the first choice would be answering on their behalf.
    expect(readReply({ kind: 'submit', value: null })).toBeUndefined();
  });
});

describe('turning a reply into a choice', () => {
  const items = [
    { id: 'a', label: 'A' },
    { id: 'b', label: 'B' },
  ];

  it('returns the caller\u2019s own item, not one rebuilt from the reply', () => {
    // Identity, not equality: the object handed back is the one the caller passed in, which is
    // what makes a forged label impossible to act on.
    expect(chosen(items, { kind: 'choose', index: 1 })).toBe(items[1]);
  });

  it('treats an out-of-range index as a dismissal rather than clamping it', () => {
    // Clamping would choose the first or last item because a reply was malformed.
    expect(chosen(items, { kind: 'choose', index: 2 })).toBeUndefined();
    expect(chosen(items, { kind: 'choose', index: -1 })).toBeUndefined();
    expect(chosen([], { kind: 'choose', index: 0 })).toBeUndefined();
  });

  it('is a dismissal for every reply that is not a choice', () => {
    expect(chosen(items, undefined)).toBeUndefined();
    expect(chosen(items, { kind: 'cancel' })).toBeUndefined();
    expect(chosen(items, { kind: 'submit', value: '0' })).toBeUndefined();
  });
});

describe('accepting a typed value', () => {
  it('accepts a value the flow has no complaint about', () => {
    expect(accept({ kind: 'submit', value: 'sk-123' })).toEqual({ ok: true, value: 'sk-123' });
  });

  it('keeps the window open with the reason when the flow rejects it', () => {
    // `InputOptions.validate` returns a message to reject and keep the prompt open, which is what
    // the problem being present means to the port.
    const outcome = accept({ kind: 'submit', value: 'nope' }, (v) => (v === 'nope' ? 'Not a key' : undefined));
    expect(outcome).toEqual({ ok: false, problem: 'Not a key' });
  });

  it('distinguishes a rejection from a cancel, which must not reopen the window', () => {
    // Both are `ok: false`. Only a rejection carries a problem, and the port uses exactly that to
    // decide whether to show the message or resolve undefined — so a cancel that looked like a
    // rejection would be a window the user cannot close.
    expect(accept({ kind: 'cancel' })).toEqual({ ok: false });
    expect(accept(undefined)).toEqual({ ok: false });
    expect(accept({ kind: 'cancel' }).ok === false && 'problem' in accept({ kind: 'cancel' })).toBe(false);
  });

  it('accepts an empty string when the flow allows it', () => {
    // Falsy but valid. Treating '' as "no answer" would make clearing a value impossible.
    expect(accept({ kind: 'submit', value: '' })).toEqual({ ok: true, value: '' });
  });
});

describe('where a typed API key goes', () => {
  const prompts = source('ports', 'prompts.ts');
  const preload = source('promptPreload.ts');
  const chatPreload = source('preload.ts');

  it('is asked for in a window of its own, not in the chat renderer', () => {
    /*
     * Security invariant #4. The chat window renders Markdown from places we do not control —
     * someone else's README, a tool result, a model's output — so a key typed into it has already
     * passed through the process with a realistic route to an XSS bug. `input` therefore loads
     * its own page rather than posting a protocol message to the chat.
     */
    expect(prompts).toContain('prompt.html');
    expect(prompts).toMatch(/preload:\s*PRELOAD/);
    expect(prompts).toContain('promptPreload.js');
  });

  it('gives that window a preload of its own, so the chat cannot name the channel', () => {
    // Sharing `preload.ts` would have exposed the bridge carrying a typed key on `window` in the
    // renderer that shows untrusted Markdown, where any script in the page can reach it.
    expect(preload).toContain('mitram:prompt-reply');
    expect(chatPreload).not.toContain('mitram:prompt-reply');
    expect(chatPreload).not.toContain('__prompt__');
  });

  it('keeps the renderer isolated, exactly as the chat window does', () => {
    for (const setting of ['contextIsolation: true', 'nodeIntegration: false', 'sandbox: true']) {
      expect(prompts, `the prompt window must set ${setting}`).toContain(setting);
    }
  });

  it('exposes two named functions rather than ipcRenderer itself', () => {
    // A renderer handed `ipcRenderer` can send on any channel. This one holds API keys.
    expect(preload).toContain('contextBridge.exposeInMainWorld');
    expect(preload).not.toMatch(/exposeInMainWorld\([^)]*ipcRenderer\s*\)/);
  });

  it('drops the Electron event object instead of forwarding it to the page', () => {
    // It carries `sender` and other main-process handles; handing those to renderer code would
    // undo the isolation above.
    expect(preload).toMatch(/_event/);
  });
});

describe('the prompt page itself', () => {
  // Both read with comments stripped. Read raw, these two tests fail on a file that is correct:
  // `prompt.js` explains why it never assigns `innerHTML`, and `prompt.html` states that it
  // carries no `unsafe-inline` — so the prose is matched by the search meant to catch the bug.
  const page = source('renderer', 'prompt.js');
  const html = markup('renderer', 'prompt.html');

  it('puts untrusted labels in as text, never as HTML', () => {
    /*
     * Labels come from an MCP preset, a server's own name, or a model's output. Assigning one to
     * `innerHTML` would run a `<script>` in a server name inside the window that asks for API
     * keys — the worst place in the app for it.
     */
    expect(page).toContain('textContent');
    expect(page).not.toContain('innerHTML');
    expect(page).not.toContain('outerHTML');
    expect(page).not.toContain('document.write');
    expect(page).not.toContain('insertAdjacentHTML');
  });

  it('is static markup, so there is no escaping to get wrong', () => {
    // The voice page interpolates into a template and needs a nonce for it. This one does not
    // interpolate at all: the markup ships as a file and is filled in through the DOM.
    expect(html).not.toContain('${');
  });

  it('sends an index rather than an id, matching what the main process expects', () => {
    expect(page).toMatch(/kind:\s*'choose',\s*index:/);
    expect(page).not.toMatch(/kind:\s*'choose'[^}]*id:/);
  });

  it('carries a CSP at least as strict as the chat window\u2019s', () => {
    expect(html).toContain("default-src 'none'");
    expect(html).toContain("script-src 'self'");
    // No inline script, and nothing from the network: this window has no reason to reach either.
    expect(html).not.toContain('unsafe-inline');
    expect(html).not.toContain('connect-src');
  });
});

describe('dismissing a prompt', () => {
  const prompts = source('ports', 'prompts.ts');

  it('answers Cancel when a confirm dialog is dismissed', () => {
    /*
     * `showMessageBox` resolves with index 0 when the dialog is dismissed unless `cancelId` says
     * otherwise — so without it, pressing Escape on "Delete these files?" would confirm it.
     */
    expect(prompts).toContain('cancelId');
  });

  it('gives a dialog with actions a Cancel of its own, and Escape answers it', () => {
    const { buttons, cancelId } = messageButtons(['Start servers', 'Never for this project']);
    expect(buttons).toEqual(['Start servers', 'Never for this project', 'Cancel']);
    expect(buttons[cancelId]).toBe('Cancel');
  });

  it('never reports a dismissal as the last action', () => {
    // The original bug: cancelId pointed at the last action, so Escape on the MCP trust prompt
    // would have answered "Never for this project" and switched MCP off for good.
    const actions = ['Start servers', 'Never for this project'];
    const { cancelId } = messageButtons(actions);
    expect(messageAnswer(actions, cancelId)).toBeUndefined();
    expect(messageAnswer(actions, 0)).toBe('Start servers');
    expect(messageAnswer(actions, 1)).toBe('Never for this project');
  });

  it('reports a plain notification as no action at all', () => {
    const { buttons, cancelId } = messageButtons([]);
    expect(buttons).toEqual(['OK']);
    expect(messageAnswer([], cancelId)).toBeUndefined();
  });

  it('routes the port through those two helpers', () => {
    expect(prompts).toContain('messageButtons(actions)');
    expect(prompts).toContain('messageAnswer(actions, response)');
  });

  it('reports a cancelled file dialog as undefined rather than an empty selection', () => {
    // The port distinguishes "chose nothing" from "did not answer". A caller treating [] as a
    // selection would act on no files.
    expect(prompts).toMatch(/canceled\s*\?\s*undefined/);
  });

  it('settles the promise when the window is closed by any other route', () => {
    // Without this the flow waiting on the prompt hangs for ever, with no window on screen to
    // explain why nothing is happening.
    expect(prompts).toMatch(/'closed'[\s\S]{0,120}finish\(undefined\)/);
  });

  it('never leaves a modal window on screen', () => {
    // The worst failure this file can have: a modal window disables its parent, so an exit path
    // that forgot to close it would leave the user unable to get back to the app.
    expect(prompts).toMatch(/destroy\(\)/);
    expect(prompts).toContain('ipcMain.off');
  });
});
