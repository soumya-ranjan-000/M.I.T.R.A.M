import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSecretsPort, EncryptionUnavailable, type Crypto } from '../packages/desktop/src/ports/secrets';

/**
 * API keys on the desktop host.
 *
 * The crypto is injected, so these are real tests of the real file handling against a fake
 * keychain — including the case that matters most and that a running app cannot easily be put
 * into: an OS with no usable keychain at all.
 */

let dir: string;
const file = () => join(dir, 'secrets.json');

/** A stand-in for `safeStorage`. Reversible, obviously not secret, and that is the point. */
function fakeCrypto(available = true): Crypto {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (text) => Buffer.from(`enc:${text}`, 'utf8'),
    decryptString: (buffer) => {
      const text = buffer.toString('utf8');
      if (!text.startsWith('enc:')) throw new Error('not ciphertext from this keychain');
      return text.slice(4);
    },
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mitram-secrets-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('storing a key', () => {
  it('round-trips a value', async () => {
    const secrets = createSecretsPort(file(), fakeCrypto());
    await secrets.store('mitram.apiKey', 'sk-abc123');

    expect(await secrets.get('mitram.apiKey')).toBe('sk-abc123');
  });

  it('survives a restart', async () => {
    const secrets = createSecretsPort(file(), fakeCrypto());
    await secrets.store('mitram.apiKey', 'sk-abc123');

    expect(await createSecretsPort(file(), fakeCrypto()).get('mitram.apiKey')).toBe('sk-abc123');
  });

  it('never writes the value in the clear', async () => {
    // The whole reason this port exists rather than reusing the key-value store.
    const secrets = createSecretsPort(file(), fakeCrypto());
    await secrets.store('mitram.apiKey', 'sk-super-secret');

    expect(readFileSync(file(), 'utf8')).not.toContain('sk-super-secret');
  });

  it('forgets a deleted key, on disk as well as in memory', async () => {
    const secrets = createSecretsPort(file(), fakeCrypto());
    await secrets.store('mitram.apiKey', 'sk-abc123');
    await secrets.delete('mitram.apiKey');

    expect(await secrets.get('mitram.apiKey')).toBeUndefined();
    expect(JSON.parse(readFileSync(file(), 'utf8'))).not.toHaveProperty('mitram.apiKey');
  });

  it('answers undefined for a key that was never stored', async () => {
    expect(await createSecretsPort(file(), fakeCrypto()).get('mitram.apiKey')).toBeUndefined();
  });
});

describe('when the OS cannot encrypt', () => {
  it('refuses to store rather than falling back to plaintext', async () => {
    /*
     * The failure that matters. On Linux this is a real configuration — no Secret Service, no
     * kwallet — and the tempting fallback is to write the value anyway so the feature "works".
     * That would put API keys where anything on the machine can read them, which is worse than
     * not storing them at all, and worse than saying so.
     */
    const secrets = createSecretsPort(file(), fakeCrypto(false));

    await expect(secrets.store('mitram.apiKey', 'sk-abc123')).rejects.toBeInstanceOf(EncryptionUnavailable);
  });

  it('writes nothing at all when it refuses', async () => {
    // A rejected promise is no use if the value landed on disk first.
    const secrets = createSecretsPort(file(), fakeCrypto(false));
    await secrets.store('mitram.apiKey', 'sk-abc123').catch(() => {});

    expect(existsSync(file()), 'the store should not have been created').toBe(false);
  });

  it('checks on every write, so a keychain that starts late is still used', async () => {
    // Caching the answer at construction would mean an app started before the desktop session
    // was ready could never store a secret until it was restarted.
    let available = false;
    const crypto: Crypto = { ...fakeCrypto(), isEncryptionAvailable: () => available };
    const secrets = createSecretsPort(file(), crypto);

    await secrets.store('mitram.apiKey', 'first').catch(() => {});
    available = true;
    await secrets.store('mitram.apiKey', 'second');

    expect(await secrets.get('mitram.apiKey')).toBe('second');
  });
});

describe('when a stored value cannot be read back', () => {
  it('answers undefined rather than throwing', async () => {
    /*
     * A restored backup, or a different user account: the file is intact but this machine's
     * keychain cannot decrypt it. That is not a crash — it is a key the user has to enter again,
     * and `undefined` is exactly what prompts for one.
     */
    writeFileSync(file(), JSON.stringify({ 'mitram.apiKey': Buffer.from('from-another-machine').toString('base64') }));

    expect(await createSecretsPort(file(), fakeCrypto()).get('mitram.apiKey')).toBeUndefined();
  });

  it('keeps the other keys usable', async () => {
    // Values are encrypted one at a time so a bad entry costs one secret, not all of them.
    const good = Buffer.from('enc:still-fine', 'utf8').toString('base64');
    writeFileSync(file(), JSON.stringify({ broken: 'bm90LWNpcGhlcnRleHQ=', good }));

    const secrets = createSecretsPort(file(), fakeCrypto());
    expect(await secrets.get('broken')).toBeUndefined();
    expect(await secrets.get('good')).toBe('still-fine');
  });

  it('starts empty on a corrupt file rather than throwing at construction', () => {
    writeFileSync(file(), '{ truncated');
    expect(() => createSecretsPort(file(), fakeCrypto())).not.toThrow();
  });

  it('does not carry entries that are not strings back to disk', async () => {
    /*
     * The first version of this test only checked that such a key reads as `undefined`, and that
     * passed with the filter removed — the `catch` in `get` swallows the error either way, so
     * the test could not see the difference. The filter's observable effect is on *writing*:
     * without it, junk in the file is held in memory and written back out by the next `store`,
     * so a malformed entry outlives every chance to be rid of it.
     */
    writeFileSync(file(), JSON.stringify({ junk: 42, alsoJunk: { nested: true } }));

    const secrets = createSecretsPort(file(), fakeCrypto());
    expect(await secrets.get('junk')).toBeUndefined();

    await secrets.store('mitram.apiKey', 'sk-abc');

    const onDisk = JSON.parse(readFileSync(file(), 'utf8'));
    expect(Object.keys(onDisk)).toEqual(['mitram.apiKey']);
  });
});

describe('writing the store', () => {
  it('does not lose a key when writes overlap', async () => {
    const secrets = createSecretsPort(file(), fakeCrypto());
    await Promise.all([secrets.store('a', '1'), secrets.store('b', '2'), secrets.store('c', '3')]);

    expect(Object.keys(JSON.parse(readFileSync(file(), 'utf8'))).sort()).toEqual(['a', 'b', 'c']);
  });

  it('leaves no temporary files behind', async () => {
    const secrets = createSecretsPort(file(), fakeCrypto());
    await Promise.all([secrets.store('a', '1'), secrets.store('b', '2')]);

    expect(readFileSync(file(), 'utf8')).toBeTruthy();
    expect(existsSync(`${file()}.${process.pid}.tmp`)).toBe(false);
  });

  it('creates the directory it was pointed at', async () => {
    const nested = join(dir, 'global', 'secrets.json');
    await createSecretsPort(nested, fakeCrypto()).store('mitram.apiKey', 'sk-abc');

    expect(existsSync(nested)).toBe(true);
  });
});
