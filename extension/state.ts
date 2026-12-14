import { claudeProjectsDir, piSessionsDir } from "../core/import/sessions.ts";
import type { Model } from "@earendil-works/pi-ai";
import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { ResultInbox } from "../core/claude/jobs.ts";
import { Hub } from "../core/hub.ts";
import type { NodeRow } from "../core/graph/types.ts";
import { logEvent } from "../core/log.ts";
import { hubFlagDenies } from "../core/policy/node-tools.ts";

export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGE_REAL = safeReal(PACKAGE_ROOT);

function safeReal(p: string): string {
	try {
		return realpathSync(p);
	} catch {
		return p;
	}
}

/** True for any extension file that belongs to this package. */
export function isHubExtension(path: string): boolean {
	const real = safeReal(path);
	return real.startsWith(`${PACKAGE_REAL}/`) || path.startsWith(`${PACKAGE_ROOT}/`);
}

export const FOCUS_ENTRY = "pi-one-focus";

/** Per-extension-instance state. One instance per pi session runtime. */
export class HubState {
	mode: "off" | "hub" | "node" = "off";
	hub: Hub | undefined;
	/** In node mode: the node this session belongs to. */
	self: NodeRow | undefined;
	focusId: string | undefined;
	ctx: ExtensionContext | undefined;
	timers: NodeJS.Timeout[] = [];
	/** Hands finished Claude Code jobs of the hub back to the hub conversation. */
	inbox: ResultInbox | undefined;
	/** A hub run (agent_start … agent_settled) is in progress. */
	streaming = false;
	/** Releases the single-hub lock. */
	releaseLock: (() => void) | undefined;
	/** Set in a private node's own session when its trusted model is not usable: input is refused. */
	blockInput: string | undefined;
	/** When the hub last looked for sessions started elsewhere (ms). */
	lastDiscover = 0;
	/** A private node's own session stays on this model (its private class). */
	pinnedModel: Model<any> | undefined;

	constructor(readonly pi: ExtensionAPI) {}

	open(ctx: ExtensionContext, withRuntime: boolean): Hub {
		this.ctx = ctx;
		this.hub = new Hub({
			withRuntime,
			isHubExtension,
			hubDenyTools: () => hubFlagDenies(),
			modelRuntime: () => ModelRuntime.create(),
			fallbackModel: () => this.ctx?.model,
			discoverDirs: { pi: piSessionsDir(), claude: claudeProjectsDir() },
		});
		return this.hub;
	}

	get focus(): NodeRow | undefined {
		return this.focusId ? this.hub?.graph.getNode(this.focusId) : undefined;
	}

	setFocus(node: NodeRow | undefined, source: string): void {
		const from = this.focus?.slug ?? null;
		this.focusId = node?.id;
		this.pi.appendEntry(FOCUS_ENTRY, { nodeId: node?.id ?? null, slug: node?.slug ?? null });
		logEvent("routing", { action: "focus", from, to: node?.slug ?? null, source });
	}

	async close(): Promise<void> {
		for (const t of this.timers) clearInterval(t);
		this.timers = [];
		const h = this.hub;
		this.hub = undefined;
		this.mode = "off";
		this.inbox?.dispose();
		this.inbox = undefined;
		await h?.dispose();
		this.releaseLock?.();
		this.releaseLock = undefined;
	}
}
