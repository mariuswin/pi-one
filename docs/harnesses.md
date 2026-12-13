# Harnesses: coding agents the hub delegates to

The hub hands substantial work in a node's folder to a **harness**, a coding agent that runs
headless in the background. Today that is Claude Code; the `Harness` interface below is the seam
for adding another agent in code. The job system (`core/harness/jobs.ts`):
- background jobs, so the hub stays free;
- lanes, one per session: jobs of a lane run one after another and keep its context; lanes run in
  parallel;
- the parallel limit;
- the node's sandbox;
- results that come back into the hub conversation;
- the live job list in the GUI.

To work in a job's session yourself, open it as a normal Claude Code session in the node's
folder: `pi-one-admin sessions` lists them (in Emacs: `M-m J`).

Claude Code is the harness `claude` (`core/harness/claude.ts`). `loadHarnesses()` in
`core/harness/registry.ts` lists the harnesses the hub uses; a new agent is one more `Harness`
there. (A generic, JSON-configured CLI harness existed until the "Deslop 2" commit; it is in the
git history if a second agent is ever needed.)

## Interface

```ts
interface Harness {
  id: string;              // "claude"; also the session tool name in the graph
  label: string;           // "Claude Code"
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

## Hub and GUI

- **`claude_code`** sends a brief to Claude Code in a node's folder (`node`, `prompt`,
  `session`, `new`). **`claude_jobs`** lists and aborts jobs. Results come back as
  `[Claude Code result · <job> …]` messages.
- **GUI commands:** `/claude <slug> [--new | --session <id>] <brief>` and `/claude-abort <job>`.
- **Clicking a job row** opens that job's conversation: in the job list above a composer, on the
  delegation chip in the hub chat, and on its result card. It opens the node's **Agents** tab
  with the job's harness and session selected. The tab shows the session's transcript, the
  running job's live activity, and a composer that continues the session. A job is clickable once Claude Code has written its session file.
