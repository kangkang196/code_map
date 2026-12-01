import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { managedPath } from '../workspace/paths.js';
import { openWorkspace, closeWorkspace } from '../workspace/context.js';
import { readWorkspaceState } from '../index/build.js';
import { applyPatch } from './apply.js';
import { fingerprint } from './baseline.js';
import { executeTask, maintenancePrompt } from './executor.js';
import { maintenanceStatus, recordTask } from './status.js';
import { AgentError, captureSource, runAgent, SourceSchema } from './agent-runner.js';
const ownerSchema = z.object({ worker_pid: z.number().int().positive(), agent_pid: z.number().int().positive().optional() });
function taskPath(root, id, name) {
    if (!/^[0-9a-f-]{36}$/i.test(id))
        throw new Error('invalid task ID');
    return managedPath(root, `.codemap/maintenance/${id}/${name}`);
}
function alive(pid) { try {
    process.kill(pid, 0);
    return true;
}
catch {
    return false;
} }
function owner(db, id) {
    try {
        return ownerSchema.parse(JSON.parse(db.get('SELECT value FROM meta WHERE key = ?', `task_owner:${id}`)?.value ?? 'null'));
    }
    catch {
        return undefined;
    }
}
/** Only orphaned workers lose their active slot. Never reset a live worker on every Stop. */
export function recoverBackground(root, db) {
    for (const task of db.all("SELECT worklist_id, updated_at FROM semantic_tasks WHERE route = 'background' AND state = 'running'")) {
        const current = owner(db, task.worklist_id);
        if (current && alive(current.worker_pid) && Date.now() - task.updated_at < 150_000)
            continue;
        const worklist = JSON.parse(db.get('SELECT worklist FROM semantic_tasks WHERE worklist_id = ?', task.worklist_id).worklist);
        // Atomic execution normally makes this unnecessary. Older interrupted executions may
        // already have a journaled patch: replay that exact payload, never infer success from versions.
        if (db.get("SELECT 1 FROM maintenance WHERE target_kind = '__patch__' AND payload = ?", worklist.base)) {
            try {
                const saved = z.object({ session_id: z.string(), text: z.string() }).parse(JSON.parse(readFileSync(taskPath(root, task.worklist_id, 'result.json'), 'utf8')));
                if (saved.session_id !== db.get('SELECT branch_id FROM semantic_tasks WHERE worklist_id = ?', task.worklist_id)?.branch_id)
                    throw new Error('result binding mismatch');
                db.transaction(() => {
                    const applied = applyPatch(db, saved.text, worklist.base);
                    if (!applied.already_applied)
                        throw new Error('missing idempotency record');
                    const status = maintenanceStatus(db);
                    recordTask(db, task.worklist_id, status.open_items + status.pending_files ? 'partial' : 'complete');
                    db.run('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', `task_result:${task.worklist_id}`, fingerprint(saved.text));
                });
                continue;
            }
            catch { /* retain a failure rather than inventing completion */ }
        }
        // Compatibility hosts own no worker PID. Leave their fresh running tasks to the
        // owning adapter; an expired unowned slot can still be recovered after a crash.
        if (!current && Date.now() - task.updated_at < 150_000)
            continue;
        recordTask(db, task.worklist_id, 'failed', 'background worker interrupted; review retained');
    }
}
/** Hook waits for process creation only. Runtime or context unavailability stays pending. */
export async function dispatchBackground(root, id, event) {
    const ctx = openWorkspace(root, true);
    try {
        if (!ctx.db || ctx.lifecycle.state !== 'ready')
            return;
        if (!ctx.db.get("SELECT 1 FROM semantic_tasks WHERE worklist_id = ? AND session_id = ? AND turn_id = ? AND route = 'background' AND state = 'pending'", id, event.session_id, event.turn_id ?? ''))
            return;
        try {
            const source = captureSource(event);
            const directory = taskPath(root, id, '');
            mkdirSync(directory, { recursive: true });
            writeFileSync(taskPath(root, id, 'source.json'), JSON.stringify(source), 'utf8');
            await new Promise((resolve, reject) => {
                const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--background', root, id], {
                    cwd: root, detached: true, windowsHide: true, stdio: 'ignore', env: { ...process.env, CODE_MAP_MAINTENANCE: '1' },
                });
                child.once('error', reject);
                child.once('spawn', () => { child.unref(); resolve(); });
            });
        }
        catch (err) {
            recordTask(ctx.db, id, 'pending', err instanceof AgentError ? err.message : 'background entry or source snapshot unavailable');
        }
    }
    finally {
        closeWorkspace(ctx);
    }
}
/** One claim, one independent Agent, one validated result; no daemon or second queue. */
export async function runBackground(root, id, runner = runAgent) {
    const ctx = openWorkspace(root, true);
    let worklist;
    try {
        if (!ctx.db || ctx.lifecycle.state !== 'ready')
            return;
        const db = ctx.db;
        const claimed = db.transaction(() => {
            if (db.get("SELECT 1 FROM semantic_tasks WHERE state IN ('running','awaiting_result')"))
                return undefined;
            const task = db.get("SELECT worklist FROM semantic_tasks WHERE worklist_id = ? AND route = 'background' AND state = 'pending'", id);
            if (!task)
                return undefined;
            const work = JSON.parse(task.worklist);
            const ws = readWorkspaceState(db);
            if (ws.physical_revision !== work.base_physical_revision || ws.semantic_revision !== work.base_semantic_revision) {
                recordTask(db, id, 'superseded', 'worklist base changed before execution');
                return undefined;
            }
            recordTask(db, id, 'running');
            db.run('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', `task_owner:${id}`, JSON.stringify({ worker_pid: process.pid }));
            return work;
        });
        if (!claimed)
            return;
        worklist = claimed;
        // applyPatch([]) checks source freshness and the original task base before a skip.
        try {
            applyPatch(db, '[]', worklist.base);
            const status = maintenanceStatus(db);
            if (!status.open_items && !status.pending_files) {
                recordTask(db, id, 'skip');
                return;
            }
        }
        catch {
            recordTask(db, id, 'conflict', 'source or base changed before execution');
            return;
        }
    }
    finally {
        closeWorkspace(ctx);
    }
    try {
        let source;
        try {
            source = SourceSchema.parse(JSON.parse(readFileSync(taskPath(root, id, 'source.json'), 'utf8')));
        }
        catch {
            throw new AgentError('pending', 'source snapshot unavailable');
        }
        if (source.session_id !== worklist.session_id || source.turn_id !== worklist.turn_id)
            throw new AgentError('pending', 'source snapshot does not match task');
        const result = await runner(root, source, maintenancePrompt(worklist), 120_000, (pid) => {
            const running = openWorkspace(root, true);
            try {
                running.db?.run('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', `task_owner:${id}`, JSON.stringify({ worker_pid: process.pid, agent_pid: pid }));
            }
            finally {
                closeWorkspace(running);
            }
        }, taskPath(root, id, 'final.txt'));
        if (result.session_id === worklist.session_id)
            throw new AgentError('failed', 'maintenance result belongs to source session');
        writeFileSync(taskPath(root, id, 'result.json'), JSON.stringify(result), 'utf8');
        const binding = openWorkspace(root, true);
        try {
            binding.db?.run("UPDATE semantic_tasks SET branch_id = ? WHERE worklist_id = ? AND state = 'running' AND route = 'background'", result.session_id, id);
        }
        finally {
            closeWorkspace(binding);
        }
        await executeTask(root, worklist, result.text, 'background', result.session_id);
    }
    catch (err) {
        const failed = openWorkspace(root, true);
        try {
            if (failed.db?.get("SELECT 1 FROM semantic_tasks WHERE worklist_id = ? AND state = 'running'", id)) {
                recordTask(failed.db, id, err instanceof AgentError ? err.state : 'failed', err instanceof AgentError ? err.message : 'invalid source snapshot or worker failure');
            }
        }
        finally {
            closeWorkspace(failed);
        }
    }
}
if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === '--background') {
    const root = process.argv[3];
    const id = process.argv[4];
    if (root && id)
        void runBackground(root, id).catch(() => { process.exitCode = 4; });
}
