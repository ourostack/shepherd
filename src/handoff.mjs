// Who succeeds whom. A session that takes over another's job says so in its first message, on a line of its own:
// `Succeeds: <predecessor session id>`, within the message's first 16 KB. Kickoffs written before that line existed are read
// too, when "successor to" or "successor of" opens the message and a session id follows close after it. Each history is read
// forward at most FIRST_MESSAGE_SCAN_BYTES until its first message, then only for the successor's first finished turn.
import fs from 'node:fs';
import { readFrom, readTail } from './history.mjs';
import { readJson, sessionsRoot, statePath, writeJson } from './store.mjs';

const STRUCTURED = /^[ \t>*_`]*Succeeds:[ \t*_`]*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/im;
const FREE_TEXT = /\bsuccessor (?:to|of)\b/gi;
const SESSION_ID = /\b[0-9a-f]{8}(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?\b/i;
const HISTORY_ID = /^[0-9a-f-]{36}$/i;
export const MESSAGE_HEAD_CHARS = 16384;
const FREE_TEXT_OPENING_CHARS = 2000;
const FREE_TEXT_ID_WINDOW = 240;
export const FIRST_MESSAGE_SCAN_BYTES = 1024 * 1024;

export const readLineage = (d) => readJson(statePath(d, 'lineage'), { sessions: {} }).sessions || {};
export const readSuccessions = (d) => readJson(statePath(d, 'successions'), { sessions: {} }).sessions || {};

// Combines durable lineage with current successions without letting a pending or null entry clobber a recorded predecessor.
export function mergeSuccessions(lineage, current) {
  const merged = { ...(lineage || {}) };
  for (const [id, entry] of Object.entries(current || {})) {
    if (entry?.predecessor) {
      const prev = merged[id];
      merged[id] = prev?.predecessor === entry.predecessor
        ? {
          ...prev,
          ...entry,
          ...(prev.marker || entry.marker ? { marker: entry.marker ?? prev.marker } : {}),
          ...(prev.turned || entry.turned ? { turned: true } : {}),
        }
        : entry;
    } else if (!merged[id]?.predecessor) {
      merged[id] = entry;
    }
  }
  return merged;
}

// All recorded successions for `d`, optionally refreshed from `liveIds`.
export function allSuccessions(d, liveIds = null, { write = false } = {}) {
  const lineage = d?.state ? readLineage(d) : {};
  let current;
  if (liveIds && typeof d?.historyPath === 'function') {
    try { current = refreshSuccessions(d, liveIds, { write }); } catch { current = d?.state ? readSuccessions(d) : {}; }
  } else {
    current = d?.state ? readSuccessions(d) : {};
  }
  return mergeSuccessions(lineage, current);
}

// The session a first message says it succeeds: the Succeeds line, else the older wording. `known` resolves a short id.
export function namedPredecessor(message, self, known) {
  const head = message.slice(0, MESSAGE_HEAD_CHARS);
  const line = STRUCTURED.exec(head)?.[1]?.toLowerCase();
  if (line && line !== self) return { predecessor: line, marker: 'structured' };
  const opening = head.slice(0, FREE_TEXT_OPENING_CHARS);
  for (const phrase of opening.matchAll(FREE_TEXT)) {
    const after = head.slice(phrase.index + phrase[0].length, phrase.index + phrase[0].length + FREE_TEXT_ID_WINDOW);
    const id = SESSION_ID.exec(after)?.[0]?.toLowerCase();
    const resolved = id ? known(id) : null;
    if (resolved && resolved !== self) return { predecessor: resolved, marker: 'free-text' };
  }
  return null;
}

function historyIds(d) {
  try {
    return fs.readdirSync(sessionsRoot(d)).filter((name) => HISTORY_ID.test(name));
  } catch {
    return [];
  }
}

// Reads what is new in each listed session's history, as far as succession needs, and keeps only the listed sessions plus
// each pending succession (one whose successor has left the sidebar while the session it succeeds is still listed).
// write: false computes the same record without saving it, for a plan.
export function refreshSuccessions(d, listed, { write = true } = {}) {
  const before = readSuccessions(d);
  const live = new Set(listed);
  const ids = historyIds(d);
  const known = (value) => {
    const matches = ids.filter((id) => id.toLowerCase().startsWith(value));
    return matches.length === 1 ? matches[0] : null;
  };
  const next = {};
  for (const [id, entry] of Object.entries(before)) if (!live.has(id) && entry.predecessor && live.has(entry.predecessor)) next[id] = entry;
  for (const id of live) {
    const was = before[id];
    if (was && !was.pending && (!was.predecessor || was.turned)) { next[id] = was; continue; }
    const entry = was ? { ...was } : { predecessor: null, offset: 0, pending: true };
    let message = null;
    let turned = false;
    const read = readFrom(d.historyPath(id), entry.offset, FIRST_MESSAGE_SCAN_BYTES);
    for (const line of read.lines) {
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (!e || typeof e !== 'object' || e.agentId !== undefined) continue;
      const data = e.data && typeof e.data === 'object' ? e.data : {};
      if (entry.pending && !message && e.type === 'user.message' && typeof data.content === 'string') message = { text: data.content, ...(typeof e.timestamp === 'string' ? { at: e.timestamp } : {}) };
      else if ((message || !entry.pending) && e.type === 'assistant.turn_end') turned = true;
    }
    entry.offset = read.offset;
    if (entry.pending) {
      if (message) {
        delete entry.pending;
        const named = namedPredecessor(message.text, id, known);
        Object.assign(entry, named ?? {}, message.at ? { at: message.at } : {});
      } else if (entry.offset >= FIRST_MESSAGE_SCAN_BYTES) delete entry.pending;
    }
    if (entry.predecessor && turned) entry.turned = true;
    next[id] = entry;
  }
  if (write) {
    writeJson(statePath(d, 'successions'), { sessions: next });
    // Lineage outlives the sidebar: a session archived after a hand-off is still how its predecessor's id finds the live end.
    const lineage = readLineage(d);
    for (const [id, entry] of Object.entries(next)) {
      if (entry.predecessor) {
        lineage[id] = {
          predecessor: entry.predecessor,
          ...(entry.marker ? { marker: entry.marker } : {}),
          ...(entry.turned ? { turned: true } : {}),
          ...(entry.at ? { at: entry.at } : {}),
        };
      }
    }
    writeJson(statePath(d, 'lineage'), { sessions: lineage });
  }
  return next;
}

// Reads one session's history from disk for its succession claim and whether it finished its first turn, without writing state.
export function readSessionSuccession(d, id) {
  if (typeof d?.historyPath !== 'function') return null;
  const ids = historyIds(d);
  const known = (value) => {
    const matches = ids.filter((cand) => cand.toLowerCase().startsWith(value));
    return matches.length === 1 ? matches[0] : null;
  };
  let message = null;
  let turned = false;
  const read = readFrom(d.historyPath(id), 0, FIRST_MESSAGE_SCAN_BYTES);
  for (const line of read.lines) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e || typeof e !== 'object' || e.agentId !== undefined) continue;
    const data = e.data && typeof e.data === 'object' ? e.data : {};
    if (!message && e.type === 'user.message' && typeof data.content === 'string') {
      message = { text: data.content, ...(typeof e.timestamp === 'string' ? { at: e.timestamp } : {}) };
    } else if (message && e.type === 'assistant.turn_end') {
      turned = true;
    }
  }
  if (!message) return null;
  const named = namedPredecessor(message.text, id, known);
  return {
    predecessor: named?.predecessor ?? null,
    ...(named?.marker ? { marker: named.marker } : {}),
    ...(message.at ? { at: message.at } : {}),
    ...(named?.predecessor && turned ? { turned: true } : {}),
  };
}

// Every session that names `of` as its predecessor, newest first.
export const claimants = (of, successions) => Object.entries(successions)
  .filter(([, entry]) => entry.predecessor === of)
  .map(([id, entry]) => ({ id, at: Date.parse(String(entry.at)) || 0 }))
  .sort((a, b) => b.at - a.at);

function hasLiveDescendant(id, live, successions) {
  const seen = new Set([id]);
  const queue = [id];
  while (queue.length) {
    const cur = queue.shift();
    for (const { id: child } of claimants(cur, successions)) {
      if (seen.has(child)) continue;
      if (live.has(child)) return true;
      seen.add(child);
      queue.push(child);
    }
  }
  return false;
}

// Rival claimants of `of` (other than `chosen`) that are live or lead to a live descendant.
export function liveRivalClaimants(of, chosen, liveIds, successions) {
  const live = liveIds instanceof Set ? liveIds : new Set(liveIds);
  const rivals = [];
  for (const { id } of claimants(of, successions)) {
    if (id === chosen) continue;
    if (live.has(id) || hasLiveDescendant(id, live, successions)) rivals.push(id);
  }
  return rivals;
}

// Follow only ancestors reachable from a live session, including archived
// intermediates. Read each once, even when several paths share an ancestor.
export function hydrateLiveAncestors(live, entryOf) {
  const visited = new Set();
  let cycle = null;
  for (const id of live) {
    const path = new Set();
    for (let cur = id; cur; cur = entryOf(cur)?.predecessor) {
      if (path.has(cur)) cycle ??= cur;
      if (visited.has(cur)) break;
      path.add(cur);
      visited.add(cur);
    }
  }
  return cycle;
}

// Verifies a confirmed succession chain from `from` to `to`:
// every hop must declare a structured `Succeeds:` marker, have completed its first turn, be acyclic,
// and have no rival live claimant (or rival branch with a live descendant).
export function verifySuccessionChain(from, to, successions, { liveIds = [], deps = null } = {}) {
  const live = liveIds instanceof Set ? liveIds : new Set(liveIds);
  if (!from || !to || from === to) {
    return { ok: false, code: 'cutover-stale', reason: 'cutover predecessor and successor resolve to the same session' };
  }
  const table = { ...(successions || {}) };
  const entryOf = (id) => {
    const existing = table[id];
    if (existing?.predecessor && existing.turned && existing.marker) return existing;
    if (deps && typeof deps.historyPath === 'function') {
      const read = readSessionSuccession(deps, id);
      if (read?.predecessor) {
        table[id] = existing?.predecessor === read.predecessor
          ? {
            ...existing,
            ...read,
            ...(existing.marker || read.marker ? { marker: read.marker ?? existing.marker } : {}),
            ...(existing.turned || read.turned ? { turned: true } : {}),
          }
          : read;
      }
    }
    return table[id] ?? null;
  };

  const reverse = [to];
  const seen = new Set([to]);
  let cur = to;
  while (cur !== from) {
    const entry = entryOf(cur);
    if (!entry?.predecessor) {
      return { ok: false, code: 'cutover-unverified', reason: `session ${cur.slice(0, 8)} does not confirm Succeeds: for ${from.slice(0, 8)}` };
    }
    if (entry.marker === 'free-text') {
      return { ok: false, code: 'cutover-unverified', reason: `session ${cur.slice(0, 8)} has only an unstructured successor mention, not a structured Succeeds: line` };
    }
    if (entry.turned !== true) {
      return { ok: false, code: 'cutover-unverified', reason: `session ${cur.slice(0, 8)} has not completed its first turn yet` };
    }
    const prev = entry.predecessor;
    if (seen.has(prev)) {
      return { ok: false, code: 'cutover-cycle', reason: `succession chain between ${from.slice(0, 8)} and ${to.slice(0, 8)} contains a cycle at ${prev.slice(0, 8)}` };
    }
    seen.add(prev);
    reverse.push(prev);
    cur = prev;
  }

  const chain = reverse.reverse();
  const backSeen = new Set([from]);
  for (let anc = entryOf(from)?.predecessor; anc; anc = entryOf(anc)?.predecessor) {
    if (chain.includes(anc)) {
      return { ok: false, code: 'cutover-cycle', reason: `succession chain between ${from.slice(0, 8)} and ${to.slice(0, 8)} is cyclic at ${anc.slice(0, 8)}` };
    }
    if (backSeen.has(anc)) break;
    backSeen.add(anc);
  }

  // Hydrate archived ancestors of live sessions so an archived rival branch with a live descendant is never missed.
  if (deps && typeof deps.historyPath === 'function') {
    hydrateLiveAncestors(live, entryOf);
  }

  for (let i = 0; i < chain.length - 1; i += 1) {
    const hopFrom = chain[i];
    const hopTo = chain[i + 1];
    const rivals = liveRivalClaimants(hopFrom, hopTo, live, table);
    if (rivals.length > 0) {
      const names = [hopTo, ...rivals].map((id) => id.slice(0, 8)).join(', ');
      return { ok: false, code: 'cutover-ambiguous', reason: `predecessor ${hopFrom.slice(0, 8)} has ${rivals.length + 1} live successor claimants (${names})` };
    }
  }
  return { ok: true, chain };
}

// The newest session that took over `id`'s job, following hand-offs to the live end; null when none did.
export function successorOf(id, successions) {
  // The newest claim wins when two sessions name the same predecessor.
  const direct = (of) => {
    let newest = null;
    for (const [claimant, entry] of Object.entries(successions)) {
      const at = Date.parse(String(entry.at)) || 0;
      if (entry.predecessor === of && (!newest || at > newest.at)) newest = { id: claimant, at };
    }
    return newest?.id ?? null;
  };
  let current = id;
  const seen = new Set([id]);
  for (let later = direct(current); later; later = direct(current)) {
    // Sessions that claim to succeed each other own nothing for certain, so none of them is retired.
    if (seen.has(later)) return null;
    seen.add(later);
    current = later;
  }
  return current === id ? null : current;
}

// Whether a predecessor that is still listed has let go of its job to `claimant`. A `Succeeds:` line is only the claimant's word:
// a standby made ahead of time says it too. So the predecessor's own history decides: it has let go when nothing has happened in it
// since the claim and it never names the claimant. A predecessor that made, answered or kept working beside its claimant is still
// alive and keeps its wakes until it is archived (or outgrows the resume cap). No claim time or no readable history: it keeps them.
export function releasedTo(d, id, claimant, successions) {
  if (typeof d?.historyPath !== 'function') return false;
  const claimedAt = Date.parse(String(successions?.[claimant]?.at));
  if (!claimedAt) return false;
  let lines;
  try { lines = readTail(d.historyPath(id)); } catch { return false; }
  let seen = false;
  for (const line of lines) {
    if (!line) continue;
    if (line.includes(claimant) || line.includes(claimant.slice(0, 8))) return false;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    seen = true;
    if (Date.parse(e?.timestamp || '') > claimedAt) return false;
  }
  return seen;
}

// The live (unarchived) end of `id`'s hand-off chain among `liveIds`, or null when none is live.
export function liveSuccessorOf(id, liveIds, successions) {
  const live = liveIds instanceof Set ? liveIds : new Set(liveIds);
  const end = successorOf(id, successions);
  return end && end !== id && live.has(end) ? end : null;
}

// Whether `id` is in `targets` or succeeds one (directly or across hops) in `successions`.
export function succeedsAny(id, targets, successions) {
  if (!targets?.size) return false;
  if (targets.has(id)) return true;
  const seen = new Set([id]);
  for (let cur = successions[id]?.predecessor; cur && !seen.has(cur); cur = successions[cur]?.predecessor) {
    if (targets.has(cur)) return true;
    seen.add(cur);
  }
  return false;
}
