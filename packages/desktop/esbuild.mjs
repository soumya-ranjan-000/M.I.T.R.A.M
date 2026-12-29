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
/** `npm run package` passes this; `npm start` does not. */
const production = process.argv.includes('--production');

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
  /*
   * Maps only for development. A packaged app ships `dist/` whole, and an esbuild source map
   * embeds the full source text — which electron-builder.yml keeps out of the package on
   * purpose. `npm run package` builds with --production.
   */
  sourcemap: !production,
  minify: production,
  logLevel: 'info',
};

// A previous development build leaves its maps behind, and `dist/**` would package them.
if (production) {
  const { rm, readdir } = await import('node:fs/promises');
  for (const name of await readdir('dist').catch(() => [])) if (name.endsWith('.map')) await rm(`dist/${name}`);
}

await Promise.all([
  build({ ...common, entryPoints: ['src/main.ts'], outfile: 'dist/main.js' }),
  // The preload runs in a sandboxed renderer, so it must be a self-contained script.
  build({ ...common, entryPoints: ['src/preload.ts'], outfile: 'dist/preload.js' }),
  /*
   * The prompt window's preload, bundled separately because it is a separate boundary.
   *
   * It could not share `preload.ts`: that one is loaded by the window which renders untrusted
   * Markdown, and exposing the channel that carries a typed API key there would put it within
   * reach of any script running in that page. Two files means the chat renderer has no name for
   * it at all. See the comment at the top of `promptPreload.ts`.
   */
  build({ ...common, entryPoints: ['src/promptPreload.ts'], outfile: 'dist/promptPreload.js' }),
  // The settings window's preload: a third boundary, since that window writes where the key is sent.
  build({ ...common, entryPoints: ['src/settingsPreload.ts'], outfile: 'dist/settingsPreload.js' }),
]);
