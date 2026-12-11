import type { GraphStore } from "../graph/store.ts";
import type { NodeRow } from "../graph/types.ts";
import type { Task } from "../tasks/types.ts";
import { q } from "./terms.ts";

export interface NodeFacts {
	program: string;
	/** Property state used for explanations: key -> value (null = unknown). */
	properties: Record<string, string | null>;
}

/** Normalizes property keys and values to the lowercase form used in domains. */
export const norm = (s: string) => s.trim().toLowerCase();

/**
 * Builds facts.lp for one node: the node and its ancestors, properties (own ones override
 * inherited ones), valid decisions, and the node's tasks.
 */
export function nodeFacts(graph: GraphStore, node: NodeRow, tasks: Task[], today = new Date()): NodeFacts {
	const lines: string[] = [`% facts for node ${node.slug}`, `node(${q(node.slug)}, ${q(node.kind)}).`];
	const path = graph.path(node.id);
	for (let i = 1; i < path.length; i++) lines.push(`parent(${q(path[i]!.slug)}, ${q(path[i - 1]!.slug)}).`);

	const properties: Record<string, string | null> = {};
	// Walk from the root down so that nearer nodes override.
	for (const n of path) {
		for (const it of graph.listItems({ nodeIds: [n.id], kind: "property" })) {
			if (it.key) properties[norm(it.key)] = it.value === null ? null : norm(it.value);
		}
	}
	for (const [k, v] of Object.entries(properties)) {
		lines.push(v === null ? `unknown(${q(node.slug)}, ${q(k)}).` : `given(${q(node.slug)}, ${q(k)}, ${q(v)}).`);
	}
	for (const it of graph.listItems({ nodeIds: [node.id], kind: "decision" })) {
		if (it.key) lines.push(`decision(${q(node.slug)}, ${q(norm(it.key))}, ${q(it.value ?? it.text)}, ${q(it.id)}).`);
	}
	for (const t of tasks) {
		lines.push(`task(${q(t.id)}, ${q(node.slug)}, ${q(t.superseded ? "superseded" : t.status)}).`);
		if (t.due) lines.push(`task_due(${q(t.id)}, ${q(t.due)}).`);
		const key = t.metadata.rule_key;
		if (typeof key === "string") lines.push(`derived(${q(t.id)}, ${q(key)}).`);
	}
	lines.push(`today(${q(today.toISOString().slice(0, 10))}).`);
	return { program: lines.join("\n"), properties };
}
