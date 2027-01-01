// The size watch. A session's events.jsonl is loaded whole when the app resumes it, so a history over the resume cap is never
// resumed by Shepherd: it is flagged, and its coordinator (and the session itself while it runs) is asked to hand off. Each
// time it grows by half, they are asked again, because one ask is easily ignored. A session that is not running and has no
// smaller coordinator is never messaged, because the message would reload it: it is handed off (`autoHandoff`), or the owner
// is told. A coordinator that cannot be reached counts as none. The only session the size watch archives is one it handed off,
// once its successor has taken its first turn: never one for sitting idle, and never for the Mac's memory. An over-cap
// history is the app's to load well. Each flagged entry in oversize.json says when a pass last saw it (`checkedAt`) and what
// came of it (`to`), so a flag nothing acted on shows. A successor counts only while the sidebar lists it.
import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { coordinatorOf, handoffSuccessors } from './coordinator.mjs';
import { changedScheduleWarning, deskSchedules, scheduleHold, scheduleKey, schedulesChanged, scheduleWarning } from './desk-schedules.mjs';
import { retireSessions } from './retire.mjs';
import { readTail } from './history.mjs';
import { MAX_HISTORY_BYTES } from './sessions.mjs';
import { mb, plain } from './notice.mjs';
import { coldHandoff } from './cold-handoff.mjs';
import { SEND_WAIT_MS, ownedLock, readJson, sessionsRoot, statePath, writeJson } from './store.mjs';
import { sendOnce } from './socket.mjs';

export const OVERSIZE_BYTES = MAX_HISTORY_BYTES;
/** Proactive rotation threshold: nudge running sessions to hand off cleanly before reaching the 500 MB resume cap. */
export const SOFT_ROTATE_BYTES = 300 * 1024 * 1024;
/** A flagged session that keeps running is asked again each time its history reaches this multiple of its size at the last ask. */
export const RENUDGE_GROWTH = 1.5;
/** How long a successor the size watch started has to appear in the sidebar before its hand-off counts as lapsed. */
export const HANDOFF_LISTED_MS = 10 * 60_000;
/** How far back from the end of a history to look for where the session last pushed and opened a pull request. */
const PUSH_SCAN_BYTES = 64 * 1024 * 1024;

export const readOversize = (d) => readJson(statePath(d, 'oversize'), {}).sessions || {};

export function handoffNudge(name, bytes, asked = 0, askedAtBytes, id = '<its session id>') {
  const again = asked ? ` This is ask ${asked + 1}${askedAtBytes ? `: it was ${mb(askedAtBytes)} at the last one and is still growing` : ''}.` : '';
  return `The session "${plain(name, 60)}" has a ${mb(bytes)} history, over the ${mb(OVERSIZE_BYTES)} limit: the app loads all of it into memory every time that session resumes, and a few like it froze this Mac.${again} Please hand it off now: write a checkpoint of its purpose and open work, then start a fresh successor session whose first message begins with the line \`Succeeds: ${id}\` and has it read that checkpoint plus the tail of the old log. That line is how the old session is retired. This goes to the session and to its coordinator; the coordinator starts the successor when there is one. Keep images out of chat (save screenshots and art as files and link the path): inline images are nearly all of the size.`;
}

export function softRotateNudge(name, bytes, id = '<its session id>') {
  return `The session "${plain(name, 60)}" has reached a ${mb(bytes)} history (approaching the ${mb(OVERSIZE_BYTES)} resume cap). While it is still healthy, please plan a clean hand-off at your next safe point: write a concise checkpoint of open work, then start a fresh successor session whose first message begins with the line \`Succeeds: ${id}\` and points to that checkpoint. That lets Shepherd retire this session smoothly before it hits the ${mb(OVERSIZE_BYTES)} limit. Keep images out of chat (save screenshots and art as files and link the path).`;
}

// Every local session's history size, whether or not the sidebar lists it.
function localLogSizes(d) {
  const sizes = new Map();
  let names;
  try { names = fs.readdirSync(sessionsRoot(d)); } catch { return sizes; }
  for (const name of names) sizes.set(name, d.historySize(name));
  return sizes;
}

// The name the session saved for itself, for one the sidebar no longer lists.
function savedName(d, id) {
  try {
    const head = fs.readFileSync(path.join(sessionsRoot(d), id, 'workspace.yaml'), 'utf8').slice(0, 4096);
    return /^name: ['"]?(.*?)['"]?$/m.exec(head)?.[1] || null;
  } catch {
    return null;
  }
}

const last = (text, pattern) => text.match(pattern)?.at(-1);

// Where a session left off, for its coordinator: its branch, and the last `git push` and pull request in the end of its
// history (credentials in a push URL are cut). Only the last 64 MB is read.
export function whereItLeftOff(row, d) {
  const text = readTail(d.historyPath(row.id), PUSH_SCAN_BYTES, { keepPartial: true }).join('\n');
  const push = last(text, /git push\b[^"\\\n]{0,200}/g);
  const pr = last(text, /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g);
  const parts = [
    ...(row.branch ? [`branch ${row.branch}${row.projectRepo ? ` in ${row.projectRepo}` : ''}`] : []),
    ...(push ? [`last push \`${push.split(/\s(?:2>|\||;|&&)/)[0].replace(/\/\/[^/@\s]*@/, '//').trim()}\``] : []),
    ...(pr ? [`last pull request ${pr}`] : []),
  ];
  return parts.length ? parts.join('; ') : 'no push or pull request in the end of its history';
}

const send = (d, id, text) => (d.send ? d.send(id, text) : sendOnce(d, id, text, SEND_WAIT_MS, 'immediate'));
const failed = (error) => ({ ok: false, error: error.message });

async function tellOwner(d, text, why) {
  const res = await Promise.resolve().then(() => d.tell(text, why)).catch((e) => ({ ok: false, error: e?.message || String(e) }));
  return res?.ok === true ? null : plain(res?.error || '', 300) || 'the agent was not told';
}

// Told once for each set of schedules, and again next pass if the owner was not reached.
async function reportSchedules(d, leftBehind, next, actions) {
  const notices = [...leftBehind].map(([id, left]) => ({ id, why: left.why, entry: next[id], notice: scheduleKey(left) }))
    .filter(({ entry, notice }) => entry.scheduleNotice !== notice);
  if (!notices.length) return;
  const lines = notices.map(({ id, entry, why }) => `- "${plain(entry.name, 60)}" (session ${id}), handed off to ${entry.successorId}: ${why}`);
  const text = `The size watch handed this work off, but Desk schedules still wake the old session, or could not be checked, so it will not archive it until that is settled:\n${lines.join('\n')}`;
  const error = await tellOwner(d, text, "Shepherd's size watch found Desk schedules left on a handed-off session");
  for (const { id, entry, notice } of notices) {
    if (error) entry.leftSchedules = leftBehind.get(id);
    else { entry.scheduleNotice = notice; delete entry.leftSchedules; }
    actions.push({ what: 'owner', id, name: entry.name, done: !error, ...(error ? { error } : {}),
      why: error ? `could not tell the owner about the schedules left on it (${error}); tried again next pass` : 'told the owner about the schedules left on it' });
  }
}

// A resident pass and retire apply can overlap. Each archive owns its notice until delivery, independently of size flags.
const archiveNotices = (d) => path.join(d.state, 'archive-notices');

function restoreCommand(id, home) {
  const option = home === path.join(os.homedir(), '.copilot') ? '' : ` --copilot-home '${home.replaceAll("'", "'\\''")}'`;
  return `shepherd restore-history ${id}${option}`;
}

export function queueArchiveNotice(d, row, successorId, actions) {
  const file = path.join(archiveNotices(d), `${randomUUID()}.json`);
  const home = path.resolve(d.copilotHome);
  try {
    writeJson(file, { id: row.id, name: row.name, successorId, home }, { strict: true });
  } catch (e) {
    const error = plain(e.message, 300);
    actions.push({ what: 'owner', id: row.id, name: row.name, done: false, error,
      why: `archived, but could not save the owner notice (${error}); tell the owner how to restore the history with ${restoreCommand(row.id, home)}` });
  }
}

async function reportArchives(d, listed, actions) {
  const dir = archiveNotices(d);
  if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  const lock = path.join(dir, 'sending.lock');
  let marker;
  try { marker = ownedLock(lock, 'archive'); } catch (e) {
    if (e.code === 'EEXIST') return;
    throw e;
  }
  try {
    const reports = [];
    for (const file of fs.readdirSync(dir)) {
      if (!/^[\da-f-]{36}\.json$/.test(file)) continue;
      const { id, name, successorId, home } = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
      if (listed.some((row) => row.id === id && row.identityHold)) continue;
      const text = `Shepherd archived "${plain(name, 60)}" after the hand-off to ${successorId}. Look under the Copilot home for \`session-state/${id}/events.jsonl\`. If it was compressed to \`events.jsonl.gz\`, run \`${restoreCommand(id, home)}\`. This does not unarchive the session.`;
      reports.push({ file, id, name, text });
    }
    if (!reports.length) return;
    const error = await tellOwner(d, reports.map((r) => r.text).join('\n'), "Shepherd's size watch reports an archive");
    for (const { file, id, name } of reports) {
      if (!error) fs.unlinkSync(path.join(dir, file));
      actions.push({ what: 'owner', id, name, done: !error, ...(error ? { error } : {}),
        why: error ? `could not tell the owner about the archive (${error}); tried again next pass` : 'told the owner where to find the archived history' });
    }
  } finally {
    fs.unlinkSync(marker);
    fs.rmdirSync(lock);
  }
}

// Flags every over-limit session, asks for a hand-off as one grows, proactively nudges running sessions past SOFT_ROTATE_BYTES,
// and optionally hands off stopped giants with no smaller coordinator (`autoHandoff`).
// apply: false computes the same actions and changes nothing. Each action is { what, id, name, done, why, ... }.
export async function noticeOversizedSessions(listed, d, { apply = true, autoHandoff = false, handoff = null, verify = null, attempted, retired = [], actions = [] } = {}) {
  const at = new Date(d.now()).toISOString();
  const before = readOversize(d);
  const sizes = localLogSizes(d);
  const listedById = new Map(listed.filter((row) => !row.remote).map((row) => [row.id, row]));
  const next = {};
  const held = new Set(listed.filter((row) => row.identityHold).map((row) => row.id));
  for (const id of held) if (before[id]) next[id] = before[id];
  for (const [id, bytes] of sizes) {
    if (held.has(id) || bytes <= OVERSIZE_BYTES) continue;
    const { unlisted: _unlisted, softOnly: _softOnly, ...kept } = before[id] ?? {};
    const row = listedById.get(id);
    next[id] = { ...kept, bytes, name: row?.name ?? kept.name ?? savedName(d, id) ?? id, checkedAt: at, ...(row ? {} : { unlisted: true }) };
  }
  const big = [...listedById.values()].filter((row) => !row.identityHold && next[row.id]);
  const successors = handoffSuccessors(d);
  // A successor counts only while the sidebar lists it. The hand-off record outlives the sessions it names, so a successor
  // that was archived or is gone took nothing over, and the job is the giant's again.
  const listedIds = new Set(listed.map((row) => row.id));
  const liveSuccessor = (id) => {
    const end = successors(id);
    return end && listedIds.has(end) ? end : null;
  };
  // A coordinator that is itself a giant is only messaged while it runs, since a message would reload it.
  // The coordinator now, not the one the app recorded: that one may have handed off and been archived.
  const reachable = (lane) => {
    const found = coordinatorOf(lane, listed.filter((row) => !row.remote), { d, successorOf: successors });
    const row = found && 'id' in found ? listedById.get(found.id) : undefined;
    if (row?.identityHold) lane.coordinatorHold = row.identityHold;
    if (lane.coordinatorHold) return undefined;
    return row && (row.isRunning || !next[row.id]) ? row : undefined;
  };
  // Model selection, schedule checks and opening the socket can all wait.
  // Keep the app's existing checks and recheck identity at the actual write.
  const guarded = (row, checkpointOnly = false) => {
    if (!verify) return d;
    const exchange = async (frames, options = {}) => {
      if (!frames.some((m) => /^(create_|set_session_|rename_session|send_message)/.test(m.type))) return d.exchange(frames, options);
      const beforeSend = async () => {
        const config = deskSchedules();
        if (options.beforeSend && !await options.beforeSend()) return false;
        const destinations = frames.flatMap((m) => [m.session_id, m.workspace_id]).filter(Boolean);
        return await verify(row, { destinations }) && (checkpointOnly || !row.coordinatorHold) && !schedulesChanged(config);
      };
      if (d.exchange.supportsBeforeSend) return d.exchange(frames, { ...options, beforeSend });
      return await beforeSend() ? d.exchange(frames, options) : [];
    };
    exchange.supportsBeforeSend = true;
    return { ...d, exchange };
  };
  const ask = async (row, to, text, checkpointOnly = false) => {
    const reached = [];
    const misses = [];
    for (const [index, id] of to.entries()) {
      // Sending to the coordinator can take long enough for a binding to change.
      if (index && verify && (!await verify(row).catch(() => false) || row.coordinatorHold)) break;
      const res = await send(guarded(row, checkpointOnly), id, text).catch(failed);
      if (res?.ok) reached.push(id);
      else misses.push(`${id.slice(0, 8)}: ${res?.error || res?.reply || 'no reply'}`);
    }
    return { reached, misses };
  };
  const ownerWarnings = new Map();
  // Resolving schedule aliases can take long enough for a binding to change.
  // Verify identities last, then check for an intervening schedule edit.
  const checkSchedules = async (row) => {
    const config = deskSchedules();
    const warning = await scheduleWarning(d, row, listed, { config });
    return () => schedulesChanged(config) ? changedScheduleWarning(row) : warning;
  };
  const handoffAdvice = (row, warning) => {
    if (!warning) return '';
    actions.push(scheduleHold(row, warning, apply));
    return `\nBefore handing off: ${warning.error} Do not change Desk or archive the predecessor automatically.`;
  };
  for (const row of big) {
    const entry = next[row.id];
    actions.push({ what: 'flag', id: row.id, name: row.name, done: apply, why: `its history is ${mb(entry.bytes)}, over the ${mb(OVERSIZE_BYTES)} resume cap` });
  }

  let nudged = 0;
  let handedOff = 0;
  // Saving work is safe while the coordinator is disputed. This reminder
  // must not consume the hand-off request once the links are repaired.
  const askForCheckpoint = async (row, bytes) => {
    const soft = bytes <= OVERSIZE_BYTES;
    const entry = next[row.id] ??= { ...before[row.id], bytes, name: row.name, softOnly: true };
    if (entry.checkpointBytes && (soft || (entry.checkpointBytes > OVERSIZE_BYTES && bytes < entry.checkpointBytes * RENUDGE_GROWTH))) return;
    const action = { what: soft ? 'soft-ask' : 'ask', id: row.id, name: row.name, to: [row.id], done: false };
    const why = 'only this session to save a checkpoint because its coordinator is disputed';
    if (!apply) { actions.push({ ...action, why: `asks ${why}` }); return; }
    const text = `Your history has reached ${mb(bytes)}. Save a checkpoint of open work. Shepherd could not identify your coordinator. Check the conflicting links in \`shepherd retire plan\` before starting a successor.`;
    const { reached, misses } = await ask(row, action.to, text, true);
    if (!reached.length) {
      entry.to = 'unreached';
      const error = plain(misses.join('; '), 300);
      actions.push({ ...action, error, why: `could not ask for a checkpoint (${error}); tried again next pass` });
      return;
    }
    Object.assign(entry, { checkpointBytes: bytes, to: row.id });
    nudged += 1;
    actions.push({ ...action, done: true, why: `asked ${why}` });
  };
  // Proactive soft rotation for running sessions between SOFT_ROTATE_BYTES and OVERSIZE_BYTES (nudged once while healthy).
  for (const row of listedById.values()) {
    const bytes = sizes.get(row.id) ?? 0;
    if (!row.isRunning || bytes <= SOFT_ROTATE_BYTES || bytes > OVERSIZE_BYTES) continue;
    if (liveSuccessor(row.id)) continue;
    const prev = before[row.id];
    if (prev?.softNudgedAt) { next[row.id] = { ...prev, bytes, name: row.name, softOnly: true }; continue; }
    const warning = await checkSchedules(row);
    if (verify && !await verify(row)) continue;
    const boss = reachable(row);
    if (row.identityHold) continue;
    if (row.coordinatorHold) { await askForCheckpoint(row, bytes); continue; }
    const to = [...(boss && boss.id !== row.id ? [boss.id] : []), row.id];
    const text = softRotateNudge(row.name, bytes, row.id) + handoffAdvice(row, warning());
    if (!apply) {
      actions.push({ what: 'soft-ask', id: row.id, name: row.name, done: false, to, why: `history is ${mb(bytes)}, approaching the ${mb(OVERSIZE_BYTES)} cap: asks ${to.map((id) => id.slice(0, 8)).join(', ')} to rotate` });
      continue;
    }
    const { reached } = await ask(row, to, text);
    if (!reached.length) continue;
    next[row.id] = { ...(prev ?? {}), bytes, name: row.name, softOnly: true, softNudgedAt: at, softNudgedBytes: bytes, to: reached.join(',') };
    nudged += 1;
    actions.push({ what: 'soft-ask', id: row.id, name: row.name, done: true, to: reached, why: `history is ${mb(bytes)}, approaching the ${mb(OVERSIZE_BYTES)} cap: asked ${reached.map((id) => id.slice(0, 8)).join(', ')} to rotate` });
  }

  // Every flagged session leaves this pass with its outcome in `to`: the ids asked, 'unreached' (a running one nobody could be
  // asked for, tried again next pass), 'handoff', 'owner' or 'successor' (a listed session already succeeds it). A stopped giant
  // whose coordinator cannot be reached is no better off than one with none: it is handed off, or the owner is told.
  const ownerRows = [];
  const fallbackOwnerRows = [];
  const unverified = new Set();
  for (const row of big) {
    const entry = next[row.id];
    const heir = liveSuccessor(row.id) ?? (listedIds.has(entry.successorId) ? entry.successorId : null);
    if (heir && listedById.get(heir)?.identityHold) row.identityHold = listedById.get(heir).identityHold;
    if (row.identityHold) continue;
    // The successor a hand-off or an earlier pass named is no longer listed: it took nothing over, so the giant is flagged
    // afresh. A successor this watch started gets HANDOFF_LISTED_MS to show up in the sidebar first.
    const lapsed = !heir && (entry.handedOffAt ? d.now() - Date.parse(entry.handedOffAt) >= HANDOFF_LISTED_MS : entry.to === 'successor');
    if (lapsed) {
      const gone = entry.successorId;
      for (const key of ['to', 'successorId', 'handedOffAt', 'archivedAt', 'nudgedAt', 'nudgedBytes']) delete entry[key];
      if (gone) entry.lapsedSuccessorId = gone;
    }
    if (entry.handedOffAt) continue;
    if (heir) {
      delete entry.lapsedSuccessorId;
      Object.assign(entry, { to: 'successor', successorId: heir });
      continue;
    }
    const due = row.isRunning ? entry.nudgedBytes === undefined || entry.bytes >= entry.nudgedBytes * RENUDGE_GROWTH : !entry.nudgedAt;
    // A reminder sent while running is not an owner notice for a subsequently stopped giant.
    if (!due && (row.isRunning || !autoHandoff || (!entry.scheduleNotice && !await scheduleWarning(d, row, listed)))) continue;
    const warning = await checkSchedules(row);
    const checked = !verify || await verify(row).catch(() => false);
    const boss = reachable(row);
    if (row.identityHold || (row.coordinatorHold && !row.isRunning) || (!due && boss)) continue;
    if (!checked) {
      unverified.add(row.id);
      fallbackOwnerRows.push(row);
      continue;
    }
    if (row.coordinatorHold) { await askForCheckpoint(row, entry.bytes); continue; }
    const to = [...(boss && boss.id !== row.id ? [boss.id] : []), ...(row.isRunning ? [row.id] : [])];
    if (!to.length) { ownerRows.push(row); continue; }
    // An entry from before asks were counted had one ask.
    const asked = entry.nudges ?? (entry.nudgedAt ? 1 : 0);
    const text = handoffNudge(row.name, entry.bytes, asked, entry.nudgedBytes, row.id) + handoffAdvice(row, warning());
    if (!apply) { actions.push({ what: 'ask', id: row.id, name: row.name, done: false, to, why: `asks ${to.map((id) => id.slice(0, 8)).join(', ')} to hand off` }); continue; }
    const { reached, misses } = await ask(row, to, text);
    if (!reached.length) {
      if (row.identityHold) continue;
      const error = plain(misses.join('; '), 300);
      Object.assign(entry, { askFailedAt: at, askError: error });
      actions.push({ what: 'ask', id: row.id, name: row.name, done: false, to, error, why: `could not ask ${to.map((id) => id.slice(0, 8)).join(', ')} to hand off (${error})${row.isRunning ? '; asked again next pass' : ''}` });
      if (row.isRunning) entry.to = 'unreached';
      else ownerRows.push(row);
      continue;
    }
    delete entry.askFailedAt;
    delete entry.askError;
    Object.assign(entry, { nudgedAt: at, nudgedBytes: entry.bytes, nudges: asked + 1, to: reached.join(',') });
    nudged += 1;
    actions.push({ what: 'ask', id: row.id, name: row.name, done: true, to: reached, why: `asked ${reached.map((id) => id.slice(0, 8)).join(', ')} to hand off` });
  }

  const handedOffThisPass = new Set();
  // Schedules that turned up after a hand-off keep the old session from being archived. Its owner has to hear why.
  const leftBehind = new Map();
  if (ownerRows.length && autoHandoff) {
    // The predecessor is not archived here: the pass below archives it once its successor is listed and has taken its first turn.
    const runHandoff = handoff ?? d.handoff ?? ((r, bytes) => coldHandoff(guarded(r), r.id, { row: r, name: r.name, bytes, why: 'the size watch', listed, archive: false }));
    for (const row of ownerRows) {
      const entry = next[row.id];
      const currentWarning = await checkSchedules(row);
      // An earlier hand-off can change the identities in the queue.
      if (apply && verify) {
        const checked = await verify(row).catch(() => false);
        if (row.identityHold || row.coordinatorHold) continue;
        if (!checked) {
          unverified.add(row.id);
          fallbackOwnerRows.push(row);
          continue;
        }
      }
      const warning = currentWarning();
      if (warning) {
        ownerWarnings.set(row.id, warning);
        fallbackOwnerRows.push(row);
        continue;
      }
      delete entry.scheduleNotice;
      if (!apply) {
        actions.push({ what: 'handoff', id: row.id, name: row.name, done: false, why: `history is ${mb(entry.bytes)} with no coordinator that can take it: would cold-hand-off to a fresh successor` });
        continue;
      }
      const res = await Promise.resolve().then(() => runHandoff(row, entry.bytes)).catch((e) => ({ ok: false, error: e?.message || String(e) }));
      if (res?.ok && res.successor_id) {
        handedOff += 1;
        handedOffThisPass.add(row.id);
        delete entry.handoffError;
        Object.assign(entry, { handedOffAt: at, successorId: res.successor_id, to: 'handoff' });
        if (res.desk_schedules) leftBehind.set(row.id, { desk_schedules: res.desk_schedules, unchecked: res.unchecked, why: res.note });
        if (res.archived === true) {
          entry.archivedAt = at;
          queueArchiveNotice(d, row, res.successor_id, actions);
        }
        const outcome = res.alreadyHandedOff ? 'found existing successor' : 'handed off to';
        const archive = res.archived === true ? 'predecessor archived' : res.note || 'may archive after its first turn and retirement checks';
        actions.push({ what: 'handoff', id: row.id, name: row.name, successorId: res.successor_id, done: true, why: `${outcome} ${res.name ? `"${plain(res.name, 60)}" ` : ''}(${res.successor_id.slice(0, 8)}); ${archive}` });
      } else {
        if (res?.code === 'desk-schedules') ownerWarnings.set(row.id, res);
        const error = res?.code === 'desk-schedules' ? res.error : plain(res?.error || 'the hand-off returned no successor', 300);
        entry.handoffError = error;
        actions.push({ what: 'handoff', id: row.id, name: row.name, done: false, error, why: `could not hand off (${error}); the owner is told` });
        fallbackOwnerRows.push(row);
      }
    }
  } else {
    fallbackOwnerRows.push(...ownerRows);
  }

  if (fallbackOwnerRows.length) {
    const lines = [];
    const pending = new Map();
    for (const row of fallbackOwnerRows) {
      // A stopped session can reach the owner before hand-off verification succeeds.
      const advice = handoffAdvice(row, ownerWarnings.get(row.id) ?? await scheduleWarning(d, row, listed));
      const notice = advice ? createHash('sha256').update(advice).digest('hex') : row.coordinatorHold ? 'disputed-coordinator' : null;
      if (notice && next[row.id].scheduleNotice === notice) continue;
      pending.set(row, notice);
      const check = row.coordinatorHold ? ': check its activity and resolve the disputed coordinator in shepherd retire plan before handing it off'
        : unverified.has(row.id) ? ': check its activity before handing it off' : '';
      lines.push(`- "${plain(row.name, 60)}" (${mb(next[row.id].bytes)})${check}${advice}`);
    }
    const text = `These sessions have histories over ${mb(OVERSIZE_BYTES)} and cannot be nudged without reloading them. They need a hand-off to a fresh successor session (checkpoint, tail, archive); keep images out of chat:\n${lines.join('\n')}`;
    const error = apply && pending.size ? await tellOwner(d, text) : null;
    const told = apply && !error;
    for (const [row, notice] of pending) {
      const reason = unverified.has(row.id) ? 'could not verify its activity' : 'no coordinator can take it';
      actions.push({ what: 'owner', id: row.id, name: row.name, done: told, ...(error ? { error } : {}), why: `${reason}: the owner is told${error ? ` (not reached: ${error}; tried again next pass)` : ''}` });
      next[row.id].to = 'owner';
      if (told) {
        if (notice) next[row.id].scheduleNotice = notice;
        else {
          delete next[row.id].scheduleNotice;
          Object.assign(next[row.id], { nudgedAt: at, nudgedBytes: next[row.id].bytes, nudges: (next[row.id].nudges ?? 0) + 1 });
        }
        nudged += 1;
      }
    }
  }

  // Use the same hand-off checks as retire, restricted to successors this watch started on an earlier pass.
  let archived = 0;
  if (autoHandoff) {
    const oversize = new Map();
    for (const row of big) {
      const entry = next[row.id];
      if (!entry?.handedOffAt || entry.archivedAt || handedOffThisPass.has(row.id) || row.isRunning || row.state === 'waiting') continue;
      oversize.set(row.id, entry.successorId);
    }
    if (oversize.size) {
      for (const action of await retireSessions(listed, d, { apply, verify, oversize, attempted })) {
        actions.push(action);
        if (action.what === 'hold' && action.reason === 'desk-schedules') leftBehind.set(action.id, { desk_schedules: action.desk_schedules, unchecked: action.unchecked, why: action.why });
        if (action.what === 'archive' && action.done) {
          next[action.id].archivedAt = at;
          archived += 1;
        }
      }
    }
  }
  for (const { id } of big) if (next[id].leftSchedules && next[id].handedOffAt && !next[id].archivedAt && !leftBehind.has(id)) leftBehind.set(id, next[id].leftSchedules);
  if (apply && leftBehind.size) await reportSchedules(d, leftBehind, next, actions);
  if (apply) {
    for (const { id, successorId } of retired) {
      if (next[id]) Object.assign(next[id], { archivedAt: at, successorId });
    }
    writeJson(statePath(d, 'oversize'), { sessions: next });
    await reportArchives(d, listed, actions);
  }
  return { nudged, archived, handedOff, actions };
}
