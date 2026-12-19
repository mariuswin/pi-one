import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_POLICY, loadPolicy } from "../core/policy/access.ts";
import { type NodeToolRules, selectNodeTools, type ToolOrigin } from "../core/policy/node-tools.ts";
import { loadKinds } from "../core/runtime/kinds.ts";
import { Hub } from "../core/hub.ts";
import type { MailDeps } from "../core/mail/mail.ts";
import { fauxRuntime, tempLayout } from "./helpers.ts";

const own = (...n: string[]): ToolOrigin[] => n.map((name) => ({ name, own: true }));
const ext = (...n: string[]): ToolOrigin[] => n.map((name) => ({ name, own: false }));
const TOOLS = [...own("read", "bash", "remember", "task_add"), ...ext("web_search", "read_url", "other_tool")];
const rules = (r: Partial<NodeToolRules> = {}): NodeToolRules => ({
	kindTools: ["read", "task_*"],
	extensionTools: ["*"],
	private: false,
	policy: { nodeDenyTools: [], privateDenyTools: [] },
	...r,
});

describe("selectNodeTools", () => {
	it("applies the kind allowlist to pi-one's tools only; other packages' tools are on by default", () => {
		const { active, dropped } = selectNodeTools(TOOLS, rules());
		expect(active).toEqual(["read", "task_add", "web_search", "read_url", "other_tool"]);
		expect(dropped).toEqual([
			{ name: "bash", reason: "kind" },
			{ name: "remember", reason: "kind" },
		]);
	});

	it("lets a kind opt out of other packages' tools, wholly or in part", () => {
		expect(selectNodeTools(TOOLS, rules({ extensionTools: [] })).active).toEqual(["read", "task_add"]);
		const some = selectNodeTools(TOOLS, rules({ extensionTools: ["web_*"] }));
		expect(some.active).toEqual(["read", "task_add", "web_search"]);
		expect(some.dropped).toContainEqual({ name: "read_url", reason: "kind-extension" });
		// extension_tools never widens pi-one's own tools.
		expect(selectNodeTools(TOOLS, rules({ extensionTools: ["*"], kindTools: [] })).active).not.toContain("read");
	});

	it("never gives private nodes the web tools, whatever the kind or policy says", () => {
		const r = selectNodeTools(TOOLS, rules({ private: true, kindTools: ["*"], extensionTools: ["*"] }));
		expect(r.active).not.toContain("web_search");
		expect(r.active).not.toContain("read_url");
		expect(r.active).toContain("other_tool");
		expect(r.dropped.filter((d) => d.reason === "private").map((d) => d.name)).toEqual(["web_search", "read_url"]);
		// privateDenyTools adds to the web tools; an empty list does not remove them.
		const more = selectNodeTools(TOOLS, rules({ private: true, policy: { nodeDenyTools: [], privateDenyTools: ["other_*"] } }));
		expect(more.active).toEqual(["read", "task_add"]);
		// Even a tool registered by pi-one itself under a web name stays off in private nodes.
		expect(selectNodeTools(own("web_search"), rules({ private: true, kindTools: ["*"] })).active).toEqual([]);
	});

	it("gives the mail tools only to private nodes, whatever the kind or policy says", () => {
		const mail = [...own("mail_search", "mail_read", "mail_draft"), ...ext("mail_tags")];
		const open = rules({ kindTools: ["*"], extensionTools: ["*"] });
		const pub = selectNodeTools([...own("read"), ...mail], open);
		expect(pub.active).toEqual(["read"]);
		expect(pub.dropped).toEqual(["mail_search", "mail_read", "mail_draft", "mail_tags"].map((name) => ({ name, reason: "not-private" })));
		const priv = selectNodeTools([...own("read"), ...mail], { ...open, private: true });
		expect(priv.active).toEqual(["read", "mail_search", "mail_read", "mail_draft", "mail_tags"]);
		// Private nodes still need the kind to allow them (bundled kinds except coding do).
		expect(selectNodeTools(mail, rules({ private: true, kindTools: ["read"] })).active).toEqual(["mail_tags"]);
	});

	it("turns tools off in all nodes through the policy or a caller's deny list", () => {
		const p = selectNodeTools(TOOLS, rules({ policy: { nodeDenyTools: ["web_search", "read_url"], privateDenyTools: [] } }));
		expect(p.active).toEqual(["read", "task_add", "other_tool"]);
		const h = selectNodeTools(TOOLS, rules({ hubDeny: ["web_search", "read_url"] }));
		expect(h.active).toEqual(["read", "task_add", "other_tool"]);
		expect(h.dropped).toContainEqual({ name: "web_search", reason: "hub" });
	});
});

describe("policy and kinds config", () => {
	it("reads nodeDenyTools and privateDenyTools from policy.json", () => {
		const l = tempLayout();
		expect([DEFAULT_POLICY.nodeDenyTools, DEFAULT_POLICY.privateDenyTools]).toEqual([[], []]);
		const path = join(l.hub, "policy.json");
		writeFileSync(path, JSON.stringify({ nodeDenyTools: ["web_*"], privateDenyTools: ["mail_send", 3] }));
		const { policy } = loadPolicy(path);
		expect(policy.nodeDenyTools).toEqual(["web_*"]);
		expect(policy.privateDenyTools).toEqual(["mail_send"]);
	});

	it("parses extension_tools, defaulting to all", () => {
		for (const k of loadKinds().values()) expect(k.extensionTools).toEqual(["*"]);
		const l = tempLayout();
		writeFileSync(join(l.root, "quiet.md"), "---\ntools: [read]\nextension_tools: []\n---\nBody");
		expect(loadKinds([l.root]).get("quiet")?.extensionTools).toEqual([]);
	});
});

describe("mail tools in the hub", () => {
	it("are offered to the hub and to private nodes, never to a non-private node", async () => {
		const l = tempLayout();
		const { modelRuntime } = await fauxRuntime(l.agent);
		const never = async () => {
			throw new Error("no command may run while tools are listed");
		};
		const mail: MailDeps = { run: never, notmuch: "x", emacsclient: "x", draftsDir: join(l.root, "drafts"), emacsSocket: () => undefined, now: () => new Date() };
		const hub = new Hub({ modelRuntime: async () => modelRuntime, fallbackModel: () => undefined, graphPath: ":memory:", mail });
		const names = (owner: Parameters<Hub["sharedTools"]>[0]) => hub.sharedTools(owner).map((t) => t.name).filter((n) => n.startsWith("mail_"));
		const MAIL = ["mail_search", "mail_read", "mail_draft"];
		expect(names(undefined)).toEqual(MAIL);
		const pub = hub.graph.createNode({ kind: "general", title: "Pub", cwd: l.work, private: false });
		expect(names(pub)).toEqual([]);
		const priv = hub.graph.createNode({ kind: "notes", title: "Priv", cwd: l.work, private: true });
		expect(names(priv)).toEqual(MAIL);
		// A child inherits privacy, and with it the mail tools.
		const child = hub.graph.createNode({ kind: "general", title: "Child", parentId: priv.id, private: false });
		expect(names(child)).toEqual(MAIL);
		hub.graph.close();
	});
});
