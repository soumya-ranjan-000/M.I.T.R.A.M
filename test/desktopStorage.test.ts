import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createKeyValuePort, createPathsPort, ensureStorageDirs, projectKey } from '../packages/desktop/src/ports/storage';

/**
 * Disk-backed storage for the desktop host.
 *
 * This module is importable — it takes the user-data directory as an argument rather than asking
 * `electron` for it — so these are real tests against real files in a temporary directory, not
 * assertions about source text. That is the whole reason it is shaped that way: the decisions
 * here are about *which folder a project's history lands in*, and getting one wrong mixes two
 * projects together silently, which no type checker would catch.
 */

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mitram-storage-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('naming a project folder', () => {
  it('gives two projects with the same basename different folders', () => {
    // The failure this prevents is the quiet one: `~/work/api` and `~/side/api` sharing a bucket
    // means chats and approvals from one project appear in the other.
    const a = join(dir, 'work', 'api');
    const b = join(dir, 'side', 'api');
    mkdirSync(a, { recursive: true });
    mkdirSync(b, { recursive: true });

    expect(projectKey(a)).not.toBe(projectKey(b));
    // Both still readable, so a human can tell what is in the storage directory.
    expect(projectKey(a)).toMatch(/^api-[0-9a-f]{16}$/);
  });

  it('is stable across calls, so history is found again tomorrow', () => {
    expect(projectKey(join(dir, 'repo'))).toBe(projectKey(join(dir, 'repo')));
  });

  it('ignores a trailing slash and a redundant segment', () => {
    const base = join(dir, 'repo');
    mkdirSync(base, { recursive: true });
    expect(projectKey(`${base}/`)).toBe(projectKey(base));
    expect(projectKey(join(base, 'sub', '..'))).toBe(projectKey(base));
  });

  it('treats a symlinked checkout as the same project', () => {
    // Opening the same working tree by two routes must not split its history in two.
    const real = join(dir, 'real-repo');
    const link = join(dir, 'linked-repo');
    mkdirSync(real, { recursive: true });
    symlinkSync(real, link, 'dir');

    expect(projectKey(link)).toBe(projectKey(real));
  });

  it('still names a folder that does not exist', () => {
    // `realpath` throws for a missing path. An absolute path is a perfectly good key, so this
    // must not be fatal — a project can be opened before it is created.
    expect(() => projectKey(join(dir, 'not-created-yet'))).not.toThrow();
    expect(projectKey(join(dir, 'not-created-yet'))).toMatch(/^not-created-yet-[0-9a-f]{16}$/);
  });

  it('produces a name that is legal on every platform', () => {
    /*
     * This replaced a test that could never have failed. It fed `join(dir, '..')` to `projectKey`
     * and asserted the result contained no separator — but `join` collapses `..` before the
     * function is ever called, so it was asserting that a normal folder name looks like a normal
     * folder name. The mutation check found it: removing the sanitising entirely left it green.
     *
     * Escaping the storage root is not the real risk, because nothing can: the basename comes
     * from splitting on separators, so it cannot contain one, and `resolve` has already
     * collapsed `..`. The risk is a name that is *illegal* — `v2:final` and `what?` are fine on
     * Linux and cannot be created on Windows — or hidden by a leading dot.
     */
    for (const name of ['v2:final', 'what?', 'a*b', 'quote"d', 'sp ace', '.hidden']) {
      const key = projectKey(join(dir, name));
      expect(key, name).not.toMatch(/[<>:"/\\|?*\s]/);
      expect(key, name).not.toMatch(/^[.-]/);
      expect(key, name).toMatch(/-[0-9a-f]{16}$/);
    }
  });

  it('treats two spellings of one Windows path as the same project', () => {
    /*
     * A branch that is dead on the machine running this suite, which is exactly the kind that
     * rots unnoticed — the mutation that deleted the case-folding passed every other test here.
     * `projectKey` takes the platform as an argument so the rule can be checked from Linux.
     */
    expect(projectKey('C:\\Work\\Api', 'win32')).toBe(projectKey('c:\\work\\api', 'win32'));
    // And the folding is specific to Windows: case-sensitive volumes exist elsewhere, where two
    // differently-cased paths really are two directories.
    expect(projectKey('/Work/Api', 'linux')).not.toBe(projectKey('/work/api', 'linux'));
  });

  it('always ends in a hash, so it can never collide with the no-folder bucket', () => {
    // `projectStorageDir` uses the literal name `no-workspace` when nothing is open; a project
    // folder actually called "no-workspace" must not land in it.
    const key = projectKey(join(dir, 'no-workspace'));
    expect(key).not.toBe('no-workspace');
    expect(key).toMatch(/-[0-9a-f]{16}$/);
  });
});

describe('where things are kept', () => {
  it('separates project storage from global storage', () => {
    const paths = createPathsPort({ userDataDir: dir, projectRoot: join(dir, 'repo') });
    expect(paths.projectStorageDir()).not.toBe(paths.globalStorageDir());
    expect(paths.projectStorageDir().startsWith(dir)).toBe(true);
  });

  it('still has somewhere writable with no folder open', () => {
    // The interface requires this: a host with no project open still returns somewhere writable.
    const paths = createPathsPort({ userDataDir: dir });
    expect(paths.workspaceRoot()).toBeUndefined();
    expect(paths.projectStorageDir()).toBe(join(dir, 'projects', 'no-workspace'));
  });

  it('reports the open folder as the workspace root', () => {
    const root = join(dir, 'repo');
    expect(createPathsPort({ userDataDir: dir, projectRoot: root }).workspaceRoot()).toBe(root);
  });

  it('creates both directories, so a caller can write immediately', () => {
    const paths = createPathsPort({ userDataDir: dir, projectRoot: join(dir, 'repo') });
    ensureStorageDirs(paths);
    expect(readdirSync(join(dir, 'projects'))).toHaveLength(1);
    expect(() => readdirSync(paths.globalStorageDir())).not.toThrow();
  });
});

describe('persisted values', () => {
  const file = () => join(dir, 'state.json');

  it('answers a get before the write has reached disk', async () => {
    // `get` is synchronous in the interface and `set` is not, so a read straight after a write
    // must come from memory or it would miss its own value.
    const kv = createKeyValuePort(file());
    const write = kv.set('model', 'claude-sonnet-4-6');
    expect(kv.get('model')).toBe('claude-sonnet-4-6');
    await write;
  });

  it('survives a restart', async () => {
    const kv = createKeyValuePort(file());
    await kv.set('approved', ['npm test *']);
    expect(createKeyValuePort(file()).get('approved')).toEqual(['npm test *']);
  });

  it('deletes on undefined, as the interface says', async () => {
    const kv = createKeyValuePort(file());
    await kv.set('model', 'opus');
    await kv.set('model', undefined);

    expect(kv.get('model')).toBeUndefined();
    // Gone from the file, not merely absent from memory, or a restart would resurrect it.
    expect(JSON.parse(readFileSync(file(), 'utf8'))).not.toHaveProperty('model');
  });

  it('starts empty on first run rather than throwing', () => {
    expect(createKeyValuePort(join(dir, 'does-not-exist.json')).get('anything')).toBeUndefined();
  });

  it('keeps a corrupt file instead of overwriting it', async () => {
    // These files hold approvals a user granted by hand. Recovering from a half-written file by
    // destroying it would be the worse failure, so it is renamed aside.
    writeFileSync(file(), '{ "approved": [ truncated');
    const kv = createKeyValuePort(file());
    expect(kv.get('approved')).toBeUndefined();

    await kv.set('model', 'haiku');
    expect(readdirSync(dir).some((f) => f.includes('.corrupt-'))).toBe(true);
  });

  it('treats JSON that is not an object as empty', () => {
    // A file can legitimately parse to a string, a number or an array, none of which is a store.
    for (const text of ['"hello"', '42', 'null', '[1,2,3]']) {
      writeFileSync(file(), text);
      expect(createKeyValuePort(file()).get('anything'), text).toBeUndefined();
    }
  });

  it('does not let a caller mutate the store by accident', async () => {
    // `get` hands out a copy. Without that, a caller mutating a returned object would change
    // what is held here with no `set` at all, and memory and disk would silently disagree.
    const kv = createKeyValuePort(file());
    await kv.set('rules', { allow: ['npm test'] });

    (kv.get<{ allow: string[] }>('rules') as { allow: string[] }).allow.push('rm -rf /');

    expect(kv.get<{ allow: string[] }>('rules')?.allow).toEqual(['npm test']);
    expect(JSON.parse(readFileSync(file(), 'utf8')).rules.allow).toEqual(['npm test']);
  });

  it('never has two writes of the same file in flight at once', async () => {
    /*
     * This replaced a test that could not fail. It did `Promise.all([set, set, set])` and checked
     * the resulting file had all three keys — but every `set` runs synchronously before any write
     * begins, so memory already held all three and whichever snapshot landed last was complete,
     * queue or no queue. Removing the queue left it green.
     *
     * Catching it needs control over *when* a write finishes, which is what the injected writer
     * is for. Each write is held open until released, so overlapping is observable rather than
     * inferred.
     */
    const releases: (() => void)[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const kv = createKeyValuePort(file(), () => {
      maxInFlight = Math.max(maxInFlight, ++inFlight);
      return new Promise<void>((resolve) => {
        releases.push(() => {
          inFlight--;
          resolve();
        });
      });
    });

    const all = Promise.all([kv.set('a', 1), kv.set('b', 2), kv.set('c', 3)]);

    /*
     * A macrotask, not `await Promise.resolve()`. One microtask tick is not enough for the queue
     * to start the next write — resolving a promise with a promise costs several — so the first
     * attempt found `releases` empty, released nothing, and deadlocked until the timeout. A
     * `setTimeout` drains every pending microtask first, so exactly one write has begun.
     */
    const drain = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

    for (let i = 0; i < 3; i++) {
      await drain();
      releases.shift()?.();
    }
    await all;

    expect(maxInFlight, 'two renames of one file can interleave, and the loser wins').toBe(1);
  });

  it('writes a snapshot that is current when the write runs, not when it was queued', async () => {
    // A queued write must not persist a stale picture: by the time it runs, later `set` calls
    // have already updated memory, and the file should reflect them.
    const kv = createKeyValuePort(file());
    await Promise.all([kv.set('a', 1), kv.set('b', 2), kv.set('c', 3)]);

    expect(JSON.parse(readFileSync(file(), 'utf8'))).toEqual({ a: 1, b: 2, c: 3 });
  });

  it('leaves no temporary files behind', async () => {
    const kv = createKeyValuePort(file());
    await Promise.all([kv.set('a', 1), kv.set('b', 2)]);
    expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('creates the directory it was pointed at', async () => {
    // The ports hand out paths that may not exist yet; a write must not fail because of that.
    const kv = createKeyValuePort(join(dir, 'projects', 'repo-abc', 'state.json'));
    await kv.set('model', 'sonnet');
    expect(JSON.parse(readFileSync(join(dir, 'projects', 'repo-abc', 'state.json'), 'utf8'))).toEqual({ model: 'sonnet' });
  });
});
