# pi-one for VS Code / VSCodium

The [pi-one](https://github.com/mariuswin/pi-one) chat (the hub and its nodes) in an editor panel,
so the file explorer, global search and git of VS Code sit right next to it. It is the same chat
as the pi-one desktop GUI: messages, tool chips, Markdown with Mermaid diagrams and code, model
class and effort, the hub's dialogs.

The extension is thin: it finds the running `hubd` (pi-one's local server), opens a webview with
the chat and opens the files the chat points at. The chat talks to hubd directly on 127.0.0.1.

## Build and install

From a pi-one checkout (on NixOS: prefix each command with `nix develop -c`, the dev shell has
esbuild and vsce):

```sh
npm ci && npm --prefix gui ci
npm run vscode:package                         # → vscode/pi-one.vsix
codium --install-extension vscode/pi-one.vsix  # or: code --install-extension vscode/pi-one.vsix
```

`npm run vscode:build` alone builds without packaging: the webview bundle (`gui/src/webview.tsx` →
`vscode/media/`) and the extension (`vscode/src/extension.ts` → `vscode/out/extension.cjs`).

## Use

1. Start hubd: the pi-one desktop app, or `npm run hubd` in the checkout. It writes its address
   to `~/.pi/hub/hubd.json` (only readable by you).
2. In VS Code: command palette → **pi-one: Open chat**.

The panel finds hubd through `hubd.json` and follows it when hubd restarts (new port and token).
If it is somewhere else, set `piOne.hubDir`, or run **pi-one: Connect to hub…** and paste the
start link hubd prints (`HUBD_READY http://127.0.0.1:PORT/?token=…`); it is kept in VS Code's
secret storage. Connect with an empty link to go back to finding it automatically.

- The selector at the top switches between the hub and a node; the hub opening a node switches
  too.
- File paths in the chat (in `code` or links) open in the editor beside the chat, at the line if
  there is one (`src/a.ts:12`). Relative paths belong to the open node's folder, else the
  workspace. **Alt-click** opens the git diff of the file (VS Code's "Open Changes").
- Only one hub runs at a time. The desktop app and this panel can both be open; they show the
  same hub.

## How it connects (security)

hubd only listens on 127.0.0.1 and needs its session token. The browser and the desktop app use
a cookie; the webview has another origin (`vscode-webview://…`), so it sends the token as a
Bearer header, and in the URL (`?access_token=`) only for the WebSocket and images, where no
header can be set. hubd answers CORS requests from webview origins only, and only with the token.
The page's Content Security Policy allows scripts only from the extension and network access
only to that hubd.
