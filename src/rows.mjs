// The app's sessions as its sidebar lists them, each with what its own history says it is doing. The sidebar comes over the
// app's socket (list_workspaces, list_general_chat_sessions), which is where the coordinator, pull request and automation
// fields are. The history's tail says whether the session is working, waiting on a person, stuck, or idle.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { APP_DOWN, ShepherdError, SidebarTimeout } from './error.mjs';
import { isPersonAbort, readTail } from './history.mjs';
import { savedList } from './saved-list.mjs';

export const HUNG_MS = 30 * 60000;
const STUCK_GRACE_MS = 120000;
export const STATUS_TAIL_BYTES = 512 * 1024;
const REQUEST_WAIT_MS = 30000;
const SESSION_ID = /^[A-Za-z0-9-]+$/;
const ASK_TOOLS = new Set(['ask_user', 'ask_followup_question', 'request_user_input']);
const PLAN_TOOLS = new Set(['exit_plan_mode']);
const LOOP = new Set(['user.message', 'assistant.turn_start', 'assistant.message', 'assistant.turn_end', 'abort', 'session.task_complete',
  'tool.execution_start', 'tool.execution_complete', 'subagent.started', 'subagent.completed']);

const isRecord = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (typeof v === 'string' && v.length > 0 ? v : null);
const arr = (v) => (Array.isArray(v) ? v.filter(isRecord) : []);
const strArr = (v) => (Array.isArray(v) ? v.map(str).filter(Boolean) : []);
const listRefused = (f) => f.error || f.error_code || f.ok === false || f.success === false;
// A whole list the app sent without error: an array of records (empty is fine), not one page of more.
export const usableList = (f, key) => Array.isArray(f[key]) && f[key].every(isRecord)
  && !listRefused(f) && !f.partial && !f.truncated && !f.has_more && !f.next_cursor;

// The one frame that answers a list request. Every frame of its type here is already this exchange's (its own id, the
// other request's id, or none); exactly one must come, under its own id or none, and be a usable list. null when none
// came; false when the answer is broken: under the other request's id, more than one, or not a usable list.
export function answerTo(frames, id) {
  if (!frames.length) return null;
  const [only] = frames;
  if (frames.length > 1 || (only.request_id && only.request_id !== id)) return false;
  return usableList(only, only.type === 'workspace_list' ? 'workspaces' : 'sessions') ? only : false;
}

// What caller attribution needs from a listing, kept beside the rows it returned and only when the listing left nothing
// out. Most readers can live with a listing that drops an entry it cannot read; attribution cannot, since the entry left
// out may be the one holding a lock. So both lists must have come once each, whole (usableList, and no hasMore or
// nextCursor either), and every entry must be read in full, on the entry itself and on its immediate session object
// (nothing deeper, and no parent or creator ids):
// - every id field in ID_KEYS that it supplies is one session id, and every id list a list of them;
// - where it runs (hostId, executionLocation) is a non-empty string or absent;
// - a live entry names its session; a workspace may instead say it has none: session null, and no id field but its own
//   id present (no other id, not even an equal one, and no list with anything in it); one whose session is just missing
//   may not be loaded yet;
// - an entry the rows show as live (no archivedAt on the entry) carries no archive mark on either level, and no two
//   live entries share an id, since the rows keep only the first;
// - an entry that holds no live session (archived, or a workspace with none) says it is not running on either level:
//   isRunning absent or false, never true or anything else.
// For each live row it keeps every id its entry supplies, whatever the rows show (they drop an alias equal to the
// workspace or project-session id). Those are only places a lock may be: a lock under any of them counts against
// naming anyone else, and only one under the row's own session id can name it. It keeps which live rows say, on either
// level, that they run elsewhere, and for entries that hold no live session the ids no live row has: a lock under any
// of those means the activity is not where the listing says.
const LISTED = new WeakMap();
export const listedForAttribution = (listed) => LISTED.get(listed)?.attribution ?? null;
export const listedForDrain = (listed) => LISTED.get(listed)?.drain ?? null;
const ID_KEYS = [['id', 'copilotSessionId', 'sessionId', 'activeSessionId', 'projectSessionId'], ['sessionAliases', 'sessionIds', 'aliases']];
const isId = (v) => typeof v === 'string' && SESSION_ID.test(v);
export function suppliedIds(item) {
  const [scalars, lists] = ID_KEYS;
  const ids = [];
  for (const k of scalars) {
    if (item[k] == null) continue;
    ids.push(item[k]);
  }
  let valid = true;
  for (const k of lists) {
    if (item[k] == null) continue;
    if (!Array.isArray(item[k])) valid = false;
    else for (const id of item[k]) ids.push(id);
  }
  return { ids: ids.filter(isId), valid: valid && ids.every(isId) };
}
const archiveMark = (x) => !!(x.archivedAt || x.archived || x.isArchived);
// A plain listing can omit fields. The display defaults for an unknown host, archive or running state aren't proof.
function plainDrainEntry(kind, item, levels, meta) {
  const session = kind === 'workspace' ? item.session : item;
  if (kind === 'workspace' && (!meta.workspaceId || !session)) return false;
  return typeof session.isRunning === 'boolean'
    && levels.some((x) => x.archivedAt === null || x.archived === false || x.isArchived === false)
    && levels.every((x) => x.archivedAt == null && (x.archived === undefined || x.archived === false)
      && (x.isArchived === undefined || x.isArchived === false)
      && (x.projectSessionId == null || x.projectSessionId === (meta.projectSessionId ?? meta.id))
      && (x.isRunning === undefined || x.isRunning === session.isRunning));
}
function listingFacts(workspaces, chats, { drain = false, retry = false, priorChats } = {}) {
  if (![[workspaces, 'workspaces'], [chats, 'sessions']].every(([f, key]) => f && usableList(f, key) && !f.hasMore && !f.nextCursor)) return null;
  const invalid = (reason) => ({ drain: { reason } });
  const folders = new Map();
  const remote = new Set();
  const local = new Set();
  const archivedRemote = new Set();
  const elsewhere = new Set();
  const seen = new Set();
  const shared = new Set(priorChats?.shared);
  const permissionConflicts = new Set();
  const confirmed = new Set();
  const uninterrupted = new Set();
  let unfinished = false;
  let callerComplete = true;
  for (const [kind, list, meta] of [['workspace', workspaces.workspaces, workspaceMeta], ['chat', chats.sessions, chatMeta]]) {
    for (const item of list) {
      const { session } = item;
      if (session != null && !isRecord(session)) return invalid('issue-list-session: the app listed a malformed session');
      const levels = isRecord(session) ? [item, session] : [item];
      const supplied = levels.map(suppliedIds);
      if (supplied.some((entry) => !entry.valid)) return invalid('issue-list-id: the app listed an invalid session ID or alias');
      const ids = [...new Set(supplied.flatMap((entry) => entry.ids))];
      // A direct wake needs one unambiguous destination, not a caller's lock inventory.
      // Keep every alias, including those retained by a workspace with no current session.
      for (const id of new Set(ids.map((s) => s.toLowerCase()))) {
        if (seen.has(id) || (kind === 'workspace' && priorChats?.seen.has(id))) shared.add(id);
        seen.add(id);
      }
      const host = str(item.hostId)?.trim();
      const places = levels.flatMap((x) => {
        const location = x.executionLocation;
        if (kind === 'workspace' && x === session && host && host === item.hostId && host !== 'local' &&
            (x.hostId == null || x.hostId === host) && (item.executionLocation == null || item.executionLocation === 'remote') &&
            location?.remote?.host_id === host && Object.keys(location).length === 1 && Object.keys(location.remote).length === 1) {
          callerComplete = false;
          return [x.hostId, host];
        }
        return [x.hostId, location];
      }).filter((v) => v != null);
      if (!places.every((v) => typeof v === 'string' && v)) return invalid('issue-list-host: a listed host or execution location is invalid');
      const m = meta(item);
      // Read from the fields as supplied, before any fallback or merging of equal ids.
      const [scalars, lists] = ID_KEYS;
      const empty = kind === 'workspace' && session === null && scalars.every((k) => k === 'id' || item[k] == null)
        && lists.every((k) => !item[k]?.length || (k === 'sessionAliases' && item.id));
      if (empty && item.sessionAliases?.length) callerComplete = false;
      if (session === null && kind === 'workspace' && !empty) return invalid('issue-list-sessionless: a workspace with no session has conflicting IDs');
      if (!m && !empty) {
        // A workspace can appear before its session exists. Its IDs still count against the drain,
        // and no caller may use this as a complete inventory of running sessions.
        if (!drain || kind !== 'workspace' || !item.id || item.archivedAt || levels.some((x) =>
          x.copilotSessionId != null || x.sessionId != null || x.activeSessionId != null || x.projectSessionId != null)) {
          return invalid('issue-list-unidentified: the app listed an entry without a session ID');
        }
        callerComplete = false;
        unfinished = true;
      }
      if (!item.archivedAt) {
        if (levels.some(archiveMark)) return invalid('issue-list-archive: a live entry is also marked archived');
        if (m) {
          if (folders.has(m.id)) return invalid('issue-list-duplicate: the app listed the same live session twice');
          // Lookup accepts alternate current IDs. Only an explicit alias or
          // project-session link can justify using one ID's permissions for another.
          const related = [m.id, m.workspaceId, m.projectSessionId, ...levels.flatMap((x) => [...(x.sessionAliases ?? []), ...(x.aliases ?? [])])];
          if (levels.some((x) => [x.copilotSessionId, x.sessionId, x.activeSessionId].some((id) => id != null && !related.includes(id)))) {
            permissionConflicts.add(m.id);
          }
          folders.set(m.id, ids);
          if (places.some((v) => v !== 'local')) remote.add(m.id);
          else if (places.length) local.add(m.id);
          if (drain && local.has(m.id) && !permissionConflicts.has(m.id) && plainDrainEntry(kind, item, levels, m)) {
            // A retry must not turn a different chat's alias, or a previously unsafe chat, into a destination.
            const prior = kind === 'chat' && priorChats;
            const previous = prior && prior.folders.get(m.id);
            if (!prior || (prior.confirmed.has(m.id) && previous.length === ids.length && ids.every((id) => previous.includes(id)))) confirmed.add(m.id);
            // A successor cannot use the interruption exception for a configured drain.
            if ((!prior || prior.uninterrupted.has(m.id)) && levels.some((x) => x.wasInterrupted === false)
              && levels.every((x) => x.wasInterrupted === undefined || x.wasInterrupted === false)) uninterrupted.add(m.id);
          }
          continue;
        }
      }
      if (!levels.every((x) => x.isRunning === undefined || x.isRunning === false)) {
        return invalid('issue-list-running: an entry without a live session may be running');
      }
      if (m && places.some((v) => v !== 'local')) archivedRemote.add(m.id);
      for (const id of ids) elsewhere.add(id);
    }
  }
  for (const ids of folders.values()) for (const id of ids) elsewhere.delete(id);
  const plain = drain && (unfinished || retry || workspaces.hydration_complete === false || chats.hydration_complete === false);
  return {
    attribution: callerComplete ? { folders, remote, elsewhere: [...elsewhere] } : null,
    drain: { folders, remote, local, archivedRemote, shared, ...(drain ? { plain, confirmed, uninterrupted, unfinished, seen } : {}) },
    permissionConflicts,
  };
}

// Every id that names a sidebar row: its Copilot session id first, then any project-session id, workspace id and aliases.
export function rowIds(row) {
  if (!row || typeof row !== 'object') return [];
  const out = [];
  const seen = new Set();
  const push = (v) => {
    const s = str(v);
    if (s && !seen.has(s)) { seen.add(s); out.push(s); }
  };
  push(row.id);
  push(row.projectSessionId);
  push(row.workspaceId);
  if (Array.isArray(row.aliases)) for (const a of row.aliases) push(a);
  return out;
}

// Whether `value` matches any id on `row` (exact match, or a prefix of at least `prefixMin` characters unless `exactOnly`).
export function rowMatchesId(row, value, { prefixMin = 8, exactOnly = false } = {}) {
  const wanted = str(value)?.trim() ?? '';
  if (!wanted) return false;
  const lower = wanted.toLowerCase();
  const ids = rowIds(row);
  if (ids.some((id) => id === wanted || id.toLowerCase() === lower)) return true;
  if (exactOnly || wanted.length < prefixMin) return false;
  return ids.some((id) => id.toLowerCase().startsWith(lower));
}

// Read-only lookup in data.db across workspaces (project-session ids), workspace_session_aliases, and sessions.
// Safe against missing databases, older schemas without aliases, and non-SQL test doubles.
export async function lookupSessionIds(d, value, { prefixMin = 8, exactOnly = false, strict = false } = {}) {
  const wanted = str(value)?.trim() ?? '';
  if (!wanted || !SESSION_ID.test(wanted)) return [];
  if (typeof d?.sql !== 'function') {
    if (strict) throw new Error('session database unavailable');
    return [];
  }
  const lower = wanted.toLowerCase();
  const allowPrefix = !exactOnly && wanted.length >= prefixMin;
  const matches = (candidate) => {
    const s = str(candidate)?.toLowerCase();
    if (!s) return false;
    return s === lower || (allowPrefix && s.startsWith(lower));
  };
  const where = (col) => (allowPrefix ? `LOWER(${col}) = '${lower}' OR LOWER(${col}) LIKE '${lower}%'` : `LOWER(${col}) = '${lower}'`);
  const run = async (query) => {
    try {
      const res = await d.sql(query);
      if (strict && !Array.isArray(res)) throw new Error('invalid session lookup result');
      return Array.isArray(res) ? res : [];
    } catch (error) {
      if (strict) throw error;
      return [];
    }
  };
  const found = [];
  const addMatch = (entry) => {
    if (!entry.sessionId) return;
    found.push(entry);
  };

  for (const r of await run(`SELECT w.id AS project_session_id, w.session_id AS session_id, COALESCE(NULLIF(w.name, ''), s.title) AS name, CASE WHEN w.archived_at IS NOT NULL OR s.archived_at IS NOT NULL THEN 1 ELSE 0 END AS archived FROM workspaces w LEFT JOIN sessions s ON s.id = w.session_id WHERE ${where('w.id')}`)) {
    if (!matches(r?.project_session_id)) continue;
    addMatch({ sessionId: str(r.session_id), projectSessionId: str(r.project_session_id), name: str(r.name), archived: Boolean(r.archived), matchedBy: 'project-session', exact: str(r.project_session_id)?.toLowerCase() === lower });
  }
  for (const r of await run(`SELECT a.session_id AS alias_id, w.id AS project_session_id, w.session_id AS session_id, COALESCE(NULLIF(w.name, ''), s.title) AS name, CASE WHEN w.archived_at IS NOT NULL OR s.archived_at IS NOT NULL THEN 1 ELSE 0 END AS archived FROM workspace_session_aliases a JOIN workspaces w ON w.id = a.workspace_id LEFT JOIN sessions s ON s.id = w.session_id WHERE ${where('a.session_id')}`)) {
    if (!matches(r?.alias_id)) continue;
    addMatch({ sessionId: str(r.session_id), projectSessionId: str(r.project_session_id), aliasId: str(r.alias_id), name: str(r.name), archived: Boolean(r.archived), matchedBy: 'alias', exact: str(r.alias_id)?.toLowerCase() === lower });
  }
  for (const r of await run(`SELECT s.id AS session_id, w.id AS project_session_id, COALESCE(NULLIF(w.name, ''), s.title) AS name, CASE WHEN s.archived_at IS NOT NULL OR w.archived_at IS NOT NULL THEN 1 ELSE 0 END AS archived FROM sessions s LEFT JOIN workspaces w ON w.session_id = s.id WHERE ${where('s.id')}`)) {
    if (!matches(r?.session_id)) continue;
    addMatch({ sessionId: str(r.session_id), projectSessionId: str(r.project_session_id), name: str(r.name), archived: Boolean(r.archived), matchedBy: 'session', exact: str(r.session_id)?.toLowerCase() === lower });
  }

  const exact = found.filter((m) => m.exact);
  const pool = exact.length ? exact : found;
  const bySession = new Map();
  for (const entry of pool) {
    const prev = bySession.get(entry.sessionId);
    if (!prev || (prev.matchedBy === 'session' && entry.matchedBy !== 'session')) bySession.set(entry.sessionId, entry);
  }
  return [...bySession.values()];
}

const PERMISSION_WHAT = { shell: 'run a shell command', write: 'change a file', read: 'read a file', url: 'open a web address', mcp: 'use a connected tool', 'custom-tool': 'use a custom tool', 'extension-management': 'change an extension' };

// The request in a few plain words. A command's text stays out: it can carry secrets.
export function describePermission(request) {
  const record = isRecord(request) ? request : {};
  const kind = str(record.kind);
  if (kind === 'extension-permission-access') {
    const capabilities = Array.isArray(record.capabilities) ? record.capabilities.filter((c) => typeof c === 'string').join(', ') : '';
    return `let the extension ${str(record.extensionName) ?? '(unnamed)'} ${capabilities || 'ask for access'}`;
  }
  const what = (kind && PERMISSION_WHAT[kind]) || (kind ? `a ${kind} permission` : 'a permission');
  const intention = str(record.intention);
  return intention ? `${what} (${intention})` : what;
}

export function parseLines(lines) {
  const events = [];
  for (const line of lines) {
    if (!line.startsWith('{')) continue;
    try {
      const e = JSON.parse(line);
      if (isRecord(e)) events.push(e);
    } catch { /* a line cut by the tail window is not an event */ }
  }
  return events;
}

// What the session's own history says about its agent loop. Sub-agent events are their parent's business.
export function tailFacts(events) {
  const tools = new Map();
  const permissions = new Map();
  let turn = null, turnEnded = false;
  let last = null, lastActivity = null, askedTools = false, finished = false, busySince = null, busyTools = null, busyBoundary = false;
  for (const event of events) {
    if (event.agentId !== undefined) continue;
    const type = str(event.type) ?? '';
    const data = isRecord(event.data) ? event.data : {};
    if (type === 'session.shutdown' || type === 'session.resume' || type === 'session.start') { tools.clear(); permissions.clear(); busySince = null; busyTools = null; busyBoundary = true; turn = null; turnEnded = false; }
    if (type === 'tool.execution_start' && str(data.toolCallId)) tools.set(data.toolCallId, str(data.toolName) ?? '');
    if (type === 'tool.execution_complete' && str(data.toolCallId)) tools.delete(data.toolCallId);
    if (type === 'permission.requested' && str(data.requestId) && data.resolvedByHook !== true) permissions.set(data.requestId, { requestId: data.requestId, what: describePermission(data.permissionRequest), at: str(event.timestamp) });
    if (type === 'permission.completed' && str(data.requestId)) permissions.delete(data.requestId);
    if (!LOOP.has(type)) continue;
    // An idle-looking tail is not proof of a finished run. A tool call in
    // any chunk keeps its turn open for the next step, even after turn_end.
    if (type === 'assistant.turn_start') turn = { run: data.interactionId, answered: false, tools: false, complete: false };
    if (type === 'abort' || (turn?.run && data.interactionId && data.interactionId !== turn.run)) turn = null;
    if (turn && type === 'user.message') turn.answered = turn.complete = false;
    if (turn && type === 'assistant.message') {
      turn.answered ||= Boolean(str(data.content)?.trim());
      turn.tools ||= data.toolRequests != null && (!Array.isArray(data.toolRequests) || data.toolRequests.length > 0);
    }
    if (turn && type === 'tool.execution_start') turn.tools = true;
    if (turn && type === 'session.task_complete') turn.complete = true;
    turnEnded = type === 'assistant.turn_end' && !!turn && (turn.complete || (turn.answered && !turn.tools));
    if (type === 'assistant.turn_end') turn = null;
    // Only a person's stop counts; a runtime shutdown cancels sub-agents with other reasons.
    if (type === 'abort' && !isPersonAbort(str(data.reason))) continue;
    if (type === 'assistant.message') { askedTools = Array.isArray(data.toolRequests) && data.toolRequests.length > 0; busyTools = askedTools; finished = false; }
    if (type === 'assistant.turn_start') busySince ??= str(event.timestamp);
    if (type === 'session.task_complete') finished = true;
    if (type === 'user.message') { askedTools = false; finished = false; }
    if (type === 'abort' || type === 'session.task_complete' || (type === 'assistant.turn_end' && busyTools === false)) { busySince = null; busyBoundary = true; }
    last = type;
    lastActivity = str(event.timestamp) ?? lastActivity;
  }
  const pending = [...tools.values()].map((name) => name.replace(/^[\w-]+?-(?=ask_|exit_)/, ''));
  const awaiting = pending.some((n) => ASK_TOOLS.has(n)) ? 'input' : pending.some((n) => PLAN_TOOLS.has(n)) ? 'plan' : permissions.size > 0 ? 'permission' : null;
  let loopCut = false, detail = 'no agent activity';
  if (last === 'abort') detail = 'stopped by the person';
  else if (last === 'session.task_complete' || (last === 'assistant.turn_end' && finished)) detail = 'task complete';
  else if (last === 'assistant.turn_end') {
    loopCut = askedTools;
    detail = askedTools ? 'between turns (its last turn called tools and no next turn started)' : 'its turn ended';
  } else if (last) { loopCut = true; detail = `mid-turn (last ${last})`; }
  const prompt = permissions.values().next().value;
  return { awaiting, loopCut, detail, lastActivity, busySince, busyBoundary,
    turnEnded: turnEnded && !tools.size && !awaiting, turnActive: !!turn || tools.size > 0, ...(prompt ? { prompt } : {}) };
}

export function classify(isRunning, facts, nowMs, writtenAtMs = null) {
  if (facts.awaiting === 'permission') return { state: 'waiting', detail: 'waiting for a permission answer' };
  if (facts.awaiting) return { state: 'waiting', detail: `waiting for the person's ${facts.awaiting === 'plan' ? 'plan approval' : 'answer'}` };
  if (isRunning) {
    if (writtenAtMs !== null && nowMs - writtenAtMs >= HUNG_MS) return { state: 'stuck', detail: `the app says it is running, but its history has not grown for ${Math.round((nowMs - writtenAtMs) / 60000)} min` };
    return { state: 'working', detail: 'the app says it is running' };
  }
  if (facts.loopCut) {
    const at = Date.parse(facts.lastActivity ?? '');
    if (!Number.isNaN(at) && nowMs - at < STUCK_GRACE_MS) return { state: 'working', detail: `starting up (${facts.detail})` };
    return { state: 'stuck', detail: `not running, but its loop stopped ${facts.detail}` };
  }
  return { state: 'idle', detail: facts.detail };
}

// The tail facts of a history, re-read only when the file changed (its size and time), so a minute's pass stays cheap.
const factsCache = new Map();
function factsOf(d, id) {
  const file = d.historyPath(id);
  let key = 'missing', writtenAtMs = null;
  try {
    const st = fs.statSync(file);
    key = `${st.size}:${st.mtimeMs}`;
    writtenAtMs = st.mtimeMs;
  } catch { /* no history yet: the facts of an empty one */ }
  const hit = factsCache.get(file);
  if (hit?.key === key) return hit;
  const entry = { key, facts: tailFacts(parseLines(readTail(file, STATUS_TAIL_BYTES))), writtenAtMs };
  factsCache.set(file, entry);
  return entry;
}

// Only these fixed reasons, never a socket's error text, may appear in a wake decision.
export class DrainListError extends Error {}

async function sidebarItems(d, { drain = false, retry = false, priorChats, saved = false, fresh = false } = {}) {
  let opened = false;
  const requests = [{ type: 'list_workspaces' }, { type: 'list_general_chat_sessions' }];
  if (drain) for (const request of requests) request.request_id = randomUUID();
  const ours = (f) => !f.request_id || requests.some((r) => r.request_id === f.request_id);
  const refused = (f) => f.type === 'socket_error' || (f.type === 'error' && ours(f));
  // Only while the watch's own connection shows the app is up: saved rows outlive the app.
  const kept = saved && !retry && d.exchange.greeted?.() ? await savedList(d) : null;
  const got = kept ?? await d.exchange(requests, {
    ...(fresh ? { fresh } : {}),
    beforeSend: () => { opened = true; return true; },
    keep: (f) => refused(f) || /^(server_hello|workspace_list|general_chat_sessions_list)$/.test(String(f.type)),
    done: (f, all) => refused(f) || (all.some((f) => f.type === 'workspace_list') && all.some((f) => f.type === 'general_chat_sessions_list')),
    waitMs: REQUEST_WAIT_MS,
  });
  const failure = got.find(refused);
  if (drain && failure) throw new DrainListError(failure.type === 'error'
    ? 'issue-list-refused: the app refused to list its sessions' : 'issue-list-unavailable: the app connection failed');
  const one = (type, request, name) => {
    const frames = got.filter((f) => f.type === type);
    const answer = answerTo(frames, request.request_id);
    if (drain && (answer === false || answer?.hasMore || answer?.nextCursor)) {
      if (frames.length > 1) throw new DrainListError(`issue-list-multiple: the app sent more than one ${name} list`);
      if (frames[0].request_id && frames[0].request_id !== request.request_id) throw new DrainListError(`issue-list-mismatch: the ${name} list answered a different request`);
      if (listRefused(frames[0])) throw new DrainListError(`issue-list-refused: the app refused the ${name} list`);
      throw new DrainListError(`issue-list-incomplete: the app sent an incomplete or invalid ${name} list`);
    }
    return answer;
  };
  const workspaceList = one('workspace_list', requests[0], 'workspace');
  const chatList = one('general_chat_sessions_list', requests[1], 'chat');
  const workspaces = got.find((f) => f.type === 'workspace_list');
  const chats = got.find((f) => f.type === 'general_chat_sessions_list');
  if (!workspaces || !chats) {
    const connected = opened || workspaces || chats || got.some((f) => f.type === 'server_hello');
    // `sessions` already uses these plain requests. After an unanswered workspace list the resident retires
    // that socket. Ask once on a fresh exchange; never patch together two snapshots or retry a refusal.
    if (drain && connected) {
      if (!retry && !workspaces) {
        const prior = chats && listingFacts({ workspaces: [] }, chatList, { drain }).drain;
        if (prior?.reason) throw new DrainListError(prior.reason);
        return sidebarItems(d, { drain, retry: true, priorChats: prior });
      }
      const missing = workspaces ? 'chat list' : chats ? 'workspace list' : 'workspace and chat lists';
      throw new DrainListError(`issue-list-timeout: the app did not return the ${missing} in time`);
    }
    if (connected && !failure) throw new SidebarTimeout();
    const problem = str(failure?.message) ?? str(failure?.error?.message) ?? str(failure?.error) ?? str(failure?.reason) ?? str(failure?.detail)
      ?? (failure?.type === 'error' ? 'the GitHub Copilot app refused to list its sessions'
        : connected ? 'lost the connection to the GitHub Copilot app before it listed its sessions' : 'could not reach the GitHub Copilot app');
    throw new ShepherdError({ code: 'sidebar-unlisted', problem, fix: APP_DOWN });
  }
  // For caller and drain checks: exactly one usable answer of each kind, as #1275's listing check requires. The rows
  // themselves still come from the first of each, as before.
  const facts = listingFacts(workspaceList, chatList, { drain, retry, priorChats });
  return { workspaces: arr(workspaces.workspaces), chats: arr(chats.sessions), facts, saved: kept !== null };
}

export function workspaceMeta(workspace) {
  const session = isRecord(workspace.session) ? workspace.session : {};
  const id = str(session.copilotSessionId) ?? str(session.sessionId) ?? str(workspace.activeSessionId) ?? str(workspace.sessionId);
  if (!id || !SESSION_ID.test(id)) return null;
  const workspaceId = str(workspace.id);
  const explicitProjectSessionId = str(workspace.projectSessionId) ?? str(session.projectSessionId) ?? (str(session.id) && str(session.id) !== id ? str(session.id) : null);
  const projectSessionId = explicitProjectSessionId && explicitProjectSessionId !== id ? explicitProjectSessionId : null;
  const seen = new Set([id, workspaceId, projectSessionId].filter(Boolean));
  const aliases = [];
  const addAlias = (v) => {
    const s = str(v);
    if (s && !seen.has(s)) { seen.add(s); aliases.push(s); }
  };
  addAlias(session.sessionId);
  addAlias(workspace.activeSessionId);
  addAlias(workspace.sessionId);
  addAlias(session.id);
  for (const list of [workspace.sessionAliases, workspace.sessionIds, session.sessionAliases, session.aliases]) {
    for (const v of strArr(list)) addAlias(v);
  }
  return {
    id,
    session,
    name: str(workspace.name) ?? str(session.title) ?? '(unnamed)',
    kind: 'workspace',
    workspaceId,
    ...(projectSessionId ? { projectSessionId } : {}),
    ...(aliases.length ? { aliases } : {}),
    ...(workspace.archivedAt ? { archived: true } : {}),
  };
}

export function chatMeta(chat) {
  const id = str(chat.copilotSessionId) ?? str(chat.sessionId) ?? str(chat.id);
  if (!id || !SESSION_ID.test(id)) return null;
  const explicitProjectSessionId = str(chat.projectSessionId) ?? (str(chat.id) && str(chat.id) !== id ? str(chat.id) : null);
  const projectSessionId = explicitProjectSessionId && explicitProjectSessionId !== id ? explicitProjectSessionId : null;
  const seen = new Set([id, projectSessionId].filter(Boolean));
  const aliases = [];
  const addAlias = (v) => {
    const s = str(v);
    if (s && !seen.has(s)) { seen.add(s); aliases.push(s); }
  };
  addAlias(chat.id);
  addAlias(chat.sessionId);
  addAlias(chat.copilotSessionId);
  for (const list of [chat.sessionAliases, chat.sessionIds, chat.aliases]) {
    for (const v of strArr(list)) addAlias(v);
  }
  return {
    id,
    name: str(chat.title) ?? '(unnamed chat)',
    kind: 'chat',
    workspaceId: null,
    ...(projectSessionId ? { projectSessionId } : {}),
    ...(aliases.length ? { aliases } : {}),
    ...(chat.archivedAt ? { archived: true } : {}),
  };
}

function fullRow(d, now, id, row, isRunning) {
  const { facts, writtenAtMs } = factsOf(d, id);
  const { state, detail } = classify(isRunning, facts, now, writtenAtMs);
  return { id, ...row, state, detail, lastActivity: facts.lastActivity ?? row.updatedAt, ...(facts.awaiting ? { awaiting: facts.awaiting } : {}), ...(facts.prompt ? { prompt: facts.prompt } : {}) };
}

export function permissionRow(listed, address) {
  const facts = LISTED.get(listed);
  const matches = listed.filter((r) => rowMatchesId(r, address));
  if (matches.length !== 1) return null;
  const [row] = matches;
  const ids = facts?.drain?.folders?.get(row.id);
  if (!ids || facts.permissionConflicts.has(row.id) || ids.some((key) => facts.drain.shared.has(key.toLowerCase()))) return null;
  return row;
}

// The sidebar can narrow a recorded permission, never grant it. Keep the
// strictest restriction across the entry and its nested session.
export function permissionLimits(...sources) {
  let manual = false;
  for (const source of sources) {
    if (!source) continue;
    if (source.mode != null && !['autopilot', 'interactive'].includes(source.mode)) return { readOnly: true };
    if ([source.readOnly, source.read_only].some((flag) => flag && flag !== 'false')) return { readOnly: true };
    for (const mode of [source.permissionMode, source.permission_mode]) {
      if (mode == null || mode === 'allow-all' || mode === 'on') continue;
      if (mode !== 'manual') return { permissionMode: str(mode) ?? 'unknown' };
      manual = true;
    }
  }
  return manual ? { permissionMode: 'manual' } : {};
}

function workspaceRow(d, now, workspace, meta) {
  const session = meta.session;
  const binding = arr(workspace.checkoutBindings)[0];
  const openPr = arr(workspace.repoContexts).map((c) => (isRecord(c.createdPullRequest) ? c.createdPullRequest : null)).find((pr) => pr && !/^(merged|closed)$/i.test(str(pr.state) ?? ''));
  return fullRow(d, now, meta.id, {
    name: meta.name, kind: 'workspace', workspaceId: meta.workspaceId, ...(meta.projectSessionId ? { projectSessionId: meta.projectSessionId } : {}), ...(meta.aliases ? { aliases: meta.aliases } : {}),
    workspaceType: str(workspace.workspaceType), project: str(workspace.projectName), projectId: str(workspace.projectId), projectRepo: str(binding?.repoFullName), branch: str(workspace.branch), path: str(workspace.displayPath),
    createdAt: str(workspace.createdAt), creatorSessionId: str(workspace.creatorSessionId), parentSessionId: null,
    coordinatingCreatorSessionId: str(workspace.coordinatingCreatorSessionId), wasInterrupted: session.wasInterrupted === true,
    isRunning: session.isRunning === true, remote: [workspace, session].some((entry) =>
      (str(entry.hostId) ?? 'local') !== 'local' || (str(entry.executionLocation) ?? 'local') !== 'local' ||
      entry.executionLocation?.kind === 'remote' || Boolean(entry.executionLocation?.remote)),
    updatedAt: str(session.updatedAt) ?? str(workspace.updatedAt),
    ...permissionLimits(workspace, session),
    ...(openPr ? { openPullRequest: str(openPr.htmlUrl) ?? `#${String(openPr.number)}` } : {}),
    ...(meta.archived ? { archived: true } : {}),
    ...(session.sessionAutomation || workspace.agentMergeEnabled === true ? { automation: true } : {}),
  }, session.isRunning === true);
}

function chatRow(d, now, chat, meta) {
  return fullRow(d, now, meta.id, {
    name: meta.name, kind: 'chat', workspaceId: null, ...(meta.projectSessionId ? { projectSessionId: meta.projectSessionId } : {}), ...(meta.aliases ? { aliases: meta.aliases } : {}),
    workspaceType: null, project: null, projectId: null, projectRepo: null, branch: null, path: null,
    createdAt: str(chat.createdAt), creatorSessionId: null, coordinatingCreatorSessionId: str(chat.coordinatingCreatorSessionId), parentSessionId: str(chat.parentSessionId),
    wasInterrupted: chat.wasInterrupted === true,
    isRunning: chat.isRunning === true, remote: (str(chat.executionLocation) ?? 'local') !== 'local', updatedAt: str(chat.updatedAt),
    ...permissionLimits(chat, chat.session),
    ...(meta.archived ? { archived: true } : {}),
    ...(chat.sessionAutomation || chat.session?.sessionAutomation ? { automation: true } : {}),
  }, chat.isRunning === true);
}

// Live sidebar rows (with history state) plus lightweight archived metadata from one sidebar exchange, never reading archived histories.
export async function rowsWithArchivedMeta(d, now = d.now(), { drain = false, saved = false } = {}) {
  const { workspaces, chats, facts } = await sidebarItems(d, { drain, saved });
  const live = [];
  const archived = [];
  const liveIds = new Set();
  const archivedSeen = new Set();
  const stripSession = ({ session: _s, ...meta }) => meta;
  for (const workspace of workspaces) {
    const meta = workspaceMeta(workspace);
    if (!meta) continue;
    if (meta.archived) {
      if (!archivedSeen.has(meta.id)) { archivedSeen.add(meta.id); archived.push(stripSession(meta)); }
      continue;
    }
    if (liveIds.has(meta.id)) continue;
    liveIds.add(meta.id);
    live.push(workspaceRow(d, now, workspace, meta));
  }
  for (const chat of chats) {
    const meta = chatMeta(chat);
    if (!meta) continue;
    if (meta.archived) {
      if (!archivedSeen.has(meta.id)) { archivedSeen.add(meta.id); archived.push(meta); }
      continue;
    }
    if (liveIds.has(meta.id)) continue;
    liveIds.add(meta.id);
    live.push(chatRow(d, now, chat, meta));
  }
  if (facts) LISTED.set(live, facts);
  return { live, archived };
}

// Wake routing needs archived predecessors as well as the live rows' original identity checks. It reads the app's saved list when the
// watch has a live connection. The app can still call a session running after its turn ended when the saved row
// doesn't. A wake may go to either. One whose saved row is idle and whose history stops mid-turn is stuck, and held. Archiving passes
// saved: false, since it must not take a session the app still runs.
export async function rowsForWakes(d, now, options) {
  const { live, archived } = await rowsWithArchivedMeta(d, now, { saved: true, ...options });
  const listed = [...live, ...archived];
  LISTED.set(listed, { drain: listedForDrain(live) });
  return listed;
}

// Every session in the app's sidebar (not archived, unless `archived` asks for those too, each marked archived: true), with its state, what the state rests on, and what its history says it
// waits on. Throws ShepherdError when the app is not serving.
// `saved` is for a caller that only looks: a watch then reads the app's saved list, not its one answer for each connection. The app can
// still call a session running after its turn ended (a shell it left, say) when the saved row doesn't, so never archive on it.
// `fresh` asks the app on a connection of its own, since one that has given a list gives no other.
const SAVED = new WeakSet();
export const fromSavedList = (listed) => SAVED.has(listed);
export async function rows(d, now = d.now(), { archived = false, saved = false, fresh = false } = {}) {
  const { workspaces, chats, facts, saved: kept } = await sidebarItems(d, { saved: saved && !archived, fresh });
  const out = [];
  const seen = new Set();
  for (const workspace of workspaces) {
    if (workspace.archivedAt && !archived) continue;
    const meta = workspaceMeta(workspace);
    if (!meta || seen.has(meta.id)) continue;
    seen.add(meta.id);
    out.push(workspaceRow(d, now, workspace, meta));
  }
  for (const chat of chats) {
    if (chat.archivedAt && !archived) continue;
    const meta = chatMeta(chat);
    if (!meta || seen.has(meta.id)) continue;
    seen.add(meta.id);
    out.push(chatRow(d, now, chat, meta));
  }
  if (facts) LISTED.set(out, facts);
  if (kept) SAVED.add(out);
  return out;
}

// The ids of the sessions the app has archived, which hold no runtime.
export async function archivedIds(d) {
  const { workspaces, chats } = await sidebarItems(d);
  const ids = [];
  for (const workspace of workspaces) {
    const meta = workspaceMeta(workspace);
    if (meta?.archived) ids.push(meta.id);
  }
  for (const chat of chats) {
    const meta = chatMeta(chat);
    if (meta?.archived) ids.push(meta.id);
  }
  return ids;
}
