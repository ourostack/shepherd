import { checkpoint, recentHistoryFacts, sessionActivity, stillIdle } from './delivery.mjs';
import { ShepherdError } from './error.mjs';
import { liveRivalClaimants, succeedsAny } from './handoff.mjs';
import { landedGate } from './landed.mjs';
import { plain } from './notice.mjs';
import { finished, retirementInventory, runtimeReady } from './retire-inventory.mjs';
import { excludedReason, remoteLocation, THREE_DAYS, timestamp } from './retire-report.mjs';
import { parseLines, rowIds } from './rows.mjs';
import { drainTargets, isOversizeSession, readPending } from './store.mjs';
import { explicitStopReason } from './wakes.mjs';

export const validCoordinatorId = (id) => typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id);
const fail = (problem) => {
  throw new ShepherdError({ code: 'retire-coordinator', problem, fix: 'check the current coordinator in the app and retry shepherd retire plan --coordinator <session-uuid>' });
};
const direct = (record) => record.workspace_id ? record.workspace_coordinator : record.chat_link ? record.chat_coordinator : record.inline_coordinator;
const same = (a, b) => a?.toLowerCase() === b?.toLowerCase();

async function snapshot(d, requested) {
  const plan = { preview: true, excluded: new Map() };
  const { listed, verify } = await retirementInventory(d, plan);
  const active = plan.records.filter((r) => r.id && !r.archived);
  const matches = active.filter((r) => same(r.id, requested));
  if (matches.length !== 1 || plan.missingLinks) fail('the coordinator is missing, archived or not uniquely identified');
  const owner = matches[0];
  const rows = new Map(listed.map((row) => [row.id, row]));
  const live = new Set(listed.flatMap(rowIds));
  const aliases = (r) => rowIds({ id: r.id, workspaceId: r.workspace_id, aliases: JSON.parse(r.aliases) });
  // A workspace without a current session can still claim an alias. It
  // cannot establish a unique owner, even though it is not a retiree.
  const bindings = new Map();
  for (const record of plan.records) {
    for (const key of new Set(aliases(record).map((id) => id.toLowerCase()))) bindings.set(key, (bindings.get(key) ?? 0) + 1);
  }
  const disputed = (record) => aliases(record).some((id) => bindings.get(id.toLowerCase()) !== 1);
  if (plan.excluded.has(owner.id) || owner.execution_location !== 'local' || (owner.host_id ?? 'local') !== 'local'
    || owner.was_interrupted !== 0 || ![0, 1].includes(owner.is_running)
    || (owner.workspace_id ? owner.session_type !== 'project' : owner.session_type !== 'general_chat')
    || disputed(owner) || !Number.isFinite(timestamp(owner.updated_at))
    || aliases(owner).some((id) => liveRivalClaimants(id, '', live, plan.claims).length)) {
    fail('could not verify a unique current local coordinator');
  }
  const directRows = active.filter((r) => r !== owner && same(direct(r), owner.id));
  const children = new Map();
  for (const record of directRows) {
    const row = rows.get(record.id);
    if (!row?.inventory || row.identityHold || disputed(record) || plan.excluded.has(record.id) || !same(record.coordinator, owner.id)
      || row.coordinatingCreatorSessionId !== owner.id || (!record.workspace_id && record.session_type !== 'general_chat')) continue;
    children.set(row.id, row);
  }
  const drains = new Set(d.drainTargets ? d.drainTargets() : drainTargets());
  const targets = new Set([...drains].map((id) => id.toLowerCase()));
  for (const row of listed) if (rowIds(row).some((id) => targets.has(id.toLowerCase()))) drains.add(row.id);
  return { ...plan, owner, rows, listed, children, verify, drains,
    unverifiedOwnership: new Set(directRows.map((r) => r.id)).size - children.size };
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
  if (succeedsAny(row.id, view.drains, view.claims)) return 'drain-target';
  if (isOversizeSession(d, row.id)) return 'oversize';
  if (view.claims[row.id]?.predecessor || Object.values(view.claims).some((entry) => entry.predecessor === row.id)) return 'handoff-linked';
  if (view.listed.some((other) => other.relatedParents?.has(row.id))) return 'has-children';
  return null;
}

async function inspect(d, row, view, cutoff) {
  const activity = history(d, row, cutoff);
  if (!activity.stamp) return activity;
  const observed = await sessionActivity(d, row.id, 1000, true);
  if (!await runtimeReady(d, row, observed)) {
    const { live, items } = observed;
    if (live?.is_running === true) return { recent: true };
    if (items?.length) return { reason: 'queued' };
    if (live?.awaiting_input || live?.awaiting_user_input || live?.awaiting_plan_approval || live?.awaiting_permission) return { reason: 'waiting' };
    return { reason: 'unverified-activity' };
  }
  let reason = protection(d, row, view);
  if (!reason) {
    const ok = await view.verify(row, {
      quietBefore: cutoff - 1,
      checkWork: async () => {
        if (await landedGate(row, d)) reason = 'unlanded';
        return !reason;
      },
    });
    if (!ok && !reason) return { reason: 'unverified-activity' };
  }
  return { ...activity, reason };
}

// These rows are operator diagnostics. They never belong to the owner's
// digest. Age here is workspace age, not proof that its session is idle.
function diagnostics(view, cutoff) {
  const noCoordinator = [], remote = [], unverifiedLocation = [];
  for (const r of view.records) {
    if (!r.workspace_id || !(timestamp(r.workspace_updated) < cutoff)) continue;
    const item = { workspaceId: r.workspace_id, sessionId: r.binding, checks: {
      activity: 'unchecked', queue: 'unchecked', liveness: 'unchecked', stop: 'unchecked', children: 'unchecked',
      successor: 'unchecked', drain: 'unchecked', checkout: 'unchecked',
    } };
    if (!r.id || r.archived) continue;
    if (r.execution_location !== 'local' || (r.host_id ?? 'local') !== 'local') {
      if (!r.repeated_location && remoteLocation(r.execution_location)) remote.push({ ...item, reason: 'remote' });
      else unverifiedLocation.push({ ...item, reason: 'unverified-location' });
    } else if (r.workspace_coordinator === null) {
      const row = view.rows.get(r.id);
      noCoordinator.push({ ...item, link: { field: 'workspaces.coordinating_creator_session_id', value: null },
        checks: { ...item.checks, coordinator: 'missing', automation: !row?.inventory || ![0, 1].includes(r.agent_merge) ? 'unknown' : row.automation ? 'present' : 'none',
          pullRequest: !row?.inventory ? 'unknown' : row.openPullRequest ? 'protected' : 'none' } });
    }
  }
  return { noCoordinator, remote, unverifiedLocation };
}

export async function coordinatorPreview(d, requested) {
  if (!validCoordinatorId(requested)) fail('a full coordinator session UUID is required');
  const now = d.now(), cutoff = now - THREE_DAYS;
  const before = await snapshot(d, requested);
  const observations = new Map();
  for (const row of before.children.values()) {
    const r = row.inventory;
    if (row.isRunning || timestamp(r.updated_at) >= cutoff || timestamp(r.workspace_updated) >= cutoff) {
      observations.set(row.id, { recent: true });
      continue;
    }
    if (row.remote) { observations.set(row.id, { notLocal: true }); continue; }
    try { observations.set(row.id, await inspect(d, row, before, cutoff)); }
    catch { observations.set(row.id, { reason: 'unverified-activity' }); }
  }
  // A second child can take minutes to check. Revalidate earlier children
  // and the owner before any session titles leave this read-only preview.
  for (const [id, observation] of observations) {
    if (observation.stamp && !await runtimeReady(d, before.children.get(id))) observations.set(id, { reason: 'unverified-activity' });
  }
  const after = await snapshot(d, requested);
  if (JSON.stringify(before.owner) !== JSON.stringify(after.owner)) fail('the coordinator changed during the preview');
  const digest = [], unknownActivity = [];
  let recentOrRunning = 0, notLocal = 0, unverifiedOwnership = before.unverifiedOwnership;
  for (const [id, observation] of observations) {
    const row = after.children.get(id);
    if (!row || before.children.get(id).identityHold || JSON.stringify(before.children.get(id).inventory) !== JSON.stringify(row.inventory)) {
      unverifiedOwnership++;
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
  const direct = digest.length + unknownActivity.length + recentOrRunning + notLocal;
  const counts = { direct, idle: digest.length, review, protected: digest.length - review, unknownActivity: unknownActivity.length,
    recentOrRunning, notLocal, unverifiedOwnership, noCoordinator: noCoordinator.length, remote: remote.length, unverifiedLocation: unverifiedLocation.length };
  return { coordinatorId: after.owner.id, asOf: new Date(now).toISOString(), olderThan: new Date(cutoff).toISOString(),
    counts, digest, unknownActivity, noCoordinator, remote, unverifiedLocation };
}

export function renderCoordinatorPreview(preview) {
  const { coordinatorId, counts, digest, unknownActivity } = preview;
  return [
    `Coordinator preview ${coordinatorId}: nothing sent or archived.`,
    `${counts.direct} direct children. Idle over 72 hours: ${counts.review} to review, ${counts.protected} protected.`,
    ...digest.map((item) => `${item.title} (${item.sessionId}) — idle since ${item.idleSince}; ${item.status}: ${item.reason}`),
    `${counts.unknownActivity} with unknown inactivity; ${counts.recentOrRunning} running or recent; ${counts.notLocal} not verified local; ${counts.unverifiedOwnership} unverified relationships withheld.`,
    ...unknownActivity.map((item) => `${item.title} (${item.sessionId}) — ${item.reason}${item.protection ? `; protected: ${item.protection}` : ''}`),
    `Separate older workspaces: ${counts.noCoordinator} without a coordinator, ${counts.remote} remote, ${counts.unverifiedLocation} with unknown location. Use --json for IDs and checks.`,
  ].join('\n');
}
