/**
 * Spike 2 + 5 in the real TUI: a faux provider, an input handler that swallows
 * input, a live widget that streams text, and a custom message with a renderer.
 * Run (inside tmux): pi --offline --no-session -e spikes/s5-tui-ext.ts --model faux/m1
 */
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

export default function (pi: ExtensionAPI) {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "m1" }] });
	pi.registerProvider(faux.provider);
	faux.setResponses(Array.from({ length: 20 }, () => fauxAssistantMessage("HUB-MODEL-ANSWER")));

	pi.registerMessageRenderer("node-reply", (message, _opts, theme) => {
		const d = message.details as { node: string };
		return new Text(`${theme.fg("accent", `◆ ${d.node}`)}\n${String(message.content)}`, 1, 0);
	});

	pi.on("input", async (event, ctx) => {
		if (!event.text.startsWith("@")) return { action: "continue" };
		let streamed = "";
		let requestRender: (() => void) | undefined;
		ctx.ui.setWidget("node-stream", (tui, theme) => {
			requestRender = () => tui.requestRender();
			return {
				render: (w: number) => [theme.fg("dim", `node › ${streamed}`.slice(0, w))],
				invalidate() {},
			};
		});
		for (const word of ["streaming", "words", "from", "node", "DONE"]) {
			await new Promise((r) => setTimeout(r, 150));
			streamed += `${word} `;
			requestRender?.();
		}
		ctx.ui.setWidget("node-stream", undefined);
		pi.sendMessage({ customType: "node-reply", content: `NODE-REPLY: ${streamed}`, display: true, details: { node: "demo" } });
		return { action: "handled" };
	});

	pi.registerCommand("calls", {
		description: "show faux call count",
		handler: async (_a, ctx) => ctx.ui.notify(`faux calls: ${faux.state.callCount}`, "info"),
	});
}
