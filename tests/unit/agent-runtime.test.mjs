import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { agentCommand, agentEnvironment, agentExecutable, codexMcpServers } from '../../dist/semantic/agent-runner.js';

test('Codex standalone environment removes desktop identity and parent thread without changing inherited settings', () => {
  for (const flag of ['1', '0', '']) {
    const inherited = Object.freeze({ Path: 'runtime-path', CODEX_THREAD_ID: 'parent', CODEX_WINDOWS_REGISTERED_CORE: flag,
      HTTP_PROXY: 'proxy', NO_PROXY: 'localhost', CODEX_API_KEY: 'test-credential', CLAUDECODE: 'other-provider' });
    assert.deepEqual(agentEnvironment('codex', inherited), { Path: 'runtime-path', HTTP_PROXY: 'proxy', NO_PROXY: 'localhost',
      CODEX_API_KEY: 'test-credential', CLAUDECODE: 'other-provider', CODE_MAP_MAINTENANCE: '1' });
    assert.equal(inherited.CODEX_WINDOWS_REGISTERED_CORE, flag);
    assert.equal(inherited.CODEX_THREAD_ID, 'parent');
  }
});

test('provider launch markers are matched case-insensitively', () => {
  assert.deepEqual(agentEnvironment('codex', { Codex_Thread_Id: 'parent', codex_windows_registered_core: '1' }),
    { CODE_MAP_MAINTENANCE: '1' });
  assert.deepEqual(agentEnvironment('claude', { ClaudeCode: '1' }), { CODE_MAP_MAINTENANCE: '1' });
});

test('Claude standalone environment removes only its nesting marker and preserves the parent environment', () => {
  const inherited = Object.freeze({ CLAUDECODE: '1', CODEX_THREAD_ID: 'other-provider', CODEX_WINDOWS_REGISTERED_CORE: '1',
    ANTHROPIC_API_KEY: 'test-credential', HTTPS_PROXY: 'proxy' });
  assert.deepEqual(agentEnvironment('claude', inherited), { CODEX_THREAD_ID: 'other-provider', CODEX_WINDOWS_REGISTERED_CORE: '1',
    ANTHROPIC_API_KEY: 'test-credential', HTTPS_PROXY: 'proxy', CODE_MAP_MAINTENANCE: '1' });
  assert.equal(inherited.CLAUDECODE, '1');
});

test('provider resolution ignores workspace executables and relative PATH entries', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'codemap-runtime-')); t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'project'); const trusted = join(base, 'tools');
  mkdirSync(root); mkdirSync(trusted);
  const name = process.platform === 'win32' ? 'codex.exe' : 'codex';
  writeFileSync(join(root, name), 'untrusted'); writeFileSync(join(trusted, name), 'trusted');
  assert.throws(() => agentExecutable('codex', root, { PATH: `.${delimiter}${root}` }), { state: 'pending' });
  assert.equal(agentExecutable('codex', root, { PATH: `${root}${delimiter}${trusted}` }), realpathSync(join(trusted, name)));
  assert.equal(agentExecutable('codex', root, { Path: trusted }), realpathSync(join(trusted, name)));
});

test('unavailable MCP inventory is optional for starting an Agent', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'codemap-no-mcp-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  // Node has no mcp subcommand; it exits without running a model or external service.
  assert.deepEqual(await codexMcpServers(process.execPath, root, process.env), []);
});

test('MCP names that cannot be safely overridden do not block valid disable operations', () => {
  const source = { kind: 'codex', model: 'source-model', model_provider: 'source-provider', effort: 'high' };
  const { args } = agentCommand(source, undefined, ['write-mcp', 'server.with.dots', 'server"quoted']);
  assert.ok(args.includes('mcp_servers.write-mcp.enabled=false'));
  assert.equal(args.some((arg) => arg.includes('server.with.dots') || arg.includes('server"quoted')), false);
  assert.ok(args.includes('read-only')); assert.ok(args.includes('--ignore-rules'));
});
