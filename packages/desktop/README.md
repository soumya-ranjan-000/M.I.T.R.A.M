# @mitram/desktop

The Electron shell. **Installed and running, with real ports, but no agent.**

The window opens, loads the same renderer bundle the extension loads, and can copy text, open a
file and move one to the recycle bin. What it cannot do is answer a message with a model: nothing
in `packages/core` is started here.

`electron` and `electron-builder` are installed, and this package is in the root `workspaces`
array, so a plain `npm install` at the root fetches them — a few hundred megabytes, which is the
cost that earlier scaffolding deliberately deferred until the security boundary had been read.

## What is here

|                              |                                                                    |
| ---------------------------- | ------------------------------------------------------------------ |
| `src/preload.ts`             | **The security boundary.** Read this one first.                    |
| `src/main.ts`                | The main process: one window, strict settings, no navigation.      |
| `src/safety.ts`              | The scheme allowlist. No `electron` import, so it is testable.     |
| `src/ports/system.ts`        | `SystemPort`: clipboard, external links, recycle bin, focus.       |
| `src/ports/editor.ts`        | `EditorPort`: `openFile`, and deliberately nothing else.           |
| `src/renderer/index.html`    | The page, with a CSP at least as strict as the webview's.          |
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

The window claims exactly what it implements: `capabilities: { openFile: true }`, and nothing
else. By the rule from 10.22 the UI reads an absent flag as "no" and **removes** the affordance
rather than disabling it, so the window shows no "Insert at cursor", no "Open in terminal" and
no "View diff" — not greyed-out buttons, no buttons at all.

Each absence is a fact about this host, not an oversight:

| Not claimed      | Because                                          |
| ---------------- | ------------------------------------------------ |
| `insertAtCursor` | There is no editor and no cursor to insert into. |
| `openInTerminal` | There is no terminal emulator in the window yet. |
| `showDiff`       | There is no diff viewer.                         |

`showDiff` did not exist as a flag until this host needed it. `Capabilities` was written when
VS Code was the only host and left it out on the stated grounds that _every_ host could show a
diff — so `ToolCard` posted `viewDiff` unconditionally. The first host that could not made that
false, and would have shown a button that sends a message into silence.

**There is still no agent.** Messages that need one are ignored on purpose, and the window says
so in a banner on startup. Wiring a half-working agent in would be worse than wiring none: a
window that answers some messages and silently drops others is much harder to reason about than
one that says plainly what it cannot do.

What is missing before it could run for real:

- The agent itself — nothing in `packages/core` is started here.
- Session storage, settings and secret storage, all currently backed by VS Code APIs.
- `EditorPort.activeContext`, `openTabs`, `insertAtCursor` and `showDiff`, which need an editor
  or a diff viewer this window does not have.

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

**There is a menu, rather than no menu.** `Menu.setApplicationMenu(null)` is the obvious way to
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

Nothing in `main.ts` uses these yet. They exist because the project picker needs them — a
recents list has nowhere to live without `KeyValuePort`, and "storage keyed by the folder's real
path" _is_ `PathsPort` — which is why the plan's order of 10.24 before 10.25 could not be
followed as written.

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
npm run build:ui                          # from the repo root; stage.mjs needs the bundle
npm --workspace @mitram/desktop start
```

To package: `npm --workspace @mitram/desktop run package`.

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
own `npm --workspace @mitram/desktop run typecheck`, and by `test/desktopHost.test.ts`, which
reads these sources from the root suite.

It is excluded from the published extension by `.vscodeignore`, so none of it ships inside the
`.vsix`. That is verified with `vsce ls` rather than assumed: 10 files packaged, none from here.
