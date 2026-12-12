import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The standalone theme has to cover every variable the stylesheet reads.
 *
 * Inside a webview VS Code injects the `--vscode-*` variables from the user's theme. In a plain
 * browser or an Electron window nothing does, so `standalone.css` supplies them. A variable that
 * is read but never defined resolves to nothing: text turns invisible, borders vanish, and the
 * failure only shows up by looking at the running app in a non-webview host — which is exactly
 * the thing nobody does after adding one colour to a rule.
 *
 * Checked over the source text, because the question is "is this declared", which needs no
 * browser to answer.
 */
const UI = join(__dirname, '..', 'packages', 'ui', 'src');

const styles = readFileSync(join(UI, 'styles.css'), 'utf8');
const standalone = readFileSync(join(UI, 'theme', 'standalone.css'), 'utf8');

/** Every `--vscode-*` the stylesheet reads, whether or not it also gives a fallback. */
function used(css: string): Set<string> {
  return new Set([...css.matchAll(/var\(\s*(--vscode-[a-zA-Z0-9-]+)/g)].map(([, name]) => name));
}

/** Every `--vscode-*` declared inside one block of the theme. */
function declared(css: string): Set<string> {
  return new Set([...css.matchAll(/^\s*(--vscode-[a-zA-Z0-9-]+)\s*:/gm)].map(([, name]) => name));
}

/**
 * The body of a block, by its selector.
 *
 * The base `:root` block is what matters, and "declared *somewhere* in the file" is not the same
 * question: a variable declared only under `body.vscode-high-contrast` is undefined in the normal
 * theme, which is the common case. Asking per block is what makes that visible.
 */
function block(css: string, selector: string): string {
  const start = css.indexOf(`${selector} {`);
  if (start === -1) throw new Error(`no "${selector}" block in standalone.css`);
  const end = css.indexOf('\n}', start);
  return css.slice(start, end);
}

const usedVars = used(styles);
const declaredVars = declared(block(standalone, ':root'));

describe('the standalone theme covers the stylesheet', () => {
  it('finds the variables at all', () => {
    // Guards against a regex that matches nothing making every assertion below vacuous.
    expect(usedVars.size).toBeGreaterThan(60);
    expect(declaredVars.size).toBeGreaterThan(60);
  });

  it('defines every variable the stylesheet reads', () => {
    const missing = [...usedVars].filter((name) => !declaredVars.has(name)).sort();
    expect(missing, 'add these to packages/ui/src/theme/standalone.css, or the app renders without them outside a webview').toEqual([]);
  });

  it('defines nothing the stylesheet does not read', () => {
    // Not fatal, but a variable here that nothing reads is either a typo in one of the two files
    // or a leftover, and both are worth seeing.
    const unused = [...declaredVars].filter((name) => !usedVars.has(name)).sort();
    expect(unused, 'remove these from standalone.css, or check for a typo in the name').toEqual([]);
  });

  it('defines the ones used with no fallback, which are the ones that break hardest', () => {
    // A variable read as `var(--x, something)` degrades to the fallback when undefined. One read
    // as plain `var(--x)` degrades to nothing at all, so these are the ones that must be present.
    const withFallback = new Set([...styles.matchAll(/var\(\s*(--vscode-[a-zA-Z0-9-]+)\s*,/g)].map(([, name]) => name));
    const noFallback = [...usedVars].filter((name) => !withFallback.has(name));

    expect(noFallback.length).toBeGreaterThan(20);
    expect(noFallback.filter((name) => !declaredVars.has(name))).toEqual([]);
  });
});

describe('the theme stays out of the webview', () => {
  it('is not imported by any source file', () => {
    // The webview must keep using VS Code's own variables: the user's theme wins there. The file
    // is emitted as a standalone asset by a plugin in vite.config.ts and linked only by hosts
    // that have no theme of their own. An `import './theme/standalone.css'` anywhere would fold
    // it into index.css — `cssCodeSplit` is false — and override the user's real theme.
    const sources = [
      join(UI, 'main.tsx'),
      join(UI, 'App.tsx'),
      join(UI, 'styles.css'),
    ];
    for (const file of sources) {
      expect(readFileSync(file, 'utf8'), `${file} must not pull in the standalone theme`).not.toContain('standalone.css');
    }
  });

  it('supplies the colours for the high-contrast classes the stylesheet keys off', () => {
    // styles.css drops its dimming for these classes but cannot supply colours for them.
    for (const klass of ['vscode-high-contrast', 'vscode-high-contrast-light']) {
      expect(styles, `styles.css should still key off ${klass}`).toContain(klass);
      expect(standalone, `standalone.css must define colours for ${klass}`).toContain(`body.${klass}`);
    }
  });
});
