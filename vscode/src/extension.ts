/**
 * pi-one in VS Code: one webview panel with the pi-one chat (the hub and its nodes), built from
 * the same React code as the desktop GUI (gui/src/webview.tsx → media/). The page talks to hubd
 * directly; the extension only finds hubd, builds the page and opens files the chat points at.
 */
import { randomBytes } from "node:crypto";
import { existsSync, unwatchFile, watchFile } from "node:fs";
import { join } from "node:path";
import * as vscode from "vscode";
import { chatHtml, type HubAddress, hubDir, missingHtml, parseStartLink, readHubdState, resolveChatPath } from "./hub";

const VIEW = "piOne.chat";
const LINK_KEY = "piOne.startLink";

type FromWebview = { type: "ready" } | { type: "retry" } | { type: "connect" } | { type: "openFile"; path: string; line?: number; diff?: boolean; cwd?: string | null };

let panel: vscode.WebviewPanel | undefined;
/** What the panel shows now, so a changed hubd.json re-renders only when the address changed. */
let shown: string | undefined;

export function activate(ctx: vscode.ExtensionContext): void {
	const dir = () => hubDir(vscode.workspace.getConfiguration("piOne").get<string>("hubDir"));

	const address = async (): Promise<HubAddress | undefined> => {
		const link = await ctx.secrets.get(LINK_KEY);
		const manual = link ? parseStartLink(link) : undefined;
		return manual ? { ...manual, source: "link" } : readHubdState(dir());
	};

	const render = async (force = false) => {
		if (!panel) return;
		const hub = await address();
		const key = hub ? `${hub.base} ${hub.token}` : "none";
		if (!force && key === shown) return;
		shown = key;
		const nonce = randomBytes(16).toString("base64");
		const media = vscode.Uri.joinPath(ctx.extensionUri, "media");
		if (!hub) {
			panel.webview.html = missingHtml({ nonce, hubDir: dir() });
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
		p.webview.onDidReceiveMessage((m: FromWebview) => {
			if (m.type === "retry") void render(true);
			else if (m.type === "connect") void vscode.commands.executeCommand("piOne.connect");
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

	// A restarted hubd has a new port and token: follow it.
	const state = join(dir(), "hubd.json");
	watchFile(state, { interval: 2000 }, () => void render());
	ctx.subscriptions.push({ dispose: () => unwatchFile(state) });
}

export function deactivate(): void {
	panel = undefined;
}
