import { chromium } from 'playwright-core';

const browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
const pages = browser.contexts().flatMap((c) => c.pages());
if (pages.length === 0) {
  console.log(JSON.stringify({ error: 'no pages' }));
  process.exit(1);
}
const page = pages[0];
await page.waitForLoadState('domcontentloaded');
// Give React a moment to mount and the host to answer `ready`.
await page.waitForTimeout(2500);

/** What the page thinks the colour scheme is, and what it paints. */
const readTheme = () =>
  page.evaluate(() => ({
    prefersDark: matchMedia('(prefers-color-scheme: dark)').matches,
    bg: getComputedStyle(document.body).backgroundColor,
  }));

/*
 * Playwright emulates a colour scheme by default, which silently changes the thing being
 * measured: connecting over CDP applied `prefers-color-scheme: light` to a window that was
 * running dark, and this script dutifully reported the light value as fact. Clearing the
 * override is what makes the reading the window's own rather than the tool's.
 */
const asEmulated = await readTheme();
await page.emulateMedia({ colorScheme: null });
const asReal = await readTheme();

const result = await page.evaluate(() => {
  const buttons = [...document.querySelectorAll('button')].map((b) => b.textContent.trim()).filter(Boolean);
  const rail = document.querySelector('.app-rail');
  return {
    title: document.title,
    bridge: typeof window.mitram,
    bridgeKeys: window.mitram ? Object.keys(window.mitram) : null,
    // The preload must never leak Node or Electron internals into the page.
    leaks: {
      require: typeof window.require,
      process: typeof window.process,
      ipcRenderer: typeof window.ipcRenderer,
      acquireVsCodeApi: typeof window.acquireVsCodeApi,
    },
    mounted: !!document.querySelector('.app'),
    bannerText: document.body.innerText.slice(0, 400),
    buttonCount: buttons.length,
    buttons: buttons.slice(0, 30),
    // Capability-gated affordances: all three must be absent.
    hasInsertAtCursor: buttons.some((b) => /insert/i.test(b)),
    hasViewDiff: buttons.some((b) => /view diff/i.test(b)),
    hasOpenInTerminal: buttons.some((b) => /terminal/i.test(b)),
    statusbar: !!document.querySelector('.statusbar'),
    railDisplay: rail ? getComputedStyle(rail).display : null,
    viewport: { w: window.innerWidth, h: window.innerHeight },
    bodyClass: document.body.className,
  };
});

console.log(JSON.stringify({ ...result, theme: { asEmulated, asReal } }, null, 2));
// Into dist/, which is gitignored, so running this leaves the tree clean.
await page.screenshot({ path: 'dist/window.png' });
await browser.close();
