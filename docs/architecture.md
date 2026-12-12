# pi-one architecture and reference

Details behind the [README](../README.md): every command, the tools nodes get, tasks, rules, notes,
model classes, the privacy boundary, files and the data model.

## Design

```
pi TUI ── hub session (pi + pi-one extension: commands, routing, rendering)
              │
            core/  (no TUI or extension-API imports; a later daemon uses it directly)
              ├─ graph     node graph in SQLite (~/.pi/hub/graph.sqlite)
              ├─ runtime   node sessions via the pi SDK, model classes, summaries
              ├─ policy    allowlist, guarded file tools, bubblewrap sandbox
              ├─ tasks     Beads wrapper, task rules, Markdown view
              ├─ rules     clingo engine, rule packs, planning
              ├─ notes     vaults, structure plans, search
              ├─ import    pi and Claude Code session import
              └─ lifecycle automatic session management (summaries, split, compact, merge, archive)
              │
            nodes: one pi session (JSONL) each, run in-process with their own tools
```

The hub keeps only a short map of all nodes in its system prompt and trims replies of nodes from
its own context, so it does not grow with the work done inside nodes.

## Automatic session management

`core/lifecycle/` keeps the graph small and current. Every action only changes rows in
`graph.sqlite`; session files are never written, moved or deleted. Each action is a row in
`lifecycle_event` with the data needed to undo it, shown as a notice, listed by `/changes` and the
`graph_changes` tool, and reverted with `/undo <id>` or `graph_undo` (later changes to the same
nodes first). Automatic actions never touch the focused node or a node that is working.

| Action | When | What changes in the graph |
| --- | --- | --- |
| Summary refresh | After every node turn while the node is not focused (`node_send`, tool use by the hub, `/vault structure` …); when you leave a focused node; in the sweep for stale nodes idle > 10 min. | `summary_l0`, `summary_l1`, `summary_at` (stale = `last_active` newer than `summary_at`). Model class `cheap`, `private` for private nodes. Always on. |
| Split | With the summary refresh, for sessions with ≥ 30 messages: the summary model is also asked for clearly separate projects. Once per session file. | One child node per project (same folder as the parent), with a `brief` and summaries. The parent keeps its session. Undo archives the children with `merged_into` = parent; whatever they did since stays readable there. |
| Compact | After the summary refresh, and in the sweep, when the context reaches `compactTokens` (100k) or `compactPercent` (60 %) of the window. | A handover brief (≤ 400 words, same model class as summaries) goes into `brief` and `summary_l2`; the old session file becomes a `session_source` of the node (readable with `past_sessions`); `session_file` is cleared, so the next turn starts a fresh session whose system prompt carries the brief. Skipped if a turn ran while the brief was written. Undo makes the old file live again and the newer one a past session. |
| Dormant | Sweep: no activity for `dormantDays` (14). Activity = own turns, imported or Claude Code sessions, creation. | `status = dormant`. The next turn sets it back to `active`. |
| Archive | Sweep: dormant and no activity for `archiveDays` (90), no open tasks, no active child nodes, not a vault. | `status = archived` (hidden from the map except a list of slugs; `node_restore`, `/restore`, or `node_create` for the same folder bring it back). |
| Merge (same folder) | Sweep: two nodes with the same `cwd` (not counting split children, which share their parent's folder) and the same privacy. | The loser's live session and imported sessions become past sessions of the winner; its child nodes, items and folder grants move; its folder is granted to the winner if it differs; the winner's `brief` gets a paragraph with the loser's summary; the loser is archived with `merged_into`. Winner: has a session, was active last, is older. |
| Merge (same work) | Sweep, at most every `semanticMergeHours` (24) and only when the summaries changed: topic nodes (own workspace, no project folder) are listed with their one-line summaries and a model is asked which pairs are the same work. Non-private nodes go to `cheap`, private nodes to `private`, never mixed. At most 3 merges per run. | As above. |

A merge or split the user undid is not done again. The sweep runs 15 s after start and every
`sweepMinutes` (30). All work runs in one background queue; failures go to
`~/.pi/hub/log/lifecycle.jsonl` and never interrupt the conversation.

`~/.pi/hub/lifecycle.json` (optional, keys override the defaults):

```json
{
  "auto": true,
  "dormantDays": 14, "archiveDays": 90,
  "compactTokens": 100000, "compactPercent": 60,
  "split": true, "splitMinMessages": 30,
  "merge": true, "semanticMerge": true, "semanticMergeHours": 24,
  "sweepMinutes": 30, "idleMinutes": 10
}
```

`"auto": false` keeps only the summary refresh. Open tasks are not moved when nodes merge (they
keep their owner slug; an archived owner still shows them), and project nodes in different folders
are never merged automatically.

## Graph repairs (pi-one-admin)

Deliberate changes the automatic management does not make. The hub runs them in its shell (its
instructions carry the exact command); you can too:

```sh
nix develop -c node --experimental-transform-types --no-warnings bin/pi-one-admin.ts <command> …
```

| Command | Effect |
| --- | --- |
| `reparent <slug> <parent-slug\|->` | Move a node and its subtree (`-` = top level). Cycles are refused. Nodes whose effective privacy changes get their summaries marked stale. |
| `privacy <slug> [--private\|--public] [--kind K] [--model-class C] [--force]` | Set the node's own private flag and/or its kind and model class (`strong`, `medium`, `cheap`), as one change. Descendants inherit the flag; every node whose effective privacy changes gets its summaries marked stale, so the next pass rewrites them with the model class it has now (a private node always runs on `private`). `--public` is refused while an ancestor is private, and for a node in a private folder without `--force`. |
| `move-cwd <slug> <dir> [--force]` | Point the node at another existing folder; its own grants inside the old folder move along. Refused when another node works there (they would be merged) or when the folder is private and the node is not (without `--force`). |
| `reassign-sessions <from> <to> --session <id\|path> …` | Hand past sessions (`session_source` rows) to another node, as readable past sessions. The live session cannot be moved; sessions of a private node never go to a non-private one. All or nothing. |
| `reassign-sessions <from> <to> --match P … --other P … [--dry-run]` | Pick the sessions by topic: the user and assistant text of each past session is matched locally against the topic patterns (`--match`) and the patterns for what else the source node works on (`--other`); case-insensitive regular expressions on whole words. Topic-only sessions move, mixed ones stay and are listed by id (session files are never edited), the live session never moves. Prints session ids, paths and hit counts only. |
| `classify-sessions <slug> --match P … [--other P …]` | The same sorting without changes: per session `topic`, `mixed`, `other`, `none` or `unreadable`, with hit counts. |
| `rename <slug> <new-slug>` | Give a node another slug; its id stays. Refused for an invalid slug (lowercase letters, digits, dashes, starting with a letter or digit; the same rule as new nodes) or one any node has, archived ones included. Sessions, items, grants, history and the graph edges are keyed by id or path and stay put. What is named by slug moves along in the same change: the workspace folder `~/.pi/hub/nodes/<slug>` (with every node folder and grant inside it), the task view `Tasks/<slug>.md` with its snapshot, and the owner label `node:<slug>` of the node's tasks in Beads (`bd label rename`, done first and handed back on undo). Refused when a target file or folder exists, or when Beads has tasks labelled with the new slug already. Undo it with `pi-one-admin undo`, not `/undo` (the hub cannot relabel the tasks inside its undo). |
| `stale-summaries <slug>` | Refresh the node's summary on the next lifecycle pass. |
| `show <slug> [--json]` | Structural facts: parent, children, kind, status, privacy (own or inherited), model class, folder, session counts, grants, whether the summary is stale. |
| `undo <change-id>` | Revert one repair (later changes on the same nodes first). |

Every repair is one short transaction through the graph store (`core/lifecycle/repair.ts`) and is
recorded in `lifecycle_event` (`auto = 0`) with its undo data, so `/changes` lists it and `/undo`
reverts it as well. The CLI waits and retries while the database is busy. It works on identifiers
only: no command prints summaries, briefs or session contents (only the topic matching reads session text, locally), and its log lines (in
`lifecycle.jsonl`, `by: pi-one-admin`) carry ids and slugs. Session files are never touched. A
running hub notices changed folders, privacy, ancestry or grants on the node's next turn and rebuilds
the node's session with the new access rules.

## Commands

You rarely need these: the first start sets everything up, and nodes are used through `/focus`.

| Command | What it does |
| --- | --- |
| `/node <title> [--kind k] [--parent slug] [--cwd path] [--private]` | Create a node. Kinds: `coding`, `tasks`, `notes`, `area`, `general`. Nodes without `--cwd` get a workspace in `~/.pi/hub/nodes/<slug>`. |
| `/focus <slug>` | Route your input to a node. While it runs, more input is queued as steering. |
| `/where` | Show the current focus and its path. |
| `/up` | Focus the parent node (or the hub at the root). |
| `/hub` | Leave the focus; inside a node's own session (after `/open`) switch back to the hub session. |
| `/graph` | Node tree with L0 summaries. |
| `/open <slug>` | Open the node as a normal pi session (escape hatch). `/hub` returns. `pi -r` lists node sessions as `[hub] <title>`. |
| `/summarize [slug]` | Regenerate the L0/L1 summaries now (normally automatic). |
| `/archive <slug>` | Archive a node by hand (asks first; status only, nothing is deleted; undoable). |
| `/changes [slug]` | What the session management did, with ids. |
| `/undo <id>` | Revert one change. |
| `/restore <slug>` | Bring an archived or dormant node back. |
| `/tasks [slug] [--all]` | Task tree of a node, or of all nodes. |
| `/ready` | All ready tasks (open, no open blockers), grouped by node. |
| `/rules list` | Rule packs, versions and test results. |
| `/rules run [slug]` | Derive tasks and conflicts for a node and reconcile them with Beads. |
| `/rules why <task>` | Which rule, pack version and facts produced a task. |
| `/rules pin <slug> <pack> [version]`, `/rules unpin <slug> <pack>` | Apply a rule pack to a node and its descendants. |
| `/plan week [--capacity hours] [--node slug]` | Weekly plan from the ready tasks (default 20 h/week over Mon–Fri). |
| `/onboard [--no-pi] [--no-claude]` | Runs the first-start setup again: private folders, then import of existing pi and Claude Code sessions (asks before every change). |
| `/grant <slug> <path> [--rw]`, `/revoke <slug> <path>` | Exceptions: let a node read a path outside the home folder, or write somewhere without being asked. |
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

**Tools of other pi packages** (installed in `~/.pi/agent/settings.json`, e.g. pi-web's
`web_search` and `read_url`) reach the hub and every node. Rules for node sessions
(`core/policy/node-tools.ts`):

1. A kind's `tools: [...]` decides pi-one's own tools: pi's built-ins and the hub tools below.
2. Other packages' tools are on by default. A kind opts out with `extension_tools: [...]` in its
   frontmatter (`[]` = none, `[web_*]` = only those). To change a bundled kind, copy it to
   `~/.pi/hub/kinds/<kind>.md`; that file replaces the whole kind.
3. Off in all nodes: `nodeDenyTools` in `policy.json` (e.g. `["web_search", "read_url"]`), and the
   web tools when the hub itself runs with `pi --no-web`. Nodes start through the SDK, so pi-web
   never sees the hub's flag; pi-one passes it on.
4. **Private nodes never get `web_search` or `read_url`**, whatever the kind or policy says: a search
   query leaves the machine through SearXNG's upstream engines, and `read_url` fetches arbitrary
   pages (a URL can carry private text). `privateDenyTools` in `policy.json` adds more tools to this
   rule; it cannot remove the web tools.

A turn that asks for its own tool list (e.g. `/structure`) only narrows this set. The rules apply
when a node's session opens; a privacy change reopens it. Tools that were turned off are logged as
`node_tools_off` in `log/routing.jsonl`. The hub session is your normal pi session: there,
`--no-web` is handled by pi-web itself.

| Tool | Purpose |
| --- | --- |
| `remember` | Store a fact, decision, todo, preference or property (`key`/`value`; no value = unknown). Rejects anything that looks like a secret. |
| `task_add`, `task_link`, `task_ready`, `task_done`, `task_list`, `task_show` | Checked wrappers around `bd … --json`. |
| `notes_search` | Full-text search over the vaults the node may read. |
| `past_sessions` | Earlier pi and Claude Code sessions of the node's project (after `/onboard`). |
| `ask_node`, `handoff` | Interface only; implemented in phase 2. |

Hub only:

| Tool | Purpose |
| --- | --- |
| `node_send` | Send a message to a node and get its reply (focus stays). One node at a time, see below. |
| `node_focus` | Hand the conversation to a node (empty slug: back to the hub). |
| `node_create` | Create a node; private by default inside private folders. Returns the existing node of a folder, or restores an archived one. |
| `graph_changes`, `graph_undo`, `node_restore` | Show and undo what the session management did; bring an archived node back. |
| `claude_code` | Delegate to Claude Code as a background job (see below): `claude -p --output-format stream-json` in the node's folder, inside the node's sandbox plus `~/.claude` and `~/.claude.json` (its login and sessions). Returns at once with the job id and its state. `session`: `continue` (default), `new`, or a session id; `permission_mode` `auto` (default), `acceptEdits` or `plan`. Refused for private nodes. Every job is logged with session id and cost (never prompt or answer text). |
| `delegate` | Only when `~/.pi/hub/harnesses.json` configures more harnesses than Claude Code: the same job for any harness (`harness`, `node`, `prompt`, `session`, `model`). See [harnesses.md](harnesses.md). |
| `claude_jobs` | List delegated jobs of all harnesses (running, queued, recently finished); `abort` a queued or running one. |

**One node turn at a time.** The node runtime runs at most one node turn in the whole graph
(`NodeRuntime.busy`). While a node works, `node_send` to any other node fails with the rule
`node-busy`; `/ask`, `/vault structure`, opening a node's history and input for another focused
node are refused the same way (input for the node that is working is queued into its turn as
steering). This is
intended: abort and steer act on the one running turn, its streamed output and its permission
questions (writes outside the node's folder) are unambiguous, and the cost of a fan-out stays
visible. To combine several nodes, the hub sends to them one after another; each `node_send`
returns only when that node has finished. Parallel node turns are not implemented.
Claude Code jobs run outside this slot.

**Turn model of the hub.** A hub turn ends when the hub model has answered; nothing it calls
should hold it for minutes. `node_send` waits for the node's reply (one node turn, usually short);
`claude_code` does not wait at all. While a hub turn runs, the GUI sends further prompts as
follow-ups of that turn, so the user is answered in order and quickly.

**Delegation to harnesses (`core/harness/`).** A harness is a coding agent the hub can start
in a node's folder: Claude Code is built in (`core/harness/claude.ts`), more come from
`~/.pi/hub/harnesses.json` as declaratively configured CLIs (`core/harness/cli.ts`: argv
template with `{prompt}`, `{session}`, `{model}`, `{cwd}`, JSONL or text output rules, a
transcript source). One job manager (`core/harness/jobs.ts`) runs all of them with the rules
below; lanes are per node, harness and session, the slot limit is shared. Interface, config
schema and an example: [harnesses.md](harnesses.md). The rules, described for Claude Code:

- *Fire and acknowledge:* `claude_code` puts a job into a queue and returns at once with
  `cc-N` and its state: `running` (new or continued session), `queued` behind the job(s) of the
  same session, or waiting for a free slot (at most 4 Claude Code processes run at once).
- *Lanes:* a lane is one Claude Code session of one node. Jobs of a lane run one after another;
  each continues the session the previous job left, so context carries over. Lanes run in
  parallel. `session: "continue"` (default) joins the node's lane that was used last while it
  still has jobs, else opens a lane on the node's latest session; `"new"` opens a fresh lane that
  starts right away; a session id joins or opens that session's lane.
- *States:* `queued` → `running` → `done` | `failed` | `aborted`. The last 20 finished jobs are
  kept in memory for the GUI and `claude_jobs`.
- *Guards:* private and archived nodes are refused at dispatch and again when a queued job
  starts (the node may have changed meanwhile). The permission mode is fixed per job. Nodes with
  queued or running jobs are protected from the session management like the focused node.
- *Results:* a finished job started by the hub comes back as a custom message
  (`hub-claude-result`: header with job, node, session, state, tool calls and cost; the brief's
  first line; the answer, cut at 30 000 characters). The extension's `ResultInbox` delivers it:
  hub idle → appended and a hub turn starts (several results at once: one turn); hub turn running
  → queued as a follow-up of that turn; compaction running or no session → held and delivered
  when the hub is idle again (checked every second and after `agent_settled` and
  `session_compact`), so a result that finishes during or after a compaction is not lost. The
  context filter keeps a result whole until the hub has answered it, then shortens it to 1500
  characters; results count as turns for the six-turn window. The hub map lists active jobs.
- *Abort:* `claude_jobs(abort)` (hub) or `/claude-abort <id>` (GUI, user). A queued job is
  removed; a running one gets its process group killed. The next job of the lane still runs and
  continues the session. Aborts the user made are reported to the hub as results; aborts the hub
  made are not.
- *GUI jobs:* `/claude <slug> [--new | --session <id>] <brief>` and `/delegate <harness> <slug> …`
  (the node's Claude Code / Agents tab) queue the same way but their result stays in the node's
  session (it does not enter the hub conversation).
- *Worktrees:* `worktree: true` runs a new lane in its own git worktree and branch (under
  `~/.pi/hub/worktrees`), so parallel lanes of one node do not share files; `claude_jobs` lists
  and removes them. See [harnesses.md](harnesses.md#worktrees).
- *Opening a job:* every job carries its transcript file (Claude Code: the session file once it
  exists; configured harnesses: their own session file or a transcript pi-one records). Clicking
  a job row in the job dock, the delegation chip or the result card opens the node's
  Claude Code / Agents tab on that session. Harnesses with `"transcript": "none"` are not
  clickable.
- *Not persisted:* jobs live in the hub process. When the hub stops, running jobs are killed and
  queued ones are dropped; the Claude Code sessions themselves stay on disk.

The bundled skill `skills/delegate-to-claude-code` tells the hub model how to brief Claude Code
(goal, context, scope, what "done" means, git policy, nothing private) and how to check its answer.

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
[rule-packs.md](rule-packs.md).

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

`private` is optional: the model for [private nodes](#privacy-and-security) and their summaries, for example a
model in a trusted execution environment. Without it, private nodes use the model selected in pi,
which is the hub's own model.

`thinking` is the effort: pi's thinking level (`off`, `minimal`, `low`, `medium`, `high`,
`xhigh`, `max`; a model without a level uses the nearest one it has). It belongs to the class, so
it applies to every node on that class; the hub itself runs on `private` and takes that class's
level when it starts. pi-one keeps no per-node effort.

In the GUI the composer row holds both knobs: a node's model class (`strong`/`medium`/`cheap`; the
same recorded change as `pi-one-admin privacy <slug> --model-class C`, listed under Changes and
undoable; private nodes show their private model instead) and the effort of the class the node or
the hub runs on (written to `models.json`; for `private` also applied to the running hub at once).

The model name next to them opens the Models dialog at that class: the provider and model of each
class, and the providers of pi's catalog (`~/.pi/agent/models.json`). A class's model list comes
live from its provider: hubd resolves the provider's key reference itself, like pi does (`!command`
output, `$NAME`), and asks the provider's models endpoint (`GET <base>/models` with a Bearer key for
OpenAI-style APIs such as OpenAI and OpenRouter, `GET <base>/v1/models` with `x-api-key` for
Anthropic, `models.list` with `x-goog-api-key` for Google). The key stays in hubd; errors carry only
URL and status. Lists are cached per provider for 10 minutes (the reload button next to the select
fetches again); without an endpoint (Azure, Bedrock, Vertex) or when the fetch fails the saved list
from `models.json` is shown, marked "cached list". Picking a model the saved list does not have adds
it to the provider in `models.json` first (pi runs only listed models of a custom provider). The
dialog also edits the catalog's providers (add or edit name, base URL,
API type, model IDs; "Fetch model list" asks `GET <baseUrl>/models` without a key and falls back to
typing IDs). The key field takes only a *reference*: a `!command` that prints the key from your
secret manager, or `$NAME`, or a dummy word for keyless local servers; a literal key is refused and
an existing one is never sent to the GUI. hubd writes both files atomically (temp file + rename)
after a copy to `<file>.before-gui-YYYYMMDD-HHMMSS` (the newest 20 are kept). Endpoints:
`GET /api/models/catalog`, `PUT /api/models/class-model`, `PUT /api/models/provider`,
`POST /api/models/discover`, `GET /api/models/provider-models?provider=P[&refresh=1]`. pi loads its catalog once per process: node turns reload it when a
class names a model the registry does not know yet, but the hub itself (pi in RPC mode) sees a
newly added provider only after a restart ("Start hub").

The file is read before every node turn, so changes apply without a restart, even to a node that
is already open. A missing file or class falls back to the model currently selected in pi; the
node's reply shows a note when that happens. API keys stay in pi's own auth
(`/login`, environment variables). pi-one never stores keys.

## Privacy and security

The hub runs on a model you trust (for example a TEE-hosted model); nodes for big coding tasks may
run on external models. The boundary is enforced in code, not by prompts.

**Private folders and nodes.** On first start (and with `/onboard`) you pick the private folders of
your home folder; they are saved in `~/.pi/hub/policy.json` (`private`). A node is private when its
folder is inside a private folder, it is a notes node, its folder is the home folder, it was marked
with `/node --private` or `/privacy`, or a parent is private. Private nodes run only on the `private`
model class, and their summaries are written by it too. A private parent's summary is never shown to
a normal child node.

**Reading.** File tools (`read`, `ls`, `grep`, `find`) of any node may read the whole home folder
except:

- private folders, notes vaults and the folders of private nodes (for normal nodes; private nodes may read them),
- hidden entries of the home folder (`.ssh`, `.gnupg`, `.config`, `.local`, browser and mail profiles,
  `.pi`, `.claude`, shell histories …), except git config and the npm/nix caches,
- files matching the deny patterns (`.env*`, `*.pem`, `*.key`, `*.kdbx`, SSH keys, `.netrc`, …), anywhere.

Outside the home folder a node reads only what `/grant` allows. `grep` and `find` refuse a search
folder that contains private or hidden folders. Every check runs on the path pi actually opens,
after `~`, `@` and symlinks are resolved.

**Writing.** A node writes only inside its own folder. A write anywhere else asks you once per
project folder (nearest folder with `.git`); a yes is stored as a grant.

**Shell.** On Linux, `bash` runs in [bubblewrap](https://github.com/containers/bubblewrap): system
folders read-only, only the node's own folder and grants (not the rest of the home folder), a
private `/tmp` and `/proc`, protected files masked, and an environment without API keys or tokens.
`/run/user` (keyring, D-Bus, ssh-agent) and other processes are not visible. Without `bwrap` (or on
macOS) nodes refuse shell commands unless `"sandbox": "off"` is set; then node shells and
`claude_code` run with your full user rights (file tools stay guarded). On NixOS `bwrap` is not on
`PATH` by default: add `pkgs.bubblewrap` to `environment.systemPackages`.

**Scoped tools.** `remember`, `task_*` and `past_sessions` reach only the node itself and its child
nodes; `notes_search` searches only vaults the node may read. Tools of other pi packages are on in
nodes unless the kind, `nodeDenyTools` or `--no-web` turns them off; private nodes never get the web
tools (see [Tools for the model](#tools-for-the-model)). Such tools run with the hub's rights, not in
the node's sandbox or path checks: turn off any package tool that reads files. Context files (`AGENTS.md`) are loaded only from readable folders.

`~/.pi/hub/policy.json` (optional; lists replace the defaults, `extra*` lists add to them):

```json
{
  "sandbox": "bwrap",
  "private": ["~/Documents", "~/Pictures", "~/Phone"],
  "extraRo": ["/srv/shared"],
  "extraRw": ["~/.cargo/registry"],
  "extraDeny": ["*.sqlite"],
  "env": ["CARGO_HOME"],
  "nodeDenyTools": [],
  "privateDenyTools": ["mail_*"]
}
```

`/access <slug>` shows what a node may reach; `/grant`, `/revoke` and `/privacy` change it.
Every node turn is logged with the provider and model it ran on (`log/routing.jsonl`). The hub
session itself is not sandboxed: it is your normal pi session.

Limits: nodes have network access, so a node can send out what it may read (the bwrap sandbox does
not cut the network; keeping web tools away from private nodes stops the easy path, not a determined
`curl`). A model provider or a
router in front of it (such as an aggregator) sees what it is sent; check what a "TEE" offer
actually guarantees.

## GUI and hubd

```
Tauri window (gui/src-tauri) ──starts──▶ hubd (Node, hubd/) ──spawns──▶ pi --mode rpc (the hub, with pi-one)
        │ webview                          │ HTTP + WebSocket on 127.0.0.1         │ JSON lines on stdin/stdout
        └──────────── React app (gui/src) ◀┘ reads graph.sqlite directly           │
```

- **hubd** (`hubd/main.ts`) starts one pi process in RPC mode on the hub session file, with
  `PI_ONE_GUI=1` and the `private` model class. It serves the built React app from `gui/dist`
  and a small API. It prints `HUBD_READY <url>`; a second start prints the URL of the running one.
  `--open` opens the browser, `--exit-with-stdin` stops hubd when its parent closes stdin (the
  window does this), `--port` or `PI_ONE_GUI_PORT` fix the port.
- **One hub at a time:** the hub takes `~/.pi/hub/hub.lock` (owner `tui` or `gui`). A second hub
  refuses to start, because two processes writing the same node sessions would corrupt them.
  `hubd.lock` and `hubd.json` (port, pid; mode 600) belong to hubd.
- **Security:** hubd listens on 127.0.0.1 only. Every request needs the session token (a
  `Bearer` header, or the HttpOnly `SameSite=Strict` cookie that the start link `/?token=…` sets).
  The `Host` header must be `127.0.0.1:<port>` or `localhost:<port>` (DNS rebinding), and
  WebSocket and non-GET requests must come from the same origin, or from a VS Code webview
  (`vscode-webview://…`, the only origin that gets CORS headers; it has no cookie, so it sends the
  Bearer header, and `?access_token=` only for the WebSocket and `/api/asset`). Files: only below the folders
  of active and dormant nodes (not a node working in the whole home folder), vaults and task
  views; no hidden entries, no names from the policy deny list; only Markdown is read and
  written, images are served as assets. A save fails with 409 when the file changed on disk.
  The hub's thinking is removed in hubd and never reaches the page.
- **API:** `GET /api/state`, `/api/graph`, `/api/node?slug`, `/api/node/files?slug`,
  `/api/transcript?path` (known session files only), `/api/changes`, `/api/file?path`,
  `/api/asset?path`, `/api/hub/messages`, `/api/hub/state`; `PUT /api/file?path`; `POST
  /api/hub/prompt`, `/api/hub/abort`, `/api/command` (a slash command), `/api/ui-response`,
  `/api/pi/restart`; `GET /api/harnesses` (configured harnesses, config errors); WebSocket `/ws` (pi events, dialogs, `graph` when graph.sqlite changes).
- **GUI commands** (sent by the page, usable in any RPC session): `/ask <slug> <message>` runs a
  node turn in the background, `/claude <slug> [--new] <brief>` queues a Claude Code job in the
  node's folder, `/delegate <harness> <slug> <brief>` one for another harness (`--worktree`: in its own git worktree), `/claude-abort <job>` stops one, `/gui-open <slugs…>` marks the nodes open in
  tabs (protected from the session management, maintained when closed), `/abort-node` stops the
  node turn. Node output and the Claude Code job list (`jobs`, sent on every change and replayed
  by hubd to pages that connect later) reach the page as JSON lines on the widget key
  `pi-one-gui` (`core/gui-protocol.ts`).
- **Window** (`gui/src-tauri`, Tauri 2 on webkitgtk): starts hubd with
  `node --experimental-transform-types hubd/main.ts --exit-with-stdin` from `PI_ONE_DIR` (default:
  the checkout it was built from) and opens the URL; the page gets no Tauri IPC. Build it in
  `nix develop .#gui` (`npm run app:build`); `bin/pi-one-gui` does all steps.
- **Frontend** (`gui/`, React 19, Vite): Cytoscape for the graph, Milkdown Crepe for the
  Markdown editor (images through `/api/asset`, Mermaid previews, KaTeX), react-markdown for chat.
  `npm --prefix gui run dev` runs Vite against a running hubd (`HUBD_URL` = the start link it printed).
- **VS Code extension** (`vscode/`): webview panels for the chat (`gui/src/webview.tsx`) and the
  node graph (`gui/src/graphview.tsx`, GraphView; a node click goes through the extension to the
  chat panel), built by `gui/vite.webview.config.ts` into `vscode/media/` with shared glue
  (`gui/src/webview-host.tsx`), around the same components. The
  extension (`vscode/src/extension.ts`, bundled by esbuild) finds hubd through `hubd.json` (and
  starts one when none runs: `piOne.hubStartCommand`, `pi-one-hubd`, a checkout, `pi-one-gui`), passes base URL and token to the page (`configureApi`
  in `gui/src/api.ts`) and opens files the chat names (`gui/src/host.ts`: inline-code paths and
  links; Alt = git diff). `npm run vscode:package` builds `vscode/pi-one.vsix`.

## Files and directories

```
~/.pi/hub/
├── graph.sqlite        node graph, items, rule pins, vaults
├── state.json          path of the hub session file
├── models.json         model classes (optional, yours)
├── policy.json         privacy policy (optional, yours)
├── lifecycle.json      limits of the automatic session management (optional, yours)
├── hub.lock            the process that runs the hub (tui or gui)
├── hubd.lock, hubd.json  the running GUI server and its port
├── kinds/              your own node kinds (optional)
├── rules/              your own rule packs (optional; searched before the bundled ones)
├── beads/.beads/       the central Beads database
├── nodes/<slug>/       workspace of nodes without their own folder
├── views/              task views without a vault, and .snapshots/ of all views
└── log/
    ├── routing.jsonl   focus and routing decisions
    ├── rules.jsonl     rule runs: input hash, pack versions, diff against Beads
    ├── tasks.jsonl     task writes with their origin (agent, rules, markdown)
    └── lifecycle.jsonl session management actions, undos and failures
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
  harness/     harnesses (Claude Code, configured CLIs), the job manager (queue, lanes, result inbox) in the sandbox
  claude/      claude_code, delegate and claude_jobs tools, the Claude Code runner and session reader; node_create
  lifecycle/   automatic session management, repairs (repair.ts) and their undo; graph_changes/graph_undo/node_restore
extension/     the thin pi extension: commands, routing, rendering, GUI commands (gui.ts)
hubd/          local server for the GUI: pi over RPC, API, file access
gui/           React app (src/) and the Tauri window (src-tauri/)
bin/           pi-one-gui launcher, pi-one-admin (graph repairs)
kinds/         bundled node kinds
skills/        bundled skills (delegate-to-claude-code)
rules/         bundled rule packs
docs/          architecture.md (this file), api-notes.md (pi, Beads and clingo findings), rule-packs.md
test/          vitest suites and the TUI end-to-end harness (test/e2e)
nix/, flake.nix  pinned bd and a dev shell
```

## Data model

| Table | Purpose |
| --- | --- |
| `node` | One node = one pi session: `kind`, `parent_id`, `title`, unique `slug`, `cwd`, `session_file`, `model_class`, `status` (`active`/`dormant`/`archived`), summaries L0–L2 and `summary_at`, `brief` (context for the next fresh session), `merged_into`, `tokens`, timestamps. |
| `edge` | `depends_on`, `shares`, `references` between nodes. The hierarchy lives only in `node.parent_id`, so there is one source for it. |
| `contract` | What a node shares with others (topics, level, direction, budget, privacy). Schema only in phase 1. |
| `item` | `fact`, `decision`, `todo`, `preference`, `property` with `key`/`value` and `visibility` (`private`/`parent`/`global`). A property without value means *unknown*. Superseding sets `superseded_by`; items are never deleted. |
| `node_rules` | Rule packs (and versions) pinned to a node and its descendants. |
| `vault` | Notes vaults: path, owning notes node, default flag. |
| `path_grant` | Paths granted to a node and its descendants (`ro`/`rw`). |
| `session_source` | Past sessions per node: imported pi and Claude Code sessions, sessions of configured harnesses (`tool` = harness id), sessions rotated out by a compaction or taken over by a merge. `adopted = 1` marks the live one. `node.private` marks private nodes. |
| `lifecycle_event` | Every session management action (`dormant`, `archive`, `restore`, `merge`, `split`, `compact`) and every repair (`reparent`, `privacy`, `move_cwd`, `reassign`, `stale`) with reason, `auto` flag, undo data and `undone_at`. |
| `meta` | Small key/value state (last semantic merge check). |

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


## Roadmap (detailed)

- **Session management, next steps:** move open tasks along when nodes merge (Beads labels),
  merge suggestions for project nodes in different folders (the user confirms), promote items to
  the parent, embeddings instead of one-line summaries for the same-work check.
- **Claude Code sessions as focusable nodes:** today the hub delegates single tasks with
  `claude_code`; next, `/focus` on a Claude Code session streams the conversation like a pi node.
- **Secrets without exposure:** a `with_secret` tool runs a command with a named secret from the
  user's keystore (Secret Service / KeePassXC by default, configurable via `PI_HUB_SECRET_CMD` for
  `pass`, GNOME Keyring or env vars). The model only sees key names; the value goes straight into
  the subprocess, never into sessions, items or logs. First use of each key asks. On top of it:
  GitHub tools (`gh_repo_create`, `gh_pr_create`, `gh_issue_*`) that confirm anything public or
  destructive.
- **Context broker:** briefings and detail levels, `ask_node`, `handoff`, items and "unblocked"
  events forwarded to nodes, embeddings.
- **GUI v2:** Claude Code in terminal tabs (xterm.js and a pty in hubd), drag and drop in the
  graph and tree (re-parent, merge by dropping), a packaged app that does not need a checkout.
- **Daemon** for laptop and server (hubd without a window, remote access), the TUI over RPC, Telegram, scheduled jobs, e-mail
  (Gmail API, IMAP/SMTP).
- **Self-extension** with git, tests and confirmation.
