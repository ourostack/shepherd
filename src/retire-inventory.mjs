// The database selects possible retirees. Only the app can confirm what a session is doing now.
import fs from 'node:fs';
import { checkpoint, recentHistoryFacts, sessionActivity, stillIdle } from './delivery.mjs';
import { FIRST_MESSAGE_SCAN_BYTES, MESSAGE_HEAD_CHARS, hydrateLiveAncestors, mergeSuccessions, namedPredecessor } from './handoff.mjs';
import { loopState, promptHash, readFrom } from './history.mjs';
import { parseLines, rowIds } from './rows.mjs';
import { readPending, statePath } from './store.mjs';

const ID = /^[A-Za-z0-9-]+$/;
const validId = (id) => typeof id === 'string' && ID.test(id);
const ids = (values) => values.map((id) => {
  if (!validId(id)) throw new Error('invalid session identifier in data.db');
  return `'${id}'`;
}).join(',');

const prFields = ['number', 'id', 'html_url', 'state', 'merged_at'];
const sourceHints = ['title', 'author_login', 'author_avatar_url', 'base_ref', 'head_ref'];
const parentFields = ['coordinator', 'parent', 'inline_coordinator', 'workspace_coordinator', 'creator_session_id', 'chat_parent', 'chat_coordinator',
  'side_parent', 'link_creator', 'workspace_parent_session'];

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
  const joins = relations.map(([table, alias, key, target]) => `LEFT JOIN ${table} ${alias} ON ${alias}.${key} = ${target}`);
  if (hasTable('workspace_parent_links')) joins.push('LEFT JOIN workspaces pw ON pw.id = wp.parent_workspace_id');
  const worktrees = columns.has('worktrees.id') && columns.has('worktrees.path');
  if (worktrees) joins.push('LEFT JOIN worktrees t ON t.id = w.worktree_id');
  // A schedule or prompt can change without a new updated_at. Compare the
  // entire timer row in memory, including fields introduced by newer builds.
  const timerFields = [...columns].filter((key) => key.startsWith('session_automations.')).map((key) => key.slice('session_automations.'.length));
  if (timerFields.some((key) => !/^[a-z_][a-z0-9_]*$/i.test(key))) throw new Error('unrecognized automation schema');
  const timer = timerFields.map((key) => `'${key}', a."${key}"`).join(', ');
  const owner = columns.has('session_automations.owner_session_id') ? 'a.owner_session_id' : 'NULL';
  const hasAliases = columns.has('workspace_session_aliases.session_id') && columns.has('workspace_session_aliases.workspace_id');
  const aliases = hasAliases ? '(SELECT json_group_array(a.session_id) FROM workspace_session_aliases a WHERE a.workspace_id = w.id)' : `'[]'`;
  // A migration can add an authority field between discovery and dispatch.
  const query = `SELECT (SELECT schema_version FROM pragma_schema_version) AS version,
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
       FROM session_automations a WHERE a.session_id IN (s.id, w.id) OR ${owner} IN (s.id, w.id)
        ${hasAliases ? `OR a.session_id IN (SELECT session_id FROM workspace_session_aliases WHERE workspace_id = w.id)
        OR ${owner} IN (SELECT session_id FROM workspace_session_aliases WHERE workspace_id = w.id)` : ''}) AS timers,
      (s.archived_at IS NOT NULL OR w.archived_at IS NOT NULL) AS archived, coalesce(s.archived_at, w.archived_at) AS archived_at
    FROM sessions s FULL JOIN workspaces w ON w.session_id = s.id
    ${joins.join('\n    ')}`;
  return { query, aliases, hasAliases, hasFlag, missingAuthority, relations, version: schema[0].version };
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
function finished(lines, id, size, quietBefore) {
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

async function runtimeReady(d, row) {
  if (row.remote || row.state === 'stopped' || readPending(d)[row.id]) return false;
  const { live, items } = await sessionActivity(d, row.id, 1000, true);
  if (items?.length !== 0 || live?.type !== 'session_liveness_result' || live.was_interrupted || live.awaiting_input || live.awaiting_user_input
    || live.awaiting_plan_approval || live.awaiting_permission || live.stopped || live.archived) return false;
  if (row.isRunning) return live.status === 'responsive' && live.is_running === true;
  return (live.status === 'responsive' && live.is_running === false)
    || (live.status === 'idle_without_runtime' && (live.is_running === false || live.is_running === undefined));
}

// A missing cache is normal on first run. A damaged or disappearing cache is
// not evidence that a coordinator has no successors.
function claimRecords(d, seen) {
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
  for (const [id, entry] of Object.entries(successions)) {
    if (entry.predecessor && lineage[id]?.predecessor && entry.predecessor !== lineage[id].predecessor) throw new Error('conflicting succession records');
  }
  return mergeSuccessions(lineage, successions);
}

// Read at most 64 KiB per kickoff and 64 MiB per pass. Reuse an answer only
// while the same file is unchanged. A partial or absent first message cannot
// rule out a replacement coordinator.
function kickoffReader(d) {
  const cache = new Map();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let remaining = 64 * 1024 * 1024;
  return (id) => {
    const file = d.historyPath(id);
    const stat = fs.lstatSync(file);
    const stamp = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    const hit = cache.get(id);
    if (hit?.stamp === stamp) return hit.head;
    const length = Math.min(stat.size, 64 * 1024);
    if (!stat.isFile() || !length || length > remaining) throw new Error('cannot verify a session kickoff');
    remaining -= length;
    const buf = Buffer.alloc(length);
    const fd = fs.openSync(file, 'r');
    try {
      if (fs.readSync(fd, buf, 0, length, 0) !== length) throw new Error('session kickoff changed');
    } finally { fs.closeSync(fd); }
    // Decode complete lines only. A clipped later event may split a code point,
    // but replacing corrupt bytes in the kickoff could hide a Succeeds marker.
    let identified = false;
    for (let start = 0; start < length;) {
      const end = buf.indexOf(10, start);
      if (end === -1) break;
      const event = JSON.parse(decoder.decode(buf.subarray(start, end)));
      start = end + 1;
      if (typeof event?.type !== 'string' || !event.type) break;
      if (event.agentId !== undefined) continue;
      if (event.type === 'session.start' || event.type === 'session.resume') {
        if (event.data?.sessionId !== id) break;
        identified = true;
        continue;
      }
      if (!identified) break;
      if (event.type !== 'user.message') continue;
      const text = event.data?.content;
      if (typeof text !== 'string' || !text.trim() || !text.isWellFormed() || text.includes('\uFFFD')
        || !Number.isFinite(Date.parse(event.timestamp))) break;
      const head = text.slice(0, MESSAGE_HEAD_CHARS);
      cache.set(id, { stamp, head });
      return head;
    }
    throw new Error('cannot identify the first message');
  };
}

export async function retirementInventory(d) {
  const { query, aliases, hasAliases, hasFlag, missingAuthority, relations, version } = await inventoryQuery(d);
  const records = await d.sql(`${query} WHERE s.id IS NOT NULL AND s.archived_at IS NULL AND w.archived_at IS NULL`);
  if (records.some((r) => r.version !== version)) throw new Error('data.db schema changed; retry shepherd retire plan');
  const listed = records.map(fromDb);
  const missingAliases = !hasAliases && listed.some((row) => row.workspaceId);
  const owners = new Map();
  for (const row of listed) {
    for (const id of rowIds(row)) {
      if (owners.has(id)) throw new Error('ambiguous session identity in data.db');
      owners.set(id, row);
    }
  }
  const seen = new Set();
  claimRecords(d, seen);
  const kickoff = kickoffReader(d);
  let unresolvedOwnership = null;
  for (const row of listed) {
    const record = row.inventory;
    const canonical = (id) => owners.get(id)?.id ?? id;
    row.coordinatingCreatorSessionId = canonical(record.coordinator);
    row.relatedParents = new Set(parentFields.map((field) => record[field]).filter((id) => id !== null).map(canonical));
    if (record.parent_workspace && owners.has(record.parent_workspace)) row.relatedParents.add(canonical(record.parent_workspace));
    const flagConflict = hasFlag && row.workspaceId && record.coordinate_flag !== Number(Boolean(record.coordinator));
    if (flagConflict || row.relatedParents.size > 1 || row.relatedParents.has(row.id) || [...row.relatedParents].some((id) => !validId(id))
      || (record.workspace_link && (!record.parent_workspace || !record.workspace_parent_session))
      || (record.side_link && !record.side_parent) || (row.workspaceId && (record.chat_link || record.side_link))) {
      row.state = 'stopped';
    }
  }

  // Check dependants first. The last probe is always the session about to leave.
  // Read its bindings again after the probes: a workspace can switch sessions while git runs.
  async function verify(row, { successor, chain = [], children = [], quietBefore = d.now(), orphan = false, authorization, checkWork, explain } = {}) {
    const keep = (why) => { explain?.(why); return false; };
    if (checkWork && missingAliases) return keep('could not verify workspace aliases');
    if (checkWork && missingAuthority) return keep(`could not verify retirement authority: data.db lacks ${missingAuthority}`);
    if (orphan && unresolvedOwnership) return keep(unresolvedOwnership);
    // An applied pass may have just created its first claim records.
    if (orphan && seen.size < 2) claimRecords(d, seen);
    if (row.automation && (orphan || successor)) {
      if (!authorization?.timerFingerprint || timerFingerprint(row, authorization) !== authorization.timerFingerprint) return false;
    }
    const hops = chain.slice(1).map((id) => owners.get(id)).filter(Boolean);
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
    const childLinks = [...parentFields, 'parent_workspace'].map((key) => `${key} IN (${names})`).join(' OR ');
    // A dangling link cannot prove its child idle. Use the same snapshot as
    // the final identity check, including links that appeared during Git I/O.
    const missingChild = relations.map(([table, , key, , ...fields]) =>
      `EXISTS (SELECT 1 FROM ${table} l LEFT JOIN ${key === 'session_id' ? 'sessions' : 'workspaces'} child ON child.id = l.${key}
        WHERE child.id IS NULL AND (${fields.map((field) => `l.${field} IN (${names})`).join(' OR ')}))`).join(' OR ');
    const childCheck = checkChildren && missingChild ? `, (${missingChild}) AS missing_child` : '';
    // A restored replacement need not name the child or its parent in SQL.
    // Read live IDs in the same snapshot as the final candidate check.
    const roster = orphan ? `, (SELECT json_group_array(json_array(s.id, w.id, json(${aliases})))
      FROM sessions s LEFT JOIN workspaces w ON w.session_id = s.id
      WHERE s.archived_at IS NULL AND w.archived_at IS NULL) AS live_ids` : '';
    const current = await d.sql(`SELECT *${roster}${childCheck} FROM (${query}) WHERE id IN (${ids([...related].map((item) => item.id))})
      ${checkChildren ? `OR (archived = 0 AND (${childLinks}))` : ''}
      ${parent ? `OR id IN (${parent}) OR workspace_id IN (${parent})` : ''}`);
    if (current.some((r) => r.missing_child)) return keep('a child link has no matching session or workspace; no archive request was sent');
    if (orphan) {
      const coordinators = current.filter((r) => [r.id, r.workspace_id].includes(row.inventory.coordinator));
      if (coordinators.length !== 1 || coordinators[0].id !== row.inventory.coordinator || !Number.isFinite(Date.parse(coordinators[0].archived_at))) return keep('could not confirm that its coordinator is archived');
      const live = new Set();
      const roster = JSON.parse(coordinators[0].live_ids);
      for (const [id, workspaceId, aliases] of roster) {
        const original = owners.get(id);
        if (!original || original.id !== id || original.workspaceId !== workspaceId || !Array.isArray(aliases) || !aliases.every(validId)) return keep('the live session inventory changed; retry shepherd retire plan');
        const names = rowIds({ id, workspaceId, aliases });
        if (names.length !== rowIds(original).length || names.some((name) => live.has(name) || owners.get(name) !== original)) return keep('a session identity changed; retry shepherd retire plan');
        for (const name of names) live.add(name);
      }
      if (!live.has(row.id) || live.has(row.inventory.coordinator)) return keep('the session or its coordinator changed; retry shepherd retire plan');
      let claims;
      try { claims = claimRecords(d, seen); } catch { return keep('could not verify the saved hand-off records'); }
      const parentIds = rowIds({ id: coordinators[0].id, workspaceId: coordinators[0].workspace_id, aliases: JSON.parse(coordinators[0].aliases) });
      const identities = new Set([...live, ...parentIds, ...Object.keys(claims), ...Object.values(claims).map((entry) => entry.predecessor).filter(validId)]);
      const known = (prefix) => {
        const matches = [...identities].filter((id) => id.toLowerCase().startsWith(prefix));
        if (matches.length !== 1) throw new Error('ambiguous predecessor');
        return matches[0];
      };
      let replacement = false;
      const cycle = hydrateLiveAncestors(live, (id) => {
        if (replacement || unresolvedOwnership) return null;
        if (parentIds.includes(id)) { replacement = true; return null; }
        // Aliases carry recorded edges, but their canonical session owns the history.
        if (live.has(id) && owners.get(id)?.id !== id) return claims[id];
        try {
          const head = kickoff(id);
          const claim = namedPredecessor(head, id, known);
          const markers = head.match(/^[ \t>*_`]*Succeeds:/gim);
          if (markers && (markers.length !== 1 || claim?.marker !== 'structured')) throw new Error('invalid hand-off');
          if (claim && claims[id]?.predecessor && claims[id].predecessor !== claim.predecessor) throw new Error('conflicting hand-offs');
          return claim ?? claims[id];
        } catch {
          // Another orphan cannot establish the missing link either. Defer
          // just orphan checks for the rest of this pass, not other duties.
          unresolvedOwnership = `could not rule out a replacement coordinator: cannot verify the first message of session ${id.slice(0, 8)}; retry shepherd retire plan when its history is available`;
          return null;
        }
      });
      if (replacement) return keep('a live replacement coordinator still owns this session');
      if (cycle) unresolvedOwnership = `could not rule out a replacement coordinator: the hand-off chain has a cycle at ${cycle.slice(0, 8)}`;
      if (unresolvedOwnership) return keep(unresolvedOwnership);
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
