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
  s.execution_location AS location, w.host_id AS host, json_extract(re.kind_json, '$.envKind') AS env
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
  if (!d.sql || !d.exchange || !cloudBlocks(d).some((b) => b.reason === 'spent' && !b.notified)) return null;
  let listed;
  try { listed = await d.sql(SESSIONS); } catch {
    return 'could not check cloud workers to warn their coordinators; retry shepherd place when the app database is available';
  }
  const blocks = reserve();
  const groups = new Map();
  const successorOf = handoffSuccessors(d);
  for (const w of listed) {
    if (w.env !== 'managed-sandbox') continue;
    const block = blocks.find((b) => holds(b, w.repo));
    if (!block) continue;
    const coordinator = coordinatorOf(w, listed, { successorOf });
    if (!coordinator?.id) continue;
    // The notice must not itself restart an idle cloud coordinator.
    const target = listed.find((r) => r.id === coordinator.id);
    if (target.location !== 'local' || (target.host ?? 'local') !== 'local') continue;
    const group = groups.get(target.id) ?? [];
    group.push(`${JSON.stringify(w.name || w.id)} (${w.id}): cloud closed until ${new Date(block.until).toISOString()}`);
    groups.set(target.id, group);
  }
  let failed = 0;
  for (const [id, sessions] of groups) {
    const prompt = `Shepherd: cloud is closed for compute costs. ${FOLLOW_UP}\n${sessions.join('\n')}`;
    try {
      const sent = await sendOnce(d, id, prompt, d.sendWaitMs ?? SEND_WAIT_MS, 'immediate', { deliveryEvidence: true });
      if (!sent.ok) failed++;
    } catch { failed++; }
  }
  return failed ? `could not confirm ${failed} coordinator ${failed === 1 ? 'notice' : 'notices'}; check the coordinator histories before sending another notice` : null;
}
