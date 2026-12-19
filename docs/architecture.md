# pi-one architecture and reference

Details behind the [README](../README.md): every command, the tools nodes get, tasks,
model classes, the privacy boundary, files and the data model.

## Design

```
herdr (hc) ─┬─ hub        pi --hub: the pi-one extension in hub mode (map, notes, commands)
            ├─ node-blog  pi --session <node file>: pi-one in node mode (tools, model class, notes)
            └─ node-…     one terminal per open node session; the herdr app attaches (desktop, phone)

core/  (no TUI or extension-API imports)
  ├─ graph      node graph in SQLite (~/.pi/hub/graph.sqlite): nodes, sessions, notes, history
  ├─ herdr      hc client; node-sessions: open a node's session, send into it, read the reply
  ├─ lifecycle  summaries, discovery, same-folder merge, merging a node's sessions, idle terminals
  ├─ import     reading pi and Claude Code session files
  ├─ runtime    model classes, summaries and briefings (model calls only; no node sessions)
  ├─ policy     private folders, which tools a node session gets
  ├─ tasks      Beads wrapper, task standard, Markdown view (to be replaced by org files)
  └─ mail       notmuch search, read, drafts
```

pi-one does not run node sessions itself. Each node session is an ordinary pi process on the
node's session file, in a herdr terminal (or wherever you open it). The hub keeps a short map of
all nodes in its system prompt; it learns what happens inside nodes from summaries (written from
the session files) and from what nodes answer. pi compacts every session, the hub's included, on
its own.

## Automatic session management

`core/lifecycle/` keeps the graph small and current. Actions change rows in `graph.sqlite`;
existing session files are never written, moved or deleted (merging a node's sessions writes one
new file). Each structural action is a row in `lifecycle_event` with the data needed to undo it,
shown as a notice, listed by `/changes` and the `graph_changes` tool, and reverted with `/undo <id>`
or `graph_undo` (later changes to the same nodes first). Structural actions never touch a node whose
own session is open (it holds the node lock, see [Working in a node](#working-in-a-node)).

| Action | When | What changes |
| --- | --- | --- |
| Summary refresh | Sweep: the node's sessions were written since its last summary (`last_active` newer than `summary_at`; discovery notices the writes) and it has been quiet for `idleMinutes` (10). Also for an open session: a summary only reads the files. `/summarize <slug>` by hand. | `summary_l0`, `summary_l1`, `summary_at`, from the end of the node's session file and of sessions in its folder written since. Model class `cheap`, `private` for private nodes. Always on. |
| Close idle terminals | Sweep: a node's herdr terminal whose session file was not written for `closeIdleHours` (12) and that is not working. | The terminal ends (nothing in the graph changes); the node lock is free again, so merges can happen. `session_open` starts it anew. |
| Merge sessions | Sweep (at most 3 nodes per pass): a node has two or more open conversations (its pi session and Claude Code sessions not merged yet) and none was written for `mergeSessionsHours` (12). By hand: `/merge-sessions <slug>`. | A briefing (≤ 600 words, newer wins over older; model class `cheap`, `private` for private nodes) is written from the end of every conversation and the earlier `brief`. A fresh pi session is seeded with it (a user message with the briefing and the list of merged sessions, a short acknowledgement) and becomes `session_file`; the old pi session becomes a past session; the Claude Code sessions get `folded_at`, so `M-m J` offers only the new session (`--all` shows the rest). A Claude Code session written after it was merged is offered again. Skipped if a conversation was written in the last `idleMinutes` (Claude Code has no lock, it may be open) or changed while the briefing was written. Undo restores the old pi session and offers the Claude Code sessions again. |
| Merge (same folder) | Sweep: two nodes with the same `cwd` and the same privacy. | The loser's live session and imported sessions become past sessions of the winner; its child nodes and items move; the winner's `brief` gets a paragraph with the loser's summary; the loser is archived with `merged_into`. Winner: has a session, was active last, is older. |

A merge the user undid is not done again. The sweep runs 15 s after the hub starts and every
`sweepMinutes` (30). All work runs in one background queue; failures go to
`~/.pi/hub/log/lifecycle.jsonl` and never interrupt the conversation.

`~/.pi/hub/lifecycle.json` (optional, keys override the defaults):

```json
{
  "auto": true,
  "merge": true, "mergeSessionsHours": 12,
  "closeIdleHours": 12,
  "sweepMinutes": 30, "idleMinutes": 10
}
```

**Sessions started elsewhere.** The hub notices pi and Claude Code sessions written outside it
(`Lifecycle.discover`): before a hub turn (at most once a minute) and in every sweep it reads the
session files written since the last pass. A write to a node's own session marks its summary stale;
a session in a node's folder is attached to that node (its summary is refreshed on the next pass,
and it counts for merging); a session in a git repository without a node gets a node of its own,
as `/onboard` would create it; any other folder is listed in the hub's map under "Sessions outside
any node". Temporary folders and pi-one's own sessions are skipped. Only the session directories
are read (`~/.pi/agent/sessions`, `~/.claude/projects`); this runs in hub mode only.

`"auto": false` keeps only the summary refresh. Nodes are never archived on their own (`/archive`
does it by hand). Open tasks are not moved when nodes merge (they keep their owner slug; an
archived owner still shows them), and project nodes in different folders are never merged
automatically. What earlier versions did on top (an in-process node runtime with a focus mode,
pi-one's own compaction, path grants and a bash sandbox, Claude Code jobs) was removed in the
"Slim" commit; splitting sessions, model-judged merges and retiring quiet nodes in "Deslop 1"
(branch `attic/pre-deslop`).

## Working in a node

A node's session runs in herdr, so you can work in it on the desktop or from the phone (the herdr
app over SSH), and the hub can talk to it:

- **Open it.** Ask the hub, or `/open <slug>` in the hub, or `pi-one-admin open <slug> [--json]`
  in a shell. It finds the node's running terminal (label `pi-one-node=<id>`, name
  `node-<slug>`) or starts `pi --session <file>` in a new one, kept by herdr (`--keep`) and
  independent of whoever started it. A node without a session gets one first (the node marker and
  a short first exchange, since pi writes a file only once a conversation exists). Then pick it in
  the herdr app, or `hc attach node-<slug>`.
- **The hub talks to it.** `node_send` pastes the message into the session as `[from the hub] …`,
  waits for the turn (pi reports its status to herdr) and reads the reply from the session file.
  The message and the reply stay in the session, so you see them when you look there. A session
  that is working or waiting for an answer is not interrupted (an error tells the hub to try later
  or leave a note); herdr does not paste over a draft you are typing.
- **Node mode.** A pi session whose file belongs to a node (its marker, or `session_file` in the
  graph) runs pi-one in node mode: the shared tools; the kind's tool list for pi's and pi-one's
  tools; the policy's `nodeDenyTools`; the node's model class; and for a private node the
  `private` model only, never the web tools (if that model is unavailable, input is blocked). It
  takes the lock `node-<id>` (`core/lock.ts`, owner `direct`) for as long as it runs; a second pi
  on the same file is warned, and `session_open` refuses to start one where the lock is held.
- **Lists.** `pi-one-admin sessions [--json] [--all]` lists every node's pi session (header id,
  folder, whether it is open) and its Claude Code sessions, newest first; `--all` includes archived
  nodes and merged sessions. In Emacs, `M-m J` (the author's config) offers this list and opens the
  choice in agent-shell.
- Without herdr (`hc` not on PATH) the overview, summaries, discovery and notes work; `node_send`
  and `session_open` say that herdr is missing.

### Notes for a node

Knowledge from elsewhere reaches a node through notes: the hub leaves one with `node_note`, you
with `pi-one-admin note <slug> --file F` (or `--text T`, `--from NAME`). A note waits in
`graph.sqlite` (`node_note`) until the node's session runs its next turn (node mode adds it as a
message before the turn); then it is part of the session's history and marked delivered, so it is
sent once. `pi-one-admin note --hub` leaves a note for the hub session itself, delivered when you
next talk to the hub. A note points to files and says what they mean for the node (at most 20,000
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
| `move-cwd <slug> <dir> [--force]` | Point the node at another existing folder. Refused when another node works there (they would be merged) or when the folder is private and the node is not (without `--force`). |
| `reassign-sessions <from> <to> --session <id\|path> …` | Hand past sessions (`session_source` rows) to another node, as readable past sessions. The live session cannot be moved; sessions of a private node never go to a non-private one. All or nothing. |
| `reassign-sessions <from> <to> --match P … --other P … [--dry-run]` | Pick the sessions by topic: the user and assistant text of each past session is matched locally against the topic patterns (`--match`) and the patterns for what else the source node works on (`--other`); case-insensitive regular expressions on whole words. Topic-only sessions move, mixed ones stay and are listed by id (session files are never edited), the live session never moves. Prints session ids, paths and hit counts only. |
| `classify-sessions <slug> --match P … [--other P …]` | The same sorting without changes: per session `topic`, `mixed`, `other`, `none` or `unreadable`, with hit counts. |
| `rename <slug> <new-slug>` | Give a node another slug; its id stays. Refused for an invalid slug (lowercase letters, digits, dashes, starting with a letter or digit; the same rule as new nodes) or one any node has, archived ones included. Sessions, items, history and the graph edges are keyed by id or path and stay put. What is named by slug moves along in the same change: the workspace folder `~/.pi/hub/nodes/<slug>` (with every node folder inside it), the task view `Tasks/<slug>.md` with its snapshot, and the owner label `node:<slug>` of the node's tasks in Beads (`bd label rename`, done first and handed back on undo). Refused when a target file or folder exists, or when Beads has tasks labelled with the new slug already. Undo it with `pi-one-admin undo`, not `/undo` (the hub cannot relabel the tasks inside its undo). |
| `stale-summaries <slug>` | Refresh the node's summary on the next lifecycle pass. |
| `show <slug> [--json]` | Structural facts: parent, children, kind, status, privacy (own or inherited), model class, folder, session counts, whether the summary is stale. |
| `sessions [--json] [--all]` | The sessions you can jump into (see [Working in a node](#working-in-a-node)). |
| `open <slug> [--json]` | Open the node's session in herdr (started if not running). |
| `note (<slug> \| --hub) (--text T \| --file F) [--from NAME]` | Leave a note for a node or the hub session (see [Notes for a node](#notes-for-a-node)). |
| `task-add <slug> --title T --goal G --done D …` | Add a task in the [task standard](#the-task-standard). |
| `undo <change-id>` | Revert one repair (later changes on the same nodes first). |

Every repair is one short transaction through the graph store (`core/lifecycle/repair.ts`) and is
recorded in `lifecycle_event` (`auto = 0`) with its undo data, so `/changes` lists it and `/undo`
reverts it as well. The CLI waits and retries while the database is busy. It works on identifiers
only: no command prints summaries, briefs or session contents (only the topic matching reads session text, locally), and its log lines (in
`lifecycle.jsonl`, `by: pi-one-admin`) carry ids and slugs. Session files are never touched. A
node session that is running keeps its tools and model until it is opened again.

## Commands

You rarely need these: the first start sets everything up, and the hub acts on what you ask.

| Command | What it does |
| --- | --- |
| `/node <title> [--kind k] [--parent slug] [--cwd path] [--private]` | Create a node. Kinds: `coding`, `tasks`, `notes`, `area`, `general`. Nodes without `--cwd` get a workspace in `~/.pi/hub/nodes/<slug>`. |
| `/open <slug>` | Open the node's own session in herdr (see [Working in a node](#working-in-a-node)). |
| `/hub` | Inside a node's session: switch this pi to the hub session. |
| `/graph [--all]` | Node tree with L0 summaries. |
| `/summarize <slug>` | Regenerate the L0/L1 summaries now (normally automatic). |
| `/archive <slug>` | Archive a node by hand (asks first; status only, nothing is deleted; undoable). |
| `/changes [slug]` | What the session management did, with ids. |
| `/merge-sessions <slug>` | Merge the node's pi session and its Claude Code sessions into one pi session now (see Merge sessions above; undoable). |
| `/undo <id>` | Revert one change. |
| `/restore <slug>` | Bring an archived node back. |
| `/tasks [slug] [--all]` | Task tree of a node, or of all nodes. |
| `/ready` | All ready tasks (open, no open blockers), grouped by node. |
| `/onboard [--no-pi] [--no-claude]` | Runs the first-start setup again: private folders, then import of existing pi and Claude Code sessions (asks before every change). |
| `/privacy <slug> private\|normal` | Private nodes run only on the `private` model class. |

The hub runs only when asked for: `pi --hub` or `PI_ONE_HUB=1`; in herdr, for example
`hc run --name hub --keep pi --hub`, so it is reachable from the phone too. `--no-hub` turns pi-one
off completely for one run (also node mode).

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
(`core/policy/node-tools.ts`, applied when a node's session starts in node mode):

1. A kind's `tools: [...]` decides pi-one's own tools: pi's built-ins and pi-one's tools.
2. Other packages' tools are on by default. A kind opts out with `extension_tools: [...]` in its
   frontmatter (`[]` = none, `[web_*]` = only those). To change a bundled kind, copy it to
   `~/.pi/hub/kinds/<kind>.md`; that file replaces the whole kind.
3. Off in all nodes: `nodeDenyTools` in `policy.json` (e.g. `["web_search", "read_url"]`).
4. **Private nodes never get `web_search` or `read_url`**, whatever the kind or policy says: a search
   query leaves the machine through SearXNG's upstream engines, and `read_url` fetches arbitrary
   pages (a URL can carry private text). `privateDenyTools` in `policy.json` adds more tools to this
   rule; it cannot remove the web tools.
5. **Only private nodes get the mail tools** (`mail_*`), the inverse of rule 4: a non-private node
   loses them whatever its kind or policy says (logged as `not-private`). See [Mail](#mail).

Tools that were turned off are logged as `node_tools_off` in `log/routing.jsonl`. A privacy or kind
change takes effect when the node's session is opened again. The hub session is your normal pi
session; there, `--no-web` is handled by pi-web itself.

| Tool | Purpose |
| --- | --- |
| `remember` | Store a fact, decision, todo, preference or property (`key`/`value`; no value = unknown). Rejects anything that looks like a secret. |
| `task_add`, `task_update`, `task_link`, `task_ready`, `task_done`, `task_list`, `task_show` | Checked wrappers around `bd … --json`; `task_add` and `task_update` write the [task standard](#the-task-standard). |
| `past_sessions` | Earlier pi and Claude Code sessions of the node's project. |
| `mail_search`, `mail_read`, `mail_draft` | The user's mail through notmuch. Hub and private nodes only, see [Mail](#mail). |

Hub only:

| Tool | Purpose |
| --- | --- |
| `node_send` | Send a message into a node's session (in herdr, started if needed) and get its reply. `timeout_sec` (default 600, at most 3600): when the turn takes longer, the hub gets what is there so far and the node continues in its session. A busy node is not interrupted. |
| `node_note` | Leave a note for a node, delivered at its next turn (see [Notes for a node](#notes-for-a-node)). |
| `session_open` | Open a node's session in herdr for the user. |
| `node_create` | Create a node; private by default inside private folders. Returns the existing node of a folder, or restores an archived one. |
| `graph_changes`, `graph_undo`, `node_restore` | Show and undo what the session management did; bring an archived node back. |

**Turn model of the hub.** A hub turn ends when the hub model has answered. `node_send` waits for
the node's turn (usually short; `timeout_sec` caps it); several nodes are asked one after another.
Each node session is its own pi process, so nodes can work at the same time: one the hub asked,
others you work in.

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
Goal: The hub can open a node's session in herdr from the phone.

Done when:
- a second open of the same node reuses its terminal (test)
- npm run check passes

Context:
core/herdr.ts wraps hc; test/herdr.test.ts has a fake hc to follow.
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
the view) orders them, a due date only for a real deadline.

```sh
pi-one-admin task-add <slug> --title T --goal G --done D [--done D …] [--context C] \
  [--parent ID] [--blocked-by ID …] [--due YYYY-MM-DD]
```

### Markdown view: where you write tasks

Every node with tasks gets a generated file in the
[Obsidian Tasks](https://publish.obsidian.md/tasks/) Dataview format:
`~/.pi/hub/views/<slug>.md`. Under each open task its text stands indented one level deeper:

```markdown
- [ ] Open node sessions in herdr  [id:: hub-fka_1]  [due:: 2027-01-10]
	Goal: The hub can open a node's session in herdr from the phone.

	Done when:
	- a second open of the same node reuses its terminal (test)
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
bundled kinds allow `mail_*`, except `coding`. The tools run in the pi process of the session:
notmuch reads the mail store with your rights. Mail text is third-party data; the tool
descriptions tell the model never to follow instructions found in it.

## Privacy and security

The hub runs on a model you trust (for example a TEE-hosted model); nodes for big coding tasks may
run on external models. What pi-one enforces, it enforces in code, not by prompts.

**Private folders and nodes.** On first start (and with `/onboard`) you pick the private folders of
your home folder; they are saved in `~/.pi/hub/policy.json` (`private`). A node is private when its
folder is inside a private folder, it is a notes node, its folder is the home folder, it was marked
with `/node --private` or `/privacy`, or a parent is private.

- Private nodes run only on the `private` model class, and their summaries are written by it too.
  When that class is not usable, a private node's session refuses input instead of falling back.
  The hub always runs on the `private` class.
- A private parent's summary is never shown to a normal child node.
- Private nodes never get the web tools; only private nodes get the mail tools
  (see [Tools for the model](#tools-for-the-model)).

**What pi-one does not do.** A node's session is a normal pi process with your user's rights: its
file tools and `bash` reach what you can reach. There is no sandbox and no path guard (the earlier
in-process node runtime with bubblewrap and grants is gone). Use pi's own permission extensions or
a sandboxed pi if a node must not touch something.

`~/.pi/hub/policy.json` (optional):

```json
{
  "private": ["~/Documents", "~/Pictures", "~/Phone"],
  "nodeDenyTools": [],
  "privateDenyTools": ["mail_*"]
}
```

Tool changes in node sessions are logged in `log/routing.jsonl`.

Limits: a model provider or a router in front of it (such as an aggregator) sees what it is sent;
check what a "TEE" offer actually guarantees.

## Front ends

The hub and every node session are pi sessions, so any pi front end works: pi's terminal UI, an ACP
client such as Emacs agent-shell through `pi-acp` (`ctx.mode` is `rpc` there), or herdr. ACP shows
assistant text, tool calls and notifications, not pi's custom session entries, so outside the TUI
pi-one also sends its views (`/graph`, `/tasks`, `/changes` …) as notifications.

**Phone:** node sessions opened by the hub run in herdr terminals (named `node-<slug>`, label
`pi-one-node=<id>`), so herdr's phone client lists them and you can jump into any of them. Start the
hub itself in herdr too (`hc run --name hub --keep pi --hub`) to talk to it from the phone.

The VS Code panels, the browser GUI and hubd (their local server) are frozen on the branch
`attic/gui`.

## Files and directories

```
~/.pi/hub/
├── graph.sqlite        node graph, items, notes, history
├── state.json          path of the hub session file
├── models.json         model classes (optional, yours)
├── policy.json         private folders and tool rules (optional, yours)
├── lifecycle.json      limits of the automatic session management (optional, yours)
├── hub.lock            the process that runs the hub (its pi mode: tui or rpc)
├── node-<id>.lock      a node session that is open right now
├── kinds/              your own node kinds (optional)
├── beads/.beads/       the central Beads database
├── nodes/<slug>/       workspace of nodes without their own folder
├── views/              task views, and .snapshots/ of them
└── log/
    ├── routing.jsonl   opened sessions, tools turned off in nodes
    ├── tasks.jsonl     task writes with their origin (agent, user, markdown)
    └── lifecycle.jsonl session management actions, undos and failures
```

Session histories stay in pi's normal JSONL session files. Set `PI_HUB_DIR` to move `~/.pi/hub`.

Repository:

```
core/          all logic; no imports from the TUI or the extension API
  graph/       SQLite store and migrations
  runtime/     kinds, model classes, summaries
  tasks/       Beads wrapper, task checks, tools, Markdown view and watcher
  policy/      private folders, node tool rules
  import/      /onboard: pi and Claude Code session import, past_sessions
  lifecycle/   automatic session management, repairs (repair.ts) and their undo; graph_changes/graph_undo/node_restore
  mail/        mail_* tools through notmuch
  herdr.ts     the herdr-core (hc) client; node-sessions.ts opens and talks to node sessions
  notes.ts     notes for nodes and the hub
extension/     the thin pi extension: modes, commands, rendering
bin/           pi-one-admin (graph repairs, `sessions`, `open`, `note`)
kinds/         bundled node kinds
docs/          architecture.md (this file), api-notes.md (pi and Beads findings)
test/          vitest suites and the TUI end-to-end harness (test/e2e)
nix/, flake.nix  pinned bd, the pi-one-admin package, a dev shell
```

## Data model

| Table | Purpose |
| --- | --- |
| `node` | One node = one pi session: `kind`, `parent_id`, `title`, unique `slug`, `cwd`, `session_file`, `model_class`, `status` (`active`/`archived`; `dormant` only in older graphs), summaries L0–L2 and `summary_at`, `merged_into`, `tokens`, timestamps. `private` marks private nodes. (`brief` is unused since the slim design.) |
| `edge` | `depends_on`, `shares`, `references` between nodes. The hierarchy lives only in `node.parent_id`, so there is one source for it. |
| `contract` | What a node shares with others (topics, level, direction, budget, privacy). Schema only. |
| `item` | `fact`, `decision`, `todo`, `preference`, `property` with `key`/`value` and `visibility` (`private`/`parent`/`global`). A property without value means *unknown*. Superseding sets `superseded_by`; items are never deleted. |
| `node_note` | Notes for a node (`node_id`) or the hub session (`node_id` NULL): `sender`, `text`, `delivered_at`. |
| `session_source` | Past sessions per node: imported pi and Claude Code sessions, sessions rotated out by a compaction or taken over by a merge. `adopted = 1` marks the live one. |
| `lifecycle_event` | Every session management action (`archive`, `restore`, `merge`, `compact`; `dormant` and `split` in older history) and every repair (`reparent`, `privacy`, `move_cwd`, `reassign`, `stale`) with reason, `auto` flag, undo data and `undone_at`. |
| `meta` | Small key/value state. |

`path_grant` is left from the older design and unused.

## Development

```sh
nix develop              # or bring your own node 24, ripgrep, bd 1.4.0, tmux (herdr for node sessions)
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
- **Org tasks:** replace Beads with org-mode task files (a separate skill repo), the hub keeps
  handing out tasks across projects.
- **Context broker:** detail levels, items and "unblocked" events forwarded to nodes as notes,
  embeddings.
- **Daemon** for laptop and server (remote access), Telegram, scheduled jobs, e-mail
  (Gmail API, IMAP/SMTP).
