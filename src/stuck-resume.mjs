// Stuck resume: a session with work waiting gets a message to carry on, every time it stops: there is no daily count. A
// message that failed, or that arrived and started no turn, is sent again after a wait, up to RESUME_TRIES times per stop;
// one the app took is not, and one that may still arrive is given the whole send time first. A session still stopped after that, or left alone for its size, is kept in `left`, which
// `shepherd watch --status` shows, and the agent is told once (the size watch speaks for the ones over the size limit). A
// send can wait minutes for a slow session, so a later pass may run while one is out: the record on disk says which are.
// Its own history says whether work waits: its agent loop stopped (its last turn called tools and no next turn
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
import { continuedSince, deadWork, loopState, tookTurnSince, unanswered } from './history.mjs';
import { RESUME_T, deadNote, pooled, short } from './resume.mjs';
import { sendTo } from './socket.mjs';
import { SEND_WAIT_MS, readJson, writeJson } from './store.mjs';

export const RESUME_MAX_IDLE_MS = 24 * 3600000;
export const RESUME_MAX_LOG_BYTES = 500 * 1024 * 1024;
export const RESUME_SEND_MS = SEND_WAIT_MS;
export const RESUME_TRIES = 3; // messages for one stop
export const RESUME_WAIT_MS = 5 * 60000; // from the end of one try until the next, or until a session is called still stopped
export const TELL_WAIT_MS = 30 * 60000; // from a notice the agent did not get until the next
export const RESUME_TEXT = 'Your loop stopped: your last turn ended without finishing and no next turn started. Carry on where you left off. Re-check anything that was in flight (a shell command, a subagent, a send or a push) before relying on it.';
export const INTERRUPTED_TEXT = 'The app stopped while you were working (a restart or a crash) and flagged this session as interrupted: nobody has to press Resume, carry on where you left off. Anything that was in flight when it stopped (a shell command, a subagent, a send or a push) was interrupted: re-check its real state before relying on it, and redo it if it did not finish.';
const DAY = 24 * 3600000;

// The last try, if it was for the stop the session is in now: it has started no turn since. Null when it has, or when its
// history no longer reaches back to the try, so this is a new stop.
function tryForThisStop(row, resumed, d) {
  const before = resumed[row.id];
  if (!before) return null;
  if (before.lastActivity === row.lastActivity) return before;
  return workedSince(row.id, startOf(before), d) ? null : before;
}
// A history that no longer reaches back that far has had plenty happen in it.
function workedSince(id, since, d) {
  const { lines } = d.history(id);
  return !reachesBackTo(lines, since) || tookTurnSince(lines, since);
}
function reachesBackTo(lines, since) {
  for (const line of lines) {
    const at = /"timestamp":"([^"]+)"/.exec(line ?? '')?.[1];
    if (at) return Date.parse(at) <= since;
  }
  return false;
}
const startOf = (entry) => Date.parse(entry.started_at ?? entry.at);
// Whether a send started by this try could still be out.
const inTime = (entry, now) => now - startOf(entry) < RESUME_SEND_MS + 60000;
// Out now, in this process or another. A Shepherd that died mid-send leaves the mark, so it lapses once no send could still be out.
const sending = (entry, now) => entry?.delivery === 'sending' && inTime(entry, now);
// Records from before `delivery` was kept say only whether the app took the message.
const taken = (entry) => (entry.delivery ? entry.delivery === 'accepted' : entry.ok === true);

// A session that needs this duty: its loop stopped, or work still waits in one the app shows on the interrupted banner. A
// failed try can load the session, which may clear the banner, so one already tried for this stop or reported counts without it.
const sameStop = (row, since, d) => row.lastActivity === since || !workedSince(row.id, Date.parse(since), d);
const reported = (row, left, d) => left.find((s) => s.id === row.id && sameStop(row, s.since, d));
const waits = (lines) => loopState(lines).working || unanswered(lines);
const needs = (row, { resumed, left }, d) => row.state === 'stuck'
  || (row.state === 'idle' && (row.wasInterrupted === true || reported(row, left, d) || tryForThisStop(row, resumed, d) !== null) && waits(d.history(row.id).lines));

// The live session that took over a row's job, or null.
function successors(rows, d) {
  const live = new Set(rows.map((row) => row.id)), table = allSuccessions(d);
  return (id) => {
    const next = liveSuccessorOf(id, live, table);
    return next && verifySuccessionChain(id, next, table, { liveIds: live }).ok ? next : null;
  };
}
const textFor = (row, d) => {
  if (row.state !== 'idle') return RESUME_TEXT;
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

const TOO_BIG = 'its history is over 500 MB';
const fixFor = (id, why) => (why === TOO_BIG
  ? `hand its work to a fresh session whose first message begins "Succeeds: ${id}"; do not message it, the app would load all of it`
  : `shepherd send ${id} --message "Carry on where you left off."`);

// Why a stuck session is not resumed now ({ why, left }), or null when it is. left: nothing here will move it, so it needs
// somebody.
function holdReason(row, { resumed, left }, now, d, successor) {
  const alone = (why, needsSomebody = false) => ({ why, left: needsSomebody });
  if (row.isRunning) return alone('it is running');
  if (row.remote) return alone('it is remote');
  if (row.awaiting) return alone('it waits on a person');
  const last = Date.parse(row.lastActivity ?? '');
  if (Number.isNaN(last)) return alone('its last activity is not known');
  const next = successor(row.id);
  if (next) return alone(`session ${next.slice(0, 8)} took over its work`);
  if (sending(resumed[row.id], now)) return alone('its resume message is on its way');
  const before = tryForThisStop(row, resumed, d);
  if (now - last > RESUME_MAX_IDLE_MS) {
    const known = reported(row, left, d);
    if (known) return alone(known.why, true);
    if (!before) return alone('it has been idle over a day');
  }
  if (d.historySize(row.id) > RESUME_MAX_LOG_BYTES) return alone(TOO_BIG, true);
  if (!before) return null;
  const { lines } = d.history(row.id), since = startOf(before);
  if (tookTurnSince(lines, since)) return alone('it has carried on since its resume message');
  const arrived = continuedSince(lines, since), queued = taken(before) && !arrived;
  const tries = before.tries ?? 1;
  const failed = ['not_sent', 'refused'].includes(before.delivery) && !arrived;
  const spent = tries >= RESUME_TRIES;
  // The app can hang up on a message it still delivers minutes later, so a second one now could make two.
  if (before.delivery === 'unknown' && inTime(before, now)) return alone('its resume message may still arrive; it is checked again at least 11 minutes after it was sent');
  if (!(spent && failed) && now - Date.parse(before.at) < RESUME_WAIT_MS) return alone(taken(before) ? 'it was just sent its resume message' : 'its resume message just failed; it is checked again after 5 minutes');
  if (queued) return alone('the app took its resume message, but no turn started', true);
  if (spent) return alone(`it is still stopped after ${tries} resume messages${before.error ? ` (the last: ${before.error})` : ''}`, true);
  return null;
}

function readRecord(d, now) {
  const saved = readJson(statePath(d), {}) ?? {};
  return { resumed: pruned(saved, now), left: Array.isArray(saved.left) ? saved.left.filter(Boolean) : [], told: saved.told ?? {}, checked: saved.checked };
}

// Passes can overlap, so each change is made to the record as it is on disk now.
function update(d, now, change) {
  const record = readRecord(d, now);
  change(record);
  writeJson(statePath(d), record);
}

// Every stuck session with what a resume would do now: { id, name, resume, why }, and on one Shepherd will not
// move, needs_somebody and the fix. Changes nothing.
export function stuckPlan(rows, d, now = d.now()) {
  const record = readRecord(d, now);
  const successor = successors(rows, d);
  return rows.filter((row) => needs(row, record, d)).map((row) => {
    const hold = holdReason(row, record, now, d, successor);
    return { id: row.id, name: row.name, resume: hold === null, why: hold ? hold.why : row.detail, ...(hold?.left ? { needs_somebody: true, fix: fixFor(row.id, hold.why) } : {}) };
  });
}

// What the last pass found still stopped and could not move: { checked, sessions: [{ id, name, why, since, fix }] }, or null
// when there is none or no pass has looked for an hour (the duty was turned off).
export function stuckLeft(state, now = Date.now()) {
  const saved = readJson(path.join(state, 'stuck-resume.json'), {});
  if (!Array.isArray(saved?.left) || !saved.left.length || !(now - Date.parse(saved.checked) < 3600000)) return null;
  return { checked: saved.checked, sessions: saved.left.filter(Boolean).map(({ id, name, why, since }) => ({ id, name, why, since, fix: fixFor(id, why) })) };
}

// One message about the sessions the agent has not heard about for this stop. The size watch already asks for the hand-off of
// one over the size limit. A notice that was not delivered is tried again after TELL_WAIT_MS.
async function tellLeft({ left, told }, d, now) {
  const heard = (s) => told[s.id] && sameStop({ id: s.id, lastActivity: s.since }, told[s.id].since, d) && (told[s.id].ok || now - Date.parse(told[s.id].at) < TELL_WAIT_MS);
  const fresh = left.filter((s) => s.why !== TOO_BIG && !heard(s));
  if (!fresh.length || !d.tell) return;
  // Recorded before it is sent, so a pass that overlaps this one does not send it too.
  const mark = (ok) => update(d, now, (record) => { for (const s of fresh) record.told[s.id] = { since: s.since, at: new Date(now).toISOString(), ok }; });
  mark(false);
  const names = fresh.map((s) => `- "${s.name}" (${short(s.id)}): ${s.why}. To wake it: ${fixFor(s.id, s.why)}`).join('\n');
  const res = await Promise.resolve().then(() => d.tell(`${fresh.length} session${fresh.length === 1 ? '' : 's'} still stopped with work waiting after Shepherd's resume messages:\n${names}`,
    'Shepherd\'s stuck resume reports a session still stopped after its resume messages')).catch(() => null);
  if (res?.ok) mark(true);
}

// Resumes every session with work waiting, and keeps the ones it could not get going in `left`. Returns how many resumes the
// app took, once every send has settled. Another pass may start before that: it leaves alone what this one is sending, and
// takes over what this one has not started, with a fresh listing.
export async function resumeStuck(rows, d, now = d.now(), { send = (id, text) => sendTo(d, id, text, RESUME_SEND_MS, 'immediate', { deliveryEvidence: true }) } = {}) {
  const record = readRecord(d, now);
  const successor = successors(rows, d);
  const clock = () => Math.max(now, d.now());
  const checked = new Date(now).toISOString();
  const due = [], left = [];
  for (const row of rows) {
    if (!needs(row, record, d)) continue;
    const hold = holdReason(row, record, now, d, successor);
    if (!hold) due.push(row);
    else if (hold.left) left.push({ id: row.id, name: row.name, why: hold.why, since: row.lastActivity });
  }
  const listed = new Set(rows.map((row) => row.id));
  update(d, now, (r) => {
    r.left = left;
    r.checked = checked;
    for (const id of Object.keys(r.told)) if (!listed.has(id)) delete r.told[id];
  });
  let count = 0;
  const resume = async (row) => {
    const { resumed, checked: latest } = readRecord(d, now);
    if (latest !== checked || tookTurnSince(d.history(row.id).lines, now)) return;
    const tries = (tryForThisStop(row, resumed, d)?.tries ?? 0) + 1;
    const at = new Date(clock()).toISOString();
    const entry = { name: row.name, lastActivity: row.lastActivity, started_at: at, at, ok: false, delivery: 'sending', tries, times: [...(resumed[row.id]?.times ?? []), at] };
    const keep = () => update(d, now, (r) => { r.resumed[row.id] = entry; });
    // Written before the send too: if Shepherd stops while the app is loading the session, the next run still counts this try.
    keep();
    const asked = await send(row.id, textFor(row, d)).catch((error) => ({ ok: false, error: error.message }));
    entry.at = new Date(clock()).toISOString();
    entry.ok = asked.ok;
    entry.delivery = asked.ok ? 'accepted' : asked.notSent ? 'not_sent' : asked.reply === 'error' ? 'refused' : 'unknown';
    if (!asked.ok) entry.error = asked.said || asked.error || asked.reply || 'no reply';
    if (asked.ok) count += 1;
    keep();
  };
  // Several at once, as after a restart, counting the sends still out from earlier passes.
  const out = Object.values(record.resumed).filter((entry) => sending(entry, now)).length;
  await Promise.all([tellLeft({ left, told: record.told }, d, now), pooled(due, Math.max(0, RESUME_T.concurrency - out), resume)]);
  return count;
}
