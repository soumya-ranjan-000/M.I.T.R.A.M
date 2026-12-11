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
