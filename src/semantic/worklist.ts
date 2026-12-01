import { randomUUID } from 'node:crypto';
import type { Database } from '../storage/database.js';
import { PROTOCOL_VERSION } from '../storage/database.js';
import { readWorkspaceState } from '../index/build.js';
import { semanticSnapshot, type Semantics, type TargetKind } from './baseline.js';
import { TargetResolver, TargetError, ObjectReferenceSchema, type NodeReference } from '../workspace/targets.js';
import { submissionBase } from './base.js';

export type { TargetKind } from './baseline.js';
export interface Location { path: string; start_line?: number; end_line?: number }
export type Review = { semantics: Semantics } & (
  { kind: 'cluster'; key: string; locations: Location[] } |
  { kind: 'file'; path: string; location: Location } |
  ({ kind: 'node'; location: Location } & NodeReference)
);
export interface Worklist {
  schema_version: typeof PROTOCOL_VERSION;
  workspace_id: string;
  worklist_id: string;
  base: string;
  session_id?: string;
  turn_id?: string;
  base_physical_revision: number;
  base_semantic_revision: number;
  reviews: Review[];
  unassigned_files: { path: string }[];
  candidates: never[];
}

export function objectLocations(db: Database, kind: TargetKind, id: string): Location[] {
  if (kind === 'cluster') return db.all<Location>('SELECT path FROM files WHERE cluster_id = ? ORDER BY path', id);
  if (kind === 'file') return db.all<Location>('SELECT path FROM files WHERE file_id = ?', id);
  return db.all<Location>(`SELECT DISTINCT f.path, l.start_line, l.end_line FROM locations l JOIN files f ON f.file_id = l.file_id
    WHERE l.node_id = ? AND l.kind = 'definition' ORDER BY f.path, l.start_line`, id);
}

/** Full baseline difference. No session deltas, candidate prefill or item-count budget. */
export function prepareWorklist(db: Database, opts: { scope?: string[]; sessionId?: string; turnId?: string; route?: 'background' | 'main' } = {}): Worklist {
  const ws = readWorkspaceState(db)!;
  const snapshot = semanticSnapshot(db);
  const worklistId = randomUUID();
  const reviews: Review[] = [];
  const resolver = new TargetResolver(db);
  const scope = opts.scope?.length ? new Set(opts.scope.map((input) => {
    // Keep legacy ID scopes for callers; readable scopes are explicit JSON object references.
    if (!input.trimStart().startsWith('{')) return input;
    let raw: unknown;
    try { raw = JSON.parse(input); } catch { throw new TargetError('INVALID_ARGUMENT', 'scope must be an object reference'); }
    const parsed = ObjectReferenceSchema.safeParse(raw);
    if (!parsed.success) throw new TargetError('INVALID_ARGUMENT', 'scope must identify a Cluster key, file path or node path + name');
    const ref = parsed.data;
    if (ref.object === 'file') return resolver.file(ref.path).file_id;
    if (ref.object === 'node') return resolver.node(ref).node_id;
    const id = db.get<{ cluster_id: string }>('SELECT cluster_id FROM clusters WHERE key = ?', ref.key)?.cluster_id;
    if (!id) throw new TargetError('NOT_FOUND', `unknown Cluster key: ${ref.key}`);
    return id;
  })) : null;
  if (scope) for (const id of scope) if (![...snapshot.values()].some((o) => o.id === id)) throw new TargetError('NOT_FOUND', `unknown scope ${id}`);
  for (const o of snapshot.values()) {
    if (scope ? !scope.has(o.id) : !['missing', 'needs_review'].includes(o.semantics.status)) continue;
    const locations = objectLocations(db, o.kind, o.id);
    if (o.kind === 'cluster') {
      const key = db.get<{ key: string }>('SELECT key FROM clusters WHERE cluster_id = ?', o.id)!.key;
      reviews.push({ kind: 'cluster', key, semantics: o.semantics, locations });
    } else if (o.kind === 'file') {
      reviews.push({ kind: 'file', path: locations[0]!.path, semantics: o.semantics, location: locations[0]! });
    } else {
      const reference = resolver.reference(o.id);
      if (reference) reviews.push({ kind: 'node', ...reference, semantics: o.semantics, location: locations[0]! });
    }
  }
  const unassigned = db.all<{ id: string; path: string }>(`SELECT f.file_id AS id, f.path FROM files f LEFT JOIN clusters c ON c.cluster_id = f.cluster_id
    WHERE f.cluster_id IS NULL OR c.cluster_type = 'pending' ORDER BY f.path`);
  const worklist: Worklist = { schema_version: PROTOCOL_VERSION, workspace_id: ws.workspace_id, worklist_id: worklistId,
    base: submissionBase(ws, opts.sessionId ? worklistId : undefined),
    ...(opts.sessionId ? { session_id: opts.sessionId, turn_id: opts.turnId ?? '' } : {}),
    base_physical_revision: ws.physical_revision, base_semantic_revision: ws.semantic_revision, reviews,
    unassigned_files: unassigned.filter((f) => !scope || scope.has(f.id)).map((f) => ({ path: f.path })), candidates: [] };
  if (opts.sessionId) {
    const accepted = new Map(db.all<{ kind: string; id: string; fingerprint: string }>('SELECT kind, id, fingerprint FROM semantic_baselines').map((r) => [`${r.kind}:${r.id}`, r.fingerprint]));
    const allowed = new Set([...snapshot].filter(([key, o]) => accepted.get(key) !== o.fingerprint || ['missing', 'needs_review'].includes(o.semantics.status)).map(([key]) => key));
    const includeFile = (id: string) => {
      allowed.add(`file:${id}`);
      for (const n of db.all<{ node_id: string }>("SELECT node_id FROM locations WHERE file_id = ? AND kind = 'definition'", id)) allowed.add(`node:${n.node_id}`);
    };
    for (const f of unassigned) includeFile(f.id);
    for (const o of snapshot.values()) if (o.kind === 'cluster' && allowed.has(`cluster:${o.id}`)) {
      for (const f of db.all<{ file_id: string }>('SELECT file_id FROM files WHERE cluster_id = ?', o.id)) includeFile(f.file_id);
    }
    db.run(`INSERT INTO semantic_tasks (worklist_id, session_id, turn_id, physical_revision, semantic_revision, state, route, worklist, allowed, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, worklistId, opts.sessionId, opts.turnId ?? '', ws.physical_revision, ws.semantic_revision,
      reviews.length || worklist.unassigned_files.length ? 'pending' : 'skip',
      opts.route ?? 'background', JSON.stringify(worklist), JSON.stringify([...allowed]), Date.now());
  }
  return worklist;
}
