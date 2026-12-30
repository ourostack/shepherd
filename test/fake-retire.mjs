import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';

export function nativeRetirementDb(t, file = ':memory:') {
  const schema = JSON.parse(fs.readFileSync(new URL('./fixtures/retirement-schema.json', import.meta.url)));
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  const quote = (s) => `"${s.replaceAll('"', '""')}"`;
  for (const [name, fields] of Object.entries(schema)) {
    const columns = fields.map(([column, type]) => {
      if (!['TEXT', 'INTEGER'].includes(type)) throw new Error('unsupported fixture type');
      return `${quote(column)} ${type}`;
    });
    const key = fields.filter(([, , pos]) => pos).sort((a, b) => a[2] - b[2]).map(([column]) => quote(column));
    db.exec(`CREATE TABLE ${quote(name)} (${columns.join(', ')}, PRIMARY KEY (${key.join(', ')}))`);
  }
  return db;
}

export function retirementDb(t, file = ':memory:') {
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, session_type TEXT DEFAULT 'general_chat',
      is_running INTEGER DEFAULT 0, was_interrupted INTEGER DEFAULT 0, execution_location TEXT DEFAULT 'local',
      parent_session_id TEXT, coordinating_creator_session_id TEXT, updated_at TEXT, archived_at TEXT,
      model TEXT, reasoning_effort TEXT, context_tier TEXT);
    CREATE TABLE workspaces (id TEXT PRIMARY KEY, session_id TEXT, project_id TEXT, name TEXT, workspace_type TEXT DEFAULT 'worktree',
      branch TEXT, worktree_id TEXT, host_id TEXT DEFAULT 'local', creator_session_id TEXT, coordinating_creator_session_id TEXT,
      agent_merge_enabled INTEGER DEFAULT 0, updated_at TEXT, archived_at TEXT);
    CREATE TABLE worktrees (id TEXT PRIMARY KEY, path TEXT);
    CREATE TABLE workspace_session_aliases (workspace_id TEXT, session_id TEXT);
    CREATE TABLE workspace_repo_contexts (workspace_id TEXT, created_pull_request TEXT);
    CREATE TABLE session_automations (id TEXT PRIMARY KEY, session_id TEXT, owner_session_id TEXT, name TEXT,
      prompt TEXT DEFAULT 'Check the queue', execution TEXT DEFAULT 'session', interval TEXT DEFAULT 'minutes',
      every_minutes INTEGER DEFAULT 15, cron_expression TEXT, schedule_hour INTEGER, schedule_minute INTEGER, schedule_day INTEGER,
      run_at TEXT, next_run_at TEXT, paused_at TEXT, updated_at TEXT DEFAULT '2026-01-01T00:00:00Z');
  `);
  return db;
}

export function activityReply(m, live = {}) {
  const ids = { request_id: m.request_id, session_id: m.session_id };
  if (m.type === 'get_session_queue') return [{ ...ids, type: 'command_result',
    data: { items: [], in_flight_steering_count: 0, steering_messages: [] } }];
  if (m.type === 'probe_session_liveness') return [{ ...ids, type: 'session_liveness_result', status: 'responsive', is_running: false, ...live }];
  return [];
}
