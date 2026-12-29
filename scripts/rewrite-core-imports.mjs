// One-shot codemod for Phase 10A: repoint imports at the moved core package.
//
// The move map comes from git's own rename detection, not from the filesystem: the old paths
// no longer exist, so they can only be resolved symbolically. Every specifier is resolved to a
// concrete file (moved or not); anything that cannot be resolved is reported, never guessed.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const ALIAS = '@mitram/core';
const CORE = 'packages/core/';

// old repo-relative path -> new repo-relative path, straight from `git mv`.
const moveMap = new Map();
const reverseMap = new Map();
const status = execFileSync('git', ['diff', '--cached', '-M', '--name-status'], { encoding: 'utf8' });
for (const line of status.split('\n')) {
  const parts = line.split('\t');
  if (!parts[0]?.startsWith('R') || parts.length < 3) continue;
  moveMap.set(parts[1], parts[2]);
  reverseMap.set(parts[2], parts[1]);
}

/** Where a file lived before the move, so its relative specifiers resolve as written. */
const originalOf = (rel) => reverseMap.get(rel) ?? rel;

/**
 * Resolve a relative specifier to a repo-relative file, trying the usual extensions.
 * A candidate counts if it moved (it is a move-map key) or if it still exists on disk.
 */
function resolveSpec(fromOriginal, spec) {
  const base = path
    .resolve(path.dirname(path.join(root, fromOriginal)), spec)
    .slice(root.length + 1)
    .split(path.sep)
    .join('/');
  for (const suffix of ['.ts', '.tsx', '/index.ts', '/index.tsx']) {
    const candidate = base + suffix;
    if (moveMap.has(candidate)) return moveMap.get(candidate);
    if (fs.existsSync(path.join(root, candidate))) return candidate;
  }
  return null;
}

/** `packages/core/protocol/index.ts` -> `@mitram/core/protocol` */
function toAlias(dest) {
  let p = dest.slice(CORE.length).replace(/\.tsx?$/, '');
  if (p.endsWith('/index')) p = p.slice(0, -'/index'.length);
  return `${ALIAS}/${p}`;
}

const files = [];
for (const target of process.argv.slice(2)) {
  const abs = path.join(root, target);
  if (!fs.existsSync(abs)) continue;
  if (fs.statSync(abs).isDirectory()) {
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (e.name !== 'node_modules' && e.name !== 'dist') walk(p);
        } else if (/\.(ts|tsx|mts)$/.test(e.name)) files.push(path.relative(root, p).split(path.sep).join('/'));
      }
    };
    walk(abs);
  } else files.push(target);
}

const SPEC = /(from\s*|import\s*\(\s*|require\s*\(\s*)(['"])(\.[^'"]*)\2/g;
let changed = 0;
let rewrites = 0;
const unresolved = [];

for (const file of files) {
  const full = path.join(root, file);
  const before = fs.readFileSync(full, 'utf8');
  const fromOriginal = originalOf(file);
  const insideCore = file.startsWith(CORE);

  const after = before.replace(SPEC, (match, head, quote, spec) => {
    const dest = resolveSpec(fromOriginal, spec);
    if (!dest) {
      unresolved.push(`${file}: ${spec}`);
      return match;
    }
    // Intra-core imports stay relative: the layout inside core was preserved.
    if (insideCore || !dest.startsWith(CORE)) return match;
    rewrites++;
    return `${head}${quote}${toAlias(dest)}${quote}`;
  });

  if (after !== before) {
    fs.writeFileSync(full, after);
    changed++;
  }
}

console.log(`files changed: ${changed}, specifiers rewritten: ${rewrites}`);
if (unresolved.length) {
  console.log(`\nUNRESOLVED (left untouched), ${unresolved.length}:`);
  for (const u of unresolved) console.log('  ' + u);
}
