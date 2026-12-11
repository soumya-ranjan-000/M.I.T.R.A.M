import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claimProfile, isPlaywrightMcp, needsOwnProfile } from '@mitram/core/mcp/browserProfile';

describe('isPlaywrightMcp', () => {
  it('recognises the ways the server is started', () => {
    expect(isPlaywrightMcp({ command: 'npx', args: ['-y', '@playwright/mcp@latest'] })).toBe(true);
    expect(isPlaywrightMcp({ command: 'npx', args: ['@playwright/mcp'] })).toBe(true);
    expect(isPlaywrightMcp({ command: 'npx.cmd', args: ['-y', '@playwright/mcp@0.0.86'] })).toBe(true);
    expect(isPlaywrightMcp({ command: 'node', args: ['C:\\x\\node_modules\\@playwright\\mcp\\cli.js'] })).toBe(true);
    expect(isPlaywrightMcp({ command: '/usr/local/bin/mcp-server-playwright' })).toBe(true);
  });

  it('leaves other servers alone', () => {
    expect(isPlaywrightMcp({ command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] })).toBe(false);
    expect(isPlaywrightMcp({ command: 'npx', args: ['-y', '@playwright/mcp-extra'] })).toBe(false);
  });
});

describe('needsOwnProfile', () => {
  const base = { command: 'npx', args: ['-y', '@playwright/mcp@latest'] };

  it('gives a profile to a plain Playwright server', () => {
    expect(needsOwnProfile(base)).toBe(true);
  });

  it('respects a profile choice the user already made', () => {
    for (const extra of [['--isolated'], ['--user-data-dir', '/p'], ['--user-data-dir=/p'], ['--cdp-endpoint', 'http://x'], ['--extension'], ['--config', 'c.json']]) {
      expect(needsOwnProfile({ ...base, args: [...base.args, ...extra] })).toBe(false);
    }
    expect(needsOwnProfile({ ...base, env: { PLAYWRIGHT_MCP_ISOLATED: 'true' } })).toBe(false);
    expect(needsOwnProfile({ ...base, env: { PLAYWRIGHT_MCP_USER_DATA_DIR: '/p' } })).toBe(false);
  });

  it('ignores unrelated flags and env', () => {
    expect(needsOwnProfile({ ...base, args: [...base.args, '--viewport-size', '1280x720'], env: { PLAYWRIGHT_MCP_HEADLESS: 'false' } })).toBe(true);
  });
});

describe('claimProfile', () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'mitram-profiles-'));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('gives two servers in one window different profiles', () => {
    const a = claimProfile(root)!;
    const b = claimProfile(root)!;
    expect(a.dir).toBe(path.join(root, 'profile-0'));
    expect(b.dir).toBe(path.join(root, 'profile-1'));
    a.release();
    b.release();
  });

  it('skips a slot another live window holds', () => {
    // Our parent process stands in for another VS Code window: alive, and not us.
    fs.writeFileSync(path.join(root, 'profile-0.lock'), String(process.ppid));
    const claim = claimProfile(root)!;
    expect(claim.dir).toBe(path.join(root, 'profile-1'));
    claim.release();
    expect(fs.readFileSync(path.join(root, 'profile-0.lock'), 'utf8')).toBe(String(process.ppid));
  });

  it('takes over a slot whose window is gone, so the first window keeps its sign-ins', () => {
    fs.writeFileSync(path.join(root, 'profile-0.lock'), '2147483646');
    const claim = claimProfile(root)!;
    expect(claim.dir).toBe(path.join(root, 'profile-0'));
    expect(fs.readFileSync(path.join(root, 'profile-0.lock'), 'utf8')).toBe(String(process.pid));
    claim.release();
  });

  it('frees the slot on release, for the next server', () => {
    const a = claimProfile(root)!;
    a.release();
    expect(fs.existsSync(path.join(root, 'profile-0.lock'))).toBe(false);
    const b = claimProfile(root)!;
    expect(b.dir).toBe(a.dir);
    b.release();
  });

  it.skipIf(process.platform === 'win32')('skips a profile a Chromium is still running on', () => {
    fs.mkdirSync(path.join(root, 'profile-0'));
    fs.symlinkSync(`host-${process.ppid}`, path.join(root, 'profile-0', 'SingletonLock'));
    const claim = claimProfile(root)!;
    expect(claim.dir).toBe(path.join(root, 'profile-1'));
    expect(fs.existsSync(path.join(root, 'profile-0.lock'))).toBe(false);
    claim.release();
  });
});
