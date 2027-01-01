// The database selects possible retirees. Only the app can confirm what a session is doing now.
import fs from 'node:fs';
import zlib from 'node:zlib';
import { coordinatorOf } from './coordinator.mjs';
import { checkpoint, recentHistoryFacts, sessionActivity, stillIdle } from './delivery.mjs';
import { FIRST_MESSAGE_SCAN_BYTES, MESSAGE_HEAD_CHARS, hydrateLiveAncestors, mergeSuccessions, namedPredecessor, refreshSuccessions, successorOf } from './handoff.mjs';
import { MAX_LINE_BYTES, loopState, promptHash, readFrom } from './history.mjs';
import { parseLines, rowIds } from './rows.mjs';
import { readPending, statePath } from './store.mjs';

const ID = /^[A-Za-z0-9-]+$/;
const validId = (id) => typeof id === 'string' && ID.test(id);
// Fold lookup keys only. Diagnostics, history paths and app requests need the original IDs.
const identityKey = (id) => id?.toLowerCase();
const identityKeys = (row) => rowIds(row).map(identityKey);
const ids = (values) => values.map((id) => {
  if (!validId(id)) throw new Error('invalid session identifier in data.db');
  return `'${id}'`;
}).join(',');

const prFields = ['number', 'id', 'html_url', 'state', 'merged_at'];
const sourceHints = ['title', 'author_login', 'author_avatar_url', 'base_ref', 'head_ref'];
const parentFields = ['coordinator', 'parent', 'inline_coordinator', 'workspace_coordinator', 'creator_session_id', 'chat_parent', 'chat_coordinator',
  'side_parent', 'link_creator', 'workspace_parent_session'];
const links = [...parentFields, 'parent_workspace'];

// An identifier can occupy several fields of one row. Only matches on
// separate SQL rows conflict, even if the session ID itself is identical.
function identityConflicts(rows, claims, timers) {
  const bindings = new Map();
  for (const row of rows) {
    for (const key of new Set(identityKeys(row))) {
      if (!bindings.has(key)) bindings.set(key, []);
      bindings.get(key).push(row);
    }
  }
  const blocked = new Map();
  for (const matches of bindings.values()) {
    if (matches.length < 2 || blocked.has(identityKey(matches[0].id))) continue;
    // Two workspaces can exchange IDs with their sessions. Count each SQL
    // row once across all the keys joining this group, not once per match.
    const group = new Set(matches);
    const keys = new Set();
    const distinct = new Map();
    for (const { id, workspaceId, aliases } of group) {
      const fields = new Map();
      const match = (value, field) => {
        const key = identityKey(value);
        const others = bindings.get(key);
        if (!others || others.length < 2) return;
        if (!keys.has(key)) for (const other of others) group.add(other);
        keys.add(key);
        if (!fields.has(value)) fields.set(value, new Set());
        fields.get(value).add(field);
      };
      match(id, 'sessions.id');
      if (workspaceId) match(id, 'workspaces.session_id');
      match(workspaceId, 'workspaces.id');
      for (const alias of aliases) match(alias, 'workspace_session_aliases.session_id');
      const source = { kind: workspaceId ? 'workspace' : 'chat', sessionId: id, workspaceId,
        matches: Object.fromEntries([...fields].map(([key, names]) => [key, [...names]])) };
      distinct.set(JSON.stringify(source), source);
    }
    const sources = [...distinct.values()].sort((a, b) => a.sessionId.localeCompare(b.sessionId) || (a.workspaceId ?? '').localeCompare(b.workspaceId ?? ''));
    const identity = { keys: [...keys].sort(), rowCount: group.size, sources };
    for (const row of group) for (const key of identityKeys(row)) blocked.set(key, identity);
  }
  if (!blocked.size) return blocked;

  const dependencies = new Map();
  const link = (edges, from, to) => {
    const a = identityKey(from), b = identityKey(to);
    if (!edges.has(a)) edges.set(a, new Set());
    edges.get(a).add(b);
  };
  const connect = (a, b) => {
    link(dependencies, a, b);
    link(dependencies, b, a);
  };
  const handoffs = new Map();
  for (const [id, entry] of Object.entries(claims())) if (entry.predecessor) link(handoffs, id, entry.predecessor);
  const ancestors = new Set(rows.flatMap(identityKeys));
  for (const id of ancestors) for (const old of handoffs.get(id) ?? []) {
    connect(id, old);
    ancestors.add(old);
  }
  for (const row of rows) for (const name of rowIds(row)) connect(row.id, name);
  // A fingerprint covers the saved timer, not who its two IDs resolve to.
  for (const [target, owner] of timers) if (target && owner) connect(target, owner);
  // Archiving a parent needs evidence about its children. A child's own
  // hand-off does not need its parent, so never walk these links downhill.
  for (const row of rows) for (const parent of row.parents) {
    if (parent && dependencies.has(identityKey(parent))) link(dependencies, row.id, parent);
  }
  for (const [id, identity] of blocked) {
    for (const other of dependencies.get(id) ?? []) if (!blocked.has(other)) blocked.set(other, identity);
  }
  return blocked;
}

export function identityHold(id, identity, chatIds = null) {
  const { keys, rowCount, sources } = identity;
  const evidence = sources.map((s) => {
    const fields = Object.entries(s.matches).map(([key, names]) => `${names.join(' and ')}${keys.length > 1 || keys[0] !== key ? ` = ${key}` : ''}`);
    const kind = chatIds && !s.workspaceId && !chatIds.has(s.sessionId) ? 'unbound session' : s.kind;
    return `${kind} ${s.workspaceId ? `${s.workspaceId} (session ${s.sessionId})` : s.sessionId} via ${fields.join(', ')}`;
  });
  const depends = sources.some((s) => s.sessionId === id) ? '' : 'depends on a disputed session: ';
  const why = `${depends}${keys.join(', ')} ${keys.length === 1 ? 'matches' : 'match'} ${rowCount} rows (${sources.length} distinct): ${evidence.join('; ')}. Check these links and retry shepherd retire plan`;
  return { what: 'hold', id, reason: 'ambiguous-identity', identity, done: false, why };
}

const signature = (row) => JSON.stringify([row.id, row.workspaceId, [...row.aliases].sort()]);

// Validate columns before looking at rows: an empty context table can also
// have an unsupported shape. Only presence is needed for descriptive hints.
function prGroup(columns, table, alias, linked) {
  const has = (key) => columns.has(`${table}.${key}`);
  const links = has('created_pull_request') ? [`${alias}.created_pull_request`] : [];
  if (linked) {
    for (const role of ['created', 'source']) {
      const field = (key) => `${role}_pr_${key}`;
      const fields = prFields.map(field);
      const hints = role === 'source' ? sourceHints.map(field) : [];
      const repo = table === 'workspaces' ? field('repo_full_name') : 'repo_full_name';
      if (table === 'workspaces') hints.push(repo);
      if (table === 'workspaces' && role === 'created') hints.push(field('head_sha'));
      if (![...fields, ...hints, repo].every(has)) return null;
      const hint = hints.map((key) => `${alias}.${key} IS NOT NULL`).join(' OR ') || '0';
      links.push(`json_array(${fields.map((key) => `${alias}.${key}`).join(', ')}, (${hint}), ${alias}.${repo})`);
    }
  }
  return links.length ? `json_array(${links.join(', ')})` : null;
}

async function inventoryQuery(d) {
  const schema = await d.sql(`SELECT m.name || '.' || p.name AS field, (SELECT schema_version FROM pragma_schema_version) AS version
    FROM sqlite_schema m JOIN pragma_table_info(m.name) p
    WHERE m.name IN ('sessions','workspaces','workspace_repo_contexts','session_automations','worktrees',
      'chat_parent_links','session_side_chats','workspace_parent_links','workspace_session_aliases')`);
  const columns = new Set(schema.map((r) => r.field));
  if (!columns.has('sessions.id') || !columns.has('workspaces.id') || !columns.has('session_automations.session_id')) {
    throw new Error('data.db needs sessions, workspaces and session_automations');
  }
  const hasTable = (table) => [...columns].some((key) => key.startsWith(`${table}.`));
  const field = (table, alias, key) => columns.has(`${table}.${key}`) ? `${alias}.${key}` : 'NULL';
  const session = (key) => field('sessions', 's', key);
  const workspace = (key) => field('workspaces', 'w', key);
  const chat = (key) => field('chat_parent_links', 'cp', key);
  const side = (key) => field('session_side_chats', 'sc', key);
  const link = (key) => field('workspace_parent_links', 'wp', key);
  const nativeChats = hasTable('chat_parent_links');
  // Inline chat fields and JSON PRs belong to the older shape. Losing a
  // table or column in the linked shape must never select the older rules.
  const linked = nativeChats || hasTable('session_side_chats') || hasTable('workspace_parent_links')
    || [...columns].some((key) => /\.(?:created_pr_|source_pr_|provider_pr_|lifecycle_generation)/.test(key));
  const hasFlag = columns.has('workspaces.coordinate_with_creator');
  const required = ['session_automations.owner_session_id', 'workspaces.creator_session_id', 'workspaces.coordinating_creator_session_id'];
  if (linked) {
    required.push('chat_parent_links.session_id', 'session_side_chats.session_id', 'workspace_parent_links.child_workspace_id',
      'workspaces.lifecycle_generation', 'workspaces.coordination_generation', 'sessions.lifecycle_generation', 'chat_parent_links.coordination_generation');
  } else {
    required.push('sessions.parent_session_id', 'sessions.coordinating_creator_session_id');
  }
  const missingAuthority = required.find((key) => !columns.has(key));
  const legacyCoordinator = `coalesce(${session('coordinating_creator_session_id')}, ${session('parent_session_id')})`;
  // Structural parents can protect a live child, but do not establish that a
  // coordinator took responsibility and later retired.
  const coordinator = `CASE WHEN w.id IS NOT NULL THEN ${workspace('coordinating_creator_session_id')}
    ELSE ${nativeChats ? chat('coordinating_creator_session_id') : legacyCoordinator} END`;
  const direct = prGroup(columns, 'workspaces', 'w', linked);
  const context = prGroup(columns, 'workspace_repo_contexts', 'c', linked);
  const completePrs = !linked || (direct && columns.has('workspaces.provider_pr_badge_title'));
  const contexts = completePrs && context && columns.has('workspace_repo_contexts.workspace_id')
    ? `(SELECT json_group_array(json_object('repo', ${field('workspace_repo_contexts', 'c', 'repo_full_name')}, 'links', ${context}))
       FROM workspace_repo_contexts c WHERE c.workspace_id = w.id)`
    : !linked && !hasTable('workspace_repo_contexts') && direct ? `'[]'` : 'NULL';
  const relations = [
    ['chat_parent_links', 'cp', 'session_id', 's.id', 'parent_session_id', 'coordinating_creator_session_id'],
    ['session_side_chats', 'sc', 'session_id', 's.id', 'parent_session_id'],
    ['workspace_parent_links', 'wp', 'child_workspace_id', 'w.id', 'parent_workspace_id', 'creator_session_id'],
  ].filter(([table]) => hasTable(table));
  for (const [table, , key, , ...fields] of relations) {
    if (![key, ...fields].every((name) => columns.has(`${table}.${name}`))) throw new Error(`incomplete ${table} relationships in data.db`);
  }
  const joins = relations.map(([table, alias, key, target]) => `LEFT JOIN ${table} ${alias} ON ${alias}.${key} COLLATE NOCASE = ${target}`);
  if (hasTable('workspace_parent_links')) joins.push('LEFT JOIN workspaces pw ON pw.id COLLATE NOCASE = wp.parent_workspace_id');
  const worktrees = columns.has('worktrees.id') && columns.has('worktrees.path');
  if (worktrees) joins.push('LEFT JOIN worktrees t ON t.id = w.worktree_id');
  // A schedule or prompt can change without a new updated_at. Compare the
  // entire timer row in memory, including fields introduced by newer builds.
  const timerFields = [...columns].filter((key) => key.startsWith('session_automations.')).map((key) => key.slice('session_automations.'.length));
  if (timerFields.some((key) => !/^[a-z_][a-z0-9_]*$/i.test(key))) throw new Error('unrecognized automation schema');
  const timer = timerFields.map((key) => `'${key}', a."${key}"`).join(', ');
  const owner = columns.has('session_automations.owner_session_id') ? 'a.owner_session_id' : 'NULL';
  const hasAliases = columns.has('workspace_session_aliases.session_id') && columns.has('workspace_session_aliases.workspace_id');
  const aliases = hasAliases ? '(SELECT json_group_array(a.session_id) FROM workspace_session_aliases a WHERE a.workspace_id COLLATE NOCASE = w.id)' : `'[]'`;
  // A migration can add an authority field between discovery and dispatch.
  const select = (extra = '') => `SELECT ${extra}(SELECT schema_version FROM pragma_schema_version) AS version,
      s.id, s.title, s.session_type, s.is_running, s.was_interrupted, s.execution_location, s.updated_at,
      w.id AS workspace_id, w.project_id, w.worktree_id, w.name, w.workspace_type, w.branch, w.host_id, w.updated_at AS workspace_updated,
      w.creator_session_id, ${coordinator} AS coordinator, ${session('parent_session_id')} AS parent,
      ${session('coordinating_creator_session_id')} AS inline_coordinator,
      ${workspace('coordinating_creator_session_id')} AS workspace_coordinator,
      ${workspace('coordinate_with_creator')} AS coordinate_flag,
      ${chat('session_id')} AS chat_link, ${chat('parent_session_id')} AS chat_parent,
      ${chat('coordinating_creator_session_id')} AS chat_coordinator,
      ${side('session_id')} AS side_link, ${side('parent_session_id')} AS side_parent,
      ${link('child_workspace_id')} AS workspace_link, ${link('parent_workspace_id')} AS parent_workspace,
      ${link('creator_session_id')} AS link_creator, ${hasTable('workspace_parent_links') ? 'pw.session_id' : 'NULL'} AS workspace_parent_session,
      ${session('lifecycle_generation')} AS session_generation, ${workspace('lifecycle_generation')} AS workspace_generation,
      ${workspace('coordination_generation')} AS workspace_coordination, ${chat('coordination_generation')} AS chat_coordination,
      ${worktrees ? 't.path' : 'NULL'} AS path, ${workspace('agent_merge_enabled')} AS agent_merge,
      ${direct ?? 'NULL'} AS workspace_prs, ${contexts} AS contexts, (${workspace('provider_pr_badge_title')} IS NOT NULL) AS badge,
      ${aliases} AS aliases,
      (SELECT json_group_array(json_object(${timer}))
       FROM session_automations a WHERE a.session_id COLLATE NOCASE IN (s.id, w.id) OR ${owner} COLLATE NOCASE IN (s.id, w.id)
        ${hasAliases ? `OR a.session_id COLLATE NOCASE IN (SELECT session_id FROM workspace_session_aliases WHERE workspace_id COLLATE NOCASE = w.id)
        OR ${owner} COLLATE NOCASE IN (SELECT session_id FROM workspace_session_aliases WHERE workspace_id COLLATE NOCASE = w.id)` : ''}) AS timers,
      (s.archived_at IS NOT NULL OR w.archived_at IS NOT NULL) AS archived, coalesce(s.archived_at, w.archived_at) AS archived_at
    FROM sessions s FULL JOIN workspaces w ON w.session_id = s.id
    ${joins.join('\n    ')}`;
  const timerLinks = `(SELECT json_group_array(json_array(a.session_id, ${owner})) FROM session_automations a)`;
  const created = field('workspace_session_aliases', 'a', 'created_at');
  const aliasLinks = hasAliases ? `(SELECT json_group_array(json_array(a.session_id, a.workspace_id,
      CASE WHEN typeof(${created}) = 'text' THEN ${created} END))
    FROM workspace_session_aliases a WHERE a.workspace_id COLLATE NOCASE = w.id)` : 'NULL';
  // SQLite and JSON.parse can select different occurrences of a duplicate key.
  const repeatedLocation = `EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(s.execution_location) THEN s.execution_location END)
    WHERE key IN ('kind', 'host_id') GROUP BY key HAVING count(*) > 1)`;
  const planQuery = `${select(`w.session_id AS binding, ${aliasLinks} AS alias_links, ${repeatedLocation} AS repeated_location, `)}
    WHERE w.archived_at IS NULL AND (w.id IS NOT NULL OR s.archived_at IS NULL)`;
  return { query: select(), planQuery, timerLinks, hasAliases, hasFlag, missingAuthority, relations, version: schema[0].version };
}

function knownTimer(timer, authorization) {
  if (!validId(timer.id) || !validId(timer.session_id) || !(Date.parse(timer.updated_at) <= Date.parse(authorization.at))
    || typeof timer.prompt !== 'string' || !timer.prompt.trim() || !Object.hasOwn(timer, 'paused_at')
    || !['session', 'coordinator_subagent', 'child_subagent'].includes(timer.execution)) return false;
  const time = (n, max) => Number.isInteger(n) && n >= 0 && n <= max;
  switch (timer.interval) {
    case 'minutes': return Number.isInteger(timer.every_minutes) && timer.every_minutes > 0;
    case 'daily':
    case 'weekly': return time(timer.schedule_hour, 23) && time(timer.schedule_minute, 59)
      && (timer.interval === 'daily' || time(timer.schedule_day, 6));
    case 'cron': return typeof timer.cron_expression === 'string' && timer.cron_expression.trim().split(/\s+/).length === 5;
    case 'once': return Number.isFinite(Date.parse(timer.run_at ?? timer.next_run_at));
    default: return false;
  }
}

// Store only the digest. Neither SQL column order nor timer enumeration order
// should invalidate an otherwise identical authorization.
export function timerFingerprint(row, authorization) {
  if (!row?.timers?.length || row.inventory.agent_merge || !row.timers.every((timer) => knownTimer(timer, authorization))) return null;
  const timers = row.timers.map((timer) => JSON.stringify(timer, Object.keys(timer).sort())).sort();
  return promptHash(JSON.stringify(timers));
}

function linkedPr(row) {
  const active = (value) => {
    if (value === null) return false;
    if (typeof value === 'string') return !/^(closed|merged)$/i.test(JSON.parse(value)?.state);
    if (!Array.isArray(value) || value.length !== 7) return true;
    const [number, id, url, state, mergedAt, hint, repo] = value;
    if (!hint && [number, id, url, state, mergedAt].every((v) => v === null)) return false;
    if (number === null && id === null && url === null) return true;
    if ([number, id].some((n) => n !== null && (!Number.isSafeInteger(n) || n <= 0))) return true;
    if (url !== null) {
      const match = /^https:\/\/[^/\s]+\/([^/\s]+\/[^/\s]+)\/pull\/([1-9]\d*)\/?$/.exec(url);
      if (!match || (number !== null && String(number) !== match[2]) || (repo !== null && repo.toLowerCase() !== match[1].toLowerCase())) return true;
    }
    return !/^(closed|merged)$/i.test(state)
      || (mergedAt !== null && !Number.isFinite(Date.parse(mergedAt)));
  };
  try {
    const direct = JSON.parse(row.workspace_prs);
    const contexts = JSON.parse(row.contexts);
    if (row.badge || !Array.isArray(contexts) || (!direct && !contexts.length)) return true;
    if (direct && direct.some(active)) return true;
    return contexts.some(({ repo, links }) => (links.some(Array.isArray) && !repo) || links.some(active));
  } catch { return true; }
}

function fromDb(r) {
  const aliases = JSON.parse(r.aliases);
  const timers = JSON.parse(r.timers);
  const workspace = r.workspace_id !== null;
  if (!validId(r.id) || (workspace && !validId(r.workspace_id)) || !Array.isArray(aliases) || !aliases.every(validId)
    || (r.coordinator !== null && !validId(r.coordinator))) throw new Error('incomplete session identity in data.db');
  const unknown = r.archived !== 0 || ![0, 1].includes(r.is_running) || r.was_interrupted !== 0
    || !Array.isArray(timers) || !Number.isFinite(Date.parse(r.updated_at))
    || (workspace ? !r.session_type || r.session_type === 'general_chat' || !r.workspace_type || ![0, 1].includes(r.agent_merge) || !Number.isFinite(Date.parse(r.workspace_updated))
      : r.session_type !== 'general_chat');
  return {
    id: r.id, aliases, name: r.name || r.title || r.id, kind: workspace ? 'workspace' : 'chat',
    workspaceId: r.workspace_id, projectId: r.project_id, workspaceType: r.workspace_type, branch: r.branch, path: r.path,
    coordinatingCreatorSessionId: r.coordinator, parentSessionId: r.chat_parent ?? r.side_parent ?? r.parent, creatorSessionId: r.creator_session_id,
    updatedAt: Date.parse(r.workspace_updated) > Date.parse(r.updated_at) ? r.workspace_updated : r.updated_at,
    timers, automation: Boolean(timers?.length || r.agent_merge), openPullRequest: workspace && linkedPr(r),
    remote: r.execution_location !== 'local' || (workspace && (r.host_id ?? 'local') !== 'local'),
    isRunning: r.is_running === 1, wasInterrupted: r.was_interrupted !== 0,
    state: unknown ? 'stopped' : r.is_running ? 'working' : 'idle', inventory: r,
  };
}

// A previous interaction can finish after a new prompt has been queued. A
// completed turn must have started after that prompt, for the same interaction.
export function finished(lines, id, size, quietBefore) {
  const facts = recentHistoryFacts(lines, id, size);
  if (!facts?.turnEnded || facts.turnActive || facts.loopCut || !(Date.parse(facts.lastActivity) <= quietBefore)
    || loopState(lines).working) return false;
  const events = parseLines(lines).filter((e) => e.agentId === undefined);
  const prompt = events.findLastIndex((e) => e.type === 'user.message');
  const start = events.findLastIndex((e) => e.type === 'assistant.turn_start');
  const end = events.findLastIndex((e) => e.type === 'assistant.turn_end');
  if (prompt < 0 || start <= prompt || end <= start) return false;
  const times = [prompt, start, end].map((i) => Date.parse(events[i].timestamp));
  if (!(times[0] <= times[1] && times[1] <= times[2] && times[2] <= quietBefore)) return false;
  const interaction = events[prompt].data?.interactionId;
  if (interaction && events[start].data?.interactionId !== interaction) return false;
  const run = events[start].data?.interactionId;
  return events.slice(start).every((e) => !e.data?.interactionId || e.data.interactionId === run);
}

// A running heir may already be on another job. Prove that it answered the
// actual hand-off before a second prompt, not just that some turn ended.
function completedHandoff(d, id, predecessor) {
  let skipped = false;
  const { lines, offset } = readFrom(d.historyPath(id), 0, FIRST_MESSAGE_SCAN_BYTES, undefined, () => { skipped = true; });
  if (skipped) return false;
  let marker = null, end = -1;
  for (const [i, line] of lines.entries()) {
    const [event] = parseLines([line]);
    if (!event) return false;
    if (event.agentId !== undefined) continue;
    if (event.type === 'user.message') {
      if (marker) break;
      marker = namedPredecessor(event.data?.content ?? '', id, () => null);
      if (marker?.marker !== 'structured' || marker.predecessor !== predecessor) return false;
    }
    if (marker && event.type === 'assistant.turn_end') end = i;
  }
  return end >= 0 && finished([...lines.slice(0, end + 1), ''], id, offset, d.now());
}

export async function runtimeReady(d, row, observed) {
  if (row.remote || row.state === 'stopped' || readPending(d)[row.id]) return false;
  const { live, items } = observed ?? await sessionActivity(d, row.id, 1000, true);
  if (items?.length !== 0 || live?.type !== 'session_liveness_result' || live.was_interrupted || live.awaiting_input || live.awaiting_user_input
    || live.awaiting_plan_approval || live.awaiting_permission || live.stopped || live.archived) return false;
  if (row.isRunning) return live.status === 'responsive' && live.is_running === true;
  return (live.status === 'responsive' && live.is_running === false)
    || (live.status === 'idle_without_runtime' && (live.is_running === false || live.is_running === undefined));
}

// A missing cache is normal on first run. A damaged or disappearing cache is
// not evidence that a coordinator has no successors.
function claimRecords(d, seen, preview) {
  const read = (key) => {
    const file = statePath(d, key);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat && !seen.has(key)) return {};
    if (!stat?.isFile() || stat.size > 4 * 1024 * 1024) throw new Error(`cannot verify ${key}`);
    const sessions = JSON.parse(fs.readFileSync(file, 'utf8'))?.sessions;
    if (!sessions || typeof sessions !== 'object' || Array.isArray(sessions)
      || Object.entries(sessions).some(([id, entry]) => !validId(id) ||
        !(validId(entry?.predecessor) || (key === 'successions' && entry?.predecessor === null)))) throw new Error(`invalid ${key}`);
    seen.add(key);
    return sessions;
  };
  const lineage = read('lineage'), successions = read('successions');
  // The preview must retain both sides of a conflict and resolve them
  // against the requested owner, rather than fail unrelated coordinators.
  if (preview) {
    preview.saved = [lineage, successions];
    return mergeSuccessions(lineage, successions);
  }
  for (const [id, entry] of Object.entries(successions)) {
    if (entry.predecessor && lineage[id]?.predecessor && entry.predecessor !== lineage[id].predecessor) throw new Error('conflicting succession records');
  }
  return mergeSuccessions(lineage, successions);
}

// Only our own classifications may leave the reader. A filesystem or
// callback error can carry a path or part of the message, even in its code.
class KickoffFailure extends Error {
  constructor(cause) { super('cannot verify a session kickoff', { cause }); }
}
export const kickoffCause = (error) => error instanceof KickoffFailure ? error.cause : 'read-error';

// Unlike readFrom, never skip an oversized line or replace invalid UTF-8:
// either could hide the first claim. Keep only one event across chunks.
// `log` is an open file, or the bytes of a log that was packed.
export function* kickoffLines(log, length) {
  let parts = [], bytes = 0;
  for (let pos = 0; pos < length;) {
    const size = Math.min(16 * 1024, length - pos);
    const chunk = Buffer.isBuffer(log) ? log.subarray(pos, pos + size) : Buffer.allocUnsafe(size);
    if (!Buffer.isBuffer(log) && fs.readSync(log, chunk, 0, size, pos) !== size) throw new Error('session kickoff changed');
    pos += chunk.length;
    for (let start = 0; start < chunk.length;) {
      const end = chunk.indexOf(10, start);
      const part = chunk.subarray(start, end < 0 ? chunk.length : end);
      bytes += part.length;
      if (bytes > MAX_LINE_BYTES) throw new KickoffFailure('first-event-oversize');
      if (end < 0) { parts.push(part); break; }
      yield parts.length ? Buffer.concat([...parts, part], bytes) : part;
      parts = [];
      bytes = 0;
      start = end + 1;
    }
  }
  if (bytes) throw new KickoffFailure('parse-error');
}

export const kickoffStamp = (stat) => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;

// The whole lines at the start of a log that archiving packed. A first message
// further in than this counts as no log, as every packed one once did.
const PACKED_BYTES = 64 * 1024;
function unpackedStart(fd, size) {
  const packed = Buffer.allocUnsafe(Math.min(size, PACKED_BYTES));
  if (fs.readSync(fd, packed, 0, packed.length, 0) !== packed.length) throw new Error('session kickoff changed');
  const log = zlib.gunzipSync(packed, { finishFlush: zlib.constants.Z_SYNC_FLUSH });
  return size > PACKED_BYTES ? log.subarray(0, log.lastIndexOf(10) + 1) : log;
}

// Dispatch keeps its conservative 64 KiB window and 64 MiB pass budget.
// A read-only preview limits the first user event, not its position in the log.
export function kickoffReader(d, { preview = false } = {}) {
  const cache = new Map();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let remaining = 64 * 1024 * 1024;
  return (id) => {
    let file = d.historyPath(id);
    let stat = fs.lstatSync(file, { throwIfNoEntry: false });
    const packed = !stat;
    if (packed) stat = fs.lstatSync(file += '.gz', { throwIfNoEntry: false });
    if (!stat) throw new KickoffFailure(cache.has(id) ? 'read-error' : 'no-log');
    const stamp = kickoffStamp(stat);
    const hit = cache.get(id);
    if (hit?.stamp === stamp) return hit.head;
    const length = preview ? stat.size : Math.min(stat.size, 64 * 1024);
    if (!stat.isFile() || (!preview && length > remaining)) throw new KickoffFailure('read-error');
    if (!preview) remaining -= length;
    const fd = fs.openSync(file, 'r');
    let head;
    try {
      let identified = false;
      const log = packed ? unpackedStart(fd, stat.size) : fd;
      for (const line of kickoffLines(log, packed ? log.length : length)) {
        let event;
        try { event = JSON.parse(decoder.decode(line)); }
        catch { throw new KickoffFailure('parse-error'); }
        if (typeof event?.type !== 'string' || !event.type) throw new KickoffFailure('parse-error');
        const { agentId } = event;
        if (agentId !== undefined) {
          if (typeof agentId !== 'string' || !agentId.trim() || !agentId.isWellFormed() || agentId.includes('\uFFFD')) {
            throw new KickoffFailure('not-session-owned');
          }
          continue;
        }
        if (event.type === 'session.start' || event.type === 'session.resume') {
          if (event.data?.sessionId !== id) throw new KickoffFailure('not-session-owned');
          identified = true;
          continue;
        }
        if (!identified) throw new KickoffFailure('not-session-owned');
        if (event.type !== 'user.message') continue;
        if (line.length > FIRST_MESSAGE_SCAN_BYTES) throw new KickoffFailure('first-event-oversize');
        const text = event.data?.content;
        if (typeof text !== 'string' || !text.trim() || !text.isWellFormed() || text.includes('\uFFFD')
          || typeof event.timestamp !== 'string' || !Number.isFinite(Date.parse(event.timestamp))) throw new KickoffFailure('parse-error');
        // A slice can pin the whole message. Copy just the UTF-16 units,
        // even if the prefix ends between the halves of a surrogate pair.
        head = Buffer.from(text.slice(0, MESSAGE_HEAD_CHARS), 'utf16le').toString('utf16le');
        break;
      }
      if (kickoffStamp(fs.fstatSync(fd)) !== stamp || kickoffStamp(fs.lstatSync(file)) !== stamp) throw new Error('session kickoff changed');
    } finally { fs.closeSync(fd); }
    if (!head) throw new KickoffFailure(packed && stat.size > PACKED_BYTES ? 'no-log' : 'no-user-message');
    cache.set(id, { stamp, head });
    return head;
  };
}

// The preview can spend time checking an earlier checkout. Re-read just
// the two bindings and their competing names before each local interaction.
function previewGuard(d, query) {
  return async (owner, row, checkArchived = false) => {
    const names = ids([...rowIds(owner), ...rowIds(row)]);
    const matches = await d.sql(`${query} WHERE ${checkArchived ? '' : 'w.archived_at IS NULL AND'}
      (s.id COLLATE NOCASE IN (${names}) OR w.id COLLATE NOCASE IN (${names})
       OR w.session_id COLLATE NOCASE IN (${names}) OR w.id COLLATE NOCASE IN
         (SELECT workspace_id FROM workspace_session_aliases WHERE session_id COLLATE NOCASE IN (${names})))
      AND NOT EXISTS (SELECT 1 FROM workspace_session_aliases a LEFT JOIN workspaces b ON b.id = a.workspace_id
        WHERE b.id IS NULL AND a.session_id COLLATE NOCASE IN (${names}))`);
    return matches.length === 2 && [owner, row].every((expected) =>
      JSON.stringify(matches.find((r) => r.id === expected.id)) === JSON.stringify(expected.inventory));
  };
}

function previewQuery(planQuery, relations) {
  const dangling = relations.flatMap(([table, , key, , ...fields]) => fields.map((field) =>
    `SELECT 'child' AS kind, l.${field} AS id FROM ${table} l
      LEFT JOIN ${key === 'session_id' ? 'sessions' : 'workspaces'} c ON c.id COLLATE NOCASE = l.${key}
      WHERE c.id IS NULL AND l.${field} IS NOT NULL`));
  const evidence = [`SELECT 'alias' AS kind, a.session_id AS id FROM workspace_session_aliases a
    LEFT JOIN workspaces w ON w.id = a.workspace_id WHERE w.id IS NULL`, ...dangling,
    `SELECT 'archive', name FROM archived_names WHERE name IN (SELECT name FROM active_names)`].join(' UNION ALL ');
  // Return link evidence only once, in the same SQLite snapshot as the
  // bindings. Return only archived names that also identify a live row.
  return `WITH roster AS (${planQuery}), active_names(name) AS (
      SELECT lower(id) FROM roster WHERE archived = 0
      UNION SELECT lower(workspace_id) FROM roster WHERE archived = 0
      UNION SELECT lower(a.value) FROM roster r, json_each(r.aliases) a WHERE r.archived = 0
    ), archived_names(name) AS (
      SELECT lower(id) FROM sessions WHERE archived_at IS NOT NULL
      UNION SELECT lower(id) FROM workspaces WHERE archived_at IS NOT NULL
      UNION SELECT lower(session_id) FROM workspaces WHERE archived_at IS NOT NULL
      UNION SELECT lower(a.session_id) FROM workspace_session_aliases a JOIN workspaces w
        ON w.id = a.workspace_id COLLATE NOCASE WHERE w.archived_at IS NOT NULL
    ) SELECT roster.*, CASE WHEN row_number() OVER () = 1 THEN
    (SELECT json_group_array(json_array(kind,id)) FROM (${evidence})) END AS preview_links
    FROM roster`;
}

// Model selection and opening the socket can both wait. Check the address
// again before either changing its model or sending the message.
export function guardedMessages(d, check) {
  const exchange = async (frames, options = {}) => {
    if (!frames.some((m) => m.type === 'send_message' || m.type === 'set_session_model')) return d.exchange(frames, options);
    const beforeSend = async () => (!options.beforeSend || await options.beforeSend()) && check(frames);
    if (d.exchange.supportsBeforeSend) return d.exchange(frames, { ...options, beforeSend });
    return await beforeSend() ? d.exchange(frames, options) : [];
  };
  exchange.supportsBeforeSend = true;
  return { ...d, exchange };
}

export async function retirementInventory(d, plan = null) {
  const { query, planQuery, timerLinks, hasAliases, hasFlag, missingAuthority, relations, version } = await inventoryQuery(d);
  const read = plan?.preview && hasAliases ? previewQuery(planQuery, relations) : planQuery;
  const snapshot = await d.sql(plan ? read : `${query} WHERE s.id IS NOT NULL AND s.archived_at IS NULL AND w.archived_at IS NULL`);
  if (snapshot.some((r) => r.version !== version)) throw new Error('data.db schema changed; retry shepherd retire plan');
  // A plan needs the missing and archived bindings too. Keep that evidence
  // out of candidate selection and out of the dispatch-time comparison.
  if (plan) {
    plan.records = snapshot;
    plan.missingLinks = Boolean(missingAuthority || !hasAliases);
    if (plan.preview && !plan.missingLinks) {
      plan.dangling = { alias: new Set(), child: new Set(), archive: new Set() };
      for (const record of snapshot) {
        if (record.preview_links) for (const [kind, id] of JSON.parse(record.preview_links)) {
          if (validId(id)) plan.dangling[kind].add(identityKey(id));
        }
        delete record.preview_links;
      }
    }
  }
  const records = plan ? snapshot.filter((r) => r.id !== null && r.archived === 0)
    .map(({ binding, alias_links, repeated_location, ...record }) => record) : snapshot;
  const seen = plan?.preview?.seen ?? new Set();
  const saved = claimRecords(d, seen, plan?.preview);
  const rows = records.map(fromDb);
  const missingAliases = !hasAliases && rows.some((row) => row.workspaceId);
  const signatures = new Map();
  for (const row of rows) {
    const key = signature(row);
    signatures.set(key, (signatures.get(key) ?? 0) + 1);
    row.parents = links.map((field) => row.inventory[field]);
  }
  let fresh;
  const claims = () => fresh ??= refreshSuccessions(d, rows.map((row) => row.id), { write: false });
  if (plan?.preview && !plan.missingLinks) {
    plan.current = previewGuard(d, query);
    plan.claims = await plan.preview.claims(rows, plan.preview.saved);
  }
  const timers = rows.flatMap((row) => row.timers.map((timer) => [timer.session_id, timer.owner_session_id]));
  const conflicts = identityConflicts(rows, () => plan?.preview ? plan.claims ?? saved : mergeSuccessions(saved, claims()), timers);
  const owners = new Map();
  const sessions = new Map();
  for (const row of rows) {
    const conflict = conflicts.get(identityKey(row.id));
    if (conflict) {
      // Keep a live, non-actionable identity for lineage and drain checks.
      // Do not select a workspace, title, timer or state from either source.
      if (!sessions.has(row.id)) {
        sessions.set(row.id, { id: row.id, aliases: [], state: 'stopped', identityHold: conflict });
      }
      sessions.get(row.id).aliases.push(...rowIds(row));
      continue;
    }
    sessions.set(row.id, row);
    for (const key of identityKeys(row)) owners.set(key, row);
  }
  const listed = [...sessions.values()];
  const kickoff = kickoffReader(d);
  let unresolvedOwnership = null;
  // Equivalent parent references can prove presence even if another alias
  // is disputed. Never add the disputed row to the actionable owners.
  const parentNames = new Map();
  for (const group of Map.groupBy(rows, (row) => identityKey(row.id)).values()) {
    const id = identityKey(group[0].id), workspace = identityKey(group[0].workspaceId);
    const conflict = conflicts.get(id);
    if (group.length === 1 && workspace && conflict && !conflict.keys.includes(workspace) && !conflict.keys.includes(id)) parentNames.set(workspace, id);
  }
  for (const row of listed) {
    if (row.identityHold) continue;
    const record = row.inventory;
    const canonical = (id) => {
      const key = identityKey(id);
      return owners.get(key)?.id ?? parentNames.get(key) ?? (conflicts.has(key) ? key : id);
    };
    row.coordinatingCreatorSessionId = canonical(record.coordinator);
    row.relatedParents = new Set(parentFields.map((field) => record[field]).filter((id) => id !== null).map(canonical));
    if (record.parent_workspace && owners.has(identityKey(record.parent_workspace))) row.relatedParents.add(canonical(record.parent_workspace));
    const flagConflict = hasFlag && row.workspaceId && record.coordinate_flag !== Number(Boolean(record.coordinator));
    if (flagConflict || row.relatedParents.size > 1 || row.relatedParents.has(row.id) || [...row.relatedParents].some((id) => !validId(id))
      || (record.workspace_link && (!record.parent_workspace || !record.workspace_parent_session))
      || (record.side_link && !record.side_parent) || (row.workspaceId && (record.chat_link || record.side_link))) {
      row.state = 'stopped';
      plan?.excluded.set(row.id, 'unverified-links');
    }
  }

  // Check dependants first. The last probe is always the session about to leave.
  // Read its bindings again after the probes: a workspace can switch sessions while git runs.
  async function verify(row, { successor, chain = [], children = [], destinations = [], quietBefore = d.now(), orphan = false, authorization, checkWork, explain } = {}) {
    const keep = (why) => { explain?.(why); return false; };
    if (row.identityHold) return false;
    // Only orphan checks and size requests need to resolve the coordinator.
    // Keep that decision separate from the child's identity as a destination.
    const coordinator = identityKey(row.inventory.coordinator);
    const blockedByCoordinator = (holds) => {
      if (successor || !coordinator) return false;
      row.coordinatorHold ??= holds.get(coordinator);
      return row.coordinatorHold && !row.isRunning;
    };
    if (blockedByCoordinator(conflicts)) return false;
    if (checkWork && missingAliases) return keep('could not verify workspace aliases');
    if (checkWork && missingAuthority) return keep(`could not verify retirement authority: data.db lacks ${missingAuthority}`);
    if (orphan && unresolvedOwnership) return keep(unresolvedOwnership);
    // An applied pass may have just created its first claim records.
    if (orphan && seen.size < 2) claimRecords(d, seen);
    if (row.automation && (orphan || successor)) {
      if (!authorization?.timerFingerprint || timerFingerprint(row, authorization) !== authorization.timerFingerprint) return false;
    }
    const hops = chain.slice(1).map((id) => owners.get(identityKey(id))).filter(Boolean);
    const related = new Set([...children, ...hops, row]);
    const stamps = new Map();
    for (const item of related) {
      const stamp = checkpoint(d, item.id);
      if (!stamp?.identity) return keep(`could not read the history of session ${item.id.slice(0, 8)}`);
      stamps.set(item, stamp);
      const hop = chain.indexOf(item.id);
      if (hop > 0 && !completedHandoff(d, item.id, chain[hop - 1])) return false;
      if (item.isRunning && hop > 0) {
        const current = recentHistoryFacts(d.history(item.id).lines, item.id, stamp.offset);
        if (!current || current.awaiting) return false;
      } else if (!item.isRunning && !finished(d.history(item.id).lines, item.id, stamp.offset, item === row ? quietBefore : d.now())) {
        return keep(`could not confirm that session ${item.id.slice(0, 8)} finished its last turn and stayed idle long enough`);
      }
      if (!await runtimeReady(d, item)) return keep(`could not confirm the activity and empty queue of session ${item.id.slice(0, 8)}`);
    }
    if (checkWork) {
      if (!await checkWork()) return false;
      // A queued message need not have reached the log or the database yet.
      for (const item of related) if (!await runtimeReady(d, item)) return keep(`the activity or queue of session ${item.id.slice(0, 8)} changed or could not be rechecked`);
    }
    const names = ids(rowIds(row));
    const parent = orphan ? ids([row.inventory.coordinator]) : null;
    // A workspace whose session record is missing still counts as a possible child.
    const checkChildren = orphan || successor;
    const childLinks = links.map((key) => `${key} COLLATE NOCASE IN (${names})`).join(' OR ');
    // A dangling link cannot prove its child idle. Use the same snapshot as
    // the final identity check, including links that appeared during Git I/O.
    const missingChild = relations.map(([table, , key, , ...fields]) =>
      `EXISTS (SELECT 1 FROM ${table} l LEFT JOIN ${key === 'session_id' ? 'sessions' : 'workspaces'} child ON child.id COLLATE NOCASE = l.${key}
        WHERE child.id IS NULL AND (${fields.map((field) => `l.${field} COLLATE NOCASE IN (${names})`).join(' OR ')}))`).join(' OR ');
    const childCheck = checkChildren && missingChild ? `, (${missingChild}) AS missing_child` : '';
    // A restored session or new alias can collide without changing the
    // candidate itself. Check the same snapshot for every dispatch path.
    const roster = `, CASE WHEN id = '${row.id}' THEN json_object('timers', json(${timerLinks}),
      'rows', json((SELECT json_group_array(json_array(id, workspace_id, json(aliases), ${links.join(',')}))
        FROM (${query}) WHERE id IS NOT NULL AND archived = 0))) END AS live_ids`;
    const current = await d.sql(`SELECT *${roster}${childCheck} FROM (${query}) WHERE id IN (${ids([...related].map((item) => item.id))})
      ${checkChildren ? `OR (archived = 0 AND (${childLinks}))` : ''}
      ${parent ? `OR id COLLATE NOCASE IN (${parent}) OR workspace_id COLLATE NOCASE IN (${parent})` : ''}`);
    if (current.some((r) => r.missing_child)) return keep('a child link has no matching session or workspace; no archive request was sent');
    const snapshot = JSON.parse(current.find((r) => r.live_ids)?.live_ids ?? 'null');
    if (!snapshot) return keep('the session left the live inventory; retry shepherd retire plan');
    const rosterRows = snapshot.rows.map(([id, workspaceId, aliases, ...parents]) => {
      if (!validId(id) || (workspaceId !== null && !validId(workspaceId)) || !Array.isArray(aliases) || !aliases.every(validId)) throw new Error('incomplete live session identity');
      return { id, workspaceId, aliases, parents };
    });
    let liveClaims;
    const disputed = identityConflicts(rosterRows, () => {
      // A restored session or a pending first message can claim a hand-off during a probe.
      const previous = claims();
      const changed = rosterRows.filter((item) => previous[item.id]?.pending || !signatures.has(signature(item))).map((item) => item.id);
      const current = changed.length ? mergeSuccessions(previous, refreshSuccessions(d, changed, { write: false })) : previous;
      liveClaims = mergeSuccessions(current, claimRecords(d, seen));
      return liveClaims;
    }, snapshot.timers);
    if (disputed.size) {
      for (const item of listed) item.identityHold ??= disputed.get(identityKey(item.id));
      if (!successor && coordinator) {
        const target = coordinatorOf(row, rosterRows, { d, successorOf: (id) => successorOf(id, liveClaims) });
        if (target?.id) row.coordinatorHold ??= disputed.get(identityKey(target.id));
      }
    }
    if (destinations.some((id) => disputed.has(identityKey(id)))) return false;
    if (blockedByCoordinator(disputed)) return false;
    if (row.identityHold || [...related].some((item) => item.identityHold) || chain.some((id) => disputed.has(identityKey(id)))) return false;
    // The initial hand-off check cannot see a rival added while the app
    // answered. Read fresh kickoffs for new, rebound and disputed identities.
    const rivals = successor ? rosterRows.filter((item) => disputed.has(identityKey(item.id)) || !signatures.has(signature(item))) : [];
    if (orphan || rivals.length) {
      const live = new Set(rosterRows.flatMap(rowIds));
      const liveKeys = new Set([...live].map(identityKey));
      const liveSessions = new Set(rosterRows.map((item) => item.id));
      const protectedIds = new Set(chain.flatMap((id) => identityKeys(owners.get(identityKey(id)) ?? { id })));
      if (orphan) {
        const coordinators = current.filter((r) => [r.id, r.workspace_id].some((id) => identityKey(id) === coordinator));
        if (coordinators.length !== 1 || coordinators[0].id !== row.inventory.coordinator || !Number.isFinite(Date.parse(coordinators[0].archived_at))) return keep('could not confirm that its coordinator is archived');
        const remaining = new Map(signatures);
        for (const item of rosterRows) {
          const key = signature(item);
          if (!remaining.get(key)) return keep('the live session inventory changed; retry shepherd retire plan');
          remaining.set(key, remaining.get(key) - 1);
        }
        if (!live.has(row.id) || liveKeys.has(coordinator)) return keep('the session or its coordinator changed; retry shepherd retire plan');
        const [parent] = coordinators;
        for (const key of identityKeys({ id: parent.id, workspaceId: parent.workspace_id, aliases: JSON.parse(parent.aliases) })) protectedIds.add(key);
      }
      let claims;
      try { claims = claimRecords(d, seen); } catch { return keep('could not verify the saved hand-off records'); }
      const identities = new Set([...live, ...protectedIds, ...Object.keys(claims), ...Object.values(claims).map((entry) => entry.predecessor).filter(validId)]);
      const known = (prefix) => {
        const matches = [...identities].filter((id) => id.toLowerCase().startsWith(prefix));
        if (matches.length !== 1) throw new Error('ambiguous predecessor');
        return matches[0];
      };
      let replacement = false;
      let unknown;
      const cycle = hydrateLiveAncestors(orphan ? live : new Set(rivals.flatMap(rowIds)), (id) => {
        if (replacement || unknown) return null;
        if (protectedIds.has(identityKey(id))) { replacement = true; return null; }
        // Aliases carry recorded edges, but their canonical session owns the history.
        if (live.has(id) && !liveSessions.has(id)) return claims[id];
        try {
          const head = kickoff(id);
          const claim = namedPredecessor(head, id, known);
          const markers = head.match(/^[ \t>*_`]*Succeeds:/gim);
          if (markers && (markers.length !== 1 || claim?.marker !== 'structured')) throw new Error('invalid hand-off');
          if (claim && claims[id]?.predecessor && claims[id].predecessor !== claim.predecessor) throw new Error('conflicting hand-offs');
          return claim ?? claims[id];
        } catch {
          unknown = `cannot verify the first message of session ${id.slice(0, 8)}; retry shepherd retire plan when its history is available`;
          return null;
        }
      });
      if (replacement) return keep(orphan ? 'a live replacement coordinator still owns this session' : 'a rival claims this hand-off; retry shepherd retire plan');
      if (cycle) unknown = `the hand-off chain has a cycle at ${cycle.slice(0, 8)}`;
      if (unknown) {
        const why = `could not rule out a ${orphan ? 'replacement coordinator' : 'rival hand-off'}: ${unknown}`;
        if (orphan) unresolvedOwnership = why;
        return keep(why);
      }
    }
    const active = current.filter((r) => r.archived === 0);
    const unchanged = active.length === related.size && [...related].every((item) => {
      const { live_ids: _roster, missing_child: _missing, ...found } = active.find((r) => r.id === item.id) ?? {};
      return JSON.stringify(found) === JSON.stringify(item.inventory)
        && ((!checkWork && item.isRunning) || stillIdle(d, item.id, stamps.get(item), checkpoint(d, item.id)));
    });
    return unchanged || keep('the session inventory or history changed before the archive; retry shepherd retire plan');
  }
  return { listed, verify, orphanBlocker: () => unresolvedOwnership };
}
