# pi-one for VS Code / VSCodium

The [pi-one](https://github.com/mariuswin/pi-one) chat (the hub and its nodes) and node graph in
editor panels, so the file explorer, global search and git of VS Code sit right next to them. It is the same chat
as in the pi-one desktop window: messages, tool chips, Markdown with Mermaid diagrams and code, model
class and effort, the hub's dialogs.

This extension is pi-one's main GUI and gets new features first; the desktop window
(`bin/pi-one-gui`) is an optional extra built from the same code.

![The graph panel and a node's chat in VSCodium](https://raw.githubusercontent.com/mariuswin/pi-one/main/docs/images/vscode-graph-chat.png)

The extension is thin: it finds the running `hubd` (pi-one's local server), opens webviews with
the chat and the graph, and opens the files the chat points at. The pages talk to hubd directly
on 127.0.0.1.

## Build and install

From a pi-one checkout (on NixOS: prefix each command with `nix develop -c`, the dev shell has
esbuild and vsce):

```sh
npm ci && npm --prefix gui ci
npm run vscode:package                         # → vscode/pi-one.vsix
codium --install-extension vscode/pi-one.vsix  # or: code --install-extension vscode/pi-one.vsix
```

`npm run vscode:build` alone builds without packaging: the webview bundles (chat:
`gui/src/webview.tsx` → `vscode/media/webview.js`, graph: `gui/src/graphview.tsx` →
`vscode/media/graph.js`, sharing one stylesheet and the React/hubd-client chunk) and the extension (`vscode/src/extension.ts` → `vscode/out/extension.cjs`).

## Use

Command palette → **pi-one: Open chat**. That is all: the panel finds a running hubd (pi-one's
local server) through `~/.pi/hub/hubd.json`, and starts one when none runs ("Starting the hub…",
the chat opens when it is up). It follows hubd when it starts later, restarts (new port and
token) or stops, without reloading the window.

**pi-one: Open Graph View** opens the node graph (the desktop GUI's Graph tab) in a second panel,
live like the chat. Clicking a node opens it in the chat panel (opened beside the graph if it is
not open yet); **Hub** goes back to the hub. Each panel has a button in its title bar for the other
one, and both come back after a window reload. Other extensions and keybindings can open a node
with the command `piOne.openNode` and a slug.

What it starts, first match wins:

1. `piOne.hubStartCommand`, if set: a shell command line, or an argument list (no shell).
2. `pi-one-hubd` on PATH: hubd without a window, from the Nix package (`nix build .#pi-one-gui`
   or the system package; newer than 0.1.0's first build).
3. A pi-one checkout, `PI_ONE_DIR` or an open workspace folder (with `node_modules`), run with
   `node` from PATH.
4. `pi-one-gui` on PATH: the desktop window, which starts hubd and keeps it while it is open.

A hubd started from 1–3 runs in the background and keeps running after VS Code closes (to stop
it, end the process whose `pid` is in `~/.pi/hub/hubd.json`). Its output goes to
`$TMPDIR/pi-one-vscode-hubd.log`. If nothing comes up within 15 s the panel says why, with a
**Retry** button (fix the cause, e.g. set `piOne.hubStartCommand`, then retry).
`piOne.autoStart: false` turns starting off; the panel then waits for a hubd you start yourself.

This is the only way the panel connects: there is no manual "connect" step. A hub folder other
than `~/.pi/hub` goes into `piOne.hubDir` (a hubd the extension starts gets it as `PI_HUB_DIR`).

- The selector at the top switches between the hub and a node; the hub opening a node switches
  too.
- File paths in the chat (in `code` or links) open in the editor beside the chat, at the line if
  there is one (`src/a.ts:12`). Relative paths belong to the open node's folder, else the
  workspace. **Alt-click** opens the git diff of the file (VS Code's "Open Changes").
- Clicking a delegated job (in the job dock, its chip or its result card) opens the node's
  Claude Code / Agents tab on that job's session, live while it runs.
- Only one hub runs at a time. The desktop app and this panel can both be open; they show the
  same hub.

## How it connects (security)

hubd only listens on 127.0.0.1 and needs its session token. The browser and the desktop app use
a cookie; the webview has another origin (`vscode-webview://…`), so it sends the token as a
Bearer header, and in the URL (`?access_token=`) only for the WebSocket and images, where no
header can be set. hubd answers CORS requests from webview origins only, and only with the token.
The page's Content Security Policy allows scripts only from the extension and network access
only to that hubd.
