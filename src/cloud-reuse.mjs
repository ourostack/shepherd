// A cloud box is billed for most of an hour after its worker finishes, and nothing found stops it sooner (#1338). So the cheap
// place for a coordinator's next job is its own finished worker, while that box is still up. The app's create_session doesn't
// know of one, so this pauses a cloud start once to name it. The same start asked for again goes ahead.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { cloudBlocks, holds } from './cloud-followup.mjs';

export const REUSE = 'cloud-reuse';
// Boxes stopped 50 to 59 minutes after the last turn (12 of them, 1 January 2027), so this leaves time to hand the job over.
export const WARM_MINUTES = 40;
const JOBS = 3;
const KEEP_MS = 24 * 3600000;
const CREATE = /(^|[./_-])create_session$/;

// The caller's own finished cloud workers in the project the call names, or in its own when it names none. One with no context
// is still starting, or never did.
const quote = (v) => `'${String(v).replaceAll("'", "''")}'`;
const workersSql = (caller, project) => `SELECT s.id, coalesce(w.name, s.title) AS name, s.updated_at AS at,
  p.github_owner || '/' || p.github_repo AS repo, s.context_current_tokens AS used, s.context_input_token_limit AS room
FROM workspaces w JOIN sessions s ON s.id = w.session_id JOIN projects p ON p.id = w.project_id
JOIN remote_environments re ON re.id = coalesce(
  CASE WHEN json_valid(s.execution_location) THEN coalesce(json_extract(s.execution_location, '$.host_id'), json_extract(s.execution_location, '$.remote.host_id')) END,
  w.host_id)
WHERE w.creator_session_id = ${quote(caller)} AND json_extract(re.kind_json, '$.envKind') = 'managed-sandbox'
  AND s.context_current_tokens > 0 AND s.is_running = 0 AND s.was_interrupted = 0 AND s.archived_at IS NULL AND w.archived_at IS NULL
  AND w.project_id = ${project ? quote(project) : `(SELECT project_id FROM workspaces WHERE session_id = ${quote(caller)})`}`;

const ago = (minutes) => (minutes < 1.5 ? 'just now' : `${Math.round(minutes)} minutes ago`);

// Makes a file only if it isn't there, so of several starts asked for at once each is given another worker.
function first(dir, name) {
  try { fs.writeFileSync(path.join(dir, name), '', { flag: 'wx' }); return true; } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  }
}

export async function reuse(d, call) {
  if (!CREATE.test(call.toolName ?? '') || !/^[a-z0-9-]+$/i.test(call.sessionId ?? '')) return {};
  const args = typeof call.toolArgs === 'string' ? JSON.parse(call.toolArgs) : call.toolArgs;
  if (args?.execution_location !== 'cloud' || args.session_kind === 'chat') return {};
  const dir = path.join(d.state, REUSE);
  fs.mkdirSync(dir, { recursive: true });
  const kept = fs.readdirSync(dir).filter((f) => {
    if (d.now() - (fs.statSync(path.join(dir, f), { throwIfNoEntry: false })?.mtimeMs ?? 0) < KEEP_MS) return true;
    fs.rmSync(path.join(dir, f), { force: true });
    return false;
  });
  const asked = `start.${createHash('sha256').update(JSON.stringify([call.sessionId, args.project_id ?? null, args.name ?? args.kickoff?.prompt ?? null])).digest('hex').slice(0, 24)}`;
  if (kept.includes(asked)) return {};
  const warm = (await d.sql(workersSql(call.sessionId, args.project_id)))
    .map((w) => ({ ...w, idle: (d.now() - Date.parse(w.at)) / 60000 }))
    .filter((w) => w.idle <= WARM_MINUTES && !(w.used > w.room / 2)
      && kept.filter((f) => f.startsWith(`${w.id}.`)).length < JOBS - 1
      && !cloudBlocks(d).some((b) => b.reason === 'spent' && holds(b, w.repo)))
    .sort((a, b) => a.idle - b.idle);
  const worker = warm.find((w) => first(dir, `${w.id}.${Date.parse(w.at)}`));
  if (!worker || !first(dir, asked)) return {};
  return { permissionDecision: 'deny', permissionDecisionReason: `No box was started, because one of yours is free: give this job to your cloud worker ${JSON.stringify(worker.name ?? worker.id)} (${worker.id}) in ${worker.repo} with send_session_message. `
    + `It finished its turn ${ago(worker.idle)}, and its box usually stays up and billed for most of an hour after that, as a new one's would. (get_session can't see a cloud worker's activity. This comes from the app's own record.) `
    + 'Send the whole assignment, and say that it is a separate job: first commit anything uncommitted to the earlier branch, and say so and stop if that can\'t be done. Then work on the branch this job names, or else on a new one from the latest default branch, with its own pull request if the job calls for one. '
    + 'Ask it to report to you with send_session_message when it is done or stuck, because you may get no notice that this job finished. It can still take corrections to the earlier work. '
    + 'If this job needs another model or fresh eyes, such as a review of that worker\'s own change, or that worker still has checks or corrections to come, call create_session again unchanged and it goes ahead.' };
}
