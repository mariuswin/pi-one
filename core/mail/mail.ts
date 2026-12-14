/**
 * Mail through notmuch: search, read one message, write a draft. Mirrors life-agent's
 * query_search / query_mail / apply_mail_draft (~/nixos/life-agent/life-agent.py), so the hub can
 * replace life-agent's chat without a second notion of what a mail or a draft is.
 *
 * Read-only towards the mail store: the only notmuch commands are `search`, `show` and `count`.
 * Tagging, moving or sending stay out: life-agent gates its writes behind an approval queue, and
 * a draft here is only a file plus a compose buffer in Emacs; the user sends it (or not) there.
 *
 * Commands run through an injected runner (execFile, never a shell), so tests use fixtures and
 * never the real mail database.
 */
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface RunResult {
	code: number;
	stdout: string;
	stderr: string;
}

export type Runner = (cmd: string, args: string[], timeoutMs: number) => Promise<RunResult>;

export interface MailDeps {
	run: Runner;
	notmuch: string;
	emacsclient: string;
	/**
	 * life-agent's drafts directory, on purpose: `my/life-agent-open-draft` in the Emacs config
	 * reads exactly this JSON and opens the compose buffer (it also fixes the buffer's
	 * default-directory, which once sent the Fcc copy to the wrong folder). One opener, one place.
	 */
	draftsDir: string;
	/** The running Emacs server's socket; without it, nothing is opened. */
	emacsSocket: () => string | undefined;
	now: () => Date;
}

const runExecFile: Runner = (cmd, args, timeoutMs) =>
	new Promise((resolve) => {
		execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, encoding: "utf8" }, (err, stdout, stderr) => {
			const code = err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : 127) : 0;
			resolve({ code, stdout: stdout ?? "", stderr: stderr || (err && code === 127 ? err.message : "") || "" });
		});
	});

export function defaultMailDeps(): MailDeps {
	return {
		run: runExecFile,
		notmuch: process.env.PI_ONE_NOTMUCH ?? "notmuch",
		emacsclient: process.env.PI_ONE_EMACSCLIENT ?? "emacsclient",
		draftsDir: join(homedir(), ".local", "state", "life-agent", "drafts"),
		emacsSocket: () => {
			const dir = process.env.XDG_RUNTIME_DIR;
			const sock = dir ? join(dir, "emacs", "server") : undefined;
			return sock && existsSync(sock) ? sock : undefined;
		},
		now: () => new Date(),
	};
}

export class MailError extends Error {}

/** A message id as notmuch prints it; nothing a query parser or a shell could read as syntax. */
const MID_RE = /^[^\s`'"$\\|;<>()]+$/;
const ADDRESS_RE = /^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$/;
export const SEARCH_MAX = 25;
export const READ_MAX_CHARS = 12000;

const pad = (n: number) => String(n).padStart(2, "0");
const localDate = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
/** Local time without zone, like life-agent's now_iso(). */
const localIso = (d: Date) => `${localDate(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

/** Accepts "abc@x" and "id:abc@x" (mail_search prints the latter). */
export function messageId(raw: string): string {
	const mid = raw.trim().replace(/^id:/, "");
	if (!MID_RE.test(mid)) throw new MailError("Expected one message id, as mail_search prints it (id:…).");
	return mid;
}

/** notmuch's JSON nests threads and messages in lists; yields the message objects. */
export function* flattenMessages(obj: unknown): Generator<Record<string, unknown>> {
	if (Array.isArray(obj)) for (const x of obj) yield* flattenMessages(x);
	else if (obj && typeof obj === "object" && "headers" in obj) yield obj as Record<string, unknown>;
}

export interface Attachment {
	filename: string;
	contentType: string;
	bytes?: number;
}

/** Plain text parts and attachments of a notmuch body tree; html is dropped. */
export function flattenParts(obj: unknown, text: string[] = [], attachments: Attachment[] = []): { text: string[]; attachments: Attachment[] } {
	if (Array.isArray(obj)) {
		for (const x of obj) flattenParts(x, text, attachments);
		return { text, attachments };
	}
	if (!obj || typeof obj !== "object") return { text, attachments };
	const part = obj as Record<string, unknown>;
	const ct = String(part["content-type"] ?? "");
	const content = part.content;
	if (ct === "message/rfc822") flattenParts(part.body ?? [], text, attachments);
	else if (ct.startsWith("text/plain") && typeof content === "string") text.push(content);
	else if (ct.startsWith("multipart/")) flattenParts(content, text, attachments);
	else if (part.filename || ct.startsWith("application/") || ct.startsWith("image/")) {
		attachments.push({ filename: String(part.filename ?? ""), contentType: ct, bytes: typeof part["content-length"] === "number" ? part["content-length"] : undefined });
	}
	return { text, attachments };
}

export async function searchMail(deps: MailDeps, query: string, limit = SEARCH_MAX): Promise<string> {
	const q = query.trim();
	if (!q || q.length > 400 || (q.match(/"/g)?.length ?? 0) % 2) throw new MailError("query: a notmuch query of up to 400 characters, with balanced quotes.");
	const n = Math.max(1, Math.min(Math.floor(limit) || SEARCH_MAX, SEARCH_MAX));
	const r = await deps.run(deps.notmuch, ["search", "--format=json", "--sort=newest-first", "--limit", String(n), "--", q], 30_000);
	if (r.code !== 0) throw new MailError(`notmuch: ${r.stderr.trim().slice(-200) || `exit ${r.code}`}`);
	const threads = JSON.parse(r.stdout || "[]") as { query?: (string | null)[]; timestamp?: number; authors?: string; subject?: string; tags?: string[] }[];
	const lines = threads.map((t) => {
		// query[0] is "id:a or id:b …" for the thread's matching messages: the first one stands for it.
		const mid = /^id:(\S+)/.exec(t.query?.[0] ?? "")?.[1] ?? "";
		const tags = t.tags ?? [];
		return `id:${mid}  ${localDate(new Date((t.timestamp ?? 0) * 1000))}  ${(t.authors ?? "").slice(0, 40)}  |  ${(t.subject ?? "").slice(0, 90)}  [${tags.join(", ")}]`;
	});
	return lines.join("\n") || "(no mails)";
}

export async function readMail(deps: MailDeps, id: string, maxChars = READ_MAX_CHARS): Promise<string> {
	const mid = messageId(id);
	const r = await deps.run(deps.notmuch, ["show", "--format=json", "--body=true", "--include-html=false", "--entire-thread=false", "--duplicate=1", `id:${mid}`], 60_000);
	let msg: Record<string, unknown> | undefined;
	try {
		msg = flattenMessages(JSON.parse(r.stdout || "[]")).next().value ?? undefined;
	} catch {
		msg = undefined;
	}
	if (!msg) throw new MailError(`No mail with id:${mid}.`);
	const headers = (msg.headers ?? {}) as Record<string, string>;
	const { text, attachments } = flattenParts(msg.body ?? []);
	const body = text.map((t) => t.trim()).filter(Boolean).join("\n");
	const head = ["Date", "From", "To", "Cc", "Subject", "Message-ID"].filter((k) => headers[k]).map((k) => `${k}: ${headers[k]}`);
	const named = attachments.filter((a) => a.filename);
	if (named.length) head.push(`Attachments: ${named.map((a) => `${a.filename} (${a.bytes ?? "?"} bytes)`).join(", ")}`);
	return `${head.join("\n")}\n\n${body.slice(0, maxChars)}${body.length > maxChars ? "\n[...cut]" : ""}`;
}

async function mailExists(deps: MailDeps, mid: string): Promise<boolean> {
	const r = await deps.run(deps.notmuch, ["count", "--", `id:${mid}`], 20_000);
	return r.code === 0 && !["", "0"].includes(r.stdout.trim());
}

export interface DraftInput {
	to: string;
	cc?: string;
	subject: string;
	body: string;
	reply_to?: string;
	reason?: string;
}

export interface DraftResult {
	draft: string;
	openedInEmacs: boolean;
	/** Why it was not opened: no Emacs server, or emacsclient failed. */
	emacsNote?: string;
	to: string[];
	subject: string;
}

const addresses = (s: string | undefined) => (s ?? "").split(",").map((a) => a.trim()).filter(Boolean);

/** The checks of life-agent's apply_mail_draft, so a draft valid here is valid there. */
export function checkDraft(input: DraftInput): { to: string[]; cc: string[]; subject: string; body: string } {
	const to = addresses(input.to);
	const cc = addresses(input.cc);
	if (!to.length || to.length > 15 || [...to, ...cc].some((a) => a.includes("\n") || (!ADDRESS_RE.test(a) && !a.endsWith(">")))) {
		throw new MailError("to: one to fifteen mail addresses, comma-separated (Name <addr> allowed).");
	}
	const subject = (input.subject ?? "").replace(/\n/g, " ").trim();
	const body = input.body ?? "";
	if (!subject || subject.length > 300) throw new MailError("subject: 1 to 300 characters, one line.");
	if (!body.trim() || body.length > 20000 || /<html|\[html\]/i.test(body)) throw new MailError("body: plain text, up to 20000 characters (no HTML).");
	if (body.includes("\n#") || body.startsWith("#")) throw new MailError("body: plain text only, no Markdown headings.");
	return { to, cc, subject, body };
}

const elispString = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/**
 * Writes a draft file and opens it in Emacs as a compose buffer. Sends nothing, saves nothing to
 * the mail store, sets no Fcc: that all happens in Emacs when the user presses C-RET there.
 */
export async function writeDraft(deps: MailDeps, input: DraftInput): Promise<DraftResult> {
	const { to, cc, subject, body } = checkDraft(input);
	let replyTo: string | null = null;
	if (input.reply_to?.trim()) {
		replyTo = messageId(input.reply_to);
		if (!(await mailExists(deps, replyTo))) throw new MailError(`reply_to: no mail with id:${replyTo}.`);
	}
	mkdirSync(deps.draftsDir, { recursive: true, mode: 0o700 });
	const now = deps.now();
	const slug = subject.replace(/[^A-Za-z0-9ÄÖÜäöüß]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).toLowerCase() || "entwurf";
	const stem = `${localDate(now).replace(/-/g, "")}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${slug}`;
	// Two drafts with one subject in the same second must not overwrite each other.
	let path = join(deps.draftsDir, `${stem}.json`);
	for (let i = 2; existsSync(path); i++) path = join(deps.draftsDir, `${stem}-${i}.json`);
	const draft = { id: stem, created: localIso(now), to, cc, subject, body, reply_to: replyTo, reason: input.reason ?? null };
	writeFileSync(path, `${JSON.stringify(draft, null, 1)}\n`, { mode: 0o600 });
	chmodSync(path, 0o600); // the mode above only applies to a new file
	const result: DraftResult = { draft: path, openedInEmacs: false, to, subject };
	if (!deps.emacsSocket()) {
		result.emacsNote = "Emacs has no server running; open the draft there with M-x my/life-agent-draft (M-m E).";
		return result;
	}
	const r = await deps.run(deps.emacsclient, ["--eval", `(my/life-agent-open-draft ${elispString(path)})`], 10_000);
	result.openedInEmacs = r.code === 0 && !/error/i.test(r.stderr);
	if (!result.openedInEmacs) result.emacsNote = `emacsclient could not open it (${(r.stderr.trim() || `exit ${r.code}`).slice(-200)}); M-x my/life-agent-draft opens the newest draft.`;
	return result;
}
