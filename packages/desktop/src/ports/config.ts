import { mkdir, rename, writeFile } from 'node:fs/promises';
import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ConfigPort, Disposable } from '@mitram/core/ports';
import { USER_ONLY_SETTINGS } from '@mitram/core/storage/userOnlySettings';

/**
 * Settings, in the two scopes the security model depends on.
 *
 * `user` is a file under this machine's user-data directory, written by its owner. `project` is
 * `.mitram/settings.json` inside the open folder — which means a cloned repository can ship one,
 * and that is precisely the threat `getUser` exists to answer. Anything that decides what may
 * run, or whether approvals apply, reads the user scope and ignores the project entirely.
 *
 * No `electron` import: the two paths are passed in, so this is unit-testable like its
 * neighbours.
 */

/** The project-scoped settings file, relative to the open folder. */
export const PROJECT_SETTINGS = join('.mitram', 'settings.json');

interface ConfigOptions {
  /** `<userData>/global/settings.json`. Written by `update`, and the only scope `getUser` reads. */
  userFile: string;
  /** `<projectRoot>/.mitram/settings.json`. Absent when no folder is open. Never written. */
  projectFile?: string;
}

export function createConfigPort({ userFile, projectFile }: ConfigOptions): ConfigPort {
  const user = watchedFile(userFile);
  const project = projectFile === undefined ? undefined : watchedFile(projectFile);

  const listeners = new Set<() => void>();

  return {
    /**
     * The effective value: project scope wins, as an editor would resolve it — except for the
     * settings in `USER_ONLY_SETTINGS`, which skip the project entirely.
     *
     * Safe for the ordinary settings: a project saying `maxIterations: 20` is expressing a
     * preference about itself. Not safe for the ones that name where an API key is sent or what
     * may run without asking. VS Code enforces that through `"scope": "application"` in its
     * manifest; there is no manifest here, so it is enforced in this method. `settings.ts` reads
     * eight of those eleven through plain `get`, which is why `getUser` alone was not enough.
     */
    get: <T>(key: string, fallback: T): T => {
      const fromProject = USER_ONLY_SETTINGS.has(key) ? undefined : project?.lookup(key);
      if (fromProject !== undefined) return fromProject as T;
      const fromUser = user.lookup(key);
      return fromUser === undefined ? fallback : (fromUser as T);
    },

    /**
     * The user's own value, ignoring anything the project ships.
     *
     * `settings.ts` reads `mcpServers`, `agenticMode` and `autoApproveAll` through here: a
     * repository must never be able to start a process on the machine that cloned it, or switch
     * approvals off by shipping a settings file.
     *
     * Unlike the VS Code host there is no manifest to fall back to, so the default is whatever
     * the call site passes. Every call site passes one.
     */
    getUser: <T>(key: string, fallback: T): T => {
      const value = user.lookup(key);
      return value === undefined ? fallback : (value as T);
    },

    /** Always the user scope: M.I.T.R.A.M never edits a project's own settings file. */
    async update(key, value) {
      const next = { ...user.read() };
      if (value === undefined) delete next[key];
      else next[key] = value;

      await writeAtomic(userFile, next);
      // Invalidated by hand rather than waiting for the next stat: the write we just made may
      // land inside the same filesystem timestamp tick as the read that cached it.
      user.invalidate();
      for (const listener of listeners) listener();
    },

    onChange(listener): Disposable {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
  };
}

/**
 * A JSON file read fresh when it changes, and not otherwise.
 *
 * The VS Code host reads settings on every call, deliberately: `readSettings` depends on seeing
 * a value changed mid-run. Matching that literally would mean reading and parsing two files for
 * every one of the ~30 settings a run consults. A `stat` is the cheap half of that, so the file
 * is re-read only when its size or mtime moves — which still picks up an edit made by hand, on
 * the next read, without the parse.
 */
function watchedFile(file: string) {
  let cached: Record<string, unknown> = {};
  let signature = '';

  const read = (): Record<string, unknown> => {
    let next: string;
    try {
      const stat = statSync(file);
      next = `${stat.mtimeMs}:${stat.size}`;
    } catch {
      // Missing is the ordinary case: neither file has to exist.
      cached = {};
      signature = '';
      return cached;
    }

    if (next === signature) return cached;
    signature = next;

    try {
      const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
      // A settings file that parses to a string or an array is not a settings file. Treated as
      // absent rather than repaired, and never overwritten — a user's hand-edited file with a
      // trailing comma should be fixable by fixing it, not replaced silently.
      cached = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
    } catch {
      cached = {};
    }
    return cached;
  };

  return {
    read,
    invalidate: () => {
      signature = '';
    },
    /**
     * Resolves one key.
     *
     * Both shapes work, because both are things a person plausibly writes by hand:
     * `{"voice.provider": "endpoint"}` and `{"voice": {"provider": "endpoint"}}`. The flat key
     * is checked first, so a file containing both is resolved the way VS Code resolves its own
     * settings files — the literal key wins.
     */
    lookup(key: string): unknown {
      const values = read();
      if (Object.hasOwn(values, key)) return values[key];

      let current: unknown = values;
      for (const segment of key.split('.')) {
        if (current === null || typeof current !== 'object' || Array.isArray(current)) return undefined;
        if (!Object.hasOwn(current as Record<string, unknown>, segment)) return undefined;
        current = (current as Record<string, unknown>)[segment];
      }
      return current;
    },
  };
}

/** Temporary file then rename, so a reader never sees a half-written settings file. */
async function writeAtomic(file: string, data: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
  await rename(tmp, file);
}
