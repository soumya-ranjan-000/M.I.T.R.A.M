// Launches M.I.T.R.A.M in an Extension Development Host against a fake model, then takes steps
// over HTTP until "quit". Agent tooling, not product code.
//
//   node .claude/skills/run-mitram/driver.mjs          # prints "driver ready on <port>" when usable
//   curl -s localhost:9400 --data-binary $'send LONG 5 ALPHA\nwaittext Finished ALPHA.|20000\nss after'
//
// Steps (one per line):
//   send <text>              type a message in the chat and press Enter
//   click <css>              click an element in the chat webview (DOM click)
//   clicktext <text>         click the first button in the chat whose text contains <text>
//   text [css]               print the chat's text, or one element's
//   eval <js>                evaluate an expression in the chat webview, print JSON
//   waittext <text>[|ms]     wait until the chat's text contains <text> (default 20000 ms)
//   palette <title>          run a Command Palette command in the workbench
//   key <keys>               press keys in the workbench, e.g. Control+B
//   type <text>              type into whatever has focus in the workbench
//   ss <name>                screenshot the window to $MITRAM_RUN_DIR/shots/<name>.png
//   sleep <ms>
//   apilog [n]               last n lines (default 10) of the fake API's request log
//   quit                     close VS Code and the fake API, then exit
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { startFakeApi } from './fake-api.mjs';

const ROOT = path.resolve(import.meta.dirname, '../../..');
const RUN = process.env.MITRAM_RUN_DIR || '/tmp/mitram-run';
const CODE = process.env.CODE_BIN || 'code';
const API_PORT = Number(process.env.MITRAM_API_PORT || 8787);
const CDP_PORT = Number(process.env.MITRAM_CDP_PORT || 9333);
const PORT = Number(process.env.MITRAM_DRIVER_PORT || 9400);
const PROFILE = path.join(RUN, 'profile');
const SHOTS = path.join(RUN, 'shots');
const API_LOG = path.join(RUN, 'fake-api.log');

let chromium;
try {
  ({ chromium } = createRequire(path.join(RUN, 'node_modules', 'x.js'))('playwright-core'));
} catch {
  console.error(`playwright-core is missing. Install it once with:\n  npm i --prefix ${RUN} playwright-core@1.58.2`);
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function writeProfile() {
  for (const dir of [path.join(PROFILE, 'User'), path.join(RUN, 'exts'), path.join(RUN, 'workspace'), SHOTS]) fs.mkdirSync(dir, { recursive: true });
  const settings = {
    'mitram.endpoint': `http://127.0.0.1:${API_PORT}/anthropic/`,
    'mitram.model': 'fake-model',
    // LONG <n> runs "sleep <n>" without a prompt; anything else asks, so approvals can be tested.
    'mitram.autoApproveCommands': ['sleep \\d+'],
    'mitram.notifications': 'off',
    'mitram.retrieveContext': false,
    'mitram.showReasoning': false,
    'mitram.verifyBeforeDone': false,
    'mitram.subagents': false,
    'security.workspace.trust.enabled': false,
    'workbench.startupEditor': 'none',
    'workbench.tips.enabled': false,
    'update.mode': 'none',
    'telemetry.telemetryLevel': 'off',
    'extensions.autoUpdate': false,
    'git.enabled': false,
    'window.restoreWindows': 'none',
    // No built-in Chat/Copilot: its panel takes focus at startup, and keys that land there can start
    // a GitHub sign-in with the real account of whoever is at the machine.
    'chat.disableAIFeatures': true,
  };
  // Keep settings a step changed (e.g. mitram.maxConcurrentRuns) unless they are the ones above.
  const file = path.join(PROFILE, 'User', 'settings.json');
  let old = {};
  try {
    old = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    // First run.
  }
  fs.writeFileSync(file, JSON.stringify({ ...old, ...settings }, null, 2));
  const readme = path.join(RUN, 'workspace', 'README.md');
  if (!fs.existsSync(readme)) fs.writeFileSync(readme, '# scratch workspace for the M.I.T.R.A.M driver\n');
}

/** Process ids of the VS Code instance using our profile (the main process and its helpers). */
function codePids() {
  try {
    return execFileSync('pgrep', ['-f', `user-data-dir=${PROFILE}`], { encoding: 'utf8' }).split('\n').filter(Boolean).map(Number);
  } catch {
    return [];
  }
}

async function cdpReady(ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`);
      if (res.ok) return true;
    } catch {
      // Not listening yet.
    }
    await sleep(500);
  }
  return false;
}

async function chatFrame(page, ms = 10_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    for (const f of page.frames()) {
      try {
        if (await f.evaluate(() => !!document.querySelector('.composer'))) return f;
      } catch {
        // A frame that is loading or was detached.
      }
    }
    await sleep(250);
  }
  throw new Error('chat webview not found: run "palette M.I.T.R.A.M: Focus Chat"');
}

const quickInput = (page) => page.locator('.quick-input-widget .quick-input-box input');

/**
 * Runs a Command Palette command. Waits for the palette itself (keys typed before it opens go to
 * whatever has focus) and only presses Enter when the highlighted command is the one asked for.
 */
async function palette(page, title) {
  const input = quickInput(page);
  let open = false;
  for (let attempt = 0; attempt < 5 && !open; attempt++) {
    await page.keyboard.press('Control+Shift+P');
    open = await input.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false);
    if (!open) await sleep(1000);
  }
  if (!open) throw new Error('the Command Palette did not open');
  await input.fill(`>${title}`);
  const row = page.locator('.quick-input-list .monaco-list-row').first();
  await row.waitFor({ timeout: 5000 });
  await sleep(300);
  const label = (await row.getAttribute('aria-label')) ?? '';
  if (!label.toLowerCase().includes(title.toLowerCase())) {
    await page.keyboard.press('Escape');
    throw new Error(`"${title}" is not in the Command Palette (first match: "${label}")`);
  }
  await input.press('Enter');
  await sleep(800);
}

/** Sets the API key through the real command. Any key works with the fake API. */
async function setApiKey(page) {
  await palette(page, 'M.I.T.R.A.M: Set API Key');
  const input = quickInput(page);
  await input.waitFor({ state: 'visible', timeout: 5000 });
  if ((await input.getAttribute('type')) !== 'password') throw new Error('the API key box did not open');
  await input.fill('fake-key');
  await input.press('Enter');
  await sleep(800);
}

let apiServer;
async function quit() {
  const pids = codePids();
  for (const pid of pids) try { process.kill(pid, 'SIGTERM'); } catch {}
  await sleep(3000);
  // The snap build's main process can respawn its helpers instead of exiting on SIGTERM.
  for (const pid of codePids()) try { process.kill(pid, 'SIGKILL'); } catch {}
  apiServer?.close();
}

async function runSteps(page, steps) {
  const out = [];
  const log = (...a) => out.push(a.join(' '));
  for (const step of steps) {
    const [cmd, ...rest] = step.split(' ');
    const arg = rest.join(' ');
    try {
      switch (cmd) {
        case 'send': {
          const f = await chatFrame(page);
          await f.fill('.composer textarea', arg);
          await f.press('.composer textarea', 'Enter');
          break;
        }
        case 'click': {
          const f = await chatFrame(page);
          log('click', arg, await f.evaluate((s) => (document.querySelector(s) ? (document.querySelector(s).click(), 'OK') : 'NOT_FOUND'), arg));
          break;
        }
        case 'clicktext': {
          const f = await chatFrame(page);
          const r = await f.evaluate((t) => {
            const el = [...document.querySelectorAll('button')].find((b) => b.textContent.includes(t));
            if (!el) return 'NOT_FOUND';
            el.click();
            return 'OK';
          }, arg);
          log('clicktext', JSON.stringify(arg), r);
          break;
        }
        case 'text': {
          const f = await chatFrame(page);
          log(await f.evaluate((s) => (s ? document.querySelector(s) : document.body)?.innerText ?? '(none)', arg || null));
          break;
        }
        case 'eval': {
          const f = await chatFrame(page);
          log(JSON.stringify(await f.evaluate(arg)));
          break;
        }
        case 'waittext': {
          const [text, ms = '20000'] = arg.split('|');
          const f = await chatFrame(page);
          const until = Date.now() + Number(ms);
          let found = false;
          while (!found && Date.now() < until) {
            found = (await f.evaluate(() => document.body.innerText)).includes(text);
            if (!found) await sleep(250);
          }
          log(found ? 'found' : 'TIMEOUT', JSON.stringify(text));
          break;
        }
        case 'palette':
          await palette(page, arg);
          break;
        case 'key':
          await page.keyboard.press(arg);
          break;
        case 'type':
          await page.keyboard.type(arg, { delay: 10 });
          break;
        case 'ss': {
          const file = path.join(SHOTS, `${arg || Date.now()}.png`);
          await page.screenshot({ path: file });
          log('shot', file);
          break;
        }
        case 'sleep':
          await sleep(Number(arg));
          break;
        case 'apilog': {
          const lines = fs.existsSync(API_LOG) ? fs.readFileSync(API_LOG, 'utf8').trimEnd().split('\n') : [];
          log(lines.slice(-(Number(arg) || 10)).join('\n'));
          break;
        }
        case 'quit':
          log('bye');
          setTimeout(async () => {
            await quit();
            process.exit(0);
          }, 100);
          return out.join('\n');
        default:
          log('unknown step', cmd);
      }
    } catch (e) {
      log('ERROR in', JSON.stringify(step), e.message.split('\n')[0]);
    }
  }
  return out.join('\n');
}

// ---- launch ----
if (await cdpReady(500)) {
  console.error(`Something already listens on port ${CDP_PORT}. Send "quit" to the old driver (curl -s localhost:${PORT} -d quit) or close that VS Code.`);
  process.exit(1);
}
writeProfile();
fs.writeFileSync(API_LOG, '');
apiServer = await startFakeApi(API_PORT, (line) => fs.appendFileSync(API_LOG, line + '\n'));
const codeLog = fs.openSync(path.join(RUN, 'code.log'), 'w');
spawn(
  CODE,
  [
    `--user-data-dir=${PROFILE}`,
    `--extensions-dir=${path.join(RUN, 'exts')}`,
    `--extensionDevelopmentPath=${ROOT}`,
    '--disable-extensions',
    `--remote-debugging-port=${CDP_PORT}`,
    // Secret storage without a desktop keyring, so "Set API Key" works in a fresh profile.
    '--password-store=basic',
    '--new-window',
    path.join(RUN, 'workspace'),
  ],
  { detached: true, stdio: ['ignore', codeLog, codeLog] },
).unref();

if (!(await cdpReady(60_000))) {
  console.error(`VS Code did not open its debugging port ${CDP_PORT} within 60 s. See ${path.join(RUN, 'code.log')}.`);
  await quit();
  process.exit(1);
}
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
let page;
for (let i = 0; i < 60 && !page; i++) {
  page = browser.contexts()[0]?.pages().find((p) => p.url().includes('workbench'));
  if (!page) await sleep(500);
}
if (!page) {
  console.error('The workbench page never appeared.');
  await quit();
  process.exit(1);
}
try {
  await page.waitForSelector('.monaco-workbench', { timeout: 30_000 });
  await sleep(3000);
  await setApiKey(page);
  await palette(page, 'M.I.T.R.A.M: Focus Chat');
  // A webview that existed before this connection is invisible to it: hide and show the side bar so
  // the chat view is rebuilt while connected.
  await page.keyboard.press('Control+B');
  await sleep(800);
  await page.keyboard.press('Control+B');
  await chatFrame(page, 30_000);
} catch (e) {
  console.error(`Setup failed: ${e.message.split('\n')[0]}`);
  await page.screenshot({ path: path.join(SHOTS, 'setup-failed.png') }).catch(() => undefined);
  await quit();
  process.exit(1);
}

http
  .createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      const steps = body.split('\n').map((l) => l.trim()).filter(Boolean);
      res.end((await runSteps(page, steps)) + '\n');
    });
  })
  .listen(PORT, '127.0.0.1', () => console.log(`driver ready on ${PORT} (screenshots: ${SHOTS}, fake API log: ${API_LOG})`));

process.on('SIGINT', async () => {
  await quit();
  process.exit(0);
});
