// The GitHub Copilot app's sessions, operated the way a coordinating session uses the app's client tools: each function is one
// request (or a few) on the app's local socket, answered in the app's shapes. Reads come from rows.mjs and the
// session's own history; what the app announced lives in the state folder.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ShepherdError, SidebarTimeout } from './error.mjs';
import { cliProblem, cliSessionId, leaveMail, mailText } from './cli-mail.mjs';
import { coordinatorOf, handoffSuccessors } from './coordinator.mjs';
import { cloudSendProblem } from './cloud-followup.mjs';
import { canSendNow, checkDelivery, checkpoint, dispatchIds, observeDelivery, saveCheck, sessionActivity, stillIdle } from './delivery.mjs';
import { allSuccessions, claimants, liveRivalClaimants, liveSuccessorOf, mergeSuccessions, refreshSuccessions, releasedTo, succeedsAny } from './handoff.mjs';
import { messagesIn, promptHash, readFrom, readTail, readTailFrom, TAIL_BYTES } from './history.mjs';
import { restoreHistory } from './compress.mjs';
import { prepareSend } from './model-fallback.mjs';
import { kickoffLines, kickoffStamp } from './retire-inventory.mjs';
import { landedGate } from './landed.mjs';
import { SEND_WAIT_MS, addProbe, drainTargets, isDrainProtected, isOversizeSession, logArchive, readJson, readPending, removeProbe, writeJson } from './store.mjs';
import { archive } from './socket.mjs';
import { formatForApp } from './format.mjs';
import { execFileGroup as execFile } from './group-exec.mjs';
import { SLOW_SEND_MS, agentLabel, callingRuntime, callingSession, forwardedSession, recordedSend, replayConflict, sendVia, slowSendNotice } from './sender.mjs';
import { lookupSessionIds, parseLines, rowIds, rowMatchesId, rows, rowsForWakes, rowsWithArchivedMeta, STATUS_TAIL_BYTES, suppliedIds, tailFacts, usableList } from './rows.mjs';

const REQUEST_WAIT_MS = 30000;
const CREATE_WAIT_MS = 300000;
// A repeated create has one question to answer before it can finish. On a busy Mac the app can take longer than a read allows.
const RECOVER_WAIT_MS = 120000;
// Setting the mode of a session that has gone idle makes the app start it again before it answers.
const MODE_WAIT_MS = CREATE_WAIT_MS;
const ARCHIVE_WAIT_MS = 60000;
const ANSWER_WAIT_MS = 15000;
// With --wait and no --timeout, how long the session has to answer once the app has taken the message.
const REPLY_WAIT_MS = 120_000;
export const PREFIX_MIN = 8;
const SESSION_ID = /^[A-Za-z0-9-]+$/;
const FULL_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MESSAGE_LIST_MS = 2500;
const MESSAGE_WINDOWS = [TAIL_BYTES, 16 * 1024 * 1024, 64 * 1024 * 1024];
const MESSAGE_FRESHNESS = 'point-in-time; re-read before reporting current progress';
const COORDINATION_NOTE = 'an outside client cannot be a session\'s coordinator, so the app will not report back: its replies stay in the session, where send --wait and shepherd messages read them';
const STATE_OF = { busy: 'working', idle: 'idle', waiting: 'waiting', stuck: 'stuck' };
export const SESSION_STATES = Object.keys(STATE_OF);

const isRecord = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (typeof v === 'string' && v.length > 0 ? v : null);
const compact = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined));
export const appUrl = (id) => `ghapp://sessions/${id}`;
const reasonOf = (f) => str(f.error) ?? str(f.message) ?? str(f.reason) ?? str(f.detail) ?? String(f.type);

// One request and its answer: the frame `settle` calls ok, or the reason it was refused, or that the app did not answer in time.
// settle returns 'ok', 'fail', 'wait' (keep waiting) or 'ignore' (not this request's answer).
export async function ask(d, frame, settle, waitMs) {
  const requestId = str(frame.request_id) ?? randomUUID();
  const verdict = (reply) => {
    if (reply.type === 'socket_error') return 'fail';
    if (reply.type === 'error') return reply.request_id && reply.request_id !== requestId ? 'ignore' : 'fail';
    return settle(reply, requestId);
  };
  const got = await d.exchange([{ ...frame, request_id: requestId }], { keep: (r) => verdict(r) !== 'ignore', done: (r) => /^(ok|fail)$/.test(verdict(r)), waitMs });
  const last = got.at(-1);
  if (last && verdict(last) === 'ok') return { ok: true, frame: last, error: null };
  return { ok: false, frame: last ?? null, error: last && verdict(last) === 'fail' ? reasonOf(last) : 'the app did not answer in time' };
}

// A session by its Copilot session id, project-session id, workspace id or alias, or a unique start of any of them of at least PREFIX_MIN characters.
export function findSession(listed, value) {
  const wanted = str(value)?.trim() ?? '';
  if (!wanted) throw new ShepherdError({ code: 'no-session', problem: 'no session id was given', fix: 'name a session: its id, or the first 8 characters of it, from shepherd sessions' });
  const lower = wanted.toLowerCase();
  const exact = listed.find((r) => r.id === wanted)
    ?? listed.find((r) => r.projectSessionId === wanted)
    ?? listed.find((r) => r.workspaceId === wanted)
    ?? listed.find((r) => Array.isArray(r.aliases) && r.aliases.includes(wanted))
    ?? listed.find((r) => r.id?.toLowerCase() === lower)
    ?? listed.find((r) => r.projectSessionId?.toLowerCase() === lower)
    ?? listed.find((r) => r.workspaceId?.toLowerCase() === lower)
    ?? listed.find((r) => Array.isArray(r.aliases) && r.aliases.some((a) => a.toLowerCase() === lower));
  if (exact) return exact;
  if (wanted.length < PREFIX_MIN) throw new ShepherdError({ code: 'short-id', problem: `'${wanted}' is not a whole session id, and a start of one needs ${PREFIX_MIN} or more characters`, fix: 'give the whole id, or the first 8 characters, from shepherd sessions' });
  const matches = listed.filter((r) => rowMatchesId(r, wanted, { prefixMin: PREFIX_MIN }));
  if (matches.length === 1) return matches[0];
  if (matches.length) throw new ShepherdError({ code: 'ambiguous-session', problem: `'${wanted}' matches ${matches.length} sessions`, fix: 'give more of the id, from shepherd sessions' });
  throw new ShepherdError({ code: 'no-session', problem: `no session '${wanted}' in the Copilot app`, fix: 'list the sessions with shepherd sessions' });
}

export function knownSessionError(wanted, match) {
  const label = match.name ? `"${match.name}" (${match.sessionId})` : match.sessionId;
  const sameAsCopilot = Boolean(match.sessionId) && match.sessionId.toLowerCase() === wanted.toLowerCase();
  if (!sameAsCopilot && match.matchedBy !== 'session') {
    if (match.archived) {
      return new ShepherdError({
        code: 'no-session',
        problem: `no live session '${wanted}'; it is the project-session id of archived session ${label}`,
        fix: `restore ${label} in the Copilot app, or list live sessions with shepherd sessions`,
      });
    }
    return new ShepherdError({
      code: 'no-session',
      problem: `no live session '${wanted}'; it is the project-session id of session ${label}`,
      fix: `retry with Copilot session id ${match.sessionId}, or list live sessions with shepherd sessions`,
    });
  }
  if (match.archived) {
    return new ShepherdError({
      code: 'no-session',
      problem: `session ${label} is archived`,
      fix: `restore ${label} in the Copilot app, or list live sessions with shepherd sessions`,
    });
  }
  return new ShepherdError({ code: 'no-session', problem: `no session '${wanted}' in the Copilot app`, fix: 'list the sessions with shepherd sessions' });
}

function matchRows(candidates, wanted, { exactOnly = false } = {}) {
  if (!Array.isArray(candidates) || !candidates.length || !wanted) return { status: 'none' };
  const lower = wanted.toLowerCase();
  const exact = candidates.find((r) => r.id === wanted)
    ?? candidates.find((r) => r.projectSessionId === wanted)
    ?? candidates.find((r) => r.workspaceId === wanted)
    ?? candidates.find((r) => Array.isArray(r.aliases) && r.aliases.includes(wanted))
    ?? candidates.find((r) => rowIds(r).some((id) => id.toLowerCase() === lower));
  if (exact) return { status: 'hit', row: exact };
  if (exactOnly || wanted.length < PREFIX_MIN) return { status: 'none' };
  const matches = candidates.filter((r) => rowMatchesId(r, wanted, { prefixMin: PREFIX_MIN }));
  if (matches.length === 1) return { status: 'hit', row: matches[0] };
  if (matches.length > 1) return { status: 'ambiguous', count: matches.length };
  return { status: 'none' };
}

function archivedMatchKind(row, wanted) {
  const lower = wanted.toLowerCase();
  const idLower = row.id.toLowerCase();
  return idLower === lower || (wanted.length >= PREFIX_MIN && idLower.startsWith(lower)) ? 'session' : 'project-session';
}

function expandDrainTargets(targets, listed) {
  if (!targets?.size || !Array.isArray(listed)) return targets;
  const expanded = new Set(targets);
  for (const row of listed) {
    if (rowIds(row).some((x) => targets.has(x))) expanded.add(row.id);
  }
  return expanded;
}

function followChain(from, listed, successions) {
  const end = liveSuccessorOf(from, listed.map((r) => r.id), successions);
  const row = end ? listed.find((r) => r.id === end) : undefined;
  if (!row) return null;
  let rivals = 0;
  for (let at = from, seen = new Set(); at && !seen.has(at); at = claimants(at, successions)[0]?.id) {
    seen.add(at);
    rivals = Math.max(rivals, claimants(at, successions).length);
  }
  const short = (id) => id.slice(0, 8);
  const note = `${short(from)} has been handed off: delivered to its successor ${row.name} (${short(row.id)})${rivals > 1 ? `, the newest of ${rivals} sessions that claim to succeed it` : ''}`;
  return { row, from, note };
}

// followChain from a session that is still listed, stopping at the first listed hop that has not let go of its job: one under
// the resume cap whose own history shows it still at work beside its claimant (releasedTo). Null when `from` itself keeps it.
function followHandedOff(d, from, listed, successions) {
  const live = new Set(listed.map((r) => r.id));
  let at = from;
  for (const seen = new Set([from]); ;) {
    const next = claimants(at, successions)[0]?.id;
    if (!next || seen.has(next)) break;
    if (live.has(at) && !isOversizeSession(d, at) && !releasedTo(d, at, next, successions)) {
      if (at === from) return null;
      const row = listed.find((r) => r.id === at);
      return { row, from, note: `${from.slice(0, 8)} has been handed off: delivered to its successor ${row.name} (${at.slice(0, 8)})` };
    }
    seen.add(next);
    at = next;
  }
  return followChain(from, listed, successions);
}

// A session by id like findSession, and when a hand-off chain leads from it to a listed successor:
// - when the named id is no longer listed (archived or gone), follows the chain to the live successor;
// - when the named id is still listed but is an oversize session or an issue-drain target with a verified live successor,
//   follows the live successor immediately so wakes and messages do not reload the oversize predecessor while it is being retired.
// A prefix of 8 or more characters names the predecessor too. Anything else, including two different predecessors for one prefix,
// fails as findSession does (naming the matching archived session when one is known in `archived`).
export function followSession(d, listed, value, { archived = [], write = true } = {}) {
  const liveIds = listed.map((r) => r.id);
  try {
    const direct = findSession(listed, value);
    const targets = expandDrainTargets(d?.drainTargets ? d.drainTargets() : drainTargets(), listed);
    let shouldFollow = isOversizeSession(d, direct.id);
    if (!shouldFollow && targets.size) {
      let known = allSuccessions(d);
      shouldFollow = succeedsAny(direct.id, targets, known);
      if (!shouldFollow && typeof d?.historyPath === 'function') {
        try {
          known = mergeSuccessions(known, refreshSuccessions(d, [direct.id], { write: false }));
          shouldFollow = succeedsAny(direct.id, targets, known);
        } catch { /* ignore unreadable history */ }
      }
    }
    if (shouldFollow) {
      const redirected = followHandedOff(d, direct.id, listed, allSuccessions(d, liveIds, { write }));
      if (redirected) return redirected;
    }
    return { row: direct };
  } catch (error) {
    if (error?.code !== 'no-session' && error?.code !== 'short-id') throw error;
    const raw = str(value)?.trim() ?? '';
    const wanted = raw.toLowerCase();
    const archivedHit = matchRows(archived, raw, { exactOnly: error.code === 'short-id' });
    if (archivedHit.status === 'ambiguous') {
      throw new ShepherdError({ code: 'ambiguous-session', problem: `'${raw}' matches ${archivedHit.count} sessions`, fix: 'give more of the id, from shepherd sessions' });
    }
    if (error.code === 'short-id' && archivedHit.status !== 'hit') throw error;
    let successions = {};
    try {
      successions = allSuccessions(d, liveIds, { write });
    } catch {
      if (archivedHit.status === 'hit') {
        throw Object.assign(knownSessionError(raw, { sessionId: archivedHit.row.id, name: archivedHit.row.name, archived: true, matchedBy: archivedMatchKind(archivedHit.row, raw) }), { inApp: true });
      }
      throw error;
    }
    if (archivedHit.status === 'hit') {
      for (const candidate of rowIds(archivedHit.row)) {
        const redirected = followChain(candidate, listed, successions);
        if (redirected) return redirected;
      }
    }
    if (wanted.length >= PREFIX_MIN) {
      const named = new Set(Object.values(successions).map((e) => e.predecessor).filter((p) => typeof p === 'string' && p.toLowerCase().startsWith(wanted)));
      if (named.size === 1) {
        const [from] = named;
        const redirected = followChain(from, listed, successions);
        if (redirected) return redirected;
      }
    }
    if (archivedHit.status === 'hit') {
      throw Object.assign(knownSessionError(raw, { sessionId: archivedHit.row.id, name: archivedHit.row.name, archived: true, matchedBy: archivedMatchKind(archivedHit.row, raw) }), { inApp: true });
    }
    throw error;
  }
}

const normalizeRole = (value) => String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

// Generation number when a session title is the exact role (1) or a numbered successor (`Role (2)`, `Role 2`, `Role #2`, `Role v2`).
function roleGeneration(normalizedName, normalizedRole) {
  if (normalizedName === normalizedRole) return 1;
  if (!normalizedName.startsWith(normalizedRole)) return null;
  const rest = normalizedName.slice(normalizedRole.length);
  const match = /^(?:\s*\((\d+)\)|\s+#?(\d+)|\s+v(\d+))$/.exec(rest);
  if (!match) return null;
  const n = Number(match[1] ?? match[2] ?? match[3]);
  return Number.isInteger(n) && n >= 1 ? n : null;
}

// Delimited hand-off title: `Role — successor`, `Role - handoff`, `Role: 2`.
function isDelimitedRoleMatch(normalizedName, normalizedRole) {
  if (!normalizedName.startsWith(normalizedRole)) return false;
  const rest = normalizedName.slice(normalizedRole.length);
  return /^\s*[-—–:]\s+.+$/.test(rest);
}

// Resolves a stable role name (for example "widget issue drain") to a live, non-archived session in `listed`.
// Matches case-insensitively on exact title or numbered hand-off titles (`Role (2)`, `Role 2`, `Role #2`, `Role v2`),
// follows `Succeeds:` hand-off chains to their live end, and falls back to delimited suffix titles (`Role — ...`, `Role - ...`,
// `Role: ...`) when no exact or numbered match exists. Returns `{ ok: true, row, from?, note? }` or `{ ok: false, code, reason }`.
export function resolveRoleSession(d, listed, role, { write = false } = {}) {
  const rawRole = str(role)?.trim() ?? '';
  const wanted = normalizeRole(rawRole);
  if (!wanted) return { ok: false, code: 'no-role', reason: 'no role name was given' };
  const all = Array.isArray(listed) ? listed : [];
  const live = all.filter((r) => !r.archived);
  const liveIds = live.map((r) => r.id);
  const byId = new Map(live.map((r) => [r.id, r]));
  let successions = {};
  if (d) {
    try { successions = allSuccessions(d, liveIds, { write }); } catch { successions = {}; }
  }

  const liveSet = new Set(liveIds);
  const ambiguousSuccessorOf = (startId) => {
    let cur = startId;
    const seen = new Set([cur]);
    while (true) {
      const next = claimants(cur, successions).filter((c) => liveSet.has(c.id) || liveRivalClaimants(cur, '', liveSet, successions).includes(c.id));
      const liveBranches = [...new Set(next.map((c) => c.id))];
      if (liveBranches.length > 1) return { from: cur, claimants: liveBranches };
      if (liveBranches.length === 0 || seen.has(liveBranches[0])) return null;
      seen.add(liveBranches[0]);
      cur = liveBranches[0];
    }
  };

  const followCandidates = (candidates) => {
    const resolved = new Map();
    for (const candidate of candidates) {
      const conflict = ambiguousSuccessorOf(candidate.id);
      if (conflict) {
        const names = conflict.claimants.map((id) => {
          const r = byId.get(id);
          return r ? `"${r.name}" (${id.slice(0, 8)})` : id.slice(0, 8);
        }).join(', ');
        return { ambiguous: `role "${rawRole}" is ambiguous: predecessor ${conflict.from.slice(0, 8)} has ${conflict.claimants.length} rival live successors (${names})` };
      }
      const end = liveSuccessorOf(candidate.id, liveIds, successions);
      if (end && byId.has(end)) {
        const target = byId.get(end);
        const chain = followChain(candidate.id, live, successions);
        const existing = resolved.get(target.id);
        const gen = roleGeneration(normalizeRole(target.name), wanted) ?? roleGeneration(normalizeRole(candidate.name), wanted) ?? 1;
        if (!existing || gen > existing.gen) {
          resolved.set(target.id, { row: target, from: candidate.id, note: chain?.note, gen, followed: true });
        }
      } else if (!candidate.archived && byId.has(candidate.id)) {
        const gen = roleGeneration(normalizeRole(candidate.name), wanted) ?? 1;
        const existing = resolved.get(candidate.id);
        if (!existing || (!existing.followed && gen > existing.gen)) {
          resolved.set(candidate.id, { row: candidate, gen, followed: false });
        }
      }
    }
    const ids = new Set(resolved.keys());
    return {
      survivors: [...resolved.values()].filter((entry) => {
        for (const otherId of ids) {
          if (otherId === entry.row.id) continue;
          if (succeedsAny(otherId, new Set([entry.row.id]), successions)) return false;
        }
        return true;
      }),
    };
  };

  const family = all.filter((r) => roleGeneration(normalizeRole(r.name), wanted) !== null);
  const familyResult = followCandidates(family);
  if (familyResult.ambiguous) return { ok: false, code: 'ambiguous-role', reason: familyResult.ambiguous };
  const familySurvivors = familyResult.survivors;
  if (familySurvivors.length === 1) {
    const hit = familySurvivors[0];
    return { ok: true, row: hit.row, ...(hit.from ? { from: hit.from, note: hit.note } : {}) };
  }
  if (familySurvivors.length > 1) {
    const maxGen = Math.max(...familySurvivors.map((s) => s.gen));
    const top = familySurvivors.filter((s) => s.gen === maxGen);
    if (top.length === 1) {
      const hit = top[0];
      return { ok: true, row: hit.row, ...(hit.from ? { from: hit.from, note: hit.note } : {}) };
    }
    const names = top.map((s) => `"${s.row.name}" (${s.row.id.slice(0, 8)})`).join(', ');
    return { ok: false, code: 'ambiguous-role', reason: `role "${rawRole}" is ambiguous: matches ${top.length} live sessions (${names})` };
  }

  const delimited = all.filter((r) => isDelimitedRoleMatch(normalizeRole(r.name), wanted));
  const delimitedResult = followCandidates(delimited);
  if (delimitedResult.ambiguous) return { ok: false, code: 'ambiguous-role', reason: delimitedResult.ambiguous };
  const delimitedSurvivors = delimitedResult.survivors;
  if (delimitedSurvivors.length === 1) {
    const hit = delimitedSurvivors[0];
    return { ok: true, row: hit.row, ...(hit.from ? { from: hit.from, note: hit.note } : {}) };
  }
  if (delimitedSurvivors.length > 1) {
    const names = delimitedSurvivors.map((s) => `"${s.row.name}" (${s.row.id.slice(0, 8)})`).join(', ');
    return { ok: false, code: 'ambiguous-role', reason: `role "${rawRole}" is ambiguous: matches ${delimitedSurvivors.length} live sessions (${names})` };
  }

  const archivedMatch = all.find((r) => r.archived && (roleGeneration(normalizeRole(r.name), wanted) !== null || isDelimitedRoleMatch(normalizeRole(r.name), wanted)));
  if (archivedMatch) {
    return { ok: false, code: 'archived-role', reason: `role "${rawRole}" matched archived session "${archivedMatch.name}" (${archivedMatch.id.slice(0, 8)}) with no live successor` };
  }
  return { ok: false, code: 'no-role', reason: `no live session matches role "${rawRole}"` };
}

// Resolves a session id (Copilot session id, project-session id, workspace id, alias, or 8+ char prefix) against the live
// sidebar, falling back to archived sidebar metadata and data.db (workspaces + workspace_session_aliases) so aliases reach live
// sessions, archived project-session ids follow hand-off chains when `follow` is true, and not-found errors name matching sessions.
export async function resolveSession(d, value, { follow = true } = {}) {
  return resolveListed(d, value, await rowsWithArchivedMeta(d), follow);
}

export async function resolveListed(d, value, { live: listed, archived }, follow = true) {
  try {
    if (follow) return { ...followSession(d, listed, value, { archived }), listed };
    return { row: findSession(listed, value), listed };
  } catch (error) {
    if (error?.code !== 'no-session' && error?.code !== 'short-id') throw error;
    const raw = str(value)?.trim() ?? '';
    const exactOnly = error.code === 'short-id';
    const archivedHit = !follow ? matchRows(archived, raw, { exactOnly }) : { status: 'none' };
    if (archivedHit.status === 'ambiguous') {
      throw new ShepherdError({ code: 'ambiguous-session', problem: `'${raw}' matches ${archivedHit.count} sessions`, fix: 'give more of the id, from shepherd sessions' });
    }
    const dbMatches = await lookupSessionIds(d, raw, { prefixMin: PREFIX_MIN, exactOnly });
    if (dbMatches.length) {
      const liveHits = [];
      const seenLive = new Set();
      for (const m of dbMatches) {
        const hit = listed.find((r) => r.id === m.sessionId || (m.projectSessionId && rowMatchesId(r, m.projectSessionId, { exactOnly: true })));
        if (hit && !seenLive.has(hit.id)) { seenLive.add(hit.id); liveHits.push(hit); }
      }
      if (liveHits.length === 1) {
        if (follow) return { ...followSession(d, listed, liveHits[0].id, { archived }), listed };
        return { row: liveHits[0], listed };
      }
      if (liveHits.length > 1) {
        throw new ShepherdError({ code: 'ambiguous-session', problem: `'${raw}' matches ${liveHits.length} sessions`, fix: 'give more of the id, from shepherd sessions' });
      }
      if (follow) {
        let successions = {};
        try { successions = allSuccessions(d, listed.map((r) => r.id), { write: true }); } catch { successions = {}; }
        const followedHits = [];
        const seenFollowed = new Set();
        for (const m of dbMatches) {
          for (const candidate of [m.sessionId, m.projectSessionId, m.aliasId].filter(Boolean)) {
            const redirected = followChain(candidate, listed, successions);
            if (redirected && !seenFollowed.has(redirected.row.id)) { seenFollowed.add(redirected.row.id); followedHits.push(redirected); }
          }
        }
        if (followedHits.length === 1) return { ...followedHits[0], listed };
        if (followedHits.length > 1) {
          throw new ShepherdError({ code: 'ambiguous-session', problem: `'${raw}' matches ${followedHits.length} sessions`, fix: 'give more of the id, from shepherd sessions' });
        }
      }
      if (dbMatches.length === 1) throw Object.assign(knownSessionError(raw, dbMatches[0]), { inApp: true });
      throw new ShepherdError({ code: 'ambiguous-session', problem: `'${raw}' matches ${dbMatches.length} sessions`, fix: 'give more of the id, from shepherd sessions' });
    }
    if (archivedHit.status === 'hit') {
      throw Object.assign(knownSessionError(raw, { sessionId: archivedHit.row.id, name: archivedHit.row.name, archived: true, matchedBy: archivedMatchKind(archivedHit.row, raw) }), { inApp: true });
    }
    throw error;
  }
}

const resolve = async (d, value) => (await resolveSession(d, value)).row;
const resolved = (d, value) => resolveSession(d, value);
const followed = (found) => (found.from ? { followed_from: found.from, note: found.note } : {});

// Who coordinates a session now, beside the app's own field (see coordinator.mjs).
function coordination(row, listed, d, successors) {
  const found = coordinatorOf(row, listed, { d, successorOf: successors });
  if (!found) return {};
  if ('gone' in found) return { coordinator_gone: true };
  return { coordinator_session_id: found.id, coordinator_name: found.name, ...(found.via === 'app' ? {} : { coordinator_found_by: found.via }) };
}

function item(row, listed, d, successors) {
  return compact({
    type: row.kind === 'chat' ? 'chat' : 'session', id: row.id, workspace_id: row.workspaceId, project_session_id: row.projectSessionId, app_url: appUrl(row.id), name: row.name, project_id: row.projectId, project_name: row.project, project_repo: row.projectRepo,
    branch: row.branch, path: row.path, created_at: row.createdAt, updated_at: row.updatedAt, creator_session_id: row.creatorSessionId,
    coordinating_creator_session_id: row.coordinatingCreatorSessionId, ...coordination(row, listed, d, successors), parent_session_id: row.parentSessionId, is_running: row.isRunning, ...(row.remote ? { remote: true } : {}),
  });
}

// What an answer needs from a session blocked on something: the request's id and what it asks, or why the id is unknown.
function awaitingInput(row, pending) {
  const request = pending[row.id];
  if (row.awaiting === 'permission') return { kind: 'permission', request_id: row.prompt?.requestId ?? null, what: row.prompt?.what, note: 'answer it in the app; the app\'s own tools do not answer permissions either' };
  if (row.awaiting === 'input' || row.awaiting === 'plan') {
    const kind = row.awaiting === 'plan' ? 'plan' : 'user_input';
    if (request && (request.kind === 'plan') === (kind === 'plan')) {
      return compact({ kind, request_id: request.requestId, question: request.question, choices: request.choices, allow_freeform: request.allowFreeform, summary: request.summary, actions: request.actions });
    }
    return { kind, request_id: null, note: 'it was asked while no tracker was connected to the app, which announces a question only once; the person can answer it in the app' };
  }
  return undefined;
}

function status(row, listed, pending, d, successors) {
  const input = awaitingInput(row, pending);
  return compact({
    ...item(row, listed, d, successors), was_interrupted: row.wasInterrupted || null,
    activity: compact({ status: row.state === 'working' ? 'busy' : row.state, why: row.detail, last_activity: row.lastActivity }),
    awaiting_user_input: row.awaiting === 'input', awaiting_plan_approval: row.awaiting === 'plan', awaiting_permission: row.awaiting === 'permission',
    awaiting_input: input,
  });
}

// ---------- reading ----------

// Every session in the sidebar with its status, counts by state; `state` keeps only the sessions in that state.
export async function sessions(d, { state } = {}) {
  const listed = await rows(d, d.now(), { saved: true });
  const pending = readPending(d);
  const successors = handoffSuccessors(d);
  const count = (keep) => listed.filter(keep).length;
  const want = state ? STATE_OF[state] : undefined;
  return {
    summary: {
      total: listed.length, running: count((r) => r.isRunning), busy: count((r) => r.state === 'working'), blocked: count((r) => r.state === 'waiting'), stuck: count((r) => r.state === 'stuck'),
      awaiting_user_input: count((r) => r.awaiting === 'input'), awaiting_plan_approval: count((r) => r.awaiting === 'plan'),
    },
    sessions: listed.filter((r) => !want || r.state === want).map((r) => status(r, listed, pending, d, successors)),
  };
}

export async function session(d, id) {
  const found = await resolved(d, id);
  return { ...status(found.row, found.listed, readPending(d), d, handoffSuccessors(d)), ...followed(found) };
}

// Reserve half the window for replies so incoming peer traffic cannot hide the session's own answers.
// Reads widen to 64 MiB; beginningReached says whether the whole history was searched.
export function readMessages(d, id, count = 6) {
  return messageWindow(d, id, count);
}

function messageWindow(d, id, count, fd) {
  const requested = Number.isSafeInteger(Number(count)) ? Math.max(1, Number(count)) : 6;
  const repliesWanted = Math.ceil(requested / 2);
  const base = { messages: [], observedAt: new Date(d.now()).toISOString(), source: 'local_event_log', selection: 'recent-with-replies', requestedCount: requested, returnedCount: 0, logBytes: 0, scannedBytes: 0, beginningReached: false, skippedEvents: 0, missing: false };
  const file = d.historyPath(id);
  let size;
  try { size = (fd === undefined ? fs.statSync(file) : fs.fstatSync(fd)).size; } catch { return { ...base, missing: true }; }
  let all = [], scanned = 0, skipped = 0;
  for (const bytes of MESSAGE_WINDOWS) {
    const events = [];
    skipped = 0;
    const lines = fd === undefined ? readTail(file, bytes) : readTailFrom(fd, size, bytes, { strict: true });
    for (const line of lines) {
      if (!line) continue;
      try {
        const event = JSON.parse(line);
        if (isRecord(event)) events.push(event);
        else skipped += 1;
      } catch { skipped += 1; }
    }
    all = messagesIn(events);
    scanned = Math.min(bytes, size);
    if ((all.length >= requested && all.filter((m) => m.role === 'assistant').length >= repliesWanted) || scanned >= size) break;
  }
  const selected = new Set(all.filter((m) => m.role === 'assistant').slice(-repliesWanted));
  for (let i = all.length - 1; i >= 0 && selected.size < requested; i--) selected.add(all[i]);
  const messages = all.filter((m) => selected.has(m));
  return { ...base, messages, returnedCount: messages.length, logBytes: size, scannedBytes: scanned, beginningReached: scanned >= size, replySearchLimited: scanned < size && all.filter((m) => m.role === 'assistant').length < repliesWanted, skippedEvents: skipped };
}

// Pin both identities before the listing. An append is fine, a new session directory or log is not.
function localHistory(d, value) {
  const id = str(value)?.trim().toLowerCase();
  return FULL_SESSION_ID.test(id) ? openSessionLog(d, id) : null;
}

function openSessionLog(d, id) {
  if (!SESSION_ID.test(id) || typeof d.historyPath !== 'function') return null;
  const file = d.historyPath(id);
  const dir = path.dirname(file);
  let directory, fd;
  const close = () => {
    if (fd !== undefined) fs.closeSync(fd);
    if (directory !== undefined) fs.closeSync(directory);
  };
  try {
    const stat = (name) => fs.lstatSync(name, { bigint: true });
    const folder = stat(dir);
    if (!folder.isDirectory()) return null;
    const log = stat(file);
    if (!log.isFile() || log.nlink !== 1n) return null;
    const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
    directory = fs.openSync(dir, flags | fs.constants.O_DIRECTORY);
    fd = fs.openSync(file, flags);
    const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
    const matches = () => {
      if (!same(folder, stat(dir))) return false;
      const now = stat(file);
      return now.isFile() && now.nlink === 1n && same(log, now);
    };
    if (same(folder, fs.fstatSync(directory, { bigint: true })) && same(log, fs.fstatSync(fd, { bigint: true })) && matches()) return { id, fd, matches, close };
  } catch (error) {
    if (error.code !== 'ENOENT') d.log?.(`could not open local history (${error.code ?? error.message})`);
  }
  close();
  return null;
}

export function hasMessageFallback(d, id) {
  const log = localHistory(d, id);
  log?.close();
  return Boolean(log);
}

export async function messages(d, id, count = 6) {
  const log = localHistory(d, id);
  let listing;
  try {
    listing = await rowsWithArchivedMeta(log ? {
      ...d,
      exchange: (frames, opts) => d.exchange(frames, { ...opts, waitMs: MESSAGE_LIST_MS, deadline: performance.now() + MESSAGE_LIST_MS }),
    } : d);
  } catch (error) {
    if (!log || !(error instanceof ShepherdError) || error.code !== 'sidebar-unlisted') throw error;
    let history;
    try {
      if (log.matches()) history = messageWindow(d, log.id, count, log.fd);
      if (!log.matches()) history = null;
    } catch (readError) {
      d.log?.(`could not read local history (${readError.code ?? readError.message})`);
      throw error;
    }
    if (!history || history.missing) throw error;
    return {
      session_id: log.id, unlisted: true,
      note: 'The app\'s session list was unavailable. Showing local history only. Shepherd could not check for a successor.',
      ...history, coverage: history.skippedEvents ? 'incomplete' : 'local-only', freshness: MESSAGE_FRESHNESS,
    };
  } finally { log?.close(); }
  const found = await resolveListed(d, id, listing);
  const row = found.row;
  const history = readMessages(d, row.id, count);
  return {
    ...followed(found),
    session_id: row.id, name: row.name, state: row.state, last_activity: row.lastActivity, ...history,
    coverage: history.missing ? 'missing' : history.skippedEvents ? 'incomplete' : row.remote ? 'local-only' : 'local',
    freshness: MESSAGE_FRESHNESS,
  };
}

// ---------- writing ----------

// Puts a message into a session, as its message box does, and waits for the app to accept it (a session that is not loaded loads
// first). A message the app began to deliver and did not confirm in time is not called lost: the caller reads the session first.
export async function deliver(d, id, message, mode, request_id) {
  await restoreHistory(d, id).catch(() => undefined);
  const error = await prepareSend(d, id);
  if (error) return { ok: false, frame: null, delivery_state: 'not_sent', error };
  let interim = false;
  const started = d.now();
  const waitMs = d.sendWaitMs ?? SEND_WAIT_MS;
  const slow = d.notice && setTimeout(() => d.notice(slowSendNotice()), SLOW_SEND_MS);
  const sent = await ask(d, { type: 'send_message', session_id: id, prompt: message, delivery_mode: mode, request_id }, (reply, requestId) => {
    if (reply.session_id && reply.session_id !== id) return 'ignore';
    if (/^session_message_(sent|queued)$/.test(String(reply.type)) && reply.request_id === requestId) return 'ok';
    if (reply.type === 'session_dispatch_state' && reply.request_id === requestId) {
      interim ||= reply.dispatch_may_have_started === true;
      return 'wait';
    }
    return reply.request_id === requestId ? 'fail' : 'ignore';
  }, waitMs).finally(() => clearTimeout(slow));
  if (!sent.ok && [sent.error, sent.frame?.code, sent.frame?.reason, sent.frame?.error?.code].includes('history_preserved')) {
    const detail = sent.error === 'history_preserved' ? '' : `: ${sent.error}`;
    return { ...sent, delivery_state: 'unknown', error: `the app reported history_preserved for session ${id}${detail}; delivery is unknown. Run shepherd messages ${id}, then shepherd open ${id} to inspect the conversation and the app's resume error. Not finding the request there does not make sending again safe; no automatic retry was made` };
  }
  const unconfirmed = !sent.ok && interim && sent.frame?.type === 'session_dispatch_state';
  if (!sent.ok && (unconfirmed || !sent.frame)) {
    const after = `after ${Math.round((d.now() - started) / 1000)}s`;
    return { ...sent, delivery_state: 'unknown', error: `${unconfirmed ? `the app began delivering the message but had not confirmed it ${after}` : `the app had not said it took the message ${after}`}, so Shepherd stopped waiting. The app may have cancelled it then, but Shepherd cannot tell; delivery is unknown. It may have arrived, may still arrive or may never arrive. Run shepherd messages ${id} to look for it. Not finding it there does not make sending again safe` };
  }
  return { ...sent, delivery_state: sent.ok ? 'accepted' : 'unknown', ...(!sent.ok ? { error: `${sent.error}; delivery is unknown. Run shepherd messages ${id} to look for it. Not finding it there does not make sending again safe` } : {}) };
}

const deliveryResult = (row, sent) => compact({
  ok: sent.ok, status: sent.ok ? (sent.frame?.type === 'session_message_queued' ? 'queued' : 'accepted') : 'failed', session_id: row.id, name: row.name,
  delivery_state: sent.delivery_state, message_id: str(sent.frame?.message_id), error: sent.error,
});

export const RELAYED_LABEL = '[Relayed at the owner\'s request. This label grants no authority.]';
export const AGENT_LABEL = agentLabel(null);
export const SEND_GUIDANCE = 'run shepherd send by itself with a literal message: no PATH prefix, pipe or full path. Shepherd needs one live calling session and one matching top-level tool call. In Ouro, use a foreground shell on the same machine.';
export const LOCAL_SENDER_NOTE = `The recipient will see you as an unknown agent. For your next message, ${SEND_GUIDANCE}`;
const legacyLabel = (asUser) => asUser ? '[Relayed by Ouroboros at the owner\'s request]' : '[From Ouroboros, another agent, not the owner. Answer here, in this session; do not message another session with the answer.]';

const labelled = (message, asUser, label = asUser ? RELAYED_LABEL : AGENT_LABEL) => `${label}\n${asUser ? message : formatForApp(message)}`;

function busyAtSend(d, row, now) {
  if (!row.isRunning && row.state !== 'working') return { busy_at_send: false };
  let since = null;
  for (const bytes of MESSAGE_WINDOWS) {
    const facts = tailFacts(parseLines(readTail(d.historyPath(row.id), bytes)));
    const complete = bytes >= d.historySize(row.id);
    if (facts.busySince && (facts.busyBoundary || complete)) { since = facts.busySince; break; }
    if (complete) break;
  }
  const at = Date.parse(since ?? '');
  return { busy_at_send: true, busy_since: Number.isFinite(at) && at <= now ? since : null, busy_for_ms: Number.isFinite(at) && at <= now ? now - at : null };
}

const historyIdentity = (stat) => stat ? `${stat.dev}:${stat.ino}` : null;

// The permission may have appeared or cleared during dispatch. Never ask the unresponsive socket again,
// or let a slow, partial or changing history obscure the original timeout.
async function permissionAfterTimeout(d, id, cursor) {
  const read = async () => {
    const file = d.historyPath(id);
    const handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
    try {
      const before = await handle.stat();
      if (!before.isFile() || !before.size || (cursor?.identity && (cursor.identity !== historyIdentity(before) || before.size < cursor.offset))) return false;
      const length = Math.min(before.size, STATUS_TAIL_BYTES);
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, before.size - length);
      const after = await fs.promises.lstat(file);
      if (bytesRead !== length || historyIdentity(before) !== historyIdentity(after) || before.size !== after.size || before.mtimeMs !== after.mtimeMs) return false;
      const lines = buffer.toString('utf8').split('\n');
      if (length < before.size) lines.shift();
      const events = parseLines(lines);
      if (events.length !== lines.filter(Boolean).length) return false;
      if (events.some((e) => !e.agentId && e.type === 'session.start' && e.data?.sessionId && e.data.sessionId !== id)) return false;
      return tailFacts(events).awaiting === 'permission';
    } finally { await handle.close(); }
  };
  let timer;
  try {
    return await Promise.race([read(), new Promise((resolve) => { timer = setTimeout(() => resolve(false), 250); })]);
  } catch (error) {
    if (error.code !== 'ENOENT') d.log?.(`could not check permission after send timeout (${error.code ?? 'history unavailable'})`);
    return false;
  } finally { clearTimeout(timer); }
}

// Feeds a session's history to find the answer to `prompt`: the closing words of the run that took it, which is a turn that called no
// further tools, or its task_complete summary. The app gives a run one interactionId, on the prompt too, also when the prompt joined a
// run under way; so an earlier run's answer never counts, and neither does a progress note.
function answerReader(prompt, result, requireId) {
  let run, turn = null, answer = null, correlated = false, ambiguous = false;
  return (events) => {
    for (const { type, timestamp, agentId, data } of events) {
      if (agentId !== undefined || !isRecord(data)) continue;
      if (type === 'user.message' && !correlated && str(data.content)?.trim() === prompt.trim()) {
        const ids = dispatchIds(data, result);
        if (ids === 'conflict') continue;
        correlated = ids === 'matched';
        if (!correlated && requireId) {
          ambiguous = true;
          continue;
        }
        if (run !== undefined && !correlated) {
          if (!run || run !== data.interactionId) ambiguous = true;
          continue;
        }
        run = data.interactionId ?? null;
        turn = answer = null;
        continue;
      }
      if (run === undefined || answer) continue;
      if (run !== null && data.interactionId && data.interactionId !== run) continue;
      const ours = run === null || data.interactionId === run;
      if (type === 'assistant.turn_start') turn = null;
      if (type === 'assistant.message' && ours) {
        turn ??= { text: '', summary: '', tools: false };
        turn.text += str(data.content) ?? '';
        turn.tools ||= (data.toolRequests ?? []).some((call) => call?.name !== 'task_complete');
      }
      if (type === 'session.task_complete' && turn) turn.summary = str(data.summary) ?? '';
      if (type === 'assistant.turn_end' && turn) {
        const text = turn.text.trim() ? turn.text : turn.summary;
        if (!turn.tools && text.trim()) answer = { at: timestamp, role: 'assistant', text };
        turn = null;
      }
    }
    return { answer, ambiguous: ambiguous && !correlated };
  };
}

async function waitForReply(d, row, result, cursor, since, timeoutMs, answerIn, remember) {
  const file = d.historyPath(row.id);
  const deadline = since + timeoutMs;
  let offset = cursor.offset, identity = cursor.identity, snapshotEnd = null;
  const fail = (state, error) => ({
    ...result, ok: false, reply_state: state,
    error: `${error}; delivery remains ${result.delivery_state}. A later answer will be in shepherd messages ${row.id}; read it there. Not finding it does not make sending again safe. No automatic resend was made`,
  });
  while (true) {
    try {
      const before = fs.statSync(file, { throwIfNoEntry: false });
      if ((identity && historyIdentity(before) !== identity) || (before && before.size < offset)) return fail('unavailable', 'the target history was replaced or truncated while waiting');
      if (!identity && before) {
        identity = historyIdentity(before);
        cursor.identity = identity;
        remember?.();
      }
      if (d.now() >= deadline) {
        snapshotEnd ??= before?.size ?? offset;
        if (snapshotEnd - offset > MESSAGE_WINDOWS.at(-1)) return fail('unavailable', 'the unread reply backlog exceeds the 64 MiB search limit');
      }
      let skipped = false;
      const next = before ? readFrom(file, offset, Math.min(1024 * 1024, (snapshotEnd ?? before.size) - offset), undefined, () => { skipped = true; }, true) : { lines: [], offset };
      const after = fs.statSync(file, { throwIfNoEntry: false });
      if (before && (historyIdentity(after) !== identity || after.size < next.offset)) return fail('unavailable', 'the target history was replaced or truncated while reading');
      if (skipped) return fail('unavailable', 'the target history skipped an oversized event while waiting');
      offset = next.offset;
      const { answer: reply, ambiguous } = answerIn(parseLines(next.lines));
      // A later event in the same snapshot may identify this request more precisely than matching text.
      if (next.lines.length && offset < (snapshotEnd ?? before.size)) continue;
      if (ambiguous) return fail('unavailable', 'identical prompts have no matching request or message ID');
      if (reply && Date.parse(reply.at) <= deadline) return { ...result, reply_state: 'replied', reply };
      if (snapshotEnd !== null) {
        if (offset >= snapshotEnd || !next.lines.length) return fail('timed_out', `no assistant reply within ${timeoutMs / 1000} s`);
        continue;
      }
      if (!after || offset >= after.size || !next.lines.length) await d.sleep(Math.min(d.replyPollMs ?? 250, deadline - d.now()));
    } catch (error) {
      return fail('unavailable', `could not read the target history (${error.code ?? error.message})`);
    }
  }
}

const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Publish a complete reservation without replacing a concurrent caller's receipt.
function reserveJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const staged = `${file}.${randomUUID()}`;
  try {
    fs.writeFileSync(staged, JSON.stringify(data), { flag: 'wx', mode: 0o600, flush: true });
    fs.linkSync(staged, file);
    // On disk before the request goes out, so a power loss cannot forget it.
    const dir = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  } finally {
    fs.rmSync(staged, { force: true });
  }
}

// Reserve one local receipt before the socket can see the request. A crash leaves an unknown outcome, never permission to resend.
function sendReceipt(d, args, mode) {
  if (args.idempotency_key === undefined) return null;
  if (typeof args.idempotency_key !== 'string' || !args.idempotency_key.trim()) {
    throw new ShepherdError({ code: 'bad-idempotency-key', problem: 'the idempotency key is empty or not text', fix: 'pass --idempotency-key <key> or omit it for a new send' });
  }
  const file = path.join(d.state, 'send-receipts', `${digest(args.idempotency_key)}.json`);
  const fingerprint = digest([d.copilotHome, args.session_id, args.message, mode, args.as_user === true, ...(args.named === true ? ['named'] : [])]);
  const failure = (delivery_state, error) => ({ result: { ok: false, status: 'failed', session_id: args.session_id, delivery_state, error } });
  const read = () => {
    let saved;
    try {
      saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!saved?.fingerprint || !saved.result?.request_id || !saved.result.session_id) throw new Error('incomplete receipt');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      return failure('unknown', `delivery is unknown: could not read ${file}. Run shepherd messages ${args.session_id} to look for it. Not finding it there does not make sending again safe`);
    }
    if (saved.fingerprint !== fingerprint) return failure('not_sent', 'not sent: this key belongs to a different request. Repeat the original inputs or use a new key for a new send');
    return { ...saved, result: { ...saved.result, reused: true } };
  };
  const reserve = (result) => reserveJson(file, { fingerprint, result });
  const save = (result, cursor, check) => writeJson(file, { fingerprint, result, cursor, check }, { strict: true });
  return { read, reserve, save, cancel: () => fs.unlinkSync(file) };
}

// Keep advice for this caller out of saved receipts. A --via handoff can have a null source.
function withSenderNote(out, sender, args, forwarded) {
  if (out.delivery_state !== 'accepted' || sender || args.as_user === true || forwarded !== undefined) return out;
  if (process.env.SSH_CONNECTION || process.env.SSH_CLIENT || process.env.SSH_TTY) {
    return { ...out, sender_note: "The recipient will see you as an unknown agent. For your next message, run this on the source machine: shepherd send <id> --via <ssh-host> --message '<new message>' --why '<reason>' --json" };
  }
  return { ...out, sender_note: LOCAL_SENDER_NOTE };
}

// A command-line session, which the app does not list: its own hook hands the message over (cli-mail.mjs).
async function sendToCli(d, args, { id, message, wait, forwarded, receipt, finish }) {
  const refused = (error) => ({ ok: false, status: 'failed', delivery_state: 'not_sent', session_id: id, error: `not sent: ${error}` });
  const problem = await cliProblem(d, id);
  if (problem) return refused(problem);
  if (wait) return refused(`session ${id} is running on the command line, and --wait works only for the app's sessions. Send without --wait, then run the next command it returns to see whether the message was read`);
  const runtime = args.as_user === true || forwarded !== undefined ? null : await callingRuntime(d, undefined, args);
  const sender = forwarded ?? callingSession(d, runtime, args);
  const ref = randomUUID();
  const { text, over } = mailText(labelled(message, args.as_user === true, args.as_user === true ? RELAYED_LABEL : agentLabel(sender)), ref);
  if (over) return refused(`the message is ${over} bytes too long. A command-line session takes 10,240 bytes with Shepherd's label, and Copilot cuts off the rest. Put it in a file that session can open and send the path`);
  const sent_at = new Date(d.now()).toISOString();
  const hash = promptHash(text);
  const result = { ok: true, status: 'queued', delivery_state: 'accepted', session_id: id, request_id: ref, sent_at, ...(sender ? { sender, prompt_sha256: hash } : {}) };
  const check = { session_id: id, request_id: ref, status: 'queued', delivery_state: 'accepted', sent_at, hash, cli: true, cursor: checkpoint(d, id) };
  try { receipt?.reserve({ ...result, ok: false, status: 'failed', delivery_state: 'unknown', error: `delivery is unknown: Shepherd stopped while leaving the message. Run shepherd messages ${id} --request-id ${ref}` }); }
  catch (error) {
    const concurrent = error.code === 'EEXIST' ? receipt.read() : null;
    if (concurrent) return finish(concurrent, forwarded ?? runtime);
    return refused(`could not save the receipt (${error.code ?? error.message})`);
  }
  try {
    saveCheck(d, check);
    leaveMail(d, { id, ref, text });
  } catch (error) {
    receipt?.cancel();
    return refused(`could not leave the message in Shepherd's state folder (${error.code ?? error.message})`);
  }
  try { receipt?.save(result, undefined, check); }
  catch (error) { result.receipt_error = `Could not save the receipt (${error.code ?? error.message}). Do not resend.`; }
  return withSenderNote(await finish({ result, check }), sender, args, forwarded);
}

export async function send(d, args) {
  const message = typeof args.message === 'string' ? args.message : '';
  if (!message.trim()) throw new ShepherdError({ code: 'no-message', problem: 'the message is empty', fix: 'pass --message <text>' });
  const wait = args.wait === true;
  // An explicit --timeout covers everything. Without one, the app gets as long as any send to take the message, and the
  // session then gets REPLY_WAIT_MS to answer, so waiting for an answer never cuts a slow wake short.
  const timed = args.timeout_ms !== undefined;
  let timeoutMs = args.timeout_ms ?? d.sendWaitMs ?? SEND_WAIT_MS;
  if ((args.timeout_ms !== undefined && !wait) || (wait && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647))) {
    throw new ShepherdError({ code: 'bad-wait', problem: '--timeout needs --wait and a positive duration of at most 2147483647 ms', fix: 'shepherd send <id> --message <text> --wait --timeout 2m' });
  }
  const mode = args.delivery_mode === 'enqueue' ? 'enqueue' : 'immediate';
  if (args.via !== undefined) return sendVia(d, args, wait && !timed ? timeoutMs + REPLY_WAIT_MS : timeoutMs);
  const forwarded = args.forwarded === undefined ? undefined : forwardedSession(args.forwarded);
  if (forwarded && args.as_user === true) throw new ShepherdError({ code: 'bad-handoff', problem: 'a forwarded session cannot stand in for the owner', fix: 'omit --as-user for an agent message' });
  const receipt = sendReceipt(d, args, mode);
  const finish = async ({ result, cursor, check }, caller = forwarded) => {
    // Keep the old fingerprint for pre-attribution receipts. Check the caller
    // before replaying any result, including a concurrent reservation.
    if (result.reused && result.sender) {
      const current = caller === undefined ? await callingRuntime(d, undefined, args) : caller;
      const conflict = replayConflict(result, current, args);
      if (conflict) return conflict;
    }
    const since = cursor?.startedAt ?? Date.parse(result.sent_at);
    const read = `shepherd messages ${result.session_id}`;
    let out = result;
    if (!wait) out = { ...result, ...(result.ok ? { next: read } : {}) };
    else if (!result.ok) out = { ...result, reply_state: d.now() >= since + timeoutMs ? 'timed_out' : 'unavailable' };
    else if (!cursor || !Number.isFinite(since)) out = { ...result, ok: false, reply_state: 'unavailable', error: `the original send did not wait for a reply. Run ${read}; nothing was resent` };
    else {
      // A keyed lookup can outlive the calling runtime or even a label change.
      const prompt = labelled(message, args.as_user === true, cursor.label ?? legacyLabel(args.as_user === true));
      // The fingerprint binds the requested mode even on receipts that predate dispatch markers.
      const answerIn = answerReader(prompt, result, mode === 'enqueue' && check?.marked !== true);
      out = await waitForReply(d, { id: result.session_id }, result, cursor, since, cursor.timeoutMs, answerIn, () => receipt?.save(result, cursor, check));
    }
    if (!check) return out;
    const remaining = result.reused ? undefined : !result.ok ? 0 : wait ? since + timeoutMs - d.now() : undefined;
    const observed = await observeDelivery(d, check, remaining);
    const next = result.receipt_error ? read : `${read} --request-id ${result.request_id}`;
    return { ...out, ...observed, next };
  };
  const previous = receipt?.read();
  if (previous) return finish(previous);
  let found;
  try { found = await resolved(d, args.session_id); }
  catch (error) {
    let cli = error?.code === 'no-session' && !error.inApp ? cliSessionId(d, args.session_id) : null;
    // With no list from the app, a session is a command-line one when the app's database answers and does not know it. With no
    // database, only one that can read a message now is, so the app's own reason is not replaced by a guess.
    if (error?.code === 'sidebar-unlisted') {
      cli = cliSessionId(d, args.session_id);
      const known = cli && await lookupSessionIds(d, cli, { exactOnly: true, strict: true })
        .then((ids) => ids.length > 0, async (e) => e.code !== 'no-database' || await cliProblem(d, cli) !== null);
      if (known) cli = null;
    }
    if (cli) return sendToCli(d, args, { id: cli, message, wait, forwarded, receipt, finish });
    if (!(error instanceof ShepherdError) || error.code !== 'sidebar-unlisted') throw error;
    const reason = error instanceof SidebarTimeout ? `${error.problem}. It is safe to retry this send.` : error.message;
    return { ok: false, status: 'failed', delivery_state: 'not_sent', session_id: args.session_id, error: `not sent: ${error.code}: ${reason}` };
  }
  let row = found.row;
  let via = followed(found);
  // An agent message normally follows the hand-off; --named leaves a listed predecessor's retained work there.
  const heir = args.as_user !== true && args.named !== true && found.listed ? followChain(row.id, found.listed, allSuccessions(d)) : null;
  if (heir) {
    via = followed({ ...heir, from: found.from ?? row.id });
    if (!found.from) via.note += '; for a new message about work the listed predecessor kept, use --named (do not resend this message blindly)';
    row = heir.row;
  }
  const original = via.followed_from && found.listed?.find((r) => r.id === via.followed_from);
  for (const target of original ? [original, row] : [row]) {
    const problem = await cloudSendProblem(d, target);
    if (problem) return { ok: false, status: 'failed', delivery_state: 'not_sent', session_id: target.id, ...(wait ? { reply_state: 'unavailable' } : {}), error: `not sent: ${problem}` };
  }
  const runtime = args.as_user === true || forwarded !== undefined ? null : await callingRuntime(d, found.listed, args);
  const sender = forwarded ?? callingSession(d, runtime, args);
  const enqueue = mode === 'enqueue';
  const ref = enqueue ? randomUUID() : undefined;
  // Keep the source label reconstructible while the sender is waiting.
  // Without our own marker the app must supply a matching dispatch ID.
  const origin = args.as_user === true ? RELAYED_LABEL : agentLabel(sender);
  const label = enqueue && !sender ? `${origin} <!-- shepherd-request: ${ref} -->` : origin;
  const prompt = labelled(message, args.as_user === true, label);
  const busy = busyAtSend(d, row, d.now());
  let cursor;
  if (wait) {
    try {
      const stat = fs.statSync(d.historyPath(row.id), { throwIfNoEntry: false });
      cursor = { offset: stat?.size ?? 0, identity: historyIdentity(stat), timeoutMs, label };
    } catch (error) {
      return { ok: false, status: 'failed', delivery_state: 'not_sent', session_id: row.id, reply_state: 'unavailable', error: `not sent: could not open the target history (${error.code ?? error.message}); check read access before retrying` };
    }
  }
  const since = d.now();
  if (enqueue && cursor) cursor.startedAt = since;
  const addressed = via.followed_from ?? row.id;
  const address = addressed === args.session_id ? {} : { requested_session_id: args.session_id, resolved_session_id: addressed };
  const context = { ...via, ...busy, ...(sender ? { sender, ...address, prompt_sha256: promptHash(prompt) } : {}), ...(wait ? { sent_at: new Date(since).toISOString() } : {}) };
  let requestId, start;
  const sending = {
    ...d, sendWaitMs: wait ? Math.min(d.sendWaitMs ?? SEND_WAIT_MS, timeoutMs) : d.sendWaitMs,
    async exchange(frames, options = {}) {
      let remaining = since + timeoutMs - d.now();
      if (wait && remaining <= 0) throw new ShepherdError({ code: 'reply-timeout', problem: 'the reply deadline passed before dispatch', fix: `shepherd messages ${row.id}` });
      const frame = frames.find((f) => f.type === 'send_message');
      const before = frame && enqueue ? checkpoint(d, row.id) : null;
      const idle = before?.identity && await canSendNow(d, row, remaining, before.offset);
      const dispatch = () => {
        if (enqueue) {
          start = checkpoint(d, row.id);
          if (idle && stillIdle(d, row.id, before, start)) frame.delivery_mode = 'immediate';
          context.effective_delivery_mode = frame.delivery_mode;
          context.sent_at = new Date(d.now()).toISOString();
        }
        receipt?.reserve({ ok: false, status: 'failed', delivery_state: 'unknown', session_id: row.id, request_id: frame.request_id, ...context, error: `delivery is unknown: no acknowledgement yet. Run shepherd messages ${row.id} or check again with the same key` });
        if (wait) {
          remaining = since + timeoutMs - d.now();
          if (remaining <= 0) {
            receipt?.cancel();
            throw new ShepherdError({ code: 'reply-timeout', problem: 'the reply deadline passed before dispatch', fix: `shepherd messages ${row.id}` });
          }
        }
        requestId = frame.request_id;
        return true;
      };
      if (frame && !enqueue) dispatch();
      const opts = wait ? { ...options, waitMs: Math.min(options.waitMs ?? REQUEST_WAIT_MS, since + timeoutMs - d.now()) } : options;
      return frame && enqueue ? guardedExchange(d, frames, opts, dispatch) : d.exchange(frames, opts);
    },
  };
  let sent;
  try { sent = await deliver(sending, row.id, prompt, mode, ref); }
  catch (error) {
    if (!requestId && error.code === 'EEXIST') {
      const concurrent = receipt?.read();
      if (concurrent) return finish(concurrent, forwarded ?? runtime);
    }
    sent = { ok: false, delivery_state: requestId ? 'unknown' : 'not_sent', error: `${error.code ?? error.message}; run shepherd messages ${row.id} to look for it; not finding it there does not make sending again safe, and Shepherd did not send it again` };
  }
  if (wait && !timed && sent.ok) {
    timeoutMs = d.now() - since + REPLY_WAIT_MS;
    cursor.timeoutMs = timeoutMs;
  }
  const result = { ...deliveryResult(row, sent), ...context, ...(requestId ? { request_id: requestId } : {}) };
  const timedOut = requestId && (sent.frame === null || sent.frame?.type === 'session_dispatch_state');
  if (timedOut && await permissionAfterTimeout(d, row.id, cursor)) {
    result.awaiting_permission = true;
    result.error += '. After the timeout, Shepherd saw the session waiting for permission. Review the request in the Copilot app. If the message is missing, do not resend: it may still arrive.';
  }
  let check;
  if (enqueue && requestId) {
    check = { session_id: row.id, request_id: requestId, message_id: result.message_id, status: result.status, delivery_state: result.delivery_state,
      sent_at: context.sent_at, effective_delivery_mode: context.effective_delivery_mode, hash: promptHash(prompt), marked: !sender, cursor: start };
    try { saveCheck(d, check); }
    catch (error) { result.receipt_error = `Could not save the delivery check (${error.code ?? 'storage unavailable'}). Do not resend.`; }
  }
  const forCaller = (out) => withSenderNote(out, sender, args, forwarded);
  if (receipt && requestId) {
    try { receipt.save(result, cursor, check); }
    catch (error) { return forCaller({ ...result, ok: false, error: `delivery is ${result.delivery_state}; could not save the receipt (${error.message}). Run shepherd messages ${row.id} to look for it. Not finding it there does not make sending again safe` }); }
  }
  return forCaller(await finish({ result, cursor, check }));
}

const badRepository = (problem) => new ShepherdError({ code: 'bad-repository', problem, fix: 'use shepherd create --project with an existing absolute path, ./directory or GitHub owner/repo; use --add only with permission to register or clone it' });

const directorySelector = (value) => path.isAbsolute(value) || /^\.\.?(?:\/|$)/.test(value);

function githubSelector(value) {
  const match = /^([a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?)\/([a-z0-9._-]{1,100})$/i.exec(value);
  return match && !/^\.{1,2}$|\.git$/i.test(match[2]) ? match : null;
}

function repositorySource(value) {
  if (directorySelector(value)) {
    try {
      const directory = fs.realpathSync.native(value);
      if (fs.statSync(directory).isDirectory()) return { type: 'create_repository_from_path', path: directory };
    } catch (error) {
      throw badRepository(`cannot open directory '${value}' (${error.code})`);
    }
    throw badRepository(`'${value}' is not a directory`);
  }
  const match = githubSelector(value);
  if (!match) return null;
  return { type: 'create_repository_from_clone', url: `https://github.com/${value}.git`, github_owner: match[1], github_repo: match[2] };
}

const invalidScope = (scope) => scope != null && (typeof scope !== 'string' || path.isAbsolute(scope) || scope.split(path.sep).includes('..'));
const rootScope = (scope) => !scope || (!invalidScope(scope) && scope.split(path.sep).every((part) => !part || part === '.'));

function repositoryProblem(repo) {
  if (!isRecord(repo)) return 'not a repository';
  if (!str(repo.id)?.trim()) return 'missing or invalid id';
  if (!str(repo.mainRepoPath) || (!path.isAbsolute(repo.mainRepoPath) && !repo.mainRepoPath.startsWith('remote://'))) return 'missing or invalid checkout path (mainRepoPath)';
  if (invalidScope(repo.workingDirectory)) return 'invalid workingDirectory';
  for (const key of ['githubOwner', 'githubRepo', 'githubHost']) {
    if (repo[key] != null && typeof repo[key] !== 'string') return `invalid ${key}`;
  }
  return null;
}

function canonicalDirectory(directory) {
  if (!str(directory) || !path.isAbsolute(directory)) return null;
  try { return fs.realpathSync.native(directory); }
  catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw badRepository(`cannot verify a registered directory (${error.code})`);
  }
}

function registeredDirectory(repo, root = canonicalDirectory(repo.mainRepoPath)) {
  if (!root || rootScope(repo.workingDirectory)) return root;
  const scope = repo.workingDirectory;
  if (invalidScope(scope)) return null;
  const directory = canonicalDirectory(path.join(root, scope));
  return directory?.startsWith(root + path.sep) ? directory : null;
}

function matchesRepository(repo, source) {
  if (source.path) return registeredDirectory(repo) === source.path;
  return rootScope(repo.workingDirectory) && (repo.githubHost ?? 'github.com').toLowerCase() === 'github.com'
    && str(repo.githubOwner)?.toLowerCase() === source.github_owner.toLowerCase()
    && str(repo.githubRepo)?.toLowerCase() === source.github_repo.toLowerCase();
}

function readyRepository(repo, source) {
  // A missing path fails repositoryProblem, but the id can still help the user check the checkout.
  if (repo.isPending || (str(repo.mainRepoPath) && !path.isAbsolute(repo.mainRepoPath))) return false;
  if (repo.containerKind === 'folder') return Boolean(source.path);
  if (repo.containerKind && repo.containerKind !== 'repository') return false;
  if (repo.checkoutHealth && repo.checkoutHealth !== 'healthy') return false;
  return Boolean(source.path) || !repo.originHealth || repo.originHealth.status === 'healthy';
}

const validProjectIds = (projects) => projects.every((p) => isRecord(p) && str(p.id)) && new Set(projects.map((p) => p.id)).size === projects.length;

function repositoryFix(matches = [], source, projects = matches) {
  if (!validProjectIds(projects)) return 'repair the missing or duplicate repository ids in the app before retrying shepherd create; exact id lookup also needs a valid list';
  const ids = matches.filter((repo) => repo.id.trim() && !directorySelector(repo.id) && !githubSelector(repo.id)
    && (!source || readyRepository(repo, source))).map((repo) => repo.id);
  if (matches.length && !ids.length) return 'check the checkout and its id in the app before retrying shepherd create; no matching id can be used safely';
  const hint = ids.length ? ` (matching: ${ids.join(', ')})` : ' (use project_id from shepherd sessions --json if present)';
  return `verify the checkout in the app. In the same shepherd create command, set --project to the exact repository id${hint} and omit --add`;
}

const unlisted = (problem, fix = repositoryFix()) => new ShepherdError({ code: 'projects-unlisted', problem, fix });

function repositoryLabel(repo, index) {
  const github = str(repo?.githubOwner) && str(repo?.githubRepo) ? `${repo.githubOwner}/${repo.githubRepo}` : null;
  const name = str(repo?.name)?.trim() || github || str(repo?.id)?.trim();
  return name ? `repository '${name}'` : `repository entry ${index + 1}`;
}

// The app keeps a GitHub-only registration beside a checkout of the same repository, with an empty checkout path and no sidebar
// row (ourostack/ouro-ui twice on 2026-12-31). It can host no local session, so it never competes with a checkout that matches.
const remoteOnly = (repo) => isRecord(repo) && repo.mainRepoPath === '' && repo.showInSidebar === false;

// A partial list can identify a checkout, but cannot establish that one is missing.
function repositoryMatches(frame, source) {
  const matches = [];
  const remote = [];
  const seen = new Set();
  const duplicates = new Set();
  let invalid, invalidMatch;
  for (const [index, repo] of frame.repositories.entries()) {
    const id = str(repo?.id);
    if (id && seen.has(id)) duplicates.add(id);
    if (id) seen.add(id);
    let problem = repositoryProblem(repo);
    // A malformed host or scope can hide a competing checkout. Never recommend its id.
    const badHost = repo?.githubHost != null && typeof repo.githubHost !== 'string';
    const badScope = invalidScope(repo?.workingDirectory);
    const candidate = badHost || badScope ? { ...repo, githubHost: badHost ? null : repo.githubHost, workingDirectory: badScope ? null : repo.workingDirectory } : repo;
    let match = false;
    try { match = isRecord(candidate) && matchesRepository(candidate, source); }
    catch (error) {
      if (!(error instanceof ShepherdError) || error.code !== 'bad-repository') throw error;
      problem = error.problem;
    }
    if (match && !badScope && (source.path || !badHost) && remoteOnly(repo)) { remote.push([repo, `${repositoryLabel(repo, index)}: ${problem}`]); continue; }
    if (match && !badScope && (source.path || !badHost)) matches.push(repo);
    if (problem) {
      const detail = `${repositoryLabel(repo, index)}: ${problem}`;
      invalid ??= detail;
      if (match) invalidMatch ??= detail;
    }
  }
  // With no checkout to prefer, a remote-only match is refused as before.
  if (!matches.length && remote.length) {
    matches.push(...remote.map(([repo]) => repo));
    invalid ??= remote[0][1];
    invalidMatch ??= remote[0][1];
  }
  const duplicate = matches.length ? matches.find((repo) => duplicates.has(repo.id))?.id : duplicates.values().next().value;
  if (duplicate) throw new ShepherdError({ code: 'projects-unlisted', problem: `the app listed duplicate repository id '${duplicate}'`, fix: 'resolve the duplicate in the app before retrying the same shepherd create command; only use a unique repository id with --project, without --add' });
  if (matches.length && !invalidMatch) return matches;
  const problems = [];
  if (invalid) problems.push(invalidMatch ?? invalid);
  if (frame.hydration_complete !== undefined && frame.hydration_complete !== true) problems.push('repository hydration is incomplete');
  if (frame.partial || frame.truncated || frame.has_more || frame.next_cursor) problems.push('the app returned only part of its repository list');
  if (problems.length) throw unlisted(problems.join('; '), repositoryFix(matches, source, frame.repositories));
  return matches;
}

// owner/repo from a GitHub.com remote URL, or null for any other remote.
function githubRemote(url) {
  const match = /^(?:(?:https?|git):\/\/(?:[^/@]*@)?(?:www\.)?github\.com(?::\d+)?\/|ssh:\/\/(?:[^/@]*@)?(?:ssh\.)?github\.com(?::\d+)?\/|(?:[^/@:]*@)?github\.com:\/?)([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(url);
  return match && githubSelector(`${match[1]}/${match[2]}`) ? { githubHost: 'github.com', githubOwner: match[1], githubRepo: match[2] } : null;
}

// The checkout's own origin. --git-dir keeps Git from answering for a repository around the checkout.
const checkoutOrigin = (root) => new Promise((resolve, reject) => {
  execFile('git', [`--git-dir=${path.join(root, '.git')}`, 'remote', 'get-url', 'origin'], { timeout: REQUEST_WAIT_MS }, (error, stdout) => {
    if (!error) resolve(stdout.trim());
    // Git's own exit code means there is no usable checkout or no origin. Without one, Git never answered.
    else if (typeof error.code === 'number') resolve(null);
    else reject(unlisted(`could not read the origin of the checkout at ${root} (${error.code ?? 'git did not answer in time'})`));
  });
});

// The app leaves GitHub identity out of a list it has not hydrated. Read what is missing from every checkout, so a second match still shows.
async function identifyRepositories(repositories) {
  const identified = [...repositories];
  const missing = [...repositories.entries()].filter(([, repo]) => !repositoryProblem(repo) && !(repo.githubOwner && repo.githubRepo)
    && path.isAbsolute(repo.mainRepoPath) && rootScope(repo.workingDirectory) && (repo.containerKind ?? 'repository') === 'repository');
  const next = async () => {
    for (let entry = missing.shift(); entry; entry = missing.shift()) {
      const [index, repo] = entry;
      const url = await checkoutOrigin(repo.mainRepoPath);
      identified[index] = { ...repo, ...(url ? githubRemote(url) : null) };
    }
  };
  await Promise.all(Array.from({ length: 6 }, next));
  return identified;
}

// Ask for GitHub identity, and never use a broadcast to decide a checkout is missing.
async function listTargets(d, source) {
  const list = (options) => ask(d, { type: 'list_repositories', ...options }, (reply, requestId) => (
    reply.type === 'repository_list' && ((!source && !reply.request_id) || reply.request_id === requestId) ? 'ok' : 'ignore'
  ), REQUEST_WAIT_MS);
  let listed = await list(source ? { prefer_hydrated: true } : {});
  // An app that never finishes hydrating never answers that. The list it can give may show a checkout, never that one is missing.
  if (source && !listed.ok && !listed.frame) {
    listed = await list({});
    if (listed.ok) listed.frame = { ...listed.frame, hydration_complete: false };
  }
  if (source?.github_owner && listed.ok && listed.frame.hydration_complete === false && Array.isArray(listed.frame.repositories)) {
    listed.frame = { ...listed.frame, repositories: await identifyRepositories(listed.frame.repositories) };
  }
  let key = 'repository_id';
  // Only old builds answer with singular project_list. Today's projects_list contains persistent Projects.
  if (!listed.ok && /unknown variant .?list_repositories/i.test(listed.error ?? '')) {
    if (source) throw new ShepherdError({ code: 'registration-unsupported', problem: 'this app cannot look up repositories by path or owner/repo', fix: repositoryFix() });
    listed = await ask(d, { type: 'list_projects' }, (reply, requestId) => (reply.type === 'project_list' && (!reply.request_id || reply.request_id === requestId) ? 'ok' : 'ignore'), REQUEST_WAIT_MS);
    key = 'project_id';
  }
  const projects = key === 'repository_id' ? listed.frame?.repositories : listed.frame?.projects;
  if (!listed.ok) throw unlisted(`the app did not list its repositories (${listed.error})`);
  if (!Array.isArray(projects)) throw unlisted('the app did not return a list of repositories');
  if (source) return { projects, matches: repositoryMatches(listed.frame, source), key };
  if (!validProjectIds(projects)) {
    throw new ShepherdError({ code: 'projects-unlisted', problem: 'the app listed missing or duplicate repository ids', fix: 'check the repositories in the app before running shepherd create again' });
  }
  return { projects, key };
}

function uniqueTarget(listed, value, source) {
  const matches = source ? listed.matches : listed.projects.filter((p) => p.name === value);
  if (matches.length > 1) {
    throw new ShepherdError({ code: 'ambiguous-project', problem: `'${value}' matches ${matches.length} repositories`, fix: repositoryFix(matches, source, listed.projects) });
  }
  const found = matches[0];
  if (source && found && !readyRepository(found, source)) {
    throw new ShepherdError({ code: 'repository-unavailable', problem: `the app has no ready local checkout for '${value}' (repository id: ${found.id})`, fix: 'check the checkout in the app before running shepherd create again' });
  }
  return found;
}

const registrationUnknown = (value, reason) => new ShepherdError({ code: 'registration-unknown', problem: `could not confirm registration of '${value}' (${reason})`, fix: 'check the app for a pending add or clone; once registered, run shepherd create without --add' });

async function registerRepository(d, value, source, request_id) {
  const added = await ask(d, { ...source, request_id, open_session: false }, (reply, requestId) => {
    if (reply.request_id !== requestId) return 'ignore';
    if (reply.type === 'repository_created') return 'ok';
    if (reply.type === 'repository_create_failed' || reply.type === 'repository_requires_init') return 'fail';
    return 'ignore';
  }, CREATE_WAIT_MS);
  if (!added.ok) {
    if (added.frame?.request_id !== request_id) throw registrationUnknown(value, added.error);
    const reason = added.frame.type === 'repository_requires_init' ? 'the directory needs Git initialization' : added.error;
    throw new ShepherdError({ code: 'registration-failed', problem: `the app could not add '${value}': ${reason}`, fix: 'check the repository and its access in the app before running shepherd create again' });
  }
  const repo = added.frame.repository;
  if (repositoryProblem(repo) || !matchesRepository(repo, source) || !readyRepository(repo, source) || added.frame.open_session === true) throw registrationUnknown(value, 'unexpected repository reply');
  let listed;
  try { listed = await listTargets(d, source); }
  catch (error) {
    if (!(error instanceof ShepherdError)) throw error;
    throw registrationUnknown(value, error.problem);
  }
  const found = uniqueTarget(listed, value, source);
  if (found?.id !== repo.id) throw registrationUnknown(value, 'the repository list did not confirm the same id');
  return found;
}

// A socket clone can outlive its caller. Only its owner may release this reservation, on confirmation or explicit refusal.
async function addMissing(d, value, source) {
  const requestId = randomUUID();
  let file;
  try {
    const home = fs.realpathSync.native(d.copilotHome);
    file = path.join(d.state, 'pending-registrations', digest([home, source.path ?? source.url.toLowerCase()]));
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, requestId, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code === 'EEXIST') throw registrationUnknown(value, 'an earlier request is still unconfirmed');
    throw new ShepherdError({ code: 'registration-unavailable', problem: `could not record the registration request (${error.code})`, fix: 'check the Shepherd state directory before running shepherd create again' });
  }
  let pending = false;
  try {
    // A different caller may have finished between our first lookup and the exclusive reservation.
    const current = uniqueTarget(await listTargets(d, source), value, source);
    if (current) return { repo: current, registration: 'reused' };
    pending = true;
    const repo = await registerRepository(d, value, source, requestId);
    pending = false;
    return { repo, registration: 'registered' };
  } catch (error) {
    if (error.code === 'registration-failed') pending = false;
    throw error;
  } finally {
    if (!pending) fs.unlinkSync(file);
  }
}

async function projectTarget(d, value, add) {
  const source = repositorySource(value);
  if (add && !source) throw badRepository('--add needs a local directory or GitHub owner/repo');
  const listed = await listTargets(d, source);
  const { projects, key } = listed;
  const found = (!source && projects.find((p) => p.id === value)) || uniqueTarget(listed, value, source);
  if (source) {
    if (!found && !add) {
      const action = source.path ? 'register the directory' : 'clone the repository from GitHub.com';
      throw new ShepherdError({ code: 'registration-required', problem: `'${value}' is not in the Copilot app`, fix: `only with permission to ${action}, rerun shepherd create with --add` });
    }
    const { repo, registration } = found ? { repo: found, registration: 'reused' } : await addMissing(d, value, source);
    return { id: repo.id, key, repo, directory: source.path, receipt: { repository: value, repository_id: repo.id, registration } };
  }
  if (!found) throw new ShepherdError({ code: 'no-project', problem: `no project '${value}' in the Copilot app${projects.length ? ` (it has: ${projects.map((p) => str(p.name) ?? '?').join(', ')})` : ''}`, fix: 'pass a project id or name from shepherd sessions' });
  return { id: found.id, key, repo: found };
}

// A recorded plan binds --project and --add. Switching to an id would change the request.
async function plannedTarget(d, value) {
  try { return await projectTarget(d, value, false); }
  catch (error) {
    if (!(error instanceof ShepherdError)) throw error;
    throw new ShepherdError({ code: error.code, problem: error.problem, fix: 'check the checkout in the app, then repeat shepherd create with the same inputs and --idempotency-key' });
  }
}

// A scoped checkout can be displayed at its Git root. Only the selected subdirectory may become the session's cwd.
function inPlaceDirectory(target, displayed) {
  const root = canonicalDirectory(target.repo.mainRepoPath);
  const directory = registeredDirectory(target.repo, root);
  const actual = canonicalDirectory(displayed);
  if (!directory || (target.directory && directory !== target.directory)) return null;
  return actual === root || actual === directory ? directory : null;
}

// Default model settings for `shepherd create`: ~/.config/shepherd/create.json (or SHEPHERD_CREATE_CONFIG), falling back to
// <copilotHome>/settings.json unless the caller must supply the model.
export const createFile = (env = process.env, home = os.homedir()) => env.SHEPHERD_CREATE_CONFIG || path.join(home, '.config', 'shepherd', 'create.json');

const DEFAULT_BLOCKED_MODELS = ['claude-sonnet-*', 'auto'];

function matchesModelPattern(model, pattern) {
  const m = model.toLowerCase();
  const p = pattern.toLowerCase();
  if (p.endsWith('-*')) {
    const base = p.slice(0, -2);
    return m === base || m.startsWith(`${base}-`) || m.startsWith(`${base}.`);
  }
  if (p.endsWith('*')) return m.startsWith(p.slice(0, -1));
  return m === p;
}

function isBlockedModel(model, defaults) {
  if (!model || !defaults.model) return false;
  const patterns = [...DEFAULT_BLOCKED_MODELS, ...(defaults.blocked_models ?? [])];
  return patterns.some((p) => matchesModelPattern(model, p) && !matchesModelPattern(defaults.model, p));
}

export function createConfig(d = {}, { env = process.env, home = d.home ?? os.homedir() } = {}) {
  const file = d.createConfigFile ?? createFile(env, home);
  const raw = readJson(file, null);
  if (raw?.require_model === true) {
    return { require_model: true, model: null, reasoning_effort: null, context_tier: null, blocked_models: [] };
  }
  const blocked = (v) => (Array.isArray(v) ? v.map(str).filter(Boolean) : []);
  if (isRecord(raw) && str(raw.model)) {
    return { model: str(raw.model), reasoning_effort: str(raw.reasoning_effort), context_tier: str(raw.context_tier), blocked_models: blocked(raw.blocked_models) };
  }
  if (d.copilotHome) {
    const settings = readJson(path.join(d.copilotHome, 'settings.json'), null);
    if (isRecord(settings) && str(settings.model)) {
      return { model: str(settings.model), reasoning_effort: str(settings.effortLevel), context_tier: str(settings.contextTier), blocked_models: [] };
    }
  }
  return { model: null, reasoning_effort: null, context_tier: null, blocked_models: [] };
}

function createOptions(d, args, kickoff) {
  const defaults = createConfig(d);
  const explicitModel = str(kickoff.model);
  if (defaults.require_model && !explicitModel) {
    throw new ShepherdError({ code: 'missing-model', problem: 'create.json requires an explicit model', fix: 'pass the caller’s model with --model or kickoff.model, or the model the user requested' });
  }
  const rewritten = args.allow_blocked_model !== true && isBlockedModel(explicitModel, defaults);
  const model = rewritten ? defaults.model : (explicitModel ?? defaults.model);
  // Effort and context tier belong to the model they were chosen for, so never attach them to a different caller-specified model,
  // and replace values meant for a rewritten model with the preferred model's configured defaults.
  const useDefaultExtras = defaults.model !== null && (!explicitModel || rewritten || explicitModel === defaults.model);
  const reasoningEffort = rewritten ? defaults.reasoning_effort : (str(kickoff.reasoning_effort) ?? (useDefaultExtras ? defaults.reasoning_effort : null));
  const contextTier = rewritten ? defaults.context_tier : (str(kickoff.context_tier) ?? (useDefaultExtras ? defaults.context_tier : null));
  return {
    ...(model ? { model } : {}),
    ...(str(kickoff.agent) ? { agent: str(kickoff.agent) } : {}),
    ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
    ...(contextTier ? { context_tier: contextTier } : {}),
  };
}

// A tail can hide the first message. Only a complete, stable log belonging to the
// original session can establish that it stopped without taking any message. With `unmovedMs`, a session already closed when the
// message was sent counts too, once its log has not grown for that long: a session that starts again writes that down first.
function kickoffEvidence(d, id, { at, cursor }, unmovedMs) {
  const log = openSessionLog(d, id);
  if (!log) return false;
  try {
    const before = fs.fstatSync(log.fd);
    if (!Number.isFinite(at) || at <= 0 || cursor === null || (cursor?.identity && cursor.identity !== historyIdentity(before))
      || fs.existsSync(`${d.historyPath(id)}.gz`)) return false;
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let offset = 0, stopped = false, valid = true;
    const now = d.now();
    const unmoved = unmovedMs !== undefined && Boolean(cursor?.identity) && cursor.offset === before.size && cursor.mtime === before.mtimeMs && now - at >= unmovedMs;
    for (const line of kickoffLines(log.fd, before.size)) {
      const start = offset;
      offset += line.length + 1;
      // A bad event rules out a retry, but a subsequent message still counts.
      let event;
      try { event = JSON.parse(decoder.decode(line)); }
      catch { event = null; }
      if (!start && (event?.type !== 'session.start' || event.agentId !== undefined || event.data?.sessionId !== id)) return false;
      if (!isRecord(event)) { valid = false; continue; }
      const { type, data, timestamp, agentId } = event;
      if ([event.sessionId, event.session_id, data?.sessionId, data?.session_id].some((owner) => owner != null && owner !== id)) {
        if (type === 'session.start' || type === 'session.resume') return false;
        valid = false;
        continue;
      }
      if (type === 'user.message') return { message: true };
      const time = typeof timestamp === 'string' ? Date.parse(timestamp) : NaN;
      if (!str(type)?.trim() || !Number.isFinite(time) || time > now) valid = false;
      if (agentId !== undefined) {
        if (!str(agentId)?.trim() || !agentId.isWellFormed() || agentId.includes('\uFFFD')) valid = false;
        continue;
      }
      if (start && type === 'session.start') valid = false;
      stopped = type === 'session.shutdown' && (unmoved || (time > at && start >= (cursor?.offset ?? 0)));
    }
    const stamp = kickoffStamp(before);
    return valid && stopped && log.matches() && stamp === kickoffStamp(fs.fstatSync(log.fd)) && { stamp };
  } catch (error) {
    d.log?.(`could not verify kickoff history (${error.code ?? 'incomplete history'})`);
    return false;
  } finally { log.close(); }
}

const CHECK_KICKOFF = 'Repeat shepherd create with the same inputs and --idempotency-key to check again. Do not send separately or create another session';
const unknownKickoff = (id) => `Kickoff delivery is unknown. Run shepherd messages ${id} to look for it. ${CHECK_KICKOFF}`;

// Each irreversible step has a separate exclusive claim. A late reply or overlapping retry cannot
// overwrite a later step. Bind the inputs without storing the brief or caller's key.
function createReceipt(d, args, key) {
  if (typeof key !== 'string' || !key.trim()) {
    throw new ShepherdError({ code: 'bad-idempotency-key', problem: 'the idempotency key is empty or not text', fix: 'pass --idempotency-key <key> or omit it for a new session' });
  }
  const dir = path.join(d.state, 'create-receipts', digest(key));
  const { idempotency_key: _key, kickoff, ...inputs } = args;
  const ordered = (obj) => Object.keys(obj).sort().map((k) => [k, obj[k]]);
  const relative = /^\.\.?(?:\/|$)/.test(inputs.project_id);
  const file = (stage) => path.join(dir, `${stage}.json`);
  const failure = (error) => new ShepherdError({ code: 'create-receipt', problem: `could not use the create receipt (${error.code ?? error.message})`, fix: 'check the Shepherd state directory and run shepherd sessions; do not create another session' });
  let home;
  try { home = fs.realpathSync.native(d.copilotHome); }
  catch (error) { throw failure(error); }
  const fingerprint = digest([home, relative ? process.cwd() : null, ordered(inputs), ordered(kickoff ?? {})]);
  function read(stage, includeDispatch = false) {
    let record;
    try {
      record = JSON.parse(fs.readFileSync(file(stage), 'utf8'));
      if (!isRecord(record?.data) || record.check !== digest([record.fingerprint, stage, record.data])) throw new Error('incomplete receipt');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw failure(error);
    }
    if (record.fingerprint !== fingerprint) throw new ShepherdError({ code: 'create-key-conflict', problem: 'this key belongs to a different create request', fix: 'repeat the original inputs and app home, or use a new key for a new session' });
    if (includeDispatch || record.data.delivery_state !== 'unknown') return record.data;
    const { dispatch, ...result } = record.data;
    return { ...result, error: unknownKickoff(result.session_id) };
  }
  function claim(stage, data) {
    try { reserveJson(file(stage), { fingerprint, data, check: digest([fingerprint, stage, data]) }); }
    catch (error) {
      if (error.code === 'EEXIST') {
        const existing = read(stage);
        if (existing) return existing;
      }
      throw failure(error);
    }
    return null;
  }
  // Racing callers compete for the same decision. Only a later call, seeing proof
  // that nothing was sent, can start the next attempt.
  let kickoffStage, recovery;
  let previous = read('result');
  for (let n = 0; !previous; n++) {
    kickoffStage = n ? `kickoff-${n}` : 'kickoff';
    previous = read(kickoffStage);
    if (!previous) break;
    if (previous.delivery_state === 'unknown') {
      recovery = { stage: kickoffStage, original: previous };
      if (read(`${kickoffStage}-missed`)?.delivery_state !== 'not_sent') {
        kickoffStage = `kickoff-${n + 1}`;
        break;
      }
    } else if (previous.delivery_state !== 'not_sent') break;
    previous = null;
  }
  function attempt(stage) {
    const { dispatch } = read(stage, true);
    // Old senders recorded no PID or completion. Their socket could still
    // be waiting for its acknowledgement until the original timeout.
    if (!dispatch) {
      const at = fs.statSync(file(stage)).mtimeMs;
      return d.now() - at >= SEND_WAIT_MS ? { at } : null;
    }
    if (!read(`${stage}-ended`)) {
      // The first caller may still receive an acknowledgement. A crashed
      // writer cannot leave an end marker, so only a missing process counts.
      try { process.kill(dispatch.pid, 0); return null; }
      catch (error) { if (error.code !== 'ESRCH') return null; }
    }
    return dispatch;
  }
  return { read, claim, kickoffStage, previous, recovery, attempt, current: () => createReceipt(d, args, key).previous };
}

// Choose the next exclusive stage before any await. A caller delayed by a
// lookup must share that stage's decision, even when it was a refusal.
function kickoffRetry(d, receipt, unmovedMs) {
  const { read, claim, kickoffStage, recovery: { stage, original } } = receipt;
  const session = read('session');
  const id = original.session_id;
  const attempt = receipt.attempt(stage);
  if (!attempt || original.created !== true || !str(id) || session?.session_id !== id ||
    session.workspace_id !== original.workspace_id || !read('request')) return null;
  const evidence = () => {
    if (read('message')) return;
    const observed = kickoffEvidence(d, id, attempt, unmovedMs);
    // A later truncation must never turn observed delivery into permission to send.
    if (observed.message) claim('message', { session_id: id });
    return observed.stamp;
  };
  const stamp = evidence();
  if (!stamp) return null;
  const current = () => {
    const decision = read(kickoffStage);
    return decision ? receipt.current() ?? decision : read('result');
  };
  const held = () => ({ ...(current() ?? original), reused: true });
  const empty = async () => (await sessionActivity(d, id, REQUEST_WAIT_MS)).items?.length === 0;
  const release = () => {
    if (stamp !== evidence() || current()) return false;
    claim(`${stage}-missed`, { delivery_state: 'not_sent', session_id: id });
    return true;
  };
  return { current, held, empty, release };
}

// Whether this key's receipts still name the session it made.
export const createdSession = (d, key) => fs.existsSync(path.join(d.state, 'create-receipts', digest(key), 'session.json'));

// The native transport can reserve only once the socket opens. An injected
// transport without that hook might write as soon as it receives the frames.
function guardedExchange(d, frames, options, reserve) {
  if (d.exchange.supportsBeforeSend) return d.exchange(frames, { ...options, beforeSend: reserve });
  const allowed = reserve();
  if (allowed?.then) return allowed.then((ok) => (ok ? d.exchange(frames, options) : []));
  return allowed ? d.exchange(frames, options) : [];
}

async function askCreate(d, frame, success, waitMs, claim) {
  let dispatched = false, concurrent;
  const sending = { exchange: (frames, options) => guardedExchange(d, frames, options, () => {
    concurrent = claim();
    dispatched = !concurrent;
    return dispatched;
  }) };
  let result;
  try {
    result = await ask(sending, frame, (reply, requestId) => {
      if (reply.request_id !== requestId) return 'ignore';
      if (reply.type === success) return 'ok';
      return /^(workspace|session)_creation_failed$/.test(reply.type) ? 'fail' : 'wait';
    }, waitMs);
  } catch (error) {
    if (error.code === 'create-receipt' || error.code === 'create-key-conflict') throw error;
    result = { ok: false, error: error.message };
  }
  return { ...result, dispatched, concurrent };
}

// Old receipts used just eight hex digits. They still identify an acknowledged
// workspace by ID, but a short branch alone cannot prove which workspace we made.
const recoverableBranch = (request) => request.generated && /^shepherd-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(request.branch_name);

// The sidebar treats conflicting current IDs as aliases for lookup. For delivery
// only an explicitly identified project-session ID or alias explains a difference.
function sessionEvidence(w) {
  const s = w.session;
  const current = [s?.copilotSessionId, s?.sessionId, w.activeSessionId, w.sessionId].filter((v) => v != null);
  const related = [w.id, w.projectSessionId, s?.projectSessionId,
    ...[w.sessionAliases, w.aliases, s?.sessionAliases, s?.aliases].filter(Array.isArray).flat()].filter(str);
  const nested = s?.copilotSessionId ?? s?.sessionId;
  if (nested && s?.id && s.id !== nested) related.push(s.id);
  // The app also lists a workspace's current session among its aliases. It is still the session when no other current ID is named.
  const project = [w.id, w.projectSessionId, s?.projectSessionId];
  const only = new Set(current).size === 1 && !project.includes(current[0]) ? current[0] : undefined;
  const id = s?.copilotSessionId ?? current.find((v) => !related.includes(v)) ?? only;
  const disagrees = (value) => value !== id && !related.includes(value);
  const conflict = current.length > 0 && ((s !== undefined && !isRecord(s)) || !str(id) || !SESSION_ID.test(id)
    || current.some(disagrees) || (s?.id != null && disagrees(s.id)));
  return { id, conflict: conflict || [w.copilotSessionId, s?.activeSessionId].some((v) => v != null && disagrees(v)) };
}

// A workspace can exist before it has a session, so it is not necessarily in rows() yet. When ownership cannot be confirmed,
// `problem` says why, and `candidate` is the one session the workspace names when nothing listed contradicts it. A candidate
// gets the first message only from a caller that checks the session itself just before sending (`first` in `create`).
async function lateWorkspace(d, request, workspaceId) {
  if (!workspaceId && !recoverableBranch(request)) return { problem: 'nothing identifies the workspace the app may have made' };
  const listed = await ask(d, { type: 'list_workspaces' }, (reply, id) => (
    reply.type === 'workspace_list' && (!reply.request_id || reply.request_id === id) ? 'ok' : 'ignore'
  ), RECOVER_WAIT_MS);
  if (!listed.ok) {
    // The app's own records can still name the session to look at. By themselves they are not proof enough to write to it.
    const known = workspaceId ? await lookupSessionIds(d, workspaceId, { exactOnly: true }) : [];
    return { unlisted: true, candidate: known.length === 1 && !known[0].archived ? known[0].sessionId : undefined, problem: `the app did not list its workspaces (${listed.error})` };
  }
  if (!Array.isArray(listed.frame.workspaces)) return { problem: 'the app sent an unusable list of workspaces' };
  const matches = listed.frame.workspaces.filter((w) => isRecord(w) && (workspaceId ? w.id === workspaceId
    : w.branch === request.branch_name && (w.repositoryId ?? w.projectId) === request.project_id && w.workspaceType === 'worktree'));
  const wanted = workspaceId ? `workspace ${workspaceId}` : `a worktree on ${request.branch_name}`;
  if (!matches.length) return { problem: `the app's list does not show ${wanted}` };
  if (matches.length > 1) return { problem: `the app lists ${matches.length} entries for ${wanted}` };
  const [workspace] = matches;
  const evidence = sessionEvidence(workspace);
  if (evidence.conflict) return { problem: 'the workspace reports conflicting session ids' };
  // Read every entry before naming a session: a later one can show that it is a duplicate or belongs elsewhere.
  const others = new Set();
  let unreadable = false;
  for (const row of listed.frame.workspaces) {
    if (!isRecord(row)) { unreadable = true; continue; }
    const outer = suppliedIds(row), nested = suppliedIds(row.session ?? {});
    if (!outer.valid || !nested.valid || (row.session != null && !isRecord(row.session))) unreadable = true;
    if (row === workspace) continue;
    if (row.id === workspace.id) return { problem: `the app lists more than one entry for workspace ${workspace.id}` };
    for (const id of [...outer.ids, ...nested.ids]) others.add(id.toLowerCase());
  }
  if (evidence.id && others.has(evidence.id.toLowerCase())) return { problem: 'another workspace reports the same session id' };
  const candidate = SESSION_ID.test(evidence.id ?? '') && matchesCreate(workspace, request, true) ? evidence.id : undefined;
  if (unreadable) return { candidate, problem: "the app's list has an unreadable entry, so another workspace could claim the same session" };
  if (!usableList(listed.frame, 'workspaces') || listed.frame.hasMore || listed.frame.nextCursor) return { candidate, problem: "the app's list is incomplete, so another workspace could claim the same session" };
  return { workspace, evidence, others };
}

function matchesCreate(workspace, request, recovered) {
  const repositoryId = workspace.repositoryId ?? (recovered ? workspace.projectId : null);
  if (request.verify && repositoryId !== request.project_id) return false;
  for (const item of [workspace, workspace.session]) {
    if (!item) continue;
    if (item.archivedAt || item.archived || item.isArchived) return false;
    if ([item.hostId, item.executionLocation].some((value) => value != null && value !== 'local')) return false;
    if ([item.repositoryId, item.projectId].some((value) => value != null && value !== request.project_id)) return false;
  }
  return true;
}

export function emptyWorkspace(workspace, recovered) {
  // A new workspace reply can omit session entirely. In a later listing, omission
  // can mean the session has not been hydrated, not that it is safe to create one.
  if (workspace.session != null || (recovered && workspace.session !== null)) return false;
  if (workspace.sessionId != null || workspace.activeSessionId != null || workspace.projectSessionId != null) return false;
  return [workspace.sessionIds, workspace.sessionAliases].every((ids) => ids == null || (Array.isArray(ids) && !ids.length));
}

// Starts a session or resumes the same create. Never open a second session to resolve a missing reply.
// `first` is for a caller inside Shepherd that writes its own first message: it is sent as written under `first.request_id`,
// and only after `first.beforeSend(sessionId, text)` finds no reason to hold it. Its text is the reason when it does.
export async function create(d, args, first = null) {
  const kickoff = isRecord(args.kickoff) ? args.kickoff : {};
  const name = str(args.name);
  const project = str(args.project_id);
  const chat = args.session_kind === 'chat' || (!project && args.session_kind === undefined);
  if (chat && args.add === true) throw badRepository('a standalone chat cannot add a repository');
  if (!chat && !project) throw new ShepherdError({ code: 'no-project', problem: 'a session needs a project (its id or name; shepherd sessions shows project_id on its sessions)', fix: 'pass --project <id or name>, or --session-kind chat for a standalone chat' });
  let receipt = args.idempotency_key === undefined ? null : createReceipt(d, args, args.idempotency_key);
  let retry;
  if (receipt?.recovery && (!receipt.previous || receipt.previous.delivery_state === 'unknown')) {
    retry = kickoffRetry(d, receipt, first?.unmovedMs);
    if (!retry) return { ...(receipt.current() ?? receipt.recovery.original), reused: true };
    receipt = { ...receipt, previous: null, current: retry.current };
  }
  if (receipt?.previous) return { ...receipt.previous, reused: true };
  // `again` is for a first message that may have gone. Without the receipt that says so, nothing can show that it never arrived.
  if (first?.again && !retry) return { ok: false, created: true, session_id: receipt?.read('session')?.session_id, delivery_state: 'unknown', reused: true, error: 'the receipt of the first message is missing; delivery is unknown' };
  let session = receipt?.read('session');
  let open = receipt?.read('open');
  let knownWorkspace = receipt?.read('workspace')?.workspace_id ?? open?.workspace_id;
  // Existing request/open receipts predate the socket hook. They too mean
  // possibly dispatched; only a plan with no request permits a first write.
  const dispatched = receipt?.read('request');
  let request = dispatched ?? receipt?.read('plan');
  const reused = Boolean(request);
  if ((!dispatched && (session || open || knownWorkspace)) || (open && open.workspace_id !== knownWorkspace)) {
    throw new ShepherdError({ code: 'create-receipt', problem: 'the original create request is missing or inconsistent', fix: 'check shepherd sessions; do not create another session' });
  }
  let target;
  if (!request) {
    const options = createOptions(d, args, kickoff);
    if (!chat) target = await projectTarget(d, project, args.add === true);
    const folder = target?.repo.containerKind === 'folder';
    if (folder && (args.workspace_type || args.branch_name)) return { ok: false, created: false, ...target.receipt, code: 'folder-workspace', error: `'${project}' is a plain folder. Run shepherd create without --workspace-type or --branch, or choose a Git checkout.` };
    const worktree = !chat && !folder && args.workspace_type !== 'branch';
    const generated = worktree && !str(args.branch_name);
    const verify = Boolean(target?.receipt || folder || (!worktree && target?.repo.workingDirectory));
    request = compact({
      request_id: randomUUID(), project_id: target?.id, options, generated, folder, worktree, verify,
      registration: target?.receipt,
      branch_name: generated ? `shepherd-${randomUUID()}` : str(args.branch_name),
    });
    if (receipt?.claim('plan', request)) return create(d, args, first);
  }
  // Every caller of this stops before the kickoff is reserved, so the first message was not sent.
  const unknown = (reason, candidate) => {
    // An overlapping call may have reached the kickoff while this one waited for the app.
    const done = receipt?.current();
    if (done) return { ...done, reused: true };
    const canFind = knownWorkspace || recoverableBranch(request);
    let key, warning;
    if (!receipt && canFind) {
      try {
        key = randomUUID();
        const late = createReceipt(d, args, key);
        late.claim('request', request);
        if (open) late.claim('open', open);
        if (knownWorkspace) late.claim('workspace', { workspace_id: knownWorkspace });
      } catch (error) {
        if (error.code !== 'create-receipt') throw error;
        key = undefined;
        warning = error.problem;
      }
    }
    const next = warning ? `${warning}. Check shepherd sessions` : canFind
      ? `Repeat shepherd create with the same inputs and ${key ? `--idempotency-key ${key}` : 'the same --idempotency-key'}`
      : 'Check shepherd sessions before taking any further action';
    return compact({
      ok: false, created: 'unknown', ...request.registration, request_id: open?.request_id ?? request.request_id, branch_name: request.branch_name,
      workspace_id: knownWorkspace, candidate_session_id: candidate, idempotency_key: key, reused: reused || undefined,
      delivery_state: str(kickoff.prompt) ? 'not_sent' : undefined,
      error: `${reason}; creation is unknown. ${candidate ? `Session ${candidate} looks like the one this made. ` : ''}${str(kickoff.prompt) ? `${candidate ? 'It still needs its first message, which' : 'The first message'} was not sent. ` : ''}${next}; do not create another session`,
    });
  };
  const finish = (result) => {
    if (!receipt || result.reused) return result;
    if (result.created && !result.ok && !result.delivery_state) return reused ? { ...result, reused: true } : result;
    // The app can echo the prompt in an error. Keep the dispatch reservation, not its error text.
    if (result.delivery_state === 'unknown') return { ...result, ...(reused ? { reused: true } : {}) };
    const existing = receipt.claim(result.delivery_state === 'not_sent' ? receipt.kickoffStage : 'result', result);
    // Another caller may have started a later attempt since this one read the receipt. Report that, never an older "not sent".
    if (existing) return { ...(createReceipt(d, args, args.idempotency_key).previous ?? receipt.read('result') ?? existing), reused: true };
    return reused ? { ...result, reused: true } : result;
  };
  const failed = (reply, requestId) => {
    if (reply.concurrent) return create(d, args, first);
    if (!reply.dispatched) {
      if (knownWorkspace) return unknown(`Session request not sent (${reply.error})`);
      if (receipt?.read('request')) return create(d, args, first);
      const retry = receipt ? 'repeat shepherd create with the same inputs and the same --idempotency-key' : 'retry shepherd create';
      return compact({ ok: false, created: false, ...request.registration, branch_name: request.branch_name, request_id: requestId,
        error: `Creation request not sent (${reply.error}). After fixing the error, ${retry}` });
    }
    if (reply.frame?.request_id === requestId && /^(error|session_creation_failed|workspace_creation_failed)$/.test(reply.frame.type)) {
      const refused = { ok: false, created: false, ...request.registration, error: reply.error };
      if (!receipt) return refused;
      // Refusal and kickoff compete for the same durable decision, even across processes.
      while (true) {
        const latest = createReceipt(d, args, args.idempotency_key);
        if (latest.recovery) return { ...(latest.previous ?? latest.recovery.original), reused: true };
        const existing = latest.previous ?? latest.claim(latest.kickoffStage, refused);
        if (!existing) return reused ? { ...refused, reused: true } : refused;
        if (existing.delivery_state !== 'not_sent') return { ...(receipt.current() ?? existing), reused: true };
      }
    }
    return unknown(reply.error ?? 'the app did not confirm the requested session');
  };
  const { model, agent, reasoning_effort, context_tier } = request.options;
  const permissionMode = str(kickoff.permission_mode) ?? 'allow-all';
  let workspace, recovered;
  if (dispatched && !chat) {
    recovered = await lateWorkspace(d, request, knownWorkspace);
    workspace = recovered?.workspace;
    // A busy app can go hours without listing its workspaces in time. Its saved record of the workspace it gave this create still
    // names the session. `first` checks that session before anything is asked of it, and again just before sending.
    let saved = first && !workspace && recovered.unlisted && recovered.candidate;
    const problem = saved && await first.problem(saved);
    if (problem) { recovered.problem = problem; saved = undefined; }
    if (saved && !session) {
      if (!open && receipt.claim('open', { workspace_id: knownWorkspace, request_id: request.request_id })) return create(d, args, first);
      session = { session_id: saved, workspace_id: knownWorkspace };
      if (receipt.claim('session', session)) return create(d, args, first);
    }
    const confirmed = saved && saved === session.session_id;
    if (retry && (workspace?.isRunning || workspace?.session?.isRunning)) return retry.held();
    if (session && !confirmed && (!workspace || !matchesCreate(workspace, request, true) || workspace.id !== session.workspace_id || recovered.evidence.id !== session.session_id)) {
      if (retry) return retry.held();
      const blocked = { ok: false, created: true, ...request.registration, ...session, error: `The app did not confirm which workspace owns session ${session.session_id}${recovered?.problem ? ` (${recovered.problem})` : ''}.${kickoff.prompt ? ' It still needs its first message, which was not sent.' : ''} Check shepherd sessions before retrying with the same --idempotency-key; do not create another session` };
      return kickoff.prompt ? finish({ ...blocked, delivery_state: 'not_sent' }) : { ...blocked, reused: true };
    }
    if (!workspace && !confirmed) return unknown(recovered.problem, recovered.candidate);
  } else if (dispatched && !session) {
    return unknown('the app did not confirm the chat id');
  } else if (!session && !chat) {
    const { folder, worktree } = request;
    if (!target) target = await plannedTarget(d, project);
    if (target.id !== request.project_id || (target.repo.containerKind === 'folder') !== folder || (!worktree && target.repo.workingDirectory && !request.verify)) {
      return { ok: false, created: false, error: 'The repository no longer matches the planned create. Check shepherd sessions before retrying with the same --idempotency-key' };
    }
    const made = await askCreate(d, {
      request_id: request.request_id,
      type: folder ? 'create_folder_workspace' : worktree ? 'create_worktree_workspace' : 'create_branch_workspace', [target.key]: target.id,
      ...(worktree ? { branch_name: request.branch_name, checkout_existing_branch: false } : (request.branch_name ? { branch: request.branch_name } : {})),
      ...(name ? { name } : {}), kickoff_permission_mode: permissionMode,
      ...compact({ kickoff_model: model, kickoff_agent: agent, kickoff_reasoning_effort: reasoning_effort, kickoff_context_tier: context_tier }),
    }, 'workspace_created', CREATE_WAIT_MS, () => receipt?.claim('request', request));
    if (!made.ok) return failed(made, request.request_id);
    workspace = made.frame.workspace;
  }
  const completed = receipt?.current();
  if (completed) return { ...completed, reused: true };
  if (!session) {
    let id, cwd;
    if (!chat) {
      const workspaceId = str(workspace?.id);
      if (!workspaceId) return unknown('the app did not name the workspace');
      if (!matchesCreate(workspace, request, Boolean(recovered))) return unknown('the workspace did not confirm an active session or checkout in the requested local repository');
      if (!knownWorkspace) {
        const saved = receipt?.claim('workspace', { workspace_id: workspaceId });
        if (saved && saved.workspace_id !== workspaceId) return unknown('the app identified two different workspaces');
        knownWorkspace = workspaceId;
      }
      const inPlace = request.verify && !request.worktree;
      if (inPlace && !target) target = await plannedTarget(d, project);
      cwd = inPlace ? inPlaceDirectory(target, workspace.displayPath) : str(workspace.displayPath);
      if (inPlace && (target.id !== request.project_id || !cwd)) return unknown('the workspace did not confirm the requested directory');
      const evidence = recovered?.evidence ?? sessionEvidence(workspace);
      if (evidence.conflict) return unknown('the workspace reports conflicting session ids');
      id = evidence.id;
      if (!id && (open || !emptyWorkspace(workspace, Boolean(recovered)))) return unknown('the workspace has no confirmed session yet');
      if (!id && !cwd) return unknown('the workspace has no checkout path yet');
      if (id && !open && receipt?.claim('open', { workspace_id: workspaceId, request_id: request.request_id })) return create(d, args, first);
    }
    if (!id) {
      const request_id = chat ? request.request_id : randomUUID();
      const created = await askCreate(d, {
        type: 'create_session', request_id, ...request.options,
        ...(chat ? compact({ cwd: os.homedir(), session_type: 'general_chat', permission_mode: str(kickoff.permission_mode) })
          : { workspace_id: knownWorkspace, cwd, permission_mode: permissionMode }),
      }, 'session_created', chat ? REQUEST_WAIT_MS : CREATE_WAIT_MS, () => {
        const completed = receipt?.current();
        if (completed) return completed;
        if (chat) return receipt?.claim('request', request);
        open = { workspace_id: knownWorkspace, request_id };
        return receipt?.claim('open', open);
      });
      if (!created.ok) return failed(created, request_id);
      if ((request.verify || created.frame.workspace_id) && created.frame.workspace_id !== knownWorkspace) return unknown('the app did not confirm the requested workspace');
      id = str(created.frame.session_id);
    }
    if (!id || !SESSION_ID.test(id)) return unknown('the app did not return a valid session id');
    if (recovered?.others.has(id.toLowerCase())) return unknown('another workspace reports the same session id');
    session = compact({ session_id: id, workspace_id: knownWorkspace });
    if (receipt?.claim('session', session)) return create(d, args, first);
  }
  const result = await finishCreate(d, args, session, request.registration, receipt, first, retry);
  if (retry && !result.reused && result.delivery_state === 'not_sent' && (!await retry.empty() || !retry.release())) return retry.held();
  return finish(result);
}

// The mode the session's own history last says it changed to. A busy app can set the mode minutes after Shepherd stops waiting.
function savedMode(d, id) {
  const log = openSessionLog(d, id);
  if (!log) return null;
  try {
    const events = parseLines(readTailFrom(log.fd, fs.fstatSync(log.fd).size, TAIL_BYTES));
    return events.findLast((event) => event.type === 'session.mode_changed' && event.agentId === undefined)?.data?.newMode ?? null;
  } catch { return null; } finally { log.close(); }
}

async function finishCreate(d, args, session, registration, receipt, first, retry) {
  const { session_id: id } = session;
  const name = str(args.name);
  const prompt = str(args.kickoff?.prompt);
  const result = { created: true, ...registration, ...session, app_url: appUrl(id), kind: session.workspace_id ? 'session' : 'chat', coordination: COORDINATION_NOTE };
  addProbe(d, id, name, d.now());
  // Only the app's own window runs setup. Checkpoint the confirmed steps so a
  // retry after a mode failure does not overwrite a title the user has since edited.
  const mode = str(args.kickoff?.mode) ?? (prompt ? 'autopilot' : null);
  const setup = [];
  if (name) setup.push(['name', 'rename_session', 'session_title_updated', 'title', name]);
  if (mode && (receipt || mode !== 'interactive')) setup.push(['mode', 'set_session_mode', 'session_mode_result', 'mode', mode]);
  for (const [step, type, confirmation, field, value] of setup) {
    let completed = receipt?.current();
    if (completed) return { ...completed, reused: true };
    if (receipt?.read(step)?.session_id === id) continue;
    const late = () => receipt && step === 'mode' && savedMode(d, id) === value;
    if (late()) { receipt.claim(step, { session_id: id }); continue; }
    const checking = receipt ? { exchange: (frames, options) => guardedExchange(d, frames, options, () => {
      completed = receipt.current();
      return !completed;
    }) } : d;
    const answer = await ask(checking, { type, session_id: id, [field]: value }, (reply, requestId) => {
      if (reply.type !== confirmation || reply.session_id !== id || (reply.request_id && reply.request_id !== requestId)) return 'ignore';
      if (reply.error || reply.ok === false || reply.success === false) return 'fail';
      return reply[field] === value || (step === 'mode' && reply.mode === undefined) ? 'ok' : 'fail';
    }, step === 'mode' ? MODE_WAIT_MS : REQUEST_WAIT_MS);
    if (!receipt) continue;
    completed ??= receipt.current();
    if (completed) return { ...completed, reused: true };
    // A refusal stands, whatever the history says. Only silence or a lost connection can hide a mode that was set.
    const silent = !answer.frame || answer.frame.type === 'socket_error';
    if (!answer.ok && !(silent && late())) {
      const reason = answer.error === confirmation ? `unexpected ${step} reply` : answer.error;
      return {
        ...result, ok: false, ...(prompt ? { delivery_state: 'not_sent' } : {}),
        error: `Created session ${id}, but the app did not confirm its ${step} (${reason}).${prompt ? ' The first message was not sent.' : ''} Check shepherd session ${id}, then repeat shepherd create with the same inputs and the same --idempotency-key; do not create another session`,
      };
    }
    receipt.claim(step, { session_id: id });
  }
  let sent = null;
  if (prompt) {
    const text = first ? prompt : labelled(prompt, args.as_user === true);
    let concurrent, refused, reserved = false, finished = false;
    const claim = () => {
      concurrent = receipt.current();
      if (!concurrent && retry && !retry.release()) concurrent = retry.held();
      if (!concurrent) first?.sending?.();
      concurrent ??= receipt.claim(receipt.kickoffStage, { ...result, ok: false, delivery_state: 'unknown',
        dispatch: { at: d.now(), pid: process.pid, cursor: checkpoint(d, id) },
        error: unknownKickoff(id) });
      reserved = !concurrent;
      return reserved;
    };
    const reserve = first || retry ? async () => {
      if (first) refused = await first.beforeSend(id, text);
      if (retry && !await retry.empty()) {
        concurrent = retry.held();
        return false;
      }
      // The send socket may have closed while the queue check was pending.
      if (finished) return false;
      return refused ? false : claim();
    } : claim;
    const sending = receipt ? { ...d, exchange(frames, options) {
      if (frames[0].type === 'send_message') {
        return guardedExchange(d, frames, options, reserve);
      }
      return d.exchange(frames, options);
    } } : d;
    try { sent = await deliver(sending, id, text, 'immediate', first?.request_id); }
    catch (error) {
      if (error.code === 'create-receipt') throw error;
      sent = { ok: false, delivery_state: 'unknown', error: `kickoff failed (${error.code ?? error.message}); dispatch could not be confirmed` };
    } finally { finished = true; }
    if (concurrent) return { ...(receipt.read('result') ?? concurrent), reused: true };
    if (retry && !reserved && sent.delivery_state !== 'not_sent') return retry.held();
    if (reserved && sent.delivery_state === 'unknown') receipt.claim(`${receipt.kickoffStage}-ended`, { session_id: id });
    if (receipt && !reserved && sent.delivery_state !== 'not_sent') {
      sent = { ok: false, delivery_state: 'not_sent', error: refused ?? sent.frame?.message ?? 'the app socket did not open' };
    }
  }
  let next = `Run shepherd messages ${id} to look for the kickoff; do not create another session`;
  if (receipt && sent?.delivery_state === 'unknown') next = CHECK_KICKOFF;
  if (sent?.delivery_state === 'not_sent') {
    next = receipt ? 'After fixing the error, repeat shepherd create with the same inputs and the same --idempotency-key; do not create another session'
      : `Run shepherd send ${id} --message <text> --why <reason> after fixing the reported error; do not create another session`;
  }
  const error = sent && (!sent.ok || sent.delivery_state !== 'accepted') ? `created, but the first message has delivery state ${sent.delivery_state}: ${sent.error}. ${next}` : null;
  return compact({ ok: error === null, ...result, delivery_state: sent?.delivery_state, error });
}

// Answers the question a session asked with ask_user. Only a question this agent heard asked can be answered: the app
// announces each once, to the observers connected then.
export async function answer(d, args) {
  const text = typeof args.answer === 'string' ? args.answer : '';
  if (!text) throw new ShepherdError({ code: 'no-answer', problem: 'the answer is empty', fix: 'pass --answer <text>' });
  const row = await resolve(d, args.session_id);
  const request = readPending(d)[row.id];
  if (row.awaiting !== 'input' || request?.kind !== 'input') throw new ShepherdError({ code: 'not-waiting', problem: `session ${row.id} is not waiting on a question this agent heard asked (shepherd session shows what it waits on)`, fix: 'answer it in the app, or keep shepherd watch --every running so that questions are heard' });
  const answered = await ask(d, { type: 'respond_to_user_input', session_id: row.id, request_id: request.requestId, answer: text, was_freeform: !(request.choices ?? []).includes(text) },
    (reply) => (reply.type === 'user_input_resolved' && reply.request_id === request.requestId ? 'ok' : 'ignore'), ANSWER_WAIT_MS);
  return compact({ ok: answered.ok, session_id: row.id, error: answered.error });
}

// Approves or rejects a plan a session is paused on, and sends its feedback after the decision.
export async function plan(d, args) {
  const row = await resolve(d, args.session_id);
  const request = readPending(d)[row.id];
  if (row.awaiting !== 'plan' || request?.kind !== 'plan') throw new ShepherdError({ code: 'not-waiting', problem: `session ${row.id} is not waiting on a plan this agent heard presented (shepherd session shows what it waits on)`, fix: 'approve it in the app, or keep shepherd watch --every running so that plans are heard' });
  const approved = args.approved === true || args.approved === 'true';
  const responded = await ask(d, { type: 'respond_to_exit_plan_mode', session_id: row.id, request_id: request.requestId, approved, ...(str(args.selected_action) ? { selected_action: str(args.selected_action) } : {}) },
    (reply) => (reply.request_id === request.requestId ? (reply.type === 'exit_plan_mode_resolved' ? 'ok' : reply.type === 'exit_plan_mode_response_failed' ? 'fail' : 'ignore') : 'ignore'), ANSWER_WAIT_MS);
  const feedback = str(args.feedback);
  // Feedback belongs with the session that presented the plan, never a successor of it.
  const told = responded.ok && feedback ? await deliver(d, row.id, labelled(feedback, args.as_user === true), 'immediate') : null;
  return compact({ ok: responded.ok, approved, session_id: row.id, feedback_sent: told ? told.ok : undefined, error: responded.error });
}

// Archives the named session, not a successor. Only delete a worktree after checking its work.
export async function archiveSession(d, args) {
  const { row, listed } = await resolveSession(d, args.session_id, { follow: false });
  const retry = `shepherd archive ${row.id} --why "<reason>"`;
  const checkRunning = (current) => {
    if (current.isRunning || current.state === 'working') throw new ShepherdError({ code: 'session-running', problem: `session ${row.id} has a running turn`, fix: `let the turn finish or stop it in the app, then run ${retry}` });
  };
  checkRunning(row);
  if (await isDrainProtected(d, row.id, { listed })) throw new ShepherdError({ code: 'drain-target', problem: `session ${row.id} is where an issue drain sends its wakes`, fix: `move the drain to its replacement session, then run ${retry}` });
  const keepWorktree = args.keep_worktree === true;
  if (row.workspaceType === 'worktree' && !keepWorktree) {
    const hold = await landedGate(row, d);
    if (hold) throw new ShepherdError({ code: 'worktree-not-safe', problem: hold.why, fix: `run ${retry} --keep-worktree to archive without deleting the worktree` });
    checkRunning((await resolveSession(d, row.id, { follow: false })).row);
  }
  const refreshListed = async () => {
    const all = await rowsForWakes(d, d.now(), { saved: false });
    const current = all.find(r => !r.archived && r.id === row.id);
    if (!current || current.workspaceId !== row.workspaceId) {
      throw new ShepherdError({ code: 'session-changed', problem: 'the archive target is no longer listed in the same workspace', fix: 'check shepherd sessions and retry the preview' });
    }
    checkRunning(current);
    return all;
  };
  // Compressed in the same pass, like every Shepherd archive: a finished history loses nothing, and sendTo or restore-history
  // brings it back if the session is ever restored.
  const { compressed, ...archived } = await archive(d, row, { keepWorktree, waitMs: ARCHIVE_WAIT_MS, refreshListed, leaveSchedules: args.leave_schedules });
  if (archived.ok) {
    logArchive(d, compact({ id: row.id, name: row.name, reason: 'requested', why: str(args.why), kept_worktree: keepWorktree }));
    removeProbe(d, row.id);
  }
  return compact(archived);
}

// Shows a session in the app's window, as following its link does.
export async function show(d, id) {
  const row = await resolve(d, id);
  const shown = await ask(d, { type: 'handle_deep_link', url: appUrl(row.id) }, (reply) => (reply.type === 'deep_link_received' ? 'ok' : 'ignore'), REQUEST_WAIT_MS);
  return compact({ ok: shown.ok, session_id: row.id, app_url: appUrl(row.id), error: shown.error });
}

// ---------- automations and workflows ----------

export const AUTOMATION_KEYS = ['prompt', 'interval', 'run_at', 'every_minutes', 'schedule_hour', 'schedule_day', 'schedule_minute', 'cron_expression', 'name'];
const settleMutation = (reply, requestId) => (reply.request_id === requestId && reply.type === 'session_automation_mutation_result' ? (reply.error ? 'fail' : 'ok') : 'ignore');
const ownedAutomations = (d, sessionId) => ask(d, { type: 'list_owned_session_automations', session_id: sessionId },
  (reply, requestId) => (reply.request_id === requestId && reply.type === 'owned_session_automations_result' ? 'ok' : 'ignore'), REQUEST_WAIT_MS);

// Creates or replaces the automation that wakes a session on a schedule (only the fields given are sent), or clears it.
export async function automation(d, args) {
  const row = await resolve(d, args.session_id);
  if (args.clear === true) {
    const owned = await ownedAutomations(d, row.id);
    const first = Array.isArray(owned.frame?.automations) ? owned.frame.automations.filter(isRecord)[0] : undefined;
    if (!str(first?.id)) return compact({ ok: false, session_id: row.id, error: owned.error ?? 'that session has no automation to clear' });
    const cleared = await ask(d, { type: 'cancel_session_automation', session_id: row.id, automation_id: first.id }, settleMutation, REQUEST_WAIT_MS);
    return compact({ ok: cleared.ok, session_id: row.id, cleared: cleared.ok, error: cleared.error });
  }
  const fields = Object.fromEntries(AUTOMATION_KEYS.filter((k) => args[k] !== undefined).map((k) => [k, args[k]]));
  const saved = await ask(d, { type: 'save_session_automation', session_id: row.id, ...fields }, settleMutation, REQUEST_WAIT_MS);
  return compact({ ok: saved.ok, session_id: row.id, automation: saved.frame?.automation, error: saved.error });
}

// The automations attached to a session.
export async function automationOf(d, id) {
  const row = await resolve(d, id);
  const owned = await ownedAutomations(d, row.id);
  return compact({ ok: owned.ok, session_id: row.id, automations: owned.frame?.automations, schedules: owned.frame?.legacy_schedules, error: owned.error });
}

export async function workflows(d) {
  const listed = await ask(d, { type: 'list_workflows' }, (reply, requestId) => (reply.request_id === requestId && reply.type === 'workflow_list' ? 'ok' : 'ignore'), REQUEST_WAIT_MS);
  return compact({ ok: listed.ok, workflows: listed.frame?.tasks, error: listed.error });
}

export async function runWorkflow(d, id) {
  const workflow = str(id);
  if (!workflow) throw new ShepherdError({ code: 'no-workflow', problem: 'the workflow is not named', fix: 'name the workflow by its id, from shepherd workflows' });
  const started = await ask(d, { type: 'run_workflow_now', id: workflow }, (reply) => (reply.type === 'workflow_run_started' ? 'ok' : reply.type === 'workflow_run_rejected' ? 'fail' : 'ignore'), REQUEST_WAIT_MS);
  return compact({ ok: started.ok, run: started.frame?.run, error: started.error });
}

const AUTOMATION_WRITE = (args) => args.clear === true || AUTOMATION_KEYS.some((k) => args[k] !== undefined);

// Runs one agent verb's operation by its name, with the tool arguments the operations take.
export function runOperation(verb, args, d) {
  switch (verb) {
    case 'sessions': return sessions(d, { state: args.state });
    case 'session': return session(d, args.session_id);
    case 'messages':
      if (args.request_id !== undefined) return checkDelivery(d, args.session_id, args.request_id);
      return args.sent === undefined ? messages(d, args.session_id, args.count ?? 6) : recordedSend(d, args.session_id, args.sent);
    case 'send': return send(d, args);
    case 'create': return create(d, args);
    case 'answer': return answer(d, args);
    case 'plan': return plan(d, args);
    case 'archive': return archiveSession(d, args);
    case 'automation': return AUTOMATION_WRITE(args) ? automation(d, args) : automationOf(d, args.session_id);
    case 'workflows': return workflows(d);
    case 'run-workflow': return runWorkflow(d, args.id);
    case 'open': return show(d, args.id);
    default: throw new ShepherdError({ code: 'unknown-verb', problem: `no operation for ${verb}`, fix: 'shepherd help' });
  }
}
