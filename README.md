# pi-one

**One agent knows all your rules, all your software, all your projects and notes.**
That creates synergies that separate tools don't have:

- **An insight from one project reaches every project and task that depends on it.**
- **Code, rules, planning and notes live in the same graph.**
- **Learned skills, rules and tools are available to every node.**
- **You open a single session, and the context of each area still stays cleanly separated.**

pi-one is a [pi](https://github.com/earendil-works/pi) package. You open one pi session, the
**hub**. Below it lives a graph of ordinary pi sessions, the **nodes**: one per repository,
project, area, task list or notes vault. You focus a node and talk to it as if you had opened it
directly; the hub keeps only a one-line map of everything, so its own context doesn't grow with the
work in the nodes.

Phase 1 (this release) covers the graph and focus, the node runtime, a task graph in
[Beads](https://github.com/gastownhall/beads), a rule and planning engine on
[clingo](https://potassco.org/clingo/), and notes vaults. See the [roadmap](#roadmap) for what
comes next.

---

## Contents

- [Install](#install)
- [Quick start](#quick-start)
- [Commands](#commands)
- [Tools for the model](#tools-for-the-model)
- [Tasks](#tasks)
- [Rules and planning](#rules-and-planning)
- [Notes and vaults](#notes-and-vaults)
- [Model classes](#model-classes)
- [Privacy](#privacy)
- [Files and directories](#files-and-directories)
- [Data model](#data-model)
- [Development](#development)
- [Roadmap](#roadmap)

## Install

Requirements: Linux or macOS, Node ≥ 22.19 (24 recommended), pi 1.8.0, and optionally `bd`
(Beads) 1.4.0 for tasks and `rg` (ripgrep) for fast note search.

```sh
pi install git:github.com/mariuswin/pi-one   # or: pi install /path/to/pi-one
```

Start `pi` as usual. The status line shows `◆ hub · 0 nodes`. Everything works without `bd`; task
commands then explain how to install it.

### Beads (`bd`)

pi-one expects the `bd` release binary **1.4.0** on `PATH`. Pick one:

```sh
npm install -g @beads/bd@1.4.0
brew install beads
curl -fsSL https://raw.githubusercontent.com/gastownhall/beads/main/scripts/install.sh | bash
```

**Nix / NixOS:** this repo's flake packages the pinned release binary:

```sh
nix profile install github:mariuswin/pi-one#bd
# or, in a checkout: nix develop   (node 24, ripgrep, git, tmux, bd)
```

pi-one keeps one central Beads database for the whole hub at `~/.pi/hub/beads`, not one per repo.
It never touches the `.beads` folders of your repositories.

## Quick start

```text
/onboard                                           bring in your existing pi and Claude Code sessions
```

`/onboard` reads the session lists of pi (`~/.pi/agent/sessions`) and Claude Code
(`~/.claude/projects`), shows a plan and asks before it creates anything. Each project folder becomes
a node, nested by path. The newest pi session of a folder becomes the node's own session, so you
continue where you left off. Older sessions and Claude Code sessions stay readable for the node
through the `past_sessions` tool. Temporary and deleted folders are skipped, and session files are
never changed. `--summarize` also writes summaries (private nodes use the private model).

Or start by hand:

```text
/node pi-one --kind coding --cwd ~/code/pi-one     create a coding node for a repo
/focus pi-one                                      your input now goes to that node
Fix the failing test in core/graph                 … works like pi itself: read, edit, bash, streaming
<Esc>                                              aborts the node's turn
/hub                                               back to the hub (the node gets a summary)
/graph                                             the whole tree with one-line summaries
```

Without focus the hub answers itself. It sees the map of all nodes, the ready tasks and the vaults
in its system prompt and suggests `/focus <slug>` when a question belongs to a node.

## Commands

| Command | What it does |
| --- | --- |
| `/node <title> [--kind k] [--parent slug] [--cwd path] [--private]` | Create a node. Kinds: `coding`, `tasks`, `notes`, `area`, `general`. Nodes without `--cwd` get a workspace in `~/.pi/hub/nodes/<slug>`. |
| `/focus <slug>` | Route your input to a node. While it runs, more input is queued as steering. |
| `/where` | Show the current focus and its path. |
| `/up` | Focus the parent node (or the hub at the root). |
| `/hub` | Leave the focus; inside a node's own session (after `/open`) switch back to the hub session. |
| `/graph` | Node tree with L0 summaries. |
| `/open <slug>` | Open the node as a normal pi session (escape hatch). `/hub` returns. `pi -r` lists node sessions as `[hub] <title>`. |
| `/summarize [slug]` | Regenerate the L0/L1 summaries. Happens automatically when you leave a focused node. |
| `/archive <slug>` | Archive a node (asks first; status only, nothing is deleted). |
| `/tasks [slug] [--all]` | Task tree of a node, or of all nodes. |
| `/ready` | All ready tasks (open, no open blockers), grouped by node. |
| `/rules list` | Rule packs, versions and test results. |
| `/rules run [slug]` | Derive tasks and conflicts for a node and reconcile them with Beads. |
| `/rules why <task>` | Which rule, pack version and facts produced a task. |
| `/rules pin <slug> <pack> [version]`, `/rules unpin <slug> <pack>` | Apply a rule pack to a node and its descendants. |
| `/plan week [--capacity hours] [--node slug]` | Weekly plan from the ready tasks (default 20 h/week over Mon–Fri). |
| `/onboard [--summarize] [--no-pi] [--no-claude]` | Import existing pi and Claude Code sessions as nodes (shows a plan, asks first). |
| `/grant <slug> <path> [--rw]`, `/revoke <slug> <path>` | Let a node and its children read (or write) a path. |
| `/privacy <slug> private\|normal` | Private nodes run only on the `private` model class. |
| `/access [slug]` | What a node may access, its privacy and sandbox. |
| `/vault scan [dir]` | Find vaults below a folder you name (asks before scanning your home folder). |
| `/vault new <dir>` | Create a vault with a base structure (offers `git init`). |
| `/vault structure <slug>` | The notes node proposes a structure; you see a diff and confirm before anything changes. |
| `/vault list`, `/vault default <slug>` | List vaults; choose the vault that holds the task views. |

Start pi with `--no-hub` to disable the extension for one run.

> **Note:** pi's own `/new` starts a new pi session; pi-one's command for a new node is `/node`.
>
> **Note:** `pi -c` continues the most recent session in the current folder. If a coding node
> works in the same folder you start pi from, that may be the node's session. Use `pi -r` and pick
> the hub session, or start the hub from another folder.

## Tools for the model

All nodes and the hub get these tools; the kind of a node decides which of pi's built-in tools it
has (see `kinds/*.md`, override in `~/.pi/hub/kinds/`).

| Tool | Purpose |
| --- | --- |
| `remember` | Store a fact, decision, todo, preference or property (`key`/`value`; no value = unknown). Rejects anything that looks like a secret. |
| `task_add`, `task_link`, `task_ready`, `task_done`, `task_list`, `task_show` | Checked wrappers around `bd … --json`. |
| `notes_search` | Full-text search over the vaults the node may read. |
| `past_sessions` | Earlier pi and Claude Code sessions of the node's project (after `/onboard`). |
| `ask_node`, `handoff` | Interface only; implemented in phase 2. |

## Tasks

Beads is the only task store. Each task carries its owner node as label `node:<slug>`. Every write
goes through checks, and a rejected change returns the violated rule to the model:

- no cycles in `blocks` edges (the message shows the cycle),
- no references to unknown or superseded tasks,
- a parent is done only after all its children,
- a deadline is not before a blocker's deadline,
- *ready* means open and without open blockers.

When a task is done and a task of **another** node becomes ready, the hub shows a notification.

### Markdown view

Every node with tasks gets a generated file in the
[Obsidian Tasks](https://publish.obsidian.md/tasks/) Dataview format:
`<default vault>/Tasks/<slug>.md`, or `~/.pi/hub/views/<slug>.md` without a vault. Set
`PI_HUB_TASKS_FOLDER` to use another folder name than `Tasks`.

```markdown
- [ ] Build v2  [id:: hub-kfo]  [dependsOn:: hub-f50]
	- [ ] Write tests  [id:: hub-kfo_1]  [due:: 2026-12-20]
- [x] Design  [id:: hub-f50]  [completion:: 2026-12-11]
```

Child ids like `hub-kfo.1` appear as `hub-kfo_1`, because Obsidian Tasks allows only letters, digits,
`-` and `_` in ids.

You may edit the file. A watcher compares it with the last generated version and applies only
unambiguous changes: checking or unchecking a box, a changed title or due date, a new line without
an id (its indentation decides the parent), and added or removed `dependsOn` ids. Deleted lines,
unknown ids, moved lines and anything that breaks a rule (such as a cycle) are **not** applied. They
are listed in a notice block at the top of the file until your next edit, and the file is restored
from Beads. If a task changed in Beads and in the file since the last sync, Beads wins. Markdown
never deletes anything in Beads. Edits made while pi was not running are picked up at the next
start.

## Rules and planning

clingo runs inside pi through `clingo-wasm`. The engine turns the items, nodes and tasks of a node
into facts, runs versioned **rule packs** and reconciles the result with Beads:

1. Tasks needed in every variant (cautious) are created.
2. Tasks needed only in some variants (brave) are created as conditional, blocked by a
   clarification task for the unknown property.
3. Tasks the rules no longer produce are **superseded**: closed with the label `superseded` and a
   reason. Nothing is deleted.

Rules run on `/rules run`, after every `task_done` and when a property item changes.

Bundled packs:

- `core`: contradictions between items (two valid decisions on one key, values outside a declared
  domain) and the `plan-week` optimizer.
- `iso13849-plr`: an **example** pack for the required performance level (PLr) after
  ISO 13849-1:2023 from the risk graph S, F, P. It references sections only and contains no text
  from the standard. It is not a substitute for a qualified safety assessment.

Try it:

```text
/node Press brake guard --kind area
/rules pin press-brake-guard iso13849-plr
remember property pl.s=s2, pl.p=p1 and pl.f unknown for press-brake-guard
/tasks press-brake-guard     → clarify:pl.f, PL c and PL d evidence (conditional)
remember property pl.f=f2
/tasks press-brake-guard --all → PL d evidence stays, PL c evidence is superseded
/rules why <task id>
```

A pack is loaded only if its tests pass. The pack format is described in
[docs/rule-packs.md](docs/rule-packs.md).

## Notes and vaults

`/vault scan <dir>` looks for folders that look like vaults (many `.md` files, `.obsidian/`,
frontmatter, wikilinks) and asks before adding each. Every vault becomes its own `notes` node with
`cwd` on the vault. `/vault new <dir>` creates a vault with `00 Inbox`, `10 Projects`, `20 Areas`,
`30 Resources`, `40 Archive`, `Templates`, `Tasks` and `Index.md`.

`/vault structure <slug>` lets the notes node propose folders, moves, frontmatter and index notes.
You see the diff first; if the vault is not a git repo, pi-one offers to create one and snapshots
it before applying, so every change can be undone. Moves never overwrite files, and nothing is
deleted.

`notes_search` uses ripgrep when it is installed (fast, always current, no index to keep in sync)
and falls back to a Node scan. pi-one never scans your home folder without asking.

## Model classes

Node kinds name a model class (`strong`, `medium`, `cheap`), not a model. Map classes to any
provider pi knows in `~/.pi/hub/models.json`:

```json
{
  "strong": { "provider": "anthropic", "model": "claude-opus-5-5", "thinking": "high" },
  "medium": { "provider": "openai", "model": "gpt-5" },
  "cheap":  { "provider": "openrouter", "model": "google/gemini-2.5-flash" },
  "private": { "provider": "my-tee-provider", "model": "some-tee-model" }
}
```

`private` is optional: the model for [private nodes](#privacy) and their summaries, for example a
model in a trusted execution environment. Without it, private nodes use the model selected in pi,
which is the hub's own model.

The file is read before every node turn, so changes apply without a restart, even to a node that
is already open. A missing file or class falls back to the model currently selected in pi; the
node's reply shows a note when that happens. API keys stay in pi's own auth
(`/login`, environment variables). pi-one never stores keys.

## Privacy

The hub can run on a model you trust (say, a TEE-hosted model) while nodes for big coding tasks run
on external models. The boundary is enforced in code, not only by prompts.

**Private nodes.** A node is private when it or a parent is marked private (`/node --private`,
`/privacy`). Private nodes run only on the `private` model class, and their summaries are written by
it too. Notes nodes, sessions started in your home folder, and nodes in the folders listed under
`private` in `policy.json` are private by default. A private parent's summary is never shown to a
normal child node.

**Filesystem allowlist.** Every node sees only its own folder, the paths granted to it or a parent
(`/grant`), and a few defaults (git config, npm and nix caches). The file tools (`read`, `edit`,
`write`, `ls`, `grep`, `find`) check the path pi actually opens, after `~` and symlinks are
resolved. Files like `.env`, `*.pem`, `*.key` and SSH keys stay hidden even inside allowed folders.
A node whose folder is your home folder works in a workspace under `~/.pi/hub/nodes/` instead.

**Sandboxed shell.** On Linux, a node's `bash` runs in [bubblewrap](https://github.com/containers/bubblewrap):
system folders read-only, the node's allowed paths, a private `/tmp` and `/proc`, protected files
masked, and an environment without API keys or tokens. `/run/user` (keyring, D-Bus, ssh-agent) and
other processes are not visible. Without `bwrap` (or on macOS), nodes refuse shell commands unless
you set `"sandbox": "off"`.

**Scoped tools.** `remember`, `task_*` and `past_sessions` only reach the node itself and its child
nodes; `notes_search` only searches vaults inside the node's allowlist. Tools of other pi extensions
are active in a node only if its kind lists them.

`~/.pi/hub/policy.json` (optional; lists replace the defaults, `extra*` lists add to them):

```json
{
  "sandbox": "bwrap",
  "extraPrivate": ["~/Phone"],
  "extraRo": ["~/Sync/Code/shared-lib"],
  "extraRw": ["~/.cargo/registry"],
  "extraDeny": ["*.sqlite"],
  "env": ["CARGO_HOME"]
}
```

Every node turn is logged with the provider and model it ran on (`log/routing.jsonl`). The hub
session itself is not sandboxed: it is your normal pi session.

## Files and directories

```
~/.pi/hub/
├── graph.sqlite        node graph, items, rule pins, vaults
├── state.json          path of the hub session file
├── models.json         model classes (optional, yours)
├── policy.json         privacy policy (optional, yours)
├── kinds/              your own node kinds (optional)
├── rules/              your own rule packs (optional; searched before the bundled ones)
├── beads/.beads/       the central Beads database
├── nodes/<slug>/       workspace of nodes without their own folder
├── views/              task views without a vault, and .snapshots/ of all views
└── log/
    ├── routing.jsonl   focus and routing decisions
    ├── rules.jsonl     rule runs: input hash, pack versions, diff against Beads
    └── tasks.jsonl     task writes with their origin (agent, rules, markdown)
```

Session histories stay in pi's normal JSONL session files. Set `PI_HUB_DIR` to move `~/.pi/hub`.

Repository:

```
core/          all logic; no imports from the TUI or the extension API
  graph/       SQLite store and migrations
  runtime/     node sessions via the pi SDK, kinds, model classes, summaries
  tasks/       Beads wrapper, rules, tools, Markdown view and watcher
  rules/       clingo solver, packs, fact generator, engine
  notes/       vault detection, structure plans, search
  policy/      allowlist, guarded file tools, bubblewrap sandbox
  import/      /onboard: pi and Claude Code session import, past_sessions
extension/     the thin pi extension: commands, routing, rendering
kinds/         bundled node kinds
rules/         bundled rule packs
docs/          api-notes.md (pi, Beads and clingo findings), rule-packs.md
test/          vitest suites and the TUI end-to-end harness (test/e2e)
nix/, flake.nix  pinned bd and a dev shell
```

## Data model

| Table | Purpose |
| --- | --- |
| `node` | One node = one pi session: `kind`, `parent_id`, `title`, unique `slug`, `cwd`, `session_file`, `model_class`, `status` (`active`/`dormant`/`archived`), summaries L0–L2, `tokens`, timestamps. |
| `edge` | `depends_on`, `shares`, `references` between nodes. The hierarchy lives only in `node.parent_id`, so there is one source for it. |
| `contract` | What a node shares with others (topics, level, direction, budget, privacy). Schema only in phase 1. |
| `item` | `fact`, `decision`, `todo`, `preference`, `property` with `key`/`value` and `visibility` (`private`/`parent`/`global`). A property without value means *unknown*. Superseding sets `superseded_by`; items are never deleted. |
| `node_rules` | Rule packs (and versions) pinned to a node and its descendants. |
| `vault` | Notes vaults: path, owning notes node, default flag. |
| `path_grant` | Paths granted to a node and its descendants (`ro`/`rw`). |
| `session_source` | Imported pi and Claude Code sessions per node. `node.private` marks private nodes. |

## Development

```sh
nix develop              # or bring your own node 24, ripgrep, bd 1.4.0, tmux
npm ci
npm run check            # tsc --noEmit && vitest run
```

Tests use a faux model provider and an isolated `PI_HUB_DIR`; the Beads tests run when `bd` is on
`PATH`. `test/e2e/env.sh` creates an isolated `HOME` with pi-one installed for TUI checks via tmux
(`spikes/tui.sh`).

Pinned versions: pi 1.8.0, clingo-wasm 0.6.0, bd 1.4.0.

## Roadmap

- **Phase 2:** Claude Code as a node runtime (driving `claude -p --resume` inside the same sandbox),
  automatic routing, a context broker with briefings and detail levels, `ask_node`,
  `handoff`, items and "unblocked" events forwarded to nodes, embeddings.
  **Secrets without exposure:** a `with_secret` tool runs a command with a named secret from the
  user's keystore (Secret Service / KeePassXC by default, configurable via `PI_HUB_SECRET_CMD` for
  `pass`, GNOME Keyring or env vars). The model only ever sees key names; the value goes straight
  into the subprocess, never into sessions, items or logs. First use of each key asks for
  confirmation. On top of it: GitHub tools (`gh_repo_create`, `gh_pr_create`, `gh_issue_*`) that
  confirm anything public or destructive.
- **Phase 3:** a daemon (`hubd`) for laptop and server, the TUI over RPC, Telegram, scheduled jobs,
  e-mail (Gmail API, IMAP/SMTP).
- **Phase 4:** rebalancing (compact, split, merge, promote, archive) and self-extension with git,
  tests and confirmation.

## License

MIT
