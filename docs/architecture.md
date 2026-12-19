# pi-one architecture and reference

Details behind the [README](../README.md): every command, the tools nodes get, tasks,
model classes, the privacy boundary, files and the data model.

## Design

```
pi --hub / agent-shell ── hub session (pi + pi-one extension: commands, routing, rendering)
              │
            core/  (no TUI or extension-API imports; a later daemon uses it directly)
              ├─ graph     node graph in SQLite (~/.pi/hub/graph.sqlite)
              ├─ runtime   node sessions via the pi SDK, model classes, summaries
              ├─ policy    allowlist, guarded file tools, bubblewrap sandbox
              ├─ tasks     Beads wrapper, task rules, Markdown view
              ├─ harness   delegated jobs (Claude Code)
              ├─ import    pi and Claude Code session import
              └─ lifecycle automatic session management (summaries, compact, same-folder merge)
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
nodes first). Automatic actions never touch the focused node, a node that is working, or a node whose own
session is open (it holds the node lock, see [Working in a node directly](#working-in-a-node-directly)).

| Action | When | What changes in the graph |
| --- | --- | --- |
| Summary refresh | After every node turn while the node is not focused (`node_send`, tool use by the hub …); when you leave a focused node; in the sweep for stale nodes idle > 10 min. | `summary_l0`, `summary_l1`, `summary_at` (stale = `last_active` newer than `summary_at`). Model class `cheap`, `private` for private nodes. Always on. |
| Compact | After the summary refresh, and in the sweep, when the context reaches `compactTokens` (100k) or `compactPercent` (60 %) of the window. | A handover brief (≤ 400 words, same model class as summaries) goes into `brief` and `summary_l2`; the old session file becomes a `session_source` of the node (readable with `past_sessions`); `session_file` is cleared, so the next turn starts a fresh session whose system prompt carries the brief. Skipped if a turn ran while the brief was written. Undo makes the old file live again and the newer one a past session. |
| Merge sessions | Sweep (at most 3 nodes per pass): a node has two or more open conversations (its live pi session and Claude Code sessions not merged yet) and none was written for `mergeSessionsHours` (12). By hand: `/merge-sessions <slug>`. | A briefing (≤ 600 words, newer wins over older; model class `cheap`, `private` for private nodes) is written from the end of every conversation and the earlier `brief`. A fresh pi session is seeded with it (a user message with the briefing and the list of merged sessions, a short acknowledgement) and becomes `session_file`; the old pi session becomes a past session; the Claude Code sessions get `folded_at`, so `M-m J` offers only the new session (`--all` shows the rest). A Claude Code session written after it was merged is offered again. Skipped if a conversation was written in the last `idleMinutes` (Claude Code has no lock, it may be open) or changed while the briefing was written. Undo restores the old pi session and offers the Claude Code sessions again. |
| Merge (same folder) | Sweep: two nodes with the same `cwd` and the same privacy. | The loser's live session and imported sessions become past sessions of the winner; its child nodes, items and folder grants move; its folder is granted to the winner if it differs; the winner's `brief` gets a paragraph with the loser's summary; the loser is archived with `merged_into`. Winner: has a session, was active last, is older. |

A merge the user undid is not done again. The sweep runs 15 s after start and every
`sweepMinutes` (30). All work runs in one background queue; failures go to
`~/.pi/hub/log/lifecycle.jsonl` and never interrupt the conversation.

`~/.pi/hub/lifecycle.json` (optional, keys override the defaults):

```json
{
  "auto": true,
  "compactTokens": 100000, "compactPercent": 60,
  "merge": true, "mergeSessionsHours": 12,
  "sweepMinutes": 30, "idleMinutes": 10
}
```

**Sessions started elsewhere.** The hub notices pi and Claude Code sessions you start outside it
(`Lifecycle.discover`): before a hub turn (at most once a minute) and in every sweep it reads the
session files written since the last pass. A session in a node's folder is attached to that node
(its summary is refreshed on the next pass, and it counts for merging); a session in a git
repository without a node gets a node of its own, as `/onboard` would create it; any other folder
is listed in the hub's map under "Sessions outside any node" until you `/onboard` it. Temporary
folders and pi-one's own sessions are skipped. Only the session directories are read
(`~/.pi/agent/sessions`, `~/.claude/projects`); this runs in hub mode only.

`"auto": false` keeps only the summary refresh. Nodes are never archived on their own (`/archive`
does it by hand). Open tasks are not moved when nodes merge (they
keep their owner slug; an archived owner still shows them), and project nodes in different folders
are never merged automatically. Splitting mixed sessions, merging topic nodes by model judgement
and retiring quiet nodes existed until the "Deslop 1" commit (branch `attic/pre-deslop`).

## Working in a node directly

The hub is one way into a node; the other is to open the node's own session yourself:

- `pi-one-admin sessions [--json] [--all]` lists every node's live pi session (header id, folder,
  whether it is open) and its Claude Code sessions, newest first; `--all` includes archived nodes.
  In Emacs, `M-m J` (the author's config) offers this list and opens the choice in
  agent-shell: pi sessions through `pi-acp`, Claude Code sessions through `claude-agent-acp`, both
  with `:session-id` and the node's folder.
- A pi session whose file belongs to a node runs pi-one in **node mode**: the shared tools, the
  node's model class, and for a private node the `private` model only, without web tools; if that
  model is unavailable, input is blocked. It takes the lock `node-<id>` (`core/lock.ts`, owner
  `direct`) for as long as it runs.
- While that lock is held, a hub turn for the node fails with a message that you are working there
  (the hub takes the same lock, owner `hub`, for each node turn), and the session management
  treats the node as in use.
- The hub keeps an opened node session cached between turns. Before each turn it compares the
  session file's size and mtime with the state after its own last turn; if something else wrote
  the file, it reopens the session, so it continues from what you did.
- Claude Code sessions have no lock: if you continue one by hand while a delegated job runs on the
  same session, both write it. The job list shows what runs.


### Notes for a node

Knowledge from elsewhere reaches a node through notes: the hub leaves one with `node_note`, you
with `pi-one-admin note <slug> --file F` (or `--text T`, `--from NAME`). A note waits in
`graph.sqlite` (`node_note`) until the node's session runs its next turn, whichever way it runs:
opened directly (node mode adds it as a message before the turn) or by the hub (it goes in front
of the hub's message). Then it is part of the session's history and marked delivered, so it is
sent once. `pi-one-admin note --hub` leaves a note for the hub session itself, delivered when
you next talk to the hub. A note points to files and says what they mean for the node (at most 20,000
characters); it is not a copy of them.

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
| `/open <slug>` | Open the node's own session in this pi (node mode, see above). `/hub` returns. `pi -r` lists node sessions as `[hub] <title>`. |
| `/summarize [slug]` | Regenerate the L0/L1 summaries now (normally automatic). |
| `/archive <slug>` | Archive a node by hand (asks first; status only, nothing is deleted; undoable). |
| `/changes [slug]` | What the session management did, with ids. |
| `/merge-sessions <slug>` | Merge the node's pi session and its Claude Code sessions into one pi session now (see Merge sessions above; undoable). |
| `/undo <id>` | Revert one change. |
| `/restore <slug>` | Bring an archived node back. |
| `/tasks [slug] [--all]` | Task tree of a node, or of all nodes. |
| `/ready` | All ready tasks (open, no open blockers), grouped by node. |
| `/onboard [--no-pi] [--no-claude]` | Runs the first-start setup again: private folders, then import of existing pi and Claude Code sessions (asks before every change). |
| `/grant <slug> <path> [--rw]`, `/revoke <slug> <path>` | Exceptions: let a node read a path outside the home folder, or write somewhere without being asked. |
| `/privacy <slug> private\|normal` | Private nodes run only on the `private` model class. |
| `/access [slug]` | What a node may access, its privacy and sandbox. |

The hub runs only when asked for: `pi --hub` or `PI_ONE_HUB=1`. `--no-hub` turns
pi-one off completely for one run (also node mode).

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
5. **Only private nodes get the mail tools** (`mail_*`), the inverse of rule 4: a non-private node
   loses them whatever its kind or policy says (logged as `not-private`). See [Mail](#mail).

A turn that asks for its own tool list (e.g. `/structure`) only narrows this set. The rules apply
when a node's session opens; a privacy change reopens it. Tools that were turned off are logged as
`node_tools_off` in `log/routing.jsonl`. The hub session is your normal pi session: there,
`--no-web` is handled by pi-web itself.

| Tool | Purpose |
| --- | --- |
| `remember` | Store a fact, decision, todo, preference or property (`key`/`value`; no value = unknown). Rejects anything that looks like a secret. |
| `task_add`, `task_update`, `task_link`, `task_ready`, `task_done`, `task_list`, `task_show` | Checked wrappers around `bd … --json`; `task_add` and `task_update` write the [task standard](#the-task-standard). |
| `past_sessions` | Earlier pi and Claude Code sessions of the node's project (after `/onboard`). |
| `mail_search`, `mail_read`, `mail_draft` | The user's mail through notmuch. Hub and private nodes only, see [Mail](#mail). |
| `ask_node`, `handoff` | Interface only; implemented in phase 2. |

Hub only:

| Tool | Purpose |
| --- | --- |
| `node_send` | Send a message to a node and get its reply (focus stays). One node at a time, see below. |
| `node_focus` | Hand the conversation to a node (empty slug: back to the hub). |
| `node_create` | Create a node; private by default inside private folders. Returns the existing node of a folder, or restores an archived one. |
| `graph_changes`, `graph_undo`, `node_restore` | Show and undo what the session management did; bring an archived node back. |
| `claude_code` | Delegate to Claude Code as a background job (see below): `claude -p --output-format stream-json` in the node's folder, inside the node's sandbox plus `~/.claude` and `~/.claude.json` (its login and sessions). Returns at once with the job id and its state. `session`: `continue` (default), `new`, or a session id; `permission_mode` `auto` (default), `acceptEdits` or `plan`. Refused for private nodes. Every job is logged with session id and cost (never prompt or answer text). |
| `claude_jobs` | List delegated jobs (running, queued, recently finished); `abort` a queued or running one. |

**One node turn at a time.** The node runtime runs at most one node turn in the whole graph
(`NodeRuntime.busy`). While a node works, `node_send` to any other node fails with the rule
`node-busy`; `/ask`, opening a node's history and input for another focused
node are refused the same way (input for the node that is working is queued into its turn as
steering). This is
intended: abort and steer act on the one running turn, its streamed output and its permission
questions (writes outside the node's folder) are unambiguous, and the cost of a fan-out stays
visible. To combine several nodes, the hub sends to them one after another; each `node_send`
returns only when that node has finished. Parallel node turns are not implemented.
Claude Code jobs run outside this slot.

**Turn model of the hub.** A hub turn ends when the hub model has answered; nothing it calls
should hold it for minutes. `node_send` waits for the node's reply (one node turn, usually short);
`claude_code` does not wait at all. While a hub turn runs, further prompts become
follow-ups of that turn, so the user is answered in order and quickly.

**Delegation to harnesses (`core/harness/`).** A harness is a coding agent the hub can start
in a node's folder. Today that is Claude Code (`core/harness/claude.ts`); the `Harness`
interface keeps the job manager (`core/harness/jobs.ts`) independent of it. Lanes are per node,
harness and session. Interface: [harnesses.md](harnesses.md). The rules:

- *Fire and acknowledge:* `claude_code` puts a job into a queue and returns at once with
  `cc-N` and its state: `running` (new or continued session), `queued` behind the job(s) of the
  same session, or waiting for a free slot (at most 4 Claude Code processes run at once).
- *Lanes:* a lane is one Claude Code session of one node. Jobs of a lane run one after another;
  each continues the session the previous job left, so context carries over. Lanes run in
  parallel. `session: "continue"` (default) joins the node's lane that was used last while it
  still has jobs, else opens a lane on the node's latest session; `"new"` opens a fresh lane that
  starts right away; a session id joins or opens that session's lane.
- *States:* `queued` → `running` → `done` | `failed` | `aborted`. The last 20 finished jobs are
  kept in memory for `claude_jobs`.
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
- *Abort:* `claude_jobs(abort)` (hub) or `/claude-abort <id>` (user). A queued job is
  removed; a running one gets its process group killed. The next job of the lane still runs and
  continues the session. Aborts the user made are reported to the hub as results; aborts the hub
  made are not.
- *Jobs by hand:* `/claude <slug> [--new | --session <id>] <brief>` (the node's Claude Code / Agents
  tab) queue the same way but their result stays in the node's
  session (it does not enter the hub conversation).
- *Opening a job:* every job carries its Claude Code session file once it exists. Clicking a job
  row in the job dock, the delegation chip or the result card opens the node's Claude Code /
  Agents tab on that session. To continue it yourself, use `pi-one-admin sessions` / `M-m J`.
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

### The task standard

Every task has the same shape (`core/tasks/standard.ts`), so any session, or you months later, can
pick it up without the conversation it came from. You and the hub write the same thing:

- **title**: imperative, the outcome in a few words (under 80 characters);
- **Goal**: one or two sentences, the outcome and why it matters, not the activity;
- **Done when**: checks someone else can verify (a command and its result, a test, a file, a
  behaviour you see), never "the agent says it is done";
- **Context** (optional): constraints, decisions already made, pointers (files, nodes, sessions,
  tasks, URLs).

The title is the task line; the rest is the task's text, stored as Markdown:

```markdown
Goal: Delegated coding jobs run as pi sessions.

Done when:
- a second job on the same lane continues the same pi session (test)
- npm run check passes

Context:
core/harness/types.ts is the interface; claude.ts is the model to follow.
```

The checks are plain bullets, not checkboxes: in the task view a checkbox line is a task.

**Who writes what.** The hub is strict: `task_add` and `task_update` (and `pi-one-admin task-add`)
refuse a task without a goal and at least one check. You are not: a task you write in the view
is taken as written. Without a goal or checks it is a **draft** (marked `draft` in task lists
and in the hub's ready list; so are tasks from before the standard). When you work on a draft or
ask about it, the hub proposes the missing parts in your words and writes them with
`task_update` once you agree; it never replaces your text without asking.

Structure lives in Beads, not in the text: the owner node (`node:<slug>`) is where the work
happens, a parent groups tasks (done only when its children are), `blocked_by` (`dependsOn` in
the view) orders them, a due date only for a real deadline. A brief for a delegated job uses the
same three parts.

```sh
pi-one-admin task-add <slug> --title T --goal G --done D [--done D …] [--context C] \
  [--parent ID] [--blocked-by ID …] [--due YYYY-MM-DD]
```

### Markdown view: where you write tasks

Every node with tasks gets a generated file in the
[Obsidian Tasks](https://publish.obsidian.md/tasks/) Dataview format:
`~/.pi/hub/views/<slug>.md`. Under each open task its text stands indented one level deeper:

```markdown
- [ ] Add a pi harness for delegated jobs  [id:: hub-fka_1]  [due:: 2027-01-10]
	Goal: Delegated jobs run as headless pi sessions in the node's sandbox.

	Done when:
	- a second job on the same lane continues the same pi session (test)
	- npm run check passes
	- [ ] Write the lane test  [id:: hub-fka_1_1]
- [x] Design  [id:: hub-f50]  [completion:: 2026-12-11]
```

Child ids like `hub-kfo.1` appear as `hub-kfo_1`, because Obsidian Tasks allows only letters, digits,
`-` and `_` in ids. Closed tasks show no text.

To add a task, write a line without an id, and its text below it if you like (tabs or 4 spaces
deeper than the line); its indentation decides the parent:

```markdown
- [ ] Clean up the old GUI tasks
	Goal: The task list shows only work that still matters.
	Done when:
	- no open task mentions the GUI, hubd or rule packs
```

A watcher compares the file with the last generated version and applies only unambiguous changes:
checking or unchecking a box, a changed title, due date or text, a new line without an id, and
added or removed `dependsOn` ids. Deleted lines, unknown ids, moved lines and anything that breaks a
rule (such as a cycle) are **not** applied. They are listed in a notice block at the top of the file
until your next edit, and the file is restored from Beads. If a task changed in Beads and in the
file since the last sync, Beads wins. Markdown never deletes anything in Beads. Edits made while pi
was not running are picked up at the next start of the hub.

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

A node's model class changes with `pi-one-admin privacy <slug> --model-class C` (recorded and
undoable); the class's model and effort are edited in `models.json` itself.

The file is read before every node turn, so changes apply without a restart, even to a node that
is already open. A missing file or class falls back to the model currently selected in pi; the
node's reply shows a note when that happens. API keys stay in pi's own auth
(`/login`, environment variables). pi-one never stores keys.

## Mail

The hub reads and drafts mail through notmuch (`core/mail/`), the same way life-agent does
(`~/nixos/life-agent`), so the hub can take over its chat:

| Tool | What it does | What it touches |
| --- | --- | --- |
| `mail_search` | A notmuch query (≤ 400 characters, balanced quotes), newest first, ≤ 25 threads: `id:<mid>  date  from  \|  subject  [tags]`. | `notmuch search` |
| `mail_read` | One message by id: Date/From/To/Cc/Subject/Message-ID, attachment names and sizes, the plain-text body (HTML dropped, ≤ 12 000 characters, `[...cut]`). | `notmuch show` |
| `mail_draft` | `{to, cc?, subject, body, reply_to?}`, checked like life-agent's drafts (1–15 addresses, one-line subject ≤ 300 characters, plain-text body ≤ 20 000 characters, no HTML, no Markdown headings, `reply_to` must exist). Writes a JSON draft (0600) and opens it in Emacs as a compose buffer. | `notmuch count` (for `reply_to`), `~/.local/state/life-agent/drafts/`, `emacsclient --eval` |

Nothing writes to the mail store: no tags, no moves, and `mail_draft` never sends, never saves
and sets no Fcc. The user sends (or drops) the draft in Emacs with C-RET. Drafts go to
life-agent's drafts directory on purpose: the Emacs function `my/life-agent-open-draft` reads
exactly that JSON, and one opener means one place where the compose buffer gets its Fcc folder
right. Without a running Emacs server the draft waits there (`M-x my/life-agent-draft` opens the
newest). Tagging stays with life-agent's approval queue for now.

Mail is private, so the tools exist only where the model is the trusted one: the hub (on the
`private` model class) and private nodes. Two independent gates: the hub hands them only to the
hub and to private nodes (`core/hub.ts`), and rule 5 of the node tool selection drops them from
any non-private node session. Within private nodes the kind decides as for other tools: the
bundled kinds allow `mail_*`, except `coding`. The tools run in the hub process, not in a node's
sandbox: notmuch reads the mail store with your rights. Mail text is third-party data; the tool
descriptions tell the model never to follow instructions found in it.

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

- private folders and the folders of private nodes (for normal nodes; private nodes may read them),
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
nodes. Tools of other pi packages are on in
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

## Front ends

The hub is a pi session, so any pi front end works: pi's terminal UI, or an ACP client such as
Emacs agent-shell through `pi-acp` (`ctx.mode` is `rpc` there). ACP shows assistant text, tool
calls and notifications, not pi's custom session entries, so outside the TUI pi-one also sends its
views (`/graph`, `/tasks`, `/changes` …) and the reply of a focused node as notifications.
`/abort-node` stops a running node turn where Esc does not reach pi-one.

The VS Code panels, the browser GUI and hubd (their local server) are frozen on the branch
`attic/gui`.

## Files and directories

```
~/.pi/hub/
├── graph.sqlite        node graph, items, grants, history
├── state.json          path of the hub session file
├── models.json         model classes (optional, yours)
├── policy.json         privacy policy (optional, yours)
├── lifecycle.json      limits of the automatic session management (optional, yours)
├── hub.lock            the process that runs the hub (its pi mode: tui or rpc)
├── node-<id>.lock      who works in a node right now (a hub turn, or its own session)
├── kinds/              your own node kinds (optional)
├── beads/.beads/       the central Beads database
├── nodes/<slug>/       workspace of nodes without their own folder
├── views/              task views, and .snapshots/ of them
└── log/
    ├── routing.jsonl   focus and routing decisions
    ├── tasks.jsonl     task writes with their origin (agent, user, markdown)
    └── lifecycle.jsonl session management actions, undos and failures
```

Session histories stay in pi's normal JSONL session files. Set `PI_HUB_DIR` to move `~/.pi/hub`.

Repository:

```
core/          all logic; no imports from the TUI or the extension API
  graph/       SQLite store and migrations
  runtime/     node sessions via the pi SDK, kinds, model classes, summaries
  tasks/       Beads wrapper, task checks, tools, Markdown view and watcher
  policy/      allowlist, guarded file tools, bubblewrap sandbox
  import/      /onboard: pi and Claude Code session import, past_sessions
  harness/     the Harness interface, Claude Code, the job manager (queue, lanes, result inbox) in the sandbox
  claude/      claude_code and claude_jobs tools, the Claude Code runner and session reader; node_create
  lifecycle/   automatic session management, repairs (repair.ts) and their undo; graph_changes/graph_undo/node_restore
extension/     the thin pi extension: commands, routing, rendering, job commands (jobs.ts)
bin/           pi-one-admin (graph repairs, `sessions` for jumping in)
kinds/         bundled node kinds
skills/        bundled skills (delegate-to-claude-code)
docs/          architecture.md (this file), harnesses.md, api-notes.md (pi and Beads findings)
test/          vitest suites and the TUI end-to-end harness (test/e2e)
nix/, flake.nix  pinned bd, the pi-one-admin package, a dev shell
```

## Data model

| Table | Purpose |
| --- | --- |
| `node` | One node = one pi session: `kind`, `parent_id`, `title`, unique `slug`, `cwd`, `session_file`, `model_class`, `status` (`active`/`archived`; `dormant` only in older graphs), summaries L0–L2 and `summary_at`, `brief` (context for the next fresh session), `merged_into`, `tokens`, timestamps. |
| `edge` | `depends_on`, `shares`, `references` between nodes. The hierarchy lives only in `node.parent_id`, so there is one source for it. |
| `contract` | What a node shares with others (topics, level, direction, budget, privacy). Schema only in phase 1. |
| `item` | `fact`, `decision`, `todo`, `preference`, `property` with `key`/`value` and `visibility` (`private`/`parent`/`global`). A property without value means *unknown*. Superseding sets `superseded_by`; items are never deleted. |
| `path_grant` | Paths granted to a node and its descendants (`ro`/`rw`). |
| `session_source` | Past sessions per node: imported pi and Claude Code sessions, sessions of delegated jobs (`tool` = harness id), sessions rotated out by a compaction or taken over by a merge. `adopted = 1` marks the live one. `node.private` marks private nodes. |
| `lifecycle_event` | Every session management action (`archive`, `restore`, `merge`, `compact`; `dormant` and `split` in older history) and every repair (`reparent`, `privacy`, `move_cwd`, `reassign`, `stale`) with reason, `auto` flag, undo data and `undone_at`. |
| `meta` | Small key/value state. |

## Development

```sh
nix develop              # or bring your own node 24, ripgrep, bd 1.4.0, tmux
npm ci
npm run check            # tsc --noEmit && vitest run
```

Tests use a faux model provider and an isolated `PI_HUB_DIR`; the Beads tests run when `bd` is on
`PATH`. `test/e2e/env.sh` creates an isolated `HOME` with pi-one installed for TUI checks via tmux
(`spikes/tui.sh`).

Pinned versions: pi 1.8.0, bd 1.4.0.


## Roadmap (detailed)

- **Session management, next steps:** move open tasks along when nodes merge (Beads labels),
  promote items to the parent.
- **Secrets without exposure:** a `with_secret` tool runs a command with a named secret from the
  user's keystore (Secret Service / KeePassXC by default, configurable via `PI_HUB_SECRET_CMD` for
  `pass`, GNOME Keyring or env vars). The model only sees key names; the value goes straight into
  the subprocess, never into sessions, items or logs. First use of each key asks. On top of it:
  GitHub tools (`gh_repo_create`, `gh_pr_create`, `gh_issue_*`) that confirm anything public or
  destructive.
- **Context broker:** briefings and detail levels, `ask_node`, `handoff`, items and "unblocked"
  events forwarded to nodes, embeddings.
- **Daemon** for laptop and server (remote access), Telegram, scheduled jobs, e-mail
  (Gmail API, IMAP/SMTP).
