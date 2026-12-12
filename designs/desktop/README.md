# Desktop design

Two folders, and the difference between them is the point.

| | |
|---|---|
| **`current/`** | The UI as it is today, running outside VS Code. **The real shipped bundle.** |
| **`proposed/`** | A desktop layout. **A hand-written mockup**, not the app. |

## `current/` — what we have, and why it is not a desktop app

These four screenshots are the genuine article: `current/preview.html` loads
`packages/ui/dist/assets/index.js`, the same file the extension loads, and feeds it a fake host.
No source file was touched to produce them.

And that is exactly what they show — **the sidebar, stretched to 1180px.** One column, full
width, with every panel inline in the scroll. At that width a line of body text runs to roughly
160 characters, about double what is comfortable to read. The changed-files list, the process
panel and the usage bar all sit *inside* the transcript, so they scroll away precisely when a run
is going and you want to watch them.

Nothing here is broken. It is a sidebar that has been given more room and has no idea what to do
with it.

| | |
|---|---|
| `01-dark.png` | Dark, host offering everything |
| `02-light.png` | Light |
| `03-high-contrast.png` | High contrast |
| `04-dark-no-capabilities.png` | What an Electron window would show today |

## `proposed/` — a layout built for a window

| | |
|---|---|
| `01-dark-empty.png` | The window on open: one question, one composer |
| `02-dark-active.png` | A conversation running |
| `03-light-active.png` | Light |
| `04-high-contrast-active.png` | High contrast |
| `05-dark-no-capabilities.png` | The same, with the host offering nothing |

Four structural changes. Same capabilities, same theme, same protocol — only the shape differs.

**1. A title bar the app draws itself.** App name on the left, window controls on the right, and
in the centre a pill naming the folder and branch this window is pointed at. A desktop app can
have several windows open on different repositories at once, so a window has to say which one it
is; in the extension the editor answers that question for us.

**2. A left rail, 280px.** New Session with its shortcut, Automations, then sessions as two-line
rows — title, then what the session *did*: `+2277 −378`, and when. A list of past chats is far
more scannable by diff size than by timestamp. Customizations sit in a pinned footer block:
Overview, Plugins, MCP Servers, Skills, Instructions.

**3. The transcript is capped at 760px and centred.** This is the single biggest change. The
window gets wider; the text column does not. Everything past 760px becomes margin, which is what
makes long replies readable at 1440px and beyond.

**4. A right panel, 360px, plus a status bar.** Changes and Files as tabs, with the process list
below. Usage moves to the status bar. All three of these are currently inline in the transcript —
lifting them out is what the extra width should actually buy, and it is why the centre column can
afford to be narrow.

Capability gating is unchanged and still holds: compare `02` with `05`. "Insert at cursor" and
"Open in terminal" are **gone, not disabled**, while Copy, Stop and Restart stay — those work
anywhere. I verified that in the DOM rather than by eye.

## What this would cost

Worth being plain about, because the screenshots make it look closer than it is.

- **`App.tsx` renders a single column today.** This needs a layout shell around it, and the
  changed-files, process and usage components lifted out of the transcript and re-parented into
  the panel and status bar. They are already standalone components, so this is re-parenting
  rather than a rewrite — but it is real work, and it touches the busiest file in the UI.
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
*before* Electron and `electron-builder` are added, and before the UI is restructured to fit it.
