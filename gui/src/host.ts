/**
 * What the page can ask of the program around it. The browser and the desktop app have no host
 * (everything stays as it was); the VS Code webview sets one, so file paths in the chat open in
 * the editor (and, with Alt, as a git diff).
 */
export interface Host {
	openFile(path: string, opts?: { line?: number; diff?: boolean; cwd?: string | null }): void;
}

let host: Host | undefined;
/** Folder that relative paths in the chat belong to (the open node's folder). */
let cwd: string | null = null;

export function setHost(h: Host | undefined): void {
	host = h;
}

export function setHostCwd(dir: string | null): void {
	cwd = dir;
}

export const hasHost = () => !!host;

/**
 * A file path as agents write it: absolute (/…, ~/…) or relative with a folder or an extension,
 * optionally with :line or :line:col. No spaces, no URL schemes.
 */
const PATH = /^(~?\/|\.{1,2}\/)?[\w.@+-]+(\/[\w.@+-]+)*(\.[A-Za-z0-9]{1,8})?(:\d+(:\d+)?)?$/;

export function parsePathRef(text: string): { path: string; line?: number } | undefined {
	const t = text.trim();
	if (!t || t.length > 400 || /^[a-z][a-z0-9+.-]*:\/\//i.test(t) || !PATH.test(t)) return undefined;
	const m = /^(.*?)(?::(\d+)(?::\d+)?)?$/.exec(t)!;
	const path = m[1]!;
	// A bare word ("index", "1.5") is not a path: it needs a slash or a file extension.
	if (!path.includes("/") && !/\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(path)) return undefined;
	return { path, ...(m[2] ? { line: Number(m[2]) } : {}) };
}

/** Opens a path in the host; false when there is no host or the text is not a path. */
export function openInHost(text: string, opts: { diff?: boolean } = {}): boolean {
	const ref = host && parsePathRef(text.replace(/^file:\/\//, ""));
	if (!host || !ref) return false;
	host.openFile(ref.path, { line: ref.line, diff: opts.diff, cwd });
	return true;
}
