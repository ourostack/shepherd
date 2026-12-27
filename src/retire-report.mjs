// Reporting is downstream of retirement. Only a proposed archive can count
// as eligible; a size action or a workspace's age never confers permission.
export const THREE_DAYS = 3 * 24 * 60 * 60 * 1000;

// SQLite's unzoned timestamps are UTC. Date.parse alone uses the host's
// zone for them and silently rolls invalid dates into the following month.
export function timestamp(value) {
  if (typeof value !== 'string') return NaN;
  const match = /^(\d{4}-\d\d-\d\d)(?:[T ]([0-2]\d:\d\d:\d\d(?:\.\d+)?)(Z|[+-]\d\d:\d\d)?)?$/.exec(value);
  if (!match) return NaN;
  const [, date, time = '00:00:00', zone = 'Z'] = match;
  const day = Date.parse(date);
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== date || Number(time.slice(0, 2)) >= 24) return NaN;
  return Date.parse(`${date}T${time}${zone}`);
}

export function remoteLocation(value) {
  if (value === 'cloud' || value === 'remote') return true;
  if (typeof value !== 'string') return false;
  try {
    const location = JSON.parse(value);
    if (location?.kind !== 'remote') return false;
    if (!Object.hasOwn(location, 'host_id')) return true;
    const host = location.host_id;
    return typeof host === 'string' && host.trim() !== '' && host.trim() !== 'local';
  } catch { return false; }
}

export function excludedReason(row) {
  // Gate flags deliberately include unknowns; only positive evidence can
  // justify a factual label in the report.
  if (row.wasInterrupted) return row.inventory.was_interrupted === 1 ? 'interrupted' : 'unverified-state';
  if (row.isRunning) return 'running';
  if (row.remote) return 'location';
  if (row.state !== 'idle') return 'unverified-state';
  if (row.openPullRequest) {
    // The gate also protects incomplete PR records. Do not call them open.
    try {
      const { workspace_prs, contexts } = row.inventory;
      const links = [...(JSON.parse(workspace_prs) ?? []), ...(JSON.parse(contexts) ?? []).flatMap((c) => c.links)];
      if (links.some((pr) => /^(open|draft)$/i.test(Array.isArray(pr) ? pr[3] : JSON.parse(pr)?.state))) return 'open-pr';
    } catch { /* Unknown PR evidence is still a hold. */ }
    return 'unverified-pr';
  }
  return row.automation ? 'automation' : 'unverified';
}

// The ordinary plan classifies hand-offs by canonical session ID. Stronger
// alias checks can protect a preview without changing this primary cohort.
export function primaryClassifier(claims) {
  const linked = new Set();
  for (const [id, entry] of Object.entries(claims)) if (entry.predecessor) {
    linked.add(id);
    linked.add(entry.predecessor);
  }
  return (row) => {
    if (row.isRunning || row.state !== 'idle' || row.awaiting || row.remote || row.wasInterrupted || row.openPullRequest || row.automation) {
      return excludedReason(row);
    }
    if (linked.has(row.id)) return 'handoff-linked';
    return row.coordinatingCreatorSessionId ? null : 'no-coordinator';
  };
}

export function childReason(children) {
  return children.some((child) => child.isRunning) ? 'active-child' : 'unverified-child';
}

function counts(decisions) {
  const byReason = {};
  let eligible = 0;
  for (const row of decisions) {
    if (row.decision === 'eligible') eligible++;
    byReason[row.reason] = (byReason[row.reason] ?? 0) + 1;
  }
  return { total: decisions.length, eligible, held: decisions.length - eligible, byReason };
}

// An alias records a lookup target, not a previous binding. Even an idle
// project session last updated before the alias was created has no recorded
// transfer to the current session in this schema.
function collisionGroup({ keys, rowCount, sources }, workspaces, unbound) {
  const bound = sources.filter((s) => s.workspaceId !== null);
  const workspaceIds = [...new Set(bound.map((s) => s.workspaceId))];
  const group = { keys, rowCount, workspaceIds };
  const unknown = (reason) => ({ ...group, aliasLinks: 'unknown', succession: 'unknown', reason });
  const contradictory = (reason) => ({ ...group, aliasLinks: 'contradictory', succession: 'contradictory', reason });
  if (bound.length > 1) return contradictory('competing-bindings');
  if (!bound.length || sources.length !== rowCount || sources.length !== keys.length + 1) return unknown('unverified-links');
  const [owner] = bound;
  const current = workspaces.get(owner.workspaceId);
  if (!current || current.id !== owner.sessionId || !current.alias_links) return unknown('unverified-links');
  const aliases = JSON.parse(current.alias_links);
  let missingLink = false, unknownType = false, chatAlias = false, missingTime = false, laterActivity = false;
  for (const source of sources) {
    if (source === owner) continue;
    const prior = unbound.get(source.sessionId);
    const links = aliases.filter(([id]) => id?.toLowerCase() === source.sessionId.toLowerCase());
    const fields = owner.matches[source.sessionId];
    if (!prior || links.length !== 1 || links[0][0] !== source.sessionId || links[0][1] !== owner.workspaceId
      || fields?.length !== 1 || fields[0] !== 'workspace_session_aliases.session_id') {
      missingLink = true;
      continue;
    }
    if (prior.session_type === 'general_chat' || current.session_type === 'general_chat') chatAlias = true;
    if (prior.session_type !== 'project' || current.session_type !== 'project') unknownType = true;
    const created = timestamp(links[0][2]);
    if (!Number.isFinite(created)) missingTime = true;
    if (prior.is_running === 1 || timestamp(prior.updated_at) > created) laterActivity = true;
  }
  if (chatAlias) return contradictory('chat-alias');
  if (missingLink) return unknown('unverified-links');
  if (unknownType) return unknown('unknown-session-type');
  return { ...group, aliasLinks: 'confirmed', succession: 'unknown',
    reason: missingTime ? 'missing-alias-time' : laterActivity ? 'alias-activity' : 'alias-link-only' };
}

export function planReport(plan, actions) {
  const cutoff = plan.now - THREE_DAYS;
  const entries = new Map(actions.map((a) => [a.id, a]));
  const bound = new Map(), unbound = new Map();
  for (const record of plan.records) {
    const { workspace_id: workspaceId, id } = record;
    if (workspaceId !== null) {
      if (!bound.has(workspaceId)) bound.set(workspaceId, record);
    } else if (id !== null) unbound.set(id, record);
  }
  const decision = (record) => {
    const sessionId = record.workspace_id === null ? record.id : record.binding;
    const held = (reason) => ({ sessionId, decision: 'held', reason });
    if (plan.failed) return held('unverified-inventory');
    if (sessionId === null) return held('no-session');
    if (record.id === null) return held('missing-session');
    if (record.archived) return held('archived-session');
    const action = entries.get(sessionId);
    if (action?.what === 'archive') return { sessionId, decision: 'eligible', reason: action.reason };
    if (action?.reason === 'ambiguous-identity') return held(action.reason);
    if (plan.missingLinks) return held('unverified-links');
    const reason = plan.excluded.get(sessionId) ?? action?.reason ?? 'unverified';
    if (reason === 'location') return held(record.repeated_location === 0 && remoteLocation(record.execution_location) ? 'remote' : 'unverified-location');
    return held(reason);
  };
  const workspaces = [...bound.values()].map((r) => {
    const updated = timestamp(r.workspace_updated);
    return { workspaceId: r.workspace_id, ...decision(r), olderThanThreeDays: Number.isFinite(updated) ? updated < cutoff : null };
  });
  const chats = plan.missingSessions ? null : [...unbound.values()].filter((r) => r.session_type === 'general_chat').map(decision);
  const groups = new Map();
  for (const { identity } of actions) if (identity) {
    const key = JSON.stringify(identity.keys);
    if (!groups.has(key)) groups.set(key, collisionGroup(identity, bound, unbound));
  }
  return {
    asOf: new Date(plan.now).toISOString(), olderThan: new Date(cutoff).toISOString(),
    workspaces, chats, unboundSessionCount: chats ? unbound.size - chats.length : null, collisions: [...groups.values()],
    counts: {
      all: counts(workspaces), olderThanThreeDays: counts(workspaces.filter((r) => r.olderThanThreeDays)),
      unknownUpdatedAt: workspaces.filter((r) => r.olderThanThreeDays === null).length, chats: chats && counts(chats),
    },
  };
}

// A relationship schema failure can prevent all normal decisions while
// leaving the unarchived workspace IDs readable. Preserve the CLI error.
export async function failedPlan(d, plan) {
  if (!plan.records) {
    const columns = new Set((await d.sql(`SELECT m.name || '.' || p.name AS field
      FROM sqlite_schema m JOIN pragma_table_info(m.name) p WHERE m.name IN ('workspaces','sessions')`)).map((r) => r.field));
    const field = (name) => columns.has(`workspaces.${name}`) ? `w.${name}` : 'NULL';
    plan.missingSessions = !['workspaces.session_id', 'sessions.id', 'sessions.session_type', 'sessions.archived_at'].every((name) => columns.has(name));
    plan.records = await d.sql(`SELECT w.id AS workspace_id, ${field('session_id')} AS binding, ${field('updated_at')} AS workspace_updated
      ${plan.missingSessions ? '' : ', s.id, s.session_type'} FROM workspaces w
      ${plan.missingSessions ? '' : 'FULL JOIN sessions s ON w.session_id = s.id'}
      WHERE w.archived_at IS NULL ${plan.missingSessions ? '' : 'AND (w.id IS NOT NULL OR s.archived_at IS NULL)'}`);
  }
  return planReport({ ...plan, now: d.now(), failed: true }, []);
}

export function reportLines(report, retire, size, actionLine) {
  const { all, olderThanThreeDays: old, chats } = report.counts;
  const summary = ({ total, eligible, held }, noun) => `${total} ${noun}${total === 1 ? '' : 's'}: ${eligible} eligible, ${held} held.`;
  const lines = [
    `${summary(all, 'workspace')} ${old.total} older than 3 days: ${old.eligible} eligible, ${old.held} held.`,
    chats ? summary(chats, 'chat') : 'Chat counts unavailable.',
  ];
  if (report.counts.unknownUpdatedAt) lines.push(`Workspace update time unknown: ${report.counts.unknownUpdatedAt}.`);
  const schedules = [...retire, ...size].filter(a => a.reason === 'desk-schedules');
  const holds = retire.filter((a) => a.what === 'hold' && a.reason !== 'desk-schedules');
  const actions = [...retire.filter((a) => a.what !== 'hold'), ...size.filter(a => a.reason !== 'desk-schedules')];
  lines.push(...schedules.map(actionLine));
  for (const action of actions.slice(0, 8)) lines.push(actionLine(action));
  if (actions.length > 8) lines.push(`${actions.length - 8} more actions.`);
  if (holds.length <= 6 && holds.every((a) => a.why.length <= 500)) lines.push(...holds.map(actionLine));
  if (report.collisions.length) lines.push(`${report.collisions.length} identity conflict${report.collisions.length === 1 ? '' : 's'}. Alias links alone cannot confirm succession.`);
  if (all.held || chats?.held || holds.length || actions.length > 8) lines.push('For individual decisions and counts by reason, run shepherd retire plan --json.');
  return lines;
}
