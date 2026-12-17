# M.I.T.R.A.M Implementation Plan

Standalone VS Code coding agent with its own webview UI. Chat + agent only (no ghost text in MVP).
Work top to bottom. Don't start a step until the previous step's **Done when** is true.

## Stack

- TypeScript, VS Code Extension API
- Bundler: esbuild (extension host), Vite + React (webview)
- Model: Claude API via `@anthropic-ai/sdk` behind a `ModelProvider` interface
- Tests: vitest (unit), `@vscode/test-electron` (integration)
- Package: `@vscode/vsce`

## Target folder structure

```
M.I.T.R.A.M/
├── package.json              # extension manifest + contributes
├── esbuild.js
├── src/
│   ├── extension.ts          # activate(), register commands/views
│   ├── webview/
│   │   ├── ChatViewProvider.ts   # hosts the webview, message bridge
│   │   └── protocol.ts           # typed host<->webview messages
│   ├── agent/
│   │   ├── AgentLoop.ts          # plan -> tool -> observe loop
│   │   ├── SystemPrompt.ts
│   │   └── ContextBuilder.ts
│   ├── providers/
│   │   ├── ModelProvider.ts      # interface
│   │   └── AnthropicProvider.ts
│   ├── tools/
│   │   ├── Tool.ts               # interface + registry
│   │   ├── readFile.ts  listDir.ts  searchFiles.ts
│   │   ├── editFile.ts  createFile.ts
│   │   ├── runCommand.ts  getDiagnostics.ts
│   │   └── approval.ts
│   ├── safety/
│   │   ├── workspaceGuard.ts     # path boundary checks
│   │   ├── commandPolicy.ts      # denylist / allowlist
│   │   └── checkpoints.ts        # undo per agent turn
│   └── storage/  secrets.ts  sessions.ts  settings.ts
├── webview-ui/               # Vite + React app
│   └── src/ App.tsx  components/{Message,ToolCard,DiffCard,Composer}.tsx
└── test/
```

---

## Phase 0: Scaffold (days 1-3)

- [x] **0.1** Install Node 20+, run `npx yo code` (TypeScript, esbuild). Name: `mitram`.
- [x] **0.2** Set up git (`git init`), `.gitignore`, ESLint, Prettier.
- [x] **0.3** Register a sidebar view container in `package.json` (`viewsContainers.activitybar` + `views`, type `webview`).
- [x] **0.4** Create `ChatViewProvider` implementing `WebviewViewProvider`. Set a strict CSP with nonce; load the built webview bundle via `asWebviewUri`.
- [x] **0.5** Create `webview-ui/` with Vite + React. Build output to `webview-ui/dist`. Add npm scripts: `dev`, `build`, `watch`.
- [x] **0.6** Define `protocol.ts`: discriminated unions for `HostToWebview` and `WebviewToHost` messages (`sendMessage`, `streamDelta`, `streamEnd`, `toolCall`, `error`, ...). Add a tiny typed `postMessage` wrapper on both sides.
- [x] **0.7** Add F5 launch config; confirm the panel opens in the Extension Development Host.

**Done when:** typing in the webview round-trips to the host and echoes back.

## Phase 1: Chat MVP (week 1-2)

- [x] **1.1** `ModelProvider` interface: `stream(messages, tools, signal) -> AsyncIterable<Event>` where events are `text_delta | tool_use | stop | usage`.
- [x] **1.2** `AnthropicProvider`: implement with streaming; map SDK events to your event type. Read `claude-api` docs for current model IDs and params; make the model name a setting.
- [x] **1.3** API key: command `MITRAM: Set API Key` -> `context.secrets.store`. Never log keys.
- [x] **1.4** Wire the composer -> host -> provider -> `streamDelta` to the UI. Add a Stop button (AbortController).
- [x] **1.5** Render markdown with code highlighting (`react-markdown` + `shiki` or `highlight.js`). Code block actions: Copy, Insert at cursor.
- [x] **1.6** Context attachments: auto-attach active file path + selection; `@file` picker in composer (use `workspace.findFiles`).
- [x] **1.7** Session persistence: save messages to `globalStorageUri` JSON; sessions list, New chat, delete.
- [x] **1.8** Error states: no key, network failure, rate limit, with a retry button.

**Done when:** you can hold a streamed multi-turn conversation about the open file, stop mid-stream, reload the window, and see history.

## Phase 2: Agent core (week 3-5)

- [x] **2.1** `Tool` interface: `{ name, description, inputSchema (JSON Schema), requiresApproval, run(input, ctx) -> result }`. Central `ToolRegistry`.
- [x] **2.2** `workspaceGuard`: resolve every path against workspace root, reject `..` escapes and symlinks leaving the root. **All tools must go through it.**
- [x] **2.3** Read-only tools: `read_file` (with line ranges, size cap), `list_dir`, `search_files` _(implemented as a Node directory walk, not ripgrep)_, `get_diagnostics` (`languages.getDiagnostics`).
- [x] **2.4** `AgentLoop`:
  1. send messages + tool defs
  2. collect `tool_use` blocks
  3. run tools (parallel if independent)
  4. append `tool_result`s
  5. repeat until `stop` with no tool calls
     Guards: max 25 iterations, abort signal, per-tool timeout, catch tool errors and return them as `is_error` results (don't crash the loop).
- [x] **2.5** UI `ToolCard`: name, input summary, status (running/ok/error), expandable output.
- [x] **2.6** Write `SystemPrompt`: role, tool-use guidance (read before edit, small edits, verify with diagnostics), workspace info, OS, date.
- [x] **2.7** `edit_file` tool: `{ path, old_string, new_string }`, exact match, must be unique, else return an error telling the model to add context. `create_file` for new files. Apply edits via `WorkspaceEdit` so undo works in the editor.
- [x] **2.8** `run_command`: run via VS Code terminal shell integration (`onDidEndTerminalShellExecution`) or fallback to `child_process` with a timeout and output cap (truncate the middle).

**Done when:** "add a unit test for function X" works end to end: the agent searches, reads, edits, runs the tests, and fixes a failure.

## Phase 3: Safety and trust (week 5-6)

- [x] **3.1** Approval gate: reads auto-run; edits and commands pause the loop and show Approve / Reject / Always allow in the webview. Rejection is returned to the model as a tool result.
- [x] **3.2** Diff preview: for `edit_file`, open `vscode.diff` against a virtual document (`TextDocumentContentProvider`) before applying; apply only on approval.
- [x] **3.3** `commandPolicy`: denylist (`rm -rf /`, `sudo`, `curl | sh`, force push, etc.), always require approval for anything not on the allowlist; setting to configure.
- [x] **3.4** Checkpoints: before each agent turn that edits files, snapshot the touched files in memory/storage; add a "Revert this turn" button.
- [x] **3.5** Treat tool output as untrusted: file contents and command output can contain prompt injection. Keep them in `tool_result` blocks only, and never auto-approve based on their content.
- [x] **3.6** Settings: auto-approve reads (default on), auto-approve edits (default off), skip approval prompts for edits and commands (default off; blocked commands remain blocked), max iterations.

**Done when:** no file write or command executes without the approval your settings require; revert restores files exactly.

## Phase 4: Context quality and cost (week 7-8)

- [x] **4.1** Token budgeting: count tokens (SDK token counting endpoint or estimate); show usage in the UI.
- [x] **4.2** Context management: truncate large tool results, drop/summarise oldest turns when over ~70% of the window.
- [x] **4.3** Prompt caching: mark the system prompt + tool definitions as cacheable; confirm cache hits in usage stats.
- [x] **4.4** Project instructions: load `MITRAM.md` from the workspace root and append it to the system prompt.
- [x] **4.5** `ContextBuilder`: include open editor tabs, git branch + short `git diff --stat`, and recent diagnostics.
- [x] **4.6** Eval harness (`test/evals/`): 20-30 small tasks in fixture repos with pass/fail checks (tests pass, file contains X). Run before every release to catch regressions.
- [x] **4.7** Pre-analysis retrieval: a local keyword index (BM25, identifiers, word forms, synonyms) attaches likely-relevant files and excerpts to each message, with a gate for chatter, a "related files" card, and `npm run bench:retrieval`. Results and limits: [`docs/code-retrieval.md`](docs/code-retrieval.md). _(on independently written requests it is no better than one well-chosen search yet; measuring the agent effect is next)_

**Done when:** a 50-turn session on a mid-size repo doesn't overflow, and eval pass rate is recorded as a baseline.

## Phase 5: Polish and release (week 9-10)

- [x] **5.1** Model picker + settings UI (model, max tokens, temperature if applicable). _(model list is configured, not fetched: Foundry has no models endpoint; temperature skipped because current Claude models reject it)_
- [x] **5.2** Plan mode: agent proposes a plan, the user approves, and then it executes with edit tools enabled.
- [x] **5.3** Slash commands in composer (`/clear`, `/undo`, `/plan`, `/model`).
- [x] **5.4** Keyboard shortcuts, theme-aware styling (use VS Code CSS variables), accessibility pass.
- [x] **5.5** Opt-in telemetry and error reporting; privacy statement in README. _(done as local redacted logs, a diagnostics command and a privacy statement; there is no network telemetry because there is no endpoint to send it to)_
- [x] **5.6** Tests: unit tests for tools + `workspaceGuard` + `commandPolicy` (security-critical, aim for high coverage); integration test that drives the agent against a fake `ModelProvider`. _(safety modules ~98% line coverage, everything testable ~95%)_
- [x] **5.7** Package: icon, README with GIFs, CHANGELOG, `vsce package`, install the `.vsix` locally on a clean profile. _(packaged and the shipped bundle activates under a stubbed vscode; still to do: a real install on a clean profile, README screenshots/GIFs, LICENSE)_
- [ ] **5.8** Publish to the VS Code Marketplace and Open VSX.

**Done when:** a stranger can install the `.vsix`, add a key, and complete a task without help.

## Phase 6: Long-running tasks

- [x] **6.1** Plan board: `update_board` tool, per-chat board saved with the session, shown live in the UI, and appended to every request after the cache breakpoint so it survives trimming.
- [x] **6.2** Verify before done: a run tracker notices unverified edits and unfinished tasks and sends the agent back (max two reminders, skipped if the user refused a check).
- [x] **6.3** Budgets: step and time limits that pause with a Continue button; Continue keeps the revert point.
- [x] **6.4** Stuck detection: warn on the third identical result, stop on the fifth.
- [x] **6.5** Summaries instead of dropping old turns (rolling, falls back to dropping).
- [x] **6.6** Five longer eval tasks, including one that only passes if the agent runs the tests.
- [ ] **6.7** Run the eval set against the real deployment and save a baseline; try a real 50-step task.

**Done when:** the baseline shows the long tasks passing on your model.

## Phase 7: MCP client

Connect to user-configured MCP servers and expose their tools to the agent loop as ordinary
`Tool` objects. Full design, file layout and risks: **[`docs/mcp-plan.md`](docs/mcp-plan.md)**.

- [x] **7.0** Add `@modelcontextprotocol/sdk` to `dependencies`; confirm esbuild bundles it for `node20` with no dynamic-require warnings before building on it.
- [x] **7.1** `mitram.mcpServers` setting (scope `application`) + `src/mcp/config.ts`: validate entries, `${env:NAME}` expansion, secrets via `SecretStore`.
- [x] **7.2** `McpClient`: connect (stdio, streamable HTTP **and SSE**) with timeouts, `listTools`, `callTool`, status, `close()`.
- [x] **7.3** `mcpTool.ts`: wrap an MCP tool as a `Tool` (`mcp__<server>__<tool>`, args in the preview, text flattening, truncation, server errors → `is_error`).
- [x] **7.4** `McpManager`: lifecycle, parallel lazy connect, restart on settings change, dispose kills every child process.
- [x] **7.5** `createRegistry(mcp)` (async) used by `ChatViewProvider.run()`; cap total MCP tools; plan mode still filters them out.
- [x] **7.6** Safety: per-workspace trust prompt, `isAutoApproved` branch for `mcp__…`, `mitram.blockedMcpTools`, untrusted-output line in the system prompt, argument-free logging.
- [x] **7.7** UI: MCP badge on tool cards, server status + Reconnect, `/mcp` slash command, protocol validators and tests.
- [x] **7.8** README + CHANGELOG + smoke tests driving real spawned servers (`npm run smoke:mcp`, `npm run smoke:mcp:playwright`).
- [x] **7.9** _(added)_ **MCP servers panel** in the chat view — add, remove, enable, set an API key, reconnect — with the add wizard and key prompt in the extension host, plus a preset catalogue (Playwright, GitHub, Filesystem, Atlassian, PostgreSQL, Sentry).

**Done:** a configured server's tool runs end to end behind an approval gate, a failing server
never breaks a run, no child process survives `deactivate()`, and with zero servers configured
nothing about today's behaviour changes. Verified by 147 unit tests plus two smoke tests against
real spawned servers (a local stdio server and `@playwright/mcp`, 25 tools).

## Phase 8: Sub-agents

Hand a self-contained piece of work to a sub-agent with its own context, tools and brief, so a
long investigation does not fill the main conversation. Only the final report comes back.

- [x] **8.1** `delegate_task` tool: validated input, `explore` / `implement` modes, preview badge saying whether the sub-agent can change anything.
- [x] **8.2** `subagents.ts`: a `Slots` semaphore for parallelism (`mitram.maxParallelSubagents`, 3 by default), releasing its slot on failure and on abort.
- [x] **8.3** Tool scoping: `subagentTools()` gives `explore` read-only tools only, and never hands any sub-agent the plan board or `delegate_task` itself, so work cannot fan out without end.
- [x] **8.4** `buildSubagentPrompt()`: a brief-only history, no knowledge of the main conversation, and a report as the final reply.
- [x] **8.5** UI: nested tool cards indented under the delegation card, with a queued note while a sub-agent waits for a slot.
- [x] **8.6** Settings `mitram.subagents` and `mitram.maxParallelSubagents`; plan mode offers `explore` only.
- [x] **8.7** 34 unit tests covering concurrency, slot release on throw and abort, tool filtering, input validation and report assembly.

**Done:** sub-agents run in parallel behind the same approval gates as the main agent, cannot
recurse or touch the board, and are told to be verified rather than trusted.

## Phase 9: Chat experience

Make the conversation the main thing on screen, let work carry on in the background, and show
everything the agent changed in one place. Phases run in order; items inside a phase are independent.

**Phase 9A: transcript (webview only)**

- [x] **9.1** Quieter secondary content: tool cards, reasoning and step lines at 0.7 opacity; approvals, failures, hover and focus at full strength; off in high-contrast themes.
- [x] **9.2** Reasoning: follows the newest text while streaming, folds when done, and says "Thought for 12s" (timed by the host as pieces arrive).
- [x] **9.3** Live command logs: output streams to the card as deltas (`toolOutput`, up to 200k characters kept) in a scrolling window that follows the newest line; the card folds when the command finishes, shows `exit N`, and keeps the last lines of a failed run in view.
- [x] **9.4** Image preview on hover or focus for attached images, in sent messages and in the composer.
- [x] **9.5** Step groups: tool calls, reasoning and attached files between two replies fold into one line ("Read 3 files, ran 2 commands"). While the agent works the group shows what is running; when done it folds. Approval prompts always show. Setting `mitram.collapseToolCalls`.

**Phase 9B: changed files**

- [x] **9.6** `ChatChanges` per chat: the content before the agent first touched each file in this chat, fed from the same file port as the checkpoint (sub-agents included); paths and kinds in the session, original contents under `globalStorageUri/changes/<sessionId>/`, capped.
- [x] **9.7** Changed-files panel above the composer, for the whole chat: created / modified / deleted, +/− lines, open, diff (original → now), revert per file, Revert all, Keep. Visible during a run. Notes that files changed by shell commands aren't tracked. Replaces the old "N files changed in the last turn" bar; its revert stays as **Undo last turn**.

**Phase 9C: background runs**

- [x] **9.8** `RunManager`: per-chat run state (abort, queue, steering, approvals, timing, usage, last error). New chat and switching chats no longer stop a run; Stop applies to the chat on screen; deleting a chat stops its run. `mitram.maxConcurrentRuns` (3). A chat is saved when its first message is sent, so it is in the history list while it works; a background save no longer makes that chat the active one.
- [x] **9.9** Same-file warning: an approval prompt says when another live run has already changed that file.
- [x] **9.10** Task list: running, waiting, paused, failed and unread-finished chats on the home screen, a running count on the history button, and running chats at the top of the history menu. Notify when a background chat needs approval.

**Phase 9D: background terminals**

- [x] **9.11** `ProcessManager`: long-lived processes per chat with an output ring buffer; killed when their chat is deleted and on `deactivate()`.
- [x] **9.12** Tools: `run_command` `background: true`, `read_process_output`, `stop_process`, `list_processes`, behind the same command policy and approvals.
- [x] **9.13** UI: a "N running" chip above the composer opening a log drawer with Stop, Restart, Copy, Open in terminal (a pseudoterminal mirror) and Ask the agent about it.

**Done when:** a chat's work reads as replies with one line per batch of steps, a task keeps running while you start another, and every file a chat changed can be reviewed and reverted from one list.

## Phase 10: One core, many hosts

Split the project into a host-independent `core` plus thin hosts, then add the first new host: an
Electron **desktop app** (a local developer tool, bring-your-own API key, no accounts, no cloud).
The point is not the app by itself — it is that every capability built from now on lands in one
place and every host gets it. Full design, folder layout, ports and risks:
**[`docs/desktop-plan.md`](docs/desktop-plan.md)**.

**Phase 10A: workspaces + core package** (pure moves, no behaviour change) — **done**

- [x] **10.0** _(added)_ Fix the one layering violation found first: `mcp/presets.ts` (core) imported `McpServerEntry` from `McpConfigStore.ts` (vscode-coupled). The type moved to `mcp/config.ts`, which is already documented as vscode-free, and is re-exported from the store so nothing else changed.
- [x] **10.1** npm workspaces: `packages/{core,ui}`; `install:all` is now a plain `npm install`, and the nested `webview-ui` lockfile is gone.
- [x] **10.2** Moved `src/webview/{protocol,displayReducer,steps,activity,changeLog,slashCommands}.ts` → `packages/core/protocol/` **first**; `protocol.ts` became `protocol/index.ts`, so hosts import `@mitram/core/protocol`.
- [x] **10.3** Moved the other 54 vscode-free files (`agent/` ×14, `tools/` ×14, `mcp/` ×9, `safety/` ×6, `voice/` ×4, `providers/` ×3, `notifications/` ×2, `storage/sessions.ts`, `logging.ts`) into `packages/core/`. 60 files in total, all by `git mv`, with the intra-core layout preserved so sibling imports stayed relative.
- [x] **10.4** Moved `webview-ui/` → `packages/ui/` (`@mitram/ui`), keeping Vite's fixed asset names; the extension's `distUri` now points at `packages/ui/dist`.
- [x] **10.5** Cross-package imports go through a `@mitram/core/*` alias, declared once in `tsconfig.base.json` and mirrored in `vitest.config.ts`, `packages/ui/vite.config.ts` and `esbuild.js` (each resolves modules itself). `vitest.config.ts` coverage simplified to `packages/core/**`. Imports were rewritten by `scripts/rewrite-core-imports.mjs`, driven by git's rename map rather than guesswork: 203 specifiers across 77 files.
- [x] **10.5a** _(added)_ `test/coreBoundary.test.ts` enforces the boundary: core imports no `vscode`, core never reaches into a host, and hosts import core only by the alias.

Two deviations from the original design, both deliberate:

- **The extension stays at the repo root this phase.** `packages/vscode/` is deferred: moving the
  manifest, `media/` and `dist/` is the part that can break `vsce` packaging, and it buys nothing
  until a second host exists. The 12 vscode-coupled files are still in `src/`.
- **The core boundary is enforced by a test, not by `tsconfig`.** `"types": ["node"]` only governs
  _automatic_ `@types` inclusion — an explicit `import … from 'vscode'` still resolves through
  `node_modules/@types/vscode`, and remapping `paths` does not block it either (TypeScript falls
  back to normal resolution). A source-level test is also the only check that covers esbuild and
  Vite, which ignore `tsconfig` entirely.

**Verified:** `tsc --noEmit` clean for root, core and ui; **939 tests in 49 files pass** (935 before,
plus the 4 new boundary tests); `npm run build` produces both bundles; `vsce package` produces an
11-file, 516 KB `.vsix` with `packages/core/**` excluded and `packages/ui/dist` included.

**Phase 10B: ports** — **done**

- [x] **10.6** Defined `SecretsPort`, `ConfigPort`, `KeyValuePort`, `PathsPort`, `PromptsPort`, `SystemPort`, `EditorPort`, `DiagnosticsPort` in `packages/core/ports/`, plus a `HostPorts` bag. Every `EditorPort` method is optional, so a host without an editor implements none of them.
- [x] **10.7** `SecretStore`, `CommandRuleStore`, `McpTrustStore` moved into `packages/core/storage/` and now take ports. `SecretStorage`→`SecretsPort` is a `Thenable`→`Promise` adapter; `Pick<Memento>`→`KeyValuePort` is `update`→`set`, where `set(key, undefined)` deletes exactly as `Memento` does.
- [x] **10.8** `readSettings(config)`, with both behaviours preserved and now tested: re-read on every call so a change applies mid-run, and `mcpServers`/`agenticMode`/`autoApproveAll` from the **user scope only**.
- [x] **10.9** `McpConfigStore` over `ConfigPort` (reads `getUser`, writes `update`, which is always user scope); `Notifier` gained `windowFocused()`, `remote()` and `showInApp()`; `gatherContext` takes an `ActiveEditorContext` and the root instead of a `vscode.TextEditor`; `gatherEnvironment` takes injected `openTabs` and `diagnostics`.
- [x] **10.10** VS Code implementations in `src/ports/vscodePorts.ts`: `createSecretsPort`, `createKeyValuePort`, `createConfigPort`, `createPathsPort`. The paths port reproduces the existing storage layout exactly, so no one's chat history moves.
- [x] **10.11** In-memory fakes for every port in `test/fakes/ports.ts`, including a two-scope `fakeConfig` and a scripted `fakePrompts` that records what the user was asked.

**The payoff, in tests.** Three modules needed a running VS Code before this phase and so had no
coverage at all. They now take fakes, and have **30 new tests**: `McpConfigStore` (9, including
that a project cannot declare a server), `Notifier` (11, covering presence, deduplication and the
remote case), `gatherContext` (10, including that a mention cannot escape the workspace). With the
13 added for `readSettings`, Phase 10B added **43 tests**: 982 in 53 files, up from 939 in 49.

One deviation, deliberate: **`PromptsPort`, `SystemPort` and `EditorPort` have no VS Code
implementation yet.** Their only consumers are the `showQuickPick`/`showInputBox`/`showMessage`
call sites inside `ChatViewProvider`, which Phase 10C extracts. Writing the adapters before that
split would be dead code with nothing to hold it honest. The interfaces and their fakes exist, so
10C can move those flows straight onto them.

**Verified:** `tsc --noEmit` clean for root, core and ui; 982 tests in 53 files pass; `npm run
build` produces both bundles; `vsce ls` unchanged at 9 files. `src/` is down from 12 files
importing `vscode` to **5**: `extension.ts`, `ports/vscodePorts.ts`, `tools/vscodeHost.ts`,
`webview/ChatViewProvider.ts`, `webview/ProposalContentProvider.ts`.

**Phase 10C: split `ChatViewProvider.ts`** (2,238 lines → ≈1,450 core + ≈790 host) — _in progress_

- [x] **10.12** Run-state model and stream-delta batching. `packages/core/session/runState.ts` (`Run`, `mergeRuns`, `ChatRun`, `newChatRun`) and `deltaBatcher.ts` (`DeltaBatcher`, with the flush delay injectable so tests need no real time).
- [x] **10.13** Session lifecycle in `packages/core/session/ChatSessions.ts`: load-once, recover-interrupted, new/switch/delete, the chat list, and the throttled progress save. The host keeps `session` and `runs` as getters onto it, so the 47 existing call sites did not churn.
- [x] **10.14** Run queueing and steering → `packages/core/session/RunQueue.ts`: `start`, `handedOver`, `canSteer`, `addSteering`, `takeSteering`, `takeLeftover`. The wait before overtaking a run is injectable, so tests need no real time. `steer()` stays in the host (it reads the editor and gathers context); the race it guarded became `addSteering()` returning false, and the host starts a run of its own instead.
- [~] **10.15** The agent run itself. **Partly done, deliberately.** `run()` is 297 lines and most of it is genuinely host-bound — posting to the webview, `vscode.workspace`, the process manager, the editor — so moving it whole would drag `vscode` into core. The two host-free, security-critical pieces came out instead:
  - `core/agent/resolveProvider.ts` — which provider a run talks to and the key it uses. The key is read from secret storage and goes straight into the provider; it is returned only so the caller can register it with the logger as a value to redact. 12 tests, including that the key never appears in a message shown to the user and that the unused provider's key is never even fetched.
  - `core/safety/autoApproval.ts` — builds the "may this run without asking?" test for one run. Three inputs are read again on every call, because each is a decision the user can make mid-run: the saved "Always allow" rules, agentic mode and approve-everything, and which MCP tools a server calls read-only. 12 tests.

  The rest of `run()` — registry and MCP assembly, retrieval, the system prompt, the checkpoint, the subagent runner, error and pause handling — stays in the host until 10.16 and 10.17 have thinned it further.

- [x] **10.16** Approvals and the rest. Finished in two passes.
  - `core/safety/approvalLedger.ts` — the tool calls waiting for the user's answer. A run is blocked while a call waits, so every request must settle **exactly once** and nothing may be left waiting for ever: a second answer (a double click, a stale message from the UI) is ignored, the waiter is removed before it is called, and stopping a run answers everything it was waiting on. 18 tests, five rules mutation-checked.

  Checkpoints and whole-chat revert turned out to need **no work at all** — `core/safety/checkpoints.ts` and `core/safety/chatChanges.ts` were already in core, and the host only holds a `Map` and calls them. Stop and continue are thin glue over the run queue and the abort controller, with nothing host-free left to lift.

  The second pass took the six items left over. Five had host-free logic worth moving: `core/session/taskList.ts` (`buildTaskList`, `SLOT_NOTE`), `core/session/processList.ts` (`buildProcessList`), `core/session/modelChoice.ts` (`modelOptions`, `modelToStore`), `core/session/fileSearch.ts` (`rankFileMatches`), and `splitAttachments` added to `core/agent/fileReaders.ts`. 34 tests, thirteen rules mutation-checked.

  The sixth, command-rule storage, had **nothing to move**: `CommandRuleStore` has been in core since 10B, and what remains in the host is a notification and a quick pick over it.

- [x] **10.17** The MCP add-server **flow** as a step machine over `PromptsPort`. Done whole, unlike the two steps before it, because every question the wizard asks goes through the port:
  - `core/mcp/addServerFlow.ts` — which question comes next, what counts as a valid answer, `freeId`, `buildEntry`. 41 tests, seven rules mutation-checked.
  - `createPromptsPort()` in `src/ports/vscodePorts.ts` — the first port implementation actually written, rather than specified and left for later. `ignoreFocusOut` is set on every prompt: these are the only way a server's key is entered, and a click on another window must not discard a half-typed one.

  A server's API key is typed into a native password box, goes straight to secret storage, and is never written into the settings entry nor returned to the caller — which matters because the caller posts its result to the webview. Both halves are held by tests, and by mutations that fail if either is broken.

  The host kept `promptMcpKey`, which "Set API key" still uses, and its post-add work: trust, refresh, the OAuth sign-in. `System` and `Editor` still have no VS Code implementation; they follow in a later step.

- [x] **10.18** Diff **data** (before/after from `tool.propose`, `ChangeLog`, `chatChanges`) to core; rendering stays in the host. **Completes Phase 10C.**
  - `core/diff/diffView.ts` — three pure builders deciding what each diff compares and what to call it. 17 tests, six rules mutation-checked.
  - `createEditorPort()` in `src/ports/vscodePorts.ts` — snapshots become documents served by `ProposalContentProvider`, a live side stays the real file. No `vscode.diff` call is left in `ChatViewProvider`.

  `EditorPort.showDiff` had to change shape first. As specified in 10B it took `(title, before, after, path)` — two plain strings, which cannot say "this side is the live file". The chat diff deliberately puts the real file on the right so edits made inside it stick, and shipping the specified signature would have quietly turned that into a read-only pair of snapshots. It now takes a `DiffView`, whose sides are `text` or `file`.

  `EditorPort` still only has `showDiff` implemented. Its other four methods remain plain host code: `toActiveContext`, `openTabPaths`, `openFile` and `insertCode` — the last named differently from the `insertAtCursor` the port declares. `SystemPort` still has no implementation at all.

**Phase 10D: UI transport + theme**

- [x] **10.19** `createTransport()` returning `{post, subscribe}` via React context. `ui/src/vscode.ts` is gone and its `postToHost` call sites are now one `usePost()` hook across eleven files. (The plan said 55 call sites; the actual count at the time of the move was **53** — counted, not carried over.)
  - `ui/src/transport.ts` — `createTransport(bridge)` over an injected `Bridge`, plus `createWebviewTransport()` and `createElectronTransport()`. The websocket one is **not** written: it belongs to Phase 11, and a third implementation with no host to talk to is the dead code this plan keeps avoiding.
  - `ui/src/TransportContext.tsx` — `usePost()` and `useHostMessage()`. The handler is held in a ref and read per message, so a handler closing over changing state stays current without the subscription being torn down and rebuilt on every render.
  - `ui/src/batcher.ts` — the `requestAnimationFrame` batching lifted out of `App.tsx` as `createBatcher(deliver, timer)`, with the timer injected so it can be driven by a test without a browser. 18 tests, seven rules mutation-checked.

  **Two bugs fell out of the move, both from code that was host-dependent at the wrong moment.** `acquireVsCodeApi()` ran at module load, so outside a webview it threw before React had started and the window went blank with nothing to say why; it is now called inside `createWebviewTransport()`, and the renderer loads anywhere. And `ProcessPanel` had `const act = (...) => postToHost(...)` declared beside the component — reaching the host is a hook now, and a hook at module level is a crash no build step would catch, so it moved inside.

  `createElectronTransport()` throws when `window.mitram` is missing rather than returning a transport that silently drops everything: a missing preload means no button in the app does anything, and that is far harder to diagnose than one loud message. The bridge it expects is two functions, never `ipcRenderer` — a renderer handed `ipcRenderer` can send on any channel, which turns one XSS bug in rendered Markdown into arbitrary IPC.

  UI tests live in `packages/ui/src/__tests__/`, not `test/`: the root `tsconfig` has no DOM lib, so a test touching the renderer cannot be type-checked from there. `vitest.config.ts` includes both, and `scripts/mutation-check.mjs` now takes a per-suite typecheck project, since the UI is a separate one. Ten core modules plus these two: **51/51 caught**, all seven new mutations caught first time.

- [x] **10.20** The host-event state machine and the composer's input logic are out of the components. `App.tsx` is down from 598 lines to **437**: 23 `useState` calls and a 105-line `switch` became one `useChatSession()` call.
  - `core/protocol/chatState.ts` — `ChatState` plus `applyChatAction`, a reducer over plain data. The 105-line switch now lives here, where it can be tested without a browser.
  - `core/protocol/composerInput.ts` — mentions, attachment limits, menu-cursor arithmetic and send gating, as small pure functions.
  - `ui/src/useChatSession.ts` — the thin React part: hold the state, subscribe while mounted, batch bursts into one render.

  **The reducer went in `core`, not beside the hook,** because a React hook is exactly what a non-React client cannot reuse, and reuse is the entire point of the step. What stayed in `App.tsx` is what the host never sends: plan mode, which panels are open, scroll position and the DOM refs behind the pinned-request bar.

  `planTurn` and `busyRef` were refs holding state the view genuinely depends on — a ref is a way of saying "re-render must not see this", which was never true of either. They are reducer fields now, which is what let the "a finished run only offers a plan if it _was_ a planning run" rule be pinned in a test.

  **A mutation survived, and it was mine.** The test for "loading another chat clears the old run" seeded its state with an `error` event — but `error` already sets `busy: false`, so the assertion passed whether or not `loadMessages` cleared it. The fix restarts the run after the error and asserts `busy: true` before loading. Fourth time this project has been bitten by a test that passes because a _second_ rule happens to agree with the one under test; it is why the mutation check exists.

  72 tests (36 each), 20 rules mutation-checked. Fourteen modules: **71/71 caught**. The suite is at **1,272 tests in 66 files**, up from 1,200 in 64 before 10.19.

- [x] **10.21** `ui/src/theme/standalone.css` defines all **69** `--vscode-*` variables, so the same bundle renders outside a webview. Light, dark and both high-contrast themes.
  - Each variable is declared **once**, with `light-dark()` choosing per theme. The obvious alternative — a light palette and a dark one in two blocks — is 69 lines duplicated, which drift apart the first time someone adds a variable to one and not the other. Switching theme is now a change to `color-scheme` alone.
  - Values are VS Code's own Dark Modern and Light Modern defaults, so the standalone app looks like the editor it came from.

  **It is emitted as a separate asset, not imported.** `cssCodeSplit: false` merges every stylesheet the bundle imports into one `index.css` — so an `import './theme/standalone.css'` would define `--vscode-*` _inside the webview_ and override the user's real theme with a hardcoded copy of Dark Modern. A small Vite plugin emits it as `assets/standalone.css` instead, which only a host that links it ever gets. Verified after building: `index.css` defines **0** `--vscode-*` variables.

  **My first version of the test was weak, and deleting a variable proved it.** It checked that each variable was declared _somewhere_ in the file, so removing `--vscode-panel-border` from `:root` still passed — the high-contrast block redeclares it. But a variable declared only under `body.vscode-high-contrast` is undefined in the normal theme, which is the case that matters. The test now parses the `:root` block specifically; I re-ran both deletions to confirm they fail.

  Checked in a real browser rather than assumed: `light-dark()` is supported, all four modes resolve, and under a **dark** OS `body.vscode-light` still forces the light palette — the class beats the system preference, which is what a host toggling themes needs. 6 tests; suite at **1,278 in 67 files**.

- [x] **10.22** One `capabilities` message at `ready`, and the UI hides what the host cannot do: "Insert at cursor", "Open in editor" and "Open in terminal".
  - `Capabilities` in the protocol, `ChatState.capabilities`, and `ui/src/CapabilitiesContext.tsx`. Context rather than props because `Markdown` renders a code block several layers down, and threading a flag through every component between would touch ones with no interest in it.

  **Absent means "no".** A host that forgets to send this gets a UI with nothing editor-specific in it, which is merely reduced; the opposite default hands every new host a set of dead buttons, which is the exact failure this message exists to prevent. `ChatViewProvider.init()` posts it **before its first `await`**, so it always precedes `showSession()` — otherwise the transcript would render with the buttons missing and then pop them in.

  **Three flags, not four.** There is no flag for showing a diff, because both hosts can: `EditorPort.showDiff` is implemented for each. Inventing one would repeat the `PromptsPort`/`showDiff` mistake — a shape designed with no consumer, which came out wrong both times.

  Two details worth the thought: capabilities **replace** rather than merge, so a host can withdraw one; and they **survive `loadMessages`**, because they belong to the host rather than the conversation — dropping them on a chat switch would make the editor buttons vanish mid-session. Both are pinned by tests and by mutations. The one real layout consequence is in `ChangedFilesPanel`, where the alignment `Spacer` goes too: if nothing can open files, the column is absent from every row and there is nothing to stay aligned with.

  5 tests (41 in the file), 3 new mutations: **74/74 caught**. Suite at **1,283 in 67 files**. This completes Phase 10D.

**Phase 10E: the Electron app**

- [x] **10.23** `packages/desktop/`: **scaffolded first, installed later.** Every file was written and reviewable before anything was fetched — `electron` and `electron-builder` were declared but absent from `node_modules`, and the package was deliberately kept out of the root `workspaces` array so a plain `npm install` would not pull them in. The two together are a few hundred megabytes, and the security boundary was worth reading before that landed on disk. **10.23b** took the opt-in.
  - `src/preload.ts` is the part that matters. It exposes exactly `window.mitram = { send, receive }` and deliberately **not** `ipcRenderer`. A renderer handed `ipcRenderer` can send on any channel, and this app renders Markdown from places we do not control — someone else's README, a tool result, a model's output — so one XSS bug there would become arbitrary IPC. With the bridge, the worst it can do is send a protocol message the host already expects and validates. The Electron event object is dropped rather than forwarded, since it carries `sender` and other main-process handles.
  - `src/main.ts`: one window, with `contextIsolation: true`, `nodeIntegration: false` and `sandbox: true` all stated explicitly rather than left to defaults that could change between majors. Navigation is blocked outright; `http`/`https`/`mailto` links open in the user's browser, anything else is dropped rather than guessed at.

  **A blocker turned up that would have made the window dead on arrival.** `main.tsx` called `createWebviewTransport()` unconditionally, so an Electron window would have thrown on `acquireVsCodeApi` _before React started_ — a blank window with nothing to say why. Fixed with `createHostTransport()`, which picks by looking for the bridge rather than by a build flag: one bundle ships to both hosts, so the choice has to be made at runtime. Electron is checked first because it is the only one detectable without side effects — `acquireVsCodeApi` throws outside a webview and may only be called once inside one, so it cannot be probed.

  **The shell answered one message.** `ready` got `capabilities: {}`, which by 10.22's rule hides every editor-only affordance. Everything else was ignored on purpose: a window that answers some messages and silently drops others is harder to reason about than one that says plainly what it cannot do. **10.23b** has since given it real ports, so it now claims `{ openFile: true }` and can copy, open and trash. Still missing before it runs for real: the agent itself, and session/settings/secret storage.

  At the time of writing it rendered today's one-column UI; **10.23a** has since built the two layout changes that needed no Electron, and **10.23b** installed Electron and gave the window real ports. Excluded from the `.vsix`, proven with `vsce ls`: 10 files packaged, 0 from `packages/desktop`, 0 from `designs/`. 2 tests, 1 new mutation: **75/75** at the time. Suite at **1,285 in 67 files**.

- [x] **10.23a** The two approved layout changes that need no Electron: the transcript capped at 760px, and the board, processes and changed files moved into a 360px side rail. Both improve the extension too, which is why they went before anything Electron-shaped.

  **The sidebar is protected by a container query, not a media query.** `@media` asks how big the screen is; the question that matters is how much room _this UI_ has, because a 1600px monitor can still be showing a 400px sidebar. `.app` declares `container-type: inline-size`, and every wide rule sits inside `@container (min-width: 1000px)`. Below that the rail is `display: contents` — it generates no box at all and its three children lay out exactly as they did before the wrapper existed, which is what let `App.tsx` gain two wrappers and no logic.

  Measured in the running UI at 1440×900, before and after: the transcript went from **521px of 900 (58%) to 708px (79%)**, and the bubble and composer both settle at 760px, aligned. At 400px the rail measures 0×0, the body has no padding and nothing is capped.

  **Three bugs that only measuring found.** A `content-box` default rendered the 760px cap at 786px, so the text column and the composer disagreed about their edge. An empty rail still reserved 360px — the normal state of a fresh chat — so the window would have opened with the conversation shoved off-centre against a blank column; fixed with `.app-rail:empty { display: none }` and a matching `:has()` reset. And the design screenshots had been loading nothing at all, because moving them into `current/` broke the harness's relative paths by one level.

  Deferred at the time, and stated plainly in `designs/desktop/README.md`: the Changes/Files tabs, the status bar, the 280px left rail and the custom title bar. The status bar has since been built in **10.23b**. 9 tests in `test/layout.test.ts`, four hand-written breakages all caught. Suite at **1,294 in 68 files**; **75/75** mutations.

- [x] **10.23b** Usage into a status bar, Electron installed, and the desktop host given real ports. Three steps that turned out to belong together: each one found a bug in the last.

  **The status bar fixed something that was never in the design.** Usage lived in the composer's foot in a slot it shared with the keyboard hint, and it won that slot permanently — the hint was the fallback rendered only while `usage` was null, so the first reply of every session took "Enter to send" away and never gave it back. The new `StatusBar` is a sibling of `.app-body`, so it spans the window under both columns, and it renders nothing at all when it has nothing to report.

  **Installing Electron paid for itself immediately.** `packages/desktop` joined the root `workspaces` array, the package typechecked for the first time, and it found two real bugs in the committed scaffold: a reply sent `{ type: 'error', text }` where the protocol declares `message`, so the one message the shell sends would have arrived blank; and `tsc` could never have compiled the package at all, because both entry points import from `@mitram/core`, which sits outside `rootDir`. It bundles with esbuild now, exactly as the extension does.

  **`SystemPort` had no implementation anywhere** — the interface and a test fake, nothing else, because the extension does clipboard, `openExternal` and trash inline. The window can now copy text, open a file and move one to the recycle bin, and it claims exactly what it implements: `capabilities: { openFile: true }`.

  **That required a new capability flag.** `Capabilities` had three, and a comment explaining why `showDiff` was not among them: every host could show a diff. True while VS Code was the only host — and `ToolCard` posted `viewDiff` unconditionally, so an Electron window would have shown a button that sends a message into silence. The flag exists now, the button is gated, and the extension claims it explicitly. The rule the old comment defended still holds: a flag is earned by a host that cannot do the thing, not invented for one that might not.

  **Verified in a running window over CDP, not assumed.** The preload exposes exactly `send` and `receive`; `require`, `process`, `ipcRenderer` and `acquireVsCodeApi` are all `undefined` in the page. None of the three gated buttons appear. The window also revealed a flash pointing the wrong way — `backgroundColor` was hardcoded dark while `standalone.css` follows the OS — now matched to `nativeTheme`.

  The scheme allowlist lives in `safety.ts`, which imports no `electron`: outside the runtime `require('electron')` returns the path of a binary, so a module importing it cannot be loaded by a test at all. 18 tests, 3 new mutations: **78/78**. Suite at **1,312 in 69 files**.

- [x] **10.23c** A real application menu, and two measurements that were reporting the tool rather than the window.

  **The window was shipping Electron's default menu.** Not a decision — there was no `Menu` call in `main.ts` at all, so the built-in template applied, offering every user **Reload**, **Force Reload** and **Toggle DevTools**. One keystroke from a blank window with no obvious way back. `menu.ts` replaces it, and those three survive only while `app.isPackaged` is false.

  **Deleting the menu would have been worse than leaving it.** `Menu.setApplicationMenu(null)` removes the bar and the accelerators with it: on Linux and Windows the Edit roles are what bind <kbd>Ctrl</kbd>+<kbd>C</kbd> and <kbd>Ctrl</kbd>+<kbd>V</kbd>, so a user could not copy out of the transcript or paste into the composer. The roles are there to hold the keys, not to be clicked. There is no **New chat** item, because `newChat` is a message the renderer sends _to_ the host and has no host-to-renderer equivalent — it would have been a menu entry with nothing to send.

  **A screenshot from the user corrected a claim I had made as fact.** `inspect-window.mjs` reported the window light, and I reported that onwards as the machine being in light mode. Both false: `connectOverCDP` applies a `prefers-color-scheme` override by default, so the script was measuring Playwright. The window is dark, `nativeTheme` agrees, and the script now reads the scheme twice and prints `asEmulated` beside `asReal` — the gap between them is the bug, so hiding it behind one corrected number would repeat the mistake.

  **The same class of error, caught the second time.** CDP cannot see a native menu bar, so the menu was probed by running `electron scripts/probe.cjs` — which makes Electron treat it as a scriptless app and report _its own_ name, printing "About Electron" and looking exactly like a naming bug. Appending the probe to the built `dist/main.js` and running `electron .` starts the app normally, and that found a real one: `app.getName()` falls back to `name`, the npm scope, so Help read **About @mitram/desktop**. `electron-builder.yml` set `productName` for packaged builds only, so dev and production disagreed; `package.json` sets it now.

  `menu.ts` imports `electron` type-only, so it erases and the runner can load it — the same trick as `safety.ts`. 8 tests, four hand-written breakages all caught, including the Edit roles vanishing and DevTools escaping the `isPackaged` guard. Suite at **1,320 in 69 files**; **78/78** mutations.

- [x] **10.24a** Disk-backed `PathsPort` and `KeyValuePort`, pulled forward out of 10.25 because 10.24 cannot be built without them.

  **The plan's order was wrong, and sizing the next step is what found it.** 10.24 is "a recents list, and storage keyed by the folder's real path" — but a recents list has nowhere to live without `KeyValuePort`, and _storage keyed by the folder's real path_ **is** `PathsPort`. Neither existed: `packages/desktop/src/ports/` held `editor.ts` and `system.ts` and nothing else.

  **A project's folder is `<basename>-<16 hex>`.** The hash is taken over the canonical path and is what guarantees uniqueness, so `~/work/api` and `~/side/api` cannot collide; the basename exists only so a human can tell the folders apart. Canonical means `realpath`, so one working tree opened through a symlink stays one project, and case-folding on Windows, where `C:\Work\Api` and `c:\work\api` are one directory. macOS is deliberately left alone: `realpath` there already returns the real casing, and folding would be wrong on the case-sensitive volumes it also supports.

  **`get` is synchronous in the interface**, so the file is read once at construction and held in memory — there is no other way to answer it. Writes go through a temporary file and a rename, since `writeFile` truncates first and leaves a window where a reader finds nothing, and they are queued, since two renames of one file can interleave and the loser's snapshot wins. A corrupt file is renamed aside rather than overwritten: these hold approvals a user granted by hand.

  **Three of the eight mutations survived, and all three were the tests' fault rather than the code's.** The escape test fed `join(dir, '..')` to `projectKey`, but `join` collapses `..` before the function is ever called, so it asserted that a normal folder name looks normal; sanitising turned out to guard something narrower and real — a name like `v2:final` is legal on Linux and impossible on Windows. The concurrency test ran `Promise.all([set, set, set])`, and every `set` completes synchronously before any write begins, so the last snapshot was whole with or without the queue; catching it needed an injected writer that a test can hold open. And the Windows case rule was dead code on the machine running the suite, so the platform became a parameter. 23 tests, **86/86** mutations. Suite at **1,343 in 70 files**.

- [x] **10.24** Project picker: **Open Folder…** opens a native dialog, and each project gets its own window.

  **A native dialog, chosen over a picker in the UI.** There is no host-to-renderer message for "choose a folder", so building it inside the window would have meant new protocol messages and a React surface the VS Code host will never use. `dialog.showOpenDialog` needs neither.

  **Identity is `projectKey`, never the path string** — for the recents list and for "is this already open". That is what makes both mean what a user means: a symlinked checkout, a trailing slash and two spellings of one Windows path are one project, so clicking a recent already on screen focuses that window rather than opening a second view of the same history.

  **`readRecents` guards more than a list.** `Menu.buildFromTemplate` throws on a bad label, and an exception inside `installMenu()` would leave the app with _no menu_ — which on Linux and Windows also means no clipboard accelerators. A hand-edited JSON file must not be able to cost you <kbd>Ctrl</kbd>+<kbd>V</kbd>. The menu is rebuilt whenever the list changes, since an Electron menu is static once set, and **Open Recent** is disabled rather than hidden when empty.

  **Three bugs, none of them found by reading the code.** A probe of a real launch showed the renderer's `<title>` silently overriding `setTitle`, so every window came up named after the app; and `~/work/api` and `~/side/api` both titled `api`, which undoes the point of a window per project. The third was a crash — the `closed` handler read `window.webContents.id`, a getter that _throws_ once destroyed, killing the main process when a second window closed.

  **The probe hid that crash, and the user caught it.** It piped stderr to `/dev/null` and grepped for its own output, so it printed plausible JSON while an uncaught-exception dialog sat on screen. Never discard stderr when probing; assert the exit code. The rerun passes on every point with exit 0, and the regression test was proven by putting the crash back. `projects.ts` imports no `electron` and takes `exists` as a parameter, so it is unit-tested rather than parsed: 26 tests, 8 new mutations all caught first time, **94/94**. Suite at **1,369 in 71 files**.

> **Re-cut after the desktop design review** ([docs/desktop-design.md](docs/desktop-design.md)).
> Reading the code showed that nothing outside the VS Code host runs an agent, so the old 10.26
> ("IPC bridge") had nothing to bridge to. It is now two steps, and the steps after it follow the
> design's decisions. The ports built so far (10.24a, secrets, config) stay as they are.

- [x] **10.25a** Disk-backed `SecretsPort` and `ConfigPort`. Keys are encrypted by the OS keychain, and the port **refuses** to store anything when there is none rather than falling back to plaintext. Settings have two scopes, and a project's `.mitram/settings.json` is ignored for the eleven settings that name where a key is sent or what runs unasked (`core/storage/userOnlySettings.ts`, compared with `package.json` by a test). **109 mutations, all caught.** Suite at **1,432 in 74 files**.
- [ ] **10.26a** Extract `ChatController` into core: `run()` and `handle()` out of `ChatViewProvider.ts` behind the ports and a `send` function, with the provider shrinking to an adapter. **The extension must behave exactly as before** — proven by the existing suite, the mutation check and a dev-host run — before a second host is built on it.
- [ ] **10.26b** The agent host: a utility process per project window, a `Channel` interface, the main process as broker validating with `isWebviewToHost`, and a typed RPC for the ports that need Electron (secrets, prompts, system). Main deletes `MITRAM_*_API_KEY` from its environment before forking. Done when a message typed in the window gets a reply from a fake model, and a command the agent runs cannot see a key.
- [ ] **10.27** The trusted window: its own preload, a write-only secrets bridge, `PromptsPort` (`Menu.popup`, native dialogs, text input), settings, first run, **Test connection** on save, keys from `MITRAM_API_KEY` / `MITRAM_OPENAI_API_KEY` / `MITRAM_VOICE_API_KEY`, the `editorCommand` setting, and host answers for `setApiKey`, `openSettings`, `pickModel` and `managePermissions`.
- [ ] **10.28** The in-app diff panel (`diff` + `highlight.js`, read-only) and the host-to-UI message that carries a `DiffView`.
- [ ] **10.29** MCP add, key and sign-in through the prompts; attachments through the file dialog; notifications; single-instance lock; `dev:desktop` and `package:desktop` for macOS, Windows and Linux. Signing and auto-update stay deferred.
- [ ] **10.30** Voice through the renderer's `getUserMedia` (no loopback server), README, CHANGELOG and a `docs/RELEASING.md` section for the second artefact.

**Done when:** you can open a folder in the desktop app, chat, have the agent read and edit files,
run commands behind approvals, use an MCP server and undo a whole chat — with no VS Code
installed — and the extension still builds and behaves exactly as it does today from the same core.

## Post-MVP backlog (don't touch before Phase 5 is done)

- More providers (OpenAI-compatible, Ollama), via `ModelProvider`
- MCP resources and prompts; M.I.T.R.A.M **as** an MCP server (see `docs/mcp-plan.md`, "Later")
- Embedding-based code search
- Ghost-text inline completion (previously cut from MVP)

## Weekly rhythm

1. Pick the next unchecked step.
2. Write the test or manual-verification script first when the step is a tool.
3. Run the eval set at the end of every phase.
4. Commit per step with a message naming the step number (e.g. `feat(tools): 2.3 read-only tools`).
