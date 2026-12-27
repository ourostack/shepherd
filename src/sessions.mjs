// The app's sessions as work: each local, unarchived session, and whether its agent loop is busy.
import { execFileGroup as execFile } from './group-exec.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ShepherdError } from './error.mjs';
import { exchange } from './socket.mjs';
import { admissionFor } from './admission.mjs';
import { derivedFromHistory, lastTurnAt, loopState, readTail } from './history.mjs';

// A session whose history is bigger than this is never resumed: the app loads the whole file into memory on resume.
export const MAX_HISTORY_BYTES = 500 * 1024 * 1024;
export const STALE_MS = 24 * 3600000;
export const LOOKBACK_MS = 24 * 3600000;

const SQLITE = '/usr/bin/sqlite3';
const GZIP = '/usr/bin/gzip';
const LSOF = '/usr/sbin/lsof';

export const ROWS = `SELECT s.id, s.title, s.mode, s.is_running AS running, s.was_interrupted AS interrupted, s.execution_location AS loc, w.id AS workspace_id
FROM sessions s LEFT JOIN workspaces w ON w.session_id = s.id
WHERE s.archived_at IS NULL AND w.archived_at IS NULL`;

export const historyFile = (copilotHome, id) => path.join(copilotHome, 'session-state', id, 'events.jsonl');
// Shepherd's own small records (the last resume, the health watch), kept out of the app's folder.
export const stateDir = (home = os.homedir()) => path.join(home, 'Library', 'Caches', 'shepherd');

function judge(deps, r, now) {
  const bytes = deps.historySize(r.id);
  if (bytes > MAX_HISTORY_BYTES) return { id: r.id, title: r.title, mode: r.mode || null, state: 'idle', why: `its history is ${Math.round(bytes / 1048576)} MB, over the ${MAX_HISTORY_BYTES / 1048576} MB resume cap`, running: Boolean(r.running), interrupted: Boolean(r.interrupted), oversize: bytes };
  const h = derivedFromHistory(deps, r.id, now, 'judge', (x) => ({ mtime: x.mtime, last: lastTurnAt(x.lines), loop: loopState(x.lines) }));
  const last = h.last;
  // A session whose last turn is over a day old is idle, whatever flag the app still carries for it.
  const stale = last != null ? last < now - STALE_MS : h.mtime > 0 && h.mtime < now - STALE_MS;
  if (stale) return { id: r.id, title: r.title, mode: r.mode || null, state: 'idle', why: 'its last turn was over 24 h ago', running: false, interrupted: false, stale: true };
  const v = h.mtime >= now - LOOKBACK_MS ? h.loop : { working: false, why: 'no recent activity' };
  // The app's own running flag counts too: either one says the session had work in flight.
  const busy = v.working || Boolean(r.running);
  return { id: r.id, title: r.title, mode: r.mode || null, state: busy ? 'busy' : 'idle', why: v.working ? v.why : r.running ? 'the app marks it running' : v.why, running: Boolean(r.running), interrupted: Boolean(r.interrupted) };
}

export async function localRows(deps, skip = []) {
  return (await deps.sql(ROWS)).filter((r) => (r.loc === 'local' || !r.loc) && !skip.some((p) => r.id.startsWith(p)));
}

// Every local, unarchived session (except those whose id starts with an entry of skip): its mode, whether its agent loop
// is working (busy) or not (idle), and its workspace id when it has one.
export async function snapshot(deps, now = deps.now(), skip = []) {
  const rows = await localRows(deps, skip);
  return rows.map((r) => ({ ...judge(deps, r, now), workspaceId: r.workspace_id ?? null }));
}

function sqlite(copilotHome, query) {
  const db = path.join(copilotHome, 'data.db');
  if (!fs.existsSync(db)) return Promise.reject(new ShepherdError({ code: 'no-database', problem: `there is no GitHub Copilot app database at ${db}`, fix: 'point copilotHome (shepherd status --copilot-home) at the folder that holds data.db' }));
  return new Promise((resolve, reject) => execFile(SQLITE, ['-readonly', '-json', '-cmd', '.timeout 3000', db, query], { timeout: 30000, maxBuffer: 64 << 20 }, (err, stdout, stderr) => {
    if (err?.code === 'ENOENT') return reject(new ShepherdError({ code: 'no-sqlite3', problem: `${SQLITE} is missing`, fix: 'install the Xcode command line tools with xcode-select --install' }));
    if (err) return reject(new ShepherdError({ code: 'sqlite-refused', problem: `SQLite refused the app's database at ${db}: ${String(stderr).trim().slice(0, 160) || err.message}`, fix: 'check that data.db is readable and belongs to the selected Copilot home' }));
    try { resolve(String(stdout).trim() ? JSON.parse(stdout) : []); } catch (e) { reject(new ShepherdError({ code: 'sqlite-refused', problem: `SQLite's answer was not JSON (${e.message})`, fix: 'check that /usr/bin/sqlite3 is the system SQLite' })); }
  }));
}

// Runs a write script against the app's database as one transaction (the caller's SQL, wrapped); resolves when SQLite commits it.
function sqliteWrite(copilotHome, script) {
  const db = path.join(copilotHome, 'data.db');
  return new Promise((resolve, reject) => execFile(SQLITE, ['-cmd', '.timeout 5000', db, `BEGIN IMMEDIATE;\n${script}\nCOMMIT;`], { timeout: 30000 }, (err, stdout, stderr) => {
    if (err) return reject(new ShepherdError({ code: 'sqlite-refused', problem: `SQLite refused a write to the app's database at ${db}: ${String(stderr).trim().slice(0, 160) || err.message}`, fix: 'check that data.db and its folder are writable and the database is not locked' }));
    resolve();
  }));
}

// The app-facing deps: the database (read-only), each session's history, the socket, and the clock. Tests pass fakes instead.
// The history is compressed with gzip; the disk ledger is a JSON-lines file that Housesitter's disk job also writes to.
export function deps({ copilotHome = path.join(os.homedir(), '.copilot'), ledger = process.env.SHEPHERD_DISK_LEDGER || path.join(os.homedir(), 'Library', 'Caches', 'housesitter', 'restart-copilot', 'disk-ledger.jsonl'), state = stateDir() } = {}) {
  const appExchange = (messages, opts) => exchange(copilotHome, messages, opts);
  appExchange.supportsBeforeSend = true;
  return {
    ...admissionFor(copilotHome),
    copilotHome,
    state,
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    sql: (query) => sqlite(copilotHome, query),
    sqlWrite: (script) => sqliteWrite(copilotHome, script),
    history: (id) => {
      const f = historyFile(copilotHome, id);
      try { return { lines: readTail(f), mtime: fs.statSync(f).mtimeMs }; } catch { return { lines: [], mtime: 0 }; }
    },
    historyStamp: (id) => { try { const s = fs.statSync(historyFile(copilotHome, id)); return { key: `${s.mtimeMs}:${s.size}`, mtime: s.mtimeMs }; } catch { return null; } },
    historySize: (id) => { try { return fs.statSync(historyFile(copilotHome, id)).size; } catch { return 0; } },
    exchange: appExchange,
    historyPath: (id) => historyFile(copilotHome, id),
    gzip: (file) => gzipTool(['-1', file], file),
    gunzip: (gz) => gzipTool(['-d', gz], gz),
    openBy: (file) => openFiles(file),
    ledger: (row) => appendRow(ledger, row),
  };
}

function gzipTool(args, file) {
  return new Promise((resolve, reject) => execFile(GZIP, args, { timeout: 600000 }, (err, _out, stderr) => {
    if (err) reject(new ShepherdError({ code: 'gzip-failed', problem: `gzip could not handle ${file}: ${String(stderr).trim() || err.message}`, fix: 'check the disk has room and nothing else is writing the file, then try again' }));
    else resolve();
  }));
}

// The pids that have the file open. lsof exits 1 with no output when nothing has it open; any other failure rejects.
function openFiles(file) {
  return new Promise((resolve, reject) => execFile(LSOF, ['-t', '--', file], { timeout: 30000 }, (err, stdout, stderr) => {
    if (!err) resolve(String(stdout).split('\n').filter(Boolean));
    else if (err.code === 1 && !String(stderr).trim()) resolve([]);
    else reject(err);
  }));
}

// A record, not a gate: a write that fails is ignored.
function appendRow(file, row) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
  } catch { /* the ledger is best effort */ }
}
