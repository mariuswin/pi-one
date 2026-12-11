---
name: delegate-to-claude-code
description: How to brief Claude Code through the claude_code tool (pi-one hub) and how to use its answer. Use before every claude_code call, and when the user asks you to have Claude Code (or "Claude", "the coding agent") build, fix, review or explain something in a project.
---

# Delegating to Claude Code

`claude_code` runs Claude Code headless in the folder of a node, in the node's sandbox. It sees
only that folder (plus what was granted to the node), knows nothing of this hub conversation, and
by default continues the node's latest Claude Code session. Its final answer comes back to you;
the user does not see Claude Code's work unless you report it.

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
5. **Git**: say explicitly whether it may commit or push. Default: commit nothing, push nothing.

Pass the user's request through faithfully. Do not invent requirements, and do not drop ones the
user gave. If the request is ambiguous in a way that changes the result, ask the user before
delegating instead of letting Claude Code guess.

Never include secrets, and never include content from private nodes, private folders or notes
vaults: Claude Code is an external model.

## Options

- `new_session: true` for an unrelated task; otherwise continuing keeps useful context.
- `permission_mode: "plan"` when you only want an analysis or a plan without changes.
- `model`: leave empty unless the user asks; `haiku` for small mechanical jobs.

## After it answers

- Read the answer critically. Check claims that matter (e.g. "tests pass") against what it
  reports running; if something is unclear, send a follow-up `claude_code` call in the same
  session instead of guessing.
- Report to the user in a few lines: what was done, what is verified, what is open, and any
  decision they need to make. Mention the session id so the work can be continued.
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
