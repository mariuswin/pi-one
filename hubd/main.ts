/**
 * hubd: serves the pi-one GUI. Runs the hub as `pi --mode rpc` on the hub session (so the GUI gets
 * the same hub, extension and commands as the terminal), reads the graph directly, and serves the
 * built React app.
 *
 *   node --experimental-transform-types hubd/main.ts [--port N] [--open]
 *
 * Prints `HUBD_READY <url>` once it listens; the URL carries the session token. A second start
 * prints the URL of the running instance and exits. State: ~/.pi/hub/hubd.json (mode 600).
 */
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { GraphStore } from "../core/graph/store.ts";
import { acquireLock, lockHolder } from "../core/lock.ts";
import { hubDir, hubPaths, readHubState } from "../core/paths.ts";
import { loadModelClasses } from "../core/runtime/models.ts";
import { PiRpc } from "./rpc.ts";
import { createHubd } from "./server.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const statePath = () => join(hubDir(), "hubd.json");

function arg(name: string): string | undefined {
	const i = process.argv.indexOf(`--${name}`);
	return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
	const self = acquireLock("hubd", "hubd");
	if (!self.ok) {
		// Already running: hand out its link.
		try {
			const s = JSON.parse(readFileSync(statePath(), "utf8")) as { url: string };
			console.log(`HUBD_READY ${s.url}`);
			if (process.argv.includes("--open")) openBrowser(s.url);
			return;
		} catch {
			console.error(`hubd is running (pid ${self.holder.pid}) but its state file is missing.`);
			process.exit(1);
		}
	}

	const token = randomBytes(24).toString("base64url");
	const graph = new GraphStore(hubPaths.graph());
	let pi: PiRpc | undefined;
	let piError: string | undefined;

	const startPi = async (): Promise<string | undefined> => {
		const holder = lockHolder("hub");
		if (holder && holder.owner !== "gui") {
			piError = `A pi hub session runs in a terminal (pid ${holder.pid}). Close it (or switch it to a node with /open), then press "Start hub".`;
			return piError;
		}
		if (pi?.running) await pi.stop();
		const file = readHubState().hubSessionFile;
		const args = ["--mode", "rpc", ...(file && existsSync(file) ? ["--session", file] : [])];
		const p = new PiRpc({ bin: process.env.PI_HUB_PI_BIN ?? "pi", args, cwd: homedir(), env: { PI_ONE_GUI: "1" } });
		hubd.attachPi(p);
		p.on("exit", ({ code, stderr }) => {
			if (pi === p) piError = `The hub (pi) stopped (code ${code}). ${stderr.trim().split("\n").slice(-3).join(" ")}`;
		});
		p.start();
		pi = p;
		piError = undefined;
		try {
			await p.command("get_state", {}, 30_000);
			// The hub sees everything, so it runs on the trusted model: the `private` class of models.json.
			const priv = loadModelClasses().map.private;
			if (priv) {
				try {
					await p.command("set_model", { provider: priv.provider, modelId: priv.model });
					if (priv.thinking) await p.command("set_thinking_level", { level: priv.thinking });
				} catch (e) {
					piError = `Could not switch the hub to your private model ${priv.provider}/${priv.model}: ${(e as Error).message}`;
				}
			}
		} catch (e) {
			piError = `The hub (pi) did not start: ${(e as Error).message}. ${p.stderr.trim().split("\n").slice(-3).join(" ")}`;
			return piError;
		}
		return undefined;
	};

	const staticDir = process.env.PI_ONE_GUI_DIST ?? join(ROOT, "gui", "dist");
	const hubd = createHubd({ graph, pi: () => pi, token, staticDir, restartPi: startPi, piError: () => piError });
	const port = Number(arg("port") ?? process.env.PI_ONE_GUI_PORT ?? 0);
	await new Promise<void>((r) => hubd.server.listen(port, "127.0.0.1", r));
	const a = hubd.server.address();
	const actual = typeof a === "object" && a ? a.port : port;
	const url = `http://127.0.0.1:${actual}/?token=${token}`;
	writeFileSync(statePath(), JSON.stringify({ pid: process.pid, port: actual, url }, null, 2), { mode: 0o600 });
	chmodSync(statePath(), 0o600);

	const err = await startPi();
	if (err) console.error(err);
	console.log(`HUBD_READY ${url}`);
	if (process.argv.includes("--open")) openBrowser(url);

	let stopping = false;
	const shutdown = async () => {
		if (stopping) process.exit(1);
		stopping = true;
		hubd.server.close();
		await pi?.stop();
		graph.close();
		rmSync(statePath(), { force: true });
		self.release();
		process.exit(0);
	};
	process.on("SIGINT", () => void shutdown());
	process.on("SIGTERM", () => void shutdown());
	// A parent that wants hubd to end with it closes our stdin when it exits.
	if (process.argv.includes("--exit-with-stdin")) {
		process.stdin.resume();
		process.stdin.on("end", () => void shutdown());
	}
}

function openBrowser(url: string): void {
	spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
}

void main();
