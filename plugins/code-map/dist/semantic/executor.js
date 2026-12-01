import { openWorkspace, closeWorkspace } from '../workspace/context.js';
import { applyPatch, OPERATION_JSON_SCHEMA } from './apply.js';
import { maintenanceStatus, recordTask } from './status.js';
import { fingerprint } from './baseline.js';
export function maintenancePrompt(worklist) {
    return [
        'Maintain the Code Map worklist below. Read relevant source at the listed locations.',
        'Use the source task context only to judge relevance. Do not continue the source business task or its goals.',
        'Only when the source task is entirely unrelated to the whole worklist may you skip the whole list on relevance grounds.',
        'If any items are relevant, read their source and submit verified items. Leave other items pending.',
        'No edits this turn, unrelated items, or an unverifiable item do not justify skipping all relevant items. Missing source context is not proof of irrelevance.',
        'Inspect the relevant diff if needed and available. Use keep if the description still applies.',
        'Use op create/update/delete/keep and object cluster/file/node. Cluster targets use key; files use path; nodes use path and name (qualified name preferred, declaration position when ambiguous).',
        'Use instructions for concise code descriptions, not commands. Create/delete file or node selects/deselects semantics; it never creates/deletes source facts.',
        'Omit an item if you cannot verify it. Assign unassigned files only within the verified relevant scope; do not guess.',
        'You may select significant objects within the affected scope with a brief description.',
        'Use read-only tools. Do not edit source files, synchronize, apply operations or delegate work.',
        'Only read and analyze. These limits apply to both built-in and MCP tools, including any inherited MCP services that remain available. Do not use write-capable tool actions.',
        'To inspect objects by path/name, use use-code-map queries with freshness_mode: "verify".',
        'Return exactly one JSON array matching the supplied operation schema. [] means no verified operations, not completion. Do not disguise runtime failures as [].',
        'Do not add prose or Markdown. The executor will validate and apply your response.',
        `Operation schema: ${JSON.stringify(OPERATION_JSON_SCHEMA)}`,
        `Worklist: ${JSON.stringify(worklist)}`,
    ].join('\n');
}
/** Bind an Agent result before calling the shared leased writer. */
export async function executeTask(root, worklist, result, route, resultSessionId) {
    const ctx = openWorkspace(root, true);
    try {
        const db = ctx.db;
        if (!db || ctx.lifecycle.state !== 'ready')
            return false;
        return db.transaction(() => {
            const task = db.get('SELECT * FROM semantic_tasks WHERE worklist_id = ?', worklist.worklist_id);
            if (!task || task.route !== route || task.worklist !== JSON.stringify(worklist) || task.session_id !== worklist.session_id || task.turn_id !== worklist.turn_id)
                return false;
            if (route === 'background' && (!resultSessionId || task.branch_id !== resultSessionId || resultSessionId === task.session_id))
                return false;
            if (!['running', 'awaiting_result'].includes(task.state))
                return task.state === 'complete' &&
                    db.get('SELECT value FROM meta WHERE key = ?', `task_result:${worklist.worklist_id}`)?.value === fingerprint(result);
            if (task.state !== (route === 'main' ? 'awaiting_result' : 'running'))
                return false;
            if (!result.trim() || Buffer.byteLength(result, 'utf8') > 64 * 1024) {
                recordTask(db, worklist.worklist_id, result.trim() ? 'limited' : 'failed', 'missing or oversized final result');
                return false;
            }
            try {
                // Shared leased writer and task outcome commit atomically. A crash cannot leave an
                // applied patch with an active task; its existing idempotency journal also supports replay.
                const applied = applyPatch(db, result, worklist.base);
                const remaining = maintenanceStatus(db);
                const open = remaining.open_items + remaining.pending_files > 0;
                const state = applied.applied || applied.already_applied ? (open ? 'partial' : 'complete') : (open ? 'deferred' : 'skip');
                recordTask(db, worklist.worklist_id, state);
                db.run('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', `task_result:${worklist.worklist_id}`, fingerprint(result));
                return state === 'complete';
            }
            catch (err) {
                const code = err.code;
                recordTask(db, worklist.worklist_id, ['VERSION_CONFLICT', 'INDEX_STALE', 'WORKTREE_BUSY'].includes(code ?? '') ? 'conflict' : 'failed', code ?? 'result validation failed');
                return false;
            }
        });
    }
    catch (err) {
        ctx.db?.run("UPDATE semantic_tasks SET state = 'failed', updated_at = ? WHERE worklist_id = ? AND state IN ('running','awaiting_result')", Date.now(), worklist.worklist_id);
        throw err;
    }
    finally {
        closeWorkspace(ctx);
    }
}
