/**
 * The editor command: what clicking a file name on a card runs, such as `code -g {path}:{line}`.
 *
 * A command the app executes, so three rules from `docs/desktop-design.md` ("Open file: the editor
 * command") live here, where a test can reach them (no `electron` import):
 *
 * - **No shell.** The template is split into arguments first and `{path}` and `{line}` are put into
 *   those arguments afterwards, so a file name with spaces, quotes or `;` stays one argument and
 *   can never become a second command.
 * - **User scope only**, enforced by `USER_ONLY_SETTINGS`: a repository that could set this would
 *   choose the program run the first time someone clicks a file name.
 * - **A failure is reported**, not quietly replaced by the system default; that is `main.ts`.
 *
 * On Windows a program has to be named as an `.exe`: `code` there is `code.cmd`, a batch file, and
 * Node refuses to start one without a shell, which is the one thing this never uses.
 */

import { spawn } from 'node:child_process';

/** The examples the settings window offers, in the order shown. */
export const EDITOR_PRESETS = ['code -g {path}:{line}', 'subl {path}:{line}', 'idea --line {line} {path}'] as const;

/**
 * Splits a template the way a person reads it: on spaces, with double or single quotes keeping a
 * part together (`"/Applications/My Editor.app/x" {path}`). Undefined when a quote is left open,
 * because guessing where it was meant to end would run a different command than the one written.
 */
export function splitCommand(template: string): string[] | undefined {
  const parts: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;
  let started = false;
  for (const ch of template) {
    if (quote) {
      if (ch === quote) quote = undefined;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started) parts.push(current);
      current = '';
      started = false;
    } else {
      current += ch;
      started = true;
    }
  }
  if (quote) return undefined;
  if (started) parts.push(current);
  return parts;
}

/** Why a template cannot be used, or null. Empty is fine: it means "open with the system default". */
export function editorCommandProblem(template: string): string | null {
  if (template.trim() === '') return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(template)) return 'The command must be a single line.';
  const parts = splitCommand(template);
  if (!parts) return 'A quote is not closed.';
  if (parts.length === 0) return null;
  if (parts[0].includes('{path}') || parts[0].includes('{line}')) return 'Start with the program to run, such as code or subl.';
  if (!parts.some((part) => part.includes('{path}'))) return 'Include {path}, where the file goes.';
  return null;
}

/**
 * The program and its arguments for one file, or undefined when no usable command is set (open
 * with the system default then). `line` is 1 when the card has none.
 */
export function editorArgv(template: string, path: string, line: number): { command: string; args: string[] } | undefined {
  if (editorCommandProblem(template) !== null) return undefined;
  const parts = splitCommand(template);
  if (!parts || parts.length === 0) return undefined;
  const lineText = String(Number.isInteger(line) && line > 0 ? line : 1);
  // One pass per argument, so a path containing "{line}" is not substituted a second time.
  const fill = (part: string) => part.replace(/\{(path|line)\}/g, (_, name: string) => (name === 'path' ? path : lineText));
  return { command: parts[0], args: parts.slice(1).map(fill) };
}

/**
 * Starts the editor and lets it go: an editor outlives the click, and often the app.
 *
 * Resolves once the process has started, rejects if it could not (a program that is not
 * installed, or not on the PATH, gives ENOENT). `shell: false` is spelled out because it is the
 * point. The editor's own exit code is not waited for: `code -g` exits at once whatever happens.
 */
export function startDetached(argv: { command: string; args: string[] }, cwd?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(argv.command, argv.args, { cwd, detached: true, stdio: 'ignore', shell: false, windowsHide: false });
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}
