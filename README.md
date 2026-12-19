# pi-one

**One assistant over all your pi and Claude Code sessions.** You talk to one session, the
**hub**. It knows every project you work on, routes questions and work to the right session,
delegates coding to Claude Code, keeps tasks across projects, and lets you jump into any of
those sessions yourself when you want to work there directly.

> [!WARNING]
> **Experimental software — under active development and unstable.** It is, however,
> the author's daily driver: expect rough edges and breaking changes, not abandonment.

pi-one is a [pi](https://github.com/earendil-works/pi) package. Below the hub lives a graph of
ordinary sessions, the **nodes**: one per repository, project or area. Each node keeps its own
context and tools; the hub keeps a one-line summary of each of them.

## What it does

- **Takes over your existing sessions.** On the first start it reads all pi and Claude Code
  sessions on the machine and groups them by project folder into a tree of nodes (sub-folders
  below their parent project). The newest pi session of a folder continues in its node; older
  sessions stay readable for that node.
- **Routes your messages.** Without commands, the hub answers itself, asks a node and combines
  the replies, hands the conversation over to a node, or delegates a bigger coding job to Claude
  Code in the project's folder, continuing that project's Claude Code session. Jobs run in the
  background; their results come back into the hub conversation.
- **Lets you jump in.** Every node's own pi session and its Claude Code sessions can be opened
  directly (in Emacs: `M-m J`, see below). While you work there, the hub stays out of that
  session, and it picks up what you did when you come back.
- **Shares tasks across projects.** Tasks live in one [Beads](https://github.com/gastownhall/beads)
  database for all nodes, so the hub can tell you what is ready anywhere, and a finished task in
  one project unblocks the ones that wait for it in another.
- **Creates sessions when needed.** Work that fits no node gets a new one; a folder that already
  has a node reuses it instead of creating a duplicate.
- **Keeps summaries current and sessions small.** After node turns the hub did not watch, a cheap
  model rewrites the node's summary in the background. When a node's context passes a size limit
  (100k tokens or 60 % of the window), the node gets a fresh session that starts with a handover
  brief; the old one stays readable. Two nodes of the same folder are merged, and a node's
  several sessions (its pi session and the Claude Code sessions in its folder) are merged into
  one pi session with a briefing once they have all been quiet for 12 hours (or now, with
  `/merge-sessions <slug>`).
- **Passes knowledge on.** The hub (or you, with `pi-one-admin note`) leaves a note for a
  node, e.g. where a study's results are and what they mean for that project; the node's session
  gets it at its next turn, whenever you open it.
- **Notices sessions you start elsewhere.** A pi or Claude Code session opened outside the hub
  is attached to its folder's node; a new git repository gets a node of its own; anything else is
  listed for the hub until you `/onboard` it.
- **Reads and drafts your mail.** Through notmuch, in the hub and in private nodes only: search,
  read one mail, write a draft that opens in Emacs. It never sends anything and never changes the
  mail store; see [docs/architecture.md](docs/architecture.md#mail).
- **Keeps private things private.** Nodes in folders you marked private are private
  automatically: summarized and run only by your trusted model, invisible to the other nodes, and
  never merged with non-private nodes.

**Nothing is deleted, and you can undo the session management.** pi-one never changes or deletes
a session file; it only changes entries in its own database. Each change is listed by `/changes`
(or ask the hub) and can be reverted with `/undo <id>`. A node in use is never touched. Limits and
switches (`"auto": false` keeps only the summaries) live in `~/.pi/hub/lifecycle.json`; see
[docs/architecture.md](docs/architecture.md#automatic-session-management).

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

The hub is a pi session started on purpose: `pi --hub` in a terminal, or pi with
`PI_ONE_HUB=1` in its environment (that is how an editor starts it). Any other pi session is
plain pi, unless it is a node's own session. Only one hub runs at a time.

On the first start the hub asks two things:

1. **Which folders are private** (pre-selected: Documents, Pictures, Downloads …).
2. **Whether to import your existing pi and Claude Code sessions.** Each project folder becomes a
   node; the newest pi session of a folder continues in it, older sessions stay readable for that
   node. Session files are never changed.

Then just talk to the hub. Commands are optional: `/hub` always brings you back, `/graph` shows
the tree. For Claude Code delegation, a bundled skill tells the hub how to brief it; Claude Code
runs headless in the node's sandbox.

### In Emacs (agent-shell)

With [agent-shell](https://github.com/xenodium/agent-shell), `pi-acp` and `claude-agent-acp`:

- **the hub**: an agent-shell config that runs `pi-acp` with `PI_ONE_HUB=1` and continues the
  hub's last session (its file is in `~/.pi/hub/state.json`);
- **jumping in**: `pi-one-admin sessions --json` lists every node's own pi session and its Claude
  Code sessions, newest first, with their folders and whether one is open. Open the chosen one with
  `agent-shell--start :session-id <id> :cwd <folder>` and the pi or Claude Code config.

The author's configuration does exactly this (`M-m U` for the hub, `M-m J` to jump); it lives in
a literate Emacs config, the section "pi-one: the hub (M-m U) and its sessions (M-m J)".

A node's own pi session runs on that node's model class (a private node only on the `private`
model and without web tools). While it is open it holds the node's lock: the hub sends no turns
there and does not compact it.

### In a terminal

`pi --hub` for the hub; `pi --session <file>` on a node's session file (from
`pi-one-admin sessions`) to work in a node directly; `claude --resume <id>` in the node's folder
for one of its Claude Code sessions.

## No GUI

The VS Code panels, the browser GUI and their server (hubd) were frozen in December 2026: the
front end is an agent shell (or pi's own terminal UI). They are on the branch `attic/gui`. On
Nix, `nix build .#pi-one-admin` gives `pi-one-admin`.

## Security

pi-one assumes your hub runs on a model you trust and that nodes may run on external models
(configured in `~/.pi/hub/models.json`, with a `private` class for the trusted one; the hub
switches itself to it). Private folders, hidden files of your home folder (`.ssh`, `.config`, …)
and secret files (`.env`, keys) are never readable for nodes on external models; private nodes
run only on the private model. Nodes write only inside their own folder and ask you before
writing anywhere else. Their shell, and Claude Code when the hub delegates to it, run in a
bubblewrap sandbox that sees only the node's folder and has no API keys in its environment.
Every node turn is logged with the model it used. Nodes still have network access, so whatever
a node may read can leave the machine through its model. A node's own session that you open
directly runs as plain pi in that folder (no sandbox); only its model and, for private nodes,
its web tools are set by pi-one. Details:
[docs/architecture.md](docs/architecture.md#privacy-and-security).

## Models

`~/.pi/hub/models.json` maps classes to any model pi knows:

```json
{
  "strong":  { "provider": "anthropic", "model": "claude-opus-5-5" },
  "medium":  { "provider": "openai", "model": "gpt-5" },
  "cheap":   { "provider": "openrouter", "model": "google/gemini-2.5-flash" },
  "private": { "provider": "my-tee-provider", "model": "some-tee-model", "thinking": "medium" }
}
```

Without it, everything uses the model selected in pi.

## More

- [docs/architecture.md](docs/architecture.md): commands and tools, tasks with Beads and the
  Markdown view, privacy details, files, data model, development.
- [docs/harnesses.md](docs/harnesses.md): how delegated jobs run (lanes, sessions, results).
- [docs/api-notes.md](docs/api-notes.md): what we learned about pi and Beads.

## Roadmap

- **Next:** a `with_secret` tool (keys from your keystore go straight into a command, the model
  only sees names) and GitHub tools on top of it; moving open tasks along when nodes merge.
- **Later:** a daemon for laptop and server, Telegram, e-mail, scheduled jobs.

## License

MIT
