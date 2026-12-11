/**
 * Minimal client for `pi --mode rpc`: strict JSONL framing (split on LF only), command/response
 * correlation by id, session events and extension UI requests as one event stream.
 * (pi's RpcClient does not forward extension UI requests, which the GUI needs for dialogs.)
 */
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { EventEmitter } from "node:events";

export interface PiRpcOptions {
	bin: string;
	args: string[];
	cwd: string;
	env?: Record<string, string | undefined>;
}

export type PiRecord = Record<string, unknown> & { type: string };

export class PiRpc extends EventEmitter<{ record: [PiRecord]; exit: [{ code: number | null; stderr: string }] }> {
	private proc: ChildProcessWithoutNullStreams | undefined;
	private buf = "";
	private seq = 0;
	private readonly pending = new Map<string, { resolve: (r: PiRecord) => void; reject: (e: Error) => void }>();
	stderr = "";

	constructor(private readonly opts: PiRpcOptions) {
		super();
	}

	get running(): boolean {
		return !!this.proc && this.proc.exitCode === null;
	}

	start(): void {
		const p = spawn(this.opts.bin, this.opts.args, { cwd: this.opts.cwd, env: { ...process.env, ...this.opts.env } as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "pipe"] });
		this.proc = p;
		this.buf = "";
		this.stderr = "";
		p.stdout.setEncoding("utf8");
		p.stdout.on("data", (chunk: string) => this.onData(chunk));
		p.stderr.setEncoding("utf8");
		p.stderr.on("data", (c: string) => {
			this.stderr = (this.stderr + c).slice(-20_000);
		});
		p.on("error", (e) => {
			this.stderr += `\n${e.message}`;
		});
		p.on("close", (code) => {
			for (const w of this.pending.values()) w.reject(new Error("pi exited"));
			this.pending.clear();
			this.emit("exit", { code, stderr: this.stderr });
		});
	}

	private onData(chunk: string): void {
		this.buf += chunk;
		let i: number;
		while ((i = this.buf.indexOf("\n")) >= 0) {
			let line = this.buf.slice(0, i);
			this.buf = this.buf.slice(i + 1);
			if (line.endsWith("\r")) line = line.slice(0, -1);
			if (!line.trim()) continue;
			let rec: PiRecord;
			try {
				rec = JSON.parse(line) as PiRecord;
			} catch {
				continue;
			}
			if (rec.type === "response" && typeof rec.id === "string" && this.pending.has(rec.id)) {
				const w = this.pending.get(rec.id)!;
				this.pending.delete(rec.id);
				w.resolve(rec);
			} else {
				this.emit("record", rec);
			}
		}
	}

	private write(rec: object): void {
		if (!this.proc || !this.running) throw new Error("pi is not running");
		this.proc.stdin.write(`${JSON.stringify(rec)}\n`);
	}

	/** Sends a command and resolves with its data; rejects on `success: false`. */
	command<T = unknown>(type: string, fields: Record<string, unknown> = {}, timeoutMs = 60_000): Promise<T> {
		const id = `h${++this.seq}`;
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`pi did not answer "${type}" in time`));
			}, timeoutMs);
			this.pending.set(id, {
				resolve: (r) => {
					clearTimeout(timer);
					if (r.success === false) reject(new Error(String(r.error ?? `${type} failed`)));
					else resolve(r.data as T);
				},
				reject: (e) => {
					clearTimeout(timer);
					reject(e);
				},
			});
			try {
				this.write({ id, type, ...fields });
			} catch (e) {
				clearTimeout(timer);
				this.pending.delete(id);
				reject(e as Error);
			}
		});
	}

	/** Answers an extension UI dialog. */
	uiResponse(id: string, answer: { value?: string; confirmed?: boolean; cancelled?: boolean }): void {
		this.write({ type: "extension_ui_response", id, ...answer });
	}

	/** Orderly shutdown: close stdin, then SIGTERM after a grace period. */
	async stop(graceMs = 5000): Promise<void> {
		const p = this.proc;
		if (!p || p.exitCode !== null) return;
		await new Promise<void>((resolve) => {
			const t = setTimeout(() => {
				p.kill("SIGTERM");
				resolve();
			}, graceMs);
			p.once("close", () => {
				clearTimeout(t);
				resolve();
			});
			p.stdin.end();
		});
	}
}
