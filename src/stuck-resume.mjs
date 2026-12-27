// Stuck resume: a session with work waiting gets one message to carry on, once per stop, every time it stops: there is no
// daily count. Its own history says whether work waits: its agent loop stopped (its last turn called tools and no next turn
// started), or the app flags it as interrupted and it was cut off with work running or a message unanswered. The flag alone is
// not work: a restart flags sessions that had finished. Left alone: one a live session has taken over (Succeeds:), a session idle over a day, one whose history is
// over 500 MB (the app loads all of it on resume), a remote one, and one that waits on a person. Nothing runs until
// ~/.config/shepherd/stuck-resume.json (or SHEPHERD_STUCK_RESUME_CONFIG) says "enabled": true. The record of what it resumed
// is <state>/stuck-resume.json, by session.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ShepherdError } from './error.mjs';
import { allSuccessions, liveSuccessorOf, verifySuccessionChain } from './handoff.mjs';
import { deadWork, loopState, tookTurnSince, unanswered } from './history.mjs';
import { deadNote } from './resume.mjs';
import { sendTo } from './socket.mjs';
import { SEND_WAIT_MS, readJson, writeJson } from './store.mjs';

export const RESUME_MAX_IDLE_MS = 24 * 3600000;
export const RESUME_MAX_LOG_BYTES = 500 * 1024 * 1024;
export const RESUME_SEND_MS = SEND_WAIT_MS;
export const RESUME_TEXT = 'Your loop stopped: your last turn ended without finishing and no next turn started. Carry on where you left off. Re-check anything that was in flight (a shell command, a subagent, a send or a push) before relying on it.';
export const INTERRUPTED_TEXT = 'The app stopped while you were working (a restart or a crash) and flagged this session as interrupted: nobody has to press Resume, carry on where you left off. Anything that was in flight when it stopped (a shell command, a subagent, a send or a push) was interrupted: re-check its real state before relying on it, and redo it if it did not finish.';
const DAY = 24 * 3600000;

// A session that needs this duty: its loop stopped, or the app shows it on the interrupted banner with work still waiting.
const banner = (row) => row.wasInterrupted === true && row.state === 'idle';
const waits = (lines) => loopState(lines).working || unanswered(lines);
const needs = (row, d) => row.state === 'stuck' || (banner(row) && waits(d.history(row.id).lines));

// The live session that took over a row's job, or null.
function successors(rows, d) {
  const live = new Set(rows.map((row) => row.id)), table = allSuccessions(d);
  return (id) => {
    const next = liveSuccessorOf(id, live, table);
    return next && verifySuccessionChain(id, next, table, { liveIds: live }).ok ? next : null;
  };
}
const textFor = (row, d) => {
  if (!banner(row)) return RESUME_TEXT;
  let dead = null;
  try { dead = deadWork(d.history(row.id).lines); } catch { /* the names are a courtesy */ }
  return INTERRUPTED_TEXT + deadNote(dead);
};

export const stuckResumeFile = (env = process.env, home = os.homedir()) => env.SHEPHERD_STUCK_RESUME_CONFIG || path.join(home, '.config', 'shepherd', 'stuck-resume.json');
const statePath = (d) => path.join(d.state, 'stuck-resume.json');

// The stuck-resume config: { enabled } from stuck-resume.json. No file: off. A file that is not JSON is an error.
export function stuckResumeConfig(file = stuckResumeFile()) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { enabled: false };
    throw new ShepherdError({ code: 'stuck-resume-config', problem: `${file} could not be read (${e.message})`, fix: 'check the file, or delete it to turn stuck resume off' });
  }
  let obj;
  try {
    obj = JSON.parse(text);
  } catch (e) {
    throw new ShepherdError({ code: 'stuck-resume-config', problem: `${file} is not valid JSON (${e.message})`, fix: 'fix the file, or delete it to turn stuck resume off' });
  }
  return { enabled: obj?.enabled === true };
}

// The record without the resumes older than a day (a copy: planning changes nothing).
function pruned(record, now) {
  const resumed = {};
  for (const [id, entry] of Object.entries(record.resumed ?? {})) {
    const times = (entry.times ?? []).filter((at) => now - Date.parse(at) < DAY);
    if (times.length) resumed[id] = { ...entry, times };
  }
  return resumed;
}

// Why a stuck session is not resumed now, or null when it is.
function holdReason(row, resumed, now, d, successor) {
  if (row.isRunning) return 'it is running';
  if (row.remote) return 'it is remote';
  if (row.awaiting) return 'it waits on a person';
  const last = Date.parse(row.lastActivity ?? '');
  if (Number.isNaN(last)) return 'its last activity is not known';
  if (now - last > RESUME_MAX_IDLE_MS) return 'it has been idle over a day';
  if (d.historySize(row.id) > RESUME_MAX_LOG_BYTES) return 'its history is over 500 MB';
  const next = successor(row.id);
  if (next) return `session ${next.slice(0, 8)} took over its work`;
  const before = resumed[row.id];
  if (before?.lastActivity === row.lastActivity) return 'it was already resumed for this stop';
  return null;
}

// Every stuck session with what a resume would do now: { id, name, resume, why }. Changes nothing.
export function stuckPlan(rows, d, now = d.now()) {
  const resumed = pruned(readJson(statePath(d), {}), now);
  const successor = successors(rows, d);
  return rows.filter((row) => needs(row, d)).map((row) => {
    const hold = holdReason(row, resumed, now, d, successor);
    return { id: row.id, name: row.name, resume: hold === null, why: hold ?? row.detail };
  });
}

// Resumes every session with work waiting that was not yet resumed for this stop. Returns how many resumes the app took.
export async function resumeStuck(rows, d, now = d.now(), { send = (id, text) => sendTo(d, id, text, RESUME_SEND_MS) } = {}) {
  const resumed = pruned(readJson(statePath(d), {}), now);
  const successor = successors(rows, d);
  let count = 0;
  let tried = 0;
  for (const row of rows) {
    if (!needs(row, d) || holdReason(row, resumed, now, d, successor) !== null) continue;
    // A slow session before this one can take minutes, so check that this one has not carried on since it was listed.
    if (tried > 0 && tookTurnSince(d.history(row.id).lines, now)) continue;
    tried += 1;
    const at = new Date(now).toISOString();
    const times = [...(resumed[row.id]?.times ?? []), at];
    // Written before the send too: if Shepherd stops while the app is loading the session, the next one does not send it again.
    resumed[row.id] = { name: row.name, lastActivity: row.lastActivity, at, ok: false, times };
    writeJson(statePath(d), { resumed });
    const asked = await send(row.id, textFor(row, d)).catch((error) => ({ ok: false, error: error.message }));
    resumed[row.id].ok = asked.ok;
    if (asked.ok) count += 1;
  }
  writeJson(statePath(d), { resumed });
  return count;
}
