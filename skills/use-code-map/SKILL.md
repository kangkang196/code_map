---
name: use-code-map
description: Use when you need to understand project code structure, locate implementations or symbol definitions, explain file, class or function roles, inspect callers, callees, references, dependencies or inheritance, trace static call chains, or assess change impact. Supports code exploration, debugging, refactoring and review with source locations and relationship evidence. Also use to update stored code descriptions, mark important files or symbols, or group files by responsibility.
---

# Use Code Map

Resolve the bundled `dist/cli.mjs` by absolute path. Use the host-provided plugin root, or
resolve two directories above this skill's `SKILL.md`. Do not assume a global command.

```text
node "<PLUGIN_ROOT>/dist/cli.mjs" query <NAME> --root "<workspace>" [--input <args.json>]
```

Choose the entry the task needs. The layers are knowledge views, not a required sequence.

- `map_overview`: list Clusters, a Cluster's members (`cluster_key`, legacy `cluster_id`), or a directory's files
  (`scope_path`, `.` for root). The selectors are mutually exclusive.
- `map_browse_files`: file semantics and important nodes. Select `paths` or `file_ids`
  (1–32 items), or a directory through `scope_path`.
- `map_inspect_node`: find definitions by `query` (short or qualified name, no path required),
  or inspect known `path` + `name` / `targets` (1–32 readable references). Legacy ID selectors
  remain supported. Multiple name matches return candidates with code locations.
- `map_trace_node_paths`: static paths from `path` + `name` (or legacy `target_id`), with per-edge evidence and explicit
  traversal boundaries. Select direction, depth (1–8), relation types and steps (1–200).

Pass query fields other than root as UTF-8 JSON. `--input -` accepts standard input.
Read source from returned locations and make your own Reading Plan.

Every response uses schema 5 and binds `workspace_id`, `physical_index.physical_revision`,
`semantic_revision` and `base`. `physical_index.status: "valid"` means the included source and
configuration matched the index at verification. Object `semantics.status` separately reports
`reviewed`, `needs_review`, `missing` or `not_selected`. Preserve that distinction.

Default queries verify the full included source set and synchronize once if needed.
`freshness_mode: "verify"` only verifies; use this mode in a maintenance branch.
`INDEX_REFRESHING` and `INDEX_STALE` are retryable. `CURSOR_EXPIRED` requires a fresh first page.
Responses default to 24 KiB, configurable from 4–64 KiB with `max_bytes`.
An inactive, suspended or unfinished workspace never scans source through a query.
Use `code-map-init` only when the user explicitly requests initialization or recovery.

## Maintain semantics

```text
node "<PLUGIN_ROOT>/dist/cli.mjs" sync --root "<workspace>"
node "<PLUGIN_ROOT>/dist/cli.mjs" annotate --root "<workspace>" --prepare [--scope <JSON_REFERENCE>]
node "<PLUGIN_ROOT>/dist/cli.mjs" annotate --root "<workspace>" --apply --base <BASE> --input -
```

Return an operation array with `op: create|update|delete|keep` and
`object: cluster|file|node`. Cluster targets use `key`; files use `path`; Nodes use `path` + `name`.
Prefer qualified names such as `OrderService.createOrder`. Copy `start_line`/`start_byte`
from a returned `reference` if names are ambiguous. Never guess among same-name nodes.
Scope references use the same target fields plus `object`, encoded as a JSON object.
All descriptions use `instructions` (maximum 240 characters). Create/delete file or Node
selects/deselects semantic importance, preserving physical facts. Keep confirms saved
instructions against final facts and accepts no changes. Include only fields to change.
Use the original `base` from a query or prepare. Never replace an old base with a new one
while reusing an old result. Read [the protocol](references/protocol.md) for operations,
bootstrap JSON, scope and validation details.

Current default is main; explicit background dispatches an independent worker without blocking.
When main requests maintenance, read the supplied worklist and return only its JSON operation
array. Do not apply it, synchronize, edit source, delegate, or claim success. The next bound
Stop passes the result to the executor. An isolated maintenance Agent follows the same rules.
Use source context only to judge relevance. Whole-list skipping on relevance grounds requires
the entire list to be unrelated. Verify relevant items even if this turn changed no files;
omit only unverified items. `[]` means no operations, not completion. The executor records
skip/complete/partial/deferred from the accepted patch and real remaining work.
