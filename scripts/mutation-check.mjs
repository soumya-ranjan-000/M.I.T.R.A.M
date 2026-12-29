// Checks that the tests for the trickiest parts of core actually constrain them.
//
// These modules were moved out of ChatViewProvider verbatim, so their tests were written after
// the code they describe. Tests written that way can pass without testing anything. This breaks
// each subtle behaviour in turn and checks that the test meant to catch it does.
//
// Re-run after changing any module listed below.
//
// Run: node scripts/mutation-check.mjs
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

/** Each mutation: what is broken, the edit that breaks it, and the test that must notice. */
const runQueueMutations = [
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

/**
 * Each of these breaks one of the three things `createAutoApproval` reads again on every call.
 * Capturing any of them would mean the user turns a safety setting off and the agent keeps going
 * as though it were on, so each must be caught.
 */
const autoApprovalMutations = [
  {
    what: 'the saved command rules are read once, when the run starts',
    edits: [
      {
        find: `  return (tool: Tool, input: unknown) => {`,
        replace: `  const hoistedRules = deps.commandRules();\n  return (tool: Tool, input: unknown) => {`,
      },
      { find: `      allowedCommands: deps.commandRules(),`, replace: `      allowedCommands: hoistedRules,` },
    ],
    expect: 'picks up a command rule saved during the run',
  },
  {
    what: 'agentic mode and approve-everything are read once, when the run starts',
    edits: [
      {
        find: `  return (tool: Tool, input: unknown) => {\n    const live = deps.liveSettings();`,
        replace: `  const live = deps.liveSettings();\n  return (tool: Tool, input: unknown) => {`,
      },
    ],
    expect: 'stops approving the moment agentic mode is turned off',
  },
  {
    what: 'which MCP tools are read-only is read once, when the run starts',
    edits: [
      {
        find: `  return (tool: Tool, input: unknown) => {`,
        replace: `  const hoistedReadOnly = deps.mcpReadOnlyTools();\n  return (tool: Tool, input: unknown) => {`,
      },
      { find: `      mcpReadOnlyTools: deps.mcpReadOnlyTools(),`, replace: `      mcpReadOnlyTools: hoistedReadOnly,` },
    ],
    expect: 'notices an MCP server connecting mid-run',
  },
  {
    what: 'the allowed-for-this-chat set is copied, so later answers are missed',
    edits: [
      {
        find: `  return (tool: Tool, input: unknown) => {`,
        replace: `  const frozenAllowed = new Set(deps.alwaysAllowed);\n  return (tool: Tool, input: unknown) => {`,
      },
      // Anchored on the call site, not on `deps.alwaysAllowed)` alone: that shorter string also
      // occurs in the line the edit above inserts, so it would rewrite that one instead.
      {
        find: `    return isAutoApproved(tool.name, input, approval, deps.alwaysAllowed);`,
        replace: `    return isAutoApproved(tool.name, input, approval, frozenAllowed);`,
      },
    ],
    expect: 'picks up a tool the user allowed for the rest of the chat',
  },
  {
    what: 'approved-command patterns are not anchored to the whole command',
    edits: [
      {
        find: `import { CommandRule, compileAnchoredPatterns } from './commandPolicy';`,
        replace: `import { CommandRule, compileAnchoredPatterns, compilePatterns } from './commandPolicy';`,
      },
      { find: `compileAnchoredPatterns(settings.autoApproveCommands)`, replace: `compilePatterns(settings.autoApproveCommands)` },
    ],
    expect: 'keeps patterns anchored to the whole command',
  },
];

/**
 * A run is blocked while a tool call waits for an answer, so each of these breaks one of the
 * rules that keep it from settling twice or not at all.
 */
const approvalLedgerMutations = [
  {
    what: 'the waiter is called before it is removed, so it stays answerable',
    edits: [
      {
        find: `    chat.pendingApprovals.delete(id);\n    waiter(decision);`,
        replace: `    waiter(decision);\n    chat.pendingApprovals.delete(id);`,
      },
    ],
    expect: 'removes the waiter before calling it',
  },
  {
    what: 'a second answer is accepted, so the tool could run twice',
    edits: [
      {
        find: `    const waiter = chat.pendingApprovals.get(id);\n    if (!waiter) return false;`,
        replace: `    const waiter = chat.pendingApprovals.get(id);\n    if (!waiter) return true;`,
      },
    ],
    expect: 'ignores a second answer, so a double click cannot run the tool twice',
  },
  {
    what: 'aborting overwrites an answer that already arrived',
    edits: [
      {
        find: `          if (chat.pendingApprovals.delete(id)) {\n            settle();\n            resolve('reject');\n          }`,
        replace: `          chat.pendingApprovals.delete(id);\n          settle();\n          resolve('reject');`,
      },
    ],
    expect: 'keeps the answer that arrived before the stop',
  },
  {
    what: '"always" on a command allows every later command',
    edits: [
      {
        find: `          else if (toolName !== 'run_command') chat.alwaysAllowed.add(toolName);`,
        replace: `          else chat.alwaysAllowed.add(toolName);`,
      },
    ],
    expect: 'never allows run_command for the chat even when there is no rule to save',
  },
  {
    what: 'a request on an already-aborted run waits for an answer that cannot come',
    edits: [
      {
        find: `      if (signal.aborted) {\n        settle();\n        resolve('reject');\n        return;\n      }`,
        replace: ``,
      },
    ],
    expect: 'settles a request only once even if the signal was already aborted',
  },
];

/**
 * The add-server wizard. The first of these is the one that matters most: a server's API key is
 * typed into a native password box and must never reach the renderer or the settings file.
 */
const addServerFlowMutations = [
  {
    what: 'the API key is typed in the clear',
    edits: [{ find: `    password: true,\n    validate: required('A key'),`, replace: `    validate: required('A key'),` }],
    expect: 'always hides the key while it is typed',
  },
  {
    what: 'the server is written to settings before its key is saved',
    edits: [
      {
        find: `  if (preset.secret && !(await askKey(deps, id, preset.secret.label, preset.secret.hint))) return CANCELLED;\n\n  await deps.store.add(id, buildEntry(preset, answers));`,
        replace: `  await deps.store.add(id, buildEntry(preset, answers));\n  if (preset.secret && !(await askKey(deps, id, preset.secret.label, preset.secret.hint))) return CANCELLED;`,
      },
    ],
    expect: 'saves the key before writing the server',
  },
  {
    what: 'browser sign-in is offered for a local command, which has no browser',
    edits: [
      {
        find: `      ...(local ? [] : [{ id: 'oauth',`,
        replace: `      ...(false ? [] : [{ id: 'oauth',`,
      },
    ],
    expect: 'offers browser sign-in only for a remote server',
  },
  {
    what: 'the typed name is used as the id, so one server can overwrite another',
    edits: [{ find: `  const id = deps.store.freeId(name);`, replace: `  const id = name;` }],
    expect: 'turns the typed name into an id that is free',
  },
  {
    what: 'a folder is written exactly as it was typed, quotes and all',
    edits: [
      {
        find: `  return folder ? (normalizeDirectory(value, deps.pathEnv) ?? value.trim()) : value.trim();`,
        replace: `  return value.trim();`,
      },
    ],
    expect: 'writes a folder in the form this platform expects',
  },
  {
    what: 'declining the no-display warning carries on anyway',
    edits: [{ find: `    if (!ok) return CANCELLED;\n  }\n  return picked.id;`, replace: `  }\n  return picked.id;` }],
    expect: 'abandons that option when the warning is declined',
  },
  {
    what: 'any host containing "localhost" counts as this machine',
    edits: [
      {
        find: `    const local = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';`,
        replace: `    const local = parsed.hostname.includes('localhost') || parsed.hostname.includes('127.0.0.1');`,
      },
    ],
    expect: 'refuses a host that merely looks local',
  },
  {
    /*
     * The bug a user hit. Figma answers a token sent the ordinary way with
     * "figd_ tokens must be passed via X-Figma-Token header, not Authorization", so a server
     * written with the Bearer default can never connect however correct the key is.
     */
    what: 'a custom header is sent with a Bearer prefix, which the server reads as part of the key',
    edits: [
      {
        find: `  return { kind: 'header', name: name.trim(), format: '{key}' };`,
        replace: `  return { kind: 'header', name: name.trim(), format: 'Bearer {key}' };`,
      },
    ],
    expect: 'lets a server name the header its key goes in',
  },
  {
    what: 'the header question is skipped, so every remote server gets Authorization: Bearer',
    edits: [
      {
        find: `      const header = await askHeader(deps, id);\n      if (header === CANCELLED) return CANCELLED;\n      entry.auth = header;`,
        replace: `      entry.auth = { kind: 'header', name: 'Authorization', format: 'Bearer {key}' };`,
      },
    ],
    expect: 'lets a server name the header its key goes in',
  },
  {
    what: 'cancelling the header question carries on and writes the server anyway',
    edits: [{ find: `      if (header === CANCELLED) return CANCELLED;`, replace: `      if (false) return CANCELLED;` }],
    expect: 'leaves nothing behind when the user cancels at the header-style picker',
  },
  {
    what: 'a header name with spaces or a colon is accepted, producing a malformed request',
    edits: [
      {
        find: `      return /^[A-Za-z0-9!#$%&'*+.^_\`|~-]+$/.test(value) ? undefined : 'A header name cannot contain spaces or punctuation such as ":".';`,
        replace: `      return undefined;`,
      },
    ],
    expect: 'refuses a header name that would make a malformed request',
  },
];

/**
 * The server catalogue. Pure data, so the mutations here are about what a preset *claims*.
 *
 * Figma signs in through the browser. It refuses a personal access token sent as
 * `Authorization: Bearer`, so a preset that fell back to a pasted key would never connect —
 * and that fails at connect time, far from this file.
 */
const presetMutations = [
  {
    what: 'Figma asks for a pasted key instead of signing in through the browser',
    edits: [
      {
        find: `      url: 'https://mcp.figma.com/mcp',\n      transport: 'http',\n      auth: { kind: 'oauth' },`,
        replace: `      url: 'https://mcp.figma.com/mcp',\n      transport: 'http',\n      auth: { kind: 'header', name: 'Authorization', format: 'Bearer {key}' },`,
      },
    ],
    expect: 'signs Figma in through the browser',
  },
];

/**
 * Which side of a diff is the live file and which is a snapshot.
 *
 * Getting this wrong does not crash. It shows a diff that is quietly wrong, or takes away the
 * user's ability to edit in it — both easy to ship and hard to notice, which is why each one is
 * pinned by a test here.
 */
const diffViewMutations = [
  {
    what: 'a proposed change compares against a stale copy instead of the live file',
    edits: [
      {
        find: `    left: change.before === null ? text('') : file(change.abs),`,
        replace: `    left: text(change.before ?? ''),`,
      },
    ],
    expect: 'compares the live file against the proposed text',
  },
  {
    what: 'a proposed new file points at a path that does not exist yet',
    edits: [{ find: `    left: change.before === null ? text('') : file(change.abs),`, replace: `    left: file(change.abs),` }],
    expect: 'shows an empty left side for a file that does not exist yet',
  },
  {
    what: 'a finished call shows the live file, so the diff drifts as it is edited',
    edits: [{ find: `    left: text(change.before ?? ''),\n    right: text(change.after),`, replace: `    left: file(change.abs),\n    right: text(change.after),` }],
    expect: 'compares two snapshots, so a later edit cannot change what it shows',
  },
  {
    what: 'the chat diff is read-only, so edits made in it go nowhere',
    edits: [{ find: `    right: exists ? file(abs) : text(''),`, replace: `    right: text(''),` }],
    expect: 'puts the live file on the right, so the user can edit in the diff',
  },
  {
    what: 'the pre-chat content is read from the file, which no longer holds it',
    edits: [{ find: `    left: text(original ?? ''),\n    right: exists ? file(abs) : text(''),`, replace: `    left: file(abs),\n    right: exists ? file(abs) : text(''),` }],
    expect: 'keeps the pre-chat content as a snapshot',
  },
  {
    what: 'a file emptied by the chat is reported as created by it',
    edits: [
      {
        find: `  const what = original === null ? 'created in this chat'`,
        replace: `  const what = !original ? 'created in this chat'`,
      },
    ],
    expect: 'distinguishes a file the chat created from one it emptied',
  },
];

/**
 * The task list is what tells a user another chat needs them. Each of these makes it quietly
 * wrong rather than broken: a chat that is working reported as finished, or a result that never
 * goes away.
 */
const taskListMutations = [
  {
    what: 'a deleted chat is still listed while its run winds down',
    edits: [{ find: `    if (chat.session.id === current.id || chat.deleted) continue;`, replace: `    if (chat.session.id === current.id) continue;` }],
    expect: 'leaves out a deleted chat even while its run winds down',
  },
  {
    what: 'how the last run ended is preferred over what this one is doing',
    edits: [
      {
        find: `    if (chat.abort) {\n      if (chat.queuedForSlot) {`,
        replace: `    if (chat.abort && !(chat.unread && ended)) {\n      if (chat.queuedForSlot) {`,
      },
    ],
    expect: 'reports a live run from what it is doing, not from how the last one ended',
  },
  {
    what: 'a result keeps being listed after it has been read',
    edits: [{ find: `    } else if (chat.unread && ended) {`, replace: `    } else if (ended) {` }],
    expect: 'drops a result once it has been read',
  },
  {
    what: 'a run waiting for a free slot looks like one that is working',
    edits: [{ find: `      if (chat.queuedForSlot) {`, replace: `      if (false) {` }],
    expect: 'says why a run has not started yet',
  },
];

const processListMutations = [
  {
    what: 'the open chat reads as deleted until it is saved',
    edits: [
      {
        find: `    chat: titleOf(p.owner) ?? (p.owner === current.id ? current.title : 'a deleted chat'),`,
        replace: `    chat: titleOf(p.owner) ?? 'a deleted chat',`,
      },
    ],
    expect: 'falls back to the open chat',
  },
  {
    what: "another chat's process looks like one started here",
    edits: [{ find: `    mine: p.owner === current.id,`, replace: `    mine: true,` }],
    expect: 'marks the processes this chat started',
  },
];

const modelChoiceMutations = [
  {
    what: 'a model listed twice is offered twice',
    edits: [
      {
        find: `  const names = [...new Set([current, settings.model, ...settings.models, ...settings.openai.models].filter(Boolean))];`,
        replace: `  const names = [current, settings.model, ...settings.models, ...settings.openai.models].filter(Boolean);`,
      },
    ],
    expect: 'offers each name once',
  },
  {
    what: 'the settings model is offered before the one in use',
    edits: [
      {
        find: `  const names = [...new Set([current, settings.model, ...settings.models, ...settings.openai.models].filter(Boolean))];`,
        replace: `  const names = [...new Set([settings.model, current, ...settings.models, ...settings.openai.models].filter(Boolean))];`,
      },
    ],
    expect: 'offers the model in use first',
  },
  {
    what: 'the window is pinned to the settings model of the day it was chosen',
    edits: [{ find: `  return chosen === settings.model ? undefined : chosen;`, replace: `  return chosen;` }],
    expect: 'stores nothing when the choice matches the setting',
  },
];

const fileSearchMutations = [
  {
    what: 'a folder match counts as a name match',
    edits: [{ find: `  const base = (p: string) => p.slice(p.lastIndexOf('/') + 1).toLowerCase();`, replace: `  const base = (p: string) => p.toLowerCase();` }],
    expect: 'prefers a match in the name over one in the folder',
  },
  {
    what: 'a name that merely contains the query ranks as high as one that starts with it',
    edits: [{ find: `  const rank = (p: string) => (base(p).startsWith(q) ? 0 : base(p).includes(q) ? 1 : 2);`, replace: `  const rank = (p: string) => (base(p).includes(q) ? 0 : 2);` }],
    expect: 'prefers a name that starts with what was typed',
  },
  {
    what: 'equally good matches come back in whatever order they were found',
    edits: [{ find: `    .sort((a, b) => rank(a) - rank(b) || a.length - b.length)`, replace: `    .sort((a, b) => rank(a) - rank(b))` }],
    expect: 'prefers the nearer file when matches are equally good',
  },
];

const splitAttachmentsMutations = [
  {
    what: 'a file that could not be read is dropped without a word',
    edits: [{ find: `    skipped: results.flatMap((r) => (r.kind === 'error' ? [r.reason] : [])),`, replace: `    skipped: [],` }],
    expect: 'reports what was left out even when the rest worked',
  },
];

const batcherMutations = [
  {
    what: 'every event books its own frame, so a burst costs a render each',
    edits: [{ find: `      handle ||= timer.schedule(() => {`, replace: `      handle = timer.schedule(() => {` }],
    expect: 'books one frame for a burst, not one per event',
  },
  {
    what: 'a frame that has already run still looks booked, so its handle is cancelled',
    edits: [
      {
        find: `        handle = 0;
        const batch = take();`,
        replace: `        const batch = take();`,
      },
    ],
    expect: 'cancels nothing for a frame that has already run',
  },
  {
    what: 'an empty flush delivers anyway, re-rendering the transcript for no change',
    edits: [
      {
        find: `      const batch = take();
      // Delivering an empty batch would make callers re-render for nothing.
      if (batch.length) deliver(batch);`,
        replace: `      deliver(take());`,
      },
    ],
    expect: 'delivers nothing when nothing is waiting',
  },
  {
    what: 'discard delivers what it was asked to throw away',
    edits: [
      {
        find: `    discard() {
      take();
    },`,
        replace: `    discard() {
      const batch = take();
      if (batch.length) deliver(batch);
    },`,
      },
    ],
    expect: 'throws away what is waiting without delivering it',
  },
  {
    what: 'a delivered batch is left in the queue and delivered again next frame',
    edits: [
      {
        find: `    const batch = queue;
    queue = [];`,
        replace: `    const batch = queue;`,
      },
    ],
    expect: 'starts a new batch after flushing',
  },
];

const transportMutations = [
  {
    what: 'unsubscribing does nothing, so a gone component keeps receiving',
    edits: [{ find: `    subscribe: (handler) => bridge.listen(handler),`, replace: `    subscribe: (handler) => (bridge.listen(handler), () => undefined),` }],
    expect: 'stops delivering once unsubscribed',
  },
  {
    what: 'a missing preload gives a transport that silently drops everything',
    edits: [
      {
        find: `  if (!bridge) throw new Error('No Electron bridge on window.mitram: the preload script did not run.');`,
        replace: `  if (!bridge) return { post: () => undefined, subscribe: () => () => undefined };`,
      },
    ],
    expect: 'throws when the preload did not run',
  },
  {
    what: 'the host choice ignores the bridge, so an Electron window takes the webview path',
    edits: [
      {
        find: `  return bridge ? createElectronTransport(bridge) : createWebviewTransport();`,
        replace: `  return createWebviewTransport();`,
      },
    ],
    expect: 'uses the preload bridge when there is one',
  },
];

/*
 * The PATH a terminal would have, for an app launched from the desktop.
 *
 * The failure these guard against is the quiet one: PATH is adopted, nothing errors, and the
 * agent still cannot find `node` — or worse, a truncated PATH is adopted and the app loses
 * directories it needs itself. Every mutation here produces a launch that looks fine.
 */
const desktopShellPathMutations = [
  {
    what: 'the shell is login-only, so ~/.zshrc never runs and nvm\u2019s shims are missing',
    edits: [{ find: `  return ['-ilc', pathCommand()];`, replace: `  return ['-lc', pathCommand()];` }],
    expect: 'runs a login *and* interactive shell',
  },
  {
    what: 'a half-written value is adopted when the shell died mid-print',
    edits: [
      {
        find: `  const end = stdout.indexOf(DELIMITER, from);
  if (end === -1) return undefined;
  const value = stdout.slice(from, end).trim();`,
        replace: `  const end = stdout.indexOf(DELIMITER, from);
  const value = (end === -1 ? stdout.slice(from) : stdout.slice(from, end)).trim();`,
      },
    ],
    expect: 'refuses a half-written value rather than adopting it',
  },
  {
    what: 'startup noise is read as PATH, because the delimiters are ignored',
    edits: [{ find: `  const start = stdout.indexOf(DELIMITER);`, replace: `  const start = -DELIMITER.length;` }],
    expect: 'finds it among the startup noise',
  },
  {
    what: 'an empty PATH is adopted, leaving the agent unable to run anything',
    edits: [{ find: `  return value.length > 0 ? value : undefined;`, replace: `  return value;` }],
    expect: 'treats an empty PATH as nothing to adopt',
  },
  {
    what: 'the shell\u2019s PATH replaces the process\u2019s instead of merging, dropping the app\u2019s own entries',
    edits: [
      {
        find: `  for (const entry of [...resolved.split(separator), ...(existing ?? '').split(separator)]) {`,
        replace: `  for (const entry of resolved.split(separator)) {`,
      },
    ],
    expect: 'keeps entries the shell did not mention',
  },
  {
    what: 'the existing PATH wins, so a version manager never shadows a system binary',
    edits: [
      {
        find: `  for (const entry of [...resolved.split(separator), ...(existing ?? '').split(separator)]) {`,
        replace: `  for (const entry of [...(existing ?? '').split(separator), ...resolved.split(separator)]) {`,
      },
    ],
    expect: 'puts the shell\u2019s entries first, so a version manager wins',
  },
  {
    what: 'empty segments survive, so the agent searches the current directory for binaries',
    edits: [{ find: `    if (entry === '' || seen.has(entry)) continue;`, replace: `    if (seen.has(entry)) continue;` }],
    expect: 'drops empty segments, which mean "the current directory"',
  },
  {
    what: 'a shell is spawned on Windows, costing startup time for nothing',
    edits: [{ find: `  if (platform === 'win32') return false;`, replace: `` }],
    expect: 'never asks on Windows, which has no login shell in this sense',
  },
  {
    what: 'a shell is spawned even inside a terminal, where the rc files have already run',
    edits: [
      {
        find: `  if (env.TERM !== undefined && env.TERM !== 'dumb') return false;`,
        replace: ``,
      },
    ],
    expect: 'does not run a shell when the environment is already a terminal\u2019s',
  },
  {
    what: '/bin/sh is guessed when the account names no shell, which reads none of the rc files',
    edits: [{ find: `  const shell = env.SHELL;`, replace: `  const shell = env.SHELL ?? '/bin/sh';` }],
    expect: 'does not guess a shell when the user\u2019s account names none',
  },
  {
    what: 'a failing shell takes the app down with it instead of leaving PATH alone',
    edits: [
      {
        find: `  } catch {
    return undefined;
  }`,
        replace: `  } catch (error) {
    throw error;
  }`,
      },
    ],
    expect: 'keeps the existing PATH when the shell fails',
  },
];

const desktopSafetyMutations = [
  {
    what: 'the window keeps the microphone after the recording it was given it for',
    edits: [{ find: `  if (permission !== 'media' || !micAllowed) return false;`, replace: `  if (permission !== 'media') return false;` }],
    expect: 'grants the microphone only while the host has a recording in progress',
  },
  {
    what: 'the camera is granted along with the microphone',
    edits: [{ find: `mediaTypes.every((type) => type === 'audio')`, replace: `mediaTypes.some((type) => type === 'audio')` }],
    expect: 'never grants the camera, alone or with the microphone',
  },
  {
    what: 'the scheme allowlist becomes a denylist, so anything unlisted is opened',
    edits: [
      {
        find: `    return SAFE_SCHEMES.includes(new URL(url).protocol);`,
        replace: `    return !['javascript:', 'file:'].includes(new URL(url).protocol);`,
      },
    ],
    expect: 'is an allowlist, so a new scheme is refused until someone adds it',
  },
  {
    what: 'a string that is not a URL at all is treated as safe',
    edits: [{ find: `    // Not a URL at all. \`new URL\` throws on relative paths and on plain text.
    return false;`, replace: `    return true;` }],
    expect: 'refuses anything that is not a URL at all',
  },
  {
    what: 'file: joins the allowlist, so a link can open anything on disk',
    edits: [{ find: `const SAFE_SCHEMES = ['https:', 'http:', 'mailto:'];`, replace: `const SAFE_SCHEMES = ['https:', 'http:', 'mailto:', 'file:'];` }],
    expect: 'refuses file:',
  },
];

/*
 * Disk-backed storage. Reachable for the same reason `safety.ts` is: it imports no `electron`,
 * and it takes the user-data directory as an argument rather than asking for it.
 *
 * Three of these survived when they were first written, and all three were the test's fault
 * rather than the code's — which is the entire reason they are recorded here. The escape test
 * fed `join(dir, '..')` to `projectKey` and asserted the result held no separator, but `join`
 * collapses `..` before the function is ever called; the concurrency test ran three `set` calls
 * that all complete synchronously before any write begins, so the last snapshot was whole with
 * or without the queue; and the Windows rule was simply dead code on the machine running the
 * suite. Two tests were rewritten and the platform became a parameter.
 */
const desktopStorageMutations = [
  {
    what: 'the hash is dropped, so two projects named "api" share one folder',
    edits: [
      {
        find: `  return readable ? \`\${readable}-\${hash}\` : hash;`,
        replace: `  return readable ? readable : hash;`,
      },
    ],
    expect: 'gives two projects with the same basename different folders',
  },
  {
    what: 'symlinks are not resolved, so one checkout opened two ways splits its history',
    edits: [{ find: `    real = realpathSync(absolute);`, replace: `    real = absolute;` }],
    expect: 'treats a symlinked checkout as the same project',
  },
  {
    what: 'the Windows case rule is dropped, so one project becomes two',
    edits: [{ find: `  return platform === 'win32' ? real.toLowerCase() : real;`, replace: `  return real;` }],
    expect: 'treats two spellings of one Windows path as the same project',
  },
  {
    what: 'the folder name is left unsanitised, so it can be illegal on Windows or hidden',
    edits: [
      {
        find: `  const readable = (canonical.split(/[\\\\/]/).pop() ?? '').replace(UNSAFE, '-').replace(/^[-.]+|[-.]+$/g, '');`,
        replace: `  const readable = canonical.split(/[\\\\/]/).pop() ?? '';`,
      },
    ],
    expect: 'produces a name that is legal on every platform',
  },
  {
    what: 'get hands out the live object, so a caller can mutate the store without a set',
    edits: [
      {
        find: `      return value === undefined ? undefined : (structuredClone(value) as T);`,
        replace: `      return value as T | undefined;`,
      },
    ],
    expect: 'does not let a caller mutate the store by accident',
  },
  {
    what: 'writes are not queued, so two renames of one file can interleave',
    edits: [
      {
        find: `      queue = queue.then(() => write(file, Object.fromEntries(values), ++counter));
      return queue;`,
        replace: `      return write(file, Object.fromEntries(values), ++counter);`,
      },
    ],
    expect: 'never has two writes of the same file in flight at once',
  },
  {
    what: 'a corrupt file is destroyed rather than renamed aside, losing granted approvals',
    edits: [{ find: `      renameSync(file, \`\${file}.corrupt-\${Date.now()}\`);`, replace: `      void 0;` }],
    expect: 'keeps a corrupt file instead of overwriting it',
  },
  {
    what: 'the file is written in place, leaving a window where a reader finds it truncated',
    edits: [
      {
        find: `  await rename(tmp, file);`,
        replace: `  await writeFile(file, JSON.stringify(data, null, 2), 'utf8');`,
      },
    ],
    expect: 'leaves no temporary files behind',
  },
];

/*
 * The recently-opened projects list. No `electron` import, and `exists` is a parameter rather
 * than a call to `fs`, so the whole module is reachable from a test.
 *
 * The first entry is not about the list at all. `readRecents` guards a file a user can edit by
 * hand, and `Menu.buildFromTemplate` throws on a bad label — an exception inside `installMenu()`
 * would leave the app with no menu, which on Linux and Windows also means no clipboard
 * accelerators. Junk in that file has to stay junk in that file.
 */
const desktopSettingsMutations = [
  {
    what: 'a key may be sent over plain http to any host',
    edits: [{ find: `if (url.protocol === 'http:' && !local) {`, replace: `if (false) {` }],
    expect: 'accepts https, and plain http only to this machine',
  },
  {
    what: 'credentials in the endpoint URL are accepted',
    edits: [{ find: `  if (url.username || url.password) return`, replace: `  if (false) return` }],
    expect: 'refuses what is not a web address, or carries credentials in the URL',
  },
  {
    what: 'control characters reach the settings file and the request headers',
    edits: [{ find: `  if (/[\\u0000-\\u001f\\u007f]/.test(value)) return null;`, replace: `` }],
    expect: 'refuses control characters, which would end up inside an HTTP request',
  },
  {
    what: 'an endpoint is saved with no model',
    edits: [{ find: `if (endpoint && !model) return fail(`, replace: `if (false) return fail(` }],
    expect: 'asks for a model when there is an endpoint',
  },
  {
    what: 'an emptied field is written as an empty string rather than removed',
    edits: [{ find: `const value = (v: string) => (v === '' ? undefined : v);`, replace: `const value = (v: string) => v;` }],
    expect: 'writes the Foundry settings, and removes the ones emptied',
  },
  {
    what: 'a settings file that does not parse is saved over',
    edits: [{ find: `  if (text === undefined || text.trim() === '') return null;`, replace: `  if (text !== '\u0000') return null;` }],
    expect: 'refuses to save over a settings file that does not parse, which saving would replace',
  },
];

const windowShellMutations = [
  {
    what: 'the folder menu offers to open the window it was opened from',
    edits: [{ find: "? { label: `${entry.label} — this window`, enabled: false }", replace: "? { label: entry.label, click: () => onOpen(entry.path) }" }],
    expect: 'lists this window first, named rather than ticked, and does not offer to open it again',
  },
  {
    what: 'recents repeat the folders already open',
    edits: [{ find: 'const closedRecents = recents.filter((entry) => !openPaths.has(entry.path));', replace: 'const closedRecents = recents;' }],
    expect: 'lists only the recents that are not already open',
  },
  {
    what: 'the popup registers Ctrl+O a second time',
    edits: [{ find: "registerAccelerator: false, click: onOpenFolder", replace: "click: onOpenFolder" }],
    expect: 'is just Open Folder… when nothing is open or recent, and does not claim Ctrl+O twice',
  },
];

const editorCommandMutations = [
  {
    what: 'the path is put in before the template is split, so a file name can add arguments',
    edits: [{ find: "const fill = (part: string) => part.replace(/\\{(path|line)\\}/g, (_, name: string) => (name === 'path' ? path : lineText));\n  return { command: parts[0], args: parts.slice(1).map(fill) };", replace: "const again = splitCommand(template.replace(/\\{path\\}/g, path).replace(/\\{line\\}/g, lineText)) ?? [];\n  return { command: again[0], args: again.slice(1) };" }],
    expect: 'puts the path in as one argument, whatever it contains',
  },
  {
    what: 'an open quote is closed by guessing',
    edits: [{ find: '  if (quote) return undefined;\n  if (started)', replace: '  if (started)' }],
    expect: 'refuses a quote left open rather than guessing where it ends',
  },
  {
    what: 'a template without {path} is accepted',
    edits: [{ find: "if (!parts.some((part) => part.includes('{path}'))) return 'Include {path}, where the file goes.';", replace: '' }],
    expect: 'needs a program first and {path} somewhere',
  },
  {
    what: 'the editor is started through a shell',
    edits: [{ find: "stdio: 'ignore', shell: false", replace: "stdio: 'ignore', shell: true" }],
    expect: 'never goes through a shell',
  },
];

const desktopNotifyMutations = [
  {
    what: 'markup in a model-written title reaches the Linux notification server',
    edits: [{ find: "if (platform === 'linux' && max === 'body') {", replace: "if (false) {" }],
    expect: 'escape markup in the body on Linux, where the notification server would draw it',
  },
  {
    what: 'a quick answer raises a notification',
    edits: [{ find: '    input.runMs,\n  );', replace: '    Number.MAX_SAFE_INTEGER,\n  );' }],
    expect: 'skip a run that finished quickly',
  },
];

const systemPromptHostMutations = [
  {
    what: 'the desktop app tells its user it runs inside VS Code',
    edits: [{ find: "return host === 'desktop' ? 'running as a desktop app, in a window of its own' : 'running inside Visual Studio Code';", replace: "return 'running inside Visual Studio Code';" }],
    expect: 'does not tell a desktop user it is inside VS Code, in the agent or a sub-agent',
  },
];

const desktopProjectsMutations = [
  {
    what: 'development argv is read like a packaged one, so the app path opens as a project',
    edits: [{ find: `argv.slice(isPackaged ? 1 : 2)`, replace: `argv.slice(1)` }],
    expect: 'reads the last argument after the app, in a packaged build and in development',
  },
  {
    what: 'Chromium switches are taken for a folder',
    edits: [{ find: ` && !arg.startsWith('-')`, replace: `` }],
    expect: 'ignores switches, which Chromium adds to a second instance\u2019s argv',
  },
  {
    what: 'a relative folder is kept relative, so it resolves against the first instance instead',
    edits: [{ find: `isAbsolute(last) ? last : resolve(cwd, last)`, replace: `last` }],
    expect: 'resolves a relative folder against where the command was run, so `mitram .` means that folder',
  },
  {
    what: 'entries from storage are trusted, so junk reaches the menu builder',
    edits: [
      {
        find: `  return raw.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0);`,
        replace: `  return raw as string[];`,
      },
    ],
    expect: 'keeps the usable entries and drops the rest',
  },
  {
    what: 'a value that is not an array at all is handed back as the list',
    edits: [{ find: `  if (!Array.isArray(raw)) return [];`, replace: `  if (!Array.isArray(raw)) return [raw as string];` }],
    expect: 'survives a file someone edited by hand',
  },
  {
    what: 'recents are deduplicated by string, so one folder can be listed twice',
    edits: [
      {
        find: `  const rest = list.filter((entry) => projectKey(entry, platform) !== key);`,
        replace: `  const rest = list.filter((entry) => entry !== projectRoot);`,
      },
    ],
    expect: 'recognises the same folder written differently',
  },
  {
    what: 'the list is unbounded, so the menu grows without limit',
    edits: [{ find: `  return [projectRoot, ...rest].slice(0, max);`, replace: `  return [projectRoot, ...rest];` }],
    expect: 'stays a menu rather than growing into a list',
  },
  {
    what: 'the newest project is appended, so Open Recent is oldest-first',
    edits: [{ find: `  return [projectRoot, ...rest].slice(0, max);`, replace: `  return [...rest, projectRoot].slice(0, max);` }],
    expect: 'puts the newest first',
  },
  {
    what: 'deleted folders stay in the list, so a menu item opens an empty window',
    edits: [{ find: `  return list.filter((entry) => exists(entry));`, replace: `  return [...list];` }],
    expect: 'drops an entry whose folder was deleted',
  },
  {
    what: 'labels are always the bare folder name, so two projects get identical menu items',
    edits: [
      {
        find: `    if ((counts.get(base) ?? 0) < 2) return base || list[index];`,
        replace: `    if (true) return base || list[index];`,
      },
    ],
    expect: 'adds the parent only where two projects share a name',
  },
  {
    what: 'every label carries its parent, which is noise when the name is already unique',
    edits: [
      {
        find: `    if ((counts.get(base) ?? 0) < 2) return base || list[index];`,
        replace: `    if (false) return base || list[index];`,
      },
    ],
    expect: 'shows just the folder name when that is unambiguous',
  },
];

/*
 * API keys. The crypto is injected, which is what makes the case that matters reachable from a
 * test: an OS with no usable keychain. The tempting fallback there is to write the value anyway
 * so the feature "works", which would put keys where anything on the machine can read them.
 */
const desktopSecretsMutations = [
  {
    what: 'a missing keychain is ignored, so secrets are written in the clear',
    edits: [
      {
        find: `      if (!crypto.isEncryptionAvailable()) return Promise.reject(new EncryptionUnavailable());`,
        replace: `      if (false) return Promise.reject(new EncryptionUnavailable());`,
      },
    ],
    expect: 'refuses to store rather than falling back to plaintext',
  },
  {
    what: 'the keychain is checked once at construction, so one that starts late never works',
    edits: [
      {
        find: `  const values = load(file);`,
        replace: `  const values = load(file);\n  const availableOnce = crypto.isEncryptionAvailable();`,
      },
      {
        find: `      if (!crypto.isEncryptionAvailable()) return Promise.reject(new EncryptionUnavailable());`,
        replace: `      if (!availableOnce) return Promise.reject(new EncryptionUnavailable());`,
      },
    ],
    expect: 'checks on every write, so a keychain that starts late is still used',
  },
  {
    what: 'a value that cannot be decrypted throws instead of asking for the key again',
    edits: [
      {
        // The 8-space indent is the `catch` inside `get`, not the one in `load`.
        find: `        return Promise.resolve(undefined);`,
        replace: `        throw new Error('decrypt failed');`,
      },
    ],
    expect: 'answers undefined rather than throwing',
  },
  {
    what: 'entries that are not strings are kept, so a decrypt is attempted on junk',
    edits: [
      {
        find: `      Object.entries(parsed as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),`,
        replace: `      Object.entries(parsed as Record<string, unknown>) as [string, string][],`,
      },
    ],
    expect: 'does not carry entries that are not strings back to disk',
  },
  {
    what: 'writes are not queued, so two renames of the store can interleave',
    edits: [
      {
        find: `    queue = queue.then(() => writeAtomic(file, Object.fromEntries(values)));
    return queue;`,
        replace: `    return writeAtomic(file, Object.fromEntries(values));`,
      },
    ],
    expect: 'does not lose a key when writes overlap',
  },
];

/*
 * Settings, in two scopes. The project scope is `.mitram/settings.json` inside the open folder,
 * which a cloned repository can ship — so most of these are about what such a file may not do.
 * `settings.ts` reads `mcpServers`, `agenticMode` and `autoApproveAll` through `getUser`
 * precisely so a repository cannot start a process on the machine that cloned it.
 */
const desktopConfigMutations = [
  {
    what: 'getUser consults the project file, so a repository can switch approvals off',
    edits: [
      {
        find: `      const value = user.lookup(key);`,
        replace: `      const value = project?.lookup(key) ?? user.lookup(key);`,
      },
    ],
    expect: 'cannot switch approvals off',
  },
  {
    what: 'the project scope is ignored entirely, so a project cannot configure itself',
    edits: [
      {
        find: `      const fromProject = USER_ONLY_SETTINGS.has(key) ? undefined : project?.lookup(key);`,
        replace: `      const fromProject = undefined;`,
      },
    ],
    expect: 'lets a project override an ordinary setting',
  },
  {
    what: 'get ignores the user-only list, so a project can name the endpoint that receives the key',
    edits: [
      {
        find: `      const fromProject = USER_ONLY_SETTINGS.has(key) ? undefined : project?.lookup(key);`,
        replace: `      const fromProject = project?.lookup(key);`,
      },
    ],
    expect: 'cannot redirect where the API key is sent',
  },
  {
    what: 'only the flat spelling of a user-only key is refused, so a nested one slips through',
    edits: [
      {
        find: `USER_ONLY_SETTINGS.has(key) ? undefined : project?.lookup(key)`,
        replace: `USER_ONLY_SETTINGS.has(key) && Object.hasOwn(project?.read() ?? {}, key) ? undefined : project?.lookup(key)`,
      },
    ],
    expect: 'cannot supply a nested spelling of a user-only setting either',
  },
  {
    what: 'update writes the project file, putting user choices into version control',
    edits: [
      {
        find: `      await writeAtomic(userFile, next);`,
        replace: `      await writeAtomic(projectFile ?? userFile, next);`,
      },
    ],
    expect: 'never touches the project file',
  },
  {
    what: 'the read cache is not invalidated, so a write is invisible to the next read',
    edits: [{ find: `      user.invalidate();`, replace: `      void 0;` }],
    expect: 'is visible to the next read, even inside one filesystem tick',
  },
  {
    what: 'a file edited by hand is never noticed, because the cache never expires',
    edits: [{ find: `    if (next === signature) return cached;`, replace: `    if (signature !== '') return cached;` }],
    expect: 'picks up a file edited by hand',
  },
  {
    what: 'a flat dotted key is not found, only the nested shape',
    edits: [{ find: `      if (Object.hasOwn(values, key)) return values[key];`, replace: `      void 0;` }],
    expect: 'reads a dotted key written flat',
  },
];

/*
 * What the prompt window is told and what it is believed about.
 *
 * Reachable for the same reason as its neighbours: `promptSpec.ts` imports no `electron`, which
 * is why the decisions worth checking were put there rather than inside `ports/prompts.ts`.
 *
 * These are the mutations behind security invariant #4. The window that asks for an API key is
 * still a renderer, so the question each one asks is the same: if that window were compromised,
 * does the main process stop it choosing something the user was never shown?
 */
const desktopPromptMutations = [
  {
    what: 'a dismissed dialog answers with the last action, as the first version did',
    edits: [{ find: `const buttons = actions.length > 0 ? [...actions, 'Cancel'] : ['OK'];`, replace: `const buttons = actions.length > 0 ? [...actions] : ['OK'];` }],
    expect: 'never reports a dismissal as the last action',
  },
  {
    what: 'the ids of the choices are sent to the window, which could then name one back',
    edits: [
      {
        find: `    choices: items.map((item) => ({ label: item.label, description: item.description, detail: item.detail })),`,
        replace: `    choices: items.map((item) => ({ id: item.id, label: item.label, description: item.description, detail: item.detail })),`,
      },
    ],
    expect: 'never sends the ids of the things it is choosing between',
  },
  /*
   * Not listed: replacing the bounds check with a bare `items[reply.index]`.
   *
   * It was tried, and it survived — correctly. Out-of-range indexing in JavaScript already
   * evaluates to undefined, and `readReply` has guaranteed a whole number by the time `chosen`
   * runs, so the two forms cannot be told apart by any test. The explicit check is kept because
   * it states the intent at the point where it matters, but recording an uncatchable mutation
   * here would be noise in every future run. The clamp below is the version of this mistake that
   * does change behaviour, and it is caught.
   */
  {
    what: 'an out-of-range index is clamped, so a malformed reply picks the first item',
    edits: [
      {
        find: `  return reply.index >= 0 && reply.index < items.length ? items[reply.index] : undefined;`,
        replace: `  return items[Math.min(Math.max(reply.index, 0), items.length - 1)];`,
      },
    ],
    expect: 'treats an out-of-range index as a dismissal rather than clamping it',
  },
  {
    what: 'a fractional or NaN index passes the check and then indexes an array with nonsense',
    edits: [{ find: `    if (!Number.isInteger(reply.index)) return undefined;`, replace: `` }],
    expect: 'refuses an index that is not a whole number',
  },
  {
    what: 'any object with the right kind is believed, whatever its payload',
    edits: [
      {
        find: `  if (reply.kind === 'submit' && typeof reply.value === 'string') return { kind: 'submit', value: reply.value };`,
        replace: `  if (reply.kind === 'submit') return { kind: 'submit', value: reply.value as string };`,
      },
    ],
    expect: 'refuses anything that is not one of them',
  },
  {
    what: 'the flow\u2019s own validation is skipped, so a rejected value is accepted',
    edits: [{ find: `  const problem = validate?.(reply.value);`, replace: `  const problem = undefined;` }],
    expect: 'keeps the window open with the reason when the flow rejects it',
  },
  {
    what: 'a cancel is reported as a rejection, leaving a window the user cannot close',
    edits: [
      {
        find: `  if (reply?.kind !== 'submit') return { ok: false };`,
        replace: `  if (reply?.kind !== 'submit') return { ok: false, problem: 'Required' };`,
      },
    ],
    expect: 'distinguishes a rejection from a cancel, which must not reopen the window',
  },
  {
    what: 'an empty string is treated as no answer, so a value can never be cleared',
    edits: [
      {
        find: `  if (reply?.kind !== 'submit') return { ok: false };`,
        replace: `  if (reply?.kind !== 'submit' || reply.value === '') return { ok: false };`,
      },
    ],
    expect: 'accepts an empty string when the flow allows it',
  },
  {
    what: 'the password flag defaults to undefined, rendering an API key in plain text',
    edits: [{ find: `    password: options.password === true,`, replace: `    password: options.password as boolean,` }],
    expect: 'carries the password flag, because that is what masks an API key',
  },
];

/*
 * The list of settings a project may not set. The mutation that matters is the quiet one: a key
 * dropped from the list, which protects the extension through its manifest and leaves the desktop
 * host open.
 */
const userOnlySettingsMutations = [
  {
    what: 'the endpoint is dropped from the list, so a project can redirect the API key',
    edits: [{ find: `  'endpoint',\n  'openai.endpoint',`, replace: `  'openai.endpoint',` }],
    expect: 'are exactly the settings the manifest declares application-scoped',
  },
  {
    what: 'a setting is added that the manifest does not protect',
    edits: [{ find: `  'mcpServers',\n]);`, replace: `  'mcpServers',\n  'maxIterations',\n]);` }],
    expect: 'are exactly the settings the manifest declares application-scoped',
  },
];

const chatStateMutations = [
  {
    what: 'capabilities are merged, so one granted can never be withdrawn',
    edits: [
      {
        find: `    case 'capabilities':
      return { ...state, capabilities: event.capabilities };`,
        replace: `    case 'capabilities':
      return { ...state, capabilities: { ...state.capabilities, ...event.capabilities } };`,
      },
    ],
    expect: 'replaces the set rather than merging into it',
  },
  {
    what: 'loading another chat forgets what the host can do',
    edits: [
      {
        find: `        steering: 0,
        busy: false,
        error: null,
        // A diff belongs to the chat it was opened from.
        diff: null,
      };`,
        replace: `        steering: 0,
        busy: false,
        error: null,
        // A diff belongs to the chat it was opened from.
        diff: null,
        capabilities: {},
      };`,
      },
    ],
    expect: 'keeps them when a different chat is loaded',
  },
  {
    what: 'the UI offers every editor button before a host has said anything',
    edits: [
      {
        find: `    capabilities: {},`,
        replace: `    capabilities: { insertAtCursor: true, openFile: true, openInTerminal: true },`,
      },
    ],
    expect: 'offers nothing editor-specific until the host says otherwise',
  },
  {
    what: 'the run clock restarts for a message sent mid-run',
    edits: [
      {
        find: `  return { ...state, budget: null, error: null, busy: true, busySince: state.busy ? state.busySince : now };`,
        replace: `  return { ...state, budget: null, error: null, busy: true, busySince: now };`,
      },
    ],
    expect: 'keeps running from when the turn began, for a message sent mid-run',
  },
  {
    what: 'every finished run offers a plan, including ordinary ones',
    edits: [{ find: `        planReady: state.planTurn ? true : state.planReady,`, replace: `        planReady: true,` }],
    expect: 'offers nothing when the run that ended was an ordinary one',
  },
  {
    what: 'a notice clears the status note, as though the agent had started replying',
    edits: [
      {
        find: `  const statusNote = events.some((event) => event.type !== 'notice') ? '' : state.statusNote;`,
        replace: `  const statusNote = '';`,
      },
    ],
    expect: 'survives a notice, which is not the agent speaking',
  },
  {
    what: 'real output no longer clears the status note when a notice shares its frame',
    edits: [
      {
        find: `  const statusNote = events.some((event) => event.type !== 'notice') ? '' : state.statusNote;`,
        replace: `  const statusNote = events.every((event) => event.type !== 'notice') ? '' : state.statusNote;`,
      },
    ],
    expect: 'is cleared by a batch that contains real output as well as notices',
  },
  {
    what: 'loading another chat leaves the old run looking busy',
    edits: [
      {
        find: `        steering: 0,
        busy: false,
        error: null,`,
        replace: `        steering: 0,
        error: null,`,
      },
    ],
    expect: 'shows the new transcript and nothing left from the old one',
  },
  {
    what: "a chatty process's log grows without bound",
    edits: [
      {
        find: `          : { id, text: (state.processLog.text + text).slice(-MAX_LIVE_OUTPUT_CHARS) };`,
        replace: `          : { id, text: state.processLog.text + text };`,
      },
    ],
    expect: 'keeps only the most recent output of a chatty process',
  },
  {
    what: "output from a newly watched process is appended to the previous one's log",
    edits: [{ find: `        reset || state.processLog.id !== id`, replace: `        reset` }],
    expect: 'replaces the log when a different process is watched',
  },
  {
    what: 'a retry adds a message the user never sent',
    edits: [
      {
        find: `      return startRun(action.message ? { ...state, messages: [...state.messages, action.message] } : state, action.now);`,
        replace: `      return startRun({ ...state, messages: [...state.messages, action.message ?? { role: 'user', text: 'Retry.' }] }, action.now);`,
      },
    ],
    expect: 'adds no message when a run is retried',
  },
  {
    what: 'every chat in the window shares one board',
    // Two edits: the shared constant has to exist for the mutant to compile, which is the point
    // — this is exactly what the code would look like, and it type-checks perfectly well.
    edits: [
      {
        find: `export function initialChatState(): ChatState {`,
        replace: `const SHARED_BOARD = emptyBoard();
export function initialChatState(): ChatState {`,
      },
      { find: `    board: emptyBoard(),`, replace: `    board: SHARED_BOARD,` },
    ],
    expect: 'gives each new state its own board',
  },
  {
    what: 'an event with no field of its own falls through and is treated as a transcript event',
    edits: [
      {
        find: `    default:
      // Events this view does not act on (the composer handles its own) leave it unchanged.
      return state;`,
        replace: `    default:
      return applyHostEvents(state, [event]);`,
      },
    ],
    expect: 'ignores an event it has no field for',
  },
];

const composerInputMutations = [
  {
    what: 'an "@" in the middle of a word starts a mention',
    edits: [{ find: `export const MENTION_RE = /(^|\\s)@([^\\s@]*)$/;`, replace: `export const MENTION_RE = /()@([^\\s@]*)$/;` }],
    expect: 'ignores an "@" in the middle of a word, so an email or a decorator is not a file search',
  },
  {
    what: 'choosing a file throws away whatever was typed after the caret',
    edits: [{ find: `  return before + text.slice(caret);`, replace: `  return before;` }],
    expect: 'keeps everything typed after the caret',
  },
  {
    what: 'a file too big for the budget ends the batch, so smaller ones after it are lost',
    edits: [
      {
        find: `    if (attachmentsFit(images, [...files, file])) files.push(file);
    else problem = TOO_LARGE;`,
        replace: `    if (attachmentsFit(images, [...files, file])) files.push(file);
    else {
      problem = TOO_LARGE;
      break;
    }`,
      },
    ],
    expect: 'skips one file that busts the size budget but still takes a smaller one after it',
  },
  {
    what: 'the image count limit is not clamped, so a negative room slices off the wrong end',
    edits: [{ find: `  const room = Math.max(0, MAX_IMAGES - images.length);`, replace: `  const room = MAX_IMAGES - images.length;` }],
    expect: 'reports no room at all rather than a negative one when the limit is already past',
  },
  {
    what: 'images accepted earlier in the batch are not counted, so together they bust the budget',
    edits: [{ find: `  return attachmentsFit([...images, ...added, image], files);`, replace: `  return attachmentsFit([...images, image], files);` }],
    expect: 'counts the images accepted earlier in the same batch, not just the attached ones',
  },
  {
    what: 'the last complaint is shown instead of the first',
    edits: [{ find: `  return problems.length > 0 ? problems[0] : null;`, replace: `  return problems.length > 0 ? problems[problems.length - 1] : null;` }],
    expect: 'shows the first thing that went wrong, not the last',
  },
  {
    what: 'the menu cursor wraps with the naive formula, giving NaN for an empty list',
    edits: [{ find: `  if (length <= 0) return 0;`, replace: `` }],
    expect: 'stays at 0 for an empty menu instead of producing NaN',
  },
  {
    what: 'a slash command is run even when something is attached',
    edits: [{ find: `  const command = attached === 0 ? parseSlash(trimmed) : null;`, replace: `  const command = parseSlash(trimmed);` }],
    expect: 'sends "/undo" as ordinary text when something is attached',
  },
  {
    what: 'a file deleted from the text is attached anyway',
    edits: [
      {
        find: `  return { kind: 'message', text: trimmed, mentions: mentions.filter((m) => trimmed.includes(\`@\${m}\`)) };`,
        replace: `  return { kind: 'message', text: trimmed, mentions };`,
      },
    ],
    expect: 'drops a mention the person deleted from the text again',
  },
  {
    what: 'an empty message is sent when nothing is attached either',
    edits: [{ find: `  if (!trimmed && attached === 0) return { kind: 'none' };`, replace: `  if (false) return { kind: 'none' };` }],
    expect: 'does nothing for a message with no text and nothing attached',
  },
];

/**
 * The question before any MCP server runs on desktop. The outcome that is easy to get wrong is a
 * dismissal: it must start nothing and be forgotten, so the next run asks again.
 */
const mcpTrustPromptMutations = [
  {
    what: 'a dismissed trust prompt is remembered as a refusal, switching MCP off for good',
    edits: [{ find: `  if (choice === NEVER_FOR_PROJECT) {`, replace: `  if (choice !== START_SERVERS) {` }],
    expect: 'starts nothing on a dismissal, and asks again next time',
  },
  {
    what: 'a dismissed trust prompt starts the servers anyway',
    edits: [{ find: `  deps.log?.('mcp: trust prompt dismissed; not starting servers');\n  return false;`, replace: `  deps.log?.('mcp: trust prompt dismissed; not starting servers');\n  return true;` }],
    expect: 'starts nothing on a dismissal, and asks again next time',
  },
  {
    what: 'the user is asked again after they already answered',
    edits: [{ find: `  if (saved !== undefined) return saved;`, replace: `` }],
    expect: 'does not ask again once answered',
  },
];

/** The diff the desktop panel draws. A wrong one is worse than none: the user is deciding on it. */
const lineDiffMutations = [
  {
    what: 'an addition is shown before the line it replaced',
    edits: [{ find: `      } else if (j === m || (i < n && rest(i + 1, j) >= rest(i, j + 1))) {`, replace: `      } else if (j === m || (i < n && rest(i + 1, j) > rest(i, j + 1))) {` }],
    expect: 'puts a removed line before the line that replaced it',
  },
  {
    what: 'matches inside the changed block are not looked for',
    edits: [{ find: `  if (n === 0 || m === 0 || n * m > MAX_DIFF_CELLS) {`, replace: `  if (true) {` }],
    expect: 'finds matches inside the changed block, not only at its ends',
  },
  {
    what: 'changes close together get separate hunks that repeat lines',
    edits: [{ find: `    if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to);`, replace: `    if (last && from <= last[1] - 100) last[1] = Math.max(last[1], to);` }],
    expect: 'splits changes far apart into separate hunks, and joins close ones',
  },
  {
    what: 'a replaced line is not paired with its replacement side by side',
    edits: [{ find: `    for (let k = 0; k < Math.max(removed.length, added.length); k++) rows.push({ left: removed[k], right: added[k] });`, replace: `    for (const r of removed) rows.push({ left: r });\n    for (const a of added) rows.push({ right: a });` }],
    expect: 'pairs a replaced line with its replacement',
  },
];

/** Recording in the desktop window: the file an endpoint receives, and when a recording ends. */
const voiceWavMutations = [
  {
    what: 'a recording is cut off by silence before anyone has spoken',
    edits: [{ find: `      return spoke && now - quietSince > silenceMs;`, replace: `      return now - quietSince > silenceMs;` }],
    expect: 'never stops before anyone has spoken',
  },
  {
    what: 'speech resuming does not restart the pause',
    edits: [{ find: `        spoke = true;\n        quietSince = now;`, replace: `        if (!spoke) quietSince = now;\n        spoke = true;` }],
    expect: 'stops after a pause that follows speech',
  },
  {
    what: 'the WAV header claims the source rate rather than 16 kHz',
    edits: [{ find: `  view.setUint32(24, toRate, true);`, replace: `  view.setUint32(24, fromRate, true);` }],
    expect: 'writes a 16 kHz mono 16-bit PCM header',
  },
  {
    what: 'a sample past full scale wraps around instead of clipping',
    edits: [{ find: `    const s = Math.max(-1, Math.min(1, acc / Math.max(1, end - start)));`, replace: `    const s = acc / Math.max(1, end - start);` }],
    expect: 'clips rather than wrapping',
  },
];

const suites = [
  { target: 'packages/core/voice/wav.ts', tests: 'test/voiceWav.test.ts', mutations: voiceWavMutations },
  { target: 'packages/core/diff/lineDiff.ts', tests: 'test/lineDiff.test.ts', mutations: lineDiffMutations },
  { target: 'packages/core/mcp/trustPrompt.ts', tests: 'test/mcpTrustPrompt.test.ts', mutations: mcpTrustPromptMutations },
  { target: 'packages/core/session/RunQueue.ts', tests: 'test/runQueue.test.ts', mutations: runQueueMutations },
  { target: 'packages/core/session/taskList.ts', tests: 'test/sessionViews.test.ts', mutations: taskListMutations },
  { target: 'packages/core/session/processList.ts', tests: 'test/sessionViews.test.ts', mutations: processListMutations },
  { target: 'packages/core/session/modelChoice.ts', tests: 'test/sessionViews.test.ts', mutations: modelChoiceMutations },
  { target: 'packages/core/session/fileSearch.ts', tests: 'test/sessionViews.test.ts', mutations: fileSearchMutations },
  { target: 'packages/core/agent/fileReaders.ts', tests: 'test/sessionViews.test.ts', mutations: splitAttachmentsMutations },
  { target: 'packages/core/safety/autoApproval.ts', tests: 'test/autoApproval.test.ts', mutations: autoApprovalMutations },
  { target: 'packages/core/safety/approvalLedger.ts', tests: 'test/approvalLedger.test.ts', mutations: approvalLedgerMutations },
  { target: 'packages/core/mcp/addServerFlow.ts', tests: 'test/addServerFlow.test.ts', mutations: addServerFlowMutations },
  { target: 'packages/core/mcp/presets.ts', tests: 'test/mcp/presets.test.ts', mutations: presetMutations },
  { target: 'packages/core/diff/diffView.ts', tests: 'test/diffView.test.ts', mutations: diffViewMutations },
  { target: 'packages/core/protocol/chatState.ts', tests: 'test/chatState.test.ts', mutations: chatStateMutations },
  { target: 'packages/core/protocol/composerInput.ts', tests: 'test/composerInput.test.ts', mutations: composerInputMutations },
  {
    target: 'packages/ui/src/batcher.ts',
    tests: 'packages/ui/src/__tests__/batcher.test.ts',
    typecheck: 'packages/ui/tsconfig.json',
    mutations: batcherMutations,
  },
  {
    target: 'packages/ui/src/transport.ts',
    tests: 'packages/ui/src/__tests__/transport.test.ts',
    typecheck: 'packages/ui/tsconfig.json',
    mutations: transportMutations,
  },
  {
    // The desktop host's safety rules. Reachable here for the same reason they are reachable
    // from a test: this module imports no `electron`, so it loads outside the Electron runtime.
    target: 'packages/desktop/src/safety.ts',
    tests: ['test/desktopHost.test.ts', 'test/voiceWav.test.ts'],
    typecheck: 'packages/desktop/tsconfig.json',
    mutations: desktopSafetyMutations,
  },
  {
    // Disk-backed storage, reachable for the same reason: no `electron` import, and the
    // user-data directory is passed in rather than asked for.
    target: 'packages/desktop/src/ports/storage.ts',
    tests: 'test/desktopStorage.test.ts',
    typecheck: 'packages/desktop/tsconfig.json',
    mutations: desktopStorageMutations,
  },
  {
    // The recents list. Reachable for the same reason as its neighbours: no `electron` import,
    // and the one filesystem call it needs is passed in.
    target: 'packages/desktop/src/projects.ts',
    tests: 'test/desktopProjects.test.ts',
    typecheck: 'packages/desktop/tsconfig.json',
    mutations: desktopProjectsMutations,
  },
  {
    // The folder menu under the title bar's pill.
    target: 'packages/desktop/src/menu.ts',
    tests: 'test/desktopWindowShell.test.ts',
    typecheck: 'packages/desktop/tsconfig.json',
    mutations: windowShellMutations,
  },
  {
    // The program a click on a file name starts.
    target: 'packages/desktop/src/editorCommand.ts',
    tests: 'test/desktopSettingsScreens.test.ts',
    typecheck: 'packages/desktop/tsconfig.json',
    mutations: editorCommandMutations,
  },
  {
    // Whether a notice reaches the OS, and what text it carries there.
    target: 'packages/desktop/src/notify.ts',
    tests: 'test/desktopSettingsScreens.test.ts',
    typecheck: 'packages/desktop/tsconfig.json',
    mutations: desktopNotifyMutations,
  },
  {
    // Where the model says it runs, which it repeats to the user.
    target: 'packages/core/agent/SystemPrompt.ts',
    tests: 'test/desktopWindowShell.test.ts',
    mutations: systemPromptHostMutations,
  },
  {
    // The settings window: what it may write, and where a key may be sent.
    target: 'packages/desktop/src/settingsSpec.ts',
    tests: 'test/desktopSettings.test.ts',
    typecheck: 'packages/desktop/tsconfig.json',
    mutations: desktopSettingsMutations,
  },
  {
    // API keys. The crypto is injected, which is what makes the case that matters reachable:
    // an OS with no usable keychain.
    target: 'packages/desktop/src/ports/secrets.ts',
    tests: 'test/desktopSecrets.test.ts',
    typecheck: 'packages/desktop/tsconfig.json',
    mutations: desktopSecretsMutations,
  },
  {
    // What the prompt window is told, and what it is believed about when it answers. Reachable
    // for the same reason as its neighbours: no `electron` import, which is why the decisions
    // live here rather than in `ports/prompts.ts`.
    target: 'packages/desktop/src/promptSpec.ts',
    tests: 'test/desktopPrompts.test.ts',
    typecheck: 'packages/desktop/tsconfig.json',
    mutations: desktopPromptMutations,
  },
  {
    // The PATH a terminal would have. Every mutation here produces a launch that looks fine and
    // an agent that cannot find `node`.
    target: 'packages/desktop/src/shellPath.ts',
    tests: 'test/desktopShellPath.test.ts',
    typecheck: 'packages/desktop/tsconfig.json',
    mutations: desktopShellPathMutations,
  },
  {
    // The settings a project may never set, which the desktop host must enforce itself.
    target: 'packages/core/storage/userOnlySettings.ts',
    tests: 'test/userOnlySettings.test.ts',
    mutations: userOnlySettingsMutations,
  },
  {
    // Settings in two scopes. The project scope is a file a cloned repository can ship.
    target: 'packages/desktop/src/ports/config.ts',
    tests: 'test/desktopConfig.test.ts',
    typecheck: 'packages/desktop/tsconfig.json',
    mutations: desktopConfigMutations,
  },
];

/*
 * An optional filter: `node scripts/mutation-check.mjs mcp/` runs only the suites whose target
 * path contains that text.
 *
 * The full run takes many minutes, which is fine in CI and a trap when iterating: a run killed
 * part-way leaves the file it was editing in its mutated state, because the restore happens in
 * the `finally` below. Being able to check one suite in seconds is what stops that happening.
 * With no argument, everything runs, so CI is unchanged.
 */
const only = process.argv[2];
const selected = only ? suites.filter((suite) => suite.target.includes(only)) : suites;

if (only && selected.length === 0) {
  console.error(`No suite matches "${only}". Targets:\n${suites.map((s) => `  ${s.target}`).join('\n')}`);
  process.exit(1);
}

let total = 0;
let survived = 0;

for (const suite of selected) {
  const original = readFileSync(suite.target, 'utf8');
  console.log(`\n${suite.target}`);

  try {
    for (const mutation of suite.mutations) {
      total++;
      const { what, expect } = mutation;
      // A mutation is one or more edits; the single-edit form is the common case.
      const edits = mutation.edits ?? [{ find: mutation.find, replace: mutation.replace }];

      let mutated = original;
      let applied = true;
      for (const { find, replace } of edits) {
        if (!mutated.includes(find)) {
          applied = false;
          break;
        }
        mutated = mutated.replace(find, replace);
      }
      if (!applied) {
        console.log(`  SKIP      ${what}\n            (the code it targets has changed; update this script)`);
        survived++;
        continue;
      }
      writeFileSync(suite.target, mutated);

      // A mutation that does not compile proves nothing: the tests would "fail" for the wrong
      // reason, or not run at all, and that must not be read as the suite having caught something.
      // The UI is a separate project (DOM types, bundler resolution), so each suite says which.
      try {
        execFileSync('npx', ['tsc', '--noEmit', '--project', suite.typecheck ?? 'packages/core/tsconfig.json'], { encoding: 'utf8', stdio: 'pipe' });
      } catch {
        console.log(`  INVALID   ${what}\n            (the mutation does not compile; rewrite it)`);
        survived++;
        continue;
      }

      let output = '';
      try {
        // One file or several: a rule can be tested from more than one place.
        output = execFileSync('npx', ['vitest', 'run', ...[suite.tests].flat(), '--testTimeout=2000'], { encoding: 'utf8', stdio: 'pipe' });
      } catch (error) {
        output = `${error.stdout ?? ''}${error.stderr ?? ''}`;
      }

      const caught = output.includes(expect) && /Tests.*failed/.test(output);
      console.log(`  ${caught ? 'caught   ' : 'SURVIVED '} ${what}`);
      if (!caught) {
        survived++;
        console.log(`            expected "${expect}" to fail, and it did not`);
      }
    }
  } finally {
    writeFileSync(suite.target, original);
  }
}

console.log(`\n${total - survived}/${total} caught`);
process.exit(survived === 0 ? 0 : 1);
