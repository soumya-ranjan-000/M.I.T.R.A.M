// One-shot check that test/runQueue.test.ts actually constrains RunQueue.
//
// RunQueue was moved out of ChatViewProvider verbatim, so the tests were written after the code
// they describe. Tests written that way can pass without testing anything. This breaks each
// subtle behaviour in turn and checks that the test meant to catch it does.
//
// Run: node scripts/mutation-check.mjs
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const TARGET = 'packages/core/session/RunQueue.ts';
const TESTS = 'test/runQueue.test.ts';

/** Each: what is broken, the edit that breaks it, and the test that must notice. */
const mutations = [
  {
    what: 'a waiting run is counted only after the wait, not before',
    // Note: moving this *inside* the IIFE but still before the first await would change nothing,
    // because an async function body runs synchronously up to that await. It has to go after it.
    find: `    chat.queuedRuns++;
    const current = (async () => {
      try {
        await Promise.race([previous, new Promise((resolve) => setTimeout(resolve, this.deps.stopWaitMs ?? STOP_WAIT_MS))]);`,
    replace: `    const current = (async () => {
      try {
        await Promise.race([previous, new Promise((resolve) => setTimeout(resolve, this.deps.stopWaitMs ?? STOP_WAIT_MS))]);
        chat.queuedRuns++;`,
    expect: 'counts a waiting run before it waits',
  },
  {
    what: 'the wait is never uncounted, so every later message looks overtaken',
    find: `        chat.queuedRuns--;`,
    replace: ``,
    expect: 'stops counting the wait once the run begins',
  },
  {
    what: 'a new run waits for ever for one that will not stop',
    find: `      await Promise.race([previous, new Promise((resolve) => setTimeout(resolve, this.deps.stopWaitMs ?? STOP_WAIT_MS))]);`,
    replace: `      await previous;`,
    expect: 'goes ahead anyway when the run it interrupted will not stop',
  },
  {
    what: 'a failed run breaks the chain for every later message',
    find: `    chat.running = current.catch(() => undefined);`,
    replace: `    chat.running = current;`,
    expect: 'keeps the chat usable after a run fails',
  },
  {
    what: 'the interrupt signal is left aborted when nothing was waiting',
    find: `    if (chat.steerSignal.signal.aborted) chat.steerSignal = new AbortController();
    if (taken.length === 0) return [];`,
    replace: `    if (taken.length === 0) return [];
    if (chat.steerSignal.signal.aborted) chat.steerSignal = new AbortController();`,
    expect: 'renews the interrupt signal even when nothing was waiting',
  },
  {
    what: 'unread messages get their own run even though a newer one is waiting',
    find: `    if (chat.queuedRuns > 0) {`,
    replace: `    if (false) {`,
    expect: 'puts them into the history instead when a newer message is about to run',
  },
  {
    what: 'a message may steer a run that is in the other plan mode',
    find: `    return !!chat.abort && !chat.abort.signal.aborted && chat.queuedRuns === 0 && run.plan === chat.plan;`,
    replace: `    return !!chat.abort && !chat.abort.signal.aborted && chat.queuedRuns === 0;`,
    expect: 'no, when it switches plan mode',
  },
  {
    what: 'a message is handed to a run that has already ended',
    find: `    if (chat.abort !== active || active?.signal.aborted) return false;`,
    replace: `    if (false) return false;`,
    expect: 'refuses when the run ended while the message was being prepared',
  },
];

const original = readFileSync(TARGET, 'utf8');
let survived = 0;

try {
  for (const { what, find, replace, expect } of mutations) {
    if (!original.includes(find)) {
      console.log(`SKIP  ${what}\n      (the code it targets has changed; update this script)`);
      survived++;
      continue;
    }
    writeFileSync(TARGET, original.replace(find, replace));

    // A mutation that does not compile proves nothing: the tests would "fail" for the wrong
    // reason, or not run at all, and that must not be read as the suite having caught something.
    try {
      execFileSync('npx', ['tsc', '--noEmit', '--project', 'packages/core/tsconfig.json'], { encoding: 'utf8', stdio: 'pipe' });
    } catch {
      console.log(`INVALID  ${what}\n         (the mutation does not compile; rewrite it)`);
      survived++;
      continue;
    }

    let output = '';
    try {
      output = execFileSync('npx', ['vitest', 'run', TESTS, '--testTimeout=2000'], { encoding: 'utf8', stdio: 'pipe' });
    } catch (error) {
      output = `${error.stdout ?? ''}${error.stderr ?? ''}`;
    }

    const caught = output.includes(expect) && /Tests.*failed/.test(output);
    console.log(`${caught ? 'caught' : 'SURVIVED'}  ${what}`);
    if (!caught) {
      survived++;
      console.log(`          expected "${expect}" to fail, and it did not`);
    }
  }
} finally {
  writeFileSync(TARGET, original);
}

console.log(`\n${mutations.length - survived}/${mutations.length} caught`);
process.exit(survived === 0 ? 0 : 1);
