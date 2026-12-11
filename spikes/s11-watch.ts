/**
 * Spike 11: fs.watch on a directory, atomic-rename saves, in-place saves,
 * and ignoring our own writes by content hash.
 * Run: node spikes/s11-watch.ts
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, renameSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "watch-"));
const file = join(dir, "tasks.md");
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
let lastWritten = "";
const seen: string[] = [];
let timer: NodeJS.Timeout | undefined;

writeFileSync(file, "init\n");
const w = watch(dir, (event, name) => {
	if (name !== "tasks.md") return;
	clearTimeout(timer);
	timer = setTimeout(() => {
		let text = "";
		try {
			text = readFileSync(file, "utf8");
		} catch {
			return;
		}
		const h = hash(text);
		seen.push(h === lastWritten ? `self(${event})` : `user:${text.trim()}`);
	}, 100);
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// own write
const own = "generated v1\n";
lastWritten = hash(own);
writeFileSync(file, own);
await sleep(300);
// user in-place edit
writeFileSync(file, "user edit in place\n");
await sleep(300);
// user atomic save (vim/obsidian style)
writeFileSync(join(dir, ".tasks.md.tmp"), "user atomic save\n");
renameSync(join(dir, ".tasks.md.tmp"), file);
await sleep(300);
// burst of writes -> debounced into one
for (let i = 0; i < 5; i++) writeFileSync(file, `burst ${i}\n`);
await sleep(300);
w.close();
console.log(seen);
