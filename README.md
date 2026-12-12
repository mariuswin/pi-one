# pi-one

**Automatic session management for pi and Claude Code.** You talk to one session, the **hub**.
pi-one decides which session the work belongs in, creates that session when there is none, and
keeps every session small and focused. You stop juggling sessions, folders and context by hand.

> [!WARNING]
> **Experimental software — under active development and unstable.** It is, however,
> the author's daily driver: expect rough edges and breaking changes, not abandonment.

pi-one is a [pi](https://github.com/earendil-works/pi) package. Below the hub lives a graph of
ordinary pi sessions, the **nodes**: one per repository, project, area or notes vault. Each node
keeps its own context and tools; the hub keeps a one-line summary of each of them.

## What it does automatically

- **Takes over your existing sessions.** On the first start it reads all pi and Claude Code
  sessions on the machine and groups them by project folder into a tree of nodes (sub-folders
  below their parent project). The newest pi session of a folder continues in its node; older
  sessions stay readable for that node.
- **Routes your messages.** Without commands, the hub answers itself, asks a node and combines
  the replies, hands the conversation over to a node, or delegates a bigger coding job to Claude
  Code in the project's folder, continuing that project's Claude Code session. Claude Code is
  one harness among others: any CLI coding agent (Codex, …) can be configured in
  `~/.pi/hub/harnesses.json` ([docs/harnesses.md](docs/harnesses.md)). Parallel jobs on one project can each get their own git worktree and branch.
- **Creates sessions when needed.** Work that fits no node gets a new one; a folder that already
  has a node reuses it (or brings an archived one back) instead of creating a duplicate.
- **Keeps summaries current.** After every node turn the hub did not watch (a question it sent, a
  delegated task) and whenever you leave a node, a cheap model rewrites the node's one-line and
  short summary in the background. The hub routes by these summaries.
- **Compacts long sessions.** When a node's context passes a size limit (100k tokens or 60 % of the
  window), the node gets a fresh session that starts with a handover brief; the old session stays
  readable for it.
- **Splits mixed sessions.** When a long session turns out to cover clearly separate projects, each
  project becomes a child node that starts with its part of the story.
- **Merges duplicates.** Two nodes for the same folder become one; topic nodes without a folder that
  a model finds to cover the same work (checked at most once a day) too. The merged node's sessions,
  child nodes, notes and folder access move over.
- **Retires quiet nodes.** After 14 days without activity a node becomes *dormant*, after 90 days
  *archived*, unless it still has open tasks, active child nodes or is a notes vault. Using a dormant
  node wakes it up; the hub brings an archived one back when you want to work in it again.
- **Keeps private things private.** Nodes in folders you marked private are private
  automatically: summarized and run only by your trusted model, invisible to the other nodes, and
  never merged with non-private nodes.

**Nothing is deleted, and you can see and undo everything.** pi-one never changes or deletes a
session file; the session management only changes entries in its own database. Each change shows a
short notice, is listed by `/changes` (or ask the hub "what happened to my sessions?") and can be
reverted with `/undo <id>` or by asking the hub. The node you are working in is never touched.
Limits and switches (`"auto": false` turns everything but the summaries off) live in
`~/.pi/hub/lifecycle.json`; see [docs/architecture.md](docs/architecture.md#automatic-session-management).

Because everything lives in one graph, the nodes also share tasks (Beads), rules (clingo rule
packs) and notes vaults: an insight or a finished task in one project reaches every node that
depends on it.

## Install

Linux (macOS works without the shell sandbox), Node ≥ 22.19, pi 1.8.0:

```sh
pi install git:github.com/mariuswin/pi-one
```

Optional: [Beads](https://github.com/gastownhall/beads) `bd` 1.4.0 for tasks
(`npm install -g @beads/bd@1.4.0`, `brew install beads`, or on Nix
`nix profile install github:mariuswin/pi-one#bd`), `bubblewrap` for the shell sandbox (on NixOS:
`pkgs.bubblewrap` in `environment.systemPackages`), and `ripgrep`. Without `bwrap`, nodes refuse
shell commands until you install it or set `"sandbox": "off"` in `~/.pi/hub/policy.json`, which
runs node shells and Claude Code without isolation.

## Start

Run `pi`. On the first start the hub asks two things:

1. **Which folders are private** (pre-selected: Documents, Pictures, Downloads …).
2. **Whether to import your existing pi and Claude Code sessions.** Each project folder becomes a
   node; the newest pi session of a folder continues in it, older sessions stay readable for that
   node. Session files are never changed.

Then just talk to the hub. Commands are optional: `/hub` always brings you back, `/graph` shows
the tree. For Claude Code delegation, a bundled skill tells the hub how to brief it; it runs
headless in the node's sandbox.

## GUI

![pi-one in VSCodium: the node graph and a node's chat next to the editor](docs/images/vscode-graph-chat.png)

*VSCodium with the graph panel and the chat of one node (demo data).*

**The main way to use pi-one with a GUI is inside VS Code or VSCodium**, through the extension in
[`vscode/`](vscode/README.md). That is where development goes first. The editor brings the file
explorer, search, git and diffs; pi-one adds the chat and the node graph next to them. The desktop
window further down is a nice extra built from the same code, not the main target.

### In VS Code / VSCodium

- **Chat panel** (**pi-one: Open chat**): the hub chat and every node's session. The hub's
  thinking stays hidden and tool use shows as short chips. You get Markdown with Mermaid diagrams
  and code, and the model and effort in the composer. Paths in the chat (`src/a.ts:12`) open in
  the editor; Alt-click shows the file's git diff. Clicking a delegated job (Claude Code or
  another harness) opens that job's conversation in the node's Agents tab.
- **Graph panel** (**pi-one: Open Graph View**): all nodes as a live graph. Clicking a node opens
  it in the chat panel.

Build and install it from a checkout:

```sh
npm run vscode:package                       # → vscode/pi-one.vsix (with Nix: nix develop -c npm run vscode:package)
codium --install-extension vscode/pi-one.vsix   # or: code --install-extension …
```

Then run **pi-one: Open chat** from the command palette. It uses a running hubd or starts one
(`pi-one-hubd`, a checkout, or the desktop app). Details: [vscode/README.md](vscode/README.md).

### Desktop window (optional)

A standalone window (Tauri) with everything in one place:
- the hub chat;
- a graph view of all nodes (force layout or tree), and a tree in the sidebar;
- node tabs with the node's session and its Claude Code and other harness sessions (read the
  transcript, continue headless);
- the node's Markdown files in a WYSIWYG editor (images, Mermaid diagrams, math);
- the session management changes, with undo.

It is a nice extra for working without an editor. Features land in the VS Code extension first.

From a checkout on Linux with Nix:

```sh
bin/pi-one-gui           # builds the web GUI and the window on first use, then opens it
```

Without the native window: `npm run gui:build` once, then `npm run gui` opens it in your browser.
Either way, a small local server (`hubd`, only on 127.0.0.1, with a session token) runs the hub as
`pi --mode rpc`. The VS Code panels use the same server.

Only one hub runs at a time: while a GUI is open, `pi` in a terminal says so instead of starting
a second hub (and the other way round). `pi install` does not build the GUI; use a checkout
for it.

## Security

pi-one assumes your hub runs on a model you trust and that nodes may run on external models
(configured in `~/.pi/hub/models.json`, with a `private` class for the trusted one). Private folders,
notes vaults, hidden files of your home folder (`.ssh`, `.config`, …) and secret files (`.env`,
keys) are never readable for nodes on external models; private nodes run only on the private
model. Nodes write only inside their own folder and ask you before writing anywhere else. Their
shell, and Claude Code when the hub delegates to it, run in a bubblewrap sandbox that sees only the
node's folder and has no API keys in its environment. Every node turn is logged with the model it used. Nodes still have network access, so
whatever a node may read can leave the machine through its model. Details:
[docs/architecture.md](docs/architecture.md#privacy-and-security).

## Models

`~/.pi/hub/models.json` maps classes to any model pi knows:

```json
{
  "strong":  { "provider": "anthropic", "model": "claude-opus-5-5" },
  "medium":  { "provider": "openai", "model": "gpt-5" },
  "cheap":   { "provider": "openrouter", "model": "google/gemini-2.5-flash" },
  "private": { "provider": "my-tee-provider", "model": "some-tee-model" }
}
```

Without it, everything uses the model selected in pi.

## More

- [docs/architecture.md](docs/architecture.md): all commands and tools, tasks with Beads and the
  Markdown view, rule packs and `/plan week`, notes vaults, privacy details, files, data model,
  development.
- [docs/rule-packs.md](docs/rule-packs.md): writing rule packs for the clingo engine.
- [docs/api-notes.md](docs/api-notes.md): what we learned about pi, Beads and clingo.

## Roadmap

- **Next:** a `with_secret` tool (keys from your keystore go straight into a command, the model
  only sees names) and GitHub tools on top of it; Claude Code sessions as focusable nodes; moving
  open tasks along when nodes merge; merge suggestions for project nodes in different folders.
- **GUI, next** (in the VS Code extension first): Claude Code in terminal tabs, drag and drop in
  the graph and tree (move nodes, merge by dropping one on another).
- **Later:** a daemon for laptop and server, Telegram, e-mail, scheduled jobs and self-extension.

## License

MIT
