import { claudeProjectsDir, piSessionsDir } from "../core/import/sessions.ts";
import type { Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { execHc } from "../core/herdr.ts";
import { Hub } from "../core/hub.ts";
import type { NodeRow } from "../core/graph/types.ts";

/** Per-extension-instance state. One instance per pi session runtime. */
export class HubState {
	mode: "off" | "hub" | "node" = "off";
	hub: Hub | undefined;
	/** In node mode: the node this session belongs to. */
	self: NodeRow | undefined;
	ctx: ExtensionContext | undefined;
	timers: NodeJS.Timeout[] = [];
	/** Releases the single-hub lock, or the node lock of a node session. */
	releaseLock: (() => void) | undefined;
	/** Set in a private node's own session when its trusted model is not usable: input is refused. */
	blockInput: string | undefined;
	/** When the hub last looked for sessions started elsewhere (ms). */
	lastDiscover = 0;
	/** A private node's own session stays on this model (its private class). */
	pinnedModel: Model<any> | undefined;

	constructor(readonly pi: ExtensionAPI) {}

	open(ctx: ExtensionContext): Hub {
		this.ctx = ctx;
		this.hub = new Hub({
			modelRuntime: () => ModelRuntime.create(),
			fallbackModel: () => this.ctx?.model,
			discoverDirs: { pi: piSessionsDir(), claude: claudeProjectsDir() },
			herdr: execHc,
		});
		return this.hub;
	}

	async close(): Promise<void> {
		for (const t of this.timers) clearInterval(t);
		this.timers = [];
		const h = this.hub;
		this.hub = undefined;
		this.mode = "off";
		await h?.dispose();
		this.releaseLock?.();
		this.releaseLock = undefined;
	}
}
