// The retire duties' own records, in Shepherd's state folder: the hand-off record, the over-limit flags and the archive log; and
// the sessions this agent created (probes, which it may archive) and the questions and plans the app announced (pending).
// A write that fails is ignored and a read that fails is empty: each is a record, not a gate.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { allSuccessions, liveSuccessorOf, mergeSuccessions, refreshSuccessions, succeedsAny } from './handoff.mjs';
import { rowIds, rows } from './rows.mjs';
import { MAX_HISTORY_BYTES } from './sessions.mjs';
import { ALREADY_ARCHIVED, archive, deleteWorkspace } from './socket.mjs';

export const FILES = { successions: 'successions.json', oversize: 'oversize.json', retireLog: 'retire-log.jsonl', retireSupersessions: 'retire-supersessions.json', probes: 'probes.json', pending: 'pending.json', lineage: 'lineage.json', abruptRecovery: 'abrupt-recovery.json', sidebarUnsupported: 'sidebar-unsupported.json' };
// How long one send waits for the app to take the message. A session that is asleep loads first, which took over 120 s on a
// busy Mac (#1295), and closing the connection sooner appears to make the app cancel the send. A session that is awake
// answers at once, so only a slow load or an app that does not answer uses this up.
export const SEND_WAIT_MS = 10 * 60000;

export const statePath = (d, name) => path.join(d.state, FILES[name]);
export const sessionsRoot = (d) => path.join(d.copilotHome, 'session-state');

export function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

// A later pass can recover a dead owner's lock. Never remove a live, anonymous or ambiguous lock.
export function ownedLock(lock, kind) {
  const marker = `${kind}-${process.pid}-${randomUUID()}`;
  try {
    fs.mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST' || !fs.lstatSync(lock).isDirectory()) throw error;
    const entries = fs.readdirSync(lock);
    const owner = entries.length === 1 && /^([a-z]+)-([1-9]\d*)-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.exec(entries[0]);
    if (!owner || owner[1] !== kind || !fs.lstatSync(path.join(lock, entries[0])).isFile()) throw error;
    try { process.kill(Number(owner[2]), 0); throw error; } catch (probe) {
      if (probe.code !== 'ESRCH') throw error;
    }
    // Exactly one retry can unlink this unique name. A later writer's marker can never match.
    fs.unlinkSync(path.join(lock, entries[0]));
  }
  const file = path.join(lock, marker);
  try { fs.writeFileSync(file, '', { flag: 'wx' }); } catch (error) {
    fs.rmdirSync(lock);
    throw error;
  }
  return file;
}

// The agent's CLI: on PATH, or where its installer puts it (launchd's PATH is short).
export function findOuro(home = os.homedir(), env = process.env) {
  const onPath = (env.PATH || '').split(path.delimiter).filter(Boolean).map((d) => path.join(d, 'ouro')).find((p) => fs.existsSync(p));
  return onPath || [path.join(home, '.ouro-cli', 'bin', 'ouro')].find((p) => fs.existsSync(p)) || null;
}

export function writeJson(file, value, { strict = false } = {}) {
  let tmp;
  try {
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true });
    tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
    fs.renameSync(tmp, file);
  } catch (error) {
    if (tmp) try { fs.unlinkSync(tmp); } catch { /* ignore cleanup error */ }
    if (strict) throw error;
    /* the record is best effort */
  }
}

function appendLog(file, row) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
  } catch { /* the log is best effort */ }
}

// The sessions Desk's issue drains send their wakes to: each drain's configured session, or the successor Desk recorded for it.
// A live drain target is never archived, by any duty and whatever its age; unreadable files mean no targets, never an error.
export const drainsDir = (env = process.env, home = os.homedir()) => env.DESK_DRAINS_DIR || path.join(env.XDG_STATE_HOME || path.join(home, '.local', 'state'), 'ouroboros-skills', 'desk', 'drains');

export function drainTargets(dir = drainsDir()) {
  const read = (name) => { try { return JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch { return null; } };
  const targets = new Set();
  const state = read('state.json') ?? {};
  for (const drain of Array.isArray(read('config.json')?.drains) ? read('config.json').drains : []) {
    if (typeof drain?.session !== 'string') continue;
    targets.add(drain.session);
    const successor = state?.[drain.repo]?.successor;
    if (successor?.from === drain.session && typeof successor.to === 'string') targets.add(successor.to);
  }
  return targets;
}

// Whether `id` is flagged oversize in state or its local history exceeds the resume cap.
export function isOversizeSession(d, id) {
  const flag = d?.state && readJson(statePath(d, 'oversize'), { sessions: {} }).sessions?.[id];
  if (flag && !flag.softOnly) return true;
  if (typeof d?.historySize === 'function') {
    try { return d.historySize(id) > MAX_HISTORY_BYTES; } catch { return false; }
  }
  return false;
}

function expandTargets(targets, listed) {
  if (!targets?.size || !Array.isArray(listed)) return targets;
  const expanded = new Set(targets);
  for (const row of listed) {
    if (rowIds(row).some((x) => targets.has(x))) expanded.add(row.id);
  }
  return expanded;
}

// Whether `id` is protected from archiving as an active issue-drain target (configured, or a live successor of one).
// An oversize drain session that already has a verified live (unarchived) successor may be retired; every other drain
// session — including any drain target with no live successor — stays protected.
export async function isDrainProtected(d, id, { reason = null, listed = null } = {}) {
  const rawTargets = d.drainTargets ? d.drainTargets() : drainTargets();
  if (!rawTargets.size) return false;
  let targets = expandTargets(rawTargets, listed);
  let successions = allSuccessions(d);
  let knownDrain = succeedsAny(id, targets, successions);
  if (!knownDrain) {
    if (listed) {
      successions = allSuccessions(d, listed.map((r) => r.id), { write: false });
      knownDrain = succeedsAny(id, targets, successions);
    } else if (typeof d?.historyPath === 'function') {
      try {
        successions = mergeSuccessions(successions, refreshSuccessions(d, [id], { write: false }));
        knownDrain = succeedsAny(id, targets, successions);
      } catch { /* unreadable history: rely on recorded successions */ }
    }
  }
  if (!knownDrain && !listed && typeof d?.exchange === 'function') {
    try {
      const liveRows = await rows(d);
      targets = expandTargets(rawTargets, liveRows);
      successions = allSuccessions(d, liveRows.map((r) => r.id), { write: false });
      knownDrain = succeedsAny(id, targets, successions);
      if (knownDrain) listed = liveRows;
    } catch { /* ignore sidebar failure */ }
  }
  if (!knownDrain) return false;
  const oversize = reason === 'oversize-handoff' || isOversizeSession(d, id);
  if (!oversize) return true;
  let liveRows = listed;
  if (!liveRows) {
    if (typeof d?.exchange !== 'function') return true;
    try { liveRows = await rows(d); } catch { return true; }
  }
  const liveIds = liveRows.map((r) => r.id);
  successions = allSuccessions(d, liveIds, { write: false });
  return liveSuccessorOf(id, liveIds, successions) === null;
}

// Archive through the app, keeping the worktree and compressing the history. Logged when the app confirms. Resolves to ok.
export async function archiveRow(d, row, reason, note, listed = null, beforeSend = null, onScheduleHold = null) {
  // The one door every duty archives through: an active issue drain's session stays unless oversize with a verified live successor.
  if (await isDrainProtected(d, row.id, { reason, listed })) return false;
  const r = await archive(d, row, { keepWorktree: true, beforeSend, listed: listed ?? undefined });
  if (r.code === 'desk-schedules') {
    onScheduleHold?.(r);
    return false;
  }
  if (r.ok) appendLog(statePath(d, 'retireLog'), { at: new Date(d.now()).toISOString(), id: row.id, name: row.name, reason, note });
  // The app refuses to archive a cloud session whose GitHub task is already archived and keeps it listed: drop the entry instead.
  if (!r.ok && row.remote && ALREADY_ARCHIVED.test(r.error ?? '')) {
    const del = await deleteWorkspace(d, row);
    if (del.ok) appendLog(statePath(d, 'retireLog'), { at: new Date(d.now()).toISOString(), id: row.id, name: row.name, reason, note: `${note}; its GitHub task was already archived, so its sidebar entry was deleted` });
    return del.ok;
  }
  return r.ok;
}

// The sessions this agent created with `shepherd create`, by id.
export const readProbes = (d) => readJson(statePath(d, 'probes'), {});
export function addProbe(d, id, name, now) {
  writeJson(statePath(d, 'probes'), { ...readProbes(d), [id]: { name, at: new Date(now).toISOString() } });
}
export function removeProbe(d, id) {
  const probes = readProbes(d);
  delete probes[id];
  writeJson(statePath(d, 'probes'), probes);
}

// The open questions and plan approvals by session id, as the prompt tracker last heard them.
export const readPending = (d) => readJson(statePath(d, 'pending'), {});
export const writePending = (d, pending) => writeJson(statePath(d, 'pending'), pending);

// An archive this agent made of a session it did not create, logged with its reason, in the same log the retire duties use.
export function logArchive(d, entry) {
  appendLog(statePath(d, 'retireLog'), { at: entry.at ?? new Date(d.now()).toISOString(), ...entry });
}
