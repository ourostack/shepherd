import fs from 'node:fs';
import path from 'node:path';
import { reserveRestore, reserveStart } from './admission.mjs';

export function hasCatchUp(d) {
  if (!d.capacity) return false;
  const file = path.join(d.admissionDir ?? d.state, 'catch-up.db');
  if (!fs.existsSync(file)) return false;
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (db.prepare('SELECT 1 FROM held LIMIT 1').get()) return true;
    return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='opened'").get() && db.prepare('SELECT 1 FROM opened LIMIT 1').get());
  }
  finally { db.close(); }
}

// Only a pause we made, on the same unchanged schedule, can be lifted. Keep
// the receipt outside the app database. Never copy prompts or replay them.
function withSchedules(d, work) {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const dir = d.admissionDir ?? d.state;
  const file = path.join(d.copilotHome, 'data.db');
  if (!fs.statSync(file).isFile()) throw new Error('cannot verify the schedule database');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=1000');
    db.prepare('ATTACH DATABASE ? AS queue').run(path.join(dir, 'catch-up.db'));
    db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS queue.held (id TEXT PRIMARY KEY, session TEXT NOT NULL, due TEXT NOT NULL, stamp TEXT, revision TEXT);
      CREATE TABLE IF NOT EXISTS queue.opened (id TEXT PRIMARY KEY, session TEXT NOT NULL, revision TEXT);
      CREATE TEMP VIEW local_timers AS
        SELECT a.id, a.session_id, a.next_run_at, a.paused_at, a.updated_at
        FROM session_automations a JOIN sessions s ON s.id = a.session_id
        WHERE a.execution = 'session' AND COALESCE(s.execution_location, 'local') = 'local' AND s.archived_at IS NULL;
      DELETE FROM queue.held WHERE NOT EXISTS (
        SELECT 1 FROM local_timers a WHERE a.id = held.id AND a.session_id = held.session
          AND a.paused_at IS held.stamp AND a.next_run_at = held.due AND a.updated_at IS held.revision
      );
      DELETE FROM queue.opened WHERE NOT EXISTS (
        SELECT 1 FROM workspaces w JOIN sessions s ON s.id = w.session_id
        WHERE w.id = opened.id AND w.session_id = opened.session AND w.updated_at IS opened.revision
          AND w.explicitly_opened = 0 AND w.archived_at IS NULL AND s.archived_at IS NULL
          AND COALESCE(w.host_id, 'local') = 'local' AND COALESCE(s.execution_location, 'local') = 'local'
      )`);
    const result = work(db);
    db.exec('COMMIT');
    return result;
  } finally {
    db.close();
  }
}

// The app can dispatch its own overdue timers before accepting socket commands.
// The opener calls this while the app is down, before starting the process.
export function stageCatchUp(d, { ready = false, resume = false } = {}) {
  if (!d.capacity) return { held: 0 };
  return withSchedules(d, db => {
    const now = d.now();
    const stamp = new Date(now).toISOString();
    const hold = db.prepare('UPDATE session_automations SET paused_at = ? WHERE id = ? AND paused_at IS NULL');
    const record = db.prepare('INSERT OR REPLACE INTO queue.held VALUES (?, ?, ?, ?, ?)');
    let held = 0;
    for (const timer of db.prepare('SELECT * FROM local_timers WHERE paused_at IS NULL AND next_run_at IS NOT NULL').all()) {
      const due = Date.parse(timer.next_run_at);
      if (!Number.isFinite(due)) throw new Error('cannot verify a local automation deadline');
      if (due > now + 120_000) continue;
      if (!ready) throw new Error('the resident watch has not confirmed catch-up support');
      if (hold.run(stamp, timer.id).changes !== 1) throw new Error('schedule changed during startup');
      record.run(timer.id, timer.session_id, timer.next_run_at, stamp, timer.updated_at);
      held++;
    }
    // Only the foreground route may start with the app. A dead app's running
    // flags become interruptions for the existing guarded resume duty.
    const opened = db.prepare(`SELECT w.id, w.session_id, w.updated_at FROM workspaces w JOIN sessions s ON s.id = w.session_id
      WHERE w.explicitly_opened = 1 AND w.archived_at IS NULL AND s.archived_at IS NULL
        AND COALESCE(w.host_id, 'local') = 'local' AND COALESCE(s.execution_location, 'local') = 'local'`).all();
    const interrupted = db.prepare(`UPDATE sessions SET is_running = 0, was_interrupted = 1
      WHERE is_running = 1 AND archived_at IS NULL AND COALESCE(execution_location, 'local') = 'local'
        AND NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.session_id = sessions.id AND COALESCE(w.host_id, 'local') != 'local')`).run().changes;
    if ((opened.length || interrupted) && !ready) throw new Error('the resident watch has not confirmed catch-up support');
    if (interrupted && !resume) throw new Error('the resident watch has not confirmed interrupted-session recovery');
    const save = db.prepare('INSERT OR REPLACE INTO queue.opened VALUES (?, ?, ?)');
    const defer = db.prepare('UPDATE workspaces SET explicitly_opened = 0 WHERE id = ?');
    for (const row of opened) {
      save.run(row.id, row.session_id, row.updated_at);
      defer.run(row.id);
    }
    const route = db.prepare("SELECT 1 FROM app_state WHERE key = 'lastRoutePath' AND length(value) > 0").get();
    if (route) {
      const slot = reserveRestore(d);
      if (!slot.ok) throw new Error(slot.error);
    }
    return { held, restoring: route ? 1 : 0, interrupted, deferred: opened.length };
  });
}

// Let the native scheduler deliver the original occurrence. It still owns
// recurrence, one-shot completion, and recording whether the run started.
export function releaseDue(d) {
  if (!d.capacity || !fs.existsSync(path.join(d.admissionDir ?? d.state, 'catch-up.db'))) return { released: 0 };
  return withSchedules(d, db => {
    // A release stays outstanding until the native scheduler advances the
    // occurrence. Even a slow or suspended scheduler can only owe one launch.
    if (db.prepare('SELECT 1 FROM queue.held WHERE stamp IS NULL').get()) return { released: 0, reason: 'waiting for the previous schedule to advance' };
    const timer = db.prepare('SELECT * FROM queue.held ORDER BY julianday(due), id LIMIT 1').get();
    if (!timer || Date.parse(timer.due) > d.now()) {
      const row = db.prepare('SELECT * FROM queue.opened ORDER BY id LIMIT 1').get();
      if (!row) return { released: 0 };
      const slot = reserveStart(d, row.session);
      if (!slot.ok) return { released: 0, reason: slot.error };
      // Restore the saved preference only. Navigating to an idle workspace
      // would take over the user's window and is not a work-resume receipt.
      db.prepare('UPDATE workspaces SET explicitly_opened = 1 WHERE id = ?').run(row.id);
      if (!db.prepare('SELECT 1 FROM workspaces WHERE id = ? AND session_id = ? AND explicitly_opened = 1').get(row.id, row.session)) {
        throw new Error('workspace preference restoration was not confirmed');
      }
      db.prepare('DELETE FROM queue.opened WHERE id = ?').run(row.id);
      return { released: 0, workspaceRestored: true };
    }
    const slot = reserveStart(d, timer.session);
    if (!slot.ok) return { released: 0, reason: slot.error };
    const changed = db.prepare('UPDATE session_automations SET paused_at = NULL WHERE id = ? AND paused_at = ?').run(timer.id, timer.stamp);
    if (changed.changes !== 1) throw new Error('schedule changed during catch-up');
    db.prepare('UPDATE queue.held SET stamp = NULL WHERE id = ?').run(timer.id);
    return { released: 1 };
  });
}
