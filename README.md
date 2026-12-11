# pi-one

**One agent knows all your rules, all your software, all your projects and notes.**
That creates synergies that separate tools don't have:

- **An insight from one project reaches every project and task that depends on it.**
- **Code, rules, planning and notes live in the same graph.**
- **Learned skills, rules and tools are available to every node.**
- **You open a single session, and the context of each area still stays cleanly separated.**

pi-one is a [pi](https://github.com/earendil-works/pi) package. You open one pi session, the
**hub**. Below it lives a graph of ordinary pi sessions, the **nodes**: one per repository, project,
area or notes vault. Each node keeps its own context and tools; the hub keeps a one-line map of all
of them, your tasks and your notes.

## Install

Linux (macOS works without the shell sandbox), Node ≥ 22.19, pi 1.8.0:

```sh
pi install git:github.com/mariuswin/pi-one
```

Optional: [Beads](https://github.com/gastownhall/beads) `bd` 1.4.0 for tasks
(`npm install -g @beads/bd@1.4.0`, `brew install beads`, or on Nix
`nix profile install github:mariuswin/pi-one#bd`), `bubblewrap` for the shell sandbox, and `ripgrep`.

## Start

Run `pi`. On the first start the hub asks two things:

1. **Which folders are private** (pre-selected: Documents, Pictures, Downloads …).
2. **Whether to import your existing pi and Claude Code sessions.** Each project folder becomes a
   node; the newest pi session of a folder continues in it, older sessions stay readable for that
   node. Session files are never changed.

Then talk. The hub knows all nodes, ready tasks and vaults, and acts on its own: it asks a node,
hands the conversation to a node, creates a node for new work, or delegates bigger coding jobs to
**Claude Code** (headless, in the project's folder and sandbox, continuing that project's Claude Code
session; a bundled skill tells the hub how to brief it). `/hub` always brings you back, `/graph`
shows the tree.

## Security

pi-one assumes your hub runs on a model you trust and that nodes may run on external models
(configured in `~/.pi/hub/models.json`, with a `private` class for the trusted one). Private folders,
notes vaults, hidden files of your home folder (`.ssh`, `.config`, …) and secret files (`.env`,
keys) are never readable for nodes on external models; private nodes run only on the private
model. Nodes write only inside their own folder and ask you before writing anywhere else. Their
shell, and Claude Code when the hub delegates to it, run in a bubblewrap sandbox that sees only the
node's folder and has no API keys in its environment. Every node turn is logged with the model it used. Nodes still have network access, so
whatever a node may read can leave the machine through its model. Details:
[docs/architecture.md](docs/architecture.md#privacy-and-security).

## Models

`~/.pi/hub/models.json` maps classes to any model pi knows:

```json
{
  "strong":  { "provider": "anthropic", "model": "claude-opus-5-5" },
  "medium":  { "provider": "openai", "model": "gpt-5" },
  "cheap":   { "provider": "openrouter", "model": "google/gemini-2.5-flash" },
  "private": { "provider": "my-tee-provider", "model": "some-tee-model" }
}
```

Without it, everything uses the model selected in pi.

## More

- [docs/architecture.md](docs/architecture.md): all commands and tools, tasks with Beads and the
  Markdown view, rule packs and `/plan week`, notes vaults, privacy details, files, data model,
  development.
- [docs/rule-packs.md](docs/rule-packs.md): writing rule packs for the clingo engine.
- [docs/api-notes.md](docs/api-notes.md): what we learned about pi, Beads and clingo.

## Roadmap

- **Next:** a `with_secret` tool (keys from your keystore go straight into a command, the model
  only sees names) and GitHub tools on top of it; Claude Code sessions as focusable nodes.
- **Later:** a GUI for opening node sessions and reading and editing their Markdown files, a
  daemon for laptop and server, Telegram, e-mail, scheduled jobs, rebalancing of the graph and
  self-extension.

## License

MIT
