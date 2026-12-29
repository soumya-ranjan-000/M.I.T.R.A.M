import { cp, mkdir, rm, access } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Gathers the renderer next to the compiled main process.
 *
 * `main.ts` loads `index.html` from its own directory, so the HTML and the UI bundle have to end
 * up beside the compiled JavaScript. Copying is deliberate: the alternative is pointing the
 * window at `../../ui/dist`, which works in a checkout and breaks the moment the app is packaged,
 * because electron-builder copies the app directory and nothing above it.
 *
 * Only the three files the window actually loads are copied, so nothing else can end up inside
 * an app whose CSP says `script-src 'self'`.
 */
const here = dirname(fileURLToPath(import.meta.url));
const desktop = join(here, '..');
const uiDist = join(desktop, '..', 'ui', 'dist', 'assets');
const out = join(desktop, 'dist');

const ASSETS = ['index.js', 'index.css', 'standalone.css'];

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

if (!(await exists(join(uiDist, 'index.js')))) {
  // Said plainly, because the failure otherwise arrives as a blank window with a 404 in a
  // devtools console the user has not opened.
  console.error(`No UI bundle at ${uiDist}\nRun "npm run build:ui" from the repository root first.`);
  process.exit(1);
}

await rm(join(out, 'assets'), { recursive: true, force: true });
await mkdir(join(out, 'assets'), { recursive: true });

for (const asset of ASSETS) {
  const from = join(uiDist, asset);
  if (!(await exists(from))) {
    console.error(`Missing ${asset} in ${uiDist}`);
    process.exit(1);
  }
  await cp(from, join(out, 'assets', asset));
}

await cp(join(desktop, 'src', 'renderer', 'index.html'), join(out, 'index.html'));

/*
 * The prompt window's page, beside the chat's.
 *
 * Copied rather than bundled: `prompt.js` imports nothing, and its CSP says `script-src 'self'`,
 * which a real file on disk satisfies without a nonce. Its preload is a different matter and is
 * bundled by esbuild.mjs, because that one does import `electron`.
 *
 * These are listed explicitly for the same reason as ASSETS above — only files the app actually
 * loads end up in a directory whose CSP trusts 'self'.
 */
for (const file of ['prompt.html', 'prompt.css', 'prompt.js', 'settings.html', 'settings.css', 'settings.js']) {
  await cp(join(desktop, 'src', 'renderer', file), join(out, file));
}

console.log(`Staged renderer into ${out}`);
