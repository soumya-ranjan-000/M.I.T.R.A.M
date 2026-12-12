import { build } from 'esbuild';

/**
 * Bundles the main and preload processes, the same way `esbuild.js` bundles the extension.
 *
 * `tsc` alone cannot do this job. Both entry points import from `@mitram/core`, which lives
 * outside this package, and a plain compile either refuses (`rootDir` must contain every source
 * file) or emits `require('@mitram/core/protocol')` into `dist/main.js` — a path that resolves to
 * a TypeScript file, which Electron cannot load. Bundling resolves those imports at build time
 * and emits plain JavaScript with no dependency on the repository layout.
 *
 * Right now the core imports happen to be type-only and would erase to nothing. That changes the
 * moment the agent is wired in, so the build is set up for where this is going rather than for
 * the one state in which the simpler thing would have worked.
 */
const common = {
  bundle: true,
  format: 'cjs',
  platform: 'node',
  // Electron 34 ships Node 20.
  target: 'node20',
  // Provided by the runtime; bundling it would produce a second, broken copy.
  external: ['electron'],
  // Honours the "@mitram/core/*" paths from tsconfig.base.json.
  tsconfig: 'tsconfig.json',
  sourcemap: true,
  logLevel: 'info',
};

await Promise.all([
  build({ ...common, entryPoints: ['src/main.ts'], outfile: 'dist/main.js' }),
  // The preload runs in a sandboxed renderer, so it must be a self-contained script.
  build({ ...common, entryPoints: ['src/preload.ts'], outfile: 'dist/preload.js' }),
]);
