import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildPublishedWorkspace, runCli } from '../helpers/workspace.mjs';
import { queryCommands } from '../../dist/query/commands.js';

function sql(root, fn) {
  const db = new DatabaseSync(join(root, '.codemap/index.sqlite'));
  try { return fn(db); } finally { db.close(); }
}
function apply(root, base, operations) {
  return runCli(['annotate', '--root', root, '--apply', '--base', base, '--input', '-'], { input: JSON.stringify(operations) });
}
function legacySchema(root, version = 3) {
  sql(root, (db) => db.exec(`
    ALTER TABLE clusters RENAME COLUMN instructions TO purpose;
    ALTER TABLE semantics RENAME COLUMN instructions TO purpose;
    ALTER TABLE semantics RENAME COLUMN instructions_source TO purpose_source;
    ALTER TABLE semantics ADD COLUMN content TEXT;
    ALTER TABLE semantics ADD COLUMN content_source TEXT;
    UPDATE semantics SET content = 'Legacy file content', content_source = 'doc_comment', purpose = 'Legacy file purpose'
      WHERE node_id IN (SELECT file_id FROM files);
    UPDATE workspace_state SET schema_version = ${version};
    UPDATE meta SET value = '${version}' WHERE key = 'schema_version';
  `));
}

test('v3 upgrade maps file content and node/Cluster purpose without rebuilding or accepting old tasks', async (t) => {
  const ws = buildPublishedWorkspace(); t.after(ws.cleanup);
  const before = await queryCommands.map_browse_files({ root: ws.root });
  const selectedNode = before.items.flatMap((f) => f.highlights)[0];
  const overview = await queryCommands.map_overview({ root: ws.root });
  const oldBase = Buffer.from(JSON.stringify({
    schema_version: 3, workspace_id: before.workspace_id, physical_revision: 1, semantic_revision: 1,
  })).toString('base64url');
  const baselines = sql(ws.root, (db) => db.prepare('SELECT * FROM semantic_baselines ORDER BY kind, id').all());
  legacySchema(ws.root);
  sql(ws.root, (db) => {
    db.prepare(`INSERT INTO semantic_tasks
      (worklist_id, session_id, turn_id, physical_revision, semantic_revision, state, route, worklist, allowed, updated_at)
      VALUES ('legacy', 'session', 'turn', 1, 1, 'failed', 'background', '{}', '[]', 0)`).run();
  });
  const current = await queryCommands.map_browse_files({ root: ws.root, freshness_mode: 'verify' });
  assert.equal(current.schema_version, 5);
  assert.equal(current.physical_index.physical_revision, 1);
  assert.equal(current.semantic_revision, 1);
  assert.deepEqual(current.items.map((f) => f.file_id), before.items.map((f) => f.file_id));
  for (const file of current.items) {
    assert.deepEqual(file.semantics, { status: 'reviewed', instructions: 'Legacy file content', instructions_source: 'doc_comment' });
    assert.equal('purpose' in file.semantics || 'content' in file.semantics, false);
  }
  const node = await queryCommands.map_inspect_node({ root: ws.root, target_id: selectedNode.node_id });
  assert.deepEqual(node.focus.semantics, selectedNode.semantics);
  const cluster = await queryCommands.map_overview({ root: ws.root });
  assert.deepEqual(cluster.items[0].semantics, overview.items[0].semantics);
  assert.equal(apply(ws.root, oldBase, []).json.error.code, 'INVALID_BASE');
  sql(ws.root, (db) => {
    assert.equal(db.prepare("SELECT state FROM semantic_tasks WHERE worklist_id = 'legacy'").get().state, 'superseded');
    assert.deepEqual(db.prepare('SELECT * FROM semantic_baselines ORDER BY kind, id').all(), baselines);
    for (const table of ['clusters', 'semantics']) {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
      assert.ok(columns.includes('instructions'));
      assert.equal(columns.some((c) => ['purpose', 'content', 'purpose_source', 'content_source'].includes(c)), false);
    }
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  });
  const backups = readdirSync(join(ws.root, '.codemap')).filter((f) => f.endsWith('.bak'));
  assert.equal(backups.length, 1);
  const backup = new DatabaseSync(join(ws.root, '.codemap', backups[0]), { readOnly: true });
  try {
    assert.equal(backup.prepare('SELECT purpose FROM semantics WHERE node_id = ?').get(current.items[0].file_id).purpose, 'Legacy file purpose');
  } finally { backup.close(); }
  const update = apply(ws.root, current.base, [{ op: 'update', object: 'file', path: current.items[0].path, instructions: 'Updated instructions' }]);
  assert.equal(update.code, 0, update.stdout);
  // Both incremental sync and a full fact rebuild must preserve the new semantic columns.
  const path = join(ws.root, current.items[0].path);
  writeFileSync(path, readFileSync(path, 'utf8') + '\n');
  assert.equal(runCli(['sync', '--root', ws.root]).code, 0);
  assert.equal(runCli(['sync', '--root', ws.root, '--rebuild']).code, 0);
  const retained = await queryCommands.map_browse_files({ root: ws.root, file_ids: [current.items[0].file_id] });
  assert.equal(retained.items[0].semantics.instructions, 'Updated instructions');
});

test('missing legacy file content stays missing and a failed migration rolls back its schema and data', async (t) => {
  const ws = buildPublishedWorkspace(); t.after(ws.cleanup);
  legacySchema(ws.root);
  sql(ws.root, (db) => db.exec(`
    UPDATE semantics SET content = NULL WHERE node_id IN (SELECT file_id FROM files);
    CREATE TRIGGER reject_migration BEFORE UPDATE OF purpose ON semantics
      BEGIN SELECT RAISE(ABORT, 'injected migration failure'); END;
  `));
  await assert.rejects(queryCommands.map_overview({ root: ws.root }), /injected migration failure/);
  sql(ws.root, (db) => {
    assert.equal(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value, '3');
    assert.ok(db.prepare('PRAGMA table_info(semantics)').all().some((c) => c.name === 'purpose'));
    assert.ok(db.prepare('PRAGMA table_info(clusters)').all().some((c) => c.name === 'purpose'));
    assert.equal(db.prepare('SELECT purpose FROM semantics WHERE node_id IN (SELECT file_id FROM files)').get().purpose, 'Legacy file purpose');
    db.exec('DROP TRIGGER reject_migration');
  });
  const current = await queryCommands.map_browse_files({ root: ws.root });
  assert.ok(current.items.every((f) => f.semantics.status === 'missing' && f.semantics.instructions === null));
  assert.ok(runCli(['annotate', '--root', ws.root, '--prepare']).json.reviews.some((r) => r.kind === 'file'));
});

test('a migrated v1 index rebuilds facts by column name and preserves identities and instructions', async (t) => {
  const ws = buildPublishedWorkspace(); t.after(ws.cleanup);
  const before = await queryCommands.map_browse_files({ root: ws.root });
  const highlighted = before.items.flatMap((file) => file.highlights)[0];
  legacySchema(ws.root, 1);
  sql(ws.root, (db) => db.exec(`
    ALTER TABLE files DROP COLUMN important;
    ALTER TABLE workspace_state RENAME COLUMN physical_revision TO generation;
    ALTER TABLE maintenance RENAME COLUMN base_physical_revision TO base_generation;
    DROP TABLE semantic_baselines;
    DROP TABLE semantic_tasks;
  `));
  const upgraded = await queryCommands.map_browse_files({ root: ws.root });
  assert.equal(upgraded.physical_index.physical_revision, 1);
  assert.ok(upgraded.items.every((file) => !file.important && file.parse_status === 'ok'));
  const rebuilt = runCli(['sync', '--root', ws.root, '--rebuild']);
  assert.equal(rebuilt.code, 0, rebuilt.stdout + rebuilt.stderr);
  const after = await queryCommands.map_browse_files({ root: ws.root });
  assert.deepEqual(after.items.map((file) => [file.file_id, file.path, file.cluster_id, file.parse_status]),
    before.items.map((file) => [file.file_id, file.path, file.cluster_id, file.parse_status]));
  const node = await queryCommands.map_inspect_node({ root: ws.root, target_id: highlighted.node_id });
  assert.equal(node.focus.semantics.instructions, highlighted.semantics.instructions);
  assert.equal(after.semantic_revision, 1);
});

test('four semantic operations enforce selection, final Cluster membership, ownership and atomic rejection', async (t) => {
  const ws = buildPublishedWorkspace(); t.after(ws.cleanup);
  writeFileSync(join(ws.root, 'payment.ts'), 'export function pay() { return 1; }');
  const files = await queryCommands.map_browse_files({ root: ws.root });
  const payment = files.items.find((f) => f.path === 'payment.ts');
  const oldFile = files.items.find((f) => f.highlights.length > 0);
  const oldNode = oldFile.highlights[0];
  const pay = await queryCommands.map_inspect_node({ root: ws.root, query: 'pay' });
  const base = pay.base;
  for (const invalid of [
    { op: 'node', ...pay.focus.reference, purpose: 'Old protocol' },
    { op: 'update', object: 'node', ...pay.focus.reference, purpose: 'Old field' },
    { op: 'update', object: 'node', ...pay.focus.reference },
    { op: 'keep', object: 'cluster', key: 'app', instructions: 'Cannot write' },
    { op: 'delete', object: 'file', path: oldFile.path, cluster: 'app' },
  ]) {
    assert.equal(apply(ws.root, base, [invalid]).json.error.code, 'SCHEMA_INVALID');
  }
  assert.equal(apply(ws.root, base, [{ op: 'update', object: 'node', ...pay.focus.reference, instructions: 'Not selected' }]).json.error.code, 'NOT_SELECTED');
  assert.equal(apply(ws.root, base, [{ op: 'create', object: 'node', ...oldNode.reference, instructions: 'Already selected' }]).json.error.code, 'ALREADY_EXISTS');
  assert.equal(apply(ws.root, base, [{ op: 'delete', object: 'cluster', key: 'app' }]).json.error.code, 'CLUSTER_NOT_EMPTY');
  const rollback = apply(ws.root, base, [
    { op: 'update', object: 'file', path: oldFile.path, instructions: 'Must roll back' },
    { op: 'create', object: 'cluster', key: 'empty', instructions: 'Has no member' },
  ]);
  assert.equal(rollback.json.error.code, 'EMPTY_CLUSTER');
  const unchanged = await queryCommands.map_browse_files({ root: ws.root, file_ids: [oldFile.file_id] });
  assert.deepEqual(unchanged.items[0].semantics, oldFile.semantics);
  const operations = [
    { op: 'create', object: 'node', ...pay.focus.reference, instructions: 'Authorize payment' },
    { op: 'create', object: 'file', path: payment.path, cluster: 'payments', instructions: 'Provide payment authorization' },
    { op: 'create', object: 'cluster', key: 'payments', instructions: 'Handle payment authorization' },
    { op: 'delete', object: 'node', ...oldNode.reference },
    { op: 'delete', object: 'file', path: oldFile.path },
    { op: 'keep', object: 'cluster', key: 'app' },
  ];
  const accepted = apply(ws.root, base, operations);
  assert.equal(accepted.code, 0, accepted.stdout);
  assert.equal(apply(ws.root, base, operations).json.already_applied, true);
  const detail = await queryCommands.map_browse_files({ root: ws.root, file_ids: [payment.file_id, oldFile.file_id] });
  assert.equal(detail.items[0].semantics.status, 'reviewed');
  assert.equal(detail.items[0].highlights[0].node_id, pay.focus.node_id);
  assert.equal(detail.items[1].semantics.status, 'not_selected');
  assert.equal(detail.items[1].cluster_id, oldFile.cluster_id);
  assert.equal(detail.items[1].highlights.some((n) => n.node_id === oldNode.node_id), false);
  assert.equal(detail.items[1].highlights.length, oldFile.highlights.length - 1);
  assert.equal((await queryCommands.map_inspect_node({ root: ws.root, target_id: oldNode.node_id })).focus.semantics.status, 'not_selected');
  assert.equal((await queryCommands.map_overview({ root: ws.root, cluster_id: oldFile.cluster_id })).focus.semantics.status, 'reviewed');
  const remove = apply(ws.root, detail.base, [
    { op: 'update', object: 'file', path: payment.path, cluster: 'app', instructions: 'Provide payment authorization' },
    { op: 'delete', object: 'cluster', key: 'payments' },
    { op: 'keep', object: 'cluster', key: 'app' },
  ]);
  assert.equal(remove.code, 0, remove.stdout);
  assert.equal(sql(ws.root, (db) => db.prepare("SELECT 1 FROM clusters WHERE key = 'payments'").get()), undefined);
});
