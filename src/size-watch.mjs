// The size watch. A session's events.jsonl is loaded whole when the app resumes it, so a history over the resume cap is never
// resumed by Shepherd: it is flagged, and its coordinator (and the session itself while it runs) is asked to hand off. Each
// time it grows by half, they are asked again, because one ask is easily ignored. A session that is not running and has no
// smaller coordinator is never messaged, because the message would reload it: it is handed off (`autoHandoff`), or the owner
// is told. The only session the size watch archives is one it handed off, once its successor is live: never one for sitting
// idle, and never for the Mac's memory. An over-cap history is the app's to load well.
import fs from 'node:fs';
import path from 'node:path';
import { coordinatorOf, handoffSuccessors } from './coordinator.mjs';
import { allSuccessions, liveSuccessorOf } from './handoff.mjs';
import { readTail } from './history.mjs';
import { MAX_HISTORY_BYTES } from './sessions.mjs';
import { mb, plain } from './notice.mjs';
import { coldHandoff } from './cold-handoff.mjs';
import { DELIVER_MS, archiveRow, readJson, sessionsRoot, statePath, writeJson } from './store.mjs';
import { sendTo } from './socket.mjs';

export const OVERSIZE_BYTES = MAX_HISTORY_BYTES;
/** Proactive rotation threshold: nudge running sessions to hand off cleanly before reaching the 500 MB resume cap. */
export const SOFT_ROTATE_BYTES = 300 * 1024 * 1024;
/** A flagged session that keeps running is asked again each time its history reaches this multiple of its size at the last ask. */
export const RENUDGE_GROWTH = 1.5;
/** How far back from the end of a history to look for where the session last pushed and opened a pull request. */
const PUSH_SCAN_BYTES = 64 * 1024 * 1024;

export const readOversize = (d) => readJson(statePath(d, 'oversize'), { sessions: {} }).sessions || {};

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

const send = (d, id, text) => (d.send ? d.send(id, text) : sendTo(d, id, text, DELIVER_MS));
const doArchive = async (d, row, reason, note) => {
  try { return (await (d.archive ? d.archive(row, reason, note) : archiveRow(d, row, reason, note))) === true; } catch { return false; }
};
const failed = (error) => ({ ok: false, error: error.message });

// Flags every over-limit session, asks for a hand-off as one grows, proactively nudges running sessions past SOFT_ROTATE_BYTES,
// and optionally hands off stopped giants with no smaller coordinator (`autoHandoff`).
// apply: false computes the same actions and changes nothing. Each action is { what, id, name, done, why, ... }.
export async function noticeOversizedSessions(listed, d, { apply = true, autoHandoff = false, handoff = null } = {}) {
  const at = new Date(d.now()).toISOString();
  const before = readOversize(d);
  const sizes = localLogSizes(d);
  const listedById = new Map(listed.filter((row) => !row.remote).map((row) => [row.id, row]));
  const next = {};
  for (const [id, bytes] of sizes) {
    if (bytes <= OVERSIZE_BYTES) continue;
    const { unlisted: _unlisted, ...kept } = before[id] ?? {};
    const row = listedById.get(id);
    next[id] = { ...kept, bytes, name: row?.name ?? kept.name ?? savedName(d, id) ?? id, ...(row ? {} : { unlisted: true }) };
  }
  const big = [...listedById.values()].filter((row) => next[row.id]);
  const successors = handoffSuccessors(d);
  // A coordinator that is itself a giant is only messaged while it runs, since a message would reload it.
  // The coordinator now, not the one the app recorded: that one may have handed off and been archived.
  const reachable = (lane) => {
    const found = coordinatorOf(lane, listed.filter((row) => !row.remote), { d, successorOf: successors });
    const row = found && 'id' in found ? listedById.get(found.id) : undefined;
    return row && (row.isRunning || !next[row.id]) ? row : undefined;
  };
  const actions = [];
  for (const row of big) {
    const entry = next[row.id];
    actions.push({ what: 'flag', id: row.id, name: row.name, done: apply, why: `its history is ${mb(entry.bytes)}, over the ${mb(OVERSIZE_BYTES)} resume cap` });
  }

  let nudged = 0;
  let handedOff = 0;
  // Proactive soft rotation for running sessions between SOFT_ROTATE_BYTES and OVERSIZE_BYTES (nudged once while healthy).
  for (const row of listedById.values()) {
    const bytes = sizes.get(row.id) ?? 0;
    if (!row.isRunning || bytes <= SOFT_ROTATE_BYTES || bytes > OVERSIZE_BYTES) continue;
    if (successors(row.id)) continue;
    const prev = before[row.id];
    if (prev?.softNudgedAt) { next[row.id] = { ...prev, bytes, name: row.name, softOnly: true }; continue; }
    const boss = reachable(row);
    const to = [...(boss && boss.id !== row.id ? [boss.id] : []), row.id];
    const text = softRotateNudge(row.name, bytes, row.id);
    if (!apply) {
      actions.push({ what: 'soft-ask', id: row.id, name: row.name, done: false, to, why: `history is ${mb(bytes)}, approaching the ${mb(OVERSIZE_BYTES)} cap: asks ${to.map((id) => id.slice(0, 8)).join(', ')} to rotate` });
      continue;
    }
    const reached = [];
    for (const id of to) if ((await send(d, id, text).catch(failed)).ok) reached.push(id);
    if (!reached.length) continue;
    next[row.id] = { ...(prev ?? {}), bytes, name: row.name, softOnly: true, softNudgedAt: at, softNudgedBytes: bytes, to: reached.join(',') };
    nudged += 1;
    actions.push({ what: 'soft-ask', id: row.id, name: row.name, done: true, to: reached, why: `history is ${mb(bytes)}, approaching the ${mb(OVERSIZE_BYTES)} cap: asked ${reached.map((id) => id.slice(0, 8)).join(', ')} to rotate` });
  }

  const ownerRows = [];
  for (const row of big) {
    const entry = next[row.id];
    if (entry.handedOffAt || successors(row.id)) continue;
    const due = row.isRunning ? entry.nudgedBytes === undefined || entry.bytes >= entry.nudgedBytes * RENUDGE_GROWTH : !entry.nudgedAt;
    if (!due) continue;
    const boss = reachable(row);
    const to = [...(boss && boss.id !== row.id ? [boss.id] : []), ...(row.isRunning ? [row.id] : [])];
    if (!to.length) { ownerRows.push(row); continue; }
    // An entry from before asks were counted had one ask.
    const asked = entry.nudges ?? (entry.nudgedAt ? 1 : 0);
    const text = handoffNudge(row.name, entry.bytes, asked, entry.nudgedBytes, row.id);
    if (!apply) { actions.push({ what: 'ask', id: row.id, name: row.name, done: false, to, why: `asks ${to.map((id) => id.slice(0, 8)).join(', ')} to hand off` }); continue; }
    const reached = [];
    for (const id of to) if ((await send(d, id, text).catch(failed)).ok) reached.push(id);
    if (!reached.length) continue;
    Object.assign(entry, { nudgedAt: at, nudgedBytes: entry.bytes, nudges: asked + 1, to: reached.join(',') });
    nudged += 1;
    actions.push({ what: 'ask', id: row.id, name: row.name, done: true, to: reached, why: `asked ${reached.map((id) => id.slice(0, 8)).join(', ')} to hand off` });
  }

  const fallbackOwnerRows = [];
  const handedOffThisPass = new Set();
  if (ownerRows.length && autoHandoff) {
    const runHandoff = handoff ?? d.handoff ?? ((r, bytes) => coldHandoff(d, r.id, { row: r, name: r.name, bytes, why: 'the size watch', listed, archive: true }));
    for (const row of ownerRows) {
      const entry = next[row.id];
      if (!apply) {
        actions.push({ what: 'handoff', id: row.id, name: row.name, done: false, why: `history is ${mb(entry.bytes)} with no running coordinator: would cold-hand-off to a fresh successor` });
        continue;
      }
      const res = await Promise.resolve().then(() => runHandoff(row, entry.bytes)).catch((e) => ({ ok: false, error: e?.message || String(e) }));
      if (res?.ok && res.successor_id) {
        handedOff += 1;
        handedOffThisPass.add(row.id);
        Object.assign(entry, { handedOffAt: at, successorId: res.successor_id, to: 'handoff', ...(res.archived ? { archivedAt: at } : {}) });
        actions.push({ what: 'handoff', id: row.id, name: row.name, successorId: res.successor_id, done: true, why: `handed off to ${res.name ? `"${plain(res.name, 60)}" ` : ''}(${res.successor_id.slice(0, 8)})${res.archived ? '; predecessor archived' : ''}` });
      } else {
        fallbackOwnerRows.push(row);
      }
    }
  } else {
    fallbackOwnerRows.push(...ownerRows);
  }

  if (fallbackOwnerRows.length) {
    const lines = fallbackOwnerRows.map((row) => `- "${plain(row.name, 60)}" (${mb(next[row.id].bytes)})`);
    const text = `These sessions have histories over ${mb(OVERSIZE_BYTES)} and cannot be nudged without reloading them. They need a hand-off to a fresh successor session (checkpoint, tail, archive); keep images out of chat:\n${lines.join('\n')}`;
    let told = false;
    if (apply) told = (await Promise.resolve().then(() => d.tell(text)).catch(() => ({ ok: false }))).ok === true;
    for (const row of fallbackOwnerRows) {
      actions.push({ what: 'owner', id: row.id, name: row.name, done: told, why: 'no coordinator can take it: the owner is told' });
      next[row.id].to = 'owner';
      if (told) {
        Object.assign(next[row.id], { nudgedAt: at, nudgedBytes: next[row.id].bytes, nudges: (next[row.id].nudges ?? 0) + 1 });
        nudged += 1;
      }
    }
  }

  // Finish retiring idle over-cap sessions whose earlier cold hand-off succeeded to a live successor.
  let archived = 0;
  if (autoHandoff) {
    const liveIds = new Set(listedById.keys());
    const fullSuccessions = allSuccessions(d, [...liveIds], { write: false });
    for (const row of big) {
      const entry = next[row.id];
      if (!entry?.handedOffAt || entry.archivedAt || handedOffThisPass.has(row.id) || row.isRunning || row.state === 'waiting') continue;
      const heirId = liveSuccessorOf(row.id, liveIds, fullSuccessions);
      if (!heirId) continue;
      const heir = listedById.get(heirId);
      const where = whereItLeftOff(row, d);
      const why = `handed off to ${heir?.name ? `"${plain(heir.name, 60)}" ` : ''}(${heirId.slice(0, 8)}); ${mb(entry.bytes)}; ${where}`;
      if (!apply) { actions.push({ what: 'archive', id: row.id, name: row.name, reason: 'oversize-handoff', done: false, why }); continue; }
      if (!(await doArchive(d, row, 'oversize-handoff', why))) continue;
      entry.archivedAt = at;
      archived += 1;
      actions.push({ what: 'archive', id: row.id, name: row.name, reason: 'oversize-handoff', done: true, why });
    }
  }
  if (apply) writeJson(statePath(d, 'oversize'), { sessions: next });
  return { nudged, archived, handedOff, actions };
}
