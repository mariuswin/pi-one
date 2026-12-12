/**
 * pi-one in VS Code: one webview panel with the pi-one chat (the hub and its nodes), built from
 * the same React code as the desktop GUI (gui/src/webview.tsx → media/). The page talks to hubd
 * directly; the extension only finds hubd, builds the page and opens files the chat points at.
 */
import { randomBytes } from "node:crypto";
import { existsSync, type FSWatcher, statSync, unwatchFile, watch, watchFile } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as vscode from "vscode";
import { logTail, spawnFirst } from "./autostart.ts";
import { chatHtml, type HubAddress, hubDir, missingHtml, parseStartLink, readHubdState, resolveChatPath, startCandidates } from "./hub.ts";

/** How long a started hubd may take to write hubd.json before the panel gives up. */
const START_TIMEOUT_MS = 15_000;

const VIEW = "piOne.chat";
const LINK_KEY = "piOne.startLink";

type FromWebview = { type: "ready" } | { type: "retry" } | { type: "connect" } | { type: "connection"; open: boolean } | { type: "openFile"; path: string; line?: number; diff?: boolean; cwd?: string | null };

let panel: vscode.WebviewPanel | undefined;
/** What the panel shows now, so a changed hubd.json re-renders only when the address changed. */
let shown: string | undefined;

/** The hub the extension started: in flight (`until` set) or failed (`error` set). */
let start: { label: string; until?: number; error?: string; log: string; logFrom: number; timer?: ReturnType<typeof setInterval> } | undefined;

export function activate(ctx: vscode.ExtensionContext): void {
	const config = () => vscode.workspace.getConfiguration("piOne");
	const dir = () => hubDir(config().get<string>("hubDir"));

	const address = async (): Promise<{ hub?: HubAddress; manual: boolean }> => {
		const link = await ctx.secrets.get(LINK_KEY);
		const manual = link ? parseStartLink(link) : undefined;
		return manual ? { hub: { ...manual, source: "link" }, manual: true } : { hub: readHubdState(dir()), manual: false };
	};

	/**
	 * No hub found: start one (once; Retry starts again after a failure) and watch for its
	 * hubd.json. The panel shows "starting…" meanwhile and the instructions if it does not come up.
	 */
	const autoStart = async () => {
		if (start?.until || start?.error || !config().get<boolean>("autoStart", true)) return;
		const log = join(tmpdir(), "pi-one-vscode-hubd.log");
		let logFrom = 0;
		try {
			logFrom = statSync(log).size;
		} catch {
			// new log
		}
		const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
		const cands = startCandidates({ setting: config().get("hubStartCommand"), folders });
		start = { label: cands[0]?.label ?? "", until: Date.now() + START_TIMEOUT_MS, log, logFrom };
		if (!cands.length) {
			start = { label: "", log, logFrom, error: "Nothing to start the hub with: no piOne.hubStartCommand, no pi-one-hubd or pi-one-gui on PATH, and no pi-one checkout (PI_ONE_DIR or an open folder) with node on PATH." };
			return void render(true);
		}
		// A custom hubDir must reach the hubd we start, or it would write hubd.json elsewhere.
		const env = config().get<string>("hubDir")?.trim() ? { ...process.env, PI_HUB_DIR: dir() } : process.env;
		const { started, errors } = await spawnFirst(cands, { log, env });
		if (!started) {
			start = { label: "", log, logFrom, error: `Could not start the hub: ${errors.join("; ")}` };
			return void render(true);
		}
		start.label = started.cmd.label;
		started.child.once("exit", (code) => {
			// hubd exits at once (code 0) when another one runs; that one is found through hubd.json.
			if (code && start?.until) {
				fail(`${started.cmd.label} exited with code ${code}.`);
			}
		});
		void render(true);
		start.timer = setInterval(() => {
			if (readHubdState(dir())) return void render();
			if (start?.until && Date.now() > start.until) fail(`Started ${start.label}, but no hub appeared within ${START_TIMEOUT_MS / 1000} s.`);
		}, 500);
	};

	const fail = (error: string) => {
		if (!start) return;
		if (start.timer) clearInterval(start.timer);
		start = { label: start.label, log: start.log, logFrom: start.logFrom, error };
		void render(true);
	};

	const render = async (force = false) => {
		if (!panel) return;
		const { hub, manual } = await address();
		if (hub && start) {
			// The hub is up (ours or another): the start attempt is over.
			if (start.timer) clearInterval(start.timer);
			start = undefined;
		}
		if (!hub && !manual && !start) void autoStart();
		const key = hub ? `${hub.base} ${hub.token}` : start?.until ? `starting ${start.label}` : `none ${start?.error ?? ""}`;
		if (!force && key === shown) return;
		shown = key;
		const nonce = randomBytes(16).toString("base64");
		const media = vscode.Uri.joinPath(ctx.extensionUri, "media");
		if (!hub) {
			panel.webview.html = start?.until
				? missingHtml({ nonce, hubDir: dir(), starting: start.label || "…" })
				: missingHtml({ nonce, hubDir: dir(), error: start?.error, log: start?.error ? logTail(start.log, start.logFrom) || undefined : undefined });
			return;
		}
		if (!existsSync(join(media.fsPath, "webview.js"))) {
			panel.webview.html = missingHtml({ nonce, hubDir: dir(), error: "The chat bundle is missing from this build (media/webview.js); run npm run vscode:build in the pi-one folder." });
			return;
		}
		const w = panel.webview;
		panel.webview.html = chatHtml({
			hub,
			nonce,
			cspSource: w.cspSource,
			scriptUri: w.asWebviewUri(vscode.Uri.joinPath(media, "webview.js")).toString(),
			styleUri: w.asWebviewUri(vscode.Uri.joinPath(media, "webview.css")).toString(),
		});
	};

	const openFile = async (m: Extract<FromWebview, { type: "openFile" }>) => {
		const path = resolveChatPath(m.path, m.cwd, vscode.workspace.workspaceFolders?.[0]?.uri.fsPath);
		if (!existsSync(path)) return void vscode.window.showWarningMessage(`pi-one: ${path} does not exist.`);
		const uri = vscode.Uri.file(path);
		if (m.diff) {
			try {
				await vscode.commands.executeCommand("git.openChange", uri);
				return;
			} catch {
				// not in a git repository VS Code knows: open the file instead
			}
		}
		const line = Math.max(0, (m.line ?? 1) - 1);
		await vscode.window.showTextDocument(uri, { viewColumn: vscode.ViewColumn.Beside, preview: true, selection: new vscode.Range(line, 0, line, 0) });
	};

	const setup = (p: vscode.WebviewPanel) => {
		panel = p;
		shown = undefined;
		p.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(ctx.extensionUri, "media")] };
		p.iconPath = vscode.Uri.joinPath(ctx.extensionUri, "icon.png");
		p.onDidDispose(() => {
			if (panel === p) panel = undefined;
		});
		// Coming back to the panel re-checks the hub (it may have started or stopped meanwhile).
		p.onDidChangeViewState(() => p.visible && void render());
		p.webview.onDidReceiveMessage((m: FromWebview) => {
			if (m.type === "retry") {
				// Retry also tries the automatic start again after a failed one.
				if (start?.error) start = undefined;
				void render(true);
			}
			else if (m.type === "connect") void vscode.commands.executeCommand("piOne.connect");
			// The chat lost hubd: if its process is gone (crashed, hubd.json left behind), this
			// switches to "starting" and brings up a new one; a short drop just reconnects.
			else if (m.type === "connection" && !m.open) setTimeout(() => void render(), 1000);
			else if (m.type === "openFile" && typeof m.path === "string") void openFile(m);
		});
		void render(true);
	};

	ctx.subscriptions.push(
		vscode.commands.registerCommand("piOne.openChat", () => {
			if (panel) return panel.reveal();
			setup(vscode.window.createWebviewPanel(VIEW, "pi-one", vscode.ViewColumn.One, { enableScripts: true, retainContextWhenHidden: true }));
		}),
		vscode.commands.registerCommand("piOne.connect", async () => {
			const link = await vscode.window.showInputBox({
				title: "pi-one: hubd start link",
				prompt: "The link hubd prints (HUBD_READY http://127.0.0.1:PORT/?token=…). Leave empty to find the running hubd automatically again.",
				password: true,
				ignoreFocusOut: true,
				validateInput: (v) => (!v.trim() || parseStartLink(v) ? undefined : "Expected http://127.0.0.1:PORT/?token=…"),
			});
			if (link === undefined) return;
			if (link.trim()) await ctx.secrets.store(LINK_KEY, link.trim());
			else await ctx.secrets.delete(LINK_KEY);
			if (panel) void render(true);
			else void vscode.commands.executeCommand("piOne.openChat");
		}),
		// After a window reload VS Code brings the panel back.
		vscode.window.registerWebviewPanelSerializer(VIEW, {
			async deserializeWebviewPanel(p: vscode.WebviewPanel) {
				setup(p);
			},
		}),
	);

	// hubd appearing, restarting (new port and token) or stopping changes hubd.json: follow it. The
	// folder is watched (hubd.json may not exist yet), with a slow poll as a fallback for file
	// systems without change events; both only re-render when the address changed.
	let timer: ReturnType<typeof setTimeout> | undefined;
	const changed = () => {
		clearTimeout(timer);
		timer = setTimeout(() => void render(), 300);
	};
	let watcher: FSWatcher | undefined;
	const watchDir = () => {
		watcher?.close();
		try {
			watcher = watch(dir(), (_e, name) => (!name || String(name).startsWith("hubd")) && changed());
			watcher.on("error", () => (watcher = undefined));
		} catch {
			watcher = undefined; // the folder does not exist yet; the poll below covers it
		}
	};
	watchDir();
	const state = () => join(dir(), "hubd.json");
	let polled = state();
	watchFile(polled, { interval: 3000 }, changed);
	ctx.subscriptions.push(
		vscode.workspace.onDidChangeConfiguration((e) => {
			if (!e.affectsConfiguration("piOne.hubDir")) return;
			unwatchFile(polled);
			polled = state();
			watchFile(polled, { interval: 3000 }, changed);
			watchDir();
			void render(true);
		}),
		{
			dispose: () => {
				watcher?.close();
				unwatchFile(polled);
				clearTimeout(timer);
				if (start?.timer) clearInterval(start.timer);
			},
		},
	);
}

export function deactivate(): void {
	panel = undefined;
}
