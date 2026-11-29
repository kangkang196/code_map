// map_overview: browse clusters, a cluster's member files, or a directory's file structure.
// Cluster key, legacy ID and directory scope are mutually exclusive. Scope is a relative directory
// (`.` = root) matched segment-wise, never a file path.
import { QueryContext, QueryError, clampMaxBytes, directoryScope, fitItems, resolveCursorOffset, inputFingerprint } from './protocol.js';
export function mapOverview(input, prepared) {
    const ctx = QueryContext.open(input.root, prepared);
    try {
        return ctx.run(input.max_bytes, () => {
            if ([input.cluster_id, input.cluster_key, input.scope_path].filter((v) => v !== undefined).length > 1) {
                throw new QueryError('INVALID_ARGUMENT', 'cluster_id, cluster_key and scope_path are mutually exclusive', 2);
            }
            const mode = input.freshness_mode === 'verify' ? 'verify' : 'auto';
            const freshness = ctx.freshness(mode);
            const maxBytes = clampMaxBytes(input.max_bytes);
            const v = ctx.version();
            const cursorCtx = {
                workspaceId: v.workspace_id,
                physical_revision: v.physical_revision,
                semanticRevision: v.semantic_revision,
                fingerprint: inputFingerprint(['overview', input.cluster_id ?? null, input.cluster_key ?? null, input.scope_path ?? null]),
            };
            const offset = resolveCursorOffset(input.cursor, cursorCtx);
            const clusterId = input.cluster_key !== undefined
                ? ctx.db.get('SELECT cluster_id FROM clusters WHERE key = ?', input.cluster_key)?.cluster_id
                : input.cluster_id;
            if (input.cluster_key !== undefined && !clusterId)
                throw new QueryError('NOT_FOUND', `unknown Cluster key: ${input.cluster_key}`);
            if (clusterId) {
                const cluster = ctx.db.get('SELECT cluster_id, key, name, instructions, review_status FROM clusters WHERE cluster_id = ?', clusterId);
                if (!cluster)
                    throw new QueryError('NOT_FOUND', `unknown cluster_id: ${input.cluster_id}`, 2, 'call map_overview with only root to list clusters');
                const members = ctx.db.all(`SELECT f.file_id, f.path FROM files f
            WHERE f.cluster_id = ? ORDER BY f.path`, clusterId).map((r) => ({ file_id: r.file_id, path: r.path, semantics: ctx.semantics('file', r.file_id) }));
                const base = { mode: 'cluster_members', focus: { cluster_id: cluster.cluster_id, key: cluster.key, name: cluster.name, semantics: ctx.semantics('cluster', cluster.cluster_id) } };
                const { included, page } = fitItems({ base: baseWith(ctx, base, freshness), items: members, offset, maxBytes, ctx: cursorCtx, sortKeyOf: (m) => m.path });
                return { ...ctx.envelope({ status: 'ok', freshness, page }), ...base, items: included };
            }
            if (input.scope_path !== undefined) {
                const scope = directoryScope(ctx, input.scope_path);
                const prefix = scope === '.' ? '' : `${scope}/`;
                const rows = ctx.db.all(`SELECT f.file_id, f.path, f.cluster_id FROM files f
            WHERE substr(f.path, 1, length(?)) = ? ORDER BY f.path`, prefix, prefix).map((r) => ({ file_id: r.file_id, path: r.path, cluster_id: r.cluster_id, semantics: ctx.semantics('file', r.file_id) }));
                const base = { mode: 'directory', focus: { scope_path: scope } };
                const { included, page } = fitItems({ base: baseWith(ctx, base, freshness), items: rows, offset, maxBytes, ctx: cursorCtx, sortKeyOf: (r) => r.path });
                return { ...ctx.envelope({ status: 'ok', freshness, page }), ...base, items: included };
            }
            const clusters = ctx.db.all(`SELECT c.cluster_id, c.key, c.name, c.instructions, c.review_status,
                (SELECT COUNT(*) FROM files f WHERE f.cluster_id = c.cluster_id) AS member_count
           FROM clusters c ORDER BY c.name, c.cluster_id`).map((r) => ({ cluster_id: r.cluster_id, key: r.key, name: r.name, member_count: Number(r.member_count), semantics: ctx.semantics('cluster', r.cluster_id) }));
            const base = { mode: 'clusters' };
            const { included, page } = fitItems({ base: baseWith(ctx, base, freshness), items: clusters, offset, maxBytes, ctx: cursorCtx, sortKeyOf: (c) => c.name });
            return { ...ctx.envelope({ status: 'ok', freshness, page }), ...base, items: included };
        });
    }
    finally {
        ctx.close();
    }
}
// The base envelope must carry the common fields so byte fitting accounts for them.
function baseWith(ctx, base, freshness) {
    return { ...ctx.envelope({ status: 'ok', freshness, page: { total: 0, returned: 0, has_more: false, next_cursor: null } }), ...base, items: [] };
}
