import { checkpoint, recentHistoryFacts, sessionActivity, stillIdle } from './delivery.mjs';
import { ShepherdError } from './error.mjs';
import { mergeSuccessions, namedPredecessor, succeedsAny } from './handoff.mjs';
import { landedGate } from './landed.mjs';
import { plain } from './notice.mjs';
import { finished, kickoffCause, kickoffReader, retirementInventory, runtimeReady } from './retire-inventory.mjs';
import { excludedReason, primaryClassifier, remoteLocation, THREE_DAYS, timestamp } from './retire-report.mjs';
import { parseLines, rowIds } from './rows.mjs';
import { retirementTargets } from './retire.mjs';
import { isOversizeSession, readPending } from './store.mjs';
import { explicitStopReason } from './wakes.mjs';

export const validCoordinatorId = (id) => typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id);
const fail = (problem) => {
  throw new ShepherdError({ code: 'retire-coordinator', problem, fix: 'check the current coordinator in the app and retry shepherd retire plan --coordinator <session-uuid>' });
};
const direct = (record) => record.workspace_id ? record.workspace_coordinator : record.chat_link ? record.chat_coordinator : record.inline_coordinator;
const same = (a, b) => a?.toLowerCase() === b?.toLowerCase();
const keys = (row) => rowIds(row).map((id) => id.toLowerCase());
const recordNames = (r) => keys({ id: r.id, projectSessionId: r.binding, workspaceId: r.workspace_id, aliases: JSON.parse(r.aliases) });

// Discover the bounded set of archived identities while building the graph.
// Refresh that set *before* the last roster read. A new branch that would
// need more SQL after that point requires a retry, never a stale disclosure.
function handoffGraph(d) {
  const requested = new Set();
  const archives = new Map();
  const missingArchives = new Map();
  let sealed = false;
  const load = async (tokens) => {
    if (!tokens.length) return;
    if (sealed || requested.size > 1024) fail('the coordinator hand-off chain changed during the preview');
    const where = [];
    const exact = tokens.filter(validCoordinatorId), short = tokens.filter((id) => /^[a-f0-9]{8}$/.test(id));
    const quoted = (ids) => ids.map((id) => `'${id}'`).join(',');
    if (exact.length) where.push(`s.id COLLATE NOCASE IN (${quoted(exact)})`);
    if (short.length) where.push(`substr(s.id,1,8) COLLATE NOCASE IN (${quoted(short)})`);
    // An archive outside the hand-off chain can own one of the same names.
    // Check those bindings here without opening any additional histories.
    const records = await d.sql(`WITH requested AS (
      SELECT s.id, s.execution_location, w.host_id, w.id AS workspaceId, w.session_id AS binding,
        CASE WHEN typeof(s.archived_at) = 'text' THEN s.archived_at END AS sessionArchivedAt,
        CASE WHEN typeof(w.archived_at) = 'text' THEN w.archived_at END AS workspaceArchivedAt,
        (SELECT json_group_array(a.session_id) FROM workspace_session_aliases a WHERE a.workspace_id COLLATE NOCASE = w.id) AS aliases
        FROM sessions s LEFT JOIN workspaces w ON w.session_id COLLATE NOCASE = s.id WHERE ${where.join(' OR ')} LIMIT 1025
    ), names(root, workspace, name) AS (
      SELECT id, workspaceId, id FROM requested
      UNION SELECT id, workspaceId, workspaceId FROM requested WHERE workspaceId IS NOT NULL
      UNION SELECT r.id, r.workspaceId, a.value FROM requested r, json_each(r.aliases) a
    ), contested(root) AS (
      SELECT n.root FROM names n JOIN sessions s ON s.id COLLATE NOCASE = n.name WHERE s.id IS NOT n.root
      UNION SELECT n.root FROM names n JOIN workspaces w ON w.id COLLATE NOCASE = n.name WHERE w.id IS NOT n.workspace
      UNION SELECT n.root FROM names n JOIN workspaces w ON w.session_id COLLATE NOCASE = n.name WHERE w.id IS NOT n.workspace
      UNION SELECT n.root FROM names n JOIN workspace_session_aliases a ON a.session_id COLLATE NOCASE = n.name WHERE a.workspace_id IS NOT n.workspace
    ) SELECT requested.*, id IN (SELECT root FROM contested) AS disputed FROM requested`);
    const seen = new Set();
    for (const row of records) {
      const key = row.id.toLowerCase();
      const aliases = JSON.parse(row.aliases);
      const names = row.workspaceId === null ? aliases : [row.workspaceId, ...aliases];
      if (seen.has(key) || !validCoordinatorId(key) || names.some((name) => typeof name !== 'string' || !/^[A-Za-z0-9-]+$/.test(name))) {
        fail('ambiguous coordinator predecessor');
      }
      seen.add(key);
      archives.set(key, { ...row, aliases });
    }
    if (archives.size > 1024) fail('too many possible coordinator predecessors');
  };
  return {
    kickoff: kickoffReader(d, { preview: true }), seen: new Set(), edges: new Map(),
    archives, failed: new Map(), sessions: new Map(), dependencies: new Map(),
    // The first match only permits guarded inspection. The second must
    // confirm the same binding before we disclose a child or count relief.
    archivedWithoutLog({ id, workspaceId, binding, sessionArchivedAt, workspaceArchivedAt }) {
      const archivedWorkspace = workspaceId && binding === id && Number.isFinite(timestamp(workspaceArchivedAt));
      if (!archivedWorkspace && !Number.isFinite(timestamp(sessionArchivedAt))) return false;
      const evidence = JSON.stringify([workspaceId, binding, sessionArchivedAt, workspaceArchivedAt]);
      if (!sealed) missingArchives.set(id, evidence);
      return missingArchives.get(id) === evidence;
    },
    async lookup(missing, prefixes) {
      const uncovered = [...prefixes.keys(), ...missing].filter((id) => !requested.has(id) && !requested.has(id.slice(0, 8)));
      for (const id of uncovered) requested.add(id);
      if (uncovered.length) await load(uncovered);
      return [...archives.values()].filter((r) => missing.has(r.id.toLowerCase()) || prefixes.has(r.id.slice(0, 8).toLowerCase()));
    },
    async refresh() {
      archives.clear();
      await load([...requested]);
      sealed = true;
    },
  };
}

// A cached negative does not exclude a hand-off. Follow the same edges
// from every name of a live local session, including its workspace aliases.
async function freshClaims(rows, [lineage, cached], evidence, previous, d) {
  const { edges, kickoff } = evidence;
  const live = new Set(rows.map((row) => row.id.toLowerCase()));
  const aliases = new Set(rows.flatMap(keys));
  const known = new Set(aliases);
  const uncertain = new Set();
  const archived = new Set(), readable = new Set(), confirmed = new Map();
  const prefixes = new Map();
  const current = Object.create(null);
  const claims = Object.create(null);
  // Never replace a positive edge with a cached negative, or let one
  // claimant's contradictory history erase another possible predecessor.
  const remember = (id, predecessor, source = 'kickoff') => {
    if (!predecessor) return;
    const key = id.toLowerCase(), old = predecessor.toLowerCase();
    if (!edges.has(key)) edges.set(key, new Set());
    edges.get(key).add(old);
    claims[key] = { predecessor: old };
    if (source) confirmed.set(key, { old, source });
    known.add(key);
    known.add(old);
  };
  for (const [source, table] of Object.entries({ lineage, cached })) {
    for (const [id, entry] of Object.entries(table)) remember(id, entry.predecessor, entry.pending ? null : source);
  }
  for (const [id, entry] of Object.entries(cached)) {
    if (live.has(id.toLowerCase()) || (entry.predecessor && live.has(entry.predecessor.toLowerCase()))) current[id] = entry;
  }
  const read = (id, predecessor = null) => {
    let head;
    try { head = kickoff(id); } catch (error) {
      const key = id.toLowerCase();
      const failureCode = kickoffCause(error);
      const cause = failureCode === 'no-log' ? 'no-log-local-missing' : failureCode;
      if (!evidence.failed.has(key)) evidence.failed.set(key, { sessionId: id, reason: 'handoff-unverified', cause });
      const failure = evidence.failed.get(key);
      if (predecessor && failureCode === 'no-log' && failure.cause === cause && evidence.archivedWithoutLog(predecessor)) {
        archived.add(key);
        if (previous) failure.cause = 'archived';
      }
      return;
    }
    const claim = namedPredecessor(head, id.toLowerCase(), (prefix) => {
      if (validCoordinatorId(prefix)) return prefix;
      if (/^[a-f0-9]{8}$/.test(prefix)) {
        if (!prefixes.has(prefix)) prefixes.set(prefix, new Set());
        prefixes.get(prefix).add(id);
      }
      return null;
    });
    // Quoted or malformed claims can protect a predecessor but cannot
    // establish the successor that would let us inspect its children.
    const markers = head.match(/^[ \t>*_`]*Succeeds:/gim);
    if (!predecessor && (!markers || (markers.length === 1 && !markers[0].includes('>') && claim?.marker === 'structured'))) {
      readable.add(id.toLowerCase());
    }
    if (claim && (!current[id] || current[id].pending)) current[id] = claim;
    remember(id, claim?.predecessor);
    // Quoted examples without an ID are not claims. Multiple actual IDs
    // are all evidence against disclosing the jobs they name.
    for (const marker of head.matchAll(/^[ \t>*_`]*Succeeds:[ \t*_`]*([a-f0-9-]{36})\b/gim)) {
      if (validCoordinatorId(marker[1]) && !same(id, marker[1])) remember(id, marker[1], null);
    }
  };
  for (const row of rows) {
    if (row.remote) continue;
    const prior = previous?.children.get(row.id);
    if (prior && !same(direct(prior.inventory), direct(row.inventory))) continue;
    read(row.id);
  }
  const local = new Set(rows.filter((r) => !r.remote).flatMap(keys));
  const visited = new Set(live);
  let frontier = [...local];
  let depth = 0;
  while (frontier.length || prefixes.size) {
    const missing = new Set();
    for (const id of frontier) for (const predecessor of edges.get(id) ?? []) {
      if (!visited.has(predecessor) && validCoordinatorId(predecessor)) missing.add(predecessor);
    }
    if (!missing.size && !prefixes.size) break;
    if (++depth > 64 || missing.size + prefixes.size > 1024) fail('unverified coordinator predecessor');
    const records = await evidence.lookup(missing, prefixes);
    for (const r of records) if (validCoordinatorId(r.id)) known.add(r.id.toLowerCase());
    for (const [prefix, sources] of prefixes) {
      const matches = [...known].filter((id) => validCoordinatorId(id) && id.startsWith(prefix));
      for (const source of sources) {
        if (matches.length !== 1) uncertain.add(source.toLowerCase());
        for (const id of matches) {
          if (same(source, id)) continue;
          remember(source, id);
          if (!visited.has(id)) missing.add(id);
          if (matches.length === 1 && (!current[source] || current[source].pending)) current[source] = { predecessor: id };
        }
      }
    }
    prefixes.clear();
    frontier = [];
    for (const r of records) {
      if (visited.has(r.id.toLowerCase())) continue;
      if (!missing.delete(r.id.toLowerCase()) || r.execution_location !== 'local' || (r.host_id ?? 'local') !== 'local') {
        fail('could not verify a unique local coordinator predecessor');
      }
      read(r.id, r);
      visited.add(r.id.toLowerCase());
      frontier.push(r.id.toLowerCase());
    }
    // A live alias need not have its own history. When a corresponding
    // archived session exists, its actual claim was checked above.
    for (const id of missing) {
      if (!aliases.has(id) && !edges.has(id)) uncertain.add(id);
      visited.add(id);
      if (edges.has(id)) frontier.push(id);
    }
  }
  evidence.primary = mergeSuccessions(lineage, current);
  // Remote roots contribute recorded evidence only. Never hydrate a remote
  // chain just because some unrelated owner has a stored hand-off.
  const reachable = new Set(aliases);
  const superseded = new Set();
  const linked = new Set();
  const claimed = new Set(), competing = new Set();
  const neighbours = new Map();
  const join = (graph, from, to) => {
    if (!graph.has(from)) graph.set(from, new Set());
    graph.get(from).add(to);
  };
  for (const [id, prior] of edges) {
    if (prior.size > 1) uncertain.add(id);
    linked.add(id);
    for (const old of prior) {
      linked.add(old);
      if (claimed.has(old)) competing.add(old);
      claimed.add(old);
      join(neighbours, old, id);
      join(neighbours, id, old);
    }
  }
  // A missing or disputed edge is relevant only in its own component.
  for (const id of uncertain) for (const other of neighbours.get(id) ?? []) uncertain.add(other);
  for (const id of reachable) for (const old of edges.get(id) ?? []) {
    reachable.add(old);
    superseded.add(old);
  }
  // Keep both snapshots. Aliases and hand-offs connect both ways, but a
  // child's unreadable kickoff cannot implicate its parent or siblings.
  const { dependencies, sessions } = evidence;
  for (const row of rows) {
    const id = row.id.toLowerCase();
    sessions.set(id, row.id);
    for (const parent of row.parents) if (typeof parent === 'string') join(dependencies, parent.toLowerCase(), id);
  }
  for (const row of [...rows, ...evidence.archives.values()]) {
    const id = row.id.toLowerCase();
    for (const name of keys(row)) {
      join(dependencies, name, id);
      join(dependencies, id, name);
    }
  }
  evidence.archived = archived;
  evidence.confirmed = confirmed;
  evidence.competing = competing;
  evidence.readable = readable;
  evidence.neighbours = neighbours;
  evidence.superseded = superseded;
  evidence.linked = linked;
  evidence.uncertain = uncertain;
  return claims;
}

function dependentHolds(evidence, plan, verified, previous) {
  const { failed, neighbours, dependencies, archives, archived } = evidence;
  const walk = (roots, skip) => {
    const reached = new Set(roots);
    for (const id of reached) {
      for (const next of neighbours.get(id) ?? []) if (skip?.get(id)?.key !== next) reached.add(next);
      for (const next of dependencies.get(id) ?? []) reached.add(next);
    }
    return reached;
  };
  const baseline = walk(failed.keys());
  // For reporting only: a released archive edge is not the reason for a
  // hold that also has a path from a failed current log.
  const nonArchive = archived.size
    ? walk([...failed.keys()].filter((key) => !archived.has(key))) : baseline;
  const held = new Set(baseline);
  const boundaries = new Map();
  const comparison = { baseline, held, boundaries, nonArchive };
  if (!archived.size) return comparison;

  const occupied = new Set(plan.dangling.alias);
  for (const record of plan.records) {
    if (record.archived && archives.has(record.id?.toLowerCase())) continue;
    for (const name of recordNames(record)) occupied.add(name);
  }
  const children = new Map();
  for (const [key, record] of verified) {
    const parent = direct(record)?.toLowerCase();
    if (parent && same(parent, record.coordinator)) {
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(key);
    }
    const { old, source } = evidence.confirmed.get(key) ?? {};
    if (!archived.has(old) || archives.get(old)?.disputed !== 0 || neighbours.get(old)?.size !== 1) continue;
    const prior = previous?.boundaries.get(old);
    if (previous && (prior?.key !== key || prior.source !== source)) continue;
    if (recordNames(record).some((name) => name !== key && neighbours.has(name))) continue;
    if (keys(archives.get(old)).some((name) => occupied.has(name) || (name !== old && neighbours.has(name)))) continue;
    boundaries.set(old, { key, source });
  }
  if (!boundaries.size) return comparison;
  const successors = new Set([...boundaries.values()].map(({ key }) => key));
  for (const key of successors) for (const child of children.get(key) ?? []) successors.add(child);
  // A separate succession cannot free a child of an otherwise held parent.
  // Propagate every retained hold through the full graph, including hand-offs.
  const retained = new Set([...failed.keys()].filter((key) => !boundaries.has(key)));
  for (const key of evidence.sessions.keys()) {
    if (baseline.has(key) && !successors.has(key) && !boundaries.has(key)) retained.add(key);
  }
  const independent = walk(retained);
  const otherPaths = walk(boundaries.keys(), boundaries);
  for (const key of successors) {
    if (independent.has(key) || otherPaths.has(key)) continue;
    held.delete(key);
  }
  return comparison;
}

async function snapshot(d, requested, evidence, previous) {
  const plan = { preview: { seen: evidence.seen, claims: (rows, saved) => freshClaims(rows, saved, evidence, previous, d) }, excluded: new Map() };
  const { listed } = await retirementInventory(d, plan);
  const active = plan.records.filter((r) => r.id && !r.archived);
  const matches = active.filter((r) => same(r.id, requested));
  if (matches.length !== 1 || plan.missingLinks) fail('the coordinator is missing, archived or not uniquely identified');
  const owner = matches[0];
  const rows = new Map(listed.map((row) => [row.id, row]));
  // A workspace without a current session can still claim an alias. It
  // cannot establish a unique owner, even though it is not a retiree.
  const bindings = new Map();
  for (const record of plan.records) {
    for (const key of new Set(recordNames(record))) bindings.set(key, (bindings.get(key) ?? 0) + 1);
  }
  const disputed = (record) => recordNames(record).some((id) => bindings.get(id) !== 1 || plan.dangling.alias.has(id));
  const currentLocal = (r) => !plan.excluded.has(r.id) && r.execution_location === 'local' && (r.host_id ?? 'local') === 'local'
    && r.was_interrupted === 0 && [0, 1].includes(r.is_running)
    && (r.workspace_id ? r.session_type === 'project' : r.session_type === 'general_chat')
    && !disputed(r) && Number.isFinite(timestamp(r.updated_at))
    && !recordNames(r).some((id) => evidence.superseded.has(id) || evidence.uncertain.has(id));
  if (!currentLocal(owner)) {
    fail('could not verify a unique current local coordinator');
  }
  const verified = new Map();
  const unchecked = new Map();
  for (const record of active) {
    const key = record.id.toLowerCase();
    if (record.execution_location !== 'local' || (record.host_id ?? 'local') !== 'local') {
      const remote = !record.repeated_location && remoteLocation(record.execution_location);
      unchecked.set(key, remote && unchecked.get(key) !== 'unverifiedLocation' ? 'remoteCloud' : 'unverifiedLocation');
      continue;
    }
    if (!evidence.archived.size || !evidence.readable.has(key) || !currentLocal(record)) continue;
    if (recordNames(record).some((name) => plan.dangling.archive.has(name))) continue;
    // The ordinary inventory also holds ancestors of disputed children.
    // The owner itself was checked above; each child must pass independently.
    if (record !== owner && !rows.get(record.id)?.inventory) continue;
    if (previous && (previous.held.has(key) || JSON.stringify(previous.verified.get(key)) !== JSON.stringify(record))) continue;
    verified.set(key, record);
  }
  const comparison = dependentHolds(evidence, plan, verified, previous);
  const directRows = active.filter((r) => r !== owner && same(direct(r), owner.id));
  const children = new Map();
  for (const record of directRows) {
    const row = rows.get(record.id);
    if (!row?.inventory || row.identityHold || disputed(record) || keys(row).some((id) => evidence.uncertain.has(id))
      || plan.excluded.has(record.id) || !same(record.coordinator, owner.id)
      || row.coordinatingCreatorSessionId !== owner.id || (!record.workspace_id && record.session_type !== 'general_chat')) continue;
    children.set(row.id, row);
  }
  const targets = retirementTargets(d, listed);
  const drains = new Set([...targets].map((id) => id.toLowerCase()));
  const { linked, primary } = evidence;
  const unresolved = plan.dangling.child;
  for (const r of plan.records) if (!r.id && r.workspace_id) {
    for (const id of [r.workspace_coordinator, r.creator_session_id, r.link_creator, r.parent_workspace]) if (id) unresolved.add(id.toLowerCase());
  }
  const { binding, alias_links, repeated_location, ...inventory } = owner;
  const ownerRow = { id: owner.id, workspaceId: owner.workspace_id, aliases: JSON.parse(owner.aliases), inventory };
  return { ...plan, owner, rows, listed, children, targets, drains, linked, primary, unresolved, ...comparison, verified, unchecked,
    current: (row) => plan.current(ownerRow, row, comparison.baseline.has(row.id.toLowerCase())),
    recorded: new Set(directRows.map((r) => r.id)) };
}

// A child that is too new to be idle needs no socket or checkout access.
// Exact inactivity requires the latest event, including activity after a
// completed turn, and both database timestamps where there is a workspace.
function history(d, row, cutoff) {
  const r = row.inventory;
  const updated = [timestamp(r.updated_at)];
  if (row.workspaceId) updated.push(timestamp(r.workspace_updated));
  if (row.wasInterrupted || row.state === 'stopped') return { reason: excludedReason(row) };
  if (readPending(d)[row.id]) return { reason: 'waiting' };
  const stamp = checkpoint(d, row.id);
  if (!stamp?.identity) return { reason: 'missing-history' };
  const { lines } = d.history(row.id);
  const facts = recentHistoryFacts(lines, row.id, stamp.offset);
  const events = parseLines(lines);
  const boundary = events.findLast((e) => e.agentId === undefined && ['session.start', 'session.resume'].includes(e.type));
  if (!facts || boundary?.data?.sessionId !== row.id) {
    return { reason: 'unverified-history' };
  }
  for (const { type, data, agentId } of events) {
    if (agentId !== undefined) continue;
    if (type === 'user.message' && (typeof data?.content !== 'string' || !data.content.trim())) return { reason: 'unverified-history' };
    if ((type === 'permission.requested' || type === 'permission.completed')
      && (typeof data?.requestId !== 'string' || !data.requestId.trim())) return { reason: 'unverified-history' };
  }
  if (facts.awaiting) return { reason: 'waiting' };
  if (explicitStopReason(row, d)) return { reason: 'stopped' };
  let latest = Math.max(...updated);
  for (const e of events) latest = Math.max(latest, timestamp(e.timestamp));
  if (!Number.isFinite(latest)) return { reason: 'unverified-activity' };
  if (latest >= cutoff) return { recent: true };
  if (!finished(lines, row.id, stamp.offset, cutoff - 1)) return { reason: 'unfinished-turn' };
  return { stamp, idleSince: new Date(latest).toISOString() };
}

function protection(d, row, view) {
  if (row.openPullRequest || row.automation) return excludedReason(row);
  if (keys(row).some((id) => succeedsAny(id, view.drains, view.claims))) return 'drain-target';
  if (isOversizeSession(d, row.id)) return 'oversize';
  if (keys(row).some((id) => view.linked.has(id))) return 'handoff-linked';
  if (keys(row).some((id) => view.unresolved.has(id))) return 'unverified-child';
  if (view.listed.some((other) => other.relatedParents?.has(row.id))) return 'has-children';
  return null;
}

async function inspect(d, row, view, cutoff) {
  if (!await view.current(row)) return { changed: true };
  let activity;
  try { activity = history(d, row, cutoff); }
  catch { return { reason: 'unverified-activity' }; }
  if (!activity.stamp) return activity;
  if (!await view.current(row)) return { changed: true };
  const observed = await sessionActivity(d, row.id, 1000, true);
  if (!await runtimeReady(d, row, observed)) {
    const { live, items } = observed;
    if (live?.is_running === true) return { recent: true };
    if (items?.length) return { reason: 'queued' };
    if (live?.awaiting_input || live?.awaiting_user_input || live?.awaiting_plan_approval || live?.awaiting_permission) return { reason: 'waiting' };
    return { reason: 'unverified-activity' };
  }
  if (!await view.current(row)) return { changed: true };
  let reason = protection(d, row, view);
  if (!reason && await landedGate(row, d)) reason = 'unlanded';
  return { ...activity, reason };
}

// These rows are operator diagnostics. They never belong to the owner's
// digest. Age here is workspace age, not proof that its session is idle.
function diagnostics(view, cutoff) {
  const noCoordinator = [], remote = [], unverifiedLocation = [];
  const classify = primaryClassifier(view.primary);
  for (const r of view.records) {
    if (!r.workspace_id || !(timestamp(r.workspace_updated) < cutoff) || !r.id || r.archived || view.held.has(r.id.toLowerCase())) continue;
    const row = view.rows.get(r.id);
    if (!row?.inventory || row.identityHold || view.excluded.has(r.id)) continue;
    const reason = classify(row);
    const item = { workspaceId: r.workspace_id, sessionId: r.binding, checks: {
      activity: 'unchecked', queue: 'unchecked', liveness: 'unchecked', handoff: 'unchecked', stop: 'unchecked', children: 'unchecked',
      successor: 'unchecked', drain: 'unchecked', checkout: 'unchecked', quietPeriod: 'unchecked',
      archivedCoordinator: 'unchecked', completion: 'unchecked', automation: 'unchecked', pullRequest: 'unchecked',
    } };
    if (reason === 'location') {
      if (!r.repeated_location && remoteLocation(r.execution_location)) remote.push({ ...item, reason: 'remote' });
      else unverifiedLocation.push({ ...item, reason: 'unverified-location' });
    } else if (reason === 'no-coordinator' && !succeedsAny(row.id, view.targets, view.primary)) {
      const aliasClaim = keys(row).some((id) => id !== row.id.toLowerCase() && view.linked.has(id));
      const aliasDrain = keys(row).some((id) => succeedsAny(id, view.drains, view.claims));
      noCoordinator.push({ ...item, link: { field: 'workspaces.coordinating_creator_session_id', value: null },
        checks: { ...item.checks, coordinator: 'missing', automation: 'none', pullRequest: 'none', drain: 'not-target',
          handoff: view.linked.has(row.id.toLowerCase()) ? 'additional-evidence' : 'none-recorded',
          aliasClaim: aliasClaim ? 'present' : 'none-recorded', aliasDrain: aliasDrain ? 'protected' : 'not-target' } });
    }
  }
  return { noCoordinator, remote, unverifiedLocation };
}

function heldChildReason(row, before, after, evidence) {
  const key = row.id.toLowerCase();
  const own = evidence.failed.get(key);
  if (own) return own.cause;
  const owner = after.owner.id.toLowerCase();
  if (before.held.has(owner) || after.held.has(owner)) return 'unverified-parent';
  if (after.unchecked.has(key)) return after.unchecked.get(key) === 'remoteCloud' ? 'remote-log-unchecked' : 'location-unverified';

  const names = keys(row);
  const prior = names.flatMap((name) => [...(evidence.edges.get(name) ?? [])]);
  if (after.nonArchive.has(key)) {
    const failed = (id) => evidence.failed.has(id) && !evidence.archived.has(id);
    if (prior.some(failed)) return 'unverified-predecessor';
    for (const name of names) for (const id of evidence.neighbours.get(name) ?? []) {
      if (failed(id) && evidence.edges.get(id)?.has(name)) return 'unverified-successor';
    }
    return 'unverified-dependency';
  }
  if (names.some((name) => before.dangling.archive.has(name) || after.dangling.archive.has(name))
    || prior.some((id) => evidence.archived.has(id) && (evidence.archives.get(id)?.disputed || evidence.competing.has(id)))) {
    return 'conflicting-claim';
  }
  return 'unresolved-archive-dependency';
}

export async function coordinatorPreview(d, requested) {
  if (!validCoordinatorId(requested)) fail('a full coordinator session UUID is required');
  const now = d.now(), cutoff = now - THREE_DAYS;
  const evidence = handoffGraph(d);
  const before = await snapshot(d, requested, evidence);
  const observations = new Map();
  for (const row of before.children.values()) {
    if (before.held.has(row.id.toLowerCase())) { observations.set(row.id, { held: true }); continue; }
    const r = row.inventory;
    if (row.isRunning || timestamp(r.updated_at) >= cutoff || timestamp(r.workspace_updated) >= cutoff) {
      observations.set(row.id, { recent: true });
      continue;
    }
    if (row.remote) { observations.set(row.id, { notLocal: true }); continue; }
    observations.set(row.id, await inspect(d, row, before, cutoff));
  }
  // A second child can take minutes to check. Revalidate earlier children
  // and the owner before any session titles leave this read-only preview.
  for (const [id, observation] of observations) {
    if (!observation.stamp) continue;
    const row = before.children.get(id);
    if (!await before.current(row)) observations.set(id, { changed: true });
    else if (!await runtimeReady(d, row)) observations.set(id, { reason: 'unverified-activity' });
  }
  await evidence.refresh();
  const after = await snapshot(d, requested, evidence, before);
  if (JSON.stringify(before.owner) !== JSON.stringify(after.owner)) fail('the coordinator changed during the preview');
  const digest = [], unknownActivity = [], heldChildren = [];
  let recentOrRunning = 0, notLocal = 0;
  for (const [id, observation] of observations) {
    const row = after.children.get(id);
    if (observation.changed || !row || before.children.get(id).identityHold || JSON.stringify(before.children.get(id).inventory) !== JSON.stringify(row.inventory)) {
      continue;
    }
    if (observation.held || after.held.has(id.toLowerCase())) {
      heldChildren.push({ sessionId: id, reason: heldChildReason(row, before, after, evidence) });
      continue;
    }
    if (observation.recent) { recentOrRunning++; continue; }
    if (observation.notLocal) { notLocal++; continue; }
    const item = { sessionId: id, workspaceId: row.workspaceId, title: plain(row.inventory.title || row.name, 90) };
    const protectionReason = protection(d, row, after);
    if (!observation.stamp || !stillIdle(d, id, observation.stamp, checkpoint(d, id))) {
      unknownActivity.push({ ...item, reason: observation.stamp ? 'activity-changed' : observation.reason,
        ...(protectionReason ? { protection: protectionReason } : {}) });
      continue;
    }
    const reason = protectionReason ?? observation.reason;
    digest.push({ ...item, idleSince: observation.idleSince, status: reason ? 'protected' : 'review', reason: reason ?? 'idle' });
  }
  const { noCoordinator, remote, unverifiedLocation } = diagnostics(after, cutoff);
  const review = digest.filter((item) => item.status === 'review').length;
  const handoffUnverified = [...evidence.failed.values()].sort((a, b) => a.sessionId.localeCompare(b.sessionId));
  const handoffUnverifiedByCause = { 'no-log-local-missing': 0, 'no-log-remote-cloud': 0 };
  for (const { cause } of handoffUnverified) handoffUnverifiedByCause[cause] = (handoffUnverifiedByCause[cause] ?? 0) + 1;
  const handoffLogsUnchecked = { remoteCloud: 0, unverifiedLocation: 0 };
  for (const location of after.unchecked.values()) handoffLogsUnchecked[location]++;
  const prior = [...evidence.sessions].filter(([key]) => after.baseline.has(key) && !evidence.failed.has(key));
  const handoffDependentsReleased = prior.filter(([key]) => !after.held.has(key)).length;
  const handoffDependents = prior.filter(([key]) => after.held.has(key))
    .map(([, id]) => id).sort().map((sessionId) => ({ sessionId, reason: 'handoff-unverified' }));
  heldChildren.sort((a, b) => a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0);
  const directHeld = heldChildren.length;
  const direct = digest.length + unknownActivity.length + recentOrRunning + notLocal + directHeld;
  const unverifiedOwnership = new Set([...before.recorded, ...after.recorded]).size - direct;
  const counts = { direct, directHeld, idle: digest.length, review, protected: digest.length - review, unknownActivity: unknownActivity.length,
    recentOrRunning, notLocal, unverifiedOwnership, handoffUnverified: handoffUnverified.length, handoffUnverifiedByCause, handoffLogsUnchecked,
    handoffDependents: handoffDependents.length, handoffDependentsReleased,
    noCoordinator: noCoordinator.length, remote: remote.length, unverifiedLocation: unverifiedLocation.length };
  return { coordinatorId: after.owner.id, asOf: new Date(now).toISOString(), olderThan: new Date(cutoff).toISOString(),
    counts, digest, unknownActivity, heldChildren, handoffUnverified, handoffDependents, noCoordinator, remote, unverifiedLocation };
}

export function renderCoordinatorPreview(preview) {
  const { coordinatorId, counts, digest, unknownActivity, heldChildren, handoffUnverified, handoffDependents } = preview;
  const direct = new Set(heldChildren.map(({ sessionId }) => sessionId.toLowerCase()));
  const byCause = counts.handoffUnverifiedByCause;
  const causes = Object.keys(byCause).sort().map((key) => `${key} ${byCause[key]}`).join(', ');
  const held = (items, label, summary = []) => items.length ? [
    `${items.length} ${label} overall:`, ...summary,
    ...items.filter(({ sessionId }) => !direct.has(sessionId.toLowerCase()))
      .map(({ sessionId, reason, cause }) => `${sessionId} — ${reason}${cause ? ` (${cause})` : ''}`),
  ] : [];
  const ownerHeld = [...handoffUnverified, ...handoffDependents].some((item) => same(item.sessionId, coordinatorId));
  return [
    `Coordinator preview ${ownerHeld ? '(coordinator held)' : coordinatorId}: nothing sent or archived.`,
    `${counts.direct} direct ${counts.direct === 1 ? 'child' : 'children'}${counts.directHeld ? `; ${counts.directHeld} held for hand-off checks` : ''}. Idle over 72 hours: ${counts.review} to review, ${counts.protected} protected.`,
    ...(heldChildren.length ? ['Held direct children:', ...heldChildren.map(({ sessionId, reason }) => `${sessionId} — ${reason}`)] : []),
    ...digest.map((item) => `${item.title} (${item.sessionId}) — idle since ${item.idleSince}; ${item.status}: ${item.reason}`),
    `${counts.unknownActivity} with unknown inactivity; ${counts.recentOrRunning} running or recent; ${counts.notLocal} not verified local; ${counts.unverifiedOwnership} unverified relationships withheld.`,
    ...unknownActivity.map((item) => `${item.title} (${item.sessionId}) — ${item.reason}${item.protection ? `; protected: ${item.protection}` : ''}`),
    ...held(handoffUnverified, `unverified first message${handoffUnverified.length === 1 ? '' : 's'}`, [`Causes: ${causes}.`]),
    ...held(handoffDependents, `dependent session${handoffDependents.length === 1 ? '' : 's'} held`),
    `${counts.handoffDependentsReleased} dependent hold${counts.handoffDependentsReleased === 1 ? '' : 's'} released after archive checks.`,
    `${counts.handoffLogsUnchecked.remoteCloud} remote/cloud logs unchecked; ${counts.handoffLogsUnchecked.unverifiedLocation} unchecked with unknown location.`,
    `Separate older workspaces: ${counts.noCoordinator} without a coordinator, ${counts.remote} remote, ${counts.unverifiedLocation} with unknown location. Use --json for IDs and checks.`,
  ].join('\n');
}
