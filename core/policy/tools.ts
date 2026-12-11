/**
 * Node versions of pi's built-in tools. They replace the built-ins by name in node sessions:
 * - read, edit, write, ls, grep check every path pi resolves (in their file operations, so `~`,
 *   `@` prefixes and relative paths are already resolved) against the node's allowlist;
 * - find checks its search folder the same way pi resolves it;
 * - bash runs in the sandbox.
 */
import { createReadStream, existsSync, readdirSync, statSync } from "node:fs";
import { access, mkdir, open, readFile, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import {
	createBashToolDefinition,
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLocalBashOperations,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { AccessError, checkPath, checkPathAsync, isDenied, type NodeAccess, within } from "./access.ts";
import { sandboxedBash } from "./sandbox.ts";

type AnyTool = ToolDefinition<any, any, any>;

/** Same normalization as pi's resolveToCwd: strip "@", unicode spaces → space, expand "~". */
export function resolveLikePi(path: string, cwd: string): string {
	let p = path.replace(/[  -   　]/g, " ");
	if (p.startsWith("@")) p = p.slice(1);
	if (p === "~") p = homedir();
	else if (p.startsWith("~/")) p = homedir() + p.slice(1);
	return isAbsolute(p) ? resolve(p) : resolve(cwd, p);
}

async function imageMime(path: string): Promise<string | null> {
	const fh = await open(path, "r");
	try {
		const b = Buffer.alloc(12);
		await fh.read(b, 0, 12, 0);
		if (b.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return "image/png";
		if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
		if (b.subarray(0, 4).toString("latin1") === "GIF8") return "image/gif";
		if (b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
		if (b.subarray(0, 2).toString("latin1") === "BM") return "image/bmp";
		return null;
	} finally {
		await fh.close();
	}
}

export function nodeBuiltinTools(a: NodeAccess, slug: string): AnyTool[] {
	const cwd = a.root;
	const r = (p: string) => checkPath(a, p, cwd, false, slug);
	const w = (p: string) => checkPathAsync(a, p, cwd, true, slug);
	/** rg and fd search hidden files too: a search folder must not contain private or hidden folders. */
	const searchRoot = (p: string) => {
		const dir = r(p);
		const inside = a.hidden.filter((h) => h !== dir && within(h, dir));
		if (inside.length) {
			throw new AccessError("search-too-broad", `${dir} contains private or hidden folders (${inside.length}). Search a narrower folder, e.g. a project folder.`);
		}
		return dir;
	};

	const read = createReadToolDefinition(cwd, {
		operations: {
			readFile: async (p) => readFile(r(p)),
			access: async (p) => access(r(p), constants.R_OK),
			createReadStream: (p) => createReadStream(r(p)),
			detectImageMimeType: async (p) => imageMime(r(p)),
		},
	});
	const edit = createEditToolDefinition(cwd, {
		operations: {
			readFile: async (p) => readFile(await w(p)),
			writeFile: async (p, c) => writeFile(await w(p), c, "utf-8"),
			access: async (p) => access(await w(p), constants.R_OK | constants.W_OK),
		},
	});
	const write = createWriteToolDefinition(cwd, {
		operations: {
			writeFile: async (p, c) => writeFile(await w(p), c, "utf-8"),
			mkdir: async (d) => {
				await mkdir(await w(d), { recursive: true });
			},
		},
	});
	const ls = createLsToolDefinition(cwd, {
		operations: {
			exists: (p) => existsSync(r(p)),
			// Entry metadata only (directory or not); listing itself is checked via readdir.
			stat: (p) => statSync(p),
			readdir: (p) => readdirSync(r(p)),
		},
	});
	const grepBase = createGrepToolDefinition(cwd, { operations: { isDirectory: (p) => statSync(r(p)).isDirectory() && !!searchRoot(p) } }) as AnyTool;
	const grep: AnyTool = {
		...grepBase,
		async execute(id, params, signal, onUpdate, ctx) {
			// Checked here as well so the model gets the rule, not grep's "Path not found".
			const target = resolveLikePi((params as { path?: string }).path || ".", ctx?.cwd || cwd);
			if (statSync(r(target), { throwIfNoEntry: false })?.isDirectory()) searchRoot(target);
			const result = await grepBase.execute(id, params, signal, onUpdate, ctx);
			// rg may read protected files (.env …) inside allowed folders: drop those lines.
			return {
				...result,
				content: result.content.map((c) =>
					c.type === "text" ? { ...c, text: c.text.split("\n").filter((l) => !isDenied(l.split(/[:-]\d+[:-]/)[0] ?? "", a.deny)).join("\n") } : c,
				),
			};
		},
	};
	const findBase = createFindToolDefinition(cwd) as AnyTool;
	const find: AnyTool = {
		...findBase,
		async execute(id, params, signal, onUpdate, ctx) {
			const p = params as { path?: string };
			searchRoot(resolveLikePi(p.path || ".", ctx?.cwd || cwd));
			return findBase.execute(id, params, signal, onUpdate, ctx);
		},
	};
	const ops = a.policy.sandbox === "off" ? createLocalBashOperations() : sandboxedBash(a);
	return [read, ls, find, grep, edit, write, createBashToolDefinition(cwd, { operations: ops })];
}
