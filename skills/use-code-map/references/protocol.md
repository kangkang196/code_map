# Code Map Query & Maintenance Protocol (v5)

Schema version is `5`. Old version fields and semantic patch envelopes are rejected.
Paths are workspace-relative with `/`. Semantic targets use Cluster keys, file paths, and node path/name references.
UUIDs remain internal identities and compatible read-only query selectors.
CLI and optional stdio MCP use the same query entry and validators.

## Common input and output

Use an absolute registered `root`. `freshness_mode` defaults to `auto`: verify the full included
source set and indexing configuration, synchronize once if stale, then query a committed
snapshot. `verify` performs no synchronization. Inactive, suspended and unfinished roots are
gated before source discovery. Ignored files and root-outside files are excluded.

Every response contains `schema_version`, `workspace_id`, `physical_index` (`status: "valid"`,
`physical_revision`), `semantic_revision`, `base`, result `status`, `coverage`, `maintenance`, `page`
and bounded `diagnostics`. A single result uses `focus`; lists and batches use `items`.

`semantics` has the same shape for Clusters, files and Nodes: `instructions`,
`instructions_source` and `status`. Instructions describe the code, not commands to execute. States:

- `reviewed`: the selected description matches its accepted physical baseline.
- `needs_review`: relevant facts changed since acceptance.
- `missing`: a selected object lacks a description.
- `not_selected`: ordinary object; public semantics are null.

Physical validity does not imply semantic review. Parse coverage is separate.
`coverage.cluster.pending_files` counts files in the system unassigned group.
`maintenance` reports review counts, pending classification and the last task outcome;
it does not prove current host availability or Hook trust.

`max_bytes` defaults to 24 KiB, range 4–64 KiB, for the full UTF-8 response. A cursor binds
workspace, physical_revision, semantic revision and parameters. `CURSOR_EXPIRED` means restart at
page one. An indivisible oversized item returns `RESPONSE_ITEM_TOO_LARGE`.

## map_overview

| Selector | Returns |
|---|---|
| only `root` | Paginated cluster list: `cluster_id`, `key`, `name`, `semantics`, `member_count`. |
| `cluster_key` (or legacy `cluster_id`) | That cluster's members by path: `file_id`, `path`, `semantics`. |
| `scope_path` | A directory's file structure: `file_id`, `path`, `cluster_id`, `semantics`. |

`cluster_key`, `cluster_id` and `scope_path` are mutually exclusive. `scope_path` is a relative directory
(`.` = root), matched segment-wise (`orders` does not match `orders-old`); file paths, absolute
paths and out-of-root paths are rejected.

## map_browse_files

Selector is one of `scope_path` | `file_ids` | `paths` (default `scope_path="."`). `file_ids`
and `paths` take 1-32 items per batch. Each file item: `file_id`, `path`, `language`,
`parse_status`, `cluster_id`, `cluster_key`, `important`, `semantics` (`status`, `instructions`, `instructions_source`),
`highlights` (`node_id`, `reference`, `name`, `kind`, `semantics`),
`navigation_status` (`ok`/`empty`/`pending`) and `pending_highlight_count`. Batch items carry a
`request` key and an independent `status`; a single miss returns `NOT_FOUND` while the rest
continue (overall `partial`).

## map_inspect_node

Selector is one of `path` + `name` | `targets` (1-32 readable node references) |
legacy `target_id` | `target_ids` (1-32) | `query` (optionally `file_id`). Optional
`start_line` and `start_byte` disambiguate path/name selectors. Each
result: `reference`, `semantics`, `signature` (<=512 chars, `signature_truncated` when cut), `status`,
definition `location` (path, file_hash, lines, bytes), `out_edges` and `in_edges`. Each edge:
`edge_id`, `relation_type`, `direction`, `other_node_id`/`other_reference`/`other_name`/`other_kind`, `binding`,
`target_role`, `branch_context`, `evidence` location. `include_regions` (default false) adds the
target's own `regions` (`region_id`, `syntax_type`, `ast_path`, `location`). A `query` with
multiple matches returns `status: "candidates"` and a candidate list (`node_id`, `name`,
`qualified_name`, `path`, `start_line`, `reference`). Path/name matches use the same candidate
response. Readable batch misses/ambiguities carry per-item status and overall `partial`.

Only `root` and one selector are required. To discover a location from a known symbol name,
use `{"root":"D:/projects/shop","query":"createOrder"}`; no path is needed. This is exact
short/qualified-name search, and multiple matches are normal candidate results. A supplied
`path` + `name` is the alternative for inspecting a known location. `reference` supplements
the node details; it is not the entire query result. Trace still takes a known starting node
through `path` + `name` or a compatible `target_id`.

## map_trace_node_paths

| Input | Rule |
|---|---|
| `path` + `name` (or legacy `target_id`) | Required start node; optional declaration position for disambiguation. |
| `direction` | `upstream`/`downstream`/`both` (default `downstream`). |
| `max_depth` | Max edges from start, default 3, range 1-8. |
| `relation_types` | Non-empty subset of `IMPORTS`/`CALLS`/`REFERENCES`/`INHERITS`/`IMPLEMENTS` (default `CALLS`). |
| `max_steps` | Total path extensions across directions, default 80, range 1-200. |

Output: `path_steps` (`step_id`, `parent_step_id`, `node_id`, `edge_id`, `depth`, `direction`,
`path_kind` `call`/`relation`, optional `cycle_to_step_id`), deduped `nodes` (with readable `reference`, null for non-declarations) and `edges` tables,
`frontier` stop points (`step_id`/`node_id`/`direction`/`reason`/`evidence`) and
`traversal_status` (`complete`/`partial`). Frontier reasons: `leaf`, `cycle`, `external`,
`declaration_only`, `unresolved_call`, `unknown_callback_trigger`, `depth_limit`, `step_limit`.
Upstream steps run from the target toward callers but edges keep their source direction.
Confluence nodes keep their own path prefixes; a cycle keeps the back edge, references the
ancestor step and ends that branch.

## Errors

Lifecycle errors: `NOT_ENABLED`, `INDEX_BUILDING`, `INDEX_NOT_READY`, `INDEX_SUSPENDED`.
Query errors include `INVALID_ARGUMENT`, `PATH_OUTSIDE_ROOT`, `NOT_FOUND`, `CURSOR_EXPIRED`,
`AMBIGUOUS_TARGET`, `RESPONSE_ITEM_TOO_LARGE`, `QUERY_BUSY`, `INDEX_REFRESHING` and `INDEX_STALE`.
`INDEX_REFRESHING` means writing or verification is still in progress; `INDEX_STALE` means the
result cannot be verified. Retry from a fresh page after the source settles.

## Bootstrap

`init --root PATH` parses physical facts at revision zero and returns a `task_file` and original
`base`. The task file contains the complete included file manifest, file paths, node names,
disambiguating declaration positions, instructions and a JSON schema generated by the shared submission module.
Read source with ordinary host tools; normal map queries remain gated before publication.

Return one semantic tree. File paths are relative to the workspace; node names are relative
to their containing file. Copy disambiguating declaration positions from the task when supplied.

```json
{"clusters":[{"key":"orders","name":"Orders","instructions":"Handle order creation","files":[
  {"path":"orders/service.py","important":true,
   "instructions":"Validate and save orders",
   "highlights":[{"name":"create_order","instructions":"Create an order"}]},
  {"path":"orders/validators.py"}
]}]}
```

Each included file must appear exactly once under a Cluster. Only selected files require
descriptions. Ordinary files may have selected Nodes. Highlights use `name` and optional `start_line`/`start_byte` and require
a unique definition in the containing file, maximum eight. All three object types use one trimmed,
nonempty `instructions` string, maximum 240 characters. Current doc comments may fill missing
selected descriptions with `doc_comment` provenance. Unknown fields and references are rejected.

Submit the one UTF-8 document with
`annotate --root PATH --apply --base BASE --input FILE|-`. Initial results allow 16 MiB.
The base binds the workspace, both revisions and the immutable initial task. The shared writer
normalizes the tree to semantic operations, checks the current manifest/configuration/adapters
and atomically publishes revision pair (1,1), semantic baselines and ready state. Any failure
rolls back the complete result. Identical retries with the original base are idempotent.

There are no batch, chunk-receipt, separate classification or separate publish commands.
Full reading is an Agent task requirement; file coverage checks establish complete assignment,
not proof of model comprehension. `sync --resume` or another `init` refreshes unpublished facts
and issues a new task/base. Never attach a fresh base to an old generated result.

## Semantic operations

`annotate --prepare [--scope JSON_REFERENCE]` verifies/refreshes facts, then returns `base`, current objects,
saved semantics and source locations. Scope references are JSON objects such as
`{"object":"cluster","key":"orders"}`, `{"object":"file","path":"orders/service.py"}` or
`{"object":"node","path":"orders/service.py","name":"create_order"}`. Legacy ID scopes
remain accepted. A query already providing these can replace prepare.
Submit the original `base` with `annotate --apply --base BASE --input FILE|-`.
Both inputs accept one UTF-8 JSON array, at most 64 KiB including file input.

```json
[
  {"op":"create","object":"cluster","key":"payments","instructions":"Handle payment authorization"},
  {"op":"update","object":"file","path":"payments.ts","cluster":"payments"},
  {"op":"create","object":"node","path":"payments.ts","name":"authorize","instructions":"Authorize payment"},
  {"op":"keep","object":"cluster","key":"orders"}
]
```

`op` is `create`, `update`, `delete` or `keep`; `object` is `cluster`, `file` or `node`.
| object | Target fields | Example |
|---|---|---|
| `cluster` | `key` (stable logical key, independent of display `name`) | `{"key":"orders"}` |
| `file` | `path` | `{"path":"orders/service.py"}` |
| `node` | `path`, `name`, optional `start_line`/`start_byte` | `{"path":"orders.ts","name":"OrderService.createOrder"}` |

Names match exact qualified or short names within the file, case-sensitively. A short name is
accepted only when it identifies one node. Multiple declaration locations of one logical node
(e.g. overloads) count once. Qualified names usually resolve ambiguity. If two nodes have the
same qualified name, add the 1-based declaration `start_line`; if they share a line, also add
the 0-based UTF-8 `start_byte`. Positions filter definition starts, not arbitrary body locations.
Inspection candidates, node details, file highlights, relation neighbors and trace nodes supply
copyable `reference` objects. Bootstrap and Stop tasks provide the same references. No target
UUID lookup is required. An unresolved ambiguity rejects the whole write with
`AMBIGUOUS_TARGET` and readable candidates in `error.fields`; trace errors put candidates in
`recovery`. Never choose the first match.

Paths normalize `./` and Windows separators to `/`. Absolute paths, parent segments, NULs and
files outside the included index are rejected. References resolve against the bound snapshot
before duplicate, ownership and allowed-scope checks. Aliases for one object cannot bypass the
one-operation rule. Node-to-file ownership comes from indexed definitions. Target positions
are selectors, not semantic changes; `locations` remains optional supporting evidence.

| op | Cluster | File or Node |
|---|---|---|
| `create` | New key, required instructions, optional name; at least one final member in this array. | Select an existing physical object as important; required instructions. Reject an existing selection. |
| `update` | Change name and/or instructions of an existing Cluster. | Change instructions of a selected object; files may also change Cluster key via `cluster`. Classification alone needs no selection or instructions. |
| `delete` | Remove an existing Cluster with zero final members. | Remove the importance/highlight selection and its instructions; retain physical facts and file membership. |
| `keep` | Confirm saved instructions against final facts. | Confirm an existing selected description against final facts. |

Instructions are at most 240 characters for every object type. Create/delete file or Node
never creates/deletes source facts: sync owns physical existence and Node-to-file ownership.
File demotion does not demote its highlighted Nodes. A file move preserves its importance;
classification alone does not confirm saved instructions. `update` needs at least one change
field; `keep` and `delete` accept no change fields. Only initial trees use `important` booleans.
Each object permits one operation; keep cannot accompany another operation on that object.
Optional `locations` are `{path,start_line?,end_line?}` references to additional included
source, never copied snippets. Paths, line ranges and automatic scope are checked.

A base binds schema, workspace and both versions. Task bases additionally bind the registered
worklist and allowed scope. Automatic scope comes from baseline differences, affected members,
unassigned files and their nodes; `candidates` stays empty. Use verify queries to inspect
path/name references without changing the original base. Do not replace the base on an old result.

The indexer acquires a lease, checks source and versions, validates final assignments and
selection, then commits the whole array. It computes fingerprints itself and binds reviewed
objects to the final structure. Classification does not confirm another object's old semantics.
Omitted objects retain their baselines. Empty arrays do not advance semantic revision.
Identical normalized arrays with the same original base replay successfully without another
write; other stale submissions return `VERSION_CONFLICT` and roll back the entire array.

## Stop maintenance

Stop validates enablement and origin, performs bounded sync, and registers full `reviews`,
`unassigned_files`, empty `candidates`, source session/turn, worklist ID and original base.
A new cycle with no work is stored as `skip` in `semantic_tasks`, without changing baselines
or semantic revision. Invalid events and recursive maintenance calls create no cycle.

Current default is `main`; `.codemap/state.json` may explicitly select `background`.
There is no automatic mode or provider fallback.

```text
main: Stop -> awaiting_result -> main Agent continuation -> bound active Stop -> apply
background: Stop -> pending -> detached worker -> running -> independent Agent -> apply
```

Main results require the original session/turn, `route=main`, `awaiting_result`, and
`stop_hook_active=true`. Config changes do not alter an existing task route. Ordinary chat
is never consumed as a patch. A new turn releases an abandoned main task as failed.
Optional `execution_status=failed|interrupted|limited` records failure without consuming JSON.

Background snapshots only source task messages/instructions and non-secret effective model
parameters. Standard Codex Stop events use `transcript_path`; a null or absent path
looks up only the event's `session_id` under `CODEX_HOME` (default `~/.codex`). The
transcript's `session_meta.id` must match that session and contain the exact `turn_id`.
This identifies Codex without `CODEX_THREAD_ID` or a custom runtime field. Explicit
`maintenance_runtime.kind=codex` remains supported with the same identity checks.
The model comes from `maintenance_runtime.model`, then standard Stop `model`, then
the bound turn's model; effective provider and effort remain required.
Claude requires `maintenance_runtime.kind=claude`, `transcript_path`, and effective `model`
and `effort`. Missing source/runtime capability leaves `pending` with a reason.
Snapshots/results live under `.codemap/maintenance/<worklist_id>/`; auth remains in the
original runtime. The worker starts one independent process, disables hooks, write-capable
plugins and delegation, and attempts to disable inherited MCP services, then exits. MCP
inventory failure, incompatible output or unrepresentable server names do not prevent
Agent startup or create a pending outcome. The shared prompt restricts both built-in and
MCP tool actions to reading and analysis. Codex retains its read-only sandbox; remaining
MCP services are prompt-constrained, not guaranteed sandbox-isolated. Claude exposes only
Read/Grep/Glob with its empty MCP configuration. The source chat is not resumed or appended. Runtime transcript adapters are
version-sensitive; unsupported formats stay pending rather than guessing context.

Only a successful provider final-result envelope is submitted, bound to an independent
session ID. Logs and progress are not parsed as operation arrays. Both routes use the same
leased writer as `annotate`; task outcome and patch commit in one transaction.
Existing patch idempotency records support recovery. Repeated identical completion is
harmless; terminal tasks reject new payloads. Orphaned workers release their active slot
with diagnostics; live workers are not restarted by later Stops.

| Verified outcome | Task state |
|---|---|
| No work before execution, no patch needed | `skip` |
| Nonempty accepted operations, no remaining work | `complete` |
| Nonempty accepted operations, remaining work | `partial` |
| Legal `[]`, remaining work | `deferred` |
| Legal `[]`, valid base and no work | `skip` |
| Agent entry/context unavailable before execution | `pending` with reason |
| Invalid result, runtime failure, limit, stale base, replaced task | `failed`, `limited`, `conflict`, `superseded` |

Errors and validity checks take priority over remaining counts. `maintenance.task_state`
and `doctor.last_cycle` expose the cycle outcome separately from current counts. Skip,
partial and deferred are not execution failures. Old complete/skip cannot hide new work;
partial/deferred may retry in later turns. One source turn gets at most one dispatch,
including after a revision change. Actual failed/limited/conflict tasks retain version guards.

`MaintenanceAdapter` remains an optional compatibility interface for an owning host;
normal worker execution does not require a desktop App Server connection.

## Upgrade existing indexes

Schema 1-4 upgrades to schema 5 on the next enabled-workspace query or write, with a leased,
transactional SQLite backup. No initialization or fact rebuild is required. Existing IDs,
assignments, importance, accepted baselines and both revisions are retained. Cluster/Node
`purpose` becomes `instructions`; file `content` becomes `instructions`. File purpose is not
used as a fallback. A selected file without old content stays missing until reviewed.
File/Node provenance follows the corresponding old field. Live old columns are removed;
all later writes and query responses use only the new semantic fields. Schema 4 data needs
no column rewrite: schema 5 invalidates persisted UUID worklists and old task bases, while
all relations and accepted baselines retain internal UUIDs. Upgrade failures roll
back; the backup preserves old fields. Old task bases and old result formats are rejected,
and old-protocol tasks are superseded, including failed tasks that could block new work.

A conflicting result writes nothing and advances no accepted baseline. At a later eligible
normal Stop, the worklist is rebuilt from accepted baselines and the latest physical facts,
including unfinished work. It does not accumulate session deltas or rebase the old result.
Failed/limited tasks at an unchanged version pair retain the existing no-repeat policy.
