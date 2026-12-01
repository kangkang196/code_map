import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { agentCommand, agentExecutable, codexMcpServers } from '../../dist/semantic/agent-runner.js';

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
