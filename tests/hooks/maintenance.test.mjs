import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, linkSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { buildPublishedWorkspace, repoRoot, runCli } from '../helpers/workspace.mjs';
import { openWorkspace, closeWorkspace } from '../../dist/workspace/context.js';
import { prepareWorklist } from '../../dist/semantic/worklist.js';
import { executeTask, maintenancePrompt } from '../../dist/semantic/executor.js';
import { maintenanceStatus } from '../../dist/semantic/status.js';
import { runBackground, recoverBackground } from '../../dist/semantic/background.js';
import { AgentError, agentCommand, captureSource, parseAgentResult } from '../../dist/semantic/agent-runner.js';

function sql(root, statement, ...args) {
  const db = new DatabaseSync(join(root, '.codemap/index.sqlite'));
  try { db.exec('PRAGMA busy_timeout = 5000'); return db.prepare(statement).all(...args); } finally { db.close(); }
}
const tasks = (root) => sql(root, 'SELECT * FROM semantic_tasks ORDER BY rowid');
const latest = (root) => tasks(root).at(-1);
const version = (root) => sql(root, 'SELECT semantic_revision FROM workspace_state')[0].semantic_revision;
const keep = (r) => ({ op: 'keep', object: r.kind, ...(r.kind === 'cluster' ? { key: r.key } : { path: r.path,
  ...(r.kind === 'node' ? { name: r.name, start_line: r.start_line, start_byte: r.start_byte } : {}) }) });
function edit(root) { writeFileSync(join(root, 'orders/service.py'), readFileSync(join(root, 'orders/service.py'), 'utf8').replace('def create_order(request):', 'def create_order(request, dry_run=False):')); }
function hook(root, event = {}, env = {}) {
  const result = spawnSync(process.execPath, [join(repoRoot, 'dist/hook-stop.mjs')], { windowsHide: true, encoding: 'utf8',
    input: JSON.stringify({ cwd: root, session_id: 'source', turn_id: 'turn', ...event }),
    env: { ...process.env, CODE_MAP_MAINTENANCE: '', CODEX_THREAD_ID: '', ...env } });
  assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout);
}
function register(root, route = 'main') {
  runCli(['sync', '--root', root]);
  const ctx = openWorkspace(root, true);
  try {
    const work = prepareWorklist(ctx.db, { sessionId: 'source', turnId: 'turn', route });
    ctx.db.run('UPDATE semantic_tasks SET state = ?, branch_id = ? WHERE worklist_id = ?', route === 'main' ? 'awaiting_result' : 'pending', route === 'main' ? null : 'child', work.worklist_id);
    return work;
  } finally { closeWorkspace(ctx); }
}

test('both modes record skip without changing semantics, and main remains the default', (t) => {
  for (const route of ['main', 'background']) {
    const ws = buildPublishedWorkspace(); t.after(ws.cleanup);
    if (route === 'background') {
      const path = join(ws.root, '.codemap/state.json'); writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path)), maintenance_mode: route }));
    }
    assert.deepEqual(hook(ws.root), {}); assert.equal(latest(ws.root).state, 'skip');
    assert.equal(version(ws.root), 1);
    edit(ws.root);
    const next = hook(ws.root, { turn_id: 'next' });
    assert.equal(route === 'main' ? next.decision : undefined, route === 'main' ? 'block' : undefined);
    assert.equal(latest(ws.root).state, route === 'main' ? 'awaiting_result' : 'pending');
  }
});

test('empty and partial main results preserve pending items and allow only later turns to retry', async (t) => {
  for (const partial of [false, true]) {
    const ws = buildPublishedWorkspace(); t.after(ws.cleanup); edit(ws.root);
    assert.equal(hook(ws.root).decision, 'block');
    const work = JSON.parse(latest(ws.root).worklist);
    const operations = partial ? [keep(work.reviews[0])] : [];
    hook(ws.root, { stop_hook_active: true, last_assistant_message: JSON.stringify(operations) });
    assert.equal(latest(ws.root).state, partial ? 'partial' : 'deferred');
    assert.equal(version(ws.root), partial ? 2 : 1);
    assert.deepEqual(hook(ws.root), {}); assert.equal(tasks(ws.root).length, 1);
    assert.equal(hook(ws.root, { turn_id: 'next' }).decision, 'block');
    assert.equal(tasks(ws.root).length, 2);
  }
});

test('legacy complete cannot hide reviews; active results keep their original route after a mode switch', (t) => {
  const ws = buildPublishedWorkspace(); t.after(ws.cleanup); edit(ws.root); hook(ws.root);
  sql(ws.root, "UPDATE semantic_tasks SET state = 'complete'");
  assert.equal(hook(ws.root, { turn_id: 'next' }).decision, 'block');
  const work = JSON.parse(latest(ws.root).worklist);
  const path = join(ws.root, '.codemap/state.json'); writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path)), maintenance_mode: 'background' }));
  hook(ws.root, { turn_id: 'next', stop_hook_active: true, last_assistant_message: JSON.stringify(work.reviews.map(keep)) });
  assert.equal(latest(ws.root).state, 'complete');
});

test('executor rejects route/session/worklist mismatches, new terminal submissions and stale or invalid results', async (t) => {
  const ws = buildPublishedWorkspace(); t.after(ws.cleanup); edit(ws.root); const work = register(ws.root);
  const result = JSON.stringify(work.reviews.map(keep));
  assert.equal(await executeTask(ws.root, work, result, 'background', 'child'), false);
  assert.equal(await executeTask(ws.root, { ...work, session_id: 'other' }, result, 'main'), false);
  assert.equal(version(ws.root), 1);
  assert.equal(await executeTask(ws.root, work, result, 'main'), true);
  assert.equal(await executeTask(ws.root, work, result, 'main'), true);
  assert.equal(await executeTask(ws.root, work, '[]', 'main'), false);
  assert.equal(version(ws.root), 2);
  assert.equal(sql(ws.root, "SELECT COUNT(*) AS n FROM maintenance WHERE target_kind = '__patch__'")[0].n, 2); // bootstrap + one task
  for (const input of ['not JSON', 'x'.repeat(65537), '[]']) {
    const other = buildPublishedWorkspace(); t.after(other.cleanup); edit(other.root); const old = register(other.root);
    if (input === '[]') writeFileSync(join(other.root, 'later.ts'), 'export const later = 1;');
    await executeTask(other.root, old, input, 'main');
    assert.equal(latest(other.root).state, input === '[]' ? 'conflict' : input.length > 65536 ? 'limited' : 'failed');
    assert.equal(version(other.root), 1);
  }
});

test('background worker claims once, applies only its independent response and classifies all outcomes', async (t) => {
  for (const outcome of ['complete', 'partial', 'deferred', 'failed', 'limited', 'pending']) {
    const ws = buildPublishedWorkspace(); t.after(ws.cleanup); edit(ws.root); const work = register(ws.root, 'background');
    const directory = join(ws.root, '.codemap/maintenance', work.worklist_id); mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'source.json'), JSON.stringify({ kind: 'codex', session_id: 'source', turn_id: 'turn', model: 'source-model', model_provider: 'source-provider', effort: 'high', context: ['source task'] }));
    let calls = 0;
    const runner = async () => {
      calls++; assert.equal(latest(ws.root).state, 'running');
      await runBackground(ws.root, work.worklist_id, async () => { assert.fail('duplicate claim'); });
      if (['failed', 'limited', 'pending'].includes(outcome)) throw new AgentError(outcome, 'test runtime outcome');
      return { session_id: 'child', text: JSON.stringify(outcome === 'deferred' ? [] : outcome === 'partial' ? [keep(work.reviews[0])] : work.reviews.map(keep)) };
    };
    await runBackground(ws.root, work.worklist_id, runner);
    assert.equal(calls, 1); assert.equal(latest(ws.root).state, outcome);
    assert.equal(version(ws.root), ['complete', 'partial'].includes(outcome) ? 2 : 1);
    const ctx = openWorkspace(ws.root, true);
    try { assert.notEqual(maintenanceStatus(ctx.db).automatic, ['partial', 'deferred'].includes(outcome) ? 'degraded' : 'impossible'); }
    finally { closeWorkspace(ctx); }
  }
});

test('recovery keeps live workers and releases orphan slots without inventing success', (t) => {
  const ws = buildPublishedWorkspace(); t.after(ws.cleanup); edit(ws.root); const work = register(ws.root, 'background');
  sql(ws.root, "UPDATE semantic_tasks SET state = 'running'");
  sql(ws.root, 'INSERT OR REPLACE INTO meta (key,value) VALUES (?,?)', `task_owner:${work.worklist_id}`, JSON.stringify({ worker_pid: process.pid }));
  const ctx = openWorkspace(ws.root, true);
  try {
    recoverBackground(ws.root, ctx.db); assert.equal(latest(ws.root).state, 'running');
    ctx.db.run('UPDATE semantic_tasks SET updated_at = ?', Date.now() - 3_600_000);
    recoverBackground(ws.root, ctx.db); assert.equal(latest(ws.root).state, 'running');
    const stopped = spawnSync(process.execPath, ['-e', ''], { windowsHide: true });
    assert.equal(stopped.status, 0);
    ctx.db.run('INSERT OR REPLACE INTO meta (key,value) VALUES (?,?)', `task_owner:${work.worklist_id}`, JSON.stringify({ worker_pid: stopped.pid }));
    ctx.db.run('UPDATE semantic_tasks SET updated_at = ?', Date.now());
    recoverBackground(ws.root, ctx.db); assert.equal(latest(ws.root).state, 'failed');
    ctx.db.run('DELETE FROM meta WHERE key = ?', `task_owner:${work.worklist_id}`);
    ctx.db.run("UPDATE semantic_tasks SET state = 'running', updated_at = ?", Date.now());
    recoverBackground(ws.root, ctx.db); assert.equal(latest(ws.root).state, 'running');
    ctx.db.run('UPDATE semantic_tasks SET updated_at = ?', Date.now() - 150_001);
    recoverBackground(ws.root, ctx.db); assert.equal(latest(ws.root).state, 'failed');
  } finally { closeWorkspace(ctx); }
  assert.equal(version(ws.root), 1);
});

test('provider parser rejects errors, progress, missing output and parent-session responses', () => {
  const source = { kind: 'codex', session_id: 'parent', model: 'm', model_provider: 'p', context: ['task'] };
  const good = [{ type: 'thread.started', thread_id: 'child' }, { type: 'item.completed', item: { type: 'agent_message', text: '[]' } }, { type: 'turn.completed' }];
  assert.equal(parseAgentResult(source, good.map(JSON.stringify).join('\n')).text, '[]');
  const recovered = [good[0], { type: 'error', message: 'Reconnecting... 2/5 (request timed out)' },
    { type: 'item.completed', item: { type: 'command_execution', status: 'failed' } }, ...good.slice(1)];
  assert.equal(parseAgentResult(source, recovered.map(JSON.stringify).join('\n')).text, '[]');
  for (const bad of [good.slice(0, 2), [...good, { type: 'error' }],
    [...good, { type: 'item.completed', item: { type: 'command_execution', status: 'failed' } }],
    good.map((e) => e.type === 'thread.started' ? { ...e, thread_id: 'parent' } : e)]) {
    assert.throws(() => parseAgentResult(source, bad.map(JSON.stringify).join('\n')));
  }
  assert.throws(() => parseAgentResult({ ...source, kind: 'claude' }, JSON.stringify({ type: 'result', subtype: 'error', is_error: true, result: '[]', session_id: 'child' })));
  const args = agentCommand(source, undefined, ['write-mcp']).args.join(' ');
  for (const flag of ['read-only', '--ignore-rules', 'features.hooks=false', 'features.plugins=false', 'features.multi_agent=false', 'mcp_servers.write-mcp.enabled=false']) assert.ok(args.includes(flag));
  assert.equal(agentCommand(source, undefined, ['server.with.dots']).args.some((arg) => arg.includes('server.with.dots')), false);
  assert.ok(maintenancePrompt({}).includes('Missing source context is not proof of irrelevance'));
});

test('worker rechecks skip and superseded before starting an Agent; main interruption releases its slot', async (t) => {
  const empty = buildPublishedWorkspace(); t.after(empty.cleanup); const noWork = register(empty.root, 'background');
  await runBackground(empty.root, noWork.worklist_id, async () => assert.fail('skip cannot run an Agent'));
  assert.equal(latest(empty.root).state, 'skip'); assert.equal(version(empty.root), 1);
  const stale = buildPublishedWorkspace(); t.after(stale.cleanup); edit(stale.root); const work = register(stale.root, 'background');
  writeFileSync(join(stale.root, 'later.ts'), 'export const n = 1;'); runCli(['sync', '--root', stale.root]);
  await runBackground(stale.root, work.worklist_id, async () => assert.fail('superseded task cannot run an Agent'));
  assert.equal(latest(stale.root).state, 'superseded');
  const main = buildPublishedWorkspace(); t.after(main.cleanup); edit(main.root); hook(main.root);
  hook(main.root, { execution_status: 'interrupted', last_assistant_message: '[]' });
  assert.equal(latest(main.root).state, 'failed'); assert.equal(version(main.root), 1);
  assert.equal(sql(main.root, "SELECT COUNT(*) AS n FROM semantic_tasks WHERE state = 'awaiting_result'")[0].n, 0);
});

test('orphan recovery uses the exact idempotency record after an older apply-before-state interruption', (t) => {
  const ws = buildPublishedWorkspace(); t.after(ws.cleanup); edit(ws.root); const work = register(ws.root, 'background');
  sql(ws.root, "UPDATE semantic_tasks SET state = 'running'");
  const result = { session_id: 'child', text: JSON.stringify(work.reviews.map(keep)) };
  const directory = join(ws.root, '.codemap/maintenance', work.worklist_id); mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'result.json'), JSON.stringify(result));
  assert.equal(runCli(['annotate', '--root', ws.root, '--apply', '--base', work.base, '--input', '-'], { input: result.text }).code, 0);
  assert.equal(version(ws.root), 2);
  const ctx = openWorkspace(ws.root, true);
  try { recoverBackground(ws.root, ctx.db); recoverBackground(ws.root, ctx.db); }
  finally { closeWorkspace(ctx); }
  assert.equal(latest(ws.root).state, 'complete'); assert.equal(version(ws.root), 2);
});

test('background maintenance continues with best-effort MCP isolation', async (t) => {
  for (const scenario of ['disabled', 'unavailable', 'invalid', 'unrepresentable', 'unbounded']) {
    await t.test(scenario, async (t) => {
      const ws = buildPublishedWorkspace(); t.after(ws.cleanup); edit(ws.root);
      const path = join(ws.root, '.codemap/state.json'); writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path)), maintenance_mode: 'background' }));
      const sessionId = '12345678-1234-1234-1234-123456789abc';
      const sourceHome = join(ws.root, '.codemap/source-home');
      const sessions = join(sourceHome, 'sessions'); mkdirSync(sessions, { recursive: true });
      const sourcePath = join(sessions, `rollout-test-${sessionId}.jsonl`);
      const sourceText = [
        { type: 'session_meta', payload: { id: sessionId, model_provider: 'source-provider' } },
        { type: 'turn_context', payload: { turn_id: 'turn', model: 'source-model', effort: 'high', summary: 'none', service_tier: 'priority' } },
        { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ text: 'Review the modified order service.' }] } },
      ].map(JSON.stringify).join('\n'); writeFileSync(sourcePath, sourceText);
      const source = captureSource({ session_id: sessionId, turn_id: 'turn', transcript_path: sourcePath });
      assert.equal(source.model, 'source-model'); assert.equal(source.effort, 'high');
      assert.equal(source.summary, 'none'); assert.equal(source.service_tier, 'priority');
      const bin = mkdtempSync(join(tmpdir(), 'codemap-agent-bin-')); t.after(() => rmSync(bin, { recursive: true, force: true }));
      const executable = join(bin, process.platform === 'win32' ? 'codex.exe' : 'codex');
      try { linkSync(process.execPath, executable); } catch { copyFileSync(process.execPath, executable); }
      const fake = join(bin, 'fake.mjs');
      writeFileSync(fake, `import {basename} from 'node:path'; import {writeFileSync} from 'node:fs';
    // Accelerate the former 120-second deadline without shortening Agent work.
    if (process.env.CODEMAP_TEST_MCP === 'unbounded') {
     const schedule=globalThis.setTimeout;
     globalThis.setTimeout=(callback,ms,...args)=>schedule(callback,ms===120_000?50:ms,...args);
    }
    if (/^codex(?:\\.exe)?$/i.test(basename(process.execPath))) {
     if (process.env.CODEX_WINDOWS_REGISTERED_CORE) process.exit(11);
     if (basename(process.argv[1] ?? '') === 'mcp') {
      if (process.env.CODEMAP_TEST_MCP === 'unavailable') process.exit(2);
      if (process.env.CODEMAP_TEST_MCP === 'invalid') { console.log('not JSON'); process.exit(0); }
      const name=process.env.CODEMAP_TEST_MCP === 'unrepresentable' ? 'server.with.dots' : 'write-mcp';
      console.log(JSON.stringify([{name,enabled:true}])); process.exit(0);
     }
     const disabled=process.argv.includes('mcp_servers.write-mcp.enabled=false');
     if (disabled !== ['disabled','unbounded'].includes(process.env.CODEMAP_TEST_MCP)) process.exit(9);
     let input=''; for await (const chunk of process.stdin) input+=chunk;
     if (!input.includes('These limits apply to both built-in and MCP tools')) process.exit(10);
     const work=JSON.parse(input.split('Worklist: ')[1].split('\\nSource context snapshot')[0]);
     await new Promise(r=>setTimeout(r,1500));
     const operations=work.reviews.map(r=>({op:'keep',object:r.kind,...(r.kind==='cluster'?{key:r.key}:{path:r.path,...(r.kind==='node'?{name:r.name,start_line:r.start_line,start_byte:r.start_byte}:{})})}));
     writeFileSync(process.argv[process.argv.indexOf('--output-last-message')+1],JSON.stringify(operations));
     for (const e of [{type:'thread.started',thread_id:'independent'},{type:'turn.completed'}]) console.log(JSON.stringify(e));
     process.exit(0);
    }`);
      const before = readFileSync(join(ws.root, 'orders/service.py'), 'utf8');
      const env = { CODEMAP_TEST_MCP: scenario, PATH: `${bin}${delimiter}${process.env.PATH}`, NODE_OPTIONS: `--import=${pathToFileURL(fake).href}`,
        CODEX_HOME: sourceHome, CODEX_THREAD_ID: scenario === 'disabled' ? '' : 'different-session', CODEX_WINDOWS_REGISTERED_CORE: '1' };
      const transcriptPath = scenario === 'unavailable' ? null : scenario === 'invalid' ? undefined : sourcePath;
      assert.deepEqual(hook(ws.root, { hook_event_name: 'Stop', session_id: sessionId, model: 'source-model', transcript_path: transcriptPath }, env), {});
      assert.notEqual(latest(ws.root).state, 'complete');
      for (let i = 0; i < 60 && !['complete', 'failed', 'limited'].includes(latest(ws.root).state); i++) await delay(100);
      assert.equal(latest(ws.root).state, 'complete', JSON.stringify(sql(ws.root, "SELECT value FROM meta WHERE key LIKE 'task_reason:%'"))); assert.equal(latest(ws.root).branch_id, 'independent');
      assert.equal(version(ws.root), 2); assert.equal(readFileSync(sourcePath, 'utf8'), sourceText);
      assert.equal(readFileSync(join(ws.root, 'orders/service.py'), 'utf8'), before);
    });
  }
});
