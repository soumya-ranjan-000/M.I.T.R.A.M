import * as fs from 'node:fs';
import * as path from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * Emits the standalone theme as its own file, untouched.
 *
 * It must not go through the CSS pipeline: `cssCodeSplit: false` merges every stylesheet the
 * bundle imports into one `index.css`, and this one would then define `--vscode-*` inside the
 * webview — overriding the user's actual VS Code theme with a hardcoded copy of Dark Modern.
 * Emitting it as a raw asset keeps it out of the bundle, so only a host that links it gets it.
 */
function standaloneTheme(): Plugin {
  const source = path.resolve(import.meta.dirname, 'src/theme/standalone.css');
  return {
    name: 'mitram-standalone-theme',
    buildStart() {
      // Declared as a watched dependency so `vite build --watch` picks up edits to it.
      this.addWatchFile(source);
      this.emitFile({ type: 'asset', fileName: 'assets/standalone.css', source: fs.readFileSync(source, 'utf8') });
    },
  };
}

// Fixed asset names so the extension host can reference them without a manifest.
export default defineConfig({
  plugins: [react(), standaloneTheme()],
  resolve: {
    // Mirrors "paths" in tsconfig.json: Vite resolves modules itself, so the alias is repeated.
    // import.meta.dirname, not __dirname: this package is ESM and Vite's native config loader
    // does not provide the CommonJS globals.
    alias: { '@mitram/core': path.resolve(import.meta.dirname, '../core') },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    cssCodeSplit: false,
    rollupOptions: {
      input: 'src/main.tsx',
      output: {
        entryFileNames: 'assets/index.js',
        chunkFileNames: 'assets/[name].js',
        assetFileNames: 'assets/index[extname]',
      },
    },
  },
});
