import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkDraft, type MailDeps, readMail, type RunResult, searchMail, writeDraft } from "../core/mail/mail.ts";
import { mailTools } from "../core/mail/tools.ts";
import { tempLayout } from "./helpers.ts";

// Fixtures in notmuch's JSON shapes (notmuch 0.40); invented people, no real mail.
const SEARCH = [
	{ thread: "0001", timestamp: 1765706400, matched: 2, total: 3, authors: "Erika Muster, Max Beispiel", subject: "Rechnung Dezember", query: ["id:abc123@example.invalid or id:def@example.invalid", null], tags: ["inbox", "unread"] },
	{ thread: "0002", timestamp: 1765620000, matched: 1, total: 1, authors: "Newsletter", subject: "Angebote", query: ["id:nl-1@example.invalid", null], tags: ["inbox"] },
];
const SHOW = [[[
	{
		id: "abc123@example.invalid",
		headers: { Subject: "Rechnung Dezember", From: "Erika Muster <erika@example.invalid>", To: "me@example.invalid", Date: "Sun, 14 Dec 2026 10:00:00 +0100" },
		body: [{
			id: 1, "content-type": "multipart/mixed", content: [
				{ id: 2, "content-type": "multipart/alternative", content: [
					{ id: 3, "content-type": "text/plain", content: "Hallo,\nanbei die Rechnung.\n" },
					{ id: 4, "content-type": "text/html", "content-length": 900 },
				] },
				{ id: 5, "content-type": "application/pdf", filename: "rechnung.pdf", "content-length": 48213 },
				{ id: 6, "content-type": "message/rfc822", body: [{ id: 7, "content-type": "text/plain", content: "Weitergeleitet: alter Text" }] },
			],
		}],
	},
	[],
]]];

function fakeDeps(root: string, opts: { emacs?: boolean; known?: string[]; show?: unknown; emacsFails?: boolean } = {}) {
	const calls: { cmd: string; args: string[] }[] = [];
	const run = async (cmd: string, args: string[]): Promise<RunResult> => {
		calls.push({ cmd, args });
		if (cmd === "notmuch" && args[0] === "search") return { code: 0, stdout: JSON.stringify(SEARCH), stderr: "" };
		if (cmd === "notmuch" && args[0] === "show") return { code: 0, stdout: JSON.stringify(opts.show ?? SHOW), stderr: "" };
		if (cmd === "notmuch" && args[0] === "count") return { code: 0, stdout: (opts.known ?? []).includes(args.at(-1)!) ? "1\n" : "0\n", stderr: "" };
		if (cmd === "emacsclient") return opts.emacsFails ? { code: 1, stdout: "", stderr: "*ERROR*: Symbol's function definition is void" } : { code: 0, stdout: "nil\n", stderr: "" };
		throw new Error(`unexpected command ${cmd} ${args.join(" ")}`);
	};
	const deps: MailDeps = {
		run,
		notmuch: "notmuch",
		emacsclient: "emacsclient",
		draftsDir: join(root, "drafts"),
		emacsSocket: () => (opts.emacs ? "/run/user/1/emacs/server" : undefined),
		now: () => new Date(2026, 11, 14, 9, 5, 7),
	};
	return { deps, calls };
}

describe("mail_search", () => {
	it("runs notmuch search without a shell and prints one line per thread", async () => {
		const { deps, calls } = fakeDeps(tempLayout().root);
		const out = await searchMail(deps, 'from:erika subject:"Rechnung Dezember"', 100);
		expect(calls).toEqual([{ cmd: "notmuch", args: ["search", "--format=json", "--sort=newest-first", "--limit", "25", "--", 'from:erika subject:"Rechnung Dezember"'] }]);
		const day = (ts: number) => new Date(ts * 1000).toLocaleDateString("sv"); // local YYYY-MM-DD
		expect(out.split("\n")).toEqual([
			`id:abc123@example.invalid  ${day(1765706400)}  Erika Muster, Max Beispiel  |  Rechnung Dezember  [inbox, unread]`,
			`id:nl-1@example.invalid  ${day(1765620000)}  Newsletter  |  Angebote  [inbox]`,
		]);
	});

	it("refuses empty, overlong and unbalanced queries before running anything", async () => {
		const { deps, calls } = fakeDeps(tempLayout().root);
		for (const q of ["", "   ", "x".repeat(401), 'subject:"open']) await expect(searchMail(deps, q)).rejects.toThrow(/notmuch query/);
		expect(calls).toEqual([]);
	});
});

describe("mail_read", () => {
	it("prints headers, named attachments and the plain text; html is dropped", async () => {
		const { deps, calls } = fakeDeps(tempLayout().root);
		const out = await readMail(deps, "id:abc123@example.invalid");
		expect(calls[0]!.args).toEqual(["show", "--format=json", "--body=true", "--include-html=false", "--entire-thread=false", "--duplicate=1", "id:abc123@example.invalid"]);
		expect(out).toBe(
			"Date: Sun, 14 Dec 2026 10:00:00 +0100\nFrom: Erika Muster <erika@example.invalid>\nTo: me@example.invalid\nSubject: Rechnung Dezember\n" +
				"Attachments: rechnung.pdf (48213 bytes)\n\nHallo,\nanbei die Rechnung.\nWeitergeleitet: alter Text",
		);
	});

	it("cuts long bodies and rejects ids that are not one message id", async () => {
		const long = [[[{ headers: { Subject: "s" }, body: [{ "content-type": "text/plain", content: "a".repeat(13000) }] }]]];
		const { deps, calls } = fakeDeps(tempLayout().root, { show: long });
		const out = await readMail(deps, "x@y");
		expect(out.endsWith("\n[...cut]")).toBe(true);
		expect(out.split("\n\n")[1]!.length).toBe(12000 + "\n[...cut]".length);
		for (const bad of ["", "a b", "x@y; rm -rf", "id:$(x)", '"q"']) await expect(readMail(deps, bad)).rejects.toThrow(/message id/);
		expect(calls).toHaveLength(1);
		await expect(readMail(fakeDeps(tempLayout().root, { show: [] }).deps, "gone@x")).rejects.toThrow(/No mail with id:gone@x/);
	});
});

describe("mail_draft", () => {
	it("validates like life-agent's apply_mail_draft", () => {
		const ok = { to: "a@b.invalid", subject: "Hi", body: "Text" };
		expect(checkDraft({ ...ok, to: "Erika <e@x.invalid>, f@y.invalid", subject: "two\nlines" })).toEqual({ to: ["Erika <e@x.invalid>", "f@y.invalid"], cc: [], subject: "two lines", body: "Text" });
		const bad: [Partial<typeof ok>, RegExp][] = [
			[{ to: "" }, /^to:/],
			[{ to: "not-an-address" }, /^to:/],
			[{ to: Array.from({ length: 16 }, (_, i) => `a${i}@b.invalid`).join(",") }, /^to:/],
			[{ subject: "" }, /^subject:/],
			[{ subject: "x".repeat(301) }, /^subject:/],
			[{ body: " " }, /^body:/],
			[{ body: "x".repeat(20001) }, /^body:/],
			[{ body: "<html><p>hi</p>" }, /^body:/],
			[{ body: "# Heading\ntext" }, /Markdown headings/],
			[{ body: "text\n## Heading" }, /Markdown headings/],
		];
		for (const [patch, re] of bad) expect(() => checkDraft({ ...ok, ...patch }), JSON.stringify(patch)).toThrow(re);
		expect(() => checkDraft({ ...ok, cc: "nope" })).toThrow(/^to:/);
	});

	it("writes life-agent's draft JSON (0600, dir 0700) and opens it in Emacs; nothing else runs", async () => {
		const root = tempLayout().root;
		const { deps, calls } = fakeDeps(root, { emacs: true, known: ["id:abc123@example.invalid"] });
		const r = await writeDraft(deps, { to: "erika@example.invalid", cc: "max@example.invalid", subject: "Re: Rechnung Dezember", body: "Danke!\n", reply_to: "id:abc123@example.invalid" });
		expect(r.openedInEmacs).toBe(true);
		expect(r.draft).toBe(join(root, "drafts", "20261214-090507-re-rechnung-dezember.json"));
		expect(JSON.parse(readFileSync(r.draft, "utf8"))).toEqual({
			id: "20261214-090507-re-rechnung-dezember", created: "2026-12-14T09:05:07", to: ["erika@example.invalid"], cc: ["max@example.invalid"],
			subject: "Re: Rechnung Dezember", body: "Danke!\n", reply_to: "abc123@example.invalid", reason: null,
		});
		expect(statSync(r.draft).mode & 0o777).toBe(0o600);
		expect(statSync(join(root, "drafts")).mode & 0o777).toBe(0o700);
		// Only a count for reply_to and the opener: no send, no notmuch insert/new/tag.
		expect(calls).toEqual([
			{ cmd: "notmuch", args: ["count", "--", "id:abc123@example.invalid"] },
			{ cmd: "emacsclient", args: ["--eval", `(my/life-agent-open-draft "${r.draft}")`] },
		]);
		// The same subject in the same second gets its own file.
		const again = await writeDraft(deps, { to: "erika@example.invalid", subject: "Re: Rechnung Dezember", body: "Nochmal" });
		expect(again.draft).toBe(join(root, "drafts", "20261214-090507-re-rechnung-dezember-2.json"));
	});

	it("reports a missing Emacs server or a failing emacsclient instead of throwing, and checks reply_to first", async () => {
		const root = tempLayout().root;
		const none = fakeDeps(root);
		const r = await writeDraft(none.deps, { to: "test@example.invalid", subject: "Smoke", body: "x" });
		expect(r).toMatchObject({ openedInEmacs: false, emacsNote: expect.stringMatching(/no server/) });
		expect(existsSync(r.draft)).toBe(true);
		expect(none.calls).toEqual([]);
		const failing = fakeDeps(root, { emacs: true, emacsFails: true });
		expect(await writeDraft(failing.deps, { to: "test@example.invalid", subject: "Smoke 2", body: "x" })).toMatchObject({ openedInEmacs: false, emacsNote: expect.stringMatching(/could not open/) });
		const before = readdirSync(join(root, "drafts")).length;
		await expect(writeDraft(none.deps, { to: "a@b.invalid", subject: "s", body: "b", reply_to: "unknown@x" })).rejects.toThrow(/reply_to: no mail/);
		expect(readdirSync(join(root, "drafts"))).toHaveLength(before);
	});
});

describe("mail tools", () => {
	it("say they never send, and turn validation errors into rejected calls", async () => {
		const { deps } = fakeDeps(tempLayout().root);
		const tools = mailTools(() => deps);
		expect(tools.map((t) => t.name)).toEqual(["mail_search", "mail_read", "mail_draft"]);
		const draft = tools.find((t) => t.name === "mail_draft")!;
		expect(draft.description).toMatch(/never sends, never saves to the mail store and sets no Fcc/);
		await expect(tools[0]!.execute("1", { query: 'a"' }, undefined, undefined, undefined as never)).rejects.toThrow(/Rejected \(rule mail\)/);
		const res = await draft.execute("2", { to: "test@example.invalid", subject: "Hi", body: "x" }, undefined, undefined, undefined as never);
		expect((res.content[0] as { text: string }).text).toMatch(/not open yet: Emacs has no server.*Nothing was sent\./);
	});
});
