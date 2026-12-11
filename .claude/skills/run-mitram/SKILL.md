---
name: run-mitram
description: Build, run, and drive the M.I.T.R.A.M VS Code extension end to end in an Extension Development Host against a fake model. Use when asked to run or start the extension, press F5, confirm a change in the real app, take a screenshot of the chat, or test chats, approvals, background runs or background processes without a real API key.
---

M.I.T.R.A.M is a VS Code extension with a React webview chat. An agent drives it with
`.claude/skills/run-mitram/driver.mjs`: it starts a fake Anthropic Messages API
(`fake-api.mjs`), launches an Extension Development Host with a throwaway profile pointed at it,
sets the API key through the real command, opens the chat, and then takes steps (send, click, read
text, screenshot) posted to `localhost:9400` until `quit`. No real key, endpoint or tokens are used.

All paths are relative to the repo root.

## Prerequisites

Verified on Linux with a desktop session (Wayland), VS Code 1.142 installed as a snap (`code` on
`PATH`), Node 22, `pgrep` and `curl`. The window opens on the screen. A headless machine would need
a virtual display (xvfb); that has not been tried.

## Build

```bash
npm run install:all
npm run build
```

Rebuild after every change: the host loads `dist/` and `packages/ui/dist/`.

## Run (agent path)

One-time per run directory: the driver loads playwright-core from there, not from the repo.

```bash
export MITRAM_RUN_DIR="${MITRAM_RUN_DIR:-/tmp/mitram-run}"
npm i --prefix "$MITRAM_RUN_DIR" playwright-core@1.58.2
```

Start the driver and wait for it (about 20 s):

```bash
node .claude/skills/run-mitram/driver.mjs > "$MITRAM_RUN_DIR/driver.log" 2>&1 &
timeout 90 bash -c 'until grep -qE "driver ready|failed|missing|Something" "$MITRAM_RUN_DIR/driver.log"; do sleep 1; done'; cat "$MITRAM_RUN_DIR/driver.log"
```

Then post steps, one per line. Each request answers with what its steps printed:

```bash
curl -s localhost:9400 --data-binary $'send LONG 5 ALPHA\nwaittext Finished ALPHA.|20000\nss first-run\napilog'
curl -s localhost:9400 --data-binary $'click button[aria-label="New chat"]\nsend ASK BRAVO\nwaittext Waiting for your approval|10000\nclicktext Allow\nwaittext Finished BRAVO.|15000'
curl -s localhost:9400 --data-binary $'click button[aria-label="New chat"]\nsend SERVE KILO\nwaittext Waiting for your approval|10000\nclicktext Allow\nwaittext Finished KILO.|20000\nclicktext Show p1 in the terminals panel\nsleep 2000\ntext .procs-meta\nss processes'
curl -s localhost:9400 -d quit
```

Screenshots land in `$MITRAM_RUN_DIR/shots/`. Look at them. The fake API's request log is
`$MITRAM_RUN_DIR/fake-api.log` (also the `apilog` step), VS Code's output `$MITRAM_RUN_DIR/code.log`.

| step | what it does |
|---|---|
| `send <text>` | type a message in the chat and press Enter |
| `click <css>` | DOM-click an element in the chat webview |
| `clicktext <text>` | click the first chat button whose text contains `<text>` |
| `text [css]` / `eval <js>` | read the chat's text / evaluate in the chat webview |
| `waittext <text>[\|ms]` | wait until the chat shows `<text>` (default 20 s); prints `found` or `TIMEOUT` |
| `palette <title>` | run a Command Palette command (only if it is the first match) |
| `key <keys>` / `type <text>` | keys or text to the workbench |
| `ss <name>` | screenshot the window |
| `apilog [n]` | last requests the fake API saw |
| `quit` | close VS Code and the fake API |

What the fake model does (see the top of `fake-api.mjs`), keyed on the message; the capitalised
word after the keyword tags the replies:

| message | the agent… |
|---|---|
| `LONG <n> <TAG>` | runs `sleep <n>` (auto-approved), then says `Finished <TAG>.` |
| `ASK <TAG>` | runs `touch asked.txt`, which waits for approval |
| `SERVE <TAG>` | starts a background process printing a line a second (needs approval) |
| text naming `read_process_output` and `background process pN` | reads that process's output |
| `FAIL <TAG>` / `FAIL SLOW <TAG>` | gets HTTP 400, at once / after 4 s |
| anything else | replies `Hello <TAG>.` |

Settings a test needs (e.g. `"mitram.maxConcurrentRuns": 1`) go in
`$MITRAM_RUN_DIR/profile/User/settings.json`; VS Code picks them up live, and the driver keeps them
on the next launch. Useful selectors: `button[aria-label="New chat"]`,
`button[aria-label^="Chat history"]`, `button[aria-label="Delete this chat"]`,
`button[aria-label="Stop"]`, `.bg-tasks` (other chats), `.procs-chip` / `.procs-meta` (processes),
`.changes` (changed files), `.error-box`, `.working`.

## Run (human path)

F5 in VS Code ("Run Extension" in `.vscode/launch.json`) opens the same host with your own profile,
key and endpoint. Real requests, real tokens.

## Test

```bash
npm test
```

All suites pass (867 tests at the time of writing). They do not cover `ChatViewProvider` or the
webview, which is what the driver is for.

## Gotchas

- **Keys typed before a palette or input box opens go to whatever has focus.** On a fresh profile
  that was the built-in Chat panel; Enter sent the text there and it signed in to GitHub with the
  real account of whoever was at the machine, storing a token in the throwaway profile. The driver
  now waits for the palette, checks the highlighted command before pressing Enter, types the key
  only into a password box, and sets `chat.disableAIFeatures` in the profile. If a GitHub sign-in
  prompt ever appears: `quit`, then `rm -rf "$MITRAM_RUN_DIR/profile"`.
- **Webview frames that already existed when the CDP connection was made are invisible to it.**
  The driver keeps one connection for the whole session and hides/shows the side bar once after
  connecting so the chat view is rebuilt. A second connection (another script) will not see the chat.
- **The snap VS Code ignores SIGTERM on its main process**, respawning helpers instead. `quit` sends
  SIGKILL after 3 s. Background processes the agent started die with the extension host.
- **Commands with shell syntax (`;`, `|`, `$(`) always ask for approval**, even if
  `mitram.autoApproveCommands` matches. That is why `LONG` runs plain `sleep <n>` and `SERVE` waits for Allow.
- **Secret storage needs `--password-store=basic`** in a fresh profile; without it "Set API Key" has
  nowhere to store the key.
- The toast "All installed extensions are temporarily disabled" comes from `--disable-extensions` and is harmless.

## Troubleshooting

- **The chat shows "No API key set" on the first message**: the key step did not reach the password
  box. Look at `$MITRAM_RUN_DIR/shots/setup-failed.png` if it exists, `quit`, and start again.
- **`Something already listens on port 9333`**: an earlier driver or host is still running.
  `curl -s localhost:9400 -d quit`, or close that VS Code window.
- **`chat webview not found`**: the M.I.T.R.A.M view is closed; post `palette M.I.T.R.A.M: Focus Chat`.
- **`playwright-core is missing`**: run the `npm i --prefix "$MITRAM_RUN_DIR" ...` line above.
