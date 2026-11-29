import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TargetResolver } from '../../dist/workspace/targets.js';

test('readable references for repeated names scale linearly and remain distinct', () => {
  const count = 600;
  let positionReads = 0;
  const declarations = Array.from({ length: count }, (_, i) => ({
    node_id: `n${i}`, name: 'Same', qualified_name: 'Same',
    get start_line() { positionReads++; return 1; },
    get start_byte() { positionReads++; return i * 20; },
  }));
  const resolver = new TargetResolver({
    get: (sql) => sql.includes('SELECT file_id') ? { file_id: 'file', path: 'names.ts' } : { path: 'names.ts' },
    all: () => declarations,
  });
  const references = declarations.map((n) => resolver.reference(n.node_id));
  assert.equal(new Set(references.map((r) => JSON.stringify(r))).size, count);
  assert.ok(references.every((r) => r.path === 'names.ts' && r.name === 'Same' && r.start_line === 1));
  assert.ok(positionReads < count * 50, `reference generation performed ${positionReads} position reads for ${count} nodes`);
});
