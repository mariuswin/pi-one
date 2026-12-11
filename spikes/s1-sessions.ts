/**
 * Spike 1-4, 6, 7: node sessions via the SDK.
 * Run: HOME=$(mktemp -d) node spikes/s1-sessions.ts
 * Uses the faux provider, so no network or API key is needed.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionAPI,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";

const root = join(tmpdir(), `pi-one-spike-${process.pid}`);
const agentDir = join(root, "agent");
const cwd = join(root, "repo");
mkdirSync(cwd, { recursive: true });
mkdirSync(agentDir, { recursive: true });

const faux = fauxProvider({ provider: "faux", models: [{ id: "m1", contextWindow: 100_000 }, { id: "m2" }] });
const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, allowModelNetwork: false });
modelRuntime.registerNativeProvider(faux.provider);
await modelRuntime.setRuntimeApiKey("faux", "dummy");

// Q7: resolve provider + id
const resolved = modelRuntime.getModel("faux", "m2");
console.log("Q7 resolve faux/m2:", resolved?.id, "missing:", modelRuntime.getModel("faux", "nope"));

// Q4: a file extension that must be filtered out, plus an inline extension with a shared tool
const fakeHub = join(root, "hub-ext.ts");
const { writeFileSync } = await import("node:fs");
writeFileSync(fakeHub, `export default function (pi) { pi.registerTool({ name: "hub_only", label: "x", description: "x", parameters: { type: "object", properties: {} }, async execute() { return { content: [], details: {} }; } }); }`);

let inputSeen = 0;
const nodeTools = (pi: ExtensionAPI) => {
	pi.registerTool({
		name: "shared_tool",
		label: "Shared",
		description: "shared",
		parameters: { type: "object", properties: {} } as never,
		async execute() {
			return { content: [{ type: "text", text: "ok" }], details: {} };
		},
	});
	pi.on("input", async (e) => {
		inputSeen++;
		if (e.text === "intercept me") return { action: "handled" };
		return { action: "continue" };
	});
};

async function makeSession(sm: SessionManager) {
	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false } });
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		additionalExtensionPaths: [fakeHub],
		extensionFactories: [nodeTools],
		extensionsOverride: (base) => ({
			...base,
			extensions: base.extensions.filter((e) => !e.path.includes("hub-ext")),
		}),
	});
	await resourceLoader.reload();
	return createAgentSession({ cwd, agentDir, modelRuntime, model: faux.getModel("m1"), settingsManager, resourceLoader, sessionManager: sm });
}

// Q1: new session, path known up front?
const sm = SessionManager.create(cwd, undefined, { id: "node-test-1" });
const file = sm.getSessionFile()!;
console.log("Q1 file before prompt:", file, "exists:", existsSync(file));
const { session } = await makeSession(sm);
console.log("Q4 tools:", session.getActiveToolNames().join(","));

let deltas = 0;
session.subscribe((ev) => {
	if (ev.type === "message_update" && ev.assistantMessageEvent.type === "text_delta") deltas++;
});
faux.setResponses([fauxAssistantMessage("hello from node")]);
await session.prompt("hi");
console.log("Q5 text deltas streamed:", deltas, "last:", session.getLastAssistantText());
console.log("Q1 exists after prompt:", existsSync(file));
console.log("Q6 context usage:", JSON.stringify(session.getContextUsage()), "stats tokens:", JSON.stringify(session.getSessionStats().tokens));

// Q2: input handled -> no turn
const callsBefore = faux.state.callCount;
await session.prompt("intercept me");
console.log("Q2 input handled, provider calls delta:", faux.state.callCount - callsBefore, "inputSeen:", inputSeen);

// Q3: second session concurrently in the same process
const sm2 = SessionManager.create(cwd, undefined, { id: "node-test-2" });
const { session: s2 } = await makeSession(sm2);
faux.setResponses([fauxAssistantMessage("from A"), fauxAssistantMessage("from B")]);
await Promise.all([session.prompt("a"), s2.prompt("b")]);
console.log("Q3 concurrent:", session.getLastAssistantText(), "|", s2.getLastAssistantText());

// abort
faux.setResponses([
	async (_c, opts) => {
		await new Promise((r) => setTimeout(r, 300));
		if (opts?.signal?.aborted) return fauxAssistantMessage("", { stopReason: "aborted" });
		return fauxAssistantMessage("late");
	},
]);
const p = session.prompt("slow");
setTimeout(() => void session.abort(), 50);
await p;
console.log("abort ok, idle:", !session.isStreaming);

session.dispose();
s2.dispose();

// Q1: reopen existing
const { session: reopened } = await makeSession(SessionManager.open(file));
console.log("Q1 reopened messages:", reopened.messages.length, "file same:", reopened.sessionFile === file);
console.log("Q1 listed by SessionManager.list:", (await SessionManager.list(cwd, undefined)).map((s) => s.id).join(","));
reopened.dispose();
console.log("header:", readFileSync(file, "utf8").split("\n")[0]);
