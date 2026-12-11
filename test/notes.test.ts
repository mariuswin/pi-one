import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { searchNotes } from "../core/notes/search.ts";
import { applyFrontmatter, applyPlan, parsePlan, renderPlan } from "../core/notes/structure.ts";
import { createVault, scanForVaults, TASKS_FOLDER } from "../core/notes/vaults.ts";

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "vaults-"));
	// An Obsidian vault
	mkdirSync(join(root, "obs", ".obsidian"), { recursive: true });
	writeFileSync(join(root, "obs", "Welcome.md"), "# Welcome\nThe quantum garden grows.\n");
	// A plain Markdown vault (many notes with wikilinks)
	mkdirSync(join(root, "docs", "notes"), { recursive: true });
	for (let i = 0; i < 12; i++) writeFileSync(join(root, "docs", "notes", `n${i}.md`), `---\ntags: [x]\n---\nSee [[n${(i + 1) % 12}]]. ${i === 3 ? "Quantum entanglement notes." : ""}\n`);
	// A code repo with a README only
	mkdirSync(join(root, "code", "node_modules", "pkg"), { recursive: true });
	writeFileSync(join(root, "code", "README.md"), "# Code\n");
	for (let i = 0; i < 20; i++) writeFileSync(join(root, "code", "node_modules", "pkg", `${i}.md`), "x");
	return root;
}

describe("vault detection", () => {
	it("finds Obsidian and plain vaults but not code repos", () => {
		const root = fixture();
		const found = scanForVaults(root);
		const byPath = Object.fromEntries(found.map((c) => [c.path.slice(root.length + 1), c.kind]));
		expect(byPath).toEqual({ obs: "obsidian", "docs/notes": "plain" });
	});
});

describe("new vault", () => {
	it("creates the default layout and refuses non-empty folders", () => {
		const root = join(mkdtempSync(join(tmpdir(), "nv-")), "Vault");
		const created = createVault(root);
		expect(created).toContain("Index.md");
		expect(existsSync(join(root, TASKS_FOLDER))).toBe(true);
		expect(existsSync(join(root, ".obsidian", "app.json"))).toBe(true);
		expect(() => createVault(root)).toThrow(/not empty/);
		expect(scanForVaults(join(root, "..")).map((c) => c.kind)).toEqual(["obsidian"]);
	});
});

describe("notes search", () => {
	it("finds content across several vaults", async () => {
		const root = fixture();
		const hits = await searchNotes("quantum", [
			{ name: "obs", path: join(root, "obs") },
			{ name: "docs", path: join(root, "docs") },
		]);
		expect(hits.map((h) => `${h.vault}:${h.file}`).sort()).toEqual(["docs:notes/n3.md", "obs:Welcome.md"]);
	});
});

describe("structure plans", () => {
	it("validates, renders and applies a plan without deleting", () => {
		const root = fixture();
		const v = join(root, "docs");
		const reply = `Here is my plan.\n\`\`\`json\n${JSON.stringify({
			summary: "Group notes.",
			operations: [
				{ op: "mkdir", path: "10 Projects" },
				{ op: "move", from: "notes/n1.md", to: "10 Projects/n1.md" },
				{ op: "write", path: "Index.md", content: "# Index\n- [[n1]]\n" },
				{ op: "frontmatter", path: "notes/n2.md", set: { type: "project" } },
			],
		})}\n\`\`\``;
		const plan = parsePlan(reply, v);
		const diff = renderPlan(v, plan).join("\n");
		expect(diff).toContain("→ move  notes/n1.md  →  10 Projects/n1.md");
		expect(diff).toContain("+ type: project");
		expect(applyPlan(v, plan)).toBe(4);
		expect(existsSync(join(v, "10 Projects", "n1.md"))).toBe(true);
		expect(readFileSync(join(v, "notes", "n2.md"), "utf8")).toMatch(/^---\ntags: \[x\]\ntype: project\n---/);
	});

	it("rejects unsafe plans", () => {
		const root = fixture();
		const v = join(root, "docs");
		const bad = (ops: unknown[]) => () => parsePlan(`\`\`\`json\n${JSON.stringify({ operations: ops })}\n\`\`\``, v);
		expect(bad([{ op: "move", from: "notes/n1.md", to: "../escape.md" }])).toThrow(/leaves the vault/);
		expect(bad([{ op: "write", path: "notes/n1.md", content: "x" }])).toThrow(/only create new files/);
		expect(bad([{ op: "delete", path: "notes/n1.md" }])).toThrow(/Unknown operation/);
		expect(bad([{ op: "mkdir", path: `${TASKS_FOLDER}/x` }])).toThrow(/generated/);
	});

	it("merges frontmatter", () => {
		expect(applyFrontmatter("# T\n", { type: "note" })).toBe("---\ntype: note\n---\n# T\n");
		expect(applyFrontmatter("---\na: 1\n---\nB", { a: "2", tags: ["x y"] })).toBe('---\na: 2\ntags: ["x y"]\n---\nB');
	});
});
