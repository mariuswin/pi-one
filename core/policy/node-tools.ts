/**
 * Which tools a node session gets. Four rules, applied in this order:
 *
 * 1. pi-one's own tools (pi's built-ins such as read/bash/edit, and the hub's shared tools such as
 *    remember, task_*, past_sessions) follow the kind's `tools:` allowlist.
 * 2. Tools of other pi packages (extensions in ~/.pi/agent, e.g. pi-web's web_search and read_url)
 *    are on by default; a kind narrows them with `extension_tools:` (`[]` = none).
 * 3. Tools nobody's nodes should have: `nodeDenyTools` in policy.json, plus what the hub process
 *    turns off for its nodes (the hub started with `--no-web` turns the web tools off in every node).
 * 4. Private nodes never get tools that send content off the machine: the web tools always (a
 *    search query leaves through SearXNG's upstream engines, read_url fetches remote pages), plus
 *    `privateDenyTools` from policy.json. This rule cannot be switched off.
 * 5. The inverse: tools that read private data (the user's mail) exist only in private nodes, which
 *    run on the trusted model. A non-private node loses them whatever its kind or policy says; this
 *    rule cannot be switched off either. (The hub has them; it does not go through this selection.)
 *
 * Note: tools of other packages run with the hub's rights, not inside the node's sandbox; a package
 * whose tools read files can read past the node's folder. Keep such packages out with
 * `extension_tools` or `nodeDenyTools`.
 */
import { matchesPattern } from "../runtime/kinds.ts";
import type { PolicyConfig } from "./access.ts";

/** Tools that send what the model writes to the internet (pi-web). Never in private nodes. */
export const WEB_TOOLS = ["web_search", "read_url"] as const;

/** Tools that read the user's private data (core/mail). Only in private nodes. */
export const PRIVATE_ONLY_TOOLS = ["mail_*"] as const;

export interface ToolOrigin {
	name: string;
	/** True for pi-one's own tools (pi built-ins and the hub's shared tools); false for other packages' tools. */
	own: boolean;
}

export interface NodeToolRules {
	/** The kind's `tools:` (pi-one's own tools); `*` when the kind is unknown. */
	kindTools: string[];
	/** The kind's `extension_tools:` (other packages' tools); `*` by default. */
	extensionTools: string[];
	private: boolean;
	policy: Pick<PolicyConfig, "nodeDenyTools" | "privateDenyTools">;
	/** Turned off for all nodes by the hub process (e.g. its --no-web flag). */
	hubDeny?: string[];
}

/**
 * What the hub process's own command line turns off for its nodes. Node sessions are created through
 * the SDK, so pi-web never sees the hub's `--no-web`; and pi scopes flags per extension, so the flag
 * can only be read from argv.
 */
export function hubFlagDenies(argv: readonly string[] = process.argv): string[] {
	return argv.includes("--no-web") ? [...WEB_TOOLS] : [];
}

export type DropReason = "kind" | "kind-extension" | "policy" | "hub" | "private" | "not-private";

export function selectNodeTools(tools: ToolOrigin[], r: NodeToolRules): { active: string[]; dropped: { name: string; reason: DropReason }[] } {
	const active: string[] = [];
	const dropped: { name: string; reason: DropReason }[] = [];
	const privateDeny = [...WEB_TOOLS, ...r.policy.privateDenyTools];
	for (const t of tools) {
		let reason: DropReason | undefined;
		if (r.private && matchesPattern(t.name, privateDeny)) reason = "private";
		else if (!r.private && matchesPattern(t.name, [...PRIVATE_ONLY_TOOLS])) reason = "not-private";
		else if (matchesPattern(t.name, r.policy.nodeDenyTools)) reason = "policy";
		else if (r.hubDeny && matchesPattern(t.name, r.hubDeny)) reason = "hub";
		else if (t.own ? !matchesPattern(t.name, r.kindTools) : !matchesPattern(t.name, r.extensionTools)) reason = t.own ? "kind" : "kind-extension";
		if (reason) dropped.push({ name: t.name, reason });
		else active.push(t.name);
	}
	return { active, dropped };
}
