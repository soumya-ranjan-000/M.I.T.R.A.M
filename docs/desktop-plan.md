# One core, many hosts — desktop app plan

> **Status: Phases 10A through 10D are built; 10E is under way — the desktop window runs the
> agent from core against a project, with approvals, background processes, MCP servers, an
> in-app diff panel, undo and voice, and packages for Linux, and the endpoint is entered in a settings window, under a title bar of its own; 10E is done through 10.33. 10.23a built the two approved layout changes that need no Electron (a capped text
> column and a side rail, both behind a container query so the sidebar is untouched), and the
> usage bar has moved into a status bar.** Phase 10 in
> `PLAN.md` tracks the steps. What exists today: `packages/core` (84 files, host-independent) and
> `packages/ui` (`@mitram/ui`), wired as npm workspaces, with hosts importing core through a
> `@mitram/core/*` alias; the eight ports in `packages/core/ports/`, their VS Code
> implementations in `src/ports/vscodePorts.ts`, and in-memory fakes in `test/fakes/ports.ts`;
> `core/session/` holding the run-state model, the delta batcher, `ChatSessions`, `RunQueue` and
> the view builders; `core/safety/approvalLedger.ts`, `core/mcp/addServerFlow.ts` and
> `core/diff/diffView.ts`; and the UI reaching its host through `createTransport()` rather than a
> hard-wired `acquireVsCodeApi`. `src/` is down from 12 files importing `vscode` to 5, and
> `ChatViewProvider.ts` from 2,238 lines to 1,806. Four deviations from the design below, all
> deliberate:
>
> - **The extension stays at the repo root for now.** `packages/vscode/` is deferred: moving the
>   manifest, `media/` and `dist/` is the part that can break `vsce` packaging, and it buys
>   nothing until a second host exists. The VS Code port implementations therefore live in
>   `src/ports/` rather than `packages/vscode/src/ports/`.
> - **The core boundary is enforced by a test, not by `tsconfig`.** `"types": ["node"]` only
>   governs _automatic_ `@types` inclusion; an explicit `import … from 'vscode'` still resolves
>   through `node_modules/@types/vscode`, and remapping `paths` does not block it either
>   (TypeScript falls back to normal resolution). `test/coreBoundary.test.ts` checks the rule over
>   the source, which is also the only way to cover esbuild and Vite — they ignore `tsconfig`.
> - **Six of the eight ports are implemented; `SystemPort` and most of `EditorPort` are not.**
>   Secrets, KeyValue, Config, Paths, Prompts and `Editor.showDiff` have VS Code implementations.
>   `EditorPort`'s other four methods are still plain host code that nothing routes through a
>   port — `toActiveContext` (`ChatViewProvider.ts:1768`) and `openTabPaths` (1784) as
>   module-level functions, `openFile` (1652) and `insertCode` (1664) as private methods, the
>   last named differently from the `insertAtCursor` the port declares. `SystemPort` has no
>   implementation at all. Each is written when a real consumer needs it, which is what caught
>   the wrong signatures in `PromptsPort` and `showDiff`.
> - **`ChatViewProvider.ts` will not reach ~800 lines by the end of 10C, and that is accepted.**
>   It stands at 1,802. What remains is genuinely host-bound — webview hosting, the pseudoterminal
>   mirror, editor tracking, settings listeners and the post-add MCP work — so the remaining
>   reduction comes from 10E moving the host into `packages/vscode/`, not from further extraction
>   into core. Stated here rather than quietly missed.

## Scope

Today M.I.T.R.A.M is a VS Code extension: the agent loop, tools and MCP client run in the
extension host, and a React chat runs in a webview. This plan splits the project into a
**host-independent core** plus **thin hosts**, and adds the first new host: an **Electron desktop
app** — a local developer tool, bring-your-own API key, no accounts and no cloud.

The point of the split is not the desktop app by itself. It is that every capability built from
now on (better retrieval, new tools, new MCP transports, a stronger approval model) lands in one
place and every host gets it. A web client and a mobile client come later, on the same core,
through a local agent server.

Out of scope for this plan, listed under [Later](#later): the web client, the mobile client,
accounts/sync, and anything SaaS-shaped.

## Why it fits cleanly

The core is already much closer to editor-independent than it looks. Of 72 files under `src/`,
only **12 import `vscode`**:

```
src/extension.ts                    src/storage/commandRules.ts   (import type only)
src/webview/ChatViewProvider.ts     src/storage/mcpTrust.ts       (import type only)
src/webview/ProposalContentProvider.ts
src/tools/vscodeHost.ts             src/storage/secrets.ts
src/agent/gatherContext.ts          src/storage/settings.ts
src/agent/gatherEnvironment.ts      src/mcp/McpConfigStore.ts
src/notifications/Notifier.ts
```

Everything else — `AgentLoop`, every tool, every provider, the whole MCP client, all of `safety/`,
all of `voice/`, `SessionStore`, the display logic in `src/webview/` — is plain TypeScript over
Node. The seams that matter already exist:

| Seam                            | Where                             | What it already proves                                                                    |
| ------------------------------- | --------------------------------- | ----------------------------------------------------------------------------------------- |
| `FilePort`                      | `src/tools/Tool.ts:6`             | Two implementations already ship: `vscodeHost.ts:9` and `NodeFilePort.ts`                 |
| `ProcessPort`                   | `src/tools/Tool.ts:14`            | Background processes never touch the editor                                               |
| `diagnostics?`                  | `src/tools/Tool.ts:42`            | Optional — `getDiagnostics.ts:17` already degrades to "not available in this environment" |
| `BoardAccess`, `SubagentRunner` | `src/tools/Tool.ts:31,74`         | The loop depends on interfaces, not hosts                                                 |
| `LogSink`                       | `src/logging.ts:6`                | The output channel is injected                                                            |
| `NotifierDeps`                  | `src/notifications/Notifier.ts:6` | Notification policy is already pure (`policy.ts`)                                         |
| Message protocol                | `src/webview/protocol.ts:1-2`     | Documented as free of vscode/node imports, imported by both sides                         |
| UI transport                    | `webview-ui/src/vscode.ts`        | **18 lines**, the only `acquireVsCodeApi` call in the UI (10.19 replaced it)              |

So this is a **move-and-inject** job, not a rewrite. The risky part is `ChatViewProvider.ts`
(2,238 lines), which mixes host-neutral orchestration with VS Code plumbing. Splitting it is the
bulk of the work and is tackled on its own in [Phase 10C](#phase-10c-split-chatviewproviderts).

## Design decisions

1. **One repo, npm workspaces.** Not a monorepo tool (no Nx/Turbo/Lerna). The repo already uses
   two `npm install` roots (`npm run install:all`); workspaces replace that with one. Packages are
   consumed as TypeScript source through project references, not as published artefacts — nothing
   is published to npm.
2. **Core is Node, and stays Node.** It spawns shells (`runCommand.ts:76`, `processes.ts:101`),
   kills process groups by negative pid (`processes.ts:219`), binds loopback HTTP servers
   (`voiceServer.ts:191`, `oauth.ts:256`), reads files, inflates zips (`fileReaders.ts:2`) and
   shells out to `git`. Making core run in a browser would gut it. A browser client therefore
   talks to a **local agent server** over WebSocket (Phase 11), it does not import core.
3. **Hosts own all UI affordances; core owns all decisions.** Core decides _that_ an approval is
   needed, _which_ question the MCP wizard asks next, _what_ the before/after of a diff is. The
   host decides whether that is a `QuickPick`, an Electron dialog or a panel in the webview.
4. **Ports are small and explicit.** One interface per capability (secrets, config, key-value,
   paths, prompts, system, editor), each a handful of methods, each with a Node/Electron
   implementation and a VS Code implementation. No god-object "HostApi".
5. **The security invariants survive the move, in core.** They are currently enforced by VS Code
   mechanics and must become explicit contracts (see [Security](#security-invariants-to-preserve)).
6. **Electron, not Tauri.** Core is Node/TypeScript, MCP stdio servers are Node processes,
   Playwright is Node. Tauri would force all of it into a sidecar process anyway, which gives up
   the only thing Tauri buys (binary size) while adding an IPC boundary.
7. **The extension keeps working at every step.** Each phase ends with `npm run typecheck`,
   `npm test` and a working `.vsix`. No long-lived refactor branch.
8. **The UI is shared, the theme is shimmed.** `webview-ui/` has no `@vscode/webview-ui-toolkit`,
   no codicons (all ~30 icons are inline SVG in `Icon.tsx`) and no webview state API. It uses
   **69 distinct `--vscode-*` CSS variables**; the desktop host supplies them from a shim
   stylesheet rather than the UI being restyled.

## Target folder structure

```
M.I.T.R.A.M/
├── package.json                 # workspaces root: scripts only, no code
├── packages/
│   ├── core/                    # NO vscode, NO electron, NO DOM. Node + TypeScript.
│   │   ├── agent/               # AgentLoop, context, retrieval, board, subagents, prompts
│   │   ├── providers/           # Anthropic, OpenAI, ModelProvider
│   │   ├── tools/               # Tool, registry, every tool, NodeFilePort, processes
│   │   ├── mcp/                 # client, manager, presets, oauth, naming, config
│   │   ├── safety/              # approvalPolicy, commandPolicy, workspaceGuard, checkpoints
│   │   ├── voice/               # loopback voice server (unchanged)
│   │   ├── storage/             # sessions, commandRules, mcpTrust, secrets (over ports)
│   │   ├── session/             # ← NEW: ChatSession — the orchestration lifted out of
│   │   │                        #   ChatViewProvider (runs, queueing, approvals, MCP flow)
│   │   ├── ports/               # ← NEW: Secrets, Config, KeyValue, Paths, Prompts,
│   │   │                        #   System, Editor, Diagnostics interfaces
│   │   └── protocol/            # protocol.ts, displayReducer, steps, activity, slashCommands
│   │
│   ├── ui/                      # ← was webview-ui/. React, DOM. No vscode, no node.
│   │   ├── src/transport.ts     #   injected: postMessage | Electron IPC | WebSocket
│   │   └── src/theme/           #   vscode.css (passthrough) + standalone.css (shim)
│   │
│   ├── vscode/                  # the extension: manifest, activate(), VS Code port impls
│   │   └── src/ports/           #   VsCodeSecrets, VsCodeConfig, VsCodePrompts, editor, diff
│   │
│   └── desktop/                 # ← NEW: Electron
│       ├── main/                #   window, menus, IPC bridge, Node port impls, project picker
│       └── preload/             #   contextBridge: the only surface the renderer sees
│
├── docs/   test/   scripts/     # unchanged, test/ gains per-package subfolders
```

Later (Phase 11+), without moving anything already placed: `packages/agent-server/` (core behind a
WebSocket), `packages/web/`, `packages/mobile/`.

### What goes where

| Today                                                                             | Goes to                                      | Note                                                           |
| --------------------------------------------------------------------------------- | -------------------------------------------- | -------------------------------------------------------------- |
| `src/agent/*` (12 of 14 files)                                                    | `core/agent/`                                | unchanged                                                      |
| `src/agent/gatherContext.ts`                                                      | `core/agent/`                                | `vscode.TextEditor` param → plain `ActiveEditorContext` struct |
| `src/agent/gatherEnvironment.ts`                                                  | `core/agent/`                                | `openTabs` becomes an injected `() => string[]`                |
| `src/providers/*`, `src/safety/*`, `src/voice/*`                                  | `core/`                                      | unchanged, zero edits                                          |
| `src/mcp/*` (11 of 12)                                                            | `core/mcp/`                                  | unchanged                                                      |
| `src/mcp/McpConfigStore.ts`                                                       | `core/mcp/`                                  | `getConfiguration` → `ConfigPort`                              |
| `src/tools/*` (17 of 18)                                                          | `core/tools/`                                | unchanged                                                      |
| `src/tools/vscodeHost.ts`                                                         | `packages/vscode/`                           | editor-only by design; desktop uses `NodeFilePort`             |
| `src/storage/sessions.ts`                                                         | `core/storage/`                              | already pure; needs a directory path                           |
| `src/storage/{commandRules,mcpTrust}.ts`                                          | `core/storage/`                              | `Pick<vscode.Memento>` → `KeyValuePort`                        |
| `src/storage/secrets.ts`                                                          | `core/storage/`                              | `vscode.SecretStorage` → `SecretsPort` (same 3 methods)        |
| `src/storage/settings.ts`                                                         | `core/storage/`                              | `getConfiguration` → `ConfigPort`; defaults/clamping stay      |
| `src/notifications/*`                                                             | `core/notifications/`                        | `window.state.focused` → `NotifierDeps`                        |
| `src/webview/{protocol,displayReducer,steps,activity,changeLog,slashCommands}.ts` | `core/protocol/`                             | **pure and already tested**                                    |
| `src/webview/ChatViewProvider.ts`                                                 | split ≈ `core/session/` + `packages/vscode/` | ~1,450 neutral / ~790 host                                     |
| `src/webview/ProposalContentProvider.ts`                                          | `packages/vscode/`                           | the `before/after` store moves to core                         |
| `src/extension.ts`                                                                | `packages/vscode/`                           | activation wiring, stays                                       |
| `webview-ui/**`                                                                   | `packages/ui/`                               | path move + transport injection                                |

Note: **`src/webview/protocol.ts` is a core module living under a host-named directory.** It is
imported by `AgentLoop.ts:5`, `Tool.ts:2`, `sessions.ts:5`, `subagents.ts:4`, `board.ts:1`,
`attachments.ts:2`, `ContextBuilder.ts:2`, `fileReaders.ts:3`, `runTracker.ts:1`,
`delegateTask.ts:1`, and reached by relative path from `webview-ui/tsconfig.json:12`. It must move
first or `core` ends up depending on a directory called `webview`.

## The ports

Eight interfaces, defined in `core/ports/`. Each has a VS Code implementation (mostly already
written, inline in today's code) and a Node/Electron implementation (new).

```ts
// core/ports/index.ts — shape, not final code

/** API keys and OAuth blobs. Exactly today's SecretStorage surface. */
export interface SecretsPort {
  get(key: string): Promise<string | undefined>;
  store(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

/**
 * Settings, with the two scopes the security model depends on.
 * `user` = this machine's own config. `project` = config shipped with the folder.
 * Three keys read `user` ONLY, on purpose: mcpServers, agenticMode, autoApproveAll.
 */
export interface ConfigPort {
  get<T>(key: string, fallback: T): T; // effective value (project overrides user)
  getUser<T>(key: string, fallback: T): T; // user scope only
  update(key: string, value: unknown): Promise<void>; // always writes user scope
  onChange(listener: () => void): Disposable;
}

/** Small persisted state. Two instances: one per project, one global. */
export interface KeyValuePort {
  get<T>(key: string): T | undefined;
  set(key: string, value: unknown): Promise<void>; // undefined deletes
}

/** Where chat history, per-chat change backups and browser profiles live. */
export interface PathsPort {
  projectStorageDir(): string; // per workspace folder; must NOT collide across projects
  globalStorageDir(): string;
  workspaceRoot(): string | undefined;
}

/** Native questions. An API key must never be typed into the renderer. */
export interface PromptsPort {
  pick(items: PickItem[], opts: PickOptions): Promise<PickItem | undefined>;
  input(opts: InputOptions): Promise<string | undefined>;
  confirm(message: string, confirmLabel: string): Promise<boolean>;
  message(
    kind: "info" | "warn" | "error",
    text: string,
    ...actions: string[]
  ): Promise<string | undefined>;
  openFiles(opts: OpenOptions): Promise<string[] | undefined>;
}

/** OS-level odds and ends. */
export interface SystemPort {
  copyText(text: string): Promise<void>;
  openExternal(url: string): Promise<void>;
  trash(absPath: string): Promise<void>;
  isWindowFocused(): boolean;
  version(): string;
}

/** Everything that only exists when there is an editor. All of it optional. */
export interface EditorPort {
  activeContext?(): ActiveEditorContext | undefined;
  openTabs?(): string[];
  openFile?(abs: string, line?: number): Promise<void>;
  insertAtCursor?(text: string): Promise<boolean>;
  showDiff?(
    title: string,
    before: string,
    after: string,
    path: string,
  ): Promise<void>;
}

/** Already optional on ToolContext (Tool.ts:42). Desktop can ship none at first. */
export type DiagnosticsPort = (relPath?: string) => Promise<string>;
```

`FilePort` and `ProcessPort` stay where they are in `core/tools/Tool.ts` — they are already ports.

### How each host fills them

| Port              | VS Code                                                                              | Electron desktop                                                                                                                                                                                    |
| ----------------- | ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SecretsPort`     | `context.secrets`                                                                    | `safeStorage.encryptString` + a file under `app.getPath('userData')`; fall back to a plaintext file with a loud warning where `safeStorage.isEncryptionAvailable()` is false (common on bare Linux) |
| `ConfigPort`      | `workspace.getConfiguration('mitram')` + `inspect()`                                 | `settings.json` in `userData` (user scope) + optional `.mitram/settings.json` in the project (project scope, **never** consulted for the three protected keys)                                      |
| `KeyValuePort`    | `workspaceState` / `globalState`                                                     | `state.json` in the project storage dir / in `userData`                                                                                                                                             |
| `PathsPort`       | `storageUri ?? globalStorageUri/no-workspace`                                        | `userData/projects/<sha256(realpath)>/` + the folder's own path for display                                                                                                                         |
| `PromptsPort`     | `showQuickPick`/`showInputBox`/`showWarningMessage`/`showOpenDialog`                 | a renderer modal over IPC for picks/confirms; **native `dialog`** for file open; a dedicated always-on-top window for API keys                                                                      |
| `SystemPort`      | `env.clipboard`, `env.openExternal`, `fs.delete({useTrash})`, `window.state.focused` | `clipboard`, `shell.openExternal`, `shell.trashItem`, `BrowserWindow.isFocused()`                                                                                                                   |
| `EditorPort`      | full                                                                                 | mostly absent; `openFile` → `shell.openPath`, `showDiff` → in-app diff panel, `insertAtCursor` → not offered                                                                                        |
| `DiagnosticsPort` | `languages.getDiagnostics()`                                                         | none in 10E; later a `tsc --noEmit` / `eslint --format json` runner                                                                                                                                 |
| `FilePort`        | `createVscodeFilePort()` (sees unsaved buffers, undoable)                            | `NodeFilePort` (already exists)                                                                                                                                                                     |

## Phases

Each phase is independently shippable and ends green. Phases 10A–10D touch **no behaviour** — they
are pure moves and extractions, and the diff should be dominated by import paths.

### Phase 10A: workspaces + core package (no logic changes) — **done**

- [x] **10.0** _(added during the work)_ Fix the one layering violation, found before any move: `mcp/presets.ts` (core) imported `McpServerEntry` from `McpConfigStore.ts` (vscode-coupled). The type moved to `mcp/config.ts`, already documented as vscode-free, and is re-exported from the store so no other file changed.
- [x] **10.1** Root converted to npm workspaces: `packages/core`, `packages/ui`. `install:all` is now a plain `npm install` and the nested `webview-ui` lockfile is gone. `packages/vscode` deferred — see the status note at the top.
- [x] **10.2** Moved `src/webview/{protocol,displayReducer,steps,activity,changeLog,slashCommands}.ts` → `packages/core/protocol/` **first**. `protocol.ts` became `protocol/index.ts`, so the import reads `@mitram/core/protocol`. The existing tests for those five modules passed untouched.
- [x] **10.3** Moved the other 54 vscode-free files (`agent/` ×14, `tools/` ×14, `mcp/` ×9, `safety/` ×6, `voice/` ×4, `providers/` ×3, `notifications/` ×2, `storage/sessions.ts`, `logging.ts`) into `packages/core/`. 60 in total, every one by `git mv`, with the layout inside core preserved so sibling imports stayed relative and unchanged.
- [x] **10.4** Moved `webview-ui/` → `packages/ui/`, renamed to `@mitram/ui`. Vite's fixed asset names kept; the extension's `distUri` now points at `packages/ui/dist`.
- [x] **10.5** Cross-package imports go through a `@mitram/core/*` alias declared once in `tsconfig.base.json` and mirrored in `vitest.config.ts`, `packages/ui/vite.config.ts` and `esbuild.js`, each of which resolves modules itself. `vitest.config.ts` coverage simplified to `packages/core/**`. Note for TypeScript 7: `baseUrl` is gone, so `paths` targets must be relative (`./packages/core/*`) and resolve against the file declaring them.
- [x] **10.5a** _(added)_ `test/coreBoundary.test.ts`: core imports no `vscode`, core never reaches into a host, hosts import core only by the alias. Four tests, including one that fails if the file walk matches nothing, so the suite cannot pass vacuously.

**How the imports were rewritten.** `scripts/rewrite-core-imports.mjs`, a one-shot codemod driven by
**git's own rename map** (`git diff --cached -M --name-status`) rather than by pattern-matching:
each relative specifier is resolved to a concrete file, looked up in the move map, and rewritten
only if that file actually moved. Anything it cannot resolve is reported, never guessed — which is
how the 36 "unresolved" specifiers were quickly confirmed to be code snippets stored as strings in
`test/evals/tasks.ts`, not real imports. 203 specifiers across 77 files.

**Done, verified:** `tsc --noEmit` clean for root, core and ui; **939 tests in 49 files pass** (935
before, plus the 4 new boundary tests); `npm run build` produces both bundles; `vsce package`
produces an 11-file, 516 KB `.vsix` with `packages/core/**` excluded and `packages/ui/dist`
included. `packages/core` contains no `vscode` import, now checked by a test rather than by eye.

### Phase 10B: ports — **done**

- [x] **10.6** The eight interfaces in `packages/core/ports/`, plus a `HostPorts` bag. Every `EditorPort` method is optional, so a host with no editor implements none of them.
- [x] **10.7** `SecretStore`, `CommandRuleStore`, `McpTrustStore` moved into `packages/core/storage/` and take ports. As predicted, mechanical: `SecretStorage`→`SecretsPort` is a `Thenable`→`Promise` adapter, and `Pick<Memento>`→`KeyValuePort` is `update`→`set`, where `set(key, undefined)` deletes exactly as `Memento` does.
- [x] **10.8** `readSettings(config)`, with both behaviours preserved and now covered by tests rather than by comments: re-read on every call, and the three protected keys from the user scope only.
- [x] **10.9** `McpConfigStore` over `ConfigPort` (reads `getUser`, writes `update`, which is always user scope); `Notifier` gained `windowFocused()`, `remote()` and `showInApp()`; `gatherContext` takes an `ActiveEditorContext` and the root; `gatherEnvironment` takes injected `openTabs` and `diagnostics`.
- [x] **10.10** VS Code implementations in `src/ports/vscodePorts.ts` (not `packages/vscode/` — see the status note at the top): `createSecretsPort`, `createKeyValuePort`, `createConfigPort`, `createPathsPort`. The paths port reproduces the existing storage layout exactly; changing it would strand users' chats.
- [x] **10.11** Fakes for every port in `test/fakes/ports.ts`, including a two-scope `fakeConfig` and a scripted `fakePrompts` that records what the user was asked and honours the flow's own validation.

**The payoff, measured.** Three modules needed a running VS Code before this phase and so had no
coverage at all. They now take fakes: `McpConfigStore` (9 tests, including that a project cannot
declare a server), `Notifier` (11, covering presence, deduplication and the remote case),
`gatherContext` (10, including that a mention cannot escape the workspace). With 13 for
`readSettings`, Phase 10B added **43 tests** — 982 in 53 files, up from 939 in 49.

**Done, verified:** `tsc --noEmit` clean for root, core and ui; 982 tests pass; `npm run build`
produces both bundles; `vsce ls` unchanged at 9 files. The extension behaves as before. `src/` is
down from 12 files importing `vscode` to **5**: `extension.ts`, `ports/vscodePorts.ts`,
`tools/vscodeHost.ts`, `webview/ChatViewProvider.ts`, `webview/ProposalContentProvider.ts` — and
three of those five are what Phase 10C and the deferred `packages/vscode/` move deal with.

### Phase 10C: split `ChatViewProvider.ts`

The big one. 2,238 lines → roughly 1,450 lines of `core/session/ChatSession.ts` and friends, plus
~790 lines of VS Code plumbing staying behind. Move one responsibility at a time, keeping the file
compiling after each.

Moves to core:

- [x] **10.12** Run-state model → `core/session/runState.ts` (`Run`, `mergeRuns`, `ChatRun`, `newChatRun`) and stream-delta batching → `core/session/deltaBatcher.ts`. The batcher takes its flush delay as a dependency, so tests check what is joined and what is sent without waiting on real time.
- [x] **10.13** Session lifecycle → `core/session/ChatSessions.ts`: load-once with the "user already navigated" guard, recover-interrupted, new/switch/delete, the chat list, and the throttled progress save. The host keeps `session` and `runs` as getters onto it, so none of the 47 existing call sites had to change.
- [x] **10.14** Run queueing and steering → `core/session/RunQueue.ts`: `start`, `handedOver`, `canSteer`, `addSteering`, `takeSteering`, `takeLeftover`. The wait before overtaking a run is injectable, so tests need no real time. `steer()` stays in the host (it reads the editor and gathers context); the race it guarded became `addSteering()` returning false, and the host starts a run of its own instead. `Slots` was already in core and stayed there.

  **"Tests first" turned out to be impossible here, and the reason matters.** This logic could not be executed in a test while it lived inside `ChatViewProvider`, because constructing that class needs a running VS Code — which is precisely why it had no coverage. So the order was: extract verbatim (a mechanical diff, no logic edits), write 28 characterisation tests, then **check the tests have teeth** by breaking each behaviour in turn and confirming a test notices. `scripts/mutation-check.mjs` does that and is re-runnable; it reports 8/8 caught.

  The first run reported 6/8, and neither survivor was a weak test. One was an _equivalent mutant_: moving `queuedRuns++` inside the async IIFE changes nothing, because an async function body runs synchronously up to its first `await`. The other did not compile, and the script was reading "the tests did not fail" as "the mutant survived" — a bug in the script, not a result. It now type-checks each mutant first and reports `INVALID`.

- [~] **10.15** The agent run itself. **Partly done, deliberately.** `run()` is 297 lines and most of it is genuinely host-bound — posting to the webview, `vscode.workspace`, the process manager, the editor. Moving it whole would drag `vscode` into core, which is the one thing this phase exists to prevent. The two host-free, security-critical pieces came out instead:
  - `core/agent/resolveProvider.ts` — which provider a run talks to, and the key it uses. The key is read from secret storage and goes straight into the provider; it is returned only so the caller can register it with the logger as a value to redact. 12 tests, including that the key never appears in a message shown to the user, that it is redacted everywhere once registered, and that the unused provider's key is never even fetched (an Azure key must not be sent to OpenAI, or the other way round).
  - `core/safety/autoApproval.ts` — builds the "may this run without asking?" test for one run. Three inputs are read again on **every call**, because each is a decision the user can make mid-run and expect to take effect at once: the saved "Always allow" rules, agentic mode and approve-everything, and which MCP tools a server calls read-only. Capturing any of them would mean the user turns a safety setting off and the agent carries on as though it were still on. 12 tests, all five re-read rules mutation-checked.

  The rest of `run()` — registry and MCP assembly, retrieval, the system prompt, the checkpoint, the subagent runner, error and pause handling — stays in the host until 10.16 and 10.17 have thinned it further.

  `scripts/mutation-check.mjs` now covers both `RunQueue` and `autoApproval`: **13/13 caught**. Its first run over the new mutations found two things, and both were real. One was a **weak test of mine**: the anchoring case used `npm test && curl … | sh`, which `hasShellSyntax` rejects _before_ the patterns are tried, so it passed for the wrong reason and would have passed with the anchoring removed. It now uses `sudo npm test` and `npm test --coverage`, which contain no shell metacharacters and so actually reach the patterns, with the shell-syntax layer covered by a test of its own. The other was a **bug in the script**: a multi-edit mutation's second `find` matched text the first edit had just inserted, producing `new Set(frozenAllowed)` — it is now anchored on the full call-site line.

- [x] **10.16** Approvals and the rest. Finished in **two passes**: the approvals part first, then the six items it had left behind. The first pass:
  - `core/safety/approvalLedger.ts` — the tool calls waiting for the user's answer. A run is blocked while a call waits, so two things have to hold whatever the user does: every request settles **exactly once**, and nothing is left waiting for ever. A second answer — a double click, or a stale message from the UI — is ignored rather than running the tool twice; the waiter is removed from the chat before it is called, so it cannot be answered again even if it throws; stopping a run answers everything it was waiting on; and `"always"` on a command is saved as a rule for that command, never as permission to run any command at all. 18 tests, five rules mutation-checked.

  Most of `askApproval` stayed in the host, and should: it emits events to the webview, raises a native notification, warns when another chat's run has touched the same file (`vscode.workspace`), and clears proposals. What came out was the ledger underneath it.

  Checkpoints and whole-chat revert needed **no work at all**: `core/safety/checkpoints.ts` and `core/safety/chatChanges.ts` were already in core, and the host only holds a `Map<string, Checkpoint>` and calls them. Stop and continue are thin glue over the run queue and the abort controller, with nothing host-free left to lift. That left six items — command-rule storage, the background-process panel state, the task list, model-selection state, attachment assembly and `@`-mention search — which the second pass below finished.

  Writing the tests turned up a **latent hang**. An `AbortSignal` that is _already_ aborted never fires its `abort` event, so `wait()` would register a listener for an answer that could never come and block for ever. The guard checks `signal.aborted` before registering. To be clear about what this was: the agent loop checks `ctx.signal.aborted` before each batch of calls (`AgentLoop.ts:227`), so there is **no confirmed path** that reached it — this is a latent hang guarded against, not a user-visible bug fixed. It is guarded anyway because the cost of being wrong is a run wedged with no way out, and `wait` should settle for any signal it is handed rather than only the ones today's caller passes.

  `scripts/mutation-check.mjs` now covers `RunQueue`, `autoApproval` and `approvalLedger`: **18/18 caught**. One mutation survived at first — "aborting overwrites an answer that already arrived" — and the reason is worth keeping. A promise keeps its first value, so `resolve()` is idempotent and a stray second `resolve('reject')` could never have changed the decision the test asserted. The guard's real job is preventing a **second settle**: without it the abort settles the request again and the UI is told to clear a card it has already cleared. The test now asserts that, and it generalises the lesson from 10.15 — assert the effect the guard actually protects, not a value something else already guarantees.

  **The second pass**, after 10.18, took the six leftovers. Five had host-free logic worth moving, all of it decisions about what the user sees rather than how it is drawn:
  - `core/session/taskList.ts` — `buildTaskList` and `SLOT_NOTE`. Which other chats to list and what each is doing. Three rules here are easy to get subtly wrong: the chat on screen is never listed (it is already in front of the user, and listing it reads as a second parallel run); a live run is described from what it is doing _now_, not from how its last run ended, which would report "Finished" for a chat that is working again; and a finished chat appears only while unread, which is what makes the list drain as results are read rather than grow all session.
  - `core/session/processList.ts` — `buildProcessList`. Processes outlive the chat that started them, so each says whose it was. Stopping another chat's process is not the harmless act it looks like.
  - `core/session/modelChoice.ts` — `modelOptions` and `modelToStore`. The model in use is offered first because it is often _not_ the settings one and would otherwise be buried among near-identical names. `modelToStore` returns `undefined` when the choice matches the setting: storing it would pin the window to today's value, so a later change to `mitram.model` would silently stop taking effect.
  - `core/session/fileSearch.ts` — `rankFileMatches`. People type the file's name, not its folder, so a name match beats a path match, and the nearer file wins ties.
  - `splitAttachments` added to `core/agent/fileReaders.ts` — keeps images, files and failures apart so a file the user picked and did not get still gets a word.

  The sixth, **command-rule storage, had nothing to move**. `CommandRuleStore` has been in core since 10B; what is left in the host is a notification and a quick pick over it. Worth stating plainly rather than inventing an abstraction to make the list look complete.

  34 tests, thirteen rules mutation-checked, and the pass produced two findings about my own work.

  A **near-miss**, caught by reading my own diff rather than by any test: in `buildProcessList` I had written a literal `'this chat'` where the original used `this.session.title`. The chat on screen has a title but no entry in the store until it is saved, so every process started by a new chat would have been labelled with those two words instead of the chat's name. `buildProcessList` now takes `current: {id, title}` and a test pins it.

  Then **two mutations survived**, and the reason is the third appearance of one failure mode. Both `rankFileMatches` tests used `src/index/helpers.ts` versus `src/index.ts` — where the correct answer is _also the shortest path_, so the length tie-break picked it even with the ranking gutted. The tests could not have failed. I proved it with a standalone check of both versions, then rewrote them so the weaker match is the **shorter** path (`src/index/a.ts` vs `lib/my-index-file.ts`). The general lesson, which has now cost me three rewrites: **a test can pass because a secondary rule happens to agree with the primary one — construct the case where they disagree.**

  `scripts/mutation-check.mjs` now covers ten modules: **44/44 caught**.

- [x] **10.17** The MCP add-server **flow** as a step machine driven by `PromptsPort`. **Done whole**, unlike the two steps before it, because every question the wizard asks goes through the port — there was no host-bound remainder to leave behind.
  - `core/mcp/addServerFlow.ts` — which question comes next, what counts as a valid answer, `freeId`, `buildEntry`. The host's `addFromPreset`, `askPresetChoice` and `addCustomMcpServer` are gone, along with `examplePath` and six imports that went dead with them. 41 tests, seven rules mutation-checked.
  - `createPromptsPort()` in `src/ports/vscodePorts.ts` — **the first port implementation actually written**, rather than specified in 10B and left for later. That deferral paid off: it was written against a real consumer, so its shape is what the flow needs rather than what seemed plausible in the abstract. `ignoreFocusOut` is set on every prompt, because these are the only way a server's key is entered and a click on another window must not discard a half-typed one.

  The security rule this step exists for: a server's API key is typed into a native password box, goes straight to secret storage, and is **never** written into the settings entry nor returned to the caller. The second half matters because the caller posts its result to the webview — a key in the return value would end up in the renderer. Both halves are held by tests, and by mutations that fail if either is broken (`the API key is typed in the clear`, `the server is written to settings before its key is saved`).

  Nothing is written until every question is answered, so a wizard abandoned halfway leaves neither a half-configured server nor an orphan key behind — eleven cancellation points are tested, one per question.

  Still in the host, correctly: `promptMcpKey`, which "Set API key" on an existing server still uses, and the post-add work — trust, refresh, the OAuth sign-in. `SystemPort` and `EditorPort` still have **no** VS Code implementation; they follow in a later step.

  `scripts/mutation-check.mjs` now covers four modules: **25/25 caught**, with all seven new mutations caught first time and no survivors or `INVALID` results — the first clean run of the four.

- [x] **10.18** Diff **data**: computing before/after from `tool.propose`, `ChangeLog` and `chatChanges.original` moves to core; rendering stays in the host (`EditorPort.showDiff`). **Completes Phase 10C.**
  - `core/diff/diffView.ts` — `proposedChangeView`, `loggedChangeView`, `chatChangeView`. Pure: no `vscode`, no disk. Each decides what the two sides are and what to call the diff. 17 tests, six rules mutation-checked.
  - `createEditorPort()` in `src/ports/vscodePorts.ts` — turns a side into something VS Code can open: a snapshot becomes a document served by `ProposalContentProvider`, a live side stays `vscode.Uri.file`. No `vscode.diff` call is left in `ChatViewProvider`.

  **The port's signature had to change first, and this is the finding worth keeping.** As specified in 10B, `showDiff(title, before, after, path)` took two plain strings — and it had never been called, so nothing had tested the shape against a real use. Two strings cannot say _"this side is the live file on disk"_. The chat diff deliberately puts the real file on the right so that edits made inside the diff stick; the old code said so in a comment. Implementing the specified signature would have compiled, looked correct, and quietly made that diff read-only. It now takes a `DiffView` whose sides are `{kind:'text'}` or `{kind:'file'}`. That is the second time a port deferred from 10B turned out to be wrong in a way only a real consumer could reveal — `PromptsPort` was the first.

  `DiffView` also needed a `key`. The host holds snapshots in `ProposalContentProvider` under the id of whatever owns them, so `ApprovalLedger.onSettle` can drop a preview once its approval is answered. A view model of just `{title, left, right}` would have left every preview in memory until the window reloaded.

  One behaviour changed on purpose. `viewChange` used to serve its two sides lazily, reading them back out of the `ChangeLog` on demand through a `setResolver` hook. It now registers both snapshots like the other two diffs. This is not a copy — a JavaScript string is held by reference — and it removes a real edge case: `ChangeLog` trims itself, so a diff left open while the log filled up could have had its content evicted underneath it and gone blank. The resolver, its `change:` URI scheme and `setResolver` are all deleted, since nothing produced those URIs any more. (The provider still has no upper bound, but it never did: chat-key snapshots were never cleared either. Unchanged here, neither fixed nor worsened.)

  `EditorPort` now has a VS Code implementation, but **only** `showDiff`. The port's other four methods are still host code that nothing routes through a port: `toActiveContext` (1808) and `openTabPaths` (1824) as module-level functions, `openFile` (1684) and `insertCode` (1696) as private methods — the last named differently from the `insertAtCursor` the port declares. `SystemPort` still has **no** implementation at all.

  `scripts/mutation-check.mjs` now covers five modules: **31/31 caught**, with all six new mutations caught first time.

Stays in `packages/vscode/`: webview hosting + CSP/nonce HTML, the `showQuickPick`/`showInputBox`
call sites behind `PromptsPort`, `vscode.diff` + `ProposalContentProvider`, active-editor tracking,
the `Pseudoterminal` mirror (1544–1586), open-file/insert-code, and the settings/save listeners.

**Done when:** `ChatViewProvider.ts` is under ~800 lines and consists of port implementations and
message forwarding; `ChatSession` is driven end-to-end in tests with fake ports and a fake
provider; the extension behaves identically.

### Phase 10D: UI transport + theme

- [x] **10.19** `ui/src/vscode.ts` replaced by `createTransport()` returning `{post, subscribe}`, provided via React context. Its `postToHost` call sites are now one `usePost()` hook across eleven files, and `onHostMessage` is `useHostMessage()`. (This plan said 55 call sites; counting rather than trusting the number gives **53**, spread over eleven files — `App.tsx` 12, `Composer` and `McpPanel` 10 each, and the rest in ones and twos.)
  - `ui/src/transport.ts` — `createTransport(bridge)` over an injected `Bridge`, with `createWebviewTransport()` (today's `acquireVsCodeApi`) and `createElectronTransport()` (the preload bridge) on top of it.
  - `ui/src/TransportContext.tsx` — `TransportProvider`, `usePost()`, `useHostMessage()`. The message handler is held in a ref and read on each message, so a handler that closes over changing state stays current without the subscription being torn down and rebuilt on every render.
  - `ui/src/batcher.ts` — the `requestAnimationFrame` batching from `App.tsx:118-130`, lifted out as `createBatcher(deliver, timer)`. The timer is injected, so what is batched can be tested without a browser or a real frame clock. `App.tsx`'s three uses map onto `add`, `flush` (on `streamEnd` and `error`) and `discard` (on `loadMessages`, where anything queued describes the transcript being replaced).

  **Only two of the three implementations are written.** `websocket` is Phase 11's, and writing it now would be a third transport with no host to talk to — the same dead-code trap that 10B's deferred ports fell into twice, where a shape invented without a consumer turned out wrong (`PromptsPort`, then `EditorPort.showDiff`).

  **The move surfaced two latent bugs, both host-dependence at the wrong moment.** `acquireVsCodeApi()` ran at _module load_ in the old `vscode.ts`: outside a webview it threw before React had started, so the window went blank with no way to say why. It is now called inside `createWebviewTransport()`, and the renderer loads anywhere — which is precisely what an Electron window needs. Separately, `ProcessPanel` declared `const act = (id, action) => postToHost(…)` beside the component; reaching the host is a hook now, and a hook called at module level is a crash that nothing in the build would catch, so it moved inside.

  `createElectronTransport()` **throws** when `window.mitram` is missing rather than returning a transport that silently drops everything. A missing preload means no button in the app does anything, and a window that is inert for an unknown reason costs far more to diagnose than one loud message at startup. The bridge it expects is two functions and never `ipcRenderer` itself (10.26's rule, stated here because this is the side that would consume it): a renderer handed `ipcRenderer` can send on _any_ channel, which turns one XSS bug in rendered Markdown into arbitrary IPC.

  **UI tests live in `packages/ui/src/__tests__/`, not `test/`,** and the reason is structural rather than stylistic: the root `tsconfig` has `lib: ["ES2022"]` with no DOM, so a test that touches the renderer cannot be type-checked from there, while `packages/ui/tsconfig.json` already has DOM types and includes `src`. `vitest.config.ts` now includes both trees. `scripts/mutation-check.mjs` grew a per-suite `typecheck` project for the same reason — it had been type-checking every mutant against core's config, which would have reported every UI mutant as `INVALID`.

  18 tests, seven rules mutation-checked. The script now covers twelve modules: **51/51 caught**, with all seven new mutations caught first time — the third clean first run, after 10.17 and 10.18.

- [x] **10.20** The host-event state machine and the composer's input logic are out of the components. `App.tsx` is down from 598 lines to **437**, and `Composer.tsx` from 523 to 507: 23 `useState` calls and the 105-line `switch` became a single `useChatSession()` call.
  - `core/protocol/chatState.ts` — `ChatState` and `applyChatAction(state, action)`: the host-event switch, plus the four things the user does (`sent`, `resumed`, `dismissPlan`, and a batch of `events`). Plain data in, plain data out.
  - `core/protocol/composerInput.ts` — `mentionQuery`, `insertMention`, `acceptFiles`, `imageRoom`, `imageFits`, `nextIndex`, `planSend` and friends: mentions, attachment limits, menu-cursor arithmetic and send gating.
  - `ui/src/useChatSession.ts` — what is genuinely React: hold the state, subscribe for as long as the view is mounted, and batch bursts into one render.

  **The reducer went in `core`, not beside the hook, and that is the whole point of the step.** A React hook is precisely what a non-React client cannot reuse; `applyChatAction` is a function over plain data that a mobile or desktop client can call directly. The split line is "does the host send it?" — so plan mode, which panels are open, scroll position and the DOM refs behind the pinned-request bar all stayed in `App.tsx`, where a reducer has no business holding them.

  **Two refs turned out to be state.** `planTurn` and `busyRef` were `useRef`s, which is a way of saying "re-rendering must not depend on this" — untrue of both. `planTurn` decides whether a finished run offers its plan, and `busyRef` decides whether a message sent mid-run restarts the elapsed clock. As reducer fields, both rules became testable, and the second is now pinned: a message sent mid-run **keeps** the original `busySince`, because restarting it would report a turn minutes old as having just begun.

  The status-note rule moved with them and got simpler. It was `if (msg.type !== 'notice') setStatusNote('')` at the call site; it is now one line inside the batch reducer, so a frame containing a notice _and_ real output still clears the note — which the per-event version also did, but only by accident of running twice.

  **A mutation survived, and this time it was mine.** The test for "loading another chat leaves nothing of the old one" built its starting state with an `error` event — but `error` already sets `busy: false`, so the `busy` assertion held whether or not `loadMessages` cleared it. The test could not have failed. It now restarts the run after the error and asserts `busy: true` before loading, so the clearing is actually observed. This is the **fourth** appearance of the failure mode recorded above — _a test passes because a secondary rule happens to agree with the primary one_ — after the `rankFileMatches` pair in 10.16, which was itself the third. Every one of them was found by the mutation check and none by review, which is the argument for running it on every extraction rather than on the ones that feel risky.

  72 tests (36 for each module), 20 rules mutation-checked. The script now covers fourteen modules: **71/71 caught**. The suite is at **1,272 tests in 66 files**, up from 1,200 in 64 before 10.19.

- [x] **10.21** `ui/src/theme/standalone.css` defines all **69** `--vscode-*` variables that `styles.css` reads across its 292 references, so the same bundle renders outside a webview. Light, dark, and both high-contrast themes, keyed off the `body.vscode-*` classes `styles.css:500` already uses.

  **Each variable is declared once, with `light-dark()` choosing per theme.** The design above said "`:root` definitions in light and dark", which in practice means two 69-line palettes — and the second one drifts the first time someone adds a variable to one block and not the other. With `light-dark()`, switching theme is a change to `color-scheme` alone and all 69 follow it. Values are VS Code's own Dark Modern and Light Modern defaults, so the standalone app looks like the editor it came from rather than like a different product.

  **It is emitted as a separate asset rather than imported, and that is the one thing here that could have broken the extension.** `vite.config.ts` sets `cssCodeSplit: false`, which merges every stylesheet the bundle imports into a single `index.css`. An `import './theme/standalone.css'` would therefore have defined `--vscode-*` _inside the webview_, overriding whatever theme the user actually chose with a hardcoded copy of Dark Modern — a change nobody would notice in review, because the UI would still look perfectly fine. A small `standaloneTheme()` plugin emits it as `assets/standalone.css` outside the CSS pipeline instead. Verified against the built output: `index.css` defines **0** `--vscode-*` variables. A test also asserts no source file imports it.

  **The first version of the test was weak, and I only found out by trying to break it.** It asked whether each variable was declared _somewhere_ in the file, so deleting `--vscode-panel-border` from `:root` still passed: the high-contrast block redeclares it. But a variable declared only under `body.vscode-high-contrast` is undefined in the normal theme, which is precisely the case that matters. The test now parses the `:root` block specifically, and I re-ran both deletions — a missing variable and a renamed one — to confirm each fails. This is the same lesson as 10.16 and 10.20 in a new costume: _the assertion passed because something other than the rule under test supplied the answer._

  Checked in Chromium rather than assumed, since `light-dark()` is recent and a wrong `color-scheme` fails silently with the wrong palette: all four modes resolve, and under a **dark** OS `body.vscode-light` still forces the light palette — the class beats the system preference, which is what a host offering a theme switch needs. The 32 variables that are read with no fallback anywhere (a plain `var(--x)` degrades to _nothing_, not to a default) get their own assertion.

  6 tests. Suite at **1,278 in 67 files**. No mutation entries: this is CSS and a file-parsing test, so the deletions above are the equivalent check, done by hand.

  Not done: renaming to `--app-*` with a passthrough shim. It was marked optional and cosmetic, and it would touch all 292 references for no behavioural gain — the names are only strings, and `--vscode-*` is accurate about where the palette came from.

- [x] **10.22** One `capabilities` message at `ready`, and the UI hides what the host cannot do: "Insert at cursor" (`Markdown.tsx`), "Open in editor" (`ChangedFilesPanel.tsx` and `RetrievedCard.tsx`) and "Open in terminal" (`ProcessPanel.tsx`). Pressing a button that sends a message nobody handles looks to the user like the app is broken, which is worse than the feature simply not being there.
  - `Capabilities` in `core/protocol/index.ts`, `ChatState.capabilities` in the reducer, and `ui/src/CapabilitiesContext.tsx` for the components.
  - Context rather than props: `Markdown` renders a code block inside a message inside the transcript, so a prop would have to be threaded through several components that have no interest in it. Unlike `usePost`, a missing provider does **not** throw — `{}` is the honest answer to "what can the host do" when no host has said, whereas a missing transport means every button is dead and deserves a loud failure.

  **Absent means "no", and that direction is the whole design.** A host that forgets to send this gets a UI with nothing editor-specific in it — reduced, but coherent. The opposite default hands every new host a set of dead buttons until it remembers to say otherwise, which is precisely the failure this message exists to prevent. `ChatViewProvider.init()` posts it **before its first `await`**, so it always arrives ahead of `showSession()`; sent any later, the transcript would render with the buttons missing and then pop them in.

  **Three flags, not four.** There is deliberately no flag for showing a diff, because both hosts can show one: `EditorPort.showDiff` was implemented in 10.18. Adding a fourth "for symmetry" would repeat the mistake of `PromptsPort` and `showDiff` themselves — a shape designed with no consumer, which came out wrong both times. Each of the three maps to a real gap: `insertAtCursor` and `openFile` are `EditorPort` methods still unimplemented outside VS Code, and `openInTerminal` needs a terminal the user can type into.

  Two rules were worth pinning. Capabilities **replace** rather than merge, so a host can withdraw one it previously offered; and they **survive `loadMessages`**, because they describe the host rather than the conversation — dropping them on a chat switch would make the editor buttons vanish halfway through a session. The only real layout consequence is in `ChangedFilesPanel`, where the alignment `Spacer` is now inside the gate: a deleted file normally reserves the column so rows line up, but if the host cannot open files at all then no row has that column and there is nothing to stay aligned with. `RetrievedCard` keeps showing the file list either way, as a `.retrieved-static` row — it is the opening that goes, not the information.

  5 tests (41 in `chatState.test.ts`), 3 new mutations across fourteen modules: **74/74 caught**, all three first time. Suite at **1,283 in 67 files**.

**Done:** the same UI bundle runs in the webview exactly as before, renders correctly in a plain browser on the standalone stylesheet, and hides editor-only affordances where the host does not offer them. Phase 10D is complete.

### Phase 10E: the Electron app

- [x] **10.23** `packages/desktop/`: **scaffolded first, installed later.** Every file was written and reviewable — main process, preload, renderer, staging script, `electron-builder.yml` — before anything was fetched: `electron` and `electron-builder` were declared in `package.json` but absent from `node_modules`, and the package was deliberately kept out of the root `workspaces` array so a plain `npm install` would not pull them in. The two together are a few hundred megabytes; the security boundary was worth reading before that landed on disk. **10.23b** took the opt-in, and typechecking the package for the first time immediately found two bugs this entry could not have caught.

  **`src/preload.ts` is the file to review.** It exposes exactly `window.mitram = { send, receive }` and deliberately not `ipcRenderer`. A renderer handed `ipcRenderer` can send on _any_ channel, and this app renders Markdown from sources we do not control — someone else's README, a tool result, a model's own output — so a single XSS bug in rendered content would become arbitrary IPC into the main process. Through the bridge, the worst such a bug can do is send a protocol message the host already expects and validates: exactly the authority the VS Code webview has, and no more. Two fixed channels, one each way, with no channel name ever supplied by the renderer. The `IpcRendererEvent` is dropped rather than forwarded, because it carries `sender` and other main-process handles and passing those across would quietly undo the isolation.

  `src/main.ts` states `contextIsolation: true`, `nodeIntegration: false` and `sandbox: true` explicitly rather than relying on defaults that have changed between Electron majors. Navigation is blocked outright — the renderer is a single page, so any navigation is a bug or an attempt to replace the UI — and `http`/`https`/`mailto` links are handed to the user's browser while anything else is dropped rather than guessed at. The renderer's CSP (`default-src 'none'; script-src 'self'; style-src 'self'`) is at least as strict as the webview's; it cannot use a nonce because the file is static rather than generated per load, so the staging script copies in only the three files the window actually loads.

  **A blocker surfaced that would have made the window dead on arrival.** `main.tsx` called `createWebviewTransport()` unconditionally, so an Electron window would have thrown on `acquireVsCodeApi` _before React started_ — a blank window with no way to say why, which is precisely the failure 10.19 fixed for module load and then reintroduced at the entry point. The fix is `createHostTransport()`, which chooses by looking for the bridge rather than by a build flag or an environment variable: one bundle ships to both hosts, so the choice has to be made at runtime by asking what is actually present. Electron is tested first because it is the only side-effect-free check available — `acquireVsCodeApi` throws outside a webview and may only be called once inside one, so it cannot be probed and then recovered from.

  **The shell answered exactly one message.** `ready` got `capabilities: {}`, which by 10.22's rule means the UI hides every editor-only affordance rather than showing buttons that do nothing. Every other message was ignored on purpose: wiring in a half-working agent would be worse than wiring none, because a window that answers some messages and silently drops others is far harder to reason about than one that states plainly what it cannot do. **10.23b** has since implemented `SystemPort` in full and `EditorPort.openFile`, so the window claims `{ openFile: true }` and can copy, open and trash for real. Still missing before it could run for real: the agent itself, and session, settings and secret storage, all currently backed by VS Code APIs.

  Two things it is **not**. At the time of writing it rendered the single-column UI; **10.23a** has since built the two layout changes from `designs/desktop/proposed/` that need no Electron, leaving the title bar and the left rail. And it does not ship inside the extension: `packages/desktop/**` and `designs/**` were added to `.vscodeignore`, proven with `vsce ls` rather than assumed — 10 files packaged, 0 from either, and `packages/ui/dist` still present.

  2 tests, 1 new mutation: **75/75 caught** across fourteen modules. Suite at **1,285 in 67 files**. Root `typecheck`, `test` and `build` are all untouched by the new package, since none of them look inside it — verified with `electron` absent.

- [x] **10.23a** The two approved layout changes that need no Electron: the transcript capped at 760px and centred, and the board, process list and changed files moved into a 360px side rail. Both of them improve the extension as well, which is why they went ahead of anything Electron-shaped — the window that would benefit most does not exist yet, and these do not wait on it.

  **A container query, not a media query.** `@media` asks how big the screen is. The question that matters here is how much room _this UI_ has, because a 1600px monitor can still be showing a 400px sidebar, and a media query cannot tell the difference — it would hand the sidebar a 360px rail and a capped column. `.app` declares `container-type: inline-size` and every wide rule sits inside `@container (min-width: 1000px)`.

  Below that threshold the rail is `display: contents`: it generates no box at all, and its three children lay out exactly as they did before the wrapper existed. That is the property that let the markup gain a wrapper without the sidebar noticing, and it is why `App.tsx` gained two elements and no logic. The panels were already direct children of `.app`, siblings of the transcript rather than descendants of it, so this was a change of placement rather than of structure — cheaper than `designs/desktop/README.md` first estimated, and the estimate was corrected.

  **Absolute positioning rather than grid**, which is not the obvious choice. Grid looks right until the row count is examined: the body's children vary at runtime — a workspace banner, two kinds of notice bar, the MCP panel — so the rows are implicit, and `grid-row: 1 / -1` resolves `-1` against the _explicit_ grid, which is empty. The rail would have spanned one row instead of the full height, and only when a notice happened to be showing. Absolute positioning does not care how many siblings there are.

  Measured in the running UI at 1440×900, before and after: the transcript went from **521px of 900 (58%) to 708px (79%)**, and the bubble and composer both settle at 760px with their left edges aligned. At 400px the rail measures 0×0, the body has no padding, and `max-width` computes to `none`.

  **Three bugs that only measuring found**, none of them visible in the CSS. A `content-box` default rendered the 760px cap at 786px, so the text column and the composer disagreed about where their edge was. An empty rail still reserved its 360px — which is the normal state of a fresh chat, with no changed files, no processes and no board — so the app would have opened with the conversation shoved off-centre against a blank column; fixed with `.app-rail:empty { display: none }` and a matching `:has()` reset on the padding. And the design screenshots had been loading nothing at all, because moving them into `current/` broke the harness's relative paths by one level.

  Deferred at the time, and stated plainly in the design notes rather than left to be discovered: the Changes/Files tabs (the rail stacks its panels), the status bar, the 280px left rail, and the custom title bar. The status bar has since been built in **10.23b**; the tabs are now on hold rather than pending, for reasons in `designs/desktop/README.md`. 9 tests in `test/layout.test.ts`, parsing the stylesheet rather than a browser, since these are questions about which rule sits inside which block. Four hand-written breakages all caught, including `@container` silently becoming `@media`. Suite at **1,294 in 68 files**; **75/75** mutations.

- [x] **10.23b** Usage into a status bar, Electron installed, and the desktop host given real ports. Three steps that turned out to belong together, because each one found a bug in the one before it.

  **The status bar fixed something that was never in the design.** Usage lived in the composer's foot, in a slot it shared with the keyboard hint — and it won that slot permanently, because the hint was the fallback rendered only while `usage` was null. The first reply of every session took "Enter to send · Shift+Enter for a new line" away and never gave it back: someone learning the keys lost them the moment they stopped needing to look, and anyone who forgot had no way to be reminded. The new `StatusBar` is a sibling of `.app-body` rather than a child of it, so it spans the window beneath both columns; inside the body it would have been trapped in the left column at wide widths and stopped short of the rail. It renders nothing at all when it has nothing to report, since a fresh session has no usage and no processes and a permanently blank strip is worse than one that appears when it has something to say.

  **Installing Electron paid for itself at once.** `packages/desktop` joined the root `workspaces` array and the dependencies were fetched, which is the step 10.23 deliberately left for a decision. The package typechecked for the first time — `electron` and `@mitram/core` could finally be resolved — and found two real bugs sitting in the committed scaffold. A reply sent `{ type: 'error', text }` where the protocol declares `message`, so the one message the shell sends, saying the agent is not wired up, would have arrived blank. And `tsc` could never have compiled the package at all: both entry points import from `@mitram/core`, which lives outside it, so `tsc` either refuses (every source file must sit under `rootDir`) or emits `require('@mitram/core/protocol')`, a path that resolves to a TypeScript file Electron cannot load. The package bundles with esbuild now, exactly as `esbuild.js` bundles the extension. Those imports are type-only today and would have erased to nothing, which is why the mistake was invisible.

  **`SystemPort` had no implementation anywhere** — the interface and a test fake, nothing else, because the extension does clipboard, `openExternal` and trash inline. `EditorPort` had one method. The window can now copy text, open a file, move one to the recycle bin and report focus, and it claims exactly what it implements: `capabilities: { openFile: true }`.

  **That required a new capability flag, which contradicts a decision made in 10.22.** `Capabilities` had three flags and a comment explaining why `showDiff` was not among them: every host could show a diff, so a flag would invent a distinction nobody needed. True while VS Code was the only host — and `ToolCard` posted `viewDiff` unconditionally, so an Electron window would have shown a button that sends a message into silence. There is a `showDiff` flag now, the button is gated on it, and the extension claims it explicitly so VS Code is unchanged. The rule the old comment was defending still holds, and is restated there: a flag is earned by a host that cannot do the thing, not invented in advance for one that might not.

  **Two decisions worth naming.** The scheme allowlist lives in `safety.ts`, which imports no `electron`, because outside the Electron runtime `require('electron')` returns the path of a binary rather than the API — any module importing it cannot be loaded by the test runner at all. Splitting it out is what makes the rule that decides whether a URL reaches the OS testable, and the modules around it are thin enough to read instead. And `trash` uses `shell.trashItem` with no fallback: core asks for deletions it can be wrong about, the recycle bin is what makes being wrong survivable, and falling back to `fs.unlink` would quietly turn a recoverable mistake into a permanent one. IPC is validated with `isWebviewToHost`, the same validator the extension uses, so a compromised renderer gets no more reach over IPC than over `postMessage`.

  **Verified in a running window over CDP rather than assumed.** The preload exposes exactly `send` and `receive`; `require`, `process`, `ipcRenderer` and `acquireVsCodeApi` are all `undefined` in the page. No "Insert at cursor", no "View diff", no "Open in terminal". The shell's banner arrives and renders, which is also the proof that the wrong-field-name bug was real. That window showed one more flash pointing the wrong way: `backgroundColor` was hardcoded dark while `standalone.css` sets `color-scheme: light dark` and follows the OS, so a light-mode machine painted dark grey and then flipped to white. It matches `nativeTheme` now.

  18 tests across `test/layout.test.ts` and the new `test/desktopHost.test.ts`, and 3 new mutations: **78/78**. The two that first survived were a bug in the mutation entries rather than weak tests — the harness matches `expect` against a test name, and I had invented two that did not exist. Suite at **1,312 in 69 files**, and `vsce ls` still packages 10 files with nothing from `packages/desktop`.

- [x] **10.23c** A real application menu, and two measurements that were reporting the tool rather than the window.

  **The window was shipping Electron's default menu, and not on purpose.** There was no `Menu` call in `main.ts` at all, so the built-in template applied — which offers every user **Reload**, **Force Reload** and **Toggle DevTools**. An end user is then one keystroke from a blank window with no obvious way back, or a developer pane they did not ask for. `menu.ts` replaces it, and those three survive only while `app.isPackaged` is false, so developers keep them.

  **The obvious fix was the wrong one.** `Menu.setApplicationMenu(null)` removes the bar, and on Linux and Windows it removes the standard accelerators with it: the Edit roles are what bind <kbd>Ctrl</kbd>+<kbd>C</kbd>, <kbd>Ctrl</kbd>+<kbd>V</kbd> and <kbd>Ctrl</kbd>+<kbd>A</kbd>. A user could not copy out of the transcript or paste into the composer — much worse than a menu bar nobody reads. The roles exist to hold the keys, not to be clicked. There is no **New chat** item either: `newChat` is a message the renderer sends _to_ the host, with no host-to-renderer equivalent, so the item would have had nothing to send, and this window has no session storage to put a new chat in.

  **A screenshot from the user corrected something I had stated as fact.** `inspect-window.mjs` reported the window rendering light, and I passed that on as the machine being in light mode. Both false. `connectOverCDP` applies a `prefers-color-scheme` override by default, so every theme reading that script produced was a property of Playwright: `prefersDark false` and `rgb(248,248,248)` emulated, against `prefersDark true` and `rgb(24,24,24)` real, with `nativeTheme` reporting `shouldUseDarkColors true, themeSource "system"`. The script now reads twice and prints `asEmulated` beside `asReal`, deliberately keeping both — the gap between them _is_ the bug, and printing only the corrected number would hide that a naive reading misleads. The `nativeTheme` fix from 10.23b still stands, since a hardcoded background is right only by luck, but the comment justifying it described a dark-to-white flash that was never observed on this machine, and now describes what is actually true.

  **The same class of error, caught the second time by distrusting the harness.** CDP cannot see a menu bar — it is native, not part of the page — so the menu was probed by running `electron scripts/probe-menu.cjs`. That makes Electron treat the script as a scriptless app and report _its own_ name, which printed "About Electron" and looked exactly like a naming bug. Appending a probe to the built `dist/main.js` and running `electron .` starts the app the normal way, with its own `package.json` beside it, and that found a real bug the artifact was masking: `app.getName()` falls back to `name`, which is the npm scope, so Help read **About @mitram/desktop** in a genuine launch. `electron-builder.yml` set `productName` but only for packaged builds, so development and production disagreed about the app's own name. `package.json` sets it now, and the misleading probe was deleted rather than kept — a script that reports a wrong name by construction is a trap for whoever runs it next.

  `menu.ts` imports `electron` **type-only**, so the import erases at compile time and the runner can load it — the same trick as `safety.ts`, for the same reason: the decisions worth testing are kept where a test can reach them. The template is a pure function of `{ isMac, showDevTools, appName }`, so the macOS rule (the application menu must come first, or File and Edit are swallowed into it) is checked without a Mac. 8 tests, four hand-written breakages all caught: the Edit roles vanishing, DevTools escaping the `isPackaged` guard, `appMenu` appearing on every platform, and the README link becoming a `file:` path the allowlist would refuse. Suite at **1,320 in 69 files**; **78/78** mutations.

- [x] **10.24a** Disk-backed `PathsPort` and `KeyValuePort`, pulled forward out of 10.25 because 10.24 cannot be built without them.

  **Sizing the next step is what found the ordering mistake.** 10.24 is "a recents list, and storage keyed by the folder's real path" — but a recents list has nowhere to live without `KeyValuePort`, and _storage keyed by the folder's real path_ **is** `PathsPort`. Neither existed: `packages/desktop/src/ports/` held `editor.ts` and `system.ts` and nothing else, and `main.ts` built no `HostPorts` bag at all. Building the picker first would have meant inventing somewhere to put a recents list and then moving it.

  **A project's folder is `<basename>-<16 hex>`.** The hash is taken over the canonical path and guarantees uniqueness, so `~/work/api` and `~/side/api` cannot land in one folder however alike they look; the basename exists only so a human can tell the folders apart. Canonical means `realpath` is applied — a checkout reached through a symlink is the same working tree, so opening it either way must find the same history — and case-folding on Windows, where `C:\Work\Api` and `c:\work\api` are one directory and hashing them separately would split a project in two. macOS is deliberately left alone: `realpathSync` there already returns the directory's real casing, so the spellings converge without folding, and folding would be wrong on the case-sensitive volumes macOS also supports. A path that does not exist yet is not an error — `realpath` throws, and the resolved absolute path is a perfectly good key.

  **`get` is synchronous in the interface**, so the file is read once at construction and held in memory; there is no other way to answer it, and the values are small by design. Writes go through a temporary file and a rename in the same directory, because `writeFile` truncates first and leaves a window where a crash or a second window finds nothing — exactly the corruption the loader then has to recover from. They are queued rather than fired in parallel, because two renames of one file can interleave and the loser's snapshot wins. A corrupt file is renamed aside rather than overwritten: these hold approvals a user granted by hand, and quietly destroying them to recover from a half-written file would be the worse failure. `get` hands out a `structuredClone`, so a caller mutating a returned object cannot change what is held here with no `set` at all.

  **Three of the eight mutations survived on the first run, and all three were the tests' fault rather than the code's.** The escape test fed `join(dir, '..')` to `projectKey` and asserted the result held no separator — but `join` collapses `..` before the function is ever called, so it was asserting that a normal folder name looks like a normal folder name. Nothing can escape the storage root: the basename comes from splitting on separators, so it cannot contain one. What sanitising actually guards is narrower and real — `v2:final` and `what?` are legal directory names on Linux and impossible on Windows, and a leading dot would hide the folder. The concurrency test ran `Promise.all([set, set, set])`, and every `set` completes synchronously before any write begins, so memory already held all three keys and whichever snapshot landed last was whole, queue or no queue; catching that needed an injected `Writer` the test can hold open, asserting that at most one write is ever in flight. And the Windows case rule was dead code on the machine running the suite, so `platform` became a parameter of `projectKey` and the rule is now checked from Linux. Writing that test also cost a wrong assumption: `await Promise.resolve()` does not let the queue start the next write, because resolving a promise with a promise takes several ticks — it needs a `setTimeout` macrotask to drain.

  Reachable from the test runner for the same reason `safety.ts` and `menu.ts` are: no `electron` import, and the user-data directory is passed in rather than asked for. That is worth more here than anywhere else so far, since these functions decide which folder a project's history lands in. 23 tests in `test/desktopStorage.test.ts`, against real files in a temporary directory; 8 new entries in `scripts/mutation-check.mjs`: **86/86**. Suite at **1,343 in 70 files**. Nothing in `main.ts` uses these yet — that is the picker's job.

- [x] **10.24** Project picker: **Open Folder…** opens a native dialog, and each project gets its own window.

  **A native dialog rather than a picker in the UI.** There is no host-to-renderer message for "choose a folder", so building one inside the window would have meant new protocol messages and a React surface the VS Code host will never use — committing the protocol to something only one host can answer. `dialog.showOpenDialog` needs neither, and `BrowserWindow` per project is what VS Code itself does.

  **Identity is `projectKey`, never the path string**, both for the recents list and for "is this already open". That is what makes the two mean what a user means by them: a symlinked checkout, a trailing slash, and two spellings of one Windows path are all one project. Clicking a recent that is already on screen focuses that window instead of opening a second view of the same chat history, which would be two windows writing over each other's storage.

  **`readRecents` guards far more than a list.** `Menu.buildFromTemplate` throws on a bad label, and an exception inside `installMenu()` would leave the app with _no menu at all_ — which on Linux and Windows also means no clipboard accelerators, because the Edit roles are what bind them. A JSON file a user can edit by hand must not be able to cost them <kbd>Ctrl</kbd>+<kbd>V</kbd>, so anything unexpected is dropped rather than repaired. The menu is rebuilt rather than updated whenever the list changes, since an Electron menu is a static structure once `setApplicationMenu` has taken it, and **Open Recent** is disabled rather than hidden when empty: a menu that is a different shape on a first run than on every run after looks broken, where a greyed item explains itself.

  Window titles are disambiguated against what is open _now_ rather than against the recents list — a window should not grow a longer name because of a project closed last week — and every window is retitled when one opens or closes, since opening `~/side/api` is precisely what makes an existing `api` ambiguous.

  **Three bugs, none found by reading the code.** A probe of a real launch showed the renderer's `<title>M.I.T.R.A.M</title>` silently replacing the window title a few milliseconds after `setTitle`, so every window came up named after the app whatever project it held; and `~/work/api` and `~/side/api` both titled `api — M.I.T.R.A.M`, which undoes the entire point of a window per project. The third was a crash: the `closed` handler read `window.webContents.id` to clean up its map entry, but by then the WebContents is destroyed and `window.webContents` is a getter that _throws_ rather than returning undefined, so closing a second window took down the main process with an uncaught-exception dialog.

  **The probe hid that crash, and the user caught it instead.** It piped stderr to `/dev/null` and grepped for its own `PROBE` line, so it discarded both the exception and the non-zero exit and printed plausible JSON while the error dialog sat on screen. The rule that follows is blunt: never discard stderr when probing, and always assert the exit code. The rerun passes on every point with exit 0 — one window at start, two after opening `side/api` with both gaining a parent prefix, still two when the same project is clicked again, three with `notes`, and back to a bare `api` once `side/api` closes — and the regression test was proven by putting the crash back and watching it fail.

  `projects.ts` imports no `electron` and takes `exists` as a parameter rather than calling `fs`, so the list is unit-tested against real behaviour rather than asserted about in source text; the electron-shaped half is what the probe covers. 26 tests, 8 new entries in `scripts/mutation-check.mjs` all caught first time: **94/94**. Suite at **1,369 in 71 files**.

- [x] **10.25** Node implementations of all eight ports (table above). `NodeFilePort` is reused as-is.

  **`PromptsPort` was the one that could not be faked**, and it is the port security invariant #4 is about: an API key must never traverse the renderer on its way to the keychain. In the extension that is free — `showInputBox` is the editor's own window. Here `confirm`, `message` and `openFiles` map onto Electron's native `dialog`, but `pick` and `input` have no native equivalent anywhere in Electron, so they get a window of their own with **its own preload**. Asking in the chat window was the tempting shortcut and is precisely the thing that cannot be done: a key typed there has already passed through the process that renders untrusted Markdown. Sharing `preload.ts` would have been the same mistake one step removed, putting the channel that carries a typed key on `window` in that renderer. Two preloads mean the chat window has no _name_ for it — a stronger guarantee than any check inside a shared handler.

  **Two decisions remove a class of bug rather than guarding against it.** The window is sent labels and answers with an **index**, never an id, and the item is looked up in the caller's own array (`chosen`), so a compromised prompt renderer can at worst choose a different one of the options the user was actually shown — it cannot name a choice that was never offered. And the page is **static markup filled through `textContent`**: labels come from an MCP preset, a server's own name, or a model's output, and a page built by string concatenation would have needed escaping to be _correct_, where this one cannot have the bug at all.

  `validate` runs in the main process on submit, because the rule belongs to a flow in core and a function cannot cross a process boundary. A rejected value keeps the window open with the reason; a cancel closes it. Both are "not accepted", and telling them apart is what stops a cancelled prompt reopening for ever — the mutation that makes a cancel look like a rejection is caught.

  `promptSpec.ts` imports no `electron`, the same split as `safety.ts`, `menu.ts` and `projects.ts` and for the same reason: the decisions worth testing are kept where a test can reach them. 28 tests, 8 new mutation entries, all caught. One mutation is recorded as **deliberately unlisted** — replacing the bounds check with a bare `items[reply.index]` is an equivalent mutant, since out-of-range indexing in JavaScript already yields undefined and `readReply` has guaranteed an integer by then, so no test could ever catch it.

- [x] **10.25a** The composition root: `agent.ts`, pulled forward because ports with nothing behind them do not make a window work.

  The counterpart of `activate()` in `src/extension.ts`, building the same core pieces in the same order. Deliberately **not** a port of `ChatViewProvider`: that class is 1,811 lines and most of them are editor work — diff viewers, tabs, the cursor, a webview's lifecycle — which is why 10C moved the reusable parts into `core/session/` first. What remains here is the host-shaped part: which chat is on screen, how a turn is run, how the answer reaches the renderer.

  **One agent per window, because one window is one project.** It holds that project's chats, its "always allow" rules and the processes it started, none of which may leak into another. Secrets are the exception and shared — a key belongs to the person, so opening a second folder must not ask again. That also keeps the app inside an assumption core still makes: `heldHere` in `mcp/browserProfile.ts`, `thinkingRejected` in `AnthropicProvider.ts` and `tokenCache` in `agent/attachments.ts` are module-level state, and Electron gives each window its own renderer but the **main process is shared**. Running two projects through one agent would need those three audited first.

  `dispose()` on `closed` matters more than it looks: a run in progress holds an abort controller and possibly a dev server the agent started, so dropping the window's map entry without stopping it leaves both running, invisible, until the app quits.

  **Two protocol messages I assumed rather than looked up, and the typechecker caught both.** There is no `board` message from the webview — it is `clearBoard` — and no `userMessage` host event at all: the UI has already drawn the message optimistically, so the host pushes onto `session.display` directly and names the chat with `titleFrom`. Worth recording because both were plausible enough to write without hesitating.

- [x] **10.25b** `shellPath.ts`: adopt the PATH a terminal would have, before any window exists.

  The trap named at the top of this document, and it makes the agent look broken on a machine where everything works. A GUI launch reads none of the user's shell files, so the process inherits a minimal PATH from `launchd` or the desktop session and every version manager's shims are missing: `node` resolves to the system one or to nothing, and the first `run_command` fails with `node: command not found` on a machine whose terminal runs `node` fine. Maddening to diagnose from a bug report, because launching the same binary from a terminal works.

  **`-ilc`, not `-lc`.** `-l` reads `~/.zprofile`, where Homebrew's `shellenv` goes; `-i` reads `~/.zshrc`, where `nvm` and `pyenv init` go. Dropping `-i` is the easy mistake and on an nvm machine it finds no `node` at all. The value is wrapped in delimiters because an interactive login shell prints banners and version notices that would otherwise become part of PATH, and **both** delimiters must be present, so a shell that died mid-print yields nothing rather than a truncated PATH. Merged rather than replaced, shell entries first: Electron and the OS add directories no rc file knows about — a Snap or Flatpak wrapper, an AppImage mount point — and dropping those breaks the app itself.

  Awaited before the first window, since a run started in the first second must not get the unfixed environment, but capped at five seconds and failing to _no change_: a hung rc file must not trade a degraded app for no app. The spawn is injected, so the 25 tests describe what a shell printed without ever starting one. 11 mutation entries, all caught.

- [x] **10.26** IPC bridge: `HostToWebview`/`WebviewToHost` over `ipcMain`/`ipcRenderer`, validated with the existing `isWebviewToHost`. The bridge, the validation and the two channels were in place from 10.25a; what this step added is MCP, which was the last part missing.

  **One `McpManager` per window, as the extension has one per VS Code window.** That is safe in a shared main process for a reason worth stating: `heldHere` in `browserProfile.ts` is module-level precisely so that two servers in one process never claim the same browser profile. The server list is user-scope and shared by every project; whether a project may _run_ them is per project, in host state, asked once. A change made in one window is pushed to the others, because a write through one window's config port is not seen by another's listeners. `startAll` reconciles against current settings anyway, so even without that push the next run would be right; the push keeps the panels right too.

  **The trust prompt moved into core** as `mcp/trustPrompt.ts`, through `PromptsPort`, rather than being a second copy of the extension's `showWarningMessage` version. It has three outcomes, and the one that is easy to get wrong is the third: Start and Never are remembered, but a dismissal starts nothing _and is forgotten_. A dialog closed by accident must neither run a program nor switch MCP off for the project for good.

  **That rule exposed a bug in the desktop `PromptsPort.message`.** With actions, `cancelId` pointed at the _last action_, so pressing Escape on "Start servers / Never for this project" would have answered Never. Nothing had called `message` with two actions before, so it had never shown up. A dialog with actions now gets its own Cancel, and the button logic lives in `promptSpec.ts` as `messageButtons`/`messageAnswer` so a test can reach it.

  **Verified in a running window against the fake model and a real stdio server** (`scripts/mcp-smoke-server.js`; the fake model gained an `ECHO <TAG>` keyword that calls `mcp__smoke__echo`). With trust granted: the server connected, the run was offered 16 tools instead of 14, the call asked for approval and ran, the panel listed the server, and closing the window killed the server process. Without trust: the native dialog appeared, Escape (pressed with `xdotool`) dismissed it, no server started, no MCP tool was offered, and nothing was written to the project's state. **Not verified:** browser sign-in. It is wired (`shell.openExternal` through the scheme allowlist, the loopback redirect needing no forwarding here), but exercising it needs a real OAuth server and an account, so it is untested in this window.

  Also fixed: the MCP panel told desktop users their keys were in "VS Code's secret storage". It now says "this machine's secure storage", which is true for both hosts. Two stale Figma mutations (written for the token-header preset that OAuth replaced) were replaced, and the preset suite was pointed at `test/mcp/presets.test.ts`; it had been running `test/addServerFlow.test.ts`, which is why the replacement first survived. 9 new tests, 4 new mutations: **137/137**. Suite at **1,518 in 77 files**.

- [x] **10.27** Replacements for the editor-only features: an in-app diff panel, process output, `shell.openPath` for "open file", and no `insertAtCursor`.

  **The diff panel had nothing to show until the change tracking was wired.** The window's agent recorded each file a chat touched but sent neither `checkpoint` nor `chatChanges`, kept no per-call change log, and silently dropped `revert`, `revertChat`, `revertChatFile` and `keepChatChanges`. So in the window there was no changed-files panel, no Undo, and no "undo a whole chat", which the _Done when_ line below names. All of that is now ported from `ChatViewProvider`. Files a chat created go to the recycle bin on revert, through `SystemPort.trash`, and reverting everything asks first in a native confirm.

  **The panel is `diff.html` built as `DiffPanel`**: a sheet from the right, side by side or unified, with Allow and Reject in its footer while the change it previews is still pending (`isPendingApproval`, which also covers a sub-agent's calls). Both sides are snapshots, so it is read-only, which is the one thing VS Code's diff editor does that this cannot. The host reads both sides and sends them in a new `diff` message, so `showDiff` is answered by the agent and not by `EditorPort`. Above 1 MB per side the panel says the change is too large, and Allow and Reject still work. The diff itself is `core/diff/lineDiff.ts`: the same trim-then-LCS that `diffCounts` already trusted, extended to say _which_ lines changed. A randomized test checks that it rebuilds both files exactly and agrees with `diffCounts`. No syntax colours yet: highlighting line by line breaks multi-line strings and comments, so it needs its own approach.

  **Found while wiring it: `openFile` was not confined to the project.** `main.ts` passed the renderer's path straight to `shell.openPath`. The UI sends project-relative paths, so they resolved against the app's working directory and never opened. Worse, a compromised renderer could ask the OS to open any file on the machine, and on Windows `shell.openPath` _runs_ an executable. It now goes through `resolveInWorkspace` in the agent, as the extension does. A finished edit's "View diff" link was also ungated, so in the window it was a dead button; it now follows `showDiff`.

  **Process output stays the text panel, not xterm.js.** `LiveLog` already strips colour codes, redraws carriage returns and follows the newest line, and the dock already shows it. xterm.js would add colour, but its renderer injects `<style>` elements, and this window's CSP is `style-src 'self'` with no `unsafe-inline`. Loosening the CSP of a window that renders untrusted Markdown, just for colour, is the wrong trade. Revisit only with a nonce-based CSP.

  **Verified in a running window** against the fake model (new `EDIT <TAG>` keyword): View diff on a pending edit opened the panel; both layouts rendered; Allow from the footer approved it and closed the panel; the finished card's diff and the whole-chat diff both opened without Allow/Reject; Escape closed the panel without stopping the run; Revert all asked natively, then put the file back. **One bug only the screenshot showed:** the hunk header is the table's first row and spans every column, so with `table-layout: fixed` the six columns split the width equally and the line numbers took a sixth of the panel each. A `<colgroup>` fixes it, and a test now guards it.

- [x] **10.28** Voice gets simpler, but only in one of its two modes, and the reason it is not both was measured rather than assumed.

  **Browser mode cannot run in the window.** Chromium's speech recognition exists in Electron, starts, reports `audiostart`, then fails with `error: network`. It depends on Google's speech service, which only Google's own Chrome builds carry keys for. So browser mode, the default, still opens the localhost page in the user's real browser, exactly as the extension does, through `startVoiceSession` and `shell.openExternal`. **Endpoint mode now records in the window**: the host answers `voiceStart` with a new `voiceRecord` message; the window records with `getUserMedia`, stops after a pause in speech or when the mic is clicked, encodes 16 kHz WAV, and sends it back as `voiceAudio`. The main process adds the key and transcribes it, so the key never reaches the renderer. No localhost server, no browser tab. The extension is unchanged: it never sends `voiceRecord`.

  **The same probe found a wider hole: Electron grants every browser permission by default.** With no handler installed, `getUserMedia` got the microphone with no prompt, and the camera, location and notifications would have gone the same way, in the window that renders untrusted Markdown. `permissionAllowed` in `safety.ts` now denies everything except the microphone, audio only, and only while that window's agent has a recording in progress (`micAllowed`, set by `allowMic` and cleared on every way a dictation ends, and when the window closes). Both of Chromium's routes are covered: the request handler and the check handler.

  **Audio is accepted only when it was asked for.** A renderer cannot make the host send audio to an endpoint, with the user's key attached, by posting some: `voiceAudio` is ignored unless a recording is pending. It is validated twice, once by the protocol (base64, starts `RIFF`, under 16 MB, the limit now shared with the voice server) and once more before the network (`looksLikeWav`). The encoder and the silence rule are in `core/voice/wav.ts`, pure and tested; the page's own script keeps its copy because it is served without a bundler. **Set Voice API Key…** is in the app menu, through the key window, since there is no command palette.

  **Verified in a running window** with Chromium's fake microphone and a transcription route on the fake API. Before any dictation, the microphone and camera were refused (`NotAllowedError`) and notifications `denied`. A `voiceAudio` nobody asked for produced no request. Clicking the mic recorded, clicking again sent a 93 KB WAV, and the endpoint's text landed in the composer, unsent, for review. Afterwards the microphone was refused again. **Not verified in the window:** browser mode. Its code is the extension's and only the opener differs, but running it opens the user's real browser, so it was not driven headlessly. Also untested: the menu item, since a native menu cannot be clicked over CDP.

- [x] **10.29** Menus, shortcuts, one running copy, and a package that holds only what it should.

  **Shortcuts do not fight.** The app menu owns three accelerators: New Chat (`CmdOrCtrl+N`), Open Folder (`CmdOrCtrl+O`) and Settings (`CmdOrCtrl+,`), plus the standard Edit, View and Window roles. An audit of the UI found no Ctrl/Cmd bindings of its own. It uses plain keys only: Enter, Escape, arrows. So nothing is claimed twice. The session rail's New Chat hint reads `⌘N` on a Mac and `Ctrl N` elsewhere. **Set Voice API Key…** (from 10.28) sits under Settings.

  **One copy of the app.** Two copies would share one user-data directory and write over each other's chats and keys. `main.ts` takes `app.requestSingleInstanceLock()`; a second launch quits at once and hands its argv to the first through `second-instance`. `folderFromArgv` (in `projects.ts`, tested) reads the folder from it: the last argument that is not a Chromium switch, after one leading argument when packaged and two in development, resolved against the _second_ launch's working directory, so `mitram .` means the folder it was typed in. That folder goes through `openProject`, which checks it, focuses the window already open on it, or opens one. With no folder, the existing window is restored and focused. The first launch reads its own argv the same way, and macOS `open-file` events that arrive before the app is ready are held until it is.

  **What ships.** `npm run dev:desktop` builds the UI and starts the app. `npm run package:desktop` builds the UI, compiles the app with `--production` (minified, and with **no source maps**, which would have carried the source back into a package whose config keeps it out; old maps are deleted first), stages it, and runs electron-builder. On Linux that gave a 108 MB AppImage and a 75 MB deb. Listing `app.asar` showed the compiled bundles, the UI's CSS, the HTML pages, the window icon and `package.json`, and nothing else: no `.ts`, no `.map`, no `node_modules`.

  **Verified.** In development, a second launch with `.` from another folder exited in under a second with code 0, and the first instance opened a window on that folder. A third launch naming the same folder focused that window and did not open a duplicate. **The packaged binary** (`release/linux-unpacked/mitram`) then ran the same scenarios as the dev build: chat, an approval, a file written, the key kept out of the settings file, and the diff panel through to Revert all. **Deferred, as planned:** auto-update, code signing and notarisation. **Not built here:** the macOS `dmg` (it needs a Mac) and the Windows installer. Their electron-builder targets exist but have not been run.

- [x] **10.30** Docs. `README.md` has a **Desktop app (preview)** section covering what it is, how to build and run it, where its settings and keys live, opening a folder from a terminal, and what differs from the extension. The development commands gained `dev:desktop` and `package:desktop`. `CHANGELOG.md` has an _Unreleased_ entry for the app and for the extension-facing changes since 0.9.0: header-named MCP keys, Figma via OAuth with its migration, the OpenPencil preset, and the on-disk index cache. `docs/RELEASING.md` covers the second artefact: building per platform, checking the asar contents, a first-run check of the packaged binary, and signing and auto-update as the two things still missing. `packages/desktop/README.md` no longer lists MCP and diffs as missing.

  Two claims in `README.md` had stopped being true and were corrected on the way. The Privacy section said the search index is "kept in memory only", which the on-disk cache changed. The MCP section listed presets without OpenPencil, and said a header key is always `Authorization: Bearer`. The command-line claim was checked against the built `.deb`: its post-install script links `/usr/bin/mitram`, and an AppImage has no such link, so the README says so.

**Done when:** you can open a folder in the desktop app, chat, have the agent read and edit files,
run commands with approvals, use an MCP server (Playwright included) and undo a whole chat — all
with no VS Code installed.

## Security invariants to preserve

These are enforced today by how VS Code works. After the move they are core's responsibility and
each needs a test:

1. **MCP server definitions are user-scope only** (`settings.ts:92-94`, `McpConfigStore.ts:29`). A
   cloned repo must never be able to make the agent spawn a process. Desktop: `.mitram/settings.json`
   in a project is read for ordinary settings and **ignored** for `mcpServers`.
2. **`agenticMode` and `autoApproveAll` are user-scope only** (`settings.ts:101-102`). Same reason.
3. **Command allow-rules and MCP trust are host state, never project files**
   (`commandRules.ts:15`, `mcpTrust.ts:5`). Desktop keeps them in `userData`, keyed by project —
   not in the project folder, where they could be committed or shipped.
4. **API keys never traverse the renderer** (`ChatViewProvider.ts:292-303`). `PromptsPort.input`
   must be a native window on desktop, not a webview modal.
5. **Path containment**: `resolveInWorkspace` (`workspaceGuard.ts:14`) assumes exactly one root.
   The desktop window model (one project per window) matches that; do not loosen it.
6. **Renderer isolation**: `contextIsolation` on, `nodeIntegration` off, preload exposes only
   `{post, subscribe}`, and every inbound message is validated with `isWebviewToHost`.

## Risks and how they are handled

| Risk                                          | Handling                                                                                                                                                                                                                                                                                                                                                                |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The `ChatViewProvider` split stalls half-done | 10C moves one responsibility per step, each compiling and shipping. No refactor branch.                                                                                                                                                                                                                                                                                 |
| Import churn hides a real change              | 10A–10B are mechanical; review by `git diff --stat` and the rule that no test file changes except for import paths.                                                                                                                                                                                                                                                     |
| Run queueing/steering breaks silently         | Done in 10.14, but not the way this row planned: the logic could not run in a test before it was extracted. Extracted verbatim, then 28 characterisation tests, then `scripts/mutation-check.mjs` to prove they have teeth (8/8). Re-run it after touching `RunQueue`.                                                                                                  |
| `process.env` differs in a GUI-launched app   | A GUI launch has no shell PATH (nvm, pyenv, homebrew break). Desktop must resolve the login shell's environment at startup, and the health check must report the PATH it is using. Known Electron trap.                                                                                                                                                                 |
| One process, several projects                 | Module-level singletons assume one agent per process: `heldHere` (`browserProfile.ts:90`), `thinkingRejected` (`AnthropicProvider.ts:89`), `tokenCache` (`attachments.ts:77`), and `ProcessManager`'s `p1, p2…` ids. **One window = one project = one renderer, and one agent context per window.** Do not run two projects in one main process without auditing these. |
| Browser-profile slot locking                  | `browserProfile.ts:97-130` claims numbered slots with a pid lock assuming "one VS Code window = one slot". Desktop windows must claim slots the same way or two apps will fight over a Chromium profile.                                                                                                                                                                |
| Secrets on Linux without a keyring            | `safeStorage.isEncryptionAvailable()` is false on plenty of Linux setups. Warn loudly and store plaintext in `userData` with 0600, or refuse and require an env var. Document it.                                                                                                                                                                                       |
| Scope creep into SaaS                         | This plan is explicitly a local BYO-key dev tool. Accounts, sync and cloud runs are a different plan.                                                                                                                                                                                                                                                                   |
| Two artefacts to release                      | `docs/RELEASING.md` gets a desktop section; the extension release process does not change.                                                                                                                                                                                                                                                                              |

## Later

Nothing below is in Phase 10, and none of it requires moving anything this plan places.

- **Phase 11 — `packages/agent-server/`**: core behind a local WebSocket speaking the same
  `HostToWebview`/`WebviewToHost` protocol, with auth on the loopback socket. This is the single
  piece that unlocks both of the next two.
- **Phase 12 — `packages/web/`**: `packages/ui` with the `websocket` transport and the standalone
  theme, pointed at a local agent server. No file system in the browser — `readFiles` and
  `attachFileData` go over the socket.
- **Phase 13 — `packages/mobile/`**: React Native. Reuses ~990 lines of already-pure logic
  (`protocol`, `displayReducer`, `steps`, `activity`, `slashCommands`, `board`, `markdownChunks`)
  plus the hooks extracted in 10.20. Views are rewritten; `images.ts` needs a native equivalent
  producing the same `ImageAttachment` shape. Realistically a monitor-and-approve client for a
  machine running the agent server, not a place to run a shell.
- **Desktop diagnostics**: a `DiagnosticsPort` over `tsc --noEmit` / `eslint --format json` /
  `ruff`, so `get_diagnostics` works outside the editor.
- **M.I.T.R.A.M as an MCP server** (already noted in `docs/mcp-plan.md`, "Later") — easier once
  core stands alone.

- [x] **10.31** The endpoint is entered in the app. Until now a first run meant finding a JSON file and knowing its keys. The **Providers** screen of the trusted settings window from Decision 2 is now built: endpoint, model and key for Azure AI Foundry, and endpoint, models, API version and key for an OpenAI-compatible endpoint. It opens by itself when neither endpoint is set, and from **File → Settings…** and the chat's settings button after that. The chat's **Set API key** opens it on the provider serving the model in use; it replaces the key prompt.

  **A third window with a third preload,** for the reason in Decision 2: what this window writes decides where the key is sent, and the chat window renders untrusted Markdown. The bridge has `ready`, `send` and `receive`, and no request returns a key. Every request is checked by `readRequest` in `settingsSpec.ts` (no `electron` import, so tested) before anything is written. An endpoint must be `https` unless it is on this machine, checked on **Save** as well as on **Test**. The Foundry endpoint had no such check anywhere until now; only the OpenAI one did. Control characters, credentials in the URL and oversized values are refused. **A save refuses to overwrite a settings file that does not parse**: `ConfigPort.update` writes the whole file from what it read, and a hand-edited file with one trailing comma reads as empty, so saving would have replaced it with two settings.

  **Test connection** runs on Save and on request, never at start-up: one request with `max_tokens: 1`, reasoning off, through `resolveProvider` with the other provider's endpoint blanked so the test cannot go to it. Failures are put in plain words (rejected key, not found, unreachable, timeout after 30 s, certificate), and the key is cut out of any server text that echoes it.

  **Verified in a running window** from a first run with no endpoint. The window opened by itself with the welcome and the cursor in Endpoint, and with no `require`, `process` or chat bridge in the page. `http://evil.example.com/` was refused on Save, with nothing written to settings or the keychain. A wrong key was saved, tested, and answered "The key was rejected (401)." The right key answered "Connected. fake-model answered in 24 ms." The settings file then held the endpoint and model beside the settings already there, the key was encrypted, and no plain key was in either file. With a trailing comma added to the settings file, Save was refused and the file left byte for byte. Escape closed the window; the chat then showed the saved model and answered. The chat's settings button reopened the window with the endpoint filled in and no welcome. In the ordinary scenario, **Set API key** opened the window with the cursor in the Foundry key field.

  **Not verified this time: Revert all** in the diff scenario. Its native confirm did not take the synthetic Return. The 10.29 package, which predates this change, failed the same way in the same session after passing earlier in the day. This is a Wayland session, where an X window cannot take keyboard focus from a native one, so the driver's key press depends on what has focus on the desktop. The revert path was not changed. **Not built:** the Approvals, Editor and Notifications screens, keys from `MITRAM_API_KEY` and its siblings, and a model picker in the chat.

- [x] **10.32** The window shell from the mockup: a title bar the page draws, in place of the OS frame and its menu bar. App name on the left, which opens the application menu; a pill in the centre naming the folder and branch, which opens the folder menu (open folders with this one marked "this window", recents not already open, Open Folder…); and the platform's own window controls. `titleBarStyle: 'hidden'` with Electron's `titleBarOverlay` on Linux and Windows, coloured from the theme and recoloured when the OS theme changes, and the traffic lights on macOS, so minimise, maximise, close, snapping and double-click are the OS's, not ours. The page lays out around the controls with the Window Controls Overlay variables. The header under it is gone in the window, since the rail holds every control it had; the sidebar keeps it unchanged. Delete moved onto each chat row and now asks first, because it also stops that chat's run and processes. The folder pill moved from the rail to the title bar. Both menus are native and built by the main process: the page sends only `showAppMenu` / `showWorkspaceMenu` with a position, which the protocol checks.

  **The model no longer says it is in VS Code.** The system prompt hardcoded "running inside Visual Studio Code" for every host, and a desktop user was told exactly that. `PromptEnv` has a `host`; the desktop agent passes `'desktop'`; the extension's prompt is byte-identical, which a test pins.

  **Verified in a running window:** the overlay is active (Electron reports a 1344 px title area in a 1440 px window, and the page keeps the other 96 px clear), the page gets the full window height with no menu bar, there is no header and no rail pill, the bar is 36 px with the rail starting at 36, and a click on a chat's delete leaves the chat in place until the confirm is answered. Screenshots matched the mockup's shell; two global-button styles that made the app name and the rail's footer rows look like filled, centred buttons were fixed after seeing them. **Not verifiable here:** Ctrl+N with the menu bar hidden. A CDP key press does not reach Electron's menu accelerators even on the 10.31 build that still has its menu bar, so the test cannot tell; it needs a real key press. The window controls themselves are drawn by Electron outside the page, so CDP screenshots do not show them either.

  **Not built, by decision:** Automations, Plugins, Skills, Overview, the Archive and "Interactive / Manual permissions" from the mockup have no feature behind them and stay absent. The rest of the mockup's layout — the empty state, the left rail as drawn, an always-visible right rail with tabs, a fuller status bar — is not built yet.
- [x] **10.33** The settings window's other three screens, with what is behind them. **Approvals:** the Agentic mode and Approve everything switches, and this project's always-allowed commands with **Remove**. The desktop agent used to drop `setAgenticMode`, `setAutoApproveAll` and `managePermissions`, so the composer's Agentic and Auto buttons did nothing; they now write the user settings, every window's buttons follow, turning on Approve everything answers prompts already waiting in every chat, and `/permissions` opens this screen. The rules listed are those of the project in the window Settings was opened from, and Remove names the rule, never an index. **Editor:** an `editorCommand` setting (`code -g {path}:{line}`, `subl …`, `idea --line {line} {path}`) for what a click on a file name runs. It is in `USER_ONLY_SETTINGS`, as a desktop-only addition the drift test now allows for. `editorCommand.ts` splits the template into arguments first and substitutes the path and line afterwards, then starts the program with `shell: false`, so a file name with spaces, quotes or `;` stays one argument. A command that will not start is reported in a dialog that offers the default app, not quietly replaced by it. On Windows the program has to be named as an `.exe`, since `code` there is a batch file and Node will not start one without a shell. **Notifications:** system notifications for an approval, a finished run (of at least eight seconds), a pause and an error, when the chat's window is not in front, using core's `chooseChannel` with no remote and no in-app channel. Clicking one brings the window forward on that chat. On Linux the body is escaped, because the notification server draws a subset of HTML and the body carries a model-written chat title. The switch writes `off`, and on again restores the default, or keeps `always` for someone who chose it in the file.

  **Verified in a running window:** an "Always allow" rule from a real approval showed up on Approvals, opened by `/permissions`; the switch wrote `agenticMode` and the composer's button followed, and the composer's button wrote it back; an edit waiting for approval was answered when Approve everything was turned on; Remove emptied the list. `code -g` was refused with "Include {path}"; a real command received `--goto <project>/a b; touch PWNED.txt.txt:12` as one argument and nothing else ran; a path outside the project ran nothing; a missing program was reported (`spawn … ENOENT`). The notification switch wrote `off` and back, `always` survived the switch, and an approval with `always` set was shown (`notified: approval` in the log). **Not verifiable here:** whether GNOME draws the notification and that clicking it switches the chat, since the session bus does not let a monitor see GNOME Shell's traffic and CDP cannot click a notification; and the "when away" case, since under Wayland a page brought to the front does not take the OS focus from the chat window.
