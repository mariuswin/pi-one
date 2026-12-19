# API notes (Phase 1 spikes)

Verified on 2026-12-11 with:

| Component | Pinned version | Notes |
|---|---|---|
| pi (`@earendil-works/pi-coding-agent`) | 1.8.0 | peer dependency, host provides it |
| Node | 24.x (pi requires ≥ 22.19) | `node:sqlite` is used, no native modules |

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
- `extensionFactories: [nodeToolsExtension]` adds the shared tools (`remember`, `task_*`, `past_sessions`) as an inline extension.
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
