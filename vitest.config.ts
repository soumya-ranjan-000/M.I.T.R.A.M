import * as path from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    // Mirrors "paths" in tsconfig.base.json. Vitest resolves modules itself, so the alias has
    // to be repeated here; keep the two in step.
    alias: { '@mitram/core': path.resolve(__dirname, 'packages/core') },
  },
  test: {
    include: ['test/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      // The whole core package is host-independent, so all of it is testable. Code that needs a
      // running VS Code lives in src/ and is covered by manual testing instead.
      include: ['packages/core/**'],
      reporter: ['text'],
    },
  },
});
