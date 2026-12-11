import * as path from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Fixed asset names so the extension host can reference them without a manifest.
export default defineConfig({
  plugins: [react()],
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
