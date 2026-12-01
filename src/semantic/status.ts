import type { Database } from '../storage/database.js';

export interface MaintenanceStatus {
  open_items: number;
  pending_files: number;
  needs_review: number;
  automatic: 'not_verified' | 'active' | 'degraded';
  task_state: string | null;
}

export function maintenanceStatus(db: Database): MaintenanceStatus {
  const reviews = db.get<{ n: number }>(`WITH selected AS (
    SELECT instructions, review_status FROM clusters WHERE cluster_type <> 'pending'
    UNION ALL SELECT s.instructions, s.review_status FROM files f LEFT JOIN semantics s ON s.node_id = f.file_id WHERE f.important = 1
    UNION ALL SELECT s.instructions, s.review_status FROM semantics s WHERE EXISTS (SELECT 1 FROM file_highlights h WHERE h.node_id = s.node_id)
    UNION ALL SELECT NULL, NULL FROM nodes n WHERE EXISTS (SELECT 1 FROM file_highlights h WHERE h.node_id = n.node_id)
      AND NOT EXISTS (SELECT 1 FROM semantics s WHERE s.node_id = n.node_id)
  ) SELECT COUNT(*) AS n FROM selected WHERE instructions IS NULL OR instructions = '' OR review_status IS NULL OR review_status <> 'reviewed'`)!.n;
  const pending = db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM files f LEFT JOIN clusters c ON c.cluster_id = f.cluster_id WHERE f.cluster_id IS NULL OR c.cluster_type = 'pending'`)!.n;
  const task = db.get<{ state: string }>('SELECT state FROM semantic_tasks ORDER BY updated_at DESC, rowid DESC LIMIT 1');
  return { open_items: reviews, pending_files: pending, needs_review: reviews,
    task_state: task?.state ?? null,
    automatic: !task ? 'not_verified' : ['complete', 'skip', 'partial', 'deferred', 'running', 'awaiting_result'].includes(task.state) ? 'active' : 'degraded' };
}

/** Diagnostics reuse meta; task states stay in the existing text column. */
export function recordTask(db: Database, id: string, state: string, reason?: string): void {
  db.run('UPDATE semantic_tasks SET state = ?, updated_at = ? WHERE worklist_id = ?', state, Date.now(), id);
  db.run('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', `task_reason:${id}`, reason ?? '');
}

export function lastCycleSummary(db: Database): unknown {
  return db.get(`SELECT worklist_id, session_id, turn_id, state, route, updated_at,
    (SELECT value FROM meta WHERE key = 'task_reason:' || worklist_id) AS reason
    FROM semantic_tasks ORDER BY updated_at DESC, rowid DESC LIMIT 1`) ?? null;
}
