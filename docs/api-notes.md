# API notes (Phase 1 spikes)

Verified on 2026-12-11 with:

| Component | Pinned version | Notes |
|---|---|---|
| pi (`@earendil-works/pi-coding-agent`) | 1.8.0 | peer dependency, host provides it |
| Node | 24.x (pi requires ≥ 22.19) | `node:sqlite` is used, no native modules |
| Beads (`bd`) | 1.4.0 | Dolt backend; 1.3.x → 1.4 is a one-way schema migration |
| clingo-wasm | 0.6.0 (clingo 5.8.1) | runs in a `worker_threads` worker |
| Obsidian Tasks | 8.7.0 (format reference) | Dataview field format |

Spike scripts live in `spikes/`. They use pi's faux provider, so they need no API key.

## pi

### 1. Open an existing node session / create one at a known path

- New: `SessionManager.create(cwd, undefined, { id })`. The file path is known at once (`getSessionFile()`), but the file is only written after the first message. The hub stores the path in `node.session_file` right after creation.
- Existing: `SessionManager.open(path)`. The reopened session keeps its file and message history.
- The default session dir (`~/.pi/agent/sessions/<encoded-cwd>/`) is used on purpose, so `pi -r` in the node's `cwd` and `SessionManager.list(cwd)` find node sessions.
- The session header stores `cwd`; nodes run in their own working directory.

Spike: `spikes/s1-sessions.ts`.

### 2. Can an `input` handler stop the hub model from running?

Yes. `pi.on("input", …)` returning `{ action: "handled" }` skips the agent entirely. Verified in the real TUI with a faux provider: zero provider calls for handled input (`spikes/s5-tui-ext.ts`).

Details that matter:
- Extension commands (`/focus`, …) run before `input`, so they keep working while a node has focus.
- Handled input is not echoed into the transcript. The hub's node-reply message therefore repeats the user's prompt.
- The handler must not await the whole node turn (it would block input handling). It starts the node turn and returns `handled` immediately.

### 3. Several `AgentSession`s in one process next to the TUI session

Works. Two node sessions prompted concurrently in one process both completed correctly (`s1-sessions.ts`). The hub still allows only one node turn at a time (requirement), via a mutex in `core/runtime`.

Shared state to keep separate per node session:
- `SettingsManager`: one per session (`SettingsManager.create(cwd, agentDir)`), since it depends on `cwd`.
- `ResourceLoader`: one per session (depends on `cwd`, and the hub extension must be filtered).
- `ModelRuntime`: one per hub process, shared by all nodes. `ctx.modelRegistry` wraps the host's runtime in a private field, so the hub creates its own with `ModelRuntime.create()` (same `auth.json` / `models.json`). Providers registered by other extensions are still available in node sessions, because those extensions load in the node session too.
- `AgentSession.dispose()` must be called for idle nodes; it removes listeners and extension contexts.

### 4. Load a node session without the hub extension, but with shared tools

`DefaultResourceLoader` options:
- `extensionsOverride: (base) => ({ ...base, extensions: base.extensions.filter(e => !isHub(e.path)) })` removes the hub extension.
- `extensionFactories: [nodeToolsExtension]` adds the shared tools (`remember`, `task_*`, `notes_search`) as an inline extension.
- Skills, prompt templates, context files and other extensions load normally.

Verified: the filtered file extension's tool is absent, the inline tool is present (`read,bash,edit,write,shared_tool`).

When the user opens a node session directly (`/open`, `pi -r`), pi loads the installed hub extension anyway. The extension then looks up its session file in the graph and runs in **node mode**: it registers only the shared tools and a `/hub` command to go back.

### 5. Streaming a foreign session into the TUI

Verified in the TUI:
- During the node turn, a widget (`ctx.ui.setWidget(key, (tui, theme) => component)`) shows the live stream; `tui.requestRender()` refreshes it.
- At the end, `pi.sendMessage({ customType: "hub-node-reply", display: true, details })` with `pi.registerMessageRenderer` adds a clearly labelled reply to the hub transcript. With the hub idle and no `triggerTurn`, no hub turn starts.
- Transcript entries are final once written; they cannot be updated live. That is why the live part is a widget.
- `ctx.ui.custom()` replaces the editor, so it is not suitable for a running conversation.
- Escape is handled by pi only for the hub's own run. While a node turn runs, the hub catches Escape with `ctx.ui.onTerminalInput` and aborts the node.

### 6. Token usage and context window of a node session

`session.getContextUsage()` → `{ tokens, contextWindow, percent }` (tokens can be `null` right after compaction). `session.getSessionStats().tokens` gives the cumulative input, output and cache counts. The hub stores `tokens` (context tokens) after each turn.

### 7. Resolving a model from provider + id

`modelRuntime.getModel(provider, id)` (or `ctx.modelRegistry.find(provider, id)` inside an extension). It returns `undefined` for unknown models; the hub then falls back to the current pi model and reports it. This covers built-in providers, `~/.pi/agent/models.json` providers and extension-registered providers.

## Beads

### 8. Dependency types, labels, JSON output, central database

- Release 1.4.0; repo moved to `github.com/gastownhall/beads`. Storage is embedded **Dolt** (SQLite/JSONL backends were removed; JSONL is an optional export).
- Central database outside any repo:
  `BEADS_DIR=~/.pi/hub/beads/.beads bd init --prefix hub --quiet --stealth --non-interactive`.
  Without `BEADS_DIR`, `bd init` in a non-git directory runs `git init` there, so the wrapper always sets `BEADS_DIR`.
- Dependency types: `blocks` (default), `parent-child`, `related`, `relates-to`, `discovered-from`, `supersedes`, `tracks`, `until`, `caused-by`, `validates` (plus internal ones). The hub maps `parent` → `--parent` on create (child ids look like `hub-abc.1`), `blocks` → `blocks`, `relates` → `related`.
- Labels: `bd label add|remove`, `-l a,b` on create; filters `--label`, `--label-any`.
- Fields used: `id, title, status, priority, issue_type, due_at, estimated_minutes, labels, metadata, parent, dependencies, close_reason, closed_at, updated_at`.
- JSON: `create --json` → object; `show/list/ready/close/update/reopen --json` → arrays; errors → `{"error": …}` on stdout with non-zero exit. `close --suggest-next` changes the shape, so the wrapper does not use it.
- Statuses: `open, in_progress, blocked, deferred, closed, pinned, hooked`. No tombstones.
- Time zone: `--due 2026-12-20` is parsed as local midnight and stored as UTC; the wrapper passes and reads dates as local dates.

### 9. What Beads enforces

| Rule | Beads | Wrapper |
|---|---|---|
| No cycles in `blocks` | yes (also through parent-child) | maps the error to rule `no-cycle` |
| No references to unknown ids | yes | maps the error to `known-ids` |
| Parent done only when children done | yes (`--force` overrides; wrapper never uses it) | maps to `children-first` |
| Blocked issue cannot be closed | yes (stricter than required) | maps to `blockers-first` |
| Deadline not before a blocker's deadline | **no** | checked by the wrapper |
| `ready` = open, no open blockers, not deferred | yes (`bd ready`) | uses `bd ready` |

`bd supersede` closes an issue even if it is blocked. The hub uses it only for rule-derived replacements.

### 10. Events / "became ready"

There is no "became ready" event. An opt-in mutation journal exists (`bd events tail`, `BD_EVENTS_JOURNAL=1`), but it records mutations only. The wrapper diffs `bd ready --json` before and after each write and emits `task_unblocked` events with the owner node (from the `node:<slug>` label).

Deleting: `bd delete --force` hard-deletes. The wrapper never calls it. "Superseded" is `bd close -r "superseded: …"` plus label `superseded` and metadata, or `bd supersede old --with new` when a successor exists.

## Markdown view

### 11. File watcher and ignoring our own writes

`fs.watch(dir)` on the directory, not on the file: editors (vim, Obsidian) save via rename, which breaks a file watch. Events are debounced (100–300 ms), then the file is read and its SHA-256 is compared with the hash of the last version the hub wrote. Equal hash → own write, ignored. Verified for in-place writes, atomic rename saves and write bursts (`spikes/s11-watch.ts`). Recursive watching is not needed, since the hub watches only its own view directories. Node's `fs.watch` uses inotify on Linux and FSEvents on macOS.

Obsidian Tasks constraints: ids allow only `[A-Za-z0-9_-]`, so `hub-abc.1` is written as `hub-abc_1` (Beads never uses `_`). Dates are `YYYY-MM-DD`; the done date field is `completion::`.

## clingo-wasm

### 12. Cautious, brave, optimization, timeout, abort

- `run(program, models, options)` → `ClingoResult | ClingoError`.
- Brave: `run(p, 0, ["--enum-mode=brave"])`; cautious: `["--enum-mode=cautious"]`. The **last** witness holds the consequences.
- Optimization: `run(p, 0, ["--opt-mode=optN"])` → `Result: "OPTIMUM FOUND"`, `Models.Optimal` = number of optimal models at the end of the witness list. With `models = 1`, optimality is not guaranteed.
- Errors: `{ Result: "ERROR", Error }` for syntax errors, unsafe variables and unknown options.
- `--time-limit` is accepted but **ignored**. Timeout and abort use `restart()`, which terminates the worker; the pending `run` resolves with `Error: "Aborted by restart()."`, and the next `run` starts a fresh worker (≈120 ms). `--solve-limit=<conflicts>` gives a deterministic budget (`Result: "UNKNOWN"`).
- Solving does not block the event loop. There is one worker per process, so the wrapper serializes runs.

Spike: `spikes/s12-clingo.mjs`.

## Privacy boundary (added after phase 1)

### 13. Replacing built-in tools in node sessions; context files

- `customTools` passed to `createAgentSession` with a built-in name (`read`, `bash`, …) replace the built-in; `getAllTools()` then reports them with source `sdk`. The built-in renderers are kept. Spike: `spikes/s13-override.ts`.
- The `create*ToolDefinition(cwd, { operations })` factories take pluggable file operations. `read`, `edit`, `write`, `ls` and `grep` pass the **resolved absolute path** (after `~`, `@` and unicode-space handling) to these operations, so a check there sees exactly what pi opens. `find` only uses custom operations when `glob` is supplied; pi-one checks its search folder with the same resolution instead. Tools resolve relative paths against `ctx.cwd` (the session cwd), not the factory `cwd`.
- `BashOperations.exec` must reject with `Error("aborted")` on abort and `Error("timeout:<seconds>")` on timeout, like pi's local backend. `timeout` is in seconds.
- `DefaultResourceLoader({ agentsFilesOverride })` receives `{ agentsFiles: {path, content}[] }`: pi-one drops context files outside the node's allowlist.
- pi 1.8 also registers a `powershell` built-in; the kind allowlist leaves it inactive.

### 14. bubblewrap on NixOS

`bwrap` 0.13 works unprivileged (user namespaces). Mounted read-only: `/nix`, `/etc`, `/usr`, `/bin`, `/lib*`, `/sys`, `/run/current-system`, `/run/systemd/resolve`; a tmpfs on `/run` hides `/run/user/<uid>` (keyring, D-Bus, ssh-agent). `--unshare-pid` with a fresh `/proc` hides other processes and their environments. `nix` works inside (daemon socket under `/nix`), as do git and HTTPS. A file is hidden by binding `/dev/null` over it. bwrap is started with an empty environment, so its absolute path is resolved first.

### 15. Session files of pi and Claude Code

- pi: `~/.pi/agent/sessions/<encoded cwd>/<timestamp>_<id>.jsonl`; first line `{"type":"session","cwd",…}`, then `message` entries (`user`/`assistant`/`toolResult`), `session_info` (name).
- Claude Code: `~/.claude/projects/<encoded cwd>/<session id>.jsonl`; lines of `type` `user`/`assistant` with `cwd`, `sessionId`, `message.content` (string or blocks), `isMeta`, `isSidechain`; `ai-title` lines carry a title. Subagent transcripts live in subfolders. User text contains `<system-reminder>` and slash-command wrappers, which the import strips.
