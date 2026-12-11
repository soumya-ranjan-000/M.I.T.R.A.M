// A browser profile of its own for each Playwright MCP server we start.
//
// Left to itself, `@playwright/mcp` keeps one persistent profile per browser and working directory
// (`ms-playwright-mcp/mcp-chrome-<hash>`). Every VS Code window spawns its server from the same
// directory, so every window gets the same profile, and Chromium lets only one process use a
// profile: the second window's browser fails with "Browser is already in use". The server only
// launches the browser on its first tool call, so checking Chromium's own lock when the server
// starts is not enough: two idle windows would both pick the same free profile.
//
// So each server claims a numbered profile slot with a lock file naming the owning process, holds
// it while it runs, and is started with `--user-data-dir` pointing at the slot. The first window
// always gets slot 0 back, so its sign-ins survive restarts; a second window uses slot 1, and so on.

import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Arguments that already decide where the browser profile lives, or that use no local profile at
 * all. A server given any of them is left alone: the user chose.
 */
const PROFILE_FLAGS = ['--isolated', '--user-data-dir', '--cdp-endpoint', '--extension', '--remote-endpoint', '--config'];
/** The same choices made through the environment. */
const PROFILE_ENV = ['PLAYWRIGHT_MCP_ISOLATED', 'PLAYWRIGHT_MCP_USER_DATA_DIR', 'PLAYWRIGHT_MCP_CDP_ENDPOINT', 'PLAYWRIGHT_MCP_EXTENSION', 'PLAYWRIGHT_MCP_CONFIG'];

/** More windows than anyone opens at once; past this we stop and let the server use its default. */
export const MAX_PROFILE_SLOTS = 32;

export interface ServerLaunch {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
}

/** Whether this local server is Playwright's MCP server, however it is started. */
export function isPlaywrightMcp(launch: ServerLaunch): boolean {
  const parts = [launch.command ?? '', ...(launch.args ?? [])].map((p) => p.replace(/\\/g, '/').toLowerCase());
  return parts.some(
    (p) =>
      p === '@playwright/mcp' ||
      p.startsWith('@playwright/mcp@') ||
      p.includes('/@playwright/mcp/') ||
      /(^|\/)mcp-server-playwright(\.cmd|\.exe)?$/.test(p),
  );
}

/** Whether we should give this server a profile: a Playwright server the user has not configured one for. */
export function needsOwnProfile(launch: ServerLaunch): boolean {
  if (!isPlaywrightMcp(launch)) return false;
  const args = launch.args ?? [];
  if (args.some((a) => PROFILE_FLAGS.some((flag) => a === flag || a.startsWith(`${flag}=`)))) return false;
  return !PROFILE_ENV.some((name) => launch.env?.[name] !== undefined);
}

/** Whether a process with this id is running. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists, it just belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Whether a Chromium is still running on this profile, e.g. one left behind by a crashed window. Same test Playwright uses. */
function chromiumHoldsProfile(dir: string, platform: string): boolean {
  if (platform === 'win32') {
    try {
      fs.closeSync(fs.openSync(path.join(dir, 'lockfile'), 'r+'));
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ENOENT';
    }
  }
  try {
    const pid = parseInt(fs.readlinkSync(path.join(dir, 'SingletonLock')).split('-').pop() ?? '', 10);
    return !Number.isNaN(pid) && alive(pid);
  } catch {
    return false;
  }
}

/** A claimed profile. Release it when the server stops. */
export interface ProfileClaim {
  dir: string;
  release(): void;
}

/** Lock files this process holds, so two servers in one window never share a slot either. */
const heldHere = new Set<string>();

/**
 * Claims the first free profile slot under `root`. A slot is free when no live process holds its
 * lock and no Chromium is running on it. Returns undefined if every slot is taken or the folder
 * cannot be written, in which case the server falls back to its own default.
 */
export function claimProfile(root: string, opts: { pid?: number; platform?: string } = {}): ProfileClaim | undefined {
  const pid = opts.pid ?? process.pid;
  const platform = opts.platform ?? process.platform;
  try {
    fs.mkdirSync(root, { recursive: true });
  } catch {
    return undefined;
  }
  for (let slot = 0; slot < MAX_PROFILE_SLOTS; slot++) {
    const dir = path.join(root, `profile-${slot}`);
    const lock = `${dir}.lock`;
    if (heldHere.has(lock)) continue;
    if (!takeLock(lock, pid)) continue;
    if (chromiumHoldsProfile(dir, platform)) {
      fs.rmSync(lock, { force: true });
      continue;
    }
    heldHere.add(lock);
    let released = false;
    return {
      dir,
      release() {
        if (released) return;
        released = true;
        heldHere.delete(lock);
        try {
          // Only our own lock: never remove one another process has since taken over.
          if (fs.readFileSync(lock, 'utf8').trim() === String(pid)) fs.rmSync(lock, { force: true });
        } catch {
          // Already gone.
        }
      },
    };
  }
  return undefined;
}

/** Creates the lock atomically, taking it over once if the process that wrote it is gone. */
function takeLock(lock: string, pid: number): boolean {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lock, String(pid), { flag: 'wx' });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return false;
    }
    let owner = NaN;
    try {
      owner = parseInt(fs.readFileSync(lock, 'utf8'), 10);
    } catch {
      // Removed between our write and read: try again.
      continue;
    }
    if (!Number.isNaN(owner) && owner !== pid && alive(owner)) return false;
    // Stale: its window closed without cleaning up, or an earlier server of this process left it.
    fs.rmSync(lock, { force: true });
  }
  return false;
}
