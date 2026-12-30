# pi-one

**One pi session that oversees all your pi and Claude Code sessions.** You talk to one session,
the **hub**. It knows every project you work on, sends messages and knowledge to the right
session, keeps tasks across projects, and opens any of those sessions in
herdr so you can jump in, also from your phone.

> [!WARNING]
> **Experimental software — under active development and unstable.** It is, however,
> the author's daily driver: expect rough edges and breaking changes, not abandonment.

pi-one is a [pi](https://github.com/earendil-works/pi) package. Below the hub lives a graph of
ordinary sessions, the **nodes**: one per repository, project or area. Each node keeps its own
context and tools; the hub keeps a one-line summary of each of them.

<p align="center">
  <img src="docs/img/hub.png" alt="The hub in a terminal: a tree of six nodes with a one-line summary each, the question what to do first, and an answer that draws on several projects" width="860"><br>
  <sub>The hub in pi's terminal UI: <code>/graph</code> shows the nodes, and questions can span all of them. Demo projects, and a scripted answer.</sub>
</p>

## What it does

- **Takes over your existing sessions.** On the first start it reads all pi and Claude Code
  sessions on the machine and groups them by project folder into a tree of nodes (sub-folders
  below their parent project). The newest pi session of a folder continues in its node; older
  sessions stay readable for that node.
- **Steers the communication.** The hub answers itself, or sends a message into a node's session
  and brings back its reply (`node_send`). Each node session is its own pi process running in a
  herdr terminal, so several nodes can work at the same time while you talk to the hub.
- **Lets you jump in.** The hub opens a node's session in herdr (`session_open`, `/open <slug>`);
  herdr lists it on your phone, and in Emacs `M-m J` opens it too. What you do there shows up in
  the node's summary the hub sees.
- **Shares tasks across projects.** Tasks are org files, one per node
  (`~/.pi/hub/tasks/<slug>.org`), that you edit in Emacs and the agents edit too. Ids are unique
  across files, so a task in one project can wait for one in another, and the hub shows what is
  ready anywhere.
- **Creates sessions when needed.** Work that fits no node gets a new one; a folder that already
  has a node reuses it instead of creating a duplicate.
- **Keeps summaries current.** When a node's session has changed and been quiet for a while, a
  cheap model rewrites its summary in the background. Node terminals idle for 12 hours are closed
  (the session file stays). Compaction is pi's own. Two nodes of the same folder are merged, and a node's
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

Linux or macOS, Node ≥ 22.19, pi 1.8.0:

```sh
pi install git:github.com/mariuswin/pi-one
```

Optional: `ripgrep`. To run node sessions, the hub
needs herdr's `hc` on `PATH`; without it everything else works and you open sessions yourself.

## Start

The hub is a pi session started on purpose: `pi --hub` in a terminal, or pi with
`PI_ONE_HUB=1` in its environment (that is how an editor starts it). Any other pi session is
plain pi, unless it is a node's own session. Only one hub runs at a time.

On the first start the hub asks two things:

1. **Which folders are private** (pre-selected: Documents, Pictures, Downloads …).
2. **Whether to import your existing pi and Claude Code sessions.** Each project folder becomes a
   node; the newest pi session of a folder continues in it, older sessions stay readable for that
   node. Session files are never changed.

Then just talk to the hub. Commands are optional: `/graph` shows the tree, `/open <slug>` starts a
node's session in herdr. To reach the hub from the phone, start it in herdr as well:
`hc run --name hub --keep pi --hub`.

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
model and without web tools). While it is open it holds the node's lock: the session management
does not merge or move it.

### In a terminal

`pi --hub` for the hub; `pi-one-admin open <slug>` starts a node's session in herdr;
`pi --session <file>` on a node's session file (from `pi-one-admin sessions`) works too; `claude --resume <id>` in the node's folder
for one of its Claude Code sessions.

## No GUI

The VS Code panels, the browser GUI and their server (hubd) were frozen in December 2026: the
front end is an agent shell (or pi's own terminal UI). They are on the branch `attic/gui`. On
Nix, `nix build .#pi-one-admin` gives `pi-one-admin`.

## Security

pi-one assumes your hub runs on a model you trust and that nodes may run on external models
(configured in `~/.pi/hub/models.json`, with a `private` class for the trusted one; the hub
switches itself to it). Nodes in private folders run only on the private model, never get the web
tools, and their summaries stay away from non-private nodes. Beyond that, a node's session is plain
pi with your user's rights: pi-one sets its model and tools, it does not sandbox it. Details:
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

- [docs/architecture.md](docs/architecture.md): commands and tools, the org task files, privacy details, files, data model, development.
- [docs/api-notes.md](docs/api-notes.md): what we learned about pi.

## Roadmap

- **Next:** the org-tasks skill (format and CLI in their own repository); a `with_secret` tool (keys from your keystore go straight into a command, the model
  only sees names) and GitHub tools on top of it; moving open tasks along when nodes merge.
- **Later:** a daemon for laptop and server, Telegram, e-mail, scheduled jobs.

## License

MIT
