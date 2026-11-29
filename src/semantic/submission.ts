import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { Database } from '../storage/database.js';
import { managedPath } from '../workspace/paths.js';
import { TargetResolver, nodeSelector } from '../workspace/targets.js';
import { extractFileDocComment, extractNodeDocComment } from './comments.js';

export const PATCH_MAX_BYTES = 64 * 1024;
export const INITIAL_MAX_BYTES = 16 * 1024 * 1024;
const instructions = z.string().trim().min(1).max(240);
const location = z.strictObject({ path: z.string().min(1), start_line: z.number().int().positive().optional(), end_line: z.number().int().positive().optional() })
  .refine((v) => v.end_line === undefined || (v.start_line !== undefined && v.end_line >= v.start_line));
const common = { locations: z.array(location).max(16).optional() };

const action = z.enum(['create', 'update', 'delete', 'keep']);
export const OperationSchema = z.discriminatedUnion('object', [
  z.strictObject({ op: action, object: z.literal('cluster'), key: z.string().trim().min(1).max(160), name: z.string().trim().min(1).max(160).optional(), instructions: instructions.optional(), ...common }),
  z.strictObject({ op: action, object: z.literal('file'), path: z.string().min(1), cluster: z.string().min(1).optional(), instructions: instructions.optional(), ...common }),
  z.strictObject({ op: action, object: z.literal('node'), path: z.string().min(1), ...nodeSelector, instructions: instructions.optional(), ...common }),
]);
export const PatchSchema = z.array(OperationSchema);
export type Operation = z.infer<typeof OperationSchema>;
export const OPERATION_JSON_SCHEMA = z.toJSONSchema(PatchSchema);

export const InitialSchema = z.strictObject({
  clusters: z.array(z.strictObject({
    key: z.string().trim().min(1).max(160),
    name: z.string().trim().min(1).max(160),
    instructions,
    files: z.array(z.strictObject({
      path: z.string().min(1),
      important: z.boolean().optional(),
      instructions: instructions.optional(),
      highlights: z.array(z.strictObject({ ...nodeSelector, instructions: instructions.optional() })).max(8).optional(),
    })).min(1),
  })).min(1),
});
export const INITIAL_JSON_SCHEMA = z.toJSONSchema(InitialSchema);
export type FieldSources = Map<string, 'agent' | 'doc_comment'>;

export class ApplyError extends Error {
  constructor(readonly code: string, message: string, readonly fields: string[] = []) { super(message); }
}

/** Convert the complete semantic tree to the same operations used by incremental writes. */
export function normalizeInitial(db: Database, input: z.infer<typeof InitialSchema>, root: string): { operations: Operation[]; sources: FieldSources } {
  const files = new Map(db.all<{ file_id: string; path: string }>('SELECT file_id, path FROM files').map((f) => [f.file_id, f.path]));
  const resolver = new TargetResolver(db);
  const operations: Operation[] = [];
  const sources: FieldSources = new Map();
  const seen = new Set<string>();
  const clusters = new Set<string>();
  for (const cluster of input.clusters) {
    if (clusters.has(cluster.key)) throw new ApplyError('DUPLICATE_TARGET', `duplicate Cluster key: ${cluster.key}`);
    clusters.add(cluster.key);
    operations.push({ op: 'create', object: 'cluster', key: cluster.key, name: cluster.name, instructions: cluster.instructions });
    for (const file of cluster.files) {
      const { file_id: fileId, path } = resolver.file(file.path);
      if (seen.has(fileId)) throw new ApplyError('DUPLICATE_TARGET', `file appears more than once: ${file.path}`);
      seen.add(fileId);
      let text: string | undefined;
      const source = () => text ??= readFileSync(managedPath(root, path), 'utf8');
      const fileInstructions = file.important ? file.instructions ?? extractFileDocComment(source())?.slice(0, 240) ?? undefined : file.instructions;
      operations.push({ op: file.important ? 'create' : 'update', object: 'file', path, cluster: cluster.key, instructions: fileInstructions });
      sources.set(fileId, file.instructions ? 'agent' : 'doc_comment');
      for (const highlight of file.highlights ?? []) {
        const node = resolver.node({ path, ...highlight });
        const nodeInstructions = highlight.instructions ?? extractNodeDocComment(source(), node.start_line)?.slice(0, 240) ?? undefined;
        operations.push({ op: 'create', object: 'node', path, name: highlight.name, start_line: highlight.start_line, start_byte: highlight.start_byte, instructions: nodeInstructions });
        sources.set(node.node_id, highlight.instructions ? 'agent' : 'doc_comment');
      }
    }
  }
  if (!files.size || seen.size !== files.size) throw new ApplyError('INITIAL_INCOMPLETE', `${files.size - seen.size} included file(s) need a Cluster assignment`);
  return { operations, sources };
}
