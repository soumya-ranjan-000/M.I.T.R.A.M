# Desktop design

Two folders, and the difference between them is the point.

|                 |                                                                   |
| --------------- | ----------------------------------------------------------------- |
| **`current/`**  | What is **built and shipping**. The real bundle, outside VS Code. |
| **`proposed/`** | What is still **only a mockup**: a title bar and a left rail.     |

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

|                               |                                                |
| ----------------------------- | ---------------------------------------------- |
| `01-dark-empty.png`           | The window on open: one question, one composer |
| `02-dark-active.png`          | A conversation running                         |
| `03-light-active.png`         | Light                                          |
| `04-high-contrast-active.png` | High contrast                                  |
| `05-dark-no-capabilities.png` | The same, with the host offering nothing       |

Four structural changes. Same capabilities, same theme, same protocol — only the shape differs.
Two of them now exist; two do not.

**1. A title bar the app draws itself. — _not built_.** App name on the left, window controls on
the right, and in the centre a pill naming the folder and branch this window is pointed at. A
desktop app can have several windows open on different repositories at once, so a window has to
say which one it is; in the extension the editor answers that question for us. This one needs
`frame: false`, and then the drag region, the window controls and double-click-to-maximise are
ours to get right on Windows, macOS and Linux — a long tail of platform-specific bugs, and
nothing to show for it until Electron exists.

**2. A left rail, 280px. — _not built_.** New Session with its shortcut, Automations, then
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

## `proposed/` — the screens the extension never needed

Added with [../../docs/desktop-design.md](../../docs/desktop-design.md). The layout above is
about shape; these are about two things the VS Code host supplied for free and the desktop app
has to draw itself. Both use the real theme file and no build.

**The trusted settings window** — `settings.html`. A separate window with its own preload, so an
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

**The in-app diff panel** — `diff.html`. What "View diff" shows when there is no editor to open.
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
```

- `state` — `empty` or `active`
- `theme` — `dark`, `light`, `high-contrast`, `high-contrast-light`, `system`
- `caps` — `all` or `none`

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

Changes **1 and 2 are not built** — the custom title bar and the 280px left rail — and neither
are the Changes/Files tabs. The tabs are on hold rather than pending: see the note below.

Electron **is** installed now, and the window runs. It has real `SystemPort` and `EditorPort`
implementations, so it can copy text, open a file and move one to the recycle bin — but no agent
behind them, so it cannot answer a message with a model.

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
