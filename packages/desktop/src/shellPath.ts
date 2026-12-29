import { execFile } from 'node:child_process';

/**
 * The PATH a terminal would have, for an app launched from the desktop.
 *
 * This is the trap `docs/desktop-plan.md` calls out, and it is not a small one: a GUI launch does
 * not run the user's shell, so none of `~/.zshrc`, `~/.bash_profile` or `~/.profile` has been
 * read. The process inherits a minimal PATH from `launchd` or the desktop session — typically
 * `/usr/bin:/bin:/usr/sbin:/sbin` — and every version manager puts its shims somewhere else.
 *
 * So `node` resolves to the system one or to nothing at all, and the agent's first `run_command`
 * fails with "node: command not found" on a machine where the user's terminal runs it fine. The
 * same goes for `nvm`, `pyenv`, `rbenv`, `asdf`, Homebrew on Apple silicon (`/opt/homebrew/bin`),
 * Cargo, Go, and anything installed with `pipx`. Launching the same binary from a terminal works,
 * which makes this maddening to diagnose from a bug report.
 *
 * The fix is to ask the user's login shell what PATH it ends up with and adopt it. No `electron`
 * import, and the spawn is injected, so the parsing and merging are unit-testable.
 */

/**
 * Wraps the value so shell startup noise can be cut away.
 *
 * An interactive login shell prints things: a Powerlevel10k banner, `nvm` version notices, an
 * motd, a "your shell is out of date" nag. Reading stdout whole would make all of that part of
 * PATH. Unlikely to collide with real output, and checked for rather than assumed — see
 * {@link extractPath}.
 */
export const DELIMITER = '__MITRAM_PATH_8f3a__';

/**
 * The command the login shell runs.
 *
 * `printf` rather than `echo`: `echo` is a builtin whose handling of backslashes and leading `-`
 * differs between shells, and a PATH entry can contain either.
 */
export function pathCommand(): string {
  return `printf '%s' '${DELIMITER}'; printf '%s' "$PATH"; printf '%s' '${DELIMITER}'`;
}

/**
 * The shell flags.
 *
 * All three are needed, and dropping any one silently loses PATH entries:
 *
 *   -l  login shell, which reads `~/.zprofile` and `~/.bash_profile`, where Homebrew's
 *       `shellenv` and most installers write.
 *   -i  interactive, which reads `~/.zshrc` and `~/.bashrc`, where `nvm` and `pyenv init` go.
 *       This is the one that is easy to leave out, and without it a machine using nvm resolves
 *       no `node` at all.
 *   -c  run the command and exit.
 */
export function shellArgs(): string[] {
  return ['-ilc', pathCommand()];
}

/**
 * Whether it is worth asking the shell at all.
 *
 * Skipped on Windows, which has no login shell in this sense and whose PATH is inherited intact
 * from the registry. Skipped when the environment already looks like a terminal's, because then
 * the rc files have run and spawning a shell would cost a few hundred milliseconds of startup to
 * learn what the process already knows.
 *
 * `TERM` is the signal: a terminal sets it, `launchd` and the desktop session do not. A GUI
 * launch that somehow has `TERM` set loses nothing — its PATH is already a terminal's.
 */
export function shouldResolve(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): boolean {
  if (platform === 'win32') return false;
  if (env.TERM !== undefined && env.TERM !== 'dumb') return false;
  return true;
}

/**
 * The PATH from the shell's output, or undefined if it is not in there.
 *
 * Both delimiters must be present. Anything before the first is startup noise; anything after the
 * second is noise printed on exit. If the shell failed before `printf` ran, or printed a partial
 * line, there is no second delimiter and this returns undefined rather than a half-PATH —
 * adopting which would be worse than keeping the one the process already has.
 */
export function extractPath(stdout: string): string | undefined {
  const start = stdout.indexOf(DELIMITER);
  if (start === -1) return undefined;
  const from = start + DELIMITER.length;
  const end = stdout.indexOf(DELIMITER, from);
  if (end === -1) return undefined;
  const value = stdout.slice(from, end).trim();
  return value.length > 0 ? value : undefined;
}

/**
 * The shell's PATH, with anything the process already had that the shell did not mention.
 *
 * Not a straight replacement. Electron and the OS can put entries in that no shell rc knows
 * about — a Snap or Flatpak wrapper's directory, an AppImage mount point — and dropping those
 * breaks the app itself rather than the agent. The shell's entries come first so a version
 * manager's shims win over a system binary of the same name, which is the whole point.
 *
 * Duplicates are removed, keeping the earliest occurrence, so the result stays the length a PATH
 * should be rather than growing on every merge.
 */
export function mergePath(resolved: string, existing: string | undefined, separator = ':'): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of [...resolved.split(separator), ...(existing ?? '').split(separator)]) {
    // Empty segments mean "the current directory" to most shells, which is not something to carry
    // into a PATH the agent runs commands with.
    if (entry === '' || seen.has(entry)) continue;
    seen.add(entry);
    out.push(entry);
  }
  return out.join(separator);
}

/** Runs the shell. Injected so a test never spawns one. */
export type RunShell = (shell: string, args: string[]) => Promise<string>;

const spawnShell: RunShell = (shell, args) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      shell,
      args,
      {
        /*
         * A hard limit, because an interactive login shell can hang for ever.
         *
         * An rc file that waits for input — `read -p`, an ssh-agent passphrase prompt, a
         * misconfigured `compinit` — has nothing to read from here, and without a timeout the
         * app would sit with no window while it waited. Five seconds is far more than a shell
         * needs and short enough that a user on a slow rc file still gets a window.
         */
        timeout: 5_000,
        // 1 MB. A shell that prints more than this before its PATH is not one to trust anyway.
        maxBuffer: 1024 * 1024,
        // Text, not a Buffer, because `extractPath` works on a string.
        encoding: 'utf8',
      },
      (error: Error | null, stdout: string) => {
        // Resolved with whatever was printed, even on a non-zero exit: an rc file that fails
        // partway through has usually still set PATH, and `extractPath` decides whether what
        // arrived is usable. The delimiters are what make that safe.
        if (error && !stdout) reject(error);
        else resolve(stdout);
      },
    );

    /*
     * Close stdin at once.
     *
     * `execFile` gives the child a pipe and leaves it open, so an rc file that reads from stdin
     * waits for input that can never come and the shell only dies on the timeout above — five
     * seconds of a blank screen at every launch. With stdin closed the read returns EOF and the
     * shell carries on immediately. (`stdio: 'ignore'` would say this more directly, but
     * `execFile` does not take it: it needs the pipes it reads the output from.)
     */
    child.stdin?.end();
  });

/**
 * The PATH to run the agent's commands with, or undefined to keep the one the process has.
 *
 * Never throws. Every failure here — no shell, a shell that hangs, an rc file that errors — ends
 * with the process keeping its own PATH, which is the state this app was in before this function
 * existed. Blocking startup on it would trade a degraded app for no app at all.
 */
export async function loginShellPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  run: RunShell = spawnShell,
): Promise<string | undefined> {
  if (!shouldResolve(platform, env)) return undefined;

  // `SHELL` is what the user's account is configured with. `/bin/sh` is not a fallback worth
  // having: it reads none of the files this exists to read, so there is nothing to learn from it.
  const shell = env.SHELL;
  if (!shell) return undefined;

  try {
    const resolved = extractPath(await run(shell, shellArgs()));
    if (!resolved) return undefined;
    const merged = mergePath(resolved, env.PATH);
    // No change is reported as none, so a caller can log that it did something only when it did.
    return merged === env.PATH ? undefined : merged;
  } catch {
    return undefined;
  }
}
