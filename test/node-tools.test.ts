import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { GraphStore } from "../core/graph/store.ts";
import { DEFAULT_POLICY, loadPolicy } from "../core/policy/access.ts";
import { hubFlagDenies, type NodeToolRules, selectNodeTools, type ToolOrigin } from "../core/policy/node-tools.ts";
import { loadKinds } from "../core/runtime/kinds.ts";
import { NodeRuntime } from "../core/runtime/runtime.ts";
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

	it("turns tools off in all nodes through the policy or the hub's --no-web", () => {
		const p = selectNodeTools(TOOLS, rules({ policy: { nodeDenyTools: ["web_search", "read_url"], privateDenyTools: [] } }));
		expect(p.active).toEqual(["read", "task_add", "other_tool"]);
		expect(hubFlagDenies(["node", "pi", "--no-web"])).toEqual(["web_search", "read_url"]);
		expect(hubFlagDenies(["node", "pi"])).toEqual([]);
		const h = selectNodeTools(TOOLS, rules({ hubDeny: hubFlagDenies(["--no-web"]) }));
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

/** A stand-in for pi-web plus one more package tool, loaded from the agent dir like any installed package. */
const FAKE_PACKAGE = `
const tool = (name) => ({
	name, label: name, description: name, parameters: { type: "object", properties: {} },
	execute: async () => ({ content: [{ type: "text", text: name }], details: {} }),
});
export default function (pi) {
	pi.registerTool(tool("web_search"));
	pi.registerTool(tool("read_url"));
	pi.registerTool(tool("other_tool"));
}
`;

/** A tool named like a mail tool, handed to every node: what if a provider forgot its own gate? */
const fakeMailTool = { name: "mail_search", label: "mail", description: "mail", parameters: { type: "object", properties: {} }, execute: async () => ({ content: [], details: {} }) } as never;

async function setup(opts: { hubDeny?: string[]; kindOverride?: string; shared?: () => never[] } = {}) {
	const l = tempLayout();
	mkdirSync(join(l.agent, "extensions"), { recursive: true });
	writeFileSync(join(l.agent, "extensions", "fake-web.js"), FAKE_PACKAGE);
	if (opts.kindOverride) {
		mkdirSync(join(l.hub, "kinds"), { recursive: true });
		writeFileSync(join(l.hub, "kinds", "coding.md"), opts.kindOverride);
	}
	const { faux, modelRuntime } = await fauxRuntime(l.agent);
	const graph = new GraphStore(":memory:");
	const runtime = new NodeRuntime({
		graph,
		kinds: loadKinds(),
		agentDir: l.agent,
		sessionDir: l.sessions,
		modelRuntime: async () => modelRuntime,
		fallbackModel: () => modelRuntime.getModel("faux", "other-1"),
		sharedTools: opts.shared ?? (() => []),
		isHubExtension: () => false,
		hubDenyTools: opts.hubDeny ? () => opts.hubDeny! : undefined,
	});
	return { l, graph, runtime, faux };
}

describe("node sessions and package tools", () => {
	it("give every kind the web tools, but never a private node", async () => {
		const { l, graph, runtime } = await setup();
		for (const kind of ["coding", "notes", "tasks", "general", "area"]) {
			const node = graph.createNode({ kind, title: `n-${kind}`, cwd: l.work });
			const names = (await runtime.openNode(node.id)).getActiveToolNames();
			expect(names, kind).toEqual(expect.arrayContaining(["web_search", "read_url", "other_tool"]));
		}
		const coding = (await runtime.openNode(graph.createNode({ kind: "coding", title: "c2", cwd: l.work }).id)).getActiveToolNames();
		expect(coding).toContain("read");

		const vault = graph.createNode({ kind: "notes", title: "Vault", cwd: l.work, private: true });
		const priv = (await runtime.openNode(vault.id)).getActiveToolNames();
		expect(priv).not.toContain("web_search");
		expect(priv).not.toContain("read_url");
		expect(priv).toContain("other_tool");
		expect(priv).toContain("read");

		// A node that turns private later loses the web tools on its next open.
		const later = graph.createNode({ kind: "coding", title: "later", cwd: l.work });
		expect((await runtime.openNode(later.id)).getActiveToolNames()).toContain("web_search");
		graph.updateNode(later.id, { private: true });
		expect((await runtime.openNode(later.id)).getActiveToolNames()).not.toContain("web_search");
		await runtime.disposeAll();
	});

	it("keep mail tools out of non-private nodes even when they are offered", async () => {
		const { l, graph, runtime } = await setup({ shared: () => [fakeMailTool] });
		for (const kind of ["coding", "notes", "tasks", "general", "area"]) {
			const node = graph.createNode({ kind, title: `pub-${kind}`, cwd: l.work, private: false });
			expect((await runtime.openNode(node.id)).getActiveToolNames(), kind).not.toContain("mail_search");
		}
		for (const kind of ["notes", "tasks", "general", "area"]) {
			const node = graph.createNode({ kind, title: `priv-${kind}`, cwd: l.work, private: true });
			expect((await runtime.openNode(node.id)).getActiveToolNames(), kind).toContain("mail_search");
		}
		await runtime.disposeAll();
	});

	it("honour a kind override's extension_tools and the hub's --no-web", async () => {
		const optOut = await setup({ kindOverride: "---\ndescription: x\ntools: [read]\nextension_tools: [other_*]\n---\nBody" });
		const c = optOut.graph.createNode({ kind: "coding", title: "c", cwd: optOut.l.work });
		expect((await optOut.runtime.openNode(c.id)).getActiveToolNames().sort()).toEqual(["other_tool", "read"]);
		await optOut.runtime.disposeAll();

		const noWeb = await setup({ hubDeny: hubFlagDenies(["--no-web"]) });
		const n = noWeb.graph.createNode({ kind: "coding", title: "n", cwd: noWeb.l.work });
		const names = (await noWeb.runtime.openNode(n.id)).getActiveToolNames();
		expect(names).not.toContain("web_search");
		expect(names).not.toContain("read_url");
		expect(names).toContain("other_tool");
		await noWeb.runtime.disposeAll();
	});

	it("do not let a turn's own tool list add tools back (private stays without web)", async () => {
		const { l, graph, runtime, faux } = await setup();
		const vault = graph.createNode({ kind: "notes", title: "Vault", cwd: l.work, private: true });
		const session = await runtime.openNode(vault.id);
		const seen: string[][] = [];
		faux.setResponses([
			() => {
				seen.push(session.getActiveToolNames()); // the tools of this very turn
				return fauxAssistantMessage("ok");
			},
		]);
		await runtime.prompt(vault.id, "look something up", undefined, { tools: ["*"] });
		expect(seen[0]).toContain("read");
		expect(seen[0]).not.toContain("web_search");
		expect(seen[0]).not.toContain("read_url");
		await runtime.disposeAll();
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
		const hub = new Hub({ modelRuntime: async () => modelRuntime, fallbackModel: () => undefined, isHubExtension: () => false, withRuntime: false, graphPath: ":memory:", mail });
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
