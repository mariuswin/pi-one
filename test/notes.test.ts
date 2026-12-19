/**
 * Notes for a node: left by the hub (node_note) or the user (pi-one-admin note), delivered into the
 * node's session at its next turn, once.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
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
		graphPath: ":memory:",
		agentDir: l.agent,
		sessionDir: l.sessions,
		bd: { bin: join(l.root, "no-bd") },
	});
	return { l, faux, hub };
}

describe("notes for a node", () => {
	it("node_note leaves one from the hub; the node gets all pending notes in order, once", async () => {
		const { hub } = await setup();
		const n = hub.createNode({ kind: "general", title: "Blog" });
		const tool = hub.sharedTools(undefined).find((t) => t.name === "node_note")!;
		const r = await tool.execute("1", { slug: n.slug, text: "The DrivAer study is in ~/study; CP0 won." } as never, undefined, undefined, {} as never);
		expect((r.content[0] as { text: string }).text).toMatch(/1 pending/);
		addNote(hub.graph, n.id, "user", "Second note.");
		const t = takeNotes(hub.graph, n.id)!;
		expect(t.text).toMatch(/Notes left for this node[\s\S]*from="hub"[\s\S]*CP0 won\.[\s\S]*from="user"[\s\S]*Second note\./);
		t.commit();
		expect(takeNotes(hub.graph, n.id)).toBeUndefined();
		// Nodes never get the tool; it is the hub's.
		expect(hub.sharedTools(n).some((x) => x.name === "node_note")).toBe(false);
		await hub.dispose();
	});

	it("stay pending until committed, and reject empty or oversized text", async () => {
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
