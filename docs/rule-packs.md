# Rule packs

A rule pack is a versioned folder of [clingo](https://potassco.org/clingo/) (ASP) rules. The
engine derives tasks from the facts of a node, finds contradictions and plans. Domain experts
maintain the packs. **Packs contain no text from standards**, only references to where a
requirement is found (`"ISO 13849-1:2023, Annex A"`).

## Where packs live

```
~/.pi/hub/rules/<name>/<version>/   your own packs; searched first
<package>/rules/<name>/<version>/   bundled packs: core, iso13849-plr
```

A pack in `~/.pi/hub/rules` with the same name and version overrides the bundled one.

## Layout

```
rules/iso13849-plr/0.1.0/
├── manifest.json
├── domains.lp          value domains of the properties the pack reasons about
├── rules/*.lp          the rules
├── programs/*.lp       optional named programs (core: plan-week)
└── tests/
    ├── properties.lp   invariants: must never derive property_violation/1
    ├── <case>.lp       facts of one test case
    └── <case>.json     expected outcome of that case
```

### manifest.json

```json
{
  "name": "iso13849-plr",
  "version": "0.1.0",
  "domain": "machine-safety",
  "standard": "ISO 13849-1",
  "edition": "2023",
  "description": "…",
  "validity": { "from": "2023-04-01" },
  "authors": ["pi-one contributors"]
}
```

`standard`, `edition`, `validity` and `programs` are optional.

## Input facts

The engine generates these facts for a node (`/rules run <slug>` logs them):

| Fact | Meaning |
| --- | --- |
| `node(N, Kind)` | the node |
| `parent(Child, Parent)` | ancestors of the node |
| `given(N, Key, Value)` | a known property (`remember` with kind `property`); inherited from ancestors, nearer nodes win; lowercase |
| `unknown(N, Key)` | a property without a value |
| `decision(N, Key, Value, ItemId)` | a valid (not superseded) decision |
| `task(Id, N, Status)`, `task_due(Id, Date)` | the node's tasks in Beads |
| `today(Date)` | the current date |

The engine library adds `prop(N, K, V)` for every given value and turns every `unknown(N, K)` into
a choice over `domain(K, V)`: exactly one value per model. This is how unknown properties produce
*conditional* results.

## Output atoms

| Atom | Meaning |
| --- | --- |
| `need_task(N, Key, Title, RuleId)` | a task the node needs. `Key` is stable; it identifies the task across runs |
| `conflict(N, Key, Reason, RuleId)` | a contradiction, reported in `/rules run` |
| `rule_meta(RuleId, Source)` | **required** in every rule file: a stable rule id and its source reference |
| `domain(Key, Value)` | in `domains.lp`: allowed values of a property |

## How results become tasks

The engine runs the program twice: cautious (true in all models) and brave (true in some model).

- **Required:** `need_task` in all models. The task is created, or promoted if it was conditional.
- **Conditional:** `need_task` in some models only. The task is created and blocked by a
  clarification task `clarify:<property>` for each unknown property it depends on. The condition
  (for example `pl.f = f1`) is stored in the task metadata.
- **Stale:** a derived task the rules no longer produce is *superseded* (closed with the label
  `superseded` and a reason). Nothing is deleted.

Every derived task carries metadata: `rule_key`, `rule_id`, `rule_source`, `pack`, `pack_version`,
`condition`, `facts` and `input_hash`. `/rules why <task>` prints them.

## Tests

A pack is loaded **only if all its tests pass**. `/rules list` shows failing packs and why.

`tests/<case>.json`:

```json
{
  "node": "m",
  "satisfiable": true,
  "required": ["plr-risk-assessment"],
  "conditional": ["plr-evidence-c", "plr-evidence-d"],
  "absent": ["plr-evidence-a"],
  "conflicts": []
}
```

`required`, `conditional` and `absent` list `need_task` keys; `conflicts` lists conflict keys.
`tests/properties.lp` holds invariants that are checked in every case:

```prolog
property_violation("unique-plr") :- plr(N, A), plr(N, B), A != B.
```

## Pinning packs to nodes

The `core` pack applies everywhere. Other packs apply to a node and its descendants after
`/rules pin <slug> <pack> [version]`; the nearest pin wins. Without a version the latest loaded
version is used. Rules run again automatically when a property of a pinned node changes or when a
task is done.

## Named programs

`manifest.programs` maps a name to a file in `programs/`. The `core` pack ships `plan-week`: it
gets `day(D, CapacityMinutes)`, `task(T, EstimateMinutes)` and `due(T, DayOffset)` and returns
`at(T, D)` and `late(T)`. It minimizes missed deadlines first, then fills the capacity, then plans
early.
