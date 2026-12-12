import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { migrations } from "./schema.ts";
import type {
	GrantMode,
	LifecycleAction,
	LifecycleEventRow,
	PathGrantRow,
	SessionSourceRow,
	EdgeRow,
	EdgeType,
	ItemKind,
	ItemRow,
	ModelClass,
	NewItem,
	NewNode,
	NodeRow,
	NodeStatus,
	NodeUpdate,
	VaultKind,
	VaultRow,
	Visibility,
} from "./types.ts";

export class GraphError extends Error {
	constructor(
		readonly rule: string,
		message: string,
	) {
		super(message);
		this.name = "GraphError";
	}
}

/** Node slugs: lowercase letters, digits and dashes, starting with a letter or digit (also a CHECK in schema.ts). */
export const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;

export function slugify(title: string): string {
	const s = title
		.normalize("NFKD")
		.replace(/[̀-ͯ]/g, "")
		.replace(/ß/g, "ss")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48)
		.replace(/-+$/g, "");
	return s || "node";
}

export function newId(prefix: string): string {
	return `${prefix}_${randomBytes(5).toString("hex")}`;
}

const now = () => new Date().toISOString();

type Row = Record<string, SQLInputValue>;

/** SQLite-backed session graph. Enforces the store-level invariants. */
export class GraphStore {
	readonly db: DatabaseSync;

	constructor(path: string) {
		if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
		this.db = new DatabaseSync(path);
		this.db.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
		this.migrate();
	}

	close(): void {
		this.db.close();
	}

	private migrate(): void {
		const version = (this.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
		for (let v = version; v < migrations.length; v++) {
			this.tx(() => {
				this.db.exec(migrations[v]!);
				this.db.exec(`PRAGMA user_version = ${v + 1}`);
			});
		}
	}

	/** Runs fn in one write transaction; inside an open transaction it just joins it. */
	tx<T>(fn: () => T): T {
		if (this.db.isTransaction) return fn();
		this.db.exec("BEGIN IMMEDIATE");
		try {
			const r = fn();
			this.db.exec("COMMIT");
			return r;
		} catch (e) {
			this.db.exec("ROLLBACK");
			throw e;
		}
	}

	// ---------------------------------------------------------------- nodes

	createNode(input: NewNode): NodeRow {
		return this.tx(() => {
			if (input.parentId) this.requireNode(input.parentId);
			let slug: string;
			if (input.slug !== undefined) {
				if (!SLUG_RE.test(input.slug)) {
					throw new GraphError("slug-format", `Slug "${input.slug}" must match ${SLUG_RE} (lowercase letters, digits, dashes).`);
				}
				if (this.getBySlug(input.slug)) throw new GraphError("slug-unique", `Slug "${input.slug}" is already used.`);
				slug = input.slug;
			} else {
				slug = this.uniqueSlug(slugify(input.title));
			}
			const row = {
				id: newId("n"),
				kind: input.kind,
				parent_id: input.parentId ?? null,
				title: input.title,
				slug,
				cwd: input.cwd ? resolve(input.cwd) : null,
				session_file: input.sessionFile ?? null,
				model_class: input.modelClass ?? "medium",
				status: "active",
				created_at: now(),
				private: input.private ? 1 : 0,
			};
			this.db
				.prepare(
					`INSERT INTO node (id, kind, parent_id, title, slug, cwd, session_file, model_class, status, created_at, private)
					 VALUES (:id, :kind, :parent_id, :title, :slug, :cwd, :session_file, :model_class, :status, :created_at, :private)`,
				)
				.run(row);
			return this.requireNode(row.id);
		});
	}

	private uniqueSlug(base: string): string {
		if (!this.getBySlug(base)) return base;
		for (let i = 2; ; i++) {
			const s = `${base}-${i}`;
			if (!this.getBySlug(s)) return s;
		}
	}

	getNode(id: string): NodeRow | undefined {
		return this.db.prepare("SELECT * FROM node WHERE id = ?").get(id) as NodeRow | undefined;
	}

	requireNode(id: string): NodeRow {
		const n = this.getNode(id);
		if (!n) throw new GraphError("known-node", `Unknown node id ${id}.`);
		return n;
	}

	/** Gives a node another slug (its id stays). Same format and uniqueness rules as createNode. */
	setSlug(id: string, slug: string): NodeRow {
		if (!SLUG_RE.test(slug)) throw new GraphError("slug-format", `Slug "${slug}" must match ${SLUG_RE} (lowercase letters, digits, dashes).`);
		const other = this.getBySlug(slug);
		if (other && other.id !== id) throw new GraphError("slug-unique", `Slug "${slug}" is already used${other.status === "archived" ? " (by an archived node)" : ""}.`);
		this.db.prepare("UPDATE node SET slug = ? WHERE id = ?").run(slug, id);
		return this.requireNode(id);
	}

	getBySlug(slug: string): NodeRow | undefined {
		return this.db.prepare("SELECT * FROM node WHERE slug = ?").get(slug) as NodeRow | undefined;
	}

	requireSlug(slug: string): NodeRow {
		const n = this.getBySlug(slug);
		if (!n) throw new GraphError("known-node", `Unknown node "${slug}".`);
		return n;
	}

	getBySessionFile(file: string): NodeRow | undefined {
		return this.db.prepare("SELECT * FROM node WHERE session_file = ?").get(file) as NodeRow | undefined;
	}

	listNodes(filter: { status?: NodeStatus | NodeStatus[]; kind?: string } = {}): NodeRow[] {
		const where: string[] = [];
		const params: SQLInputValue[] = [];
		if (filter.status) {
			const st = Array.isArray(filter.status) ? filter.status : [filter.status];
			where.push(`status IN (${st.map(() => "?").join(",")})`);
			params.push(...st);
		}
		if (filter.kind) {
			where.push("kind = ?");
			params.push(filter.kind);
		}
		const sql = `SELECT * FROM node ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at`;
		return this.db.prepare(sql).all(...params) as unknown as NodeRow[];
	}

	children(id: string | null): NodeRow[] {
		const sql = id === null ? "SELECT * FROM node WHERE parent_id IS NULL" : "SELECT * FROM node WHERE parent_id = ?";
		return this.db.prepare(`${sql} ORDER BY created_at`).all(...(id === null ? [] : [id])) as unknown as NodeRow[];
	}

	/** Ancestors from the parent up to the root. */
	ancestors(id: string): NodeRow[] {
		const out: NodeRow[] = [];
		let cur = this.requireNode(id).parent_id;
		const seen = new Set<string>();
		while (cur) {
			if (seen.has(cur)) throw new GraphError("no-parent-cycle", `Parent cycle detected at ${cur}.`);
			seen.add(cur);
			const n = this.requireNode(cur);
			out.push(n);
			cur = n.parent_id;
		}
		return out;
	}

	/** Path from the root down to the node (inclusive). */
	path(id: string): NodeRow[] {
		return [...this.ancestors(id).reverse(), this.requireNode(id)];
	}

	descendants(id: string): NodeRow[] {
		return this.db
			.prepare(
				`WITH RECURSIVE d(id) AS (SELECT id FROM node WHERE parent_id = ? UNION SELECT n.id FROM node n JOIN d ON n.parent_id = d.id)
				 SELECT node.* FROM node JOIN d ON node.id = d.id ORDER BY created_at`,
			)
			.all(id) as unknown as NodeRow[];
	}

	search(query: string, limit = 20): NodeRow[] {
		const q = `%${query.toLowerCase().replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
		return this.db
			.prepare(
				`SELECT * FROM node WHERE lower(slug) LIKE ? ESCAPE '\\' OR lower(title) LIKE ? ESCAPE '\\'
				 ORDER BY (lower(slug) = ?) DESC, (status = 'archived'), last_active DESC LIMIT ?`,
			)
			.all(q, q, query.toLowerCase(), limit) as unknown as NodeRow[];
	}

	setParent(id: string, parentId: string | null): NodeRow {
		return this.tx(() => {
			this.requireNode(id);
			if (parentId !== null) {
				this.requireNode(parentId);
				if (parentId === id || this.ancestors(parentId).some((a) => a.id === id)) {
					throw new GraphError("no-parent-cycle", "This parent would create a cycle in the node hierarchy.");
				}
			}
			this.db.prepare("UPDATE node SET parent_id = ? WHERE id = ?").run(parentId, id);
			return this.requireNode(id);
		});
	}

	updateNode(id: string, patch: NodeUpdate): NodeRow {
		const map: Record<keyof NodeUpdate, string> = {
			title: "title",
			kind: "kind",
			cwd: "cwd",
			sessionFile: "session_file",
			modelClass: "model_class",
			status: "status",
			summaryL0: "summary_l0",
			summaryL1: "summary_l1",
			summaryL2: "summary_l2",
			tokens: "tokens",
			lastActive: "last_active",
			private: "private",
			summaryAt: "summary_at",
			brief: "brief",
			mergedInto: "merged_into",
		};
		const sets: string[] = [];
		const params: Row = { id };
		for (const [k, col] of Object.entries(map) as [keyof NodeUpdate, string][]) {
			if (patch[k] !== undefined) {
				sets.push(`${col} = :${col}`);
				const v = patch[k];
				params[col] = (typeof v === "boolean" ? (v ? 1 : 0) : v) as SQLInputValue;
			}
		}
		this.requireNode(id);
		if (sets.length) this.db.prepare(`UPDATE node SET ${sets.join(", ")} WHERE id = :id`).run(params);
		return this.requireNode(id);
	}

	/** Records activity after a node turn. */
	touch(id: string, tokens?: number): NodeRow {
		const n = this.requireNode(id);
		return this.updateNode(id, {
			lastActive: now(),
			tokens,
			status: n.status === "dormant" ? "active" : undefined,
		});
	}

	archive(id: string): NodeRow {
		return this.updateNode(id, { status: "archived" });
	}

	/** Throws unless the node may receive focus. */
	assertFocusable(id: string): NodeRow {
		const n = this.requireNode(id);
		if (n.status === "archived") throw new GraphError("no-focus-archived", `Node "${n.slug}" is archived and cannot be focused. Bring it back with node_restore or /restore ${n.slug}.`);
		return n;
	}

	// ---------------------------------------------------------------- edges

	addEdge(fromId: string, toId: string, type: EdgeType, contractId?: string): EdgeRow {
		if ((type as string) === "parent") {
			throw new GraphError("edge-type", "Use node.parent_id for the hierarchy, not an edge.");
		}
		this.requireNode(fromId);
		this.requireNode(toId);
		this.db
			.prepare("INSERT OR IGNORE INTO edge (from_id, to_id, type, contract_id) VALUES (?, ?, ?, ?)")
			.run(fromId, toId, type, contractId ?? null);
		return { from_id: fromId, to_id: toId, type, contract_id: contractId ?? null };
	}

	removeEdge(fromId: string, toId: string, type: EdgeType): void {
		this.db.prepare("DELETE FROM edge WHERE from_id = ? AND to_id = ? AND type = ?").run(fromId, toId, type);
	}

	edges(nodeId: string): EdgeRow[] {
		return this.db.prepare("SELECT * FROM edge WHERE from_id = ? OR to_id = ?").all(nodeId, nodeId) as unknown as EdgeRow[];
	}

	// ---------------------------------------------------------------- items

	addItem(input: NewItem): ItemRow {
		this.requireNode(input.nodeId);
		const row = {
			id: newId("i"),
			node_id: input.nodeId,
			kind: input.kind,
			key: input.key ?? null,
			value: input.value ?? null,
			text: input.text ?? "",
			visibility: input.visibility ?? "private",
			created_at: now(),
		};
		this.tx(() => {
			this.db
				.prepare(
					`INSERT INTO item (id, node_id, kind, key, value, text, visibility, created_at)
					 VALUES (:id, :node_id, :kind, :key, :value, :text, :visibility, :created_at)`,
				)
				.run(row);
			// A property with the same key on the same node is replaced (superseded), not deleted.
			if (input.kind === "property" && input.key) {
				this.db
					.prepare(
						`UPDATE item SET superseded_by = ? WHERE node_id = ? AND kind = 'property' AND key = ? AND id <> ? AND superseded_by IS NULL`,
					)
					.run(row.id, input.nodeId, input.key, row.id);
			}
		});
		return this.getItem(row.id)!;
	}

	getItem(id: string): ItemRow | undefined {
		return this.db.prepare("SELECT * FROM item WHERE id = ?").get(id) as ItemRow | undefined;
	}

	supersedeItem(id: string, byId: string): void {
		if (!this.getItem(id) || !this.getItem(byId)) throw new GraphError("known-item", "Unknown item.");
		this.db.prepare("UPDATE item SET superseded_by = ? WHERE id = ?").run(byId, id);
	}

	/** Current (not superseded) items of the given nodes. */
	listItems(filter: { nodeIds?: string[]; kind?: ItemKind; includeSuperseded?: boolean } = {}): ItemRow[] {
		const where: string[] = [];
		const params: SQLInputValue[] = [];
		if (!filter.includeSuperseded) where.push("superseded_by IS NULL");
		if (filter.nodeIds) {
			if (filter.nodeIds.length === 0) return [];
			where.push(`node_id IN (${filter.nodeIds.map(() => "?").join(",")})`);
			params.push(...filter.nodeIds);
		}
		if (filter.kind) {
			where.push("kind = ?");
			params.push(filter.kind);
		}
		return this.db
			.prepare(`SELECT * FROM item ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at, rowid`)
			.all(...params) as unknown as ItemRow[];
	}

	/** Items a node can see: its own, `parent` items of its direct children, and all `global` items. */
	visibleItems(nodeId: string): ItemRow[] {
		const childIds = this.children(nodeId).map((c) => c.id);
		return this.listItems().filter(
			(i) => i.node_id === nodeId || i.visibility === "global" || (i.visibility === "parent" && childIds.includes(i.node_id)),
		);
	}

	// ---------------------------------------------------------------- rule packs

	pinRules(nodeId: string, pack: string, version: string): void {
		this.requireNode(nodeId);
		this.db
			.prepare("INSERT INTO node_rules (node_id, pack, version) VALUES (?, ?, ?) ON CONFLICT (node_id, pack) DO UPDATE SET version = excluded.version")
			.run(nodeId, pack, version);
	}

	unpinRules(nodeId: string, pack: string): void {
		this.db.prepare("DELETE FROM node_rules WHERE node_id = ? AND pack = ?").run(nodeId, pack);
	}

	/** Packs effective for a node: pins on the node win over pins on ancestors. */
	effectiveRules(nodeId: string): { pack: string; version: string; from: string }[] {
		const out = new Map<string, { pack: string; version: string; from: string }>();
		for (const n of this.path(nodeId).reverse()) {
			const rows = this.db.prepare("SELECT pack, version FROM node_rules WHERE node_id = ?").all(n.id) as {
				pack: string;
				version: string;
			}[];
			for (const r of rows) if (!out.has(r.pack)) out.set(r.pack, { ...r, from: n.slug });
		}
		return [...out.values()];
	}

	// ---------------------------------------------------------------- vaults

	addVault(nodeId: string, path: string, kind: VaultKind): VaultRow {
		const abs = resolve(path);
		const node = this.requireNode(nodeId);
		if (node.kind !== "notes") throw new GraphError("vault-notes-node", "A vault must belong to a notes node.");
		if (this.db.prepare("SELECT 1 FROM vault WHERE path = ?").get(abs)) {
			throw new GraphError("vault-unique", `Vault ${abs} is already registered.`);
		}
		const isFirst = !this.db.prepare("SELECT 1 FROM vault").get();
		const row = { id: newId("v"), node_id: nodeId, path: abs, kind, is_default: isFirst ? 1 : 0, detected_at: now() };
		this.db
			.prepare("INSERT INTO vault (id, node_id, path, kind, is_default, detected_at) VALUES (:id, :node_id, :path, :kind, :is_default, :detected_at)")
			.run(row);
		return this.db.prepare("SELECT * FROM vault WHERE id = ?").get(row.id) as unknown as VaultRow;
	}

	listVaults(): VaultRow[] {
		return this.db.prepare("SELECT * FROM vault ORDER BY detected_at").all() as unknown as VaultRow[];
	}

	vaultForNode(nodeId: string): VaultRow | undefined {
		return this.db.prepare("SELECT * FROM vault WHERE node_id = ?").get(nodeId) as VaultRow | undefined;
	}

	defaultVault(): VaultRow | undefined {
		return this.db.prepare("SELECT * FROM vault WHERE is_default = 1").get() as VaultRow | undefined;
	}

	setDefaultVault(id: string): void {
		this.tx(() => {
			this.db.prepare("UPDATE vault SET is_default = 0").run();
			this.db.prepare("UPDATE vault SET is_default = 1 WHERE id = ?").run(id);
		});
	}

	markVaultStructured(id: string): void {
		this.db.prepare("UPDATE vault SET structured_at = ? WHERE id = ?").run(now(), id);
	}

	// ---------------------------------------------------------------- privacy

	/** A node is private when it or any ancestor is marked private. */
	isPrivate(id: string): boolean {
		return this.path(id).some((n) => n.private === 1);
	}

	/** Grants a path to a node and its descendants. */
	grantPath(nodeId: string, path: string, mode: GrantMode): void {
		this.requireNode(nodeId);
		this.db
			.prepare("INSERT INTO path_grant (node_id, path, mode) VALUES (?, ?, ?) ON CONFLICT (node_id, path) DO UPDATE SET mode = excluded.mode")
			.run(nodeId, resolve(path), mode);
	}

	revokePath(nodeId: string, path: string): boolean {
		return Number(this.db.prepare("DELETE FROM path_grant WHERE node_id = ? AND path = ?").run(nodeId, resolve(path)).changes) > 0;
	}

	/** Grants of the node and its ancestors. */
	effectiveGrants(nodeId: string): PathGrantRow[] {
		const ids = this.path(nodeId).map((n) => n.id);
		const rows = this.db.prepare(`SELECT * FROM path_grant WHERE node_id IN (${ids.map(() => "?").join(",")})`).all(...ids) as unknown as PathGrantRow[];
		return rows;
	}

	// ---------------------------------------------------------------- imported sessions

	addSessionSource(row: Omit<SessionSourceRow, "imported_at">): void {
		this.db
			.prepare(
				`INSERT INTO session_source (path, tool, session_id, node_id, cwd, title, first_prompt, started_at, updated_at, messages, adopted, imported_at)
				 VALUES (:path, :tool, :session_id, :node_id, :cwd, :title, :first_prompt, :started_at, :updated_at, :messages, :adopted, :imported_at)
				 ON CONFLICT (path) DO UPDATE SET title = excluded.title, session_id = COALESCE(excluded.session_id, session_id), updated_at = excluded.updated_at, messages = excluded.messages`,
			)
			.run({ ...row, imported_at: now() } as unknown as Row);
	}

	getSessionSource(path: string): SessionSourceRow | undefined {
		return this.db.prepare("SELECT * FROM session_source WHERE path = ?").get(path) as unknown as SessionSourceRow | undefined;
	}

	sessionSources(nodeId?: string): SessionSourceRow[] {
		const q = nodeId ? "SELECT * FROM session_source WHERE node_id = ? ORDER BY updated_at DESC" : "SELECT * FROM session_source ORDER BY updated_at DESC";
		return (nodeId ? this.db.prepare(q).all(nodeId) : this.db.prepare(q).all()) as unknown as SessionSourceRow[];
	}

	/** Moves an imported or rotated session to another node and sets whether it is the node's live session. */
	setSessionSourceNode(path: string, nodeId: string, adopted?: number): void {
		this.db.prepare("UPDATE session_source SET node_id = ?, adopted = COALESCE(?, adopted) WHERE path = ?").run(nodeId, adopted ?? null, path);
	}

	/** Moves the grant rows of a node from one path to another (same mode). */
	moveGrant(nodeId: string, from: string, to: string): void {
		this.db.prepare("UPDATE path_grant SET path = ? WHERE node_id = ? AND path = ?").run(resolve(to), nodeId, resolve(from));
	}

	/** Grants given to this node itself (not inherited). */
	ownGrants(nodeId: string): PathGrantRow[] {
		return this.db.prepare("SELECT * FROM path_grant WHERE node_id = ? ORDER BY path").all(nodeId) as unknown as PathGrantRow[];
	}

	/** Removes only the index row (used by undo); the session file itself is never touched. */
	removeSessionSource(path: string): void {
		this.db.prepare("DELETE FROM session_source WHERE path = ?").run(path);
	}

	nodeByCwd(cwd: string): NodeRow | undefined {
		return this.db.prepare("SELECT * FROM node WHERE cwd = ? AND status != 'archived' ORDER BY created_at LIMIT 1").get(resolve(cwd)) as unknown as NodeRow | undefined;
	}

	// ---------------------------------------------------------------- lifecycle

	addLifecycleEvent(e: { action: LifecycleAction; nodeId: string; otherId?: string | null; reason: string; undo: unknown; auto?: boolean }): LifecycleEventRow {
		const row = {
			id: newId("e"),
			at: now(),
			action: e.action,
			node_id: e.nodeId,
			other_id: e.otherId ?? null,
			reason: e.reason,
			undo: JSON.stringify(e.undo ?? {}),
			auto: e.auto === false ? 0 : 1,
		};
		this.db
			.prepare("INSERT INTO lifecycle_event (id, at, action, node_id, other_id, reason, undo, auto) VALUES (:id, :at, :action, :node_id, :other_id, :reason, :undo, :auto)")
			.run(row);
		return this.getLifecycleEvent(row.id)!;
	}

	getLifecycleEvent(id: string): LifecycleEventRow | undefined {
		return this.db.prepare("SELECT * FROM lifecycle_event WHERE id = ?").get(id) as LifecycleEventRow | undefined;
	}

	/** Newest first. */
	lifecycleEvents(filter: { nodeId?: string; since?: string; includeUndone?: boolean; limit?: number } = {}): LifecycleEventRow[] {
		const where: string[] = [];
		const params: SQLInputValue[] = [];
		if (filter.nodeId) {
			where.push("(node_id = ? OR other_id = ?)");
			params.push(filter.nodeId, filter.nodeId);
		}
		if (filter.since) {
			where.push("at >= ?");
			params.push(filter.since);
		}
		if (!filter.includeUndone) where.push("undone_at IS NULL");
		params.push(filter.limit ?? 50);
		return this.db
			.prepare(`SELECT * FROM lifecycle_event ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY at DESC, rowid DESC LIMIT ?`)
			.all(...params) as unknown as LifecycleEventRow[];
	}

	/** Not undone events recorded after `id` that involve one of the nodes. */
	lifecycleEventsAfter(id: string, nodeIds: string[]): LifecycleEventRow[] {
		if (!nodeIds.length) return [];
		const ph = nodeIds.map(() => "?").join(",");
		return this.db
			.prepare(
				`SELECT * FROM lifecycle_event WHERE undone_at IS NULL AND rowid > (SELECT rowid FROM lifecycle_event WHERE id = ?)
				 AND (node_id IN (${ph}) OR other_id IN (${ph})) ORDER BY rowid DESC`,
			)
			.all(id, ...nodeIds, ...nodeIds) as unknown as LifecycleEventRow[];
	}

	markUndone(id: string): void {
		this.db.prepare("UPDATE lifecycle_event SET undone_at = ? WHERE id = ?").run(now(), id);
	}

	moveItems(fromId: string, toId: string): string[] {
		const ids = (this.db.prepare("SELECT id FROM item WHERE node_id = ?").all(fromId) as { id: string }[]).map((r) => r.id);
		this.db.prepare("UPDATE item SET node_id = ? WHERE node_id = ?").run(toId, fromId);
		return ids;
	}

	setItemsNode(ids: string[], nodeId: string): void {
		const stmt = this.db.prepare("UPDATE item SET node_id = ? WHERE id = ?");
		for (const id of ids) stmt.run(nodeId, id);
	}

	getMeta(key: string): string | undefined {
		return (this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined)?.value;
	}

	setMeta(key: string, value: string): void {
		this.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(key, value);
	}
}

export type { ModelClass, Visibility };
