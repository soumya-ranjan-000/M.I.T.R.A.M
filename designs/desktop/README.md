# Desktop design

Two folders, and the difference between them is the point.

|                 |                                                                   |
| --------------- | ----------------------------------------------------------------- |
| **`current/`**  | What is **built and shipping**. The real bundle, outside VS Code. |
| **`proposed/`** | What is still **only a mockup**: the rest of the left rail.       |

Of the four changes proposed below, **3 and 4 are done** — the capped text column and the side
rail. They were the two that needed no Electron, and they improve the sidebar as well. The two
that remain are the ones that only a window can use.

## `current/` — the real UI, as it is now

These screenshots are the genuine article: `current/preview.html` loads
`packages/ui/dist/assets/index.js`, the same file the extension loads, and feeds it a fake host.
No source file is touched to produce them.

Measured in the running app at 1440×900, before and after:

|                                 | Before                     | After               |
| ------------------------------- | -------------------------- | ------------------- |
| Transcript height, of 900px     | 521 (58%)                  | **708 (79%)**       |
| Text column                     | full width                 | **760px capped**    |
| Changed files, processes, board | stacked above the composer | **in a 360px rail** |

The earlier draft of this file asserted two things from the screenshots and got both wrong, so
they are stated here as measured facts instead:

- **The cost was vertical, not horizontal.** The panels sat between the transcript and the
  composer permanently — the changed-files panel alone took 148px of a 900px window. Moving them
  sideways is what gave the transcript its 21 points back.
- **Line length was a missing ceiling, not a present problem.** A character is 6.88px, so a
  full-width bubble held about 200 characters before wrapping; the longest line in this sample
  ran to 112. Unpleasant at 1440px and worse at 2560px, which is what the cap prevents.

The panels never did scroll away with the transcript — they are siblings of the scroller, not
children of it. That correction matters, because "they scroll away" was the original argument for
moving them, and it was not true.

|                               |                                                      |
| ----------------------------- | ---------------------------------------------------- |
| `01-dark.png`                 | Dark, host offering everything                       |
| `02-light.png`                | Light                                                |
| `03-high-contrast.png`        | High contrast                                        |
| `04-dark-no-capabilities.png` | What an Electron window would show today             |
| `05-sidebar-400.png`          | **The same build at 400px — the sidebar, unchanged** |

That last one is the important one. The rail and the cap live behind a single container query at
1000px, so at sidebar width the rail generates no box at all (`display: contents`), the body has
no padding and nothing is capped. The extension view is byte-for-byte what it was.

## `proposed/` — a layout built for a window

|                               |                                                        |
| ----------------------------- | ------------------------------------------------------ |
| `01-dark-empty.png`           | The window on open: one question, one composer         |
| `02-dark-active.png`          | A conversation running                                 |
| `03-light-active.png`         | Light                                                  |
| `04-high-contrast-active.png` | High contrast                                          |
| `05-dark-no-capabilities.png` | The same, with the host offering nothing               |
| `06-dark-dock-output.png`     | The bottom dock, showing what `npm run dev` is printing |
| `07-dark-dock-terminal.png`   | The same dock **if** an interactive shell is built     |
| `08-dark-workspace-menu.png`  | The folder menu: how a second project is opened        |

Six structural changes. Same capabilities, same theme, same protocol — only the shape differs.
Five are built and one is part-built. Each says which below, and the
Status section at the end says what building them found.

**1. A title bar the app draws itself. — _built_ (10.32), with the platform's own window controls
(`titleBarOverlay` on Linux and Windows, the traffic lights on macOS) rather than drawn ones.** App name on the left, window controls on
the right, and in the centre a pill naming the folder and branch this window is pointed at. A
desktop app can have several windows open on different repositories at once, so a window has to
say which one it is; in the extension the editor answers that question for us. This one needs
`frame: false`, and then the drag region, the window controls and double-click-to-maximise are
ours to get right on Windows, macOS and Linux — a long tail of platform-specific bugs, and
nothing to show for it until Electron exists.

**2. A left rail, 280px. — _part-built_: the session list, without the rest.** New Session with its shortcut, Automations, then
sessions as two-line rows — title, then what the session _did_: `+2277 −378`, and when. A list of
past chats is far more scannable by diff size than by timestamp. Customizations sit in a pinned
footer block: Overview, Plugins, MCP Servers, Skills, Instructions. Today the session list is a
dropdown in the header, which is the right shape for a 400px sidebar and a waste of a window.

**3. The transcript capped at 760px and centred. — _built_.** The window gets wider; the text
column does not. Everything past 760px becomes margin, which puts the ceiling on line length that
was missing.

**4. A right rail, 360px, plus a status bar. — _built_.** The board, the process list and the
changed files now sit in a 360px rail instead of stacking between the transcript and the
composer, and usage has moved out of the composer into a status bar along the bottom. Moving it
also fixed something that was never in the design: usage and the keyboard hint shared one slot
in the composer's foot, and usage won it permanently, so "Enter to send" vanished after the
first reply of every session and never came back.

**5. A bottom dock for output, spanning the centre and the right rail. — _built_, as Output; the
Terminal tab is not.** In the window the process panel now hangs in this dock (`.app-dock`); in the
sidebar it stays in the right rail. Today a command's output also
becomes a tool card in the transcript. That is right for `npm test`, which
answers a question the model asked and then ends; it is wrong for `npm run dev`, which keeps
printing for an hour and scrolls the conversation away under itself.

The dock is a **row in the grid, not an overlay**, so opening it shortens the transcript rather
than covering the end of it — and `auto` height means a closed dock costs nothing, the same
reasoning as `.app-rail:empty` in the shipped CSS. It spans `main` and `panel` but deliberately
**not** `rail`: the session list is how you leave a run that is going badly, so it is the one
thing output must never cover.

A chat can have eight processes at once, so the pane has a picker rather than a single stream,
and each chip carries the id the agent itself uses — `p1`, `p2` — so the two vocabularies stay
identical.

**6. A folder menu under the workspace pill. — _built_ (10.32), as a native menu.** Opening a
second project already works from the native `File` menu; what is drawn here is the in-window
surface for it. The answer to "how do I work on two folders at once" is **windows**, not tabs and
not a multi-root tree. It lists the
folders already open, then recents, then `Open Folder…`. Picking one opens or focuses that
window; it never re-points the window you are in, because a run in progress is scoped to this
root and its approvals belong to it. Recents are disambiguated by their parent directory, since
`~/work/api` and `~/side/api` are otherwise the same line twice — which `recentLabels()` in
`projects.ts` already does.

The current folder is marked **"This window"** rather than given a tick. A tick implies the others
could be ticked too, which is precisely the multi-root idea this rejects — see
[Why one folder per window](#why-one-folder-per-window).

The one piece **not** built is the Changes/Files tabs — the rail stacks its panels rather than
tabbing between them. That is on hold rather than pending; the reasoning is under Status below.

Capability gating is unchanged and still holds: compare `02` with `05`. "Insert at cursor" and
"Open in terminal" are **gone, not disabled**, while Copy, Stop and Restart stay — those work
anywhere. I verified that in the DOM rather than by eye.

## What 3 and 4 cost, in the end

Less than this file first estimated, because the estimate was wrong about the structure.

The changed-files and process panels were already direct children of `.app`, siblings of the
transcript rather than children of it, so moving them was a change of _placement_, not of
structure. `App.tsx` gained two wrapper elements and no logic. Everything else is CSS.

**The sidebar is protected by a container query, not a media query.** `@media` asks how big the
screen is; the question that matters is how much room _this UI_ has, since a 1600px monitor can
still be showing a 400px sidebar. `.app` declares `container-type: inline-size` and every
wide-layout rule sits inside `@container (min-width: 1000px)`. Below that, the rail is
`display: contents` — it generates no box at all and its children lay out exactly as they did
before the wrapper existed.

Three things only turned up by measuring the running app rather than reading the CSS:

- A `content-box` default made the 760px cap render at 786px, so the text column and the composer
  disagreed about where their edge was.
- An empty rail still reserved its 360px, which is the normal state of a fresh chat: no changed
  files, no processes, no board. The window would have opened with the conversation shoved
  off-centre against a blank column. Fixed with `.app-rail:empty { display: none }` and a
  matching `:has()` reset on the padding.
- The screenshots in `current/` had been loading nothing at all, because moving them into that
  folder broke the harness's relative paths by one level.

## Output or a terminal? — the decision behind change 5

These are two different features wearing the same word, and the mockup shows both so the choice
can be made on sight rather than in the abstract.

**Output** (`06`) is what Phase 10.27 already specifies: xterm.js fed by the same `ProcessManager`
events the extension's pseudoterminal uses at `ChatViewProvider.ts:1555-1582`. Everything it needs
exists — `ProcessManager` already spawns, buffers 1MB per process, emits `start`/`output`/`exit`,
and stops by owner. The renderer only has to draw a stream it is already sent. Nothing is typed
into it, because nothing can be: the agent started those processes.

**A terminal** (`07`) is a shell you type into, which is a different proposition:

- `node-pty` is a **native module** — it needs `electron-rebuild` in the packaging pipeline, on
  three platforms.
- The renderer is `sandbox: true` with `contextIsolation: true`, so the pty must live in the
  **main** process and stream over the existing IPC bridge. It cannot be spawned where it is drawn.
- `index.html` sets `style-src 'self'` with no `unsafe-inline`. xterm.js writes inline styles, so
  this needs verifying before anything is built — a detail that would otherwise surface as a blank
  pane at the end of the work rather than the start.

So the dock's **Terminal tab only appears with `?pty=1`**. That is the same rule the rest of this
mockup follows and the rule 10.22 sets: what the host cannot do is **absent, not disabled**. A
greyed-out tab would promise a shell the app has no way to deliver.

Worth saying plainly: Output is the one that is specified, cheap, and useful the day it lands.
A terminal is a real feature with a real cost, and the screenshot exists so that cost can be
weighed rather than assumed.

## Why one folder per window

Change 6 answers "how do I work on two folders at once" with a second window, and that is a
constraint rather than a preference.

`resolveInWorkspace` (`workspaceGuard.ts:14`) assumes **exactly one root**, and that assumption is
what stops the agent writing outside the folder you opened. Security invariant #5 in
[../../docs/desktop-plan.md](../../docs/desktop-plan.md) states it and says not to loosen it.

Underneath, core still holds module-level state that assumes one agent per process: `heldHere`
(`mcp/browserProfile.ts`), `thinkingRejected` (`AnthropicProvider.ts`), `tokenCache`
(`agent/attachments.ts`), and `ProcessManager`'s `p1, p2…` ids. Electron gives each window its own
renderer, but the **main process is shared** — so two projects in one window would mean two agents
sharing all four. One window is one project is one agent, and `agent.ts` is built that way
deliberately.

The machinery already exists: `openProject()` dedupes by `projectKey`, so a symlinked or
differently-spelled path focuses the window that is already open instead of making a twin, and
`windowTitle()` and `recentLabels()` disambiguate folders that share a name. The menu is a
**surface for what the app already does**, not a new capability.

A multi-root window is therefore not a layout change. It is an audit of those four pieces of
shared state, plus a different containment rule — a separate decision, and a larger one.

## `proposed/` — the screens the extension never needed

Added with [../../docs/desktop-design.md](../../docs/desktop-design.md). The layout above is
about shape; these are about two things the VS Code host supplied for free and the desktop app
has to draw itself. Both use the real theme file and no build.

**The trusted settings window** — `settings.html`, _built_ as `settingsWindow.ts`: Providers in 10.31,
Approvals, Editor and Notifications in 10.33. A separate window with its own preload, so an
API key never passes through the renderer that displays Markdown from places we do not control.
It shows whether a key is set and can replace or clear it. It cannot read one back.

|                                |                                                                                      |
| ------------------------------ | ------------------------------------------------------------------------------------ |
| `settings-first-run.png`       | A new user: three steps, empty fields, **Test connection** runs on Save              |
| `settings-connected.png`       | The result of that test: the model's name and a latency, never the key               |
| `settings-bad-key.png`         | A 401, in plain words                                                                |
| `settings-bad-endpoint.png`    | Plain `http`: **nothing is sent**, because a key is not sent to find out if it works |
| `settings-no-keychain.png`     | No OS keychain: the field is disabled, with the two ways forward                     |
| `settings-env.png`             | `MITRAM_API_KEY` in use: its source is shown and its value never is                  |
| `settings-approvals.png`       | Agentic mode, approve-everything, and the always-allowed command list                |
| `settings-editor.png`          | The editor command, and why it is read from your settings only                       |
| `settings-light.png`           | Light                                                                                |

```
/designs/desktop/proposed/settings.html?state=first-run|ok|testing|bad-key|bad-endpoint|no-keychain|env|stored
                                       &section=providers|approvals|editor|notifications
                                       &theme=dark|light|high-contrast|system
```

**The in-app diff panel** — `diff.html`, _built_ in 10.27 as `DiffPanel`. What "View diff" shows when there is no editor to open.
A sheet over the window with the proposed change, side by side or unified, and Allow and Reject
in its footer because it covers the approval card. Read-only: the right-hand side is a snapshot,
not the live file, which is the one thing the VS Code diff editor does that this cannot.

|                   |                                                    |
| ----------------- | -------------------------------------------------- |
| `diff-split.png`   | Side by side, with removals beside what replaced them |
| `diff-unified.png` | The same change, unified                           |
| `diff-large.png`   | A file too large to preview                        |
| `diff-light.png`   | Light                                              |

```
/designs/desktop/proposed/diff.html?view=split|unified&state=diff|large&theme=dark|light|high-contrast
```

These are mockups, not the shipped UI. Colours are the theme's own, and the syntax colours are
those the UI's `highlight.js` blocks already use.

## Regenerating

**`proposed/`** needs no build — it links the theme from source:

```sh
python3 -m http.server 8766          # from the repo root, not from this folder
```

```
/designs/desktop/proposed/layout.html?state=empty&theme=dark
/designs/desktop/proposed/layout.html?state=active&theme=dark
/designs/desktop/proposed/layout.html?state=active&theme=light
/designs/desktop/proposed/layout.html?state=active&theme=high-contrast
/designs/desktop/proposed/layout.html?state=active&theme=dark&caps=none
/designs/desktop/proposed/layout.html?state=active&theme=dark&dock=output
/designs/desktop/proposed/layout.html?state=active&theme=dark&dock=output&pty=1
/designs/desktop/proposed/layout.html?state=active&theme=dark&menu=workspace
```

- `state` — `empty` or `active`
- `theme` — `dark`, `light`, `high-contrast`, `high-contrast-light`, `system`
- `caps` — `all` or `none`
- `dock` — `output` or `closed` (default `closed`)
- `pty` — `1` adds the interactive Terminal tab; omitted, it is absent rather than disabled
- `menu` — `workspace` opens the folder menu under the pill

**`current/`** renders the real bundle, so it needs `npm run build` first, then the same server
and `/designs/desktop/current/preview.html?theme=dark&caps=all`.

Serve from the **repo root** in both cases: the pages reach the bundle and the theme by relative
path, so serving a subfolder gives a blank window and a row of 404s.

### How `current/` runs the real UI with no source change

The bundle calls `acquireVsCodeApi()` at startup. `preview.html` stubs it in a classic `<script>`
— which runs before the deferred module bundle — then delivers host messages via
`window.postMessage`, which `createWebviewTransport` already listens for. The real renderer, the
real transport and the real reducer all run untouched; only the host is fake. It replies to
`ready` the way `ChatViewProvider.init()` does: `capabilities` first, before any content.

## Status

Changes **3 and 4 are built and shipping** — in the extension as well as in the window, since
the container query gives the sidebar back exactly what it had. They needed no Electron, which
is why they went first. The **status bar is built too**: usage moved out of the composer, which
also gave the keyboard hint back its slot.

Change **1 is not built** — the custom title bar — and neither are the Changes/Files tabs, which
are on hold rather than pending: see the note below. Change **2 is part-built**: `SessionRail`
draws every chat in a left rail in the window and nothing in a sidebar, but without the per-chat
diff stats, Automations and the customization footer — see *What the left rail would need*
below for why those wait. Change **5 is built** as Output, in a dock along the bottom.

**The diff panel is built** (Phase 10.27): `DiffPanel` draws `diff.html`'s sheet, side by side or
unified, with Allow and Reject in its footer while the change it previews is still pending.

Electron **is** installed now, and the window runs with an agent behind it.

### What building 5 and 6 actually found

Both turned out to be smaller than the mockup implies, and in each case because the work was
already half done somewhere else.

**The folder menu (6) was already shipped — as a native menu.** `File ▸ Open Folder…` is on
`Ctrl O` and `File ▸ Open Recent` lists the last ten, deduped by `projectKey` and labelled by
`recentLabels()`. Opening a second project works today. What the mockup adds is the *in-window
pill*, and that hangs off the custom title bar — change 1, not built — so it is downstream of a
decision about drag regions on three platforms. The function exists; only the surface is
missing. Drawn, not built, on purpose.

**The dock's data is wired; its layout is not.** The desktop window answered neither
`watchProcess` nor `processAction`, so `ProcessPanel` drew an empty panel and its buttons posted
messages nothing read. That is now fixed in `packages/desktop/src/agent.ts`: the list is
published when the window loads and whenever a process starts, exits or is removed, and a
watched process's output is gathered on a 200ms timer rather than sent per write.

The panel this feeds is the **existing right rail**, not the bottom dock drawn in `06`. Moving it
to the bottom is a layout change that can now be made against data that works — which is the
right order, but it does mean the screenshot is still a proposal.

`terminal` is deliberately not handled. It is one of the four `ProcessAction` values, but this
host does not claim `openInTerminal`, so `ProcessPanel` draws no button for it and the message
is never sent. Handling it would be answering something the renderer has no way to ask.

**`Ctrl N` needed no protocol message at all.** The comment at `menu.ts:84` said a New Chat item
would have "nothing to send", because `newChat` was renderer→host only — and this README repeated
that. Both were wrong by the time I checked: the menu is built in the **main** process, which is
where the agents live (`agentByWebContents`), so the item calls `agent.handle({ type: 'newChat' })`
directly — the same entry the renderer's own button uses. The comment's second claim, that the
window had no session storage, had also lapsed: `DesktopAgent` has had a `SessionStore` since
sessions were added. The item, the stale comment and the test that asserted its absence have all
been corrected.

### What the left rail would need

Change 2 is the one piece of the mockup that should **not** be built as drawn, and it is worth
saying why in detail, because the drawing is persuasive.

- **The data behind the rows does not exist.** `SessionSummary` is `{ id, title, updatedAt }`.
  The rows in the mockup show `+2277 −378` — their whole argument is that you scan by *size of
  change* rather than by timestamp. Nothing computes a per-session diff stat anywhere in the
  codebase. That is a feature, not a layout.
- **Five of its labels name things that do not exist**: Automations, Archive, Skills, Plugins,
  Instructions. Shipping them would be five promises the app cannot keep — exactly what the
  absent-not-disabled rule exists to prevent.
- **The CSS is shared with the extension.** `packages/ui` serves both, and the wide rules live in
  `@container (min-width: 1000px)` precisely because a VS Code sidebar can be dragged that wide.
  A new left column under that query would appear in the extension too, and there is no
  desktop-only signal in `packages/ui` to gate it — `Capabilities` carries four booleans about
  what the host can *do*, not which host it is.
- **Most of its value already exists.** The header's history dropdown lists every session with
  its title, its time and a status dot, and switches or deletes. What a rail adds over it is
  persistence — worth having, but a smaller gain than the drawing suggests.

The honest order is: compute the diff stats first, and the rail becomes worth building. Build the
rail first, and it is a dropdown that takes 280px.

### The Changes/Files tabs, and why they are on hold

The mockup put Changes and Files behind tabs. Two things make that worse here than it looks:

- **The tabs in the mockup were homogeneous** — two views of the same kind of thing, files. The
  real rail holds three _different_ kinds: a task board, running processes, and edited files.
  Tabbing those hides information rather than organising it: you would miss a process exiting
  because you happened to be looking at Changes.
- **There is nothing to put in a Files tab.** No protocol message carries a file tree. Building
  one is a feature — a new `HostToWebview` message and a gitignore-aware walk — not layout
  polish.

And measured in the running rail at 1440×900: the changed-files panel is 148px and the process
bar 23px, in a rail 836px tall. They already fit, with room to spare. Tabs would cost visibility
today and buy space that is not needed until the rail is full.
