/**
 * Notes for a node: left by the hub (node_note) or the user (pi-one-admin note), delivered into the
 * node's session at its next turn, once.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { main } from "../bin/pi-one-admin.ts";
import { GraphStore } from "../core/graph/store.ts";
import { Hub } from "../core/hub.ts";
import { addNote, MAX_NOTE_CHARS, takeNotes } from "../core/notes.ts";
import { fauxRuntime, tempLayout } from "./helpers.ts";

async function setup() {
	const l = tempLayout();
	const { faux, modelRuntime } = await fauxRuntime(l.agent);
	writeFileSync(join(l.hub, "lifecycle.json"), JSON.stringify({ auto: false }));
	const hub = new Hub({
		modelRuntime: async () => modelRuntime,
		fallbackModel: () => modelRuntime.getModel("faux", "strong-1"),
		isHubExtension: () => false,
		withRuntime: true,
		graphPath: ":memory:",
		agentDir: l.agent,
		sessionDir: l.sessions,
		bd: { bin: join(l.root, "no-bd") },
	});
	return { l, faux, hub };
}

describe("notes for a node", () => {
	it("are delivered at the node's next turn, once, and stay in its session", async () => {
		const { faux, hub } = await setup();
		const n = hub.createNode({ kind: "general", title: "Blog" });
		addNote(hub.graph, n.id, "hub", "The DrivAer study is in ~/study; CP0 won.");
		addNote(hub.graph, n.id, "user", "Second note.");
		expect(hub.graph.pendingNodeNotes(n.id)).toHaveLength(2);

		const seen: string[] = [];
		const capture = (reply: string) => (ctx: { messages: unknown[] }) => {
			seen.push(JSON.stringify(ctx.messages));
			return fauxAssistantMessage(reply);
		};
		faux.setResponses([capture("noted")]);
		await hub.runtime!.prompt(n.id, "write the intro");
		expect(seen[0]).toContain("The DrivAer study is in ~/study; CP0 won.");
		expect(seen[0]).toContain('from=\\"user\\"');
		expect(seen[0]).toContain("write the intro");
		expect(hub.graph.pendingNodeNotes(n.id)).toEqual([]);

		// Not sent again as a new note, but still in the session's history.
		faux.setResponses([capture("ok")]);
		await hub.runtime!.prompt(n.id, "next");
		expect(seen[1]!.match(/CP0 won/g)).toHaveLength(1);
		expect(readFileSync(hub.graph.requireNode(n.id).session_file!, "utf8")).toContain("CP0 won");
		await hub.dispose();
	});

	it("stay pending when the turn fails to start, and reject empty or oversized text", async () => {
		const { hub } = await setup();
		const n = hub.createNode({ kind: "general", title: "Topic" });
		expect(() => addNote(hub.graph, n.id, "hub", "  ")).toThrow(/empty/);
		expect(() => addNote(hub.graph, n.id, "hub", "x".repeat(MAX_NOTE_CHARS + 1))).toThrow(/at most/);
		addNote(hub.graph, n.id, "hub", "keep me");
		const t = takeNotes(hub.graph, n.id)!;
		expect(t.text).toContain("keep me");
		expect(hub.graph.pendingNodeNotes(n.id)).toHaveLength(1); // not committed
		t.commit();
		expect(takeNotes(hub.graph, n.id)).toBeUndefined();
		await hub.dispose();
	});

	it("pi-one-admin note leaves one from the user, from text or a file", async () => {
		const l = tempLayout();
		const db = join(l.hub, "graph.sqlite");
		const g = new GraphStore(db);
		const n = g.createNode({ kind: "general", title: "Vortek" });
		g.close();
		const out: string[] = [];
		const io = { out: (s: string) => out.push(s), err: (s: string) => out.push(`ERR ${s}`) };
		const file = join(l.work, "note.md");
		writeFileSync(file, "Results are in ~/study/README.md.");
		expect(await main(["note", n.slug, "--file", file], io, db, () => null)).toBe(0);
		expect(await main(["note", n.slug, "--text", "Also this.", "--from", "antigravity"], io, db, () => null)).toBe(0);
		expect(await main(["note", n.slug], io, db, () => null)).not.toBe(0);
		expect(await main(["note", "--hub", "--text", "For the hub."], io, db, () => null)).toBe(0);
		expect(await main(["note", n.slug, "--hub", "--text", "x"], io, db, () => null)).not.toBe(0);
		expect(out.join("\n")).toMatch(/2 pending/);
		const g2 = new GraphStore(db);
		expect(g2.pendingNodeNotes(n.id).map((x) => [x.sender, x.text])).toEqual([
			["user", "Results are in ~/study/README.md."],
			["antigravity", "Also this."],
		]);
		const hubNotes = takeNotes(g2, null)!;
		expect(hubNotes.text).toMatch(/Notes left for the hub \(1\)[\s\S]*For the hub\./);
		hubNotes.commit();
		expect(g2.pendingNodeNotes(null)).toEqual([]);
		expect(g2.pendingNodeNotes(n.id)).toHaveLength(2);
		g2.close();
	});
});
