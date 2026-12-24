// The app's sessions as its sidebar lists them, each with what its own history says it is doing. The sidebar comes over the
// app's socket (list_workspaces, list_general_chat_sessions), which is where the coordinator, pull request and automation
// fields are. The history's tail says whether the session is working, waiting on a person, stuck, or idle.
import fs from 'node:fs';
import { APP_DOWN, ShepherdError, SidebarTimeout } from './error.mjs';
import { readTail } from './history.mjs';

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
// A listing that left nothing out. Most readers can live with a listing that drops an entry it cannot read; caller
// attribution cannot, since the entry left out may be the one holding a lock. So a listing is marked whole only when
// both lists answered in full (no error, no partial or truncated list, no page left) and every entry is a session with
// a usable id, or a workspace the app says has none: session null and no other id. A workspace whose session is just
// missing may not be loaded yet, so it does not count as empty.
const WHOLE = new WeakSet();
const answered = (f) => !f.error && !f.error_code && f.ok !== false && f.success !== false && !f.partial && !f.truncated
  && !f.has_more && !f.hasMore && !f.next_cursor && !f.nextCursor;
const noSession = (w) => w.session === null && w.sessionId == null && w.activeSessionId == null && w.projectSessionId == null
  && [w.sessionIds, w.sessionAliases].every((ids) => ids == null || (Array.isArray(ids) && !ids.length));
// The rows keep only the first of two live entries with one id, so a second, with ids of its own, is left out too.
const unique = (metas) => {
  const ids = metas.filter((m) => m && !m.archived).map((m) => m.id);
  return new Set(ids).size === ids.length;
};
// The one rule for whether the app's two list frames, list_workspaces and list_general_chat_sessions, left nothing out.
export const listingWhole = (workspaces, chats) => isRecord(workspaces) && isRecord(chats) && answered(workspaces) && answered(chats)
  && Array.isArray(workspaces.workspaces) && workspaces.workspaces.every((w) => isRecord(w)
    && (w.session === undefined || w.session === null || isRecord(w.session)) && (workspaceMeta(w) || noSession(w)))
  && Array.isArray(chats.sessions) && chats.sessions.every((c) => isRecord(c) && chatMeta(c))
  && unique([...workspaces.workspaces.map(workspaceMeta), ...chats.sessions.map(chatMeta)]);
export const listedWhole = (listed) => WHOLE.has(listed);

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
export async function lookupSessionIds(d, value, { prefixMin = 8, exactOnly = false } = {}) {
  const wanted = str(value)?.trim() ?? '';
  if (!wanted || !SESSION_ID.test(wanted) || typeof d?.sql !== 'function') return [];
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
      return Array.isArray(res) ? res : [];
    } catch {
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
    if (type === 'abort' && str(data.reason) && data.reason !== 'user_initiated') continue;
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

async function sidebarItems(d) {
  let opened = false;
  // Neither list request carries an ID, so an error with a request ID belongs to another operation.
  const refused = (f) => f.type === 'socket_error' || (f.type === 'error' && !f.request_id);
  const got = await d.exchange([{ type: 'list_workspaces' }, { type: 'list_general_chat_sessions' }], {
    beforeSend: () => { opened = true; return true; },
    keep: (f) => refused(f) || /^(server_hello|workspace_list|general_chat_sessions_list)$/.test(String(f.type)),
    done: (f, all) => refused(f) || (all.some((f) => f.type === 'workspace_list') && all.some((f) => f.type === 'general_chat_sessions_list')),
    waitMs: REQUEST_WAIT_MS,
  });
  const workspaces = got.find((f) => f.type === 'workspace_list');
  const chats = got.find((f) => f.type === 'general_chat_sessions_list');
  if (!workspaces || !chats) {
    const failure = got.find(refused);
    const connected = opened || workspaces || chats || got.some((f) => f.type === 'server_hello');
    if (connected && !failure) throw new SidebarTimeout();
    const problem = str(failure?.message) ?? str(failure?.error?.message) ?? str(failure?.error) ?? str(failure?.reason) ?? str(failure?.detail)
      ?? (failure?.type === 'error' ? 'the GitHub Copilot app refused to list its sessions'
        : connected ? 'lost the connection to the GitHub Copilot app before it listed its sessions' : 'could not reach the GitHub Copilot app');
    throw new ShepherdError({ code: 'sidebar-unlisted', problem, fix: APP_DOWN });
  }
  return { workspaces: arr(workspaces.workspaces), chats: arr(chats.sessions), whole: listingWhole(workspaces, chats) };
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

function workspaceRow(d, now, workspace, meta) {
  const session = meta.session;
  const binding = arr(workspace.checkoutBindings)[0];
  const openPr = arr(workspace.repoContexts).map((c) => (isRecord(c.createdPullRequest) ? c.createdPullRequest : null)).find((pr) => pr && !/^(merged|closed)$/i.test(str(pr.state) ?? ''));
  return fullRow(d, now, meta.id, {
    name: meta.name, kind: 'workspace', workspaceId: meta.workspaceId, ...(meta.projectSessionId ? { projectSessionId: meta.projectSessionId } : {}), ...(meta.aliases ? { aliases: meta.aliases } : {}),
    workspaceType: str(workspace.workspaceType), project: str(workspace.projectName), projectId: str(workspace.projectId), projectRepo: str(binding?.repoFullName), branch: str(workspace.branch), path: str(workspace.displayPath),
    createdAt: str(workspace.createdAt), creatorSessionId: str(workspace.creatorSessionId), parentSessionId: null,
    coordinatingCreatorSessionId: str(workspace.coordinatingCreatorSessionId), wasInterrupted: session.wasInterrupted === true,
    isRunning: session.isRunning === true, remote: (str(workspace.hostId) ?? 'local') !== 'local' || (str(session.executionLocation) ?? 'local') !== 'local',
    updatedAt: str(session.updatedAt) ?? str(workspace.updatedAt),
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
    ...(meta.archived ? { archived: true } : {}),
    ...(chat.sessionAutomation || chat.session?.sessionAutomation ? { automation: true } : {}),
  }, chat.isRunning === true);
}

// Live sidebar rows (with history state) plus lightweight archived metadata from one sidebar exchange, never reading archived histories.
export async function rowsWithArchivedMeta(d, now = d.now()) {
  const { workspaces, chats, whole: complete } = await sidebarItems(d);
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
  if (complete) WHOLE.add(live);
  return { live, archived };
}

// Every session in the app's sidebar (not archived, unless `archived` asks for those too, each marked archived: true), with its state, what the state rests on, and what its history says it
// waits on. Throws ShepherdError when the app is not serving.
export async function rows(d, now = d.now(), { archived = false } = {}) {
  const { workspaces, chats, whole: complete } = await sidebarItems(d);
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
  if (complete) WHOLE.add(out);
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
