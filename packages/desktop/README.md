# @mitram/desktop

The Electron app. **Running, with a real agent behind each window.**

The window opens, loads the same renderer bundle the extension loads, and answers a message with
a model. It reads and edits files under the project it holds, runs commands, and asks before
anything that changes the machine. It runs MCP servers, draws diffs in a panel of its own, records
voice, and packages for Linux. What it does not have yet — sub-agents, retrieval and a terminal
emulator — is listed under [what it claims](#what-it-claims-and-what-it-does-not), and absent
rather than stubbed.

`electron` and `electron-builder` are installed, and this package is in the root `workspaces`
array, so a plain `npm install` at the root fetches them — a few hundred megabytes, which is the
cost that earlier scaffolding deliberately deferred until the security boundary had been read.

## What is here

|                              |                                                                    |
| ---------------------------- | ------------------------------------------------------------------ |
| `src/preload.ts`             | **The security boundary.** Read this one first.                    |
| `src/promptPreload.ts`       | The second boundary, for the window that asks for API keys.        |
| `src/settingsPreload.ts`     | The third boundary, for the settings window. Write-only for keys.  |
| `src/settingsWindow.ts`      | The settings window: saves, the key, and Test connection.          |
| `src/settingsSpec.ts`        | What the settings window may ask for. No `electron` import.        |
| `src/editorCommand.ts`       | The editor command: split, then fill in, then start without a shell. |
| `src/notify.ts`              | Whether a notice becomes a system notification, and its text.      |
| `src/main.ts`                | The main process: a window per project, strict settings.           |
| `src/agent.ts`               | **The composition root.** One agent per window.                    |
| `src/shellPath.ts`           | The PATH a terminal would have. No `electron` import.              |
| `src/safety.ts`              | The scheme allowlist. No `electron` import, so it is testable.     |
| `src/promptSpec.ts`          | What a prompt window is told, and what it is believed about.       |
| `src/ports/system.ts`        | `SystemPort`: clipboard, external links, recycle bin, focus.       |
| `src/ports/editor.ts`        | `EditorPort`: `openFile`, and deliberately nothing else.           |
| `src/ports/prompts.ts`       | `PromptsPort`: native dialogs, plus a window for `pick`/`input`.   |
| `src/renderer/index.html`    | The page, with a CSP at least as strict as the webview's.          |
| `src/renderer/prompt.*`      | The prompt window. Static markup, filled through `textContent`.    |
| `src/renderer/settings.*`    | The settings window's page, the same way.                          |
| `esbuild.mjs`                | Bundles main and preload. `tsc` cannot: see below.                 |
| `scripts/stage.mjs`          | Copies the UI bundle next to the compiled main process.            |
| `scripts/inspect-window.mjs` | Attaches to a running window over CDP and reports what it renders. |
| `electron-builder.yml`       | Packaging. Unsigned, which is still the honest state.              |

## Why esbuild rather than `tsc`

Both entry points import from `@mitram/core`, which lives outside this package. `tsc` either
refuses outright — every source file must sit under `rootDir` — or emits
`require('@mitram/core/protocol')` into `dist/main.js`, a path that resolves to a TypeScript file
Electron cannot load. So the package bundles, exactly as `esbuild.js` bundles the extension, with
`electron` left external because the runtime provides it. `tsc` stays on for checking only.

Those imports are type-only today and would have erased to nothing, which is why the mistake was
invisible until the package was first typechecked for real.

## The preload is the part worth reviewing

It exposes exactly two functions and deliberately **not** `ipcRenderer`:

```ts
window.mitram = { send, receive };
```

A renderer handed `ipcRenderer` can send on _any_ channel. This app renders Markdown from places
we do not control — someone else's README, a tool result, a model's output — so one XSS bug there
would become arbitrary IPC into the main process. With the bridge above, the worst such a bug can
do is send a protocol message the host already expects and validates: the same authority the
VS Code webview has, and no more.

Two channels, one each way, with no channel name ever coming from the renderer:

```
renderer --[ mitram:to-host ]--> main
renderer <--[ mitram:to-renderer ]-- main
```

The Electron event object is dropped rather than forwarded. It carries `sender` and other
main-process handles, and passing those to renderer code would quietly undo the isolation.

The shape matches `ElectronBridge` in `packages/ui/src/transport.ts`. If the two ever disagree,
the window loads and then does nothing, so they are kept in step by the shared protocol types
rather than by memory.

Window settings, all stated explicitly rather than left to a default that could change between
Electron majors: `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`. Navigation
is blocked outright — the renderer is a single page, so any navigation is either a bug or an
attempt to replace the UI. Links with an `http`, `https` or `mailto` scheme open in the user's
browser; everything else is dropped rather than guessed at.

## What it claims, and what it does not

The window claims exactly what it implements: `capabilities: { openFile: true, showDiff: true }`,
and nothing else. By the rule from 10.22 the UI reads an absent flag as "no" and **removes** the
affordance rather than disabling it, so the window shows no "Insert at cursor" and no "Open in
terminal" — not greyed-out buttons, no buttons at all.

Each absence is a fact about this host, not an oversight:

| Not claimed      | Because                                          |
| ---------------- | ------------------------------------------------ |
| `insertAtCursor` | There is no editor and no cursor to insert into. |
| `openInTerminal` | There is no terminal emulator in the window yet. |

`showDiff` did not exist as a flag until this host needed it. `Capabilities` was written when
VS Code was the only host and left it out on the stated grounds that _every_ host could show a
diff — so `ToolCard` posted `viewDiff` unconditionally. The first host that could not made that
false, and would have shown a button that sends a message into silence. The window claims it now
(10.27): there is still no diff _editor_, so the host answers with a `diff` message carrying both
sides as text, and the UI draws them in a read-only panel. `openFile` goes through
`resolveInWorkspace` before it reaches the OS, so a renderer cannot open a path outside the project.

**There is an agent now.** `src/agent.ts` is the composition root — the counterpart of
`activate()` in `src/extension.ts` — and it builds the same core pieces in the same order. A
window answers a message with a model, reads and edits files under its project, runs commands,
and asks before anything that changes the machine.

What it still does not do is absent rather than stubbed, which is the same rule that governed the
shell: a window that acknowledged a message it cannot serve would look functional when it is not.

| Not wired yet | What it needs                                                                                                                  |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| sub-agents    | nothing of their own — they inherit the registry, which now includes MCP.                                                      |
| retrieval     | `Retriever` is host-neutral and cheap to add, but it indexes on first use and that wants measuring on a desktop-sized project. |
| a terminal    | xterm.js and a PTY, for **Open in terminal**. Process output shows in the dock meanwhile.                                      |

MCP servers (10.26), the diff panel (10.27) and voice (10.28) are wired; `docs/desktop-plan.md`
has what each step did and how it was checked in a running window.

### One agent per window

One `DesktopAgent` per window, because one window is one project: it holds that project's chats,
its "always allow" rules and the processes it started, none of which may leak into another.
Secrets are the exception and are shared — an API key belongs to the person, so opening a second
folder must not ask for it again.

That also keeps the app inside an assumption core still makes in three places: `heldHere` in
`mcp/browserProfile.ts`, `thinkingRejected` in `AnthropicProvider.ts` and `tokenCache` in
`agent/attachments.ts` are module-level state. Electron gives each window its own renderer, but
the **main process is shared**, so this is a real constraint rather than a note — running two
projects through one agent would need those three audited first.

`dispose()` on `closed` matters more than it looks. A run in progress holds an abort controller
and possibly a dev server the agent started; dropping the window's map entry without stopping it
would leave both running, invisible, with no window to reach them until the app quits.

## Where an API key is typed

This is the second security boundary in the package, and the reason `PromptsPort` was the one
port the shell could not fake. The invariant is that **an API key must never traverse the
renderer** on its way to the keychain. In the extension that is free, because `showInputBox` is
the editor's own window. Here it had to be built.

`confirm`, `message` and `openFiles` map onto Electron's native `dialog` and need nothing
special. `pick` and `input` have no native equivalent anywhere in Electron, so they get a small
window of their own — with **its own preload** (`promptPreload.ts`) and its own channels.

Asking in the chat window was the tempting shortcut and is the one thing that cannot be done: a
key typed there has already passed through the process that renders untrusted Markdown. Sharing
`preload.ts` would have been the same mistake one step removed, putting the channel that carries
a typed key on `window` in that renderer, where any script in the page can reach it. Two preloads
mean the chat window has no _name_ for that channel — a stronger guarantee than any check inside
a shared handler.

Two decisions inside that window are worth naming, because both remove a class of bug rather
than guarding against it:

**The window is sent labels and answers with an index, never an id.** The item is looked up in
the caller's own array afterwards (`chosen` in `promptSpec.ts`). So the worst a compromised
prompt renderer can do is choose a different one of the options the user was actually shown; it
cannot name a choice that was never offered. An out-of-range index is a dismissal, not a clamp —
picking the first item because a reply was malformed would be choosing on the user's behalf.

**The page is static markup, filled through `textContent`.** Labels come from an MCP preset, a
server's own name, or a model's output. A page built by string concatenation would have needed
escaping to be _correct_; this one cannot have the bug at all. `prompt.html` contains no
interpolation, which is what the test asserts.

`validate` runs in the main process on submit, because the rule belongs to a flow in core and a
function cannot cross a process boundary. A rejected value keeps the window open with the reason
shown; a cancel closes it. Those two are both "not accepted", and telling them apart is what
stops a cancelled prompt reopening for ever.

## Where the endpoint is entered

The settings window (`settingsWindow.ts`) is where a user enters the Foundry endpoint, the model
and the key, or the OpenAI-compatible ones. It opens by itself when neither endpoint is set, and
from **File → Settings…** or the chat's settings button after that. "Set API key" in the chat opens
it on the card for the provider that serves the model in use.

It is a third window with a third preload, for a sharper version of the prompt window's reason:
what it writes decides where the key is sent. If the chat window could reach these channels, one
script injected into its Markdown could point the endpoint at a server of its own and the next
chat would deliver the key there. The bridge is write-only for secrets: the page is told whether a
key is set and can replace or clear it, and there is no request that returns one.

Every request from the page goes through `readRequest` in `settingsSpec.ts` before anything is
written. An endpoint must be `https` unless it is on this machine, which is checked on **Save** and
not only on **Test**, because the next chat would use it. A field with a control character is
refused, since it would end up inside an HTTP request. A save refuses to run when the settings file
does not parse: `ConfigPort.update` rewrites the whole file from what it read, and a file with one
trailing comma reads as empty.

**Test connection** runs on Save and on request, never at start-up: one request with
`max_tokens: 1` to the provider just saved, routed so it cannot go to the other one. The result is
put in plain words (`describeTestFailure`), and the key is cut out of any server text that echoes
it.

Three more screens since 10.33. **Approvals** turns `agenticMode` and `autoApproveAll`, and lists
the always-allowed commands of the project in the window Settings was opened from; **Remove**
sends the rule itself, and the main process removes it from that project's own list. **Editor**
saves `editorCommand`, which is user-only and is checked by `editorCommandProblem` before it is
written. **Notifications** turns `notifications` between `off` and the default. These saves go through
the same "does the file still parse" check as the providers. Everything else is still in the
settings file, behind **Open settings file…**.

## The PATH a terminal would have

`shellPath.ts` exists because of a trap that makes the agent look broken on a machine where
everything works: **a GUI launch has not read the user's shell files.** No `~/.zshrc`, no
`~/.bash_profile`, no `~/.profile`. The process inherits a minimal PATH from `launchd` or the
desktop session, and every version manager puts its shims somewhere else.

So `node` resolves to the system one or to nothing, and the first `run_command` fails with
`node: command not found` — on a machine whose terminal runs `node` fine. The same goes for
`nvm`, `pyenv`, `rbenv`, `asdf`, Homebrew on Apple silicon, Cargo, Go and `pipx`. Launching the
same binary from a terminal works, which makes it maddening to diagnose from a bug report.

The fix is to ask the login shell what PATH it ends up with, and it is resolved **before any
window exists** — a run started in the first second must not get the unfixed environment. Four
details carry the weight:

- **`-ilc`, not `-lc`.** `-l` reads `~/.zprofile`, where Homebrew's `shellenv` goes; `-i` reads
  `~/.zshrc`, where `nvm` and `pyenv init` go. Dropping `-i` is the easy mistake and on an nvm
  machine it finds no `node` at all.
- **Delimiters around the value.** An interactive login shell prints things — a P10k banner, an
  nvm notice, a motd. Reading stdout whole would make all of it part of PATH. Both delimiters
  must be present, so a shell that died mid-print yields nothing rather than a truncated PATH.
- **Merged, not replaced.** Electron and the OS add entries no rc file knows about — a Snap or
  Flatpak wrapper, an AppImage mount point — and dropping those breaks the app itself. The
  shell's entries go first, so a version manager shadows a system binary.
- **Every failure is survivable.** No shell, a hung rc file, a non-zero exit: all end with the
  process keeping the PATH it had, capped at five seconds. Blocking startup on a broken rc file
  would trade a degraded app for no app.

Skipped entirely on Windows, and when `TERM` says the environment is already a terminal's.

## Three decisions worth naming

**The scheme allowlist lives in `safety.ts`, which imports no `electron`.** Outside the Electron
runtime `require('electron')` returns the _path of a binary_ rather than the API, so any module
importing it cannot be loaded by the test runner at all. Splitting the rule out is what makes
the code that decides whether a URL reaches the operating system testable — and it is tested,
including the mutation where the allowlist quietly becomes a denylist.

**`trash` uses `shell.trashItem` with no fallback.** Core asks for deletions it can be wrong
about, and the recycle bin is what makes being wrong survivable. Falling back to `fs.unlink`
when trashing fails would quietly turn a recoverable mistake into a permanent one, so a failure
is reported instead.

**There is a menu, rather than no menu, though since 10.32 there is no menu bar.** The window
draws its own title bar, so on Linux and Windows the bar is hidden with `setMenuBarVisibility(false)`
and the menu opens from the app name in the title bar instead. The application menu is still set,
which is what keeps its accelerators.

**Why the menu exists at all.** `Menu.setApplicationMenu(null)` is the obvious way to
get rid of a menu bar nobody reads, and it is the wrong one: on Linux and Windows the menu is
what binds the standard accelerators, so removing it stops <kbd>Ctrl</kbd>+<kbd>C</kbd> and
<kbd>Ctrl</kbd>+<kbd>V</kbd> working in the composer. The Edit roles in `menu.ts` are there to
hold those keys, not because anyone will click them.

Leaving the menu alone was also wrong, which is what the window was doing until now: with no
`Menu` call at all Electron installs its own template, and that one offers **Reload**, **Force
Reload** and **Toggle DevTools** to every user — one keystroke from a blank window with no
obvious way back. Those three survive only while `app.isPackaged` is false.

`menu.ts` imports `electron` **type-only**, so the import erases at compile time and the test
runner can load the module — the same trick as `safety.ts`, and the same reason: the decisions
worth testing are kept where a test can reach them.

## Where a project's things are kept

`ports/storage.ts` implements `PathsPort` and `KeyValuePort` against the disk. It takes the
user-data directory as an argument rather than asking `electron` for it, which is what makes it
loadable by the test runner — the same shape as `safety.ts` and `menu.ts`, and it matters more
here, because these functions decide _which folder a project's history lands in_ and getting one
wrong mixes two projects together in silence.

A project's folder is `<basename>-<16 hex>`. The hash is taken over the canonical path and is
what guarantees uniqueness, so `~/work/api` and `~/side/api` cannot collide; the basename is
there only so a human can tell the folders apart. Canonical means `realpath` is applied, so one
working tree opened through a symlink is one project, and on Windows the path is case-folded,
because `C:\Work\Api` and `c:\work\api` are the same directory. macOS is left alone: `realpath`
there already returns the directory's real casing, and folding would be wrong on the
case-sensitive volumes it also supports.

Sanitising the basename is **not** what stops an escape from the storage root — nothing can
escape it, since the basename comes from splitting on separators and `resolve` has already
collapsed any `..`. It keeps the name _legal_: `v2:final` is a fine directory name on Linux and
cannot be created on Windows, and a leading dot would hide the folder.

`KeyValuePort.get` is synchronous in the interface, so the file is read once at construction and
held in memory; there is no other way to answer it. Writes go through a temporary file and a
rename, because `writeFile` truncates first and leaves a window where a reader finds nothing,
and they are queued, because two renames of one file can interleave and the loser's snapshot
wins. A corrupt file is renamed aside rather than overwritten: these hold approvals a user
granted by hand, and destroying them to recover would be the worse failure.

These were written for the project picker — a recents list has nowhere to live without
`KeyValuePort`, and "storage keyed by the folder's real path" _is_ `PathsPort` — which is why the
plan's order of 10.24 before 10.25 could not be followed as written. The agent now leans on them
for everything it keeps: a project's chats go under `projectStorageDir()`, its "always allow"
command rules into that project's `state.json`, and the recents list stays in the global one.
Which is the payoff for getting the key right: two projects named `api` keep separate histories
without either knowing the other exists.

## One window per project

**Open Folder…** (<kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>O</kbd>) opens a native
`dialog.showOpenDialog`, and each project gets its own `BrowserWindow` with its own `PathsPort`.
A native dialog means no new protocol message and no UI to build: there is no host-to-renderer
message for "choose a folder", so the alternative would have committed the protocol to something
the VS Code host will never use.

`projects.ts` holds the logic and imports no `electron` — `exists` is a parameter rather than a
call to `fs` — so the list is unit-tested rather than asserted about in source text.

Identity is `projectKey` everywhere, never the path string. That is what makes "already open"
and "already in the list" mean the same thing a user means: a symlinked checkout, a trailing
slash, and two spellings of one Windows path are all one project, so clicking a recent that is
already on screen focuses that window instead of opening a second view of the same history.

`readRecents` treats anything unexpected in storage as absent. This guards more than it looks:
`Menu.buildFromTemplate` throws on a bad label, and an exception inside `installMenu()` would
leave the app with **no menu at all** — which on Linux and Windows also means no clipboard
accelerators. A hand-edited JSON file must not be able to cost you <kbd>Ctrl</kbd>+<kbd>V</kbd>.
The menu is rebuilt rather than updated whenever the list changes, because an Electron menu is a
static structure once `setApplicationMenu` has taken it. **Open Recent** is disabled rather than
hidden when empty: a menu that is a different shape on a first run than on every run after looks
broken, where a greyed item explains itself.

Window titles are disambiguated against what is open _now_, not against the recents list — a
window should not grow a longer name because of something closed last week — and every window is
retitled when one opens or closes, since opening `~/side/api` is what makes an existing `api`
ambiguous.

### Three bugs that only a running window showed

None of these came from reading the code.

**The title did not stick.** The renderer ships `<title>M.I.T.R.A.M</title>`, and a page title
replaces the window title the moment the document loads, so `setTitle` was silently undone a few
milliseconds later and every window came up named after the app. Fixed by preventing
`page-title-updated`.

**Two windows were called the same thing.** `~/work/api` and `~/side/api` both titled
`api — M.I.T.R.A.M`, which undoes the point of a window per project. The menu labels already
avoided this; the titles did not.

**And a crash the probe hid.** The `closed` handler read `window.webContents.id` to clean up its
map entry — but by then the WebContents is destroyed, and `window.webContents` is a getter that
_throws_ rather than returning undefined, so closing a second window killed the main process.
The probe did not catch it because it piped stderr to `/dev/null` and grepped for its own output:
it printed plausible JSON while an uncaught-exception dialog sat on screen. **Never discard
stderr when probing, and always assert the exit code.** The id is captured before the handler
now; a number outlives the object it came from.

## Two ways to check a running window, one of which lies

`scripts/inspect-window.mjs` attaches over CDP and reports what the page renders. It reads the
colour scheme **twice**, before and after clearing Playwright's override, and prints both:
`connectOverCDP` applies a `prefers-color-scheme` override by default, so a naive reading
reports the _tool's_ theme as though it were the window's. The gap between `asEmulated` and
`asReal` is the bug, which is why both are printed rather than just the corrected one.

CDP cannot see the menu bar at all — it is native, not part of the page. The way to check that
is to append a probe to the built `dist/main.js` and run `electron .`, so the app starts the
normal way with its own `package.json` beside it. Running a probe script directly
(`electron scripts/probe.cjs`) does **not** work: Electron then treats it as a scriptless app
and reports its own name, which looks exactly like a naming bug that is not there.

That distinction found a real one. `app.getName()` falls back to `name` in `package.json`, which
is the npm scope `@mitram/desktop`, so Help read **About @mitram/desktop** in a real launch.
`electron-builder.yml` sets `productName`, but only for packaged builds, so development and
production disagreed. `package.json` now sets it too.

## Trying it

```sh
npm run dev:desktop                       # from the repo root: builds the UI, then starts the app
```

To package: `npm run package:desktop` from the root. It builds the UI, compiles this package with
`--production` (minified, no source maps), stages it, and runs electron-builder for the current
platform. The output goes to `release/`. Only one copy of the app runs at a time: a second launch
hands its folder to the first and exits.

To see what a running window actually renders, rather than trusting that it works:

```sh
npm --workspace @mitram/desktop run build
cd packages/desktop && ../../node_modules/.bin/electron . --remote-debugging-port=9222 &
node scripts/inspect-window.mjs            # reports the bridge, any leaks, and the buttons
```

If `electron .` exits immediately with `Cannot read properties of undefined (reading
'whenReady')`, the shell has `ELECTRON_RUN_AS_NODE=1` set — VS Code's integrated terminal does
this. It makes the Electron binary run as plain Node, so `require('electron')` hands back a path
instead of the API. Prefix the command with `env -u ELECTRON_RUN_AS_NODE`.

This package is in the root `workspaces` array, so `npm install` at the root fetches its
dependencies. The root `typecheck`, `test` and `build` scripts still do not look inside it —
they are scoped to `packages/core`, `packages/ui` and `src/` — so this package is checked by its
own `npm --workspace @mitram/desktop run typecheck`, and by three suites that read these sources
from the root suite: `test/desktopHost.test.ts`, `test/desktopPrompts.test.ts` and
`test/desktopShellPath.test.ts`.

Those suites split the same way the sources do. A module importing `electron` cannot be loaded by
the test runner at all — outside the runtime `require('electron')` returns the _path of a binary_
— so `promptSpec.ts` and `shellPath.ts` are imported and **run**, while `ports/prompts.ts`,
`promptPreload.ts` and `main.ts` are checked over their source text.

One trap in doing that, and it cost a red suite here: **strip the comments first.** Every one of
these files documents the rule it follows, so a search for `innerHTML` or `unsafe-inline` matches
the prose explaining why it is absent and fails on a file that is correct. `source()` handles
`//` and `/* */`; `markup()` handles `<!-- -->`.

It is excluded from the published extension by `.vscodeignore`, so none of it ships inside the
`.vsix`. That is verified with `vsce ls` rather than assumed: 10 files packaged, none from here.
