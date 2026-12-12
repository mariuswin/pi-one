/**
 * Finding hubd and building the webview page. No `vscode` import here, so the tests can load it.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export interface HubAddress {
	/** http://127.0.0.1:PORT */
	base: string;
	token: string;
	/** Where it came from, for messages. */
	source: "link" | "hubd.json";
}

/** hubd's start link (http://127.0.0.1:PORT/?token=…) → base URL and token; only loopback hosts. */
export function parseStartLink(link: string): Omit<HubAddress, "source"> | undefined {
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
		const a = parseStartLink(s.url);
		return a && { ...a, source: "hubd.json" };
	} catch {
		return undefined;
	}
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
export function chatHtml(o: { hub: HubAddress; cspSource: string; scriptUri: string; styleUri: string; nonce: string }): string {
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
<title>pi-one</title>
</head>
<body>
<div id="root" data-hub="${esc(o.hub.base)}" data-token="${esc(o.hub.token)}"></div>
<script type="module" nonce="${o.nonce}" src="${esc(o.scriptUri)}"></script>
</body>
</html>`;
}

/** Shown when no hubd is found: how to start one, and two buttons. */
export function missingHtml(o: { nonce: string; hubDir: string; error?: string }): string {
	const csp = `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${o.nonce}'`;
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
<h2>pi-one: no hub found</h2>
${o.error ? `<p class="err">${esc(o.error)}</p>` : ""}
<p>Start pi-one's hubd first: the desktop app (<code>pi-one-gui</code>), or <code>npm run hubd</code> in the pi-one folder. The chat finds it through <code>${esc(join(o.hubDir, "hubd.json"))}</code>.</p>
<p>Or paste hubd's start link (<code>http://127.0.0.1:PORT/?token=…</code>) with <em>Connect…</em>.</p>
<p><button id="retry">Retry</button><button id="connect">Connect…</button></p>
<script nonce="${o.nonce}">
const vscode = acquireVsCodeApi();
document.getElementById("retry").onclick = () => vscode.postMessage({ type: "retry" });
document.getElementById("connect").onclick = () => vscode.postMessage({ type: "connect" });
</script>
</body>
</html>`;
}
