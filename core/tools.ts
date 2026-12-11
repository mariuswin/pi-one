import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { ItemKind, NodeRow, Visibility } from "./graph/types.ts";
import type { Hub } from "./hub.ts";

export function ok(text: string, details: unknown = {}): AgentToolResult<unknown> {
	return { content: [{ type: "text", text }], details };
}

/** A tool error the model sees as a failed call with a clear message. */
export class ToolRuleError extends Error {
	constructor(
		readonly rule: string,
		message: string,
	) {
		super(`Rejected (rule ${rule}): ${message}`);
	}
}

/**
 * Resolves the node a tool call acts for. Inside a node session the owner is fixed;
 * in the hub the model must name the node with the `node` argument.
 */
/**
 * Slugs a node may address with tools: itself and its descendants. undefined = the hub (all nodes).
 * Keeps a node from reading or writing other areas, e.g. a coding node on an external model
 * reading the tasks of a private node.
 */
export function scopeOf(hub: Hub, owner: NodeRow | undefined): Set<string> | undefined {
	if (!owner) return undefined;
	return new Set([owner.slug, ...hub.graph.descendants(owner.id).map((n) => n.slug)]);
}

export function assertInScope(hub: Hub, owner: NodeRow | undefined, slug: string | undefined): void {
	const scope = scopeOf(hub, owner);
	if (scope && slug && !scope.has(slug)) {
		throw new ToolRuleError("node-scope", `Node "${owner!.slug}" may only use its own items and tasks and those of its child nodes, not "${slug}". Ask the user to do it from the hub.`);
	}
}

export function ownerOf(hub: Hub, owner: NodeRow | undefined, slug: string | undefined): NodeRow {
	if (slug) {
		assertInScope(hub, owner, slug);
		return hub.graph.requireSlug(slug);
	}
	if (owner) return owner;
	throw new ToolRuleError("node-required", "In the hub, pass `node` (a node slug) to say which node this belongs to.");
}

const nodeParam = Type.Optional(Type.String({ description: "Node slug. Required in the hub, defaults to the current node inside a node." }));

export function rememberTool(hub: Hub, owner: NodeRow | undefined): ToolDefinition {
	return {
		name: "remember",
		label: "Remember",
		description:
			"Store a durable item for this node: a fact, decision, todo, preference, or property (key/value). " +
			"A property with no value means 'unknown'; the rule engine then considers all declared values. " +
			"Never store secrets or credentials.",
		promptSnippet: "Store durable facts, decisions, preferences and properties for the current node",
		promptGuidelines: [
			"Use remember for decisions and facts that should survive this conversation, not for transient chatter.",
			"Use remember with kind=property and a key to set a rule-relevant property; omit value if it is still unknown.",
		],
		parameters: Type.Object({
			kind: StringEnum(["fact", "decision", "todo", "preference", "property"] as const),
			text: Type.String({ description: "The item in one or two sentences." }),
			visibility: Type.Optional(StringEnum(["private", "parent", "global"] as const, { description: "Default: private" })),
			key: Type.Optional(Type.String({ description: "Key for decisions and properties, e.g. 'pl.f'." })),
			value: Type.Optional(Type.String({ description: "Value for properties; omit when unknown." })),
			node: nodeParam,
		}),
		async execute(_id, params) {
			const p = params as { kind: ItemKind; text: string; visibility?: Visibility; key?: string; value?: string; node?: string };
			const node = ownerOf(hub, owner, p.node);
			if (p.kind === "property" && !p.key) throw new ToolRuleError("property-key", "A property needs a key.");
			if (looksLikeSecret(`${p.text} ${p.value ?? ""}`)) {
				throw new ToolRuleError("no-secrets", "This looks like a secret or credential. Items must not contain secrets.");
			}
			const item = hub.graph.addItem({ nodeId: node.id, kind: p.kind, text: p.text, key: p.key, value: p.value ?? null, visibility: p.visibility });
			await hub.onItemChanged(node, item);
			return ok(`Stored ${item.kind} ${item.id} on ${node.slug}${item.key ? ` (${item.key}=${item.value ?? "unknown"})` : ""}.`, { item });
		},
	};
}

/** Heuristic guard against storing obvious credentials. */
export function looksLikeSecret(text: string): boolean {
	return (
		/\b(sk|pk|rk|ghp|gho|xox[abp]|AKIA)[-_A-Za-z0-9]{12,}/.test(text) ||
		/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text) ||
		/\b(password|passwort|api[_-]?key|secret|token)\s*[:=]\s*\S{6,}/i.test(text)
	);
}

/** Phase 2 interfaces. Present so nodes and prompts can refer to them; they do not act yet. */
export interface AskNodeRequest {
	node: string;
	question: string;
	level?: "L0" | "L1" | "L2" | "items";
}
export interface HandoffRequest {
	to: string;
	summary: string;
	tasks?: string[];
}

export function phase2Stubs(): ToolDefinition[] {
	const stub = (name: string, label: string, description: string, parameters: ToolDefinition["parameters"]): ToolDefinition => ({
		name,
		label,
		description: `${description} (Not available yet: planned for phase 2.)`,
		parameters,
		defaultActive: false,
		async execute() {
			throw new Error(`${name} is planned for phase 2 and not implemented yet.`);
		},
	} as ToolDefinition);
	return [
		stub("ask_node", "Ask node", "Ask another node a question and get an answer at a chosen detail level.",
			Type.Object({ node: Type.String(), question: Type.String(), level: Type.Optional(StringEnum(["L0", "L1", "L2", "items"] as const)) })),
		stub("handoff", "Handoff", "Hand work over to another node with a summary and tasks.",
			Type.Object({ to: Type.String(), summary: Type.String(), tasks: Type.Optional(Type.Array(Type.String())) })),
	];
}
