import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { EnvironmentInfo } from './environment';
import type { DiagnosticsPort } from '../ports';

const run = promisify(execFile);

async function git(root: string, args: string[]): Promise<string | undefined> {
  try {
    const { stdout } = await run('git', args, { cwd: root, timeout: 3000, maxBuffer: 256 * 1024 });
    return stdout.trim() || undefined;
  } catch {
    return undefined; // not a repo, git missing, or too slow: just leave it out
  }
}

/**
 * The branch a folder is on, or undefined when it is not a repository.
 *
 * Shared with `gatherEnvironment` so there is one place that knows how to ask git and one set of
 * rules for giving up — the timeout and the "not a repo is not an error" behaviour above are
 * easy to get subtly different in a second caller.
 */
export async function gitBranch(root: string): Promise<string | undefined> {
  return git(root, ['branch', '--show-current']);
}

/**
 * What is going on around the agent: the files the user has open, the git state, current problems.
 *
 * Both host-supplied parts are optional. A host with no editor has no open tabs, and only an
 * editor has diagnostics for free, so elsewhere they come from a type-checker or not at all.
 */
export async function gatherEnvironment(
  root: string,
  host: { openTabs?: () => string[]; diagnostics?: DiagnosticsPort } = {},
): Promise<EnvironmentInfo> {
  const openTabs = host.openTabs?.() ?? [];

  const [branch, diffStat, diagnostics] = await Promise.all([
    git(root, ['branch', '--show-current']),
    git(root, ['diff', '--stat']),
    host.diagnostics?.().catch(() => undefined),
  ]);

  return {
    openTabs: [...new Set(openTabs)],
    branch,
    diffStat,
    diagnostics: diagnostics === 'No errors or warnings.' ? undefined : diagnostics,
  };
}
