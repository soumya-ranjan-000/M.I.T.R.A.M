# Desktop design

Two folders, and the difference between them is the point.

|                 |                                                                              |
| --------------- | ---------------------------------------------------------------------------- |
| **`current/`**  | The UI as it is today, running outside VS Code. **The real shipped bundle.** |
| **`proposed/`** | A desktop layout. **A hand-written mockup**, not the app.                    |

## `current/` — what we have, and why it is not a desktop app

These four screenshots are the genuine article: `current/preview.html` loads
`packages/ui/dist/assets/index.js`, the same file the extension loads, and feeds it a fake host.
No source file was touched to produce them.

And that is exactly what they show — **the sidebar, stretched to 1180px.** One column, full
width, with the panels stacked above the composer.

Two things measured in the running app at 1440×900, because an earlier draft of this file
asserted both from the screenshots and got both wrong:

- **Vertical space is the real cost.** The window is 900px tall and the transcript gets 521 of
  them — **58%**. The changed-files panel alone takes 148px, the process bar another 23, and they
  sit between the transcript and the composer permanently. The reply you are reading is squeezed
  by a file list you are not.
- **Line length is a capacity problem, not a current one.** A character is 6.88px, so a
  full-width bubble holds roughly **200 characters** before wrapping. The longest line in this
  sample ran to 112. It is not unreadable today; it has no ceiling, so one long paragraph with no
  code block in it will be.

The panels do **not** scroll away with the transcript — they are siblings of the scroller, not
children of it. That correction matters, because "they scroll away" was the original argument for
moving them, and it was not true.

Nothing here is broken. It is a sidebar that has been given more room and has no idea what to do
with it.

|                               |                                          |
| ----------------------------- | ---------------------------------------- |
| `01-dark.png`                 | Dark, host offering everything           |
| `02-light.png`                | Light                                    |
| `03-high-contrast.png`        | High contrast                            |
| `04-dark-no-capabilities.png` | What an Electron window would show today |

## `proposed/` — a layout built for a window

|                               |                                                |
| ----------------------------- | ---------------------------------------------- |
| `01-dark-empty.png`           | The window on open: one question, one composer |
| `02-dark-active.png`          | A conversation running                         |
| `03-light-active.png`         | Light                                          |
| `04-high-contrast-active.png` | High contrast                                  |
| `05-dark-no-capabilities.png` | The same, with the host offering nothing       |

Four structural changes. Same capabilities, same theme, same protocol — only the shape differs.

**1. A title bar the app draws itself.** App name on the left, window controls on the right, and
in the centre a pill naming the folder and branch this window is pointed at. A desktop app can
have several windows open on different repositories at once, so a window has to say which one it
is; in the extension the editor answers that question for us.

**2. A left rail, 280px.** New Session with its shortcut, Automations, then sessions as two-line
rows — title, then what the session _did_: `+2277 −378`, and when. A list of past chats is far
more scannable by diff size than by timestamp. Customizations sit in a pinned footer block:
Overview, Plugins, MCP Servers, Skills, Instructions.

**3. The transcript is capped at 760px and centred.** The window gets wider; the text column does
not. Everything past 760px becomes margin, which puts a ceiling on line length — at full width a
bubble holds about 200 characters before wrapping, and nothing stops it growing with the window.

**4. A right panel, 360px, plus a status bar.** Changes and Files as tabs, with the process list
below, and usage in the status bar. Today these are stacked between the transcript and the
composer, where they cost **vertical** space permanently: at 900px tall the transcript gets 521,
and the changed-files panel alone takes 148. Moving them sideways is what the extra width should
buy, and it is why the centre column can afford to be narrow.

Capability gating is unchanged and still holds: compare `02` with `05`. "Insert at cursor" and
"Open in terminal" are **gone, not disabled**, while Copy, Stop and Restart stay — those work
anywhere. I verified that in the DOM rather than by eye.

## What this would cost

Worth being plain about, because the screenshots make it look closer than it is.

- **`App.tsx` renders a single column today.** The changed-files and process panels are already
  direct children of `.app`, siblings of the transcript rather than children of it, so moving
  them into a right rail is a change of _placement_, not of structure — cheaper than it looked
  from the screenshots. The usage bar is the exception: it lives inside `Composer`, so putting it
  in a status bar means moving a prop as well as a box.
- **A custom title bar means `frame: false`** in the main process, and then the drag region, the
  window controls and double-click-to-maximise behaviour are ours to get right on Windows, macOS
  and Linux. The alternative — keeping the OS frame — is free, and loses the workspace pill.
- **The extension keeps the current layout.** A sidebar is 400px and none of this applies there,
  so the shell has to be conditional. That is a fork in the UI's structure, and worth agreeing on
  before it is built rather than after.

My honest read: changes 3 and 4 (capped text column, panels lifted out) are most of the benefit
for a fraction of the cost, and neither needs Electron to exist. Change 1 is the one with a long
tail of platform-specific bugs.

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

Nothing in Phase 10E is installed or scaffolded. These exist so the layout can be settled
_before_ Electron and `electron-builder` are added, and before the UI is restructured to fit it.
