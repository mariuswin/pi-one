# Harnesses: coding agents the hub delegates to

The hub hands substantial work in a node's folder to a **harness**, a coding agent that runs
headless in the background: Claude Code, Codex, or any CLI agent you configure. All harnesses
share one job system (`core/harness/jobs.ts`):
- background jobs, so the hub stays free;
- lanes, one per session: jobs of a lane run one after another and keep its context; lanes run in
  parallel;
- the parallel limit;
- the node's sandbox;
- results that come back into the hub conversation;
- the live job list in the GUI.

Claude Code is the built-in harness `claude`. Others come from `~/.pi/hub/harnesses.json`.

## Interface

```ts
interface Harness {
  id: string;              // "claude", "codex"; also the session tool name in the graph
  label: string;           // "Claude Code", "Codex"
  jobPrefix: string;       // job ids: cc-1, cx-2 …
  external: boolean;       // an external model: refused for private nodes
  canResume: boolean;      // jobs can continue a session (lanes); else every job is a new session
  available(): string | undefined;                         // why it cannot run (binary missing)
  run(o: HarnessRunOptions): Promise<HarnessRunResult>;    // launch, stream events, collect the result
  transcriptFile(job): string | undefined;                 // where the session's conversation is
  readTranscript(path): TranscriptLine[];                  // its conversation, for the GUI
}
```

- **`run`** gets the prompt, the folder, the node's access policy (sandbox), the session to resume,
  a model and an abort signal. It reports events (`init` with the session id, `text`, `tool`,
  `tool_start`, `tool_done`, `activity`) and resolves with the final text, the session id, error,
  cost and tool names.
- **Jobs are listed** by `HarnessJobs.snapshot()`, as before. Each `JobInfo` now also carries
  `harness`, `harnessLabel` and `transcript`: the path of the session's conversation, once there
  is one.
- **Sessions resume per lane.** A lane remembers the harness's session id; the next job of the lane
  passes it to `run` as `resume`. The session is registered under the node, like a Claude Code
  session: `session_sources.tool` is the harness id. So it shows in the node view, and the next
  job can continue it.

## Configuration: `~/.pi/hub/harnesses.json`

```json
{
  "harnesses": {
    "codex": {
      "label": "Codex",
      "command": ["codex", "exec", "--json", "--skip-git-repo-check", "{prompt}"],
      "resumeCommand": ["codex", "exec", "resume", "--json", "--skip-git-repo-check", "{session}", "{prompt}"],
      "modelArgs": ["--model", "{model}"],
      "stateDirs": ["~/.codex"],
      "external": true,
      "output": {
        "format": "jsonl",
        "session": [{ "match": { "type": "thread.started" }, "path": "thread_id" }],
        "text": [{ "match": { "type": "item.completed", "item.type": "agent_message" }, "path": "item.text" }],
        "tool": [{ "match": { "type": "item.started", "item.type": "command_execution" }, "name": "shell", "detail": "item.command" }],
        "error": [{ "match": { "type": "turn.failed" }, "path": "error.message" }]
      },
      "transcript": "record"
    }
  }
}
```

| Field | Meaning |
|---|---|
| `label` | Name in the GUI and in result messages. Default: the id. |
| `command` | argv of a new session. No shell: each element is one argument. Placeholders: `{prompt}`, `{cwd}`, `{model}`. |
| `resumeCommand` | argv that continues a session (`{session}` is its id). Without it the harness cannot resume: every job is a new session. |
| `modelArgs` | Appended when a job names a model. |
| `jobPrefix` | Job id prefix. Default: the first two letters of the id. |
| `stateDirs` | The agent's own state (login, sessions), writable inside the node's sandbox. `~` is expanded. |
| `external` | `true` (default): an external model, never used for private nodes. `false` for a local model. |
| `env` | Extra environment variables. Values may be `$NAME` references. |
| `output.format` | `jsonl`: one JSON event per stdout line, read with the rules below. `text`: all of stdout is the answer. |
| `output.session` / `text` / `tool` / `error` | `jsonl` rules. A rule applies when every `match` entry equals the event's value at that dotted path. `path` is where the value is. Tool rules take a `name` (literal) or a `namePath`, plus an optional `detail` path. The last `text` is the answer. |
| `output.sessionPattern` | `text` format: a regex with one group that finds the session id in stdout or stderr. |
| `transcript` | `"record"` (default): pi-one writes the conversation itself (prompts and answers, `~/.pi/hub/harness-sessions/<id>/`). `"none"`: no transcript, so job rows are not clickable. Or an object that reads the agent's own session files: `{ "dir": "~/.codex/sessions", "name": "*{session}.jsonl", "lines": [{ "match": {…}, "role": "user", "path": "…" }] }`. |

The Codex example above follows `codex exec --json` (codex-cli 0.171): the event names and the
`resume` subcommand. Check them against the version you run: CLI agents change their event
formats.

A failing harness (exit code ≠ 0) is a failed job with the last lines of stderr. The process runs
in the node's sandbox (bubblewrap), like Claude Code, with `stateDirs` writable.

## Hub and GUI

- **`claude_code`** stays as it was. **`delegate`** sends a brief to any configured harness
  (`harness`, `node`, `prompt`, `session`). **`claude_jobs`** lists and aborts the jobs of every
  harness. Results come back as `[<Label> result · <job> …]` messages.
- **GUI commands:** `/claude` is unchanged. `/delegate <harness> <slug> [--new | --session <id>] [--worktree] <brief>` is the
  same for any harness, and `/claude-abort` aborts any job.
- **Clicking a job row** opens that job's conversation: in the job list above a composer, on the
  delegation chip in the hub chat, and on its result card. It opens the node's **Agents** tab
  with the job's harness and session selected. The tab shows the session's transcript, the
  running job's live activity, and a composer that continues the session. A job without a
  transcript (`"transcript": "none"`, or before Claude Code has written its session file) is not
  clickable.

## Worktrees

A lane can run in its own git worktree, so parallel jobs on one node never write over each
other's files (`core/harness/worktree.ts`).

- **Asking for one:** `worktree: true` on `claude_code` or `delegate`, `--worktree` on `/claude`
  and `/delegate`, or "own worktree" in the Agents tab when starting a new session. It always
  starts a new session.
- **Where:** `git worktree add -b pi-one/<node>/<job>-<time>` from the repository's committed
  `HEAD`, checked out under `~/.pi/hub/worktrees/<node>/<job>-<time>`, with a JSON file beside it
  (repository, branch, base commit). When the node's folder is a sub-folder of its repository,
  the agent works in the same sub-folder of the worktree. Uncommitted changes in the node's
  folder are not in the worktree; the acknowledgement says so.
- **Sandbox:** the job sees the worktree read-write instead of the node's folder (which it does
  not see at all), plus the repository's git directory, so it can commit to its branch. The
  hub's own git calls run with hooks switched off.
- **Sessions:** a worktree session keeps its worktree. It is continued by its session id (the job
  then runs in the same worktree); `"continue"` stays in the node's own folder and never enters
  a worktree. A node-folder session cannot be moved into a worktree.
- **Results:** the result message names the worktree, the commits on its branch and the
  uncommitted files, and how to merge (`git merge <branch>` in the repository). Merging is left
  to the user, or to the hub when asked.
- **Cleanup:** `claude_jobs(worktrees: true)` lists the worktrees (also from earlier hub runs);
  `claude_jobs(remove_worktree: <name, branch or job id>)` removes one. Uncommitted changes need
  `force`. The branch is deleted only when it has no commits; otherwise it stays for merging.
  A worktree with a running job cannot be removed.
- **GUI:** jobs in a worktree show a "⑂ worktree" badge, and worktree sessions are marked in the
  Agents tab's session list.
