import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The Phase 10 boundary: packages/core is host-independent and must never reach for an editor.
 *
 * tsconfig cannot enforce this on its own — `types: ["node"]` only governs automatic @types
 * inclusion, so an explicit `import ... from 'vscode'` still resolves through
 * node_modules/@types/vscode. esbuild and vite ignore tsconfig entirely. So the rule is
 * checked here, over the source, which is the one place every tool agrees on.
 */
const CORE = join(__dirname, '..', 'packages', 'core');

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && entry.name !== 'dist') out.push(...sourceFiles(full));
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

/** `from 'x'`, `import('x')` and `require('x')`, ignoring the contents of strings elsewhere. */
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)(['"])([^'"]+)\1/g;

const files = sourceFiles(CORE);

describe('packages/core stays host-independent', () => {
  it('finds the core sources', () => {
    // Guards against the walk silently matching nothing and the suite passing vacuously.
    expect(files.length).toBeGreaterThan(50);
  });

  it('imports nothing from vscode', () => {
    const offenders: string[] = [];
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      for (const [, , specifier] of source.matchAll(SPECIFIER)) {
        if (specifier === 'vscode' || specifier.startsWith('vscode/')) {
          offenders.push(file.slice(CORE.length + 1));
        }
      }
    }
    expect(offenders, 'core must not import vscode; put editor code in a host package').toEqual([]);
  });

  it('imports nothing from a host package or the extension', () => {
    const offenders: string[] = [];
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      for (const [, , specifier] of source.matchAll(SPECIFIER)) {
        // Core owns its own tree, so every relative import must stay inside it, and no
        // import may climb out into src/ (the extension) or packages/ui.
        const escapes = specifier.startsWith('.') && /(^|\/)\.\.\/(src|packages)\//.test(specifier);
        const absolute = specifier.startsWith('@mitram/ui') || specifier.startsWith('electron');
        if (escapes || absolute) offenders.push(`${file.slice(CORE.length + 1)}: ${specifier}`);
      }
    }
    expect(offenders, 'core must not depend on a host').toEqual([]);
  });

  it('keeps the alias one-way: no host imports core by a relative path', () => {
    // Hosts must use "@mitram/core/...", so the package can move without touching them.
    const hostDirs = [join(__dirname, '..', 'src'), join(__dirname, '..', 'packages', 'ui', 'src')];
    const offenders: string[] = [];
    for (const dir of hostDirs) {
      for (const file of sourceFiles(dir)) {
        const source = readFileSync(file, 'utf8');
        for (const [, , specifier] of source.matchAll(SPECIFIER)) {
          if (specifier.includes('packages/core')) offenders.push(`${file}: ${specifier}`);
        }
      }
    }
    expect(offenders, 'import core as @mitram/core/... instead').toEqual([]);
  });
});
