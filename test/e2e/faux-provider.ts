/**
 * Test-only pi extension: registers a scripted "faux" provider so the hub can be driven
 * in a real TUI without an API key. Replies:
 *   "run: <cmd>"   -> calls bash with <cmd>, then reports the result
 *   "tool: <name> <json>" -> calls any tool with the JSON arguments, then reports the result
 *   "slow"         -> waits 3 s (abortable), then "slow done"
 *   anything else  -> "echo(<model id>): <text>"
 *   "Propose a better structure…" -> a fixed vault structure plan
 * Summary requests (system prompt asks for JSON) get a JSON summary.
 */
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "m1", contextWindow: 100_000 }, { id: "cheap", contextWindow: 50_000 }] });
	const reply = async (context: any, options: any, _state: unknown, model: { id: string }) => {
		const msgs = context.messages as any[];
		const last = msgs.at(-1);
		const sys = JSON.stringify(context.systemPrompt ?? msgs.find((m) => m.role === "system") ?? "");
		if (sys.includes('{\\"l0\\"') || sys.includes('{"l0"')) {
			return fauxAssistantMessage('{"l0": "Test node summary.", "l1": "Longer test summary."}');
		}
		if (last?.role === "toolResult") {
			const out = (last.content ?? []).map((c: any) => c.text ?? "").join("");
			return fauxAssistantMessage(`ran tool ${last.toolName}${last.isError ? " (error)" : ""}: ${out}`);
		}
		const text = typeof last?.content === "string" ? last.content : (last?.content ?? []).map((c: any) => c.text ?? "").join("");
		if (text.startsWith("Propose a better structure")) {
			const plan = { summary: "Add a projects folder and an index.", operations: [
				{ op: "mkdir", path: "10 Projects" },
				{ op: "move", from: "Welcome.md", to: "10 Projects/Welcome.md" },
				{ op: "write", path: "Index.md", content: "# Index\n- [[Welcome]]\n" },
			] };
			return fauxAssistantMessage("My proposal:\n```json\n" + JSON.stringify(plan) + "\n```");
		}
		if (text.startsWith("run: ")) return fauxAssistantMessage(fauxToolCall("bash", { command: text.slice(5) }));
		const tool = /^tool: (\S+) (.*)$/s.exec(text);
		if (tool) return fauxAssistantMessage(fauxToolCall(tool[1]!, JSON.parse(tool[2]!)));
		if (text === "slow") {
			for (let i = 0; i < 30; i++) {
				if (options?.signal?.aborted) return fauxAssistantMessage("", { stopReason: "aborted" });
				await new Promise((r) => setTimeout(r, 100));
			}
			return fauxAssistantMessage("slow done");
		}
		return fauxAssistantMessage(`echo(${model.id}): ${text}`);
	};
	faux.setResponses(Array.from({ length: 500 }, () => reply));
	pi.registerProvider(faux.provider);
}
