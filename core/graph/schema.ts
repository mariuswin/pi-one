/**
 * Schema migrations for graph.sqlite. Append new migrations; never edit old ones.
 *
 * Design note: the node hierarchy lives only in `node.parent_id`. The `edge`
 * table holds the non-tree relations (`depends_on`, `shares`, `references`).
 * One source of truth keeps the cycle check a simple ancestor walk and avoids
 * the two representations drifting apart.
 */
export const migrations: string[] = [
	`
	CREATE TABLE node (
		id            TEXT PRIMARY KEY,
		kind          TEXT NOT NULL,
		parent_id     TEXT REFERENCES node(id),
		title         TEXT NOT NULL,
		slug          TEXT NOT NULL UNIQUE CHECK (slug GLOB '[a-z0-9]*' AND slug NOT GLOB '*[^a-z0-9-]*'),
		cwd           TEXT,
		session_file  TEXT UNIQUE,
		model_class   TEXT NOT NULL DEFAULT 'medium' CHECK (model_class IN ('strong','medium','cheap')),
		status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','dormant','archived')),
		summary_l0    TEXT,
		summary_l1    TEXT,
		summary_l2    TEXT,
		tokens        INTEGER NOT NULL DEFAULT 0,
		last_active   TEXT,
		created_at    TEXT NOT NULL
	);
	CREATE INDEX node_parent ON node(parent_id);

	CREATE TABLE contract (
		id             TEXT PRIMARY KEY,
		topics         TEXT NOT NULL DEFAULT '[]',
		level          TEXT NOT NULL CHECK (level IN ('L0','L1','L2','items')),
		direction      TEXT NOT NULL CHECK (direction IN ('push','pull')),
		budget_tokens  INTEGER,
		privacy        TEXT
	);

	CREATE TABLE edge (
		from_id      TEXT NOT NULL REFERENCES node(id),
		to_id        TEXT NOT NULL REFERENCES node(id),
		type         TEXT NOT NULL CHECK (type IN ('depends_on','shares','references')),
		contract_id  TEXT REFERENCES contract(id),
		PRIMARY KEY (from_id, to_id, type),
		CHECK (from_id <> to_id)
	);

	CREATE TABLE item (
		id             TEXT PRIMARY KEY,
		node_id        TEXT NOT NULL REFERENCES node(id),
		kind           TEXT NOT NULL CHECK (kind IN ('fact','decision','todo','preference','property')),
		key            TEXT,
		value          TEXT,
		text           TEXT NOT NULL DEFAULT '',
		visibility     TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private','parent','global')),
		superseded_by  TEXT REFERENCES item(id),
		created_at     TEXT NOT NULL
	);
	CREATE INDEX item_node ON item(node_id);

	CREATE TABLE node_rules (
		node_id  TEXT NOT NULL REFERENCES node(id),
		pack     TEXT NOT NULL,
		version  TEXT NOT NULL,
		PRIMARY KEY (node_id, pack)
	);

	CREATE TABLE vault (
		id             TEXT PRIMARY KEY,
		node_id        TEXT NOT NULL UNIQUE REFERENCES node(id),
		path           TEXT NOT NULL UNIQUE,
		kind           TEXT NOT NULL CHECK (kind IN ('obsidian','plain','other')),
		is_default     INTEGER NOT NULL DEFAULT 0,
		detected_at    TEXT NOT NULL,
		structured_at  TEXT
	);
	`,
];
