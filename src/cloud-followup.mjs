import path from 'node:path';
import { readJson, SEND_WAIT_MS } from './store.mjs';
import { sendOnce } from './socket.mjs';
import { coordinatorOf, handoffSuccessors } from './coordinator.mjs';

export const BLOCKS = 'cloud-blocks.json';
export const ownerOf = (repo) => (typeof repo === 'string' && repo.includes('/') ? repo.split('/')[0].toLowerCase() : null);
// A lane with no --repo is held by every owner's block: it may be one of theirs.
export const holds = (b, repo) => (b.owner ? repo == null || ownerOf(repo) === b.owner : (b.repo ?? null) === null || b.repo === repo);

export function cloudBlocks(d, now = d.now()) {
  const raw = readJson(path.join(d.state, BLOCKS), []);
  return (Array.isArray(raw) ? raw : []).filter((b) => b && Number.isFinite(b.until) && b.until > now);
}

export const FOLLOW_UP = 'Messaging a finished cloud session restarts its box and costs money. Give the follow-up to a local worker on the same branch. A worker still running can finish and push.';

// A remote workspace can also be an SSH host. Only a managed sandbox is a cloud box.
export const SESSIONS = `SELECT s.id, w.id AS workspaceId, coalesce(w.name, s.title) AS name, w.branch,
  p.github_owner || '/' || p.github_repo AS repo, w.coordinating_creator_session_id AS coordinatingCreatorSessionId,
  s.execution_location AS location, s.is_running AS running, w.host_id AS host, json_extract(re.kind_json, '$.envKind') AS env
FROM sessions s LEFT JOIN workspaces w ON w.session_id = s.id
LEFT JOIN projects p ON p.id = w.project_id
LEFT JOIN remote_environments re ON re.id = coalesce(
  CASE WHEN json_valid(s.execution_location) THEN coalesce(json_extract(s.execution_location, '$.host_id'), json_extract(s.execution_location, '$.remote.host_id')) END,
  w.host_id)
WHERE s.archived_at IS NULL AND w.archived_at IS NULL`;

export async function cloudSendProblem(d, row) {
  if (row.kind !== 'workspace' || row.isRunning || row.state === 'working') return null;
  const spent = cloudBlocks(d).filter((b) => b.reason === 'spent');
  if (!spent.length) return null;
  let workers;
  try { workers = await d.sql(SESSIONS); } catch {
    if (!row.remote || !spent.some((b) => holds(b, row.projectRepo))) return null;
    return 'could not check whether this idle remote session would restart a paid cloud box. Check shepherd place cloud-status before retrying';
  }
  const worker = workers.find((w) => w.env === 'managed-sandbox' && (w.id === row.id || (w.workspaceId && w.workspaceId === row.workspaceId)));
  if (!worker || !spent.some((b) => holds(b, row.projectRepo ?? worker.repo))) return null;
  const branch = row.branch || worker.branch;
  return `cloud is closed for compute costs. ${FOLLOW_UP}${branch ? ` Branch for the local worker: ${branch}.` : ''}`;
}

export async function warnCoordinators(d, reserve) {
  if (!d.sql || !d.exchange) return null;
  const pending = cloudBlocks(d).filter((b) => b.reason === 'spent' && !b.notified);
  if (!pending.length) return null;
  let listed;
  try { listed = await d.sql(SESSIONS); } catch {
    return 'could not check cloud workers to warn their coordinators; retry shepherd place when the app database is available';
  }
  if (pending.some((b) => b.usage)) {
    try {
      const chats = await d.sql('SELECT session_id, coordinating_creator_session_id FROM chat_parent_links WHERE coordinating_creator_session_id IS NOT NULL');
      const parents = new Map(chats.map((c) => [c.session_id, c.coordinating_creator_session_id]));
      listed = listed.map((w) => !w.workspaceId && parents.has(w.id)
        ? { ...w, coordinatingCreatorSessionId: parents.get(w.id) } : w);
    } catch (error) {
      // Older databases have no chat links. A failed read, though, must leave the notice unclaimed.
      if (!/no such table: chat_parent_links\b/i.test(error.message)) {
        return 'could not check chat coordinators; retry shepherd place when the app database is available';
      }
    }
  }
  const blocks = reserve(pending);
  if (!blocks.length) return null;
  const calculated = blocks.filter((b) => b.usage);
  const groups = new Map();
  const successorOf = handoffSuccessors(d);
  for (const w of listed) {
    const block = w.env === 'managed-sandbox' && blocks.find((b) => holds(b, w.repo));
    if (!block && !calculated.length) continue;
    const coordinator = coordinatorOf(w, listed, { successorOf, d: d.historyPath ? d : undefined });
    if (!coordinator?.id) continue;
    // The notice must not itself restart an idle cloud coordinator.
    const target = listed.find((r) => r.id === coordinator.id);
    if (target.location !== 'local' || (target.host ?? 'local') !== 'local') continue;
    const group = groups.get(target.id) ?? new Set();
    if (block) group.add(`${JSON.stringify(w.name || w.id)} (${w.id}): cloud closed until ${new Date(block.until).toISOString()}`);
    // A running coordinator may be about to start its first cloud worker for this owner.
    if (target.running) for (const b of calculated) {
      if (b !== block && [target.repo, w.repo].some((repo) => repo && holds(b, repo))) {
        group.add(`${b.owner}'s repositories: cloud closed until ${new Date(b.until).toISOString()}`);
      }
    }
    if (group.size) groups.set(target.id, group);
  }
  let failed = 0;
  await Promise.all([...groups].map(async ([id, sessions]) => {
    const prompt = `Shepherd: cloud is closed for compute costs. ${FOLLOW_UP}\n${[...sessions].join('\n')}`;
    try {
      const sent = await sendOnce(d, id, prompt, d.sendWaitMs ?? SEND_WAIT_MS, 'immediate', { deliveryEvidence: true });
      if (!sent.ok) failed++;
    } catch { failed++; }
  }));
  return failed ? `could not confirm ${failed} coordinator ${failed === 1 ? 'notice' : 'notices'}; check the coordinator histories before sending another notice` : null;
}
