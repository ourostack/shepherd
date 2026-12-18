// The retire duties. The sidebar shows live jobs only. Each minute, with no model turn, two kinds of session leave it, through
// the app's archive (reversible, worktree kept), logged in the state folder:
//
// - Handed off: a session whose job has a newer owner, a later session's first message says `Succeeds: <its id>` (handoff.mjs).
//   It goes once that successor is live, healthy and has finished its first turn, and the predecessor has been idle for
//   HANDOFF_QUIET_MS without an explicit person stop. A predecessor carrying an ongoing automation is held unless its
//   automation is cleared or explicitly superseded for that exact verified (predecessor, successor) pair.
// - Finished: an idle session whose coordinator is archived or gone, with no open pull request and no automation, and no turn
//   for FINISHED_IDLE_MS.
//
// - Idle and landed: any other idle session, coordinated or not, quiet for IDLE_LANDED_MS with its work on main (nothing is
//   committed, pushed or opened for it: a session with unlanded work simply stays). Each idle session holds its MCP servers and
//   extensions, about 150 MB, so this is what frees the Mac's memory. It never takes a coordinator: a session with a working
//   child, one that created a session in the last day, or one named for the role. A cloud-hosted session (no folder here, so
//   nothing to land) is taken by this rule and the finished one after a full day idle.
//
// None of these ever goes while it runs, waits on a person, or is stuck, or while a session it coordinates still works: the app
// archives a session without its children, which keep running but can no longer report to it, so a predecessor stays until
// its children are idle, and its successor is then told which children it had. The duty does nothing until
// ~/.config/shepherd/retire.json (or SHEPHERD_RETIRE_CONFIG) says "enabled": true.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ShepherdError } from './error.mjs';
import { tellAgent } from './health-watch.mjs';
import { coordinatorOf } from './coordinator.mjs';
import { liveSuccessorOf, mergeSuccessions, readLineage, refreshSuccessions, succeedsAny, successorOf, verifySuccessionChain } from './handoff.mjs';
import { plain } from './notice.mjs';
import { archivedIds, rows } from './rows.mjs';
import { DELIVER_MS, archiveRow, drainTargets, drainsDir, identityId, isOversizeSession, readJson, retiredRelayIds, statePath, writeJson } from './store.mjs';
import { deps } from './sessions.mjs';
import { sendTo } from './socket.mjs';
import { landedGate } from './landed.mjs';
import { readStress, realProbes } from './responsiveness.mjs';
import { COORDINATOR_RECENT_MS, COORDINATOR_ROLE, realKill, realRuntimes, unloadIdle } from './unload.mjs';
import { explicitStopReason, stoppedReason } from './wakes.mjs';

export { COORDINATOR_RECENT_MS, drainTargets, drainsDir };

import { noticeOversizedSessions, whereItLeftOff } from './size-watch.mjs';

export const HANDOFF_QUIET_MS = 5 * 60_000;
/** A day: an orphan quiet this long has had a full day for its coordinator's successor to pick it up. */
export const FINISHED_IDLE_MS = 24 * 3_600_000;

/** Two hours: long enough that the person is not about to come back, short enough to free memory the same day. */
export const IDLE_LANDED_MS = 2 * 3_600_000;
export const IDLE_LANDED_PER_PASS = 12;
export const SESSION_MB = 150;
/** Under memory pressure, a session this long idle whose only unlanded work sits in the main checkout is archived: the checkout keeps that work, so nothing is lost. */
export const PRESSURE_MAIN_MS = 6 * 3_600_000;
const HELD_AGAIN_MS = 30 * 60_000;
const heldUntil = new Map();

const quietSince = (row) => Math.max(Date.parse(row.lastActivity ?? '') || 0, Date.parse(row.updatedAt ?? '') || 0);
const settled = (row) => !row.isRunning && row.state === 'idle' && !row.awaiting && !row.remote;
// A cloud-hosted session has no working folder here and no local history to read, so its idle state rests on the app's own
// word (not running, nothing awaited) and its last update. That is weaker than a local session's, so it waits a full day.
const settledRemote = (row) => row.remote && !row.isRunning && row.state === 'idle' && !row.awaiting;
const recordedCoordinator = (row) => row.coordinatingCreatorSessionId ?? row.parentSessionId;
const short = (id) => id.slice(0, 8);

const SESSION_ID = /^[A-Za-z0-9-]+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isRecord = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const canonicalId = (value) => {
  const s = typeof value === 'string' ? value.trim() : '';
  if (!s || !SESSION_ID.test(s)) return null;
  return UUID.test(s) ? s.toLowerCase() : s;
};
const sameId = (a, b) => {
  const ca = canonicalId(a);
  const cb = canonicalId(b);
  return Boolean(ca && cb && ca.toLowerCase() === cb.toLowerCase());
};

function validSupersession(entry, expectedKey = null) {
  if (!isRecord(entry)) return null;
  const predecessor = canonicalId(entry.predecessor);
  const successor = canonicalId(entry.successor);
  const why = typeof entry.why === 'string' ? plain(entry.why, 240).trim() : '';
  if (!predecessor || !successor || sameId(predecessor, successor) || !why) return null;
  if (expectedKey !== null && !sameId(expectedKey, predecessor)) return null;
  const at = typeof entry.at === 'string' && entry.at.trim() ? entry.at.trim() : null;
  return { predecessor, successor, why, ...(at ? { at } : {}) };
}

export const retireSupersessionsFile = (d) => statePath(d, 'retireSupersessions');

// Durable explicit automation supersessions persisted in <state>/retire-supersessions.json. Invalid or malformed entries are ignored (fail closed).
export function readAutomationSupersessions(d) {
  if (!d?.state) return {};
  const raw = readJson(statePath(d, 'retireSupersessions'), { sessions: {} })?.sessions;
  if (!isRecord(raw)) return {};
  const out = {};
  for (const [key, entry] of Object.entries(raw)) {
    const valid = validSupersession(entry, key);
    if (valid) out[valid.predecessor] = valid;
  }
  return out;
}

// Record an explicit automation supersession bound to one exact (predecessor, successor) pair with a non-empty reason.
export function supersedeAutomation(d, { predecessor, successor, why } = {}) {
  if (!d?.state) {
    throw new ShepherdError({ code: 'retire-supersede', problem: 'no Shepherd state folder is configured', fix: 'pass deps with a state folder or run shepherd retire supersede' });
  }
  const pred = canonicalId(predecessor);
  if (!pred) {
    throw new ShepherdError({ code: 'retire-supersede', problem: `predecessor session id "${predecessor ?? ''}" is not valid`, fix: 'pass the full predecessor session id (letters, digits and hyphens only)' });
  }
  const succ = canonicalId(successor);
  if (!succ) {
    throw new ShepherdError({ code: 'retire-supersede', problem: `successor session id "${successor ?? ''}" is not valid`, fix: 'pass the full successor session id with --to <successor-id>' });
  }
  if (sameId(pred, succ)) {
    throw new ShepherdError({ code: 'retire-supersede', problem: `predecessor and successor must be different sessions (both are ${pred})`, fix: 'pass the live successor session id with --to <successor-id>' });
  }
  const cleanWhy = typeof why === 'string' ? plain(why, 240).trim() : '';
  if (!cleanWhy) {
    throw new ShepherdError({ code: 'retire-supersede', problem: 'a non-empty reason is required to supersede an ongoing automation', fix: `run shepherd retire supersede ${pred} --to ${succ} --why "<how the automation moved or retired>"` });
  }
  const at = new Date(typeof d.now === 'function' ? d.now() : Date.now()).toISOString();
  const record = { predecessor: pred, successor: succ, why: cleanWhy, at };
  const sessions = readAutomationSupersessions(d);
  for (const key of Object.keys(sessions)) {
    if (sameId(key, pred)) delete sessions[key];
  }
  sessions[pred] = record;
  try {
    writeJson(statePath(d, 'retireSupersessions'), { sessions }, { strict: true });
  } catch (error) {
    throw new ShepherdError({ code: 'retire-supersede', problem: `could not write ${statePath(d, 'retireSupersessions')} (${error.message})`, fix: 'check permissions on the Shepherd state folder and try again' });
  }
  return record;
}

// Remove a previously recorded automation supersession for `predecessor`.
export function clearAutomationSupersession(d, predecessor) {
  if (!d?.state) {
    throw new ShepherdError({ code: 'retire-supersede', problem: 'no Shepherd state folder is configured', fix: 'pass deps with a state folder or run shepherd retire clear-supersede' });
  }
  const pred = canonicalId(predecessor);
  if (!pred) {
    throw new ShepherdError({ code: 'retire-supersede', problem: `predecessor session id "${predecessor ?? ''}" is not valid`, fix: 'pass the full predecessor session id' });
  }
  const sessions = readAutomationSupersessions(d);
  let cleared = false;
  for (const key of Object.keys(sessions)) {
    if (sameId(key, pred)) {
      delete sessions[key];
      cleared = true;
    }
  }
  if (cleared) {
    try {
      writeJson(statePath(d, 'retireSupersessions'), { sessions }, { strict: true });
    } catch (error) {
      throw new ShepherdError({ code: 'retire-supersede', problem: `could not write ${statePath(d, 'retireSupersessions')} (${error.message})`, fix: 'check permissions on the Shepherd state folder and try again' });
    }
  }
  return { predecessor: pred, cleared };
}

function normalizeSuperseded(d, superseded) {
  if (superseded == null) return readAutomationSupersessions(d);
  const out = {};
  if (Array.isArray(superseded)) {
    for (const item of superseded) {
      const valid = validSupersession(item);
      if (valid) out[valid.predecessor] = valid;
    }
    return out;
  }
  if (isRecord(superseded)) {
    const source = isRecord(superseded.sessions) ? superseded.sessions : superseded;
    for (const [key, item] of Object.entries(source)) {
      const valid = validSupersession(item, key);
      if (valid) out[valid.predecessor] = valid;
    }
  }
  return out;
}

function findSupersession(map, predecessorId) {
  const want = canonicalId(predecessorId);
  if (!want) return null;
  if (map[want]) return map[want];
  for (const entry of Object.values(map)) {
    if (sameId(entry.predecessor, want)) return entry;
  }
  return null;
}

export function childrenNote(predecessor, children) {
  const list = children.map((child) => `"${plain(child.name, 60)}" (${child.id}${child.automation ? ', still has an active automation' : ''})`).join(', ');
  return `I archived "${plain(predecessor.name, 60)}" (${predecessor.id}), the session you succeed, now that you have taken over and it is idle. It coordinated ${list}. They are idle and can no longer report to it; message them by id if their work continues. The archive is reversible from the app.`;
}

// The retire duties' config from retire.json:
// - `enabled`: hand-off/finished retirement and idle-giant archiving
// - `idleLanded`: idle-and-landed archive
// - `sizeWatch`: proactive soft rotation + over-cap size watch (defaults to `enabled` when omitted)
// - `autoHandoff`: automatically cold-hand-off stopped over-cap sessions with no reachable coordinator
// No file: all off. A file that is not JSON is an error.
export const retireFile = (env = process.env, home = os.homedir()) => env.SHEPHERD_RETIRE_CONFIG || path.join(home, '.config', 'shepherd', 'retire.json');

export function retireConfig(file = retireFile()) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { enabled: false, idleLanded: false, sizeWatch: false, autoHandoff: false };
    throw new ShepherdError({ code: 'retire-config', problem: `${file} could not be read (${e.message})`, fix: 'check the file, or delete it to turn retire off' });
  }
  let obj;
  try {
    obj = JSON.parse(text);
  } catch (e) {
    throw new ShepherdError({ code: 'retire-config', problem: `${file} is not valid JSON (${e.message})`, fix: 'fix the file, or delete it to turn retire off' });
  }
  const enabled = obj?.enabled === true;
  return {
    enabled,
    idleLanded: obj?.idleLanded === true,
    sizeWatch: obj?.sizeWatch === undefined ? enabled : obj.sizeWatch === true,
    autoHandoff: obj?.autoHandoff === true,
  };
}

// The retire duties' deps: Shepherd's app deps, and the agent's notices (the health watch's tell).
export function retireDeps({ copilotHome, base = deps({ copilotHome }) } = {}) {
  return { ...base, tell: tellAgent({ state: base.state }) };
}

const doSend = async (d, id, text) => (d.send ? d.send(id, text) : sendTo(d, id, text, DELIVER_MS));
const doArchive = async (d, row, reason, note) => {
  try { return (await (d.archive ? d.archive(row, reason, note) : archiveRow(d, row, reason, note))) === true; } catch { return false; }
};

// Archives the handed-off and the finished sessions among `listed`. Returns one entry per decision: { what: 'archive' |
// 'hold', id, name, reason, why, done }. apply: false decides the same and changes nothing.
export async function retireSessions(listed, d, { apply = false, idleLanded = false, stress = null, superseded = null } = {}) {
  const pressure = Boolean(stress?.stressed);
  const now = d.now();
  const successions = refreshSuccessions(d, listed.map((row) => row.id), { write: apply });
  const supersessions = normalizeSuperseded(d, superseded);
  const byId = new Map(listed.map((row) => [row.id, row]));
  const childrenOf = (id) => listed.filter((row) => recordedCoordinator(row) === id);
  const busyChildren = (id, except) => childrenOf(id).filter((child) => child.id !== except && !(settled(child) || (child.remote && !child.isRunning)));
  const entries = [];
  const gone = new Set();
  const gated = new Set();
  const targets = d.drainTargets ? d.drainTargets() : drainTargets();
  const fullSuccessions = mergeSuccessions(d?.state ? readLineage(d) : {}, successions);
  const liveIds = new Set(listed.map((row) => row.id));
  for (const row of listed) {
    if (!settled(row) || !succeedsAny(row.id, targets, fullSuccessions)) continue;
    if (isOversizeSession(d, row.id) && liveSuccessorOf(row.id, liveIds, fullSuccessions)) continue;
    gated.add(row.id);
    entries.push({ what: 'hold', id: row.id, name: row.name, reason: 'drain-target', done: false, why: 'held: an issue drain sends its wakes to this session' });
  }

  for (const row of listed) {
    if (gated.has(row.id) || !settled(row) || now - quietSince(row) < HANDOFF_QUIET_MS) continue;
    const direct = Object.entries(successions).find(([, entry]) => entry.predecessor === row.id && entry.turned)?.[0];
    if (!direct) continue;
    const successor = successorOf(row.id, successions);
    if (!successor || !successions[successor]?.turned) continue;

    // Preserve intentional person stops: never archive a person-stopped session through hand-off retirement,
    // even if a successor turned or an explicit automation supersession exists.
    const predStop = explicitStopReason(row, d);
    if (predStop) {
      gated.add(row.id);
      entries.push({ what: 'hold', id: row.id, name: row.name, reason: 'stopped', done: false, why: `held: predecessor ${predStop}; intentional stops are never archived by hand-off` });
      continue;
    }

    const heir = byId.get(successor);
    const heirStop = stoppedReason(d, heir);
    if (heirStop) {
      gated.add(row.id);
      entries.push({ what: 'hold', id: row.id, name: row.name, reason: 'successor-stopped', done: false, why: `held: successor ${heir ? `"${plain(heir.name, 60)}" ` : ''}(${short(successor)}) ${heirStop}` });
      continue;
    }

    // Archiving a session irreversibly deletes its app-level automation. A successor turn (or even an unconfirmed
    // automation flag on the successor) does not prove trigger transfer: hold unless explicitly superseded for this
    // exact verified (predecessor, successor) pair.
    let matchedSupersession = null;
    if (row.automation) {
      const sup = findSupersession(supersessions, row.id);
      if (!sup) {
        gated.add(row.id);
        entries.push({ what: 'hold', id: row.id, name: row.name, reason: 'automation', done: false, why: `held: carries an ongoing automation and a successor turn does not prove transfer; clear its automation or run \`shepherd retire supersede ${row.id} --to ${successor} --why "<how the duty moved or retired>"\`` });
        continue;
      }
      if (!sameId(sup.successor, successor)) {
        gated.add(row.id);
        entries.push({ what: 'hold', id: row.id, name: row.name, reason: 'automation', done: false, why: `held: carries an ongoing automation; recorded supersession targets ${short(sup.successor)}, not live successor ${short(successor)}; update it with \`shepherd retire supersede ${row.id} --to ${successor} --why "<how the duty moved or retired>"\`` });
        continue;
      }
      const verified = verifySuccessionChain(row.id, successor, fullSuccessions, { liveIds, deps: d });
      if (!verified.ok) {
        gated.add(row.id);
        entries.push({ what: 'hold', id: row.id, name: row.name, reason: 'automation', done: false, why: `held: carries an ongoing automation; succession chain to ${short(successor)} is not verified (${verified.reason})` });
        continue;
      }
      matchedSupersession = sup;
    }

    const busy = busyChildren(row.id, direct);
    if (busy.length) {
      gated.add(row.id);
      entries.push({ what: 'hold', id: row.id, name: row.name, reason: 'handed-off', done: false, why: `held while sessions it coordinates still work: ${busy.map((c) => short(c.id)).join(', ')}` });
      continue;
    }
    const gate = await landedGate(row, d, apply, 'handed-off');
    if (gate) { entries.push(gate); gated.add(row.id); continue; }
    const why = matchedSupersession
      ? `succeeded by "${plain(heir.name, 60)}" (${short(successor)}); automation superseded (${plain(matchedSupersession.why, 160)}); ${whereItLeftOff(row, d)}`
      : `succeeded by "${plain(heir.name, 60)}" (${short(successor)}); ${whereItLeftOff(row, d)}`;
    if (apply && !(await doArchive(d, row, 'handed-off', why))) continue;
    if (apply && matchedSupersession && d?.state) {
      try { clearAutomationSupersession(d, row.id); } catch { /* best effort cleanup */ }
    }
    gone.add(row.id);
    entries.push({ what: 'archive', id: row.id, name: row.name, reason: 'handed-off', done: apply, why });
    const orphans = childrenOf(row.id).filter((child) => child.id !== direct && child.id !== successor);
    if (apply && orphans.length && heir) await doSend(d, successor, childrenNote(row, orphans)).catch(() => undefined);
  }

  for (const row of listed) {
    if (gone.has(row.id) || gated.has(row.id) || !(settled(row) || settledRemote(row)) || row.openPullRequest || row.automation) continue;
    const coordinator = recordedCoordinator(row);
    if (!coordinator || (byId.has(coordinator) && !gone.has(coordinator))) continue;
    // The recorded coordinator may have handed off: a lane that a live successor or the session it reports to still
    // coordinates is not finished.
    const live = coordinatorOf(row, listed, { d, successorOf: (id) => successorOf(id, successions) });
    if (live && 'id' in live && !gone.has(live.id)) continue;
    if (now - quietSince(row) < FINISHED_IDLE_MS || busyChildren(row.id, null).length) continue;
    const gate = row.remote ? null : await landedGate(row, d, apply, 'finished');
    if (gate) { entries.push(gate); continue; }
    const why = `${row.detail || 'idle'}; ${whereItLeftOff(row, d)}`;
    if (apply && !(await doArchive(d, row, 'finished', why))) continue;
    gone.add(row.id);
    entries.push({ what: 'archive', id: row.id, name: row.name, reason: 'finished', done: apply, why });
  }

  // Idle and landed. A plan looks at every candidate; a pass that applies looks at a few, oldest first, and does not re-check a
  // held one for half an hour, so a minute's pass does not fetch from GitHub for the whole sidebar.
  const kidsOf = (id) => listed.filter((row) => recordedCoordinator(row) === id || row.creatorSessionId === id);
  const candidates = listed
    .filter((row) => !gone.has(row.id) && !gated.has(row.id) && (settled(row) || settledRemote(row)) && !row.openPullRequest && !row.automation)
    .filter((row) => now - quietSince(row) >= (row.remote ? FINISHED_IDLE_MS : IDLE_LANDED_MS) && !COORDINATOR_ROLE.test(row.name ?? ''))
    .filter((row) => !kidsOf(row.id).some((kid) => !settled(kid) && !(kid.remote && !kid.isRunning)) && !kidsOf(row.id).some((kid) => now - (Date.parse(kid.createdAt ?? '') || 0) < COORDINATOR_RECENT_MS))
    .filter((row) => !apply || (heldUntil.get(row.id) ?? 0) <= now)
    .sort((a, b) => quietSince(a) - quietSince(b));
  let looked = 0;
  for (const row of idleLanded ? candidates : []) {
    if (apply && looked >= IDLE_LANDED_PER_PASS) break;
    looked += 1;
    const gate = row.remote ? null : await landedGate(row, d, apply, 'idle-landed', { land: false });
    const mainOnly = gate?.onDefault && pressure && now - quietSince(row) >= PRESSURE_MAIN_MS;
    if (gate && !mainOnly) { heldUntil.set(row.id, now + HELD_AGAIN_MS); entries.push(gate); continue; }
    const why = `idle ${Math.round((now - quietSince(row)) / 3_600_000)} h${recordedCoordinator(row) ? '' : ', no coordinator'}${mainOnly ? `, ${stress.why}; its folder keeps the changes it has on main (${gate.why})` : ''}; ${whereItLeftOff(row, d)}`;
    if (apply && !(await doArchive(d, row, 'idle-landed', why))) {
      // A refused archive (the app answers a cloud session whose task is already archived with 409) must not keep a slot in every pass, or the same few oldest sessions starve the rest.
      heldUntil.set(row.id, now + HELD_AGAIN_MS);
      entries.push({ what: 'hold', id: row.id, name: row.name, reason: 'archive-refused', done: false, why: 'the app did not archive it; tried again in 30 minutes' });
      continue;
    }
    gone.add(row.id);
    entries.push({ what: 'archive', id: row.id, name: row.name, reason: mainOnly ? 'memory-pressure' : 'idle-landed', done: apply, why });
  }
  return entries;
}

// What the app holds: its unarchived sessions by state and age, and the memory the idle local ones keep loaded.
export function census(listed, now) {
  const by = { running: 0, idleUnder2h: 0, idle2to24h: 0, idleOver24h: 0 };
  const ids = new Set(listed.map((row) => row.id));
  let coordinated = 0, remote = 0;
  for (const row of listed) {
    if (recordedCoordinator(row) && ids.has(recordedCoordinator(row))) coordinated += 1;
    if (row.isRunning || row.state !== 'idle') { by.running += 1; continue; }
    if (row.remote) { remote += 1; continue; }
    const age = now - quietSince(row);
    if (age < IDLE_LANDED_MS) by.idleUnder2h += 1;
    else if (age < 24 * 3_600_000) by.idle2to24h += 1;
    else by.idleOver24h += 1;
  }
  const idle = by.idleUnder2h + by.idle2to24h + by.idleOver24h;
  return { total: listed.length, ...by, coordinated, orphans: listed.length - coordinated, remote, idleMemoryMb: idle * SESSION_MB };
}

// One pass of the retire and size-watch duties over the sidebar. Each duty can be toggled independently so size rotation and
// automatic cold hand-offs can run even when general retire/idle-landed archiving is off. A failure in one does not stop the
// other; a failure to list the sidebar stops both.
export async function watchRetire(d, { apply = false, idleLanded = false, retire = true, sizeWatch = true, autoHandoff = false } = {}) {
  const out = { retire: [], size: [], unload: null, census: null, errors: [] };
  if (idleLanded === 'plan') { idleLanded = true; out.idleLandedOff = true; }
  let listed;
  try {
    const mine = new Set([identityId(d), ...retiredRelayIds(d)]);
    listed = (await rows(d)).filter((row) => !mine.has(row.id));
  } catch (e) {
    out.errors.push(`could not list the app's sessions: ${e.message}`);
    return out;
  }
  out.census = census(listed, d.now());
  let stress = null;
  try { stress = await (d.stress ? d.stress() : readStress(realProbes(d))); } catch { /* unknown pressure: no pressure duties */ }
  if (retire) {
    try { out.retire = await retireSessions(listed, d, { apply, idleLanded, stress }); } catch (e) { out.errors.push(`retire: ${e.message}`); }
  }
  if (sizeWatch) {
    try { out.size = (await noticeOversizedSessions(listed, d, { apply, archive: retire, autoHandoff })).actions; } catch (e) { out.errors.push(`size watch: ${e.message}`); }
  }
  if (retire) {
    try {
      const stressed = Boolean(stress?.stressed);
      const archived = stressed ? new Set(await archivedIds(d).catch(() => [])) : new Set();
      if (stressed) for (const e of [...out.retire, ...out.size]) if (e.what === 'archive' && (e.done || !apply)) archived.add(e.id);
      const runtimes = stressed ? await (d.runtimes ? d.runtimes() : realRuntimes()) : [];
      out.unload = await unloadIdle({ runtimes, listed: listed.filter((row) => !archived.has(row.id)), d, stress, apply, archived }, d.kill ?? realKill);
    } catch (e) { out.errors.push(`idle runtimes: ${e.message}`); }
  }
  return out;
}

// One line per action, for the CLI and the watch's log. A plan says what would happen; an applied one says what did.
export function actionLine(e) {
  const verb = e.done ? 'done' : 'plan';
  const reason = e.reason ? ` (${e.reason})` : '';
  return `[${verb}] ${e.what} ${short(e.id)} "${plain(e.name ?? short(e.id), 60)}"${reason}: ${e.why}`;
}

export function renderRetire(r) {
  const lines = [...r.retire, ...r.size].map(actionLine);
  if (r.census && lines.length) {
    const c = r.census;
    lines.unshift(`${c.total} sessions: ${c.running} working, ${c.idleUnder2h} idle under 2 h, ${c.idle2to24h} idle 2-24 h, ${c.idleOver24h} idle over 24 h, ${c.remote} remote; ${c.coordinated} coordinated, ${c.orphans} not; idle ones hold about ${c.idleMemoryMb} MB`);
  }
  if (r.idleLandedOff) lines.push('note: the idle-and-landed archive is off in retire.json ("idleLanded": true turns it on); apply would not archive the idle-landed sessions above');
  for (const err of r.errors) lines.push(`error: ${err}`);
  return lines.length ? lines.join('\n') : 'nothing to archive, flag or ask';
}
