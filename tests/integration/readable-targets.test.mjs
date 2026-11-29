import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildPublishedWorkspace, runCli } from '../helpers/workspace.mjs';
import { queryCommands } from '../../dist/query/commands.js';

const apply = (root, base, operations) => runCli(['annotate', '--root', root, '--apply', '--base', base, '--input', '-'], { input: JSON.stringify(operations) });
const reference = (name, position = {}) => ({ path: 'names.ts', name, ...position });

test('readable references resolve qualified names, reject ambiguity and preserve atomicity', async (t) => {
  const ws = buildPublishedWorkspace((root) => writeFileSync(join(root, 'names.ts'), [
    'export class A { run() { return 1; } }',
    'export class B { run() { return 2; } }',
    'export function run() { return 3; }',
    'export interface Same {} export function Same() { return 4; }',
  ].join('\n')));
  t.after(ws.cleanup);
  const input = { root: ws.root, ...reference('run') };
  const ambiguous = await queryCommands.map_inspect_node(input);
  assert.equal(ambiguous.status, 'candidates');
  assert.equal(ambiguous.candidates.length, 3);
  for (const candidate of ambiguous.candidates) {
    const exact = await queryCommands.map_inspect_node({ root: ws.root, ...candidate.reference });
    assert.equal(exact.focus.node_id, candidate.node_id);
  }
  const file = await queryCommands.map_browse_files({ root: ws.root, paths: ['names.ts'] });
  assert.equal(file.items[0].cluster_key, 'app');
  assert.ok(file.items[0].highlights.every((n) => n.reference.path === 'names.ts'));
  const rejected = apply(ws.root, ambiguous.base, [
    { op: 'update', object: 'file', path: 'names.ts', instructions: 'Must roll back' },
    { op: 'update', object: 'node', ...reference('run'), instructions: 'Ambiguous' },
  ]);
  assert.equal(rejected.json.error.code, 'AMBIGUOUS_TARGET');
  assert.equal(rejected.json.error.fields.length, 3);
  const unchanged = await queryCommands.map_browse_files({ root: ws.root, paths: ['names.ts'] });
  assert.equal(unchanged.semantic_revision, file.semantic_revision);
  assert.deepEqual(unchanged.items[0].semantics, file.items[0].semantics);

  const same = await queryCommands.map_inspect_node({ root: ws.root, ...reference('Same') });
  assert.equal(same.candidates.length, 2);
  assert.ok(same.candidates.every((n) => n.reference.start_line === 4 && Number.isInteger(n.reference.start_byte)));
  assert.notEqual(same.candidates[0].reference.start_byte, same.candidates[1].reference.start_byte);
  const operations = same.candidates.map((n) => ({ op: 'update', object: 'node', ...n.reference, instructions: `Describe ${n.node_id === same.candidates[0].node_id ? 'interface' : 'function'}` }));
  assert.equal(apply(ws.root, same.base, operations).code, 0);
  assert.equal(apply(ws.root, same.base, operations).json.already_applied, true);

  const node = await queryCommands.map_inspect_node({ root: ws.root, path: './names.ts', name: 'A.run' });
  const duplicate = apply(ws.root, node.base, [
    { op: 'keep', object: 'node', ...reference('A.run') },
    { op: 'keep', object: 'node', path: '.\\names.ts', name: 'run', start_line: 1 },
  ]);
  assert.equal(duplicate.json.error.code, 'DUPLICATE_TARGET');
  const updated = apply(ws.root, node.base, [{ op: 'update', object: 'node', ...reference('A.run'), instructions: 'Run A' }]);
  assert.equal(updated.code, 0, updated.stdout);
  const batch = await queryCommands.map_inspect_node({ root: ws.root, targets: [reference('A.run'), reference('B.run')] });
  assert.equal(batch.items.length, 2);
  assert.equal(batch.items[0].detail.semantics.instructions, 'Run A');
  const trace = await queryCommands.map_trace_node_paths({ root: ws.root, ...reference('A.run') });
  assert.equal(trace.target_id, node.focus.node_id);
  assert.deepEqual(trace.nodes[0].reference, reference('A.run'));
  await assert.rejects(queryCommands.map_trace_node_paths(input), { code: 'AMBIGUOUS_TARGET' });
  const cluster = await queryCommands.map_overview({ root: ws.root, cluster_key: 'app' });
  assert.equal(cluster.focus.key, 'app');
  await assert.rejects(queryCommands.map_overview({ root: ws.root, cluster_key: 'app', scope_path: '.' }), { code: 'INVALID_ARGUMENT' });
  const prepared = runCli(['annotate', '--root', ws.root, '--prepare', '--scope', JSON.stringify({ object: 'node', ...reference('A.run') })]);
  assert.equal(prepared.code, 0, prepared.stdout);
  assert.equal(prepared.json.reviews.length, 1);
  assert.deepEqual({ path: prepared.json.reviews[0].path, name: prepared.json.reviews[0].name }, reference('A.run'));
  assert.equal('id' in prepared.json.reviews[0], false);
});

test('paths stay inside included facts, old ID writes are rejected, overloads have one target', async (t) => {
  const ws = buildPublishedWorkspace((root) => writeFileSync(join(root, 'overload.ts'),
    'export function f(x: string): string;\nexport function f(x: number): number;\nexport function f(x: any) { return x; }\n'));
  t.after(ws.cleanup);
  const node = await queryCommands.map_inspect_node({ root: ws.root, path: 'overload.ts', name: 'f' });
  assert.equal(node.status, 'ok');
  assert.deepEqual(node.focus.reference, { path: 'overload.ts', name: 'f' });
  for (const command of ['map_inspect_node', 'map_trace_node_paths']) {
    const invalid = runCli(['query', command, '--root', ws.root, '--input', '-'], { input: '{"target_id":""}' });
    assert.equal(invalid.code, 2, invalid.stdout);
    assert.equal(invalid.json.error.code, 'INVALID_ARGUMENT');
  }
  for (const path of ['../overload.ts', 'C:\\overload.ts', '/overload.ts', 'overload.ts\0']) {
    assert.notEqual(apply(ws.root, node.base, [{ op: 'keep', object: 'file', path }]).code, 0);
    await assert.rejects(queryCommands.map_inspect_node({ root: ws.root, path, name: 'f' }));
  }
  assert.equal(apply(ws.root, node.base, [{ op: 'keep', object: 'file', path: '.codemap/index.sqlite' }]).json.error.code, 'NOT_FOUND');
  assert.equal(apply(ws.root, node.base, [{ op: 'keep', object: 'node', id: node.focus.node_id }]).json.error.code, 'SCHEMA_INVALID');
  assert.equal(apply(ws.root, node.base, [{ op: 'keep', object: 'node', path: 'overload.ts', name: 'missing' }]).json.error.code, 'NOT_FOUND');
  const cli = runCli(['query', 'map_inspect_node', '--root', ws.root, '--input', '-'], { input: JSON.stringify({ path: 'overload.ts', name: 'f' }) });
  assert.equal(cli.json.focus.node_id, node.focus.node_id);
});

test('v4 indexes upgrade without rebuilding and invalidate persisted UUID worklists', async (t) => {
  const ws = buildPublishedWorkspace(); t.after(ws.cleanup);
  const before = await queryCommands.map_browse_files({ root: ws.root });
  const db = new DatabaseSync(join(ws.root, '.codemap/index.sqlite'));
  const baselines = db.prepare('SELECT * FROM semantic_baselines ORDER BY kind, id').all();
  db.exec(`UPDATE meta SET value = '4' WHERE key = 'schema_version'; UPDATE workspace_state SET schema_version = 4;
    INSERT INTO semantic_tasks (worklist_id, session_id, turn_id, physical_revision, semantic_revision, state, route, worklist, allowed, updated_at)
    VALUES ('old-v4','s','t',1,1,'failed','background','{}','[]',0)`);
  db.close();
  const after = await queryCommands.map_browse_files({ root: ws.root, freshness_mode: 'verify' });
  assert.equal(after.schema_version, 5);
  assert.equal(after.physical_index.physical_revision, before.physical_index.physical_revision);
  assert.equal(after.semantic_revision, before.semantic_revision);
  assert.deepEqual(after.items, before.items);
  const current = new DatabaseSync(join(ws.root, '.codemap/index.sqlite'));
  try {
    assert.deepEqual(current.prepare('SELECT * FROM semantic_baselines ORDER BY kind, id').all(), baselines);
    assert.equal(current.prepare("SELECT state FROM semantic_tasks WHERE worklist_id = 'old-v4'").get().state, 'superseded');
  } finally { current.close(); }
  assert.equal(readdirSync(join(ws.root, '.codemap')).filter((p) => p.endsWith('.bak')).length, 1);
  const file = after.items[0];
  assert.equal(apply(ws.root, after.base, [{ op: 'update', object: 'file', path: file.path, instructions: 'Write by path after upgrade' }]).code, 0);
  assert.equal(readFileSync(join(ws.root, file.path), 'utf8').length > 0, true);
});
