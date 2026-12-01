import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { agentExecutable } from '../../dist/semantic/agent-runner.js';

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
