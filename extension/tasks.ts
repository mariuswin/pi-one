import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { BdMissingError } from "../core/tasks/bd.ts";
import { formatTask, taskTree } from "../core/tasks/tools.ts";
import { showView } from "./render.ts";
import type { HubState } from "./state.ts";

export function registerTaskCommands(pi: ExtensionAPI, st: HubState, slugCompletions: (prefix: string) => unknown): void {
	pi.registerCommand("tasks", {
		description: "Show the task tree of a node (default: the focused node; --all includes closed)",
		getArgumentCompletions: slugCompletions as never,
		handler: async (args, ctx) => {
			if (!st.hub) return;
			const all = args.includes("--all");
			const slug = args.replace("--all", "").trim() || st.focus?.slug || st.self?.slug;
			try {
				const svc = await st.hub.tasks();
				if (slug) {
					st.hub.graph.requireSlug(slug);
					showView(pi, `Tasks · ${slug}`, taskTree(await svc.list({ owner: slug, all })));
				} else {
					const tasks = await svc.list({ all });
					const owners = [...new Set(tasks.map((t) => t.owner ?? "(no node)"))].sort();
					const lines = owners.flatMap((o) => [`${o}:`, ...taskTree(tasks.filter((t) => (t.owner ?? "(no node)") === o)).map((l) => `  ${l}`)]);
					showView(pi, "Tasks · all nodes", lines);
				}
			} catch (e) {
				ctx.ui.notify((e as Error).message, e instanceof BdMissingError ? "warning" : "error");
			}
		},
	});

	pi.registerCommand("ready", {
		description: "Show all ready tasks (open, no open blockers), grouped by node",
		handler: async (_args, ctx) => {
			if (!st.hub) return;
			try {
				const ready = await (await st.hub.tasks()).ready();
				const owners = [...new Set(ready.map((t) => t.owner ?? "(no node)"))].sort();
				showView(pi, `Ready · ${ready.length}`, owners.flatMap((o) => [`${o}:`, ...ready.filter((t) => (t.owner ?? "(no node)") === o).map((t) => `  ${formatTask(t)}`)]));
			} catch (e) {
				ctx.ui.notify((e as Error).message, e instanceof BdMissingError ? "warning" : "error");
			}
		},
	});
}

/** Hub-mode listeners: cross-node "became ready" notifications. */
export function attachTaskEvents(pi: ExtensionAPI, st: HubState, refresh: () => Promise<void>): void {
	const hub = st.hub!;
	hub.events.on("task_unblocked", ({ task, byTask, byNode }) => {
		const cross = byNode && task.owner && byNode !== task.owner;
		const text = `${task.id} "${task.title}"${task.owner ? ` (${task.owner})` : ""} is ready now${cross ? `, unblocked by ${byTask} in ${byNode}` : ` (after ${byTask})`}.`;
		st.ctx?.ui.notify(text, "info");
		if (cross) showView(pi, "Task ready", [text, task.owner ? `/focus ${task.owner} to work on it.` : ""].filter(Boolean));
	});
	hub.events.on("tasks_changed", ({ node }) => {
		void refresh();
		if (node) void hub.views.regenerate(node);
	});
	hub.views.onNotice = (slug, notices, applied) => {
		if (applied.length) st.ctx?.ui.notify(`Applied from ${slug}.md: ${applied.join("; ")}`, "info");
		if (notices.length) showView(pi, `Not applied from ${slug}.md`, [...notices, "The file was restored from Beads; see the notice block at its top."]);
	};
	// Pick up edits made while pi was not running, then watch. Skipped silently without bd.
	void hub.tasks().then(() => hub.views.start(), () => undefined);
}
