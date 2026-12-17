import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { USER_ONLY_SETTINGS } from '../packages/core/storage/userOnlySettings';

/**
 * The list a host without a manifest enforces, against the manifest the VS Code host enforces.
 *
 * Both exist because the extension relies on `"scope": "application"` and the desktop app cannot.
 * If a setting gains that scope in `package.json` and not here, the extension is protected and the
 * desktop app is not, and nothing else would notice.
 */

const manifest = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')) as {
  contributes: { configuration: { properties: Record<string, { scope?: string }> } };
};

const applicationScoped = Object.entries(manifest.contributes.configuration.properties)
  .filter(([, definition]) => definition.scope === 'application')
  .map(([key]) => key.replace(/^mitram\./, ''))
  .sort();

describe('user-only settings', () => {
  it('are exactly the settings the manifest declares application-scoped', () => {
    expect([...USER_ONLY_SETTINGS].sort()).toEqual(applicationScoped);
  });

  it('is not empty, so the comparison above cannot pass by both sides being empty', () => {
    expect(applicationScoped.length).toBeGreaterThan(0);
  });
});
