// Spike 13: do customTools with built-in names replace the built-ins? What does agentsFilesOverride get?
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession, createBashToolDefinition, createReadToolDefinition, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { fauxRuntime, tempLayout } from "../test/helpers.ts";

const l = tempLayout();
const { faux, modelRuntime } = await fauxRuntime(l.agent);
const settingsManager = SettingsManager.create(l.work, l.agent);
const resourceLoader = new DefaultResourceLoader({
	cwd: l.work, agentDir: l.agent, settingsManager,
	agentsFilesOverride: (base) => { console.log("agentsFiles base keys:", Object.keys(base), base.agentsFiles.map((f) => Object.keys(f))); return base; },
});
await resourceLoader.reload();
const read = createReadToolDefinition(l.work, { operations: { readFile: async (p) => { throw new Error(`blocked read ${p}`); }, access: async () => {} } });
const bash = createBashToolDefinition(l.work, { operations: { exec: async (cmd, _cwd, o) => { o.onData(Buffer.from(`sandboxed: ${cmd}\n`)); return { exitCode: 0 }; } } });
const { session } = await createAgentSession({
	cwd: l.work, agentDir: l.agent, modelRuntime, model: modelRuntime.getModel("faux", "strong-1"), settingsManager, resourceLoader,
	sessionManager: SessionManager.inMemory(), customTools: [read, bash] as never,
});
console.log("tools:", session.getAllTools().map((t) => `${t.name}:${t.sourceInfo.source}`).join(" "));
faux.setResponses([fauxAssistantMessage(fauxToolCall("bash", { command: "cat /etc/hostname" })), fauxAssistantMessage(fauxToolCall("read", { path: "/etc/hostname" })), fauxAssistantMessage("done")]);
await session.prompt("go");
for (const m of session.messages) if (m.role === "toolResult") console.log("result:", JSON.stringify(m.content).slice(0, 120));
