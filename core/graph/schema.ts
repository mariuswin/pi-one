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
	// 2: privacy boundary and session import.
	`
	ALTER TABLE node ADD COLUMN private INTEGER NOT NULL DEFAULT 0;

	CREATE TABLE path_grant (
		node_id  TEXT NOT NULL REFERENCES node(id),
		path     TEXT NOT NULL,
		mode     TEXT NOT NULL CHECK (mode IN ('ro','rw')),
		PRIMARY KEY (node_id, path)
	);

	CREATE TABLE session_source (
		path          TEXT PRIMARY KEY,
		tool          TEXT NOT NULL CHECK (tool IN ('pi','claude')),
		session_id    TEXT,
		node_id       TEXT NOT NULL REFERENCES node(id),
		cwd           TEXT NOT NULL,
		title         TEXT,
		first_prompt  TEXT,
		started_at    TEXT,
		updated_at    TEXT,
		messages      INTEGER NOT NULL DEFAULT 0,
		adopted       INTEGER NOT NULL DEFAULT 0,
		imported_at   TEXT NOT NULL
	);
	CREATE INDEX session_source_node ON session_source(node_id);
	`,
	// 3: automatic session management (lifecycle). Session files are never changed; every action is a
	// row change recorded in lifecycle_event together with the data needed to undo it.
	`
	ALTER TABLE node ADD COLUMN summary_at TEXT;
	ALTER TABLE node ADD COLUMN brief TEXT;
	ALTER TABLE node ADD COLUMN merged_into TEXT REFERENCES node(id);
	UPDATE node SET summary_at = COALESCE(last_active, created_at) WHERE summary_l0 IS NOT NULL;

	CREATE TABLE lifecycle_event (
		id         TEXT PRIMARY KEY,
		at         TEXT NOT NULL,
		action     TEXT NOT NULL CHECK (action IN ('dormant','archive','restore','merge','split','compact')),
		node_id    TEXT NOT NULL REFERENCES node(id),
		other_id   TEXT REFERENCES node(id),
		reason     TEXT NOT NULL,
		undo       TEXT NOT NULL DEFAULT '{}',
		auto       INTEGER NOT NULL DEFAULT 1,
		undone_at  TEXT
	);
	CREATE INDEX lifecycle_event_node ON lifecycle_event(node_id);

	CREATE TABLE meta (
		key    TEXT PRIMARY KEY,
		value  TEXT NOT NULL
	);
	`,
	// 4: deliberate graph repairs (bin/pi-one-admin.ts) are recorded and undoable like the automatic
	// actions. SQLite cannot change a CHECK constraint in place, so the table is rebuilt.
	`
	CREATE TABLE lifecycle_event_v4 (
		id         TEXT PRIMARY KEY,
		at         TEXT NOT NULL,
		action     TEXT NOT NULL CHECK (action IN ('dormant','archive','restore','merge','split','compact','reparent','privacy','move_cwd','reassign','stale')),
		node_id    TEXT NOT NULL REFERENCES node(id),
		other_id   TEXT REFERENCES node(id),
		reason     TEXT NOT NULL,
		undo       TEXT NOT NULL DEFAULT '{}',
		auto       INTEGER NOT NULL DEFAULT 1,
		undone_at  TEXT
	);
	INSERT INTO lifecycle_event_v4 (rowid, id, at, action, node_id, other_id, reason, undo, auto, undone_at)
		SELECT rowid, id, at, action, node_id, other_id, reason, undo, auto, undone_at FROM lifecycle_event;
	DROP TABLE lifecycle_event;
	ALTER TABLE lifecycle_event_v4 RENAME TO lifecycle_event;
	CREATE INDEX lifecycle_event_node ON lifecycle_event(node_id);
	`,
	// 5: the rename repair (pi-one-admin rename). The CHECK constraint is rebuilt as in 4.
	`
	CREATE TABLE lifecycle_event_v5 (
		id         TEXT PRIMARY KEY,
		at         TEXT NOT NULL,
		action     TEXT NOT NULL CHECK (action IN ('dormant','archive','restore','merge','split','compact','reparent','privacy','move_cwd','reassign','stale','rename')),
		node_id    TEXT NOT NULL REFERENCES node(id),
		other_id   TEXT REFERENCES node(id),
		reason     TEXT NOT NULL,
		undo       TEXT NOT NULL DEFAULT '{}',
		auto       INTEGER NOT NULL DEFAULT 1,
		undone_at  TEXT
	);
	INSERT INTO lifecycle_event_v5 (rowid, id, at, action, node_id, other_id, reason, undo, auto, undone_at)
		SELECT rowid, id, at, action, node_id, other_id, reason, undo, auto, undone_at FROM lifecycle_event;
	DROP TABLE lifecycle_event;
	ALTER TABLE lifecycle_event_v5 RENAME TO lifecycle_event;
	CREATE INDEX lifecycle_event_node ON lifecycle_event(node_id);
	`,
	// 6: sessions of configured harnesses (core/harness): tool is "pi", "claude" or a harness id.
	// The CHECK constraint is rebuilt as in 4.
	`
	CREATE TABLE session_source_v6 (
		path          TEXT PRIMARY KEY,
		tool          TEXT NOT NULL CHECK (length(tool) BETWEEN 1 AND 32 AND tool NOT GLOB '*[^a-z0-9-]*'),
		session_id    TEXT,
		node_id       TEXT NOT NULL REFERENCES node(id),
		cwd           TEXT NOT NULL,
		title         TEXT,
		first_prompt  TEXT,
		started_at    TEXT,
		updated_at    TEXT,
		messages      INTEGER NOT NULL DEFAULT 0,
		adopted       INTEGER NOT NULL DEFAULT 0,
		imported_at   TEXT NOT NULL
	);
	INSERT INTO session_source_v6 SELECT path, tool, session_id, node_id, cwd, title, first_prompt, started_at,
		updated_at, messages, adopted, imported_at FROM session_source;
	DROP TABLE session_source;
	ALTER TABLE session_source_v6 RENAME TO session_source;
	CREATE INDEX session_source_node ON session_source(node_id);
	`,
	// 7: rule packs and notes vaults were removed (0.3).
	`
	DROP TABLE IF EXISTS node_rules;
	DROP TABLE IF EXISTS vault;
	`,
	// 8: sessions merged into a node's one session (lifecycle mergeSessions) stay readable, but are
	// no longer offered to jump into, until they are written to again.
	`
	ALTER TABLE session_source ADD COLUMN folded_at TEXT;
	`,
	// 9: notes for a node (from the hub or the user), delivered into its session at its next turn.
	`
	CREATE TABLE node_note (
		id           TEXT PRIMARY KEY,
		node_id      TEXT NOT NULL REFERENCES node(id),
		sender       TEXT NOT NULL,
		text         TEXT NOT NULL,
		created_at   TEXT NOT NULL,
		delivered_at TEXT
	);
	CREATE INDEX node_note_pending ON node_note(node_id, delivered_at);
	`,
	// 10: notes for the hub session itself: node_id NULL.
	`
	CREATE TABLE node_note_v10 (
		id           TEXT PRIMARY KEY,
		node_id      TEXT REFERENCES node(id),
		sender       TEXT NOT NULL,
		text         TEXT NOT NULL,
		created_at   TEXT NOT NULL,
		delivered_at TEXT
	);
	INSERT INTO node_note_v10 SELECT id, node_id, sender, text, created_at, delivered_at FROM node_note;
	DROP TABLE node_note;
	ALTER TABLE node_note_v10 RENAME TO node_note;
	CREATE INDEX node_note_pending ON node_note(node_id, delivered_at);
	`,
];
