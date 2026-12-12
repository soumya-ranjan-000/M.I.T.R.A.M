# @mitram/desktop

The Electron shell. **Scaffolded, not installed, and not wired to an agent.**

Every file here is written and reviewable. Nothing has been fetched: `electron` and
`electron-builder` are declared in `package.json` but absent from `node_modules`, and this
package is **not** in the root `workspaces` array, so a plain `npm install` at the root will not
pull them in. That is on purpose — the two together are a few hundred megabytes, and the point of
scaffolding first is that the security boundary can be read before anything that large lands on
disk.

## What is here

| | |
|---|---|
| `src/preload.ts` | **The security boundary.** Read this one first. |
| `src/main.ts` | The main process: one window, strict settings, no navigation. |
| `src/renderer/index.html` | The page, with a CSP at least as strict as the webview's. |
| `scripts/stage.mjs` | Copies the UI bundle next to the compiled main process. |
| `electron-builder.yml` | Packaging. Unsigned, which is the honest state of a scaffold. |

## The preload is the part worth reviewing

It exposes exactly two functions and deliberately **not** `ipcRenderer`:

```ts
window.mitram = { send, receive }
```

A renderer handed `ipcRenderer` can send on *any* channel. This app renders Markdown from places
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

## What it does not do

**There is no agent.** The main process answers exactly one message, `ready`, and the answer is
the honest one: `capabilities: {}`. By the rule from 10.22 the UI reads an absent flag as "no",
so the window shows no "Insert at cursor" and no "Open in terminal" rather than buttons that do
nothing. Every other message is ignored on purpose. Wiring a half-working agent in would be worse
than wiring none — a window that answers some messages and silently drops others is much harder
to reason about than one that says plainly what it cannot do.

What is missing before it could run for real:

- `EditorPort` — four methods still unimplemented outside VS Code.
- `SystemPort` — all of it.
- Session storage, settings and secret storage, all currently backed by VS Code APIs.

**The window renders today's one-column UI, not the approved layout.** The three-column desktop
design in `designs/desktop/proposed/` is separate work: `App.tsx` renders a single column, and
the changed-files, process and usage components would need lifting out of the transcript into a
right panel and a status bar. Nothing in this folder changes that, and the screenshots in
`designs/desktop/current/` are what a window started today would actually look like.

## Trying it, once you decide to

Nothing below works until the dependencies are installed, which is the step this scaffold is
waiting on:

```sh
npm install --workspace @mitram/desktop   # fetches electron (~hundreds of MB)
npm run build:ui                          # from the repo root; stage.mjs needs the bundle
npm --workspace @mitram/desktop start
```

To package: `npm --workspace @mitram/desktop run package`.

Installing it also means adding `packages/desktop` to the root `workspaces` array. Until then
this package is invisible to the root tooling, which is why `npm run typecheck`, `npm test` and
`npm run build` all pass with `electron` absent — none of them look in here. It is also excluded
from the published extension by `.vscodeignore`, so none of it ships inside the `.vsix`.
