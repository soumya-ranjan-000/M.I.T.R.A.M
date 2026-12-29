import { describe, expect, it } from 'vitest';
import {
  DELIMITER,
  extractPath,
  loginShellPath,
  mergePath,
  pathCommand,
  shellArgs,
  shouldResolve,
} from '../packages/desktop/src/shellPath';

/**
 * The PATH a terminal would have, for an app launched from the desktop.
 *
 * The trap `docs/desktop-plan.md` names: a GUI launch reads none of the user's shell files, so
 * `node`, `python` and every version manager's shims are missing, and the agent's first
 * `run_command` fails on a machine where the same command works in a terminal.
 *
 * Nothing here spawns a shell. `loginShellPath` takes its `run` as an argument precisely so this
 * suite can describe what a shell printed — including the awkward cases, which are the point:
 * a shell that printed a banner first, one that failed halfway, one that hung.
 */

/** What a shell prints when it works: noise, the delimited PATH, more noise. */
const printed = (path: string, before = '', after = '') => `${before}${DELIMITER}${path}${DELIMITER}${after}`;

describe('whether to ask the shell at all', () => {
  it('asks when launched from the desktop, where nothing has read the rc files', () => {
    // No TERM: launchd and the desktop session do not set one. This is the case that matters.
    expect(shouldResolve('darwin', {})).toBe(true);
    expect(shouldResolve('linux', {})).toBe(true);
  });

  it('does not ask when the environment is already a terminal\u2019s', () => {
    // The rc files have run, so spawning a shell would cost startup time to learn what the
    // process already knows.
    expect(shouldResolve('darwin', { TERM: 'xterm-256color' })).toBe(false);
    expect(shouldResolve('linux', { TERM: 'screen' })).toBe(false);
  });

  it('treats a dumb terminal as not a terminal', () => {
    // `TERM=dumb` is what a non-interactive context sets — an editor's task runner, a cron job.
    // Those have no rc files behind them either.
    expect(shouldResolve('linux', { TERM: 'dumb' })).toBe(true);
  });

  it('never asks on Windows, which has no login shell in this sense', () => {
    // PATH comes from the registry and is inherited intact, so there is nothing to recover.
    expect(shouldResolve('win32', {})).toBe(false);
    expect(shouldResolve('win32', { TERM: 'xterm' })).toBe(false);
  });
});

describe('how the shell is asked', () => {
  it('runs a login *and* interactive shell', () => {
    /*
     * Both flags, and this is the one worth a test.
     *
     * -l reads ~/.zprofile and ~/.bash_profile, where Homebrew's shellenv goes.
     * -i reads ~/.zshrc and ~/.bashrc, where nvm and `pyenv init` go.
     *
     * Dropping -i is the easy mistake, and on a machine using nvm it means no `node` is found at
     * all — the exact failure this module exists to prevent.
     */
    const args = shellArgs();
    expect(args[0]).toContain('l');
    expect(args[0]).toContain('i');
    expect(args[0]).toContain('c');
    expect(args).toHaveLength(2);
  });

  it('prints PATH wrapped in delimiters', () => {
    // The wrapper is what separates PATH from a shell's startup chatter.
    const command = pathCommand();
    expect(command).toContain('$PATH');
    expect(command.split(DELIMITER)).toHaveLength(3);
  });

  it('uses printf rather than echo', () => {
    // `echo` is a builtin whose handling of backslashes and a leading `-` differs between
    // shells, and a PATH entry can contain either.
    expect(pathCommand()).toContain('printf');
    expect(pathCommand()).not.toMatch(/\becho\b/);
  });
});

describe('reading PATH out of what the shell printed', () => {
  it('finds it among the startup noise', () => {
    /*
     * The case this is all for. An interactive login shell prints things — a Powerlevel10k
     * banner, an nvm version notice, a motd — and reading stdout whole would make every line of
     * it part of PATH.
     */
    const noisy = printed('/opt/homebrew/bin:/usr/bin', 'Welcome to zsh!\nnvm: v20.11.0\n', '\n');
    expect(extractPath(noisy)).toBe('/opt/homebrew/bin:/usr/bin');
  });

  it('returns undefined when the shell printed nothing useful', () => {
    expect(extractPath('')).toBeUndefined();
    expect(extractPath('command not found\n')).toBeUndefined();
  });

  it('refuses a half-written value rather than adopting it', () => {
    /*
     * One delimiter means the shell died partway through printing — an rc file that called
     * `exit`, or the timeout firing mid-write. Taking everything after the first marker would
     * adopt a truncated PATH, which is worse than keeping the one the process already has: it
     * looks like a success and silently drops whatever came after the cut.
     */
    expect(extractPath(`${DELIMITER}/usr/bin:/opt/homebrew`)).toBeUndefined();
  });

  it('treats an empty PATH as nothing to adopt', () => {
    // A shell can legitimately print an empty PATH if an rc file unset it. Adopting that would
    // leave the agent unable to run anything at all.
    expect(extractPath(printed(''))).toBeUndefined();
    expect(extractPath(printed('   '))).toBeUndefined();
  });
});

describe('merging with the PATH the process already has', () => {
  it('puts the shell\u2019s entries first, so a version manager wins', () => {
    // The whole point: nvm's shim directory must come before /usr/bin, or `node` still resolves
    // to the system one.
    expect(mergePath('/home/me/.nvm/versions/node/v20/bin:/usr/bin', '/usr/bin:/bin')).toBe(
      '/home/me/.nvm/versions/node/v20/bin:/usr/bin:/bin',
    );
  });

  it('keeps entries the shell did not mention', () => {
    /*
     * Not a straight replacement. Electron and the OS can add directories no shell rc knows
     * about — a Snap or Flatpak wrapper, an AppImage mount point — and dropping those breaks the
     * app itself rather than the agent.
     */
    expect(mergePath('/usr/bin', '/usr/bin:/snap/mitram/current/bin')).toContain('/snap/mitram/current/bin');
  });

  it('removes duplicates, keeping the earliest', () => {
    // Otherwise PATH grows every time this runs, and the first occurrence is the one that decides
    // which binary wins anyway.
    expect(mergePath('/a:/b:/a', '/b:/c:/a')).toBe('/a:/b:/c');
  });

  it('drops empty segments, which mean "the current directory"', () => {
    // A trailing colon is a real thing in a user's PATH, and it means the shell searches `.` —
    // not something to carry into a PATH the agent runs commands with.
    expect(mergePath('/usr/bin::', '/bin:')).toBe('/usr/bin:/bin');
  });

  it('copes with the process having no PATH at all', () => {
    expect(mergePath('/usr/bin', undefined)).toBe('/usr/bin');
  });
});

describe('resolving the PATH end to end', () => {
  const env = { SHELL: '/bin/zsh', PATH: '/usr/bin:/bin' };

  it('adopts what the shell reported, ahead of what the process had', async () => {
    const resolved = await loginShellPath(env, 'darwin', async () => printed('/opt/homebrew/bin:/usr/bin'));
    expect(resolved).toBe('/opt/homebrew/bin:/usr/bin:/bin');
  });

  it('reports no change as undefined, so the caller logs only when it did something', async () => {
    const resolved = await loginShellPath(env, 'darwin', async () => printed('/usr/bin:/bin'));
    expect(resolved).toBeUndefined();
  });

  it('keeps the existing PATH when the shell fails', async () => {
    /*
     * Never throws, in any of these. Every failure here ends with the process keeping the PATH it
     * had, which is the state the app was in before this module existed — blocking startup on a
     * broken rc file would trade a degraded app for no app at all.
     */
    const thrown = await loginShellPath(env, 'darwin', async () => {
      throw new Error('spawn ENOENT');
    });
    expect(thrown).toBeUndefined();
  });

  it('keeps the existing PATH when the shell times out mid-print', async () => {
    // What the 5s timeout produces: output that starts but never finishes.
    const partial = await loginShellPath(env, 'darwin', async () => `${DELIMITER}/opt/homebrew`);
    expect(partial).toBeUndefined();
  });

  it('keeps the existing PATH when the shell printed only noise', async () => {
    const noise = await loginShellPath(env, 'darwin', async () => 'zsh: command not found: printf\n');
    expect(noise).toBeUndefined();
  });

  it('does not run a shell when the environment is already a terminal\u2019s', async () => {
    let ran = false;
    const resolved = await loginShellPath({ ...env, TERM: 'xterm' }, 'darwin', async () => {
      ran = true;
      return printed('/opt/homebrew/bin');
    });
    expect(ran).toBe(false);
    expect(resolved).toBeUndefined();
  });

  it('does not run a shell on Windows', async () => {
    let ran = false;
    await loginShellPath({ PATH: 'C:\\Windows' }, 'win32', async () => {
      ran = true;
      return printed('/usr/bin');
    });
    expect(ran).toBe(false);
  });

  it('does not guess a shell when the user\u2019s account names none', async () => {
    /*
     * No fallback to /bin/sh. It reads none of the files this exists to read, so there is nothing
     * to learn from it — and spawning it would add startup latency for a guaranteed no-op.
     */
    let ran = false;
    const resolved = await loginShellPath({ PATH: '/usr/bin' }, 'linux', async () => {
      ran = true;
      return printed('/usr/bin');
    });
    expect(ran).toBe(false);
    expect(resolved).toBeUndefined();
  });

  it('asks the shell the user\u2019s account actually names', async () => {
    let asked: string | undefined;
    await loginShellPath({ SHELL: '/usr/bin/fish', PATH: '/bin' }, 'linux', async (shell) => {
      asked = shell;
      return printed('/bin');
    });
    expect(asked).toBe('/usr/bin/fish');
  });
});
