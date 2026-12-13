---
name: delegate-to-claude-code
description: How to brief Claude Code through the claude_code tool (pi-one hub) and how to use its answer. Use before every claude_code call, and when the user asks you to have Claude Code (or "Claude", "the coding agent") build, fix, review or explain something in a project.
---

# Delegating to Claude Code

`claude_code` runs Claude Code headless in the folder of a node, in the node's sandbox. It sees
only that folder (plus what was granted to the node), knows nothing of this hub conversation, and
by default continues the node's latest Claude Code session.

It runs in the background: the call returns at once with a job id (`cc-N`) and whether the job
runs now or is queued behind the session's current job. Its final answer arrives later as a
message `[Claude Code result · cc-N · …]`. The user does not see Claude Code's work unless you
report it.

## When

- Substantial work in a code project: implement a feature, fix a bug, refactor, write tests,
  review a change, explain how something works across many files.
- Not for: quick questions you can answer from the hub map, work in private nodes (refused),
  anything that needs files outside the node's folder.

## Write the brief like a handover to a senior colleague

Claude Code starts cold. Put everything it needs into `prompt`:

1. **Goal**: one or two sentences on the outcome, and why it matters.
2. **Context**: what the user said (quote their words when precise wording matters), decisions
   already made, what was tried and ruled out, relevant files or commands if you know them.
3. **Scope and constraints**: what to change and what not to touch; project rules the user
   stated (test commands, style, "don't add dependencies", "ask before big redesigns").
4. **Done means**: how to verify (tests green, typecheck, a command that must work), and what to
   report back (summary of changes, files touched, open questions, anything it could not do).
   It must be checkable against something other than the brief itself: "confirm you copied what
   I wrote" is not verification.
5. **Git**: say explicitly whether it may commit or push. Default: commit nothing, push nothing.
6. **Facts and sources**: every external fact that will end up in the result (a standard's
   clause, a part number, a limit value) is either given as
   `read: <verbatim excerpt> — <URL, page or clause, date accessed>` or labelled `from memory`.
   Never ask for "plausible", "realistic" or "typical" references or values. A citation nobody
   opened must be declared an assumption in the artefact, not dressed as a real one.

Claude Code has web search and web fetch. When the work depends on external documents, say so
in the brief and let it research: it must report every URL it actually opened, with the excerpt
it relies on, and mark the rest `from memory`. You review those sources; you do not redo the
research. Only when a job reports that a source is unreachable for it (403, paywall,
JavaScript-only page) fetch that one yourself and hand over the excerpt; do not send another job
at the same source.

Pass the user's request through faithfully. Do not invent requirements, and do not drop ones the
user gave. If the request is ambiguous in a way that changes the result, ask the user before
delegating instead of letting Claude Code guess.

Never include secrets, and never include content from private nodes or private folders: Claude
Code is an external model.

## Options

- Default (`session` omitted or `"continue"`): the node's current Claude Code session. If a job is
  running there, the new one queues behind it and starts with its context. Use this for follow-ups
  and for work that builds on the previous job.
- `session: "new"` for an unrelated task: a fresh session that starts right away, in parallel with
  other jobs. A session id (first 8 characters) continues that particular session.
- `permission_mode: "plan"` when you only want an analysis or a plan without changes.
- `model`: leave empty unless the user asks; `haiku` for small mechanical jobs.
- Two jobs editing the same files at the same time get in each other's way: parallel sessions are
  for independent parts (another module, a review, a question).

## While it runs

- Tell the user in one line what you dispatched (job id, node, running or queued) and stay
  available. Do not wait, poll or promise a time; answer the user's next messages normally.
- More delegations are fine: each prompt the user gives for the project becomes its own job.
- `claude_jobs` lists jobs; `claude_jobs(abort: "cc-N")` stops a queued or running one when the
  user asks.

## After it answers

- A result message may arrive while you talk about something else; several may arrive together.
  Handle each: say which job it was.
- Read the answer critically. Check claims that matter (e.g. "tests pass") against what it
  reports running; if something is unclear, send a follow-up `claude_code` job in the same
  session instead of guessing.
- An open question in the result that says something is not ready (unverified, "confirm before
  showing", "not tested") blocks pushing and publishing until it is resolved.
- Before reporting, check one load-bearing claim yourself with a read-only command (diff stat,
  grep for the markers, the test log) rather than trusting the self-report.
- Report to the user in a few lines: what was done, what is verified, what is open, and any
  decision they need to make. Mention the job id.
- When the user and Claude Code start going back and forth on one piece of work, suggest that the
  user jump into that session (`M-m J` in Emacs) instead of relaying each round through you.
- Big or risky follow-ups (deleting data, pushing, publishing) go back to the user first.

## Example

```
claude_code(node: "pi-one", prompt: """
Goal: /tasks should show tasks of child nodes too, so a project node gives an overview.

Context: the user asked: "when I open /tasks on a parent I want to see the children's tasks as
well". Task trees are built in core/tasks/tools.ts (taskTree) and shown by extension/tasks.ts.
Nodes have parent_id; GraphStore.descendants() lists children.

Scope: only the /tasks command output; the task_list tool stays as it is.
Done means: `nix develop -c npm run check` passes; add a test for the nested output.
Report: changed files, an example of the new output, anything you were unsure about.
Git: do not commit.
""")
```
