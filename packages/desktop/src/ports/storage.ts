import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { KeyValuePort, PathsPort } from '@mitram/core/ports';

/**
 * Where the desktop app keeps things, and the small persisted values it keeps there.
 *
 * Nothing here imports `electron`. The caller passes the user-data directory in, which is what
 * lets the test runner load this module at all — outside the Electron runtime `require('electron')`
 * hands back the path of a binary rather than the API. The same reason `safety.ts` and `menu.ts`
 * are shaped this way, and it matters more here: the decisions below are about *which folder a
 * project's history lands in*, and getting one wrong silently mixes two projects together.
 */

/** Characters allowed in the readable half of a project folder name. */
const UNSAFE = /[^A-Za-z0-9._-]+/g;

/**
 * A stable, collision-free folder name for a project path.
 *
 * Two halves, for two different jobs. The hash guarantees uniqueness: it is taken over the
 * canonical path, so `~/work/api` and `~/side/api` cannot land in the same folder however alike
 * their names are. The basename is there purely so a human looking in the storage directory can
 * tell which folder is which.
 *
 * The basename is sanitised for a narrower reason than it first appears. It cannot contain a
 * separator — it is produced by splitting on one — and it can never be `..`, because `resolve`
 * has already collapsed that into a real path. So this is not what stops an escape from the
 * storage root; nothing can escape it. What sanitising does is keep the name *legal*: a project
 * directory called `v2:final` or `what?` is fine on Linux and cannot be created on Windows, and
 * a leading dot would hide the folder from anyone looking for it.
 */
export function projectKey(projectRoot: string, platform: NodeJS.Platform = process.platform): string {
  const canonical = canonicalise(projectRoot, platform);
  const hash = createHash('sha256').update(canonical).digest('hex').slice(0, 16);
  // `resolve` has already stripped any trailing slash, so this is never empty for a real path.
  const readable = (canonical.split(/[\\/]/).pop() ?? '').replace(UNSAFE, '-').replace(/^[-.]+|[-.]+$/g, '');
  return readable ? `${readable}-${hash}` : hash;
}

/**
 * The path used for hashing: absolute, symlinks resolved, and case-folded on Windows.
 *
 * `realpathSync` is what stops the same project being treated as two. A checkout reached through
 * a symlink is the same working tree, so opening it by either route must find the same chat
 * history. It throws when the path does not exist yet, which is not an error worth failing on —
 * an absolute path is still a perfectly good key — so the resolved path is the fallback.
 *
 * `platform` is a parameter rather than a direct read of `process.platform` so that the Windows
 * rule below can be tested from Linux. It is a branch that is dead on the machine that runs the
 * suite, which is precisely the kind that rots unnoticed.
 */
function canonicalise(projectRoot: string, platform: NodeJS.Platform): string {
  const absolute = resolve(projectRoot);
  let real = absolute;
  try {
    real = realpathSync(absolute);
  } catch {
    // Does not exist, or is unreadable. `absolute` is still stable and unique.
  }
  // Windows paths are case-insensitive: `C:\Work\Api` and `c:\work\api` are one folder, and
  // hashing them separately would split a project's history in two. macOS is usually
  // case-insensitive too, but `realpathSync` there returns the directory's real casing, so the
  // two spellings already converge without folding — and folding would be wrong on the
  // case-sensitive volumes macOS also supports.
  return platform === 'win32' ? real.toLowerCase() : real;
}

interface PathsOptions {
  /** Electron's `app.getPath('userData')`. Passed in so this module stays loadable in a test. */
  userDataDir: string;
  /** The open project, or undefined when no folder is open. */
  projectRoot?: string;
}

export function createPathsPort({ userDataDir, projectRoot }: PathsOptions): PathsPort {
  return {
    /**
     * Storage for the open project, keyed by its real path.
     *
     * With no folder open everything shares one bucket, named as the extension names it. That is
     * deliberate: a user who works in both hosts should find the same chats in the same place,
     * and `no-workspace` is a name no `projectKey` can produce, since every key ends in a hash.
     */
    projectStorageDir: () => join(userDataDir, 'projects', projectRoot ? projectKey(projectRoot) : 'no-workspace'),
    globalStorageDir: () => join(userDataDir, 'global'),
    workspaceRoot: () => projectRoot,
  };
}

/**
 * How a snapshot reaches the disk. Injected only so a test can control *when* a write completes.
 *
 * Without this seam the queueing below cannot be tested at all: `Promise.all([set, set, set])`
 * runs every `set` synchronously before any write begins, so memory already holds the final
 * state and the last snapshot to land is complete whether or not the writes were serialised.
 * A test that drives this with deferred promises can interleave them on purpose.
 */
export type Writer = (file: string, data: unknown, counter: number) => Promise<void>;

/**
 * A `KeyValuePort` backed by one JSON file.
 *
 * The whole file is read once, synchronously, at construction, and held in memory. That is not
 * laziness: `get` is synchronous in the interface, so there is no other way to answer it. The
 * values are small by design — "always allow this command", the chosen model — and the port's
 * own documentation says so.
 */
export function createKeyValuePort(file: string, write: Writer = writeAtomic): KeyValuePort {
  const values = loadSync(file);

  // Writes are chained rather than fired in parallel: two overlapping writes of the same file can
  // interleave their rename, and the loser's snapshot wins. Each write serialises whatever is in
  // memory at the time it runs, so a queued write is never stale.
  let queue: Promise<void> = Promise.resolve();
  let counter = 0;

  return {
    get<T>(key: string): T | undefined {
      const value = values.get(key);
      // Handed out as a copy. A caller that mutates a returned object would otherwise change what
      // is held here without any `set`, so memory and disk would silently disagree.
      return value === undefined ? undefined : (structuredClone(value) as T);
    },

    set(key, value) {
      if (value === undefined) values.delete(key);
      else values.set(key, structuredClone(value));

      // Memory is updated before the write is queued, so a `get` immediately after a `set` sees
      // the new value whether or not the disk has caught up.
      queue = queue.then(() => write(file, Object.fromEntries(values), ++counter));
      return queue;
    },
  };
}

/**
 * Reads the file, treating an unreadable one as empty rather than fatal.
 *
 * A missing file is the ordinary first-run case. A *corrupt* one is not, and it is not thrown
 * away either: it is renamed aside first, because the alternative is the next `set` overwriting
 * whatever was there. These files hold approvals a user granted by hand, and quietly destroying
 * them to recover from a half-written file would be the worse failure.
 */
function loadSync(file: string): Map<string, unknown> {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return new Map();
  }

  try {
    const parsed: unknown = JSON.parse(text);
    // A JSON file can legitimately parse to a string, a number or null, none of which are a store.
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    return new Map(Object.entries(parsed as Record<string, unknown>));
  } catch {
    try {
      renameSync(file, `${file}.corrupt-${Date.now()}`);
    } catch {
      // Nothing better to do: starting empty is still the right behaviour.
    }
    return new Map();
  }
}

/**
 * Writes to a temporary file and renames it over the target.
 *
 * `rename` within a directory is atomic, so a reader sees either the old file or the new one. A
 * plain `writeFile` truncates first, which leaves a window where a crash — or a second window of
 * this app — finds an empty or half-written file. That is exactly the corruption `loadSync` has
 * to recover from, so it is worth not causing.
 */
async function writeAtomic(file: string, data: unknown, counter: number): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  // Same directory as the target: `rename` across filesystems is not atomic, and the temporary
  // directory is frequently a different mount.
  const tmp = `${file}.${process.pid}.${counter}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
  await rename(tmp, file);
}

/** Creates the directories the ports hand out, so a caller can write into them straight away. */
export function ensureStorageDirs(paths: PathsPort): void {
  mkdirSync(paths.projectStorageDir(), { recursive: true });
  mkdirSync(paths.globalStorageDir(), { recursive: true });
}
