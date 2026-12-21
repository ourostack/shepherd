// A slot is reserved before dispatch. A completed send is not a free slot:
// the runtime may still be loading and not yet visible to the next caller.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { agentPath } from './install.mjs';

const GiB = 1024 ** 3;
const SLOT = 4 * GiB;
const SPACING = 60_000;
const SETTLE = 120_000;

// Fleet enrollment installs the stuck-resume configuration on every host, even
// when that duty is disabled. Standalone installations have the watch plist.
export function admissionFor(copilotHome) {
  if (!copilotHome) return {};
  const home = path.dirname(path.resolve(copilotHome));
  if (!fs.existsSync(agentPath(home)) && !fs.existsSync(path.join(home, '.config', 'shepherd', 'stuck-resume.json'))) return {};
  return {
    admissionDir: path.join(home, 'Library', 'Application Support', 'shepherd'),
    capacity: () => hostCapacity(copilotHome),
  };
}

export function rawFreeBytes(text) {
  const size = Number(/page size of (\d+) bytes/.exec(text)?.[1]);
  const pages = Number(/^Pages free:\s*(\d+)\.?\s*$/m.exec(text)?.[1]);
  return size > 0 && Number.isSafeInteger(size * pages) ? size * pages : null;
}

const run = (exe, args) => execFileSync(exe, args, { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'pipe'] });

// Count the host's WebKit residents against total RAM. Their resident pages
// already came out of the raw free reading, so do not charge them there again.
export function residents(text) {
  let live = 0, webBytes = 0;
  for (const line of text.trim().split('\n')) {
    const match = /^\s*(\d+)\s+(.+)$/.exec(line);
    if (!match) throw new Error('incomplete resident process list');
    const exe = path.basename(match[2].trim());
    if (exe === 'copilot-runtime') live++;
    if (exe === 'com.apple.WebKit.WebContent') webBytes += Number(match[1]) * 1024;
  }
  return { live, webBytes };
}

export function hostCapacity(copilotHome) {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(path.join(copilotHome, 'data.db'), { readOnly: true });
  let running;
  try {
    running = db.prepare("SELECT id FROM sessions WHERE is_running = 1 AND COALESCE(execution_location, 'local') = 'local'").all().map(r => r.id);
  } finally {
    db.close();
  }
  // Count idle residents too. Read executable names only, never command arguments or environments.
  const usage = residents(run('/bin/ps', ['-axo', 'rss=,comm=']));
  const free = process.platform === 'darwin' ? rawFreeBytes(run('/usr/bin/vm_stat', [])) : os.freemem();
  return { total: os.totalmem(), free, ...usage, running };
}

const hold = (why) => ({ ok: false, held: true, reply: 'capacity', delivery_state: 'not_sent', error: `held before dispatch: ${why}` });
const reserved = Symbol('admitted session');

// Only the immediate continuation of the same operation inherits its slot, never another target.
export const admitted = (d, id) => ({ ...d, [reserved]: id });

// CLI calls, the resident duties and restart callers can be different processes.
// Keep the measurement and the reservation in one short transaction, never across a socket await.
export function reserveStart(d, id, relay) {
  return reserve(d, id === undefined ? [randomUUID()] : [id, relay], { anonymous: id === undefined });
}

// While the app is down its persisted running flags describe work it might
// restore, not warm runtimes to which a message can be delivered for free.
export function reserveRestore(d) {
  return reserve(d, ['restore:last-route'], { restoring: true });
}

function reserve(d, ids, { anonymous = false, restoring = false }) {
  const host = d.capacity ? d : admissionFor(d.home);
  if (!host.capacity) return { ok: true };
  const targets = [...new Set(ids.filter(x => x && x !== d[reserved]))];
  if (!targets.length) return { ok: true };
  let db;
  try {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    const dir = host.admissionDir ?? d.state;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, 'session-starts.db');
    db = new DatabaseSync(file);
    db.exec('PRAGMA busy_timeout=1000; BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS starts (id TEXT PRIMARY KEY, at INTEGER NOT NULL)');
    const { total, free, live, running: reported, webBytes } = host.capacity();
    const running = restoring ? [] : reported;
    if (!Array.isArray(running) || !running.every(x => typeof x === 'string' && x)) return hold('active sessions unknown');
    const cold = targets.filter(target => !running.includes(target));
    if (!cold.length) return { ok: true };
    if (![total, free, live, webBytes].every(x => Number.isSafeInteger(x) && x >= 0) || !total || free > total) return hold('host capacity unknown');
    const now = d.now();
    const starts = db.prepare('SELECT id, at FROM starts WHERE at > ?').all(now - SETTLE);
    if (starts.some(s => s.at > now - SPACING)) return hold('another session just started');
    const pending = starts.filter(s => !running.includes(s.id)).length;
    const occupied = Math.max(live, running.length) + pending;
    const reserve = Math.min(12 * GiB, total / 4);
    const limit = Math.max(0, Math.floor((total - reserve - webBytes) / SLOT));
    if (occupied + cold.length > limit) return hold(`${occupied} live or starting, limit ${limit}`);
    if (free < reserve + SLOT * (pending + cold.length)) return hold('not enough raw free memory for another session');
    if (starts.some(s => cold.includes(s.id))) return hold('this session is still starting');
    db.prepare('DELETE FROM starts WHERE at <= ?').run(now - SETTLE);
    const insert = db.prepare('INSERT INTO starts VALUES (?, ?)');
    for (const target of cold) insert.run(target, now);
    db.exec('COMMIT');
    return anonymous ? { ok: true, bind: session => bindStart(d, file, targets[0], session) } : { ok: true };
  } catch (e) {
    return hold(`could not verify host capacity (${e.code ?? e.message})`);
  } finally {
    db?.close();
  }

  // Only a confirmed session identity can replace a reservation. A failed bind
  // must not turn a successful creation into an invitation to create it again.
  function bindStart(d, file, id, session) {
    if (typeof session !== 'string' || !session.trim()) return;
    let db;
    try {
      const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
      db = new DatabaseSync(file);
      db.exec('PRAGMA busy_timeout=1000');
      const result = db.prepare('UPDATE starts SET id = ?, at = ? WHERE id = ?').run(session, d.now(), id);
      if (!result.changes) throw new Error('reservation no longer present');
    } catch (error) {
      (d.log ?? console.error)(`session created; could not match its reservation (${error.code ?? error.message}). Do not repeat the start.`);
    } finally {
      db?.close();
    }
  }
}
