import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BLOCKS, FOLLOW_UP, holds, SESSIONS } from './cloud-followup.mjs';
import { rowIds, rows } from './rows.mjs';
import { deps } from './sessions.mjs';

function log(d, problem) {
  try { fs.appendFileSync(path.join(d.state, 'cloud-hook.log'), `${new Date(d.now()).toISOString()} ${problem}\n`); } catch { /* best effort */ }
}

export async function cloudHook(d, event, call, { list = rows } = {}) {
  if (event !== 'sessionStart' && (event !== 'postToolUse' || !/(^|[._-])get_session$/.test(call.toolName ?? ''))) return {};
  let blocks;
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(d.state, BLOCKS), 'utf8'));
    if (!Array.isArray(raw)) throw new Error('invalid blocks');
    blocks = raw.filter((b) => b && b.reason === 'spent' && Number.isFinite(b.until) && b.until > d.now());
  } catch (error) {
    if (error.code !== 'ENOENT') log(d, 'could not read cloud block');
    return {};
  }
  if (!blocks.length) return {};
  if (event === 'sessionStart') {
    const scopes = blocks.map((b) => `${b.owner ? `owner ${b.owner}` : b.repo || 'all repositories'} until ${new Date(b.until).toISOString()}`).join('; ');
    return { additionalContext: `Cloud is closed for compute costs (${scopes}). ${FOLLOW_UP}` };
  }
  let args = call.toolArgs;
  if (typeof args === 'string') try { args = JSON.parse(args); } catch { return {}; }
  const id = args?.project_session_id;
  if (typeof id !== 'string' || !id) return {};
  let row, worker;
  try {
    const matches = (await list(d)).filter((r) => rowIds(r).includes(id));
    if (matches.length !== 1) throw new Error('session not found');
    row = matches[0];
    if (row.kind !== 'workspace' || row.isRunning || row.state === 'working') return {};
    const workers = await d.sql(SESSIONS);
    worker = workers.find((w) => w.id === row.id || (w.workspaceId && w.workspaceId === row.workspaceId));
    if (!worker || (!worker.env && row.remote)) throw new Error('location unavailable');
  } catch {
    log(d, 'could not read session location');
    return {};
  }
  if (worker.env !== 'managed-sandbox') return {};
  const block = blocks.filter((b) => holds(b, row.projectRepo ?? worker.repo)).sort((a, b) => b.until - a.until)[0];
  if (!block) return {};
  const branch = row.branch || worker.branch;
  return { additionalContext: `Cloud is closed until ${new Date(block.until).toISOString()}. ${FOLLOW_UP}${branch ? ` Branch for the local worker: ${branch}.` : ''}` };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [home, state, event] = process.argv.slice(2);
  try {
    const call = JSON.parse(fs.readFileSync(0, 'utf8'));
    process.stdout.write(JSON.stringify(await cloudHook(deps({ copilotHome: home, state }), event, call)));
  } catch { process.stdout.write('{}'); }
}
