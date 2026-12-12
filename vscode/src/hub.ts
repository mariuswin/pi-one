/**
 * Finding hubd and building the webview page. No `vscode` import here, so the tests can load it.
 */
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";

export interface HubAddress {
	/** http://127.0.0.1:PORT */
	base: string;
	token: string;
}

/** hubd's start link (http://127.0.0.1:PORT/?token=…) → base URL and token; only loopback hosts. */
export function parseStartLink(link: string): HubAddress | undefined {
	let u: URL;
	try {
		u = new URL(link.trim());
	} catch {
		return undefined;
	}
	const token = u.searchParams.get("token");
	if (u.protocol !== "http:" || !token || !["127.0.0.1", "localhost"].includes(u.hostname)) return undefined;
	return { base: `${u.protocol}//${u.host}`, token };
}

/**
 * Whether a chat page talks to the wrong hub: it reports the address it was built with, and hubd
 * may have restarted since (new port or token) or be gone. Such a page is rebuilt, whatever the
 * extension believes it last rendered.
 */
export function pageIsStale(page: { base?: string; token?: string }, hub: HubAddress | undefined): boolean {
	return !hub || hub.base !== page.base || hub.token !== page.token;
}

export function hubDir(setting?: string): string {
	const d = setting?.trim() || process.env.PI_HUB_DIR || join(homedir(), ".pi", "hub");
	return d.startsWith("~/") ? join(homedir(), d.slice(2)) : d;
}

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === "EPERM";
	}
};

/** The running hubd from its state file (written 0600 by hubd/main.ts), if its process lives. */
export function readHubdState(dir: string): HubAddress | undefined {
	try {
		const s = JSON.parse(readFileSync(join(dir, "hubd.json"), "utf8")) as { pid?: number; url?: string };
		if (typeof s.pid !== "number" || typeof s.url !== "string" || !alive(s.pid)) return undefined;
		return parseStartLink(s.url);
	} catch {
		return undefined;
	}
}

/** An executable on PATH (like `which`). */
export function which(bin: string, path = process.env.PATH ?? ""): string | undefined {
	for (const dir of path.split(delimiter)) {
		if (!dir) continue;
		const p = join(dir, bin);
		try {
			accessSync(p, constants.X_OK);
			return p;
		} catch {
			// not here
		}
	}
	return undefined;
}

/** How to start hubd: an argv (no shell) or one shell command line. */
export interface StartCommand {
	argv: string[];
	shell?: boolean;
	/** For messages: where this choice came from. */
	label: string;
}

/**
 * What to run when no hubd is found, best first:
 * 1. the `piOne.hubStartCommand` setting (a shell command line, or an argv array);
 * 2. `pi-one-hubd` on PATH (the Nix package's headless hubd);
 * 3. a pi-one checkout (PI_ONE_DIR, or an open workspace folder that is one) with `node` on PATH;
 * 4. `pi-one-gui` on PATH: the desktop window, which starts hubd and keeps it while it is open.
 * hubd started this way keeps running after VS Code closes (only the window variant ties it to
 * its window); a second start finds the running one through its lock and exits.
 */
export function startCandidates(o: { setting?: unknown; folders?: string[]; env?: NodeJS.ProcessEnv }): StartCommand[] {
	const env = o.env ?? process.env;
	const out: StartCommand[] = [];
	const s = o.setting;
	if (typeof s === "string" && s.trim()) out.push({ argv: [s.trim()], shell: true, label: "piOne.hubStartCommand" });
	else if (Array.isArray(s) && s.length && s.every((x) => typeof x === "string" && x)) out.push({ argv: s as string[], label: "piOne.hubStartCommand" });
	const hubd = which("pi-one-hubd", env.PATH);
	if (hubd) out.push({ argv: [hubd], label: "pi-one-hubd" });
	const node = which("node", env.PATH);
	if (node) {
		for (const dir of [env.PI_ONE_DIR, ...(o.folders ?? [])]) {
			const main = dir && join(dir, "hubd", "main.ts");
			if (main && existsSync(main) && existsSync(join(dir, "node_modules"))) {
				out.push({ argv: [node, "--experimental-transform-types", "--no-warnings", main], label: `node ${main}` });
				break;
			}
		}
	}
	const gui = which("pi-one-gui", env.PATH);
	if (gui) out.push({ argv: [gui], label: "pi-one-gui (desktop window)" });
	return out;
}

/** A path from the chat → absolute path (~ → home; relative → the node folder, else the workspace). */
export function resolveChatPath(p: string, cwd: string | null | undefined, workspace: string | undefined): string {
	const path = p.replace(/^file:\/\//, "");
	if (path === "~" || path.startsWith("~/")) return join(homedir(), path.slice(1));
	if (isAbsolute(path)) return path;
	return resolve(cwd || workspace || homedir(), path);
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * The webview page: the chat bundle with hubd's address in data attributes. The CSP allows
 * scripts only from the extension (entry by nonce, lazy chunks by source) and network only to
 * that hubd.
 */
/** The page of a panel (chat or graph): its entry script, the shared stylesheet and hubd's address in #root. */
export function chatHtml(o: { hub: HubAddress; cspSource: string; scriptUri: string; styleUri: string; nonce: string; title?: string }): string {
	const ws = o.hub.base.replace(/^http/, "ws");
	const csp = [
		"default-src 'none'",
		`script-src ${o.cspSource} 'nonce-${o.nonce}'`,
		`style-src ${o.cspSource} 'unsafe-inline'`,
		`img-src ${o.cspSource} ${o.hub.base} data: blob: https:`,
		`font-src ${o.cspSource} data:`,
		`connect-src ${o.hub.base} ${ws}`,
	].join("; ");
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${esc(csp)}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${esc(o.styleUri)}">
<title>${esc(o.title ?? "pi-one")}</title>
</head>
<body>
<div id="root" data-hub="${esc(o.hub.base)}" data-token="${esc(o.hub.token)}"></div>
<script type="module" nonce="${o.nonce}" src="${esc(o.scriptUri)}"></script>
</body>
</html>`;
}

/**
 * Shown while there is no hub: "starting the hub…" (with what was started), or how to start one,
 * with a Retry button.
 */
export function missingHtml(o: { nonce: string; hubDir: string; error?: string; starting?: string; log?: string }): string {
	const csp = `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${o.nonce}'`;
	const body = o.starting
		? `<h2>pi-one: starting the hub…</h2>
<p>No running hubd was found, so the extension started one: <code>${esc(o.starting)}</code>. The chat opens as soon as it is ready.</p>`
		: `<h2>pi-one: no hub found</h2>
${o.error ? `<p class="err">${esc(o.error)}</p>` : ""}
${o.log ? `<p>Output of the start attempt: <code>${esc(o.log)}</code></p>` : ""}
<p>Set <code>piOne.hubStartCommand</code> to the command that starts hubd, or start it yourself: the desktop app (<code>pi-one-gui</code>), or <code>npm run hubd</code> in the pi-one folder. The chat finds a running hubd through <code>${esc(join(o.hubDir, "hubd.json"))}</code> on its own.</p>
<p><button id="retry">Retry</button></p>`;
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${esc(csp)}">
<style>
body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 2rem; max-width: 40rem; line-height: 1.5; }
code { font-family: var(--vscode-editor-font-family); }
button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; border-radius: 4px; padding: 0.4rem 0.9rem; margin-right: 0.5rem; cursor: pointer; }
.err { color: var(--vscode-errorForeground); }
</style>
</head>
<body>
${body}
<script nonce="${o.nonce}">
const vscode = acquireVsCodeApi();
const retry = document.getElementById("retry");
if (retry) retry.onclick = () => vscode.postMessage({ type: "retry" });
</script>
</body>
</html>`;
}
