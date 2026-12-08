import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureSource } from '../../dist/semantic/agent-runner.js';
import { parseEvent, StopEventSchema } from '../../dist/hooks/events.js';

const session = '12345678-1234-1234-1234-123456789abc';
const sourceRows = () => [
  { type: 'session_meta', payload: { id: session, model_provider: 'source-provider' } },
  { type: 'turn_context', payload: { turn_id: 'older', model: 'older-model', effort: 'low' } },
  { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ text: 'Older task' }] } },
  { type: 'turn_context', payload: { turn_id: 'turn', model: 'source-model', effort: 'high', summary: 'none', service_tier: 'priority' } },
  { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ text: 'Review source changes' }] } },
  { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ text: 'Changes ready' }] } },
  { type: 'turn_context', payload: { turn_id: 'later', model: 'later-model', effort: 'low' } },
  { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ text: 'Later task' }] } },
];

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'codemap-source-'));
  const previous = { CODEX_THREAD_ID: process.env.CODEX_THREAD_ID, CODEX_HOME: process.env.CODEX_HOME };
  delete process.env.CODEX_THREAD_ID;
  process.env.CODEX_HOME = root;
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  const directory = join(root, 'sessions', '2026', '12', '08');
  mkdirSync(directory, { recursive: true });
  const path = join(directory, `rollout-2026-12-08T00-00-00-${session}.jsonl`);
  const write = (rows) => writeFileSync(path, rows.map(JSON.stringify).join('\n'));
  write(sourceRows());
  const event = (extra = {}) => parseEvent(StopEventSchema, JSON.stringify({
    hook_event_name: 'Stop', cwd: root, session_id: session, turn_id: 'turn',
    transcript_path: path, model: 'source-model', stop_hook_active: false,
    last_assistant_message: 'Changes ready', ...extra,
  }));
  return { root, path, write, event };
}

test('standard Stop retains model and event name, and accepts a null transcript', (t) => {
  const f = fixture(t);
  const event = f.event({ transcript_path: null });
  assert.equal(event.hook_event_name, 'Stop');
  assert.equal(event.model, 'source-model');
  assert.equal(event.transcript_path, null);
});

test('standard Codex Stop captures the bound turn without an injected runtime or thread environment', (t) => {
  const f = fixture(t);
  for (const thread of [undefined, '', 'different-session']) {
    if (thread === undefined) delete process.env.CODEX_THREAD_ID; else process.env.CODEX_THREAD_ID = thread;
    const source = captureSource(f.event());
    assert.equal(source.kind, 'codex');
    assert.equal(source.session_id, session);
    assert.equal(source.turn_id, 'turn');
    assert.equal(source.model, 'source-model');
    assert.equal(source.model_provider, 'source-provider');
    assert.equal(source.effort, 'high');
    assert.equal(source.summary, 'none');
    assert.equal(source.service_tier, 'priority');
    assert.deepEqual(source.context, ['user: Review source changes', 'assistant: Changes ready']);
  }
});

test('null or absent transcript discovers only the named Codex session under CODEX_HOME', (t) => {
  const f = fixture(t);
  for (const transcript_path of [null, undefined]) {
    assert.equal(captureSource(f.event({ transcript_path })).session_id, session);
  }
  assert.throws(() => captureSource(f.event({ transcript_path: null, session_id: 'other-session' })), { state: 'pending' });
});

test('effective model uses the standard Stop field and keeps explicit runtime overrides', (t) => {
  const f = fixture(t);
  const rows = sourceRows(); delete rows[3].payload.model; f.write(rows);
  assert.equal(captureSource(f.event()).model, 'source-model');
  assert.equal(captureSource(f.event({ model: undefined, maintenance_runtime: { kind: 'codex', model: 'override-model' } })).model, 'override-model');
  rows[3].payload.model = 'transcript-model'; f.write(rows);
  assert.equal(captureSource(f.event({ model: undefined })).model, 'transcript-model');
});

test('Codex source inference still rejects session and turn mismatches with complete overrides', (t) => {
  const f = fixture(t);
  const maintenance_runtime = { kind: 'codex', model: 'override-model', model_provider: 'override-provider', effort: 'high' };
  process.env.CODEX_THREAD_ID = 'other-session';
  assert.throws(() => captureSource(f.event({ session_id: 'other-session', maintenance_runtime })), { state: 'pending', message: 'source session mismatch' });
  for (const turn_id of ['other-turn', undefined]) {
    assert.throws(() => captureSource(f.event({ turn_id, maintenance_runtime })), { state: 'pending', message: 'source turn unavailable' });
  }
});

test('missing effective parameters or task context stay pending', (t) => {
  const f = fixture(t);
  const reasons = { model_provider: 'effective source provider/reasoning parameters unavailable',
    effort: 'effective source provider/reasoning parameters unavailable', model: 'effective source model unavailable',
    context: 'source turn context unavailable' };
  for (const [field, message] of Object.entries(reasons)) {
    const rows = sourceRows();
    if (field === 'model_provider') delete rows[0].payload.model_provider;
    else if (field === 'context') rows.splice(4, 2);
    else delete rows[3].payload[field];
    f.write(rows);
    assert.throws(() => captureSource(f.event({ model: undefined })), { state: 'pending', message }, field);
  }
});

test('unavailable, malformed and unknown transcripts stay pending even with a matching thread environment', (t) => {
  const f = fixture(t);
  process.env.CODEX_THREAD_ID = session;
  assert.throws(() => captureSource(f.event({ transcript_path: join(f.root, 'missing.jsonl') })), { state: 'pending' });
  for (const text of ['not JSON', JSON.stringify({ type: 'unknown', payload: {} })]) {
    writeFileSync(f.path, text);
    assert.throws(() => captureSource(f.event()), { state: 'pending' });
  }
});

test('Claude still requires an explicit runtime and effective model/effort', (t) => {
  const f = fixture(t);
  f.write([{ type: 'user', sessionId: session, message: { content: [{ text: 'Claude task' }] } }]);
  assert.throws(() => captureSource(f.event()), { state: 'pending' });
  assert.throws(() => captureSource(f.event({ maintenance_runtime: { kind: 'claude' } })), { state: 'pending' });
  const source = captureSource(f.event({ maintenance_runtime: { kind: 'claude', model: 'claude-source', effort: 'high' } }));
  assert.equal(source.kind, 'claude');
  assert.equal(source.model, 'claude-source');
  assert.deepEqual(source.context, ['user: Claude task']);
});
