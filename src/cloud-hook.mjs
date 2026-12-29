// What a session is told while cloud is closed for spent compute. The app's own send_session_message and create_session know
// nothing of the block, so the line has to reach the agent before it calls them. It only informs: no call is refused.
import fs from 'node:fs';
import path from 'node:path';
import { BLOCKS, holds, SESSIONS } from './cloud-followup.mjs';
import { rowIds, rows } from './rows.mjs';
import { deps } from './sessions.mjs';

export const SHOWN = 'cloud-shown';
// An agent told once had forgotten 29 hours later.
export const AGAIN_MINUTES = 360;

const day = (ms) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const scope = (b) => (b.owner ? `${b.owner}'s repositories` : b.repo ?? 'every repository');

function log(d, problem) {
  try { fs.appendFileSync(path.join(d.state, 'cloud-hook.log'), `${new Date(d.now()).toISOString()} ${problem}\n`); } catch { /* best effort */ }
}

// The line for every agent, at its first prompt or tool call after a block is written and again every few hours. The marker
// is written whatever the answer, so the shell starts Node once and not at every call.
function general(d, call, blocks) {
  if (call.agentId || !/^[a-z0-9-]+$/i.test(call.sessionId ?? '')) return {};
  const marker = path.join(d.state, SHOWN, call.sessionId);
  const shown = fs.statSync(marker, { throwIfNoEntry: false })?.mtimeMs;
  if (shown > fs.statSync(path.join(d.state, BLOCKS)).mtimeMs && d.now() - shown < AGAIN_MINUTES * 60000) return {};
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, '');
  if (!blocks.length) return {};
  return { additionalContext: `Cloud is closed because its included compute is spent: ${blocks.map((b) => `${scope(b)} until ${day(b.until)}`).join('; ')}. Until then, creating a cloud session or messaging a finished one runs it on the account owner's bill. Give that work to a local session, on the same branch if there is one. A cloud session still running can finish and push.` };
}

async function finishedWorker(d, call, blocks, list) {
  let args = call.toolArgs;
  if (typeof args === 'string') try { args = JSON.parse(args); } catch { return {}; }
  const id = args?.project_session_id;
  if (typeof id !== 'string' || !id || !blocks.length) return {};
  const matches = (await list(d)).filter((r) => rowIds(r).includes(id));
  if (matches.length !== 1) throw new Error('session not found');
  const [row] = matches;
  if (row.kind !== 'workspace' || row.isRunning || row.state === 'working') return {};
  const worker = (await d.sql(SESSIONS)).find((w) => w.id === row.id || (w.workspaceId && w.workspaceId === row.workspaceId));
  if (!worker || (!worker.env && row.remote)) throw new Error('location unavailable');
  if (worker.env !== 'managed-sandbox') return {};
  const block = blocks.filter((b) => holds(b, row.projectRepo ?? worker.repo)).sort((a, b) => b.until - a.until)[0];
  if (!block) return {};
  const branch = row.branch || worker.branch;
  return { additionalContext: `Cloud is closed until ${day(block.until)}. This cloud worker has finished, and a message wakes it on the account owner's bill. ${branch ? `Its branch is ${branch}: carry on there with a local worker.` : 'Carry on with a local worker.'}` };
}

export async function cloudHook(d, event, call, { list = rows } = {}) {
  let raw;
  try { raw = fs.readFileSync(path.join(d.state, BLOCKS), 'utf8'); } catch (error) {
    if (error.code !== 'ENOENT') log(d, `could not read the cloud block: ${error.code}`);
    return {};
  }
  let blocks = [];
  try {
    blocks = JSON.parse(raw).filter((b) => b && b.reason === 'spent' && Number.isFinite(b.until) && b.until > d.now());
  } catch { log(d, 'could not read the cloud block: it is not a list'); }
  if (event === 'postToolUse' && /(^|[./_-])get_session$/.test(call.toolName ?? '')) {
    try {
      const line = await finishedWorker(d, call, blocks, list);
      if (line.additionalContext) return line;
    } catch (error) { log(d, `could not tell where the session runs: ${error.message}`); }
  }
  try { return general(d, call, blocks); } catch (error) {
    log(d, `could not show the cloud block: ${error.message}`);
    return {};
  }
}

export async function runCloudHook([copilotHome, state, event]) {
  let out = {};
  try { out = await cloudHook(deps({ copilotHome, state }), event, JSON.parse(fs.readFileSync(0, 'utf8'))); } catch { /* leave the answer as it was */ }
  fs.writeSync(1, JSON.stringify(out));
}
