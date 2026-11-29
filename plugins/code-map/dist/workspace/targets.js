import { z } from 'zod';
import { toProtocolPath } from './paths.js';
export const nodeSelector = {
    name: z.string().min(1),
    start_line: z.number().int().positive().optional(),
    start_byte: z.number().int().nonnegative().optional(),
};
export const NodeReferenceSchema = z.strictObject({ path: z.string().min(1), ...nodeSelector });
export const ObjectReferenceSchema = z.discriminatedUnion('object', [
    z.strictObject({ object: z.literal('cluster'), key: z.string().min(1) }),
    z.strictObject({ object: z.literal('file'), path: z.string().min(1) }),
    NodeReferenceSchema.extend({ object: z.literal('node') }),
]);
export class TargetError extends Error {
    code;
    candidates;
    constructor(code, message, candidates = []) {
        super(message);
        this.code = code;
        this.candidates = candidates;
    }
}
/** Lexical normalization only. Resolution uses included index facts, never a filesystem scan. */
export function targetPath(path) {
    if (/^[\\/]|^[a-zA-Z]:/.test(path) || path.split(/[\\/]/).includes('..')) {
        throw new TargetError('PATH_OUTSIDE_ROOT', 'path must be relative to the workspace');
    }
    const normalized = toProtocolPath(path);
    if (!normalized || path.includes('\0'))
        throw new TargetError('INVALID_ARGUMENT', 'a file path is required');
    return normalized;
}
/** Resolve readable references once per file; all identity/scope checks still use internal IDs. */
export class TargetResolver {
    db;
    declarations = new Map();
    references = new Map();
    constructor(db) {
        this.db = db;
    }
    file(path) {
        const normalized = targetPath(path);
        const file = this.db.get('SELECT file_id, path FROM files WHERE path = ?', normalized);
        if (!file)
            throw new TargetError('NOT_FOUND', `unknown included file: ${normalized}`);
        return file;
    }
    rows(path) {
        const file = this.file(path);
        let declarations = this.declarations.get(file.path);
        if (!declarations) {
            const rows = this.db.all(`SELECT n.node_id, n.name, n.qualified_name, l.start_line, l.start_byte
        FROM nodes n JOIN locations l ON l.node_id = n.node_id
        WHERE l.file_id = ? AND l.kind = 'definition' AND n.kind NOT IN ('workspace','directory','file','resource')
        ORDER BY l.start_byte, n.node_id`, file.file_id);
            declarations = { byName: new Map(), byId: new Map(), unique: new Map() };
            for (const row of rows) {
                if (!declarations.byId.has(row.node_id))
                    declarations.byId.set(row.node_id, row);
                for (const name of new Set([row.name, row.qualified_name])) {
                    const list = declarations.byName.get(name) ?? [];
                    list.push(row);
                    declarations.byName.set(name, list);
                    // Cache uniqueness by logical node, including overloads with multiple locations.
                    for (const position of [[name, null, null], [name, row.start_line, null], [name, row.start_line, row.start_byte]]) {
                        const key = JSON.stringify(position);
                        const previous = declarations.unique.get(key);
                        declarations.unique.set(key, previous === undefined || previous === row.node_id ? row.node_id : null);
                    }
                }
            }
            this.declarations.set(file.path, declarations);
        }
        return declarations;
    }
    matches(ref) {
        // Do not prefer a qualified match over short-name matches: a top-level foo and C.foo are ambiguous.
        const rows = (this.rows(ref.path).byName.get(ref.name) ?? []).filter((n) => (ref.start_line === undefined || n.start_line === ref.start_line) &&
            (ref.start_byte === undefined || n.start_byte === ref.start_byte));
        const unique = new Map();
        for (const row of rows)
            if (!unique.has(row.node_id))
                unique.set(row.node_id, row);
        return [...unique.values()];
    }
    node(ref) {
        const matches = this.matches(ref);
        if (!matches.length)
            throw new TargetError('NOT_FOUND', `unknown node: ${ref.path} ${ref.name}`);
        if (matches.length > 1)
            throw new TargetError('AMBIGUOUS_TARGET', `ambiguous node: ${ref.path} ${ref.name}; use a qualified name or declaration position`, matches.map((n) => this.reference(n.node_id)));
        return matches[0];
    }
    reference(id) {
        if (this.references.has(id))
            return this.references.get(id);
        const location = this.db.get(`SELECT f.path FROM locations l JOIN files f ON f.file_id = l.file_id
      WHERE l.node_id = ? AND l.kind = 'definition' ORDER BY f.path, l.start_byte LIMIT 1`, id);
        const declarations = location ? this.rows(location.path) : undefined;
        const row = declarations?.byId.get(id);
        if (!row || !location) {
            this.references.set(id, null);
            return null;
        }
        const ref = { path: location.path, name: row.qualified_name };
        const unique = () => declarations.unique.get(JSON.stringify([ref.name, ref.start_line ?? null, ref.start_byte ?? null])) === id;
        if (!unique())
            ref.start_line = row.start_line;
        if (!unique())
            ref.start_byte = row.start_byte;
        if (!unique())
            throw new TargetError('AMBIGUOUS_TARGET', `declaration cannot be uniquely addressed: ${JSON.stringify(ref)}`);
        this.references.set(id, ref);
        return ref;
    }
}
