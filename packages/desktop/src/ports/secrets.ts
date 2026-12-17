import { mkdir, rename, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { SecretsPort } from '@mitram/core/ports';

/**
 * API keys and OAuth blobs, encrypted by the OS keychain.
 *
 * The crypto is injected rather than imported, so this module loads in the test runner like its
 * neighbours — `electron`'s `safeStorage` is only meaningful inside a running app. More
 * importantly it makes the failure mode testable, and the failure mode is the whole point: when
 * the OS cannot encrypt, this refuses to store anything rather than falling back to plaintext.
 */

/**
 * The part of Electron's `safeStorage` this needs.
 *
 * `encryptString` returns a `Buffer`, which is a `Uint8Array`; typing it as the latter keeps the
 * interface free of Node specifics and lets a test pass a plain array.
 */
export interface Crypto {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Uint8Array;
  decryptString(encrypted: Buffer): string;
}

/**
 * Thrown when the OS has no usable keychain.
 *
 * A named class rather than a bare `Error` so a caller can tell this apart from a disk failure
 * and say something useful. On Linux this means no Secret Service or kwallet is running, which
 * is a real configuration a user can be in — and far better to be told about than to have keys
 * written where anything on the machine can read them.
 */
export class EncryptionUnavailable extends Error {
  constructor() {
    super('The OS keychain is unavailable, so secrets cannot be stored safely.');
    this.name = 'EncryptionUnavailable';
  }
}

/**
 * A `SecretsPort` backed by one JSON file of base64 ciphertext.
 *
 * Each value is encrypted on its own. That costs a keychain round trip per key, and buys the
 * property that a corrupt or truncated entry loses one secret rather than all of them.
 *
 * Nothing enumerates this store — the port says keys are looked up explicitly — so the file is a
 * plain object rather than anything cleverer.
 */
export function createSecretsPort(file: string, crypto: Crypto): SecretsPort {
  // Read once. The file is small, every caller is async anyway, and holding it means a `get`
  // after a `store` cannot miss its own write.
  const values = load(file);

  let queue: Promise<void> = Promise.resolve();
  const persist = (): Promise<void> => {
    // Serialised for the same reason as the key-value store: two overlapping renames of one file
    // can interleave, and the loser's snapshot wins.
    queue = queue.then(() => writeAtomic(file, Object.fromEntries(values)));
    return queue;
  };

  return {
    get(key) {
      const encoded = values.get(key);
      if (encoded === undefined) return Promise.resolve(undefined);

      try {
        return Promise.resolve(crypto.decryptString(Buffer.from(encoded, 'base64')));
      } catch {
        /*
         * Undefined rather than a throw. A secret encrypted under a keychain this machine no
         * longer has — a restored backup, a different user account — is not a bug to crash on;
         * it is a key the user has to enter again, which is exactly what `undefined` prompts.
         */
        return Promise.resolve(undefined);
      }
    },

    store(key, value) {
      // Checked on every write, not cached at construction: a keychain can become available
      // after the app starts, and the answer must not be stale in the direction that loses data.
      if (!crypto.isEncryptionAvailable()) return Promise.reject(new EncryptionUnavailable());

      values.set(key, Buffer.from(crypto.encryptString(value)).toString('base64'));
      return persist();
    },

    delete(key) {
      values.delete(key);
      return persist();
    },
  };
}

/** Missing or unreadable means no secrets yet, which is the ordinary first-run case. */
function load(file: string): Map<string, string> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return new Map();
    return new Map(
      // Anything that is not a base64 string cannot be ciphertext this wrote, so it is dropped
      // rather than carried forward into a decrypt that would only fail later.
      Object.entries(parsed as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
    );
  } catch {
    return new Map();
  }
}

/** Temporary file then rename, so a reader never sees a half-written store. See `storage.ts`. */
async function writeAtomic(file: string, data: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
  await rename(tmp, file);
}
