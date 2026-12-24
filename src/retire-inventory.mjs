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

// Do not interpret an older schema without PR or agent-merge metadata as "none".
async function inventoryQuery(d) {
  const columns = new Set((await d.sql(`SELECT m.name || '.' || p.name AS field
    FROM sqlite_schema m JOIN pragma_table_info(m.name) p
    WHERE m.name IN ('sessions','workspaces','workspace_repo_contexts','session_automations')`)).map((r) => r.field));
  if (!columns.has('sessions.id') || !columns.has('workspaces.id') || !columns.has('session_automations.session_id')) {
    throw new Error('data.db needs sessions, workspaces and session_automations');
  }
  const session = (key) => columns.has(`sessions.${key}`) ? `s.${key}` : 'NULL';
  const workspace = (key) => columns.has(`workspaces.${key}`) ? `w.${key}` : 'NULL';
  const parent = session('parent_session_id');
  const chatCoordinator = session('coordinating_creator_session_id');
  if (parent === 'NULL' && chatCoordinator === 'NULL') throw new Error('data.db does not identify the sessions a chat reports to');
  const workspaceCoordinator = columns.has('workspaces.coordinate_with_creator')
    ? 'CASE WHEN w.coordinate_with_creator = 1 THEN w.creator_session_id END'
    : workspace('coordinating_creator_session_id');
  const coordinator = `CASE WHEN w.id IS NULL THEN coalesce(${chatCoordinator}, ${parent})
    ELSE coalesce(${workspaceCoordinator}, ${chatCoordinator}, ${parent}) END`;
  const prs = columns.has('workspace_repo_contexts.created_pull_request')
    ? `(SELECT json_group_array(c.created_pull_request) FROM workspace_repo_contexts c
        WHERE c.workspace_id = w.id HAVING count(*) > 0)`
    : columns.has('workspaces.created_pull_request')
      ? `CASE WHEN w.created_pull_request IS NULL THEN '[]' ELSE json_array(w.created_pull_request) END`
      : 'NULL';
  // A schedule or prompt can change without a new updated_at. Compare the
  // entire timer row in memory, including fields introduced by newer builds.
  const timerFields = [...columns].filter((key) => key.startsWith('session_automations.')).map((key) => key.slice('session_automations.'.length));
  if (timerFields.some((key) => !/^[a-z_][a-z0-9_]*$/i.test(key))) throw new Error('unrecognized automation schema');
  const timer = timerFields.map((key) => `'${key}', a."${key}"`).join(', ');
  const owner = columns.has('session_automations.owner_session_id') ? 'a.owner_session_id' : 'NULL';
  return `SELECT s.id, s.title, s.session_type, s.is_running, s.was_interrupted, s.execution_location, s.updated_at,
      w.id AS workspace_id, w.project_id, w.name, w.workspace_type, w.branch, w.host_id, w.updated_at AS workspace_updated,
      w.creator_session_id, ${coordinator} AS coordinator, ${parent} AS parent, t.path,
      ${workspace('agent_merge_enabled')} AS agent_merge, ${prs} AS prs,
      (SELECT json_group_array(a.session_id) FROM workspace_session_aliases a WHERE a.workspace_id = w.id) AS aliases,
      (SELECT json_group_array(json_object(${timer}))
       FROM session_automations a WHERE a.session_id IN (s.id, w.id) OR ${owner} IN (s.id, w.id)
        OR a.session_id IN (SELECT session_id FROM workspace_session_aliases WHERE workspace_id = w.id)
        OR ${owner} IN (SELECT session_id FROM workspace_session_aliases WHERE workspace_id = w.id)) AS timers,
      (s.archived_at IS NOT NULL OR w.archived_at IS NOT NULL) AS archived, coalesce(s.archived_at, w.archived_at) AS archived_at
    FROM sessions s FULL JOIN workspaces w ON w.session_id = s.id
    LEFT JOIN worktrees t ON t.id = w.worktree_id`;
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

function linkedPr(raw) {
  try {
    const prs = JSON.parse(raw);
    return !Array.isArray(prs) || prs.some((value) => {
      if (value === null) return false;
      const pr = typeof value === 'string' ? JSON.parse(value) : value;
      return !/^(closed|merged)$/i.test(pr?.state);
    });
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
    coordinatingCreatorSessionId: r.coordinator, parentSessionId: r.parent, creatorSessionId: r.creator_session_id,
    updatedAt: Date.parse(r.workspace_updated) > Date.parse(r.updated_at) ? r.workspace_updated : r.updated_at,
    timers, automation: Boolean(timers?.length || r.agent_merge), openPullRequest: workspace && linkedPr(r.prs),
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
  const query = await inventoryQuery(d);
  const listed = (await d.sql(`${query} WHERE s.id IS NOT NULL AND s.archived_at IS NULL AND w.archived_at IS NULL`)).map(fromDb);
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
    const owner = owners.get(row.coordinatingCreatorSessionId);
    if (owner) row.coordinatingCreatorSessionId = owner.id;
  }

  // Check dependants first. The last probe is always the session about to leave.
  // Read its bindings again after the probes: a workspace can switch sessions while git runs.
  async function verify(row, { successor, chain = [], children = [], quietBefore = d.now(), orphan = false, authorization, checkWork, explain } = {}) {
    const keep = (why) => { explain?.(why); return false; };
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
    // A restored replacement need not name the child or its parent in SQL.
    // Read live IDs in the same snapshot as the final candidate check.
    const roster = orphan ? `, (SELECT json_group_array(json_array(s.id, w.id,
        json((SELECT json_group_array(a.session_id) FROM workspace_session_aliases a WHERE a.workspace_id = w.id))))
      FROM sessions s LEFT JOIN workspaces w ON w.session_id = s.id
      WHERE s.archived_at IS NULL AND w.archived_at IS NULL) AS live_ids` : '';
    const current = await d.sql(`SELECT *${roster} FROM (${query}) WHERE id IN (${ids([...related].map((item) => item.id))})
      ${checkChildren ? `OR (archived = 0 AND (coordinator IN (${names}) OR parent IN (${names}) OR creator_session_id IN (${names})))` : ''}
      ${parent ? `OR id IN (${parent}) OR workspace_id IN (${parent})` : ''}`);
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
      const { live_ids: _roster, ...found } = active.find((r) => r.id === item.id) ?? {};
      return JSON.stringify(found) === JSON.stringify(item.inventory)
        && ((!checkWork && item.isRunning) || stillIdle(d, item.id, stamps.get(item), checkpoint(d, item.id)));
    });
    return unchanged || keep('the session inventory or history changed before the archive; retry shepherd retire plan');
  }
  return { listed, verify, orphanBlocker: () => unresolvedOwnership };
}
