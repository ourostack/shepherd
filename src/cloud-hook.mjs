// What a session is told while cloud is closed for spent compute. The app's own send_session_message and create_session know
// nothing of the block, so the line has to reach the agent before it calls them. It only informs: no call is refused. The one
// call it pauses, once, is a cloud start the caller's own finished worker could take (cloud-reuse.mjs).
import fs from 'node:fs';
import path from 'node:path';
import { BLOCKS, holds, SESSIONS } from './cloud-followup.mjs';
import { reuse } from './cloud-reuse.mjs';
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

const maybeCloud = (w) => w.env === 'managed-sandbox' || (!w.env && ((w.host && w.host !== 'local') || /remote/.test(w.location)));

function told(marker) {
  try { return { at: 0, said: '', ...JSON.parse(fs.readFileSync(marker, 'utf8')) }; } catch { return { at: 0, said: '' }; }
}

// The line for every agent, at its first prompt or tool call after the closure changes and again after a few hours. The marker
// keeps what was said. It is made newer than the block list whatever the answer, so the shell starts Node once and not at every call.
function general(d, call, blocks) {
  if (!/^[a-z0-9-]+$/i.test(call.sessionId ?? '')) return {};
  const marker = path.join(d.state, SHOWN, call.sessionId);
  const last = told(marker);
  // A list that can't be read says nothing about whether cloud is open.
  const said = blocks ? blocks.map((b) => `${scope(b)} until ${day(b.until)}`).sort().join('; ') : last.said;
  const again = said !== last.said || (blocks && said && d.now() - last.at >= AGAIN_MINUTES * 60000);
  // Its age is the shell's clock for saying it again, so a call that says nothing leaves a fresh one alone.
  const seen = fs.statSync(marker, { throwIfNoEntry: false })?.mtimeMs;
  if (again || !(seen > fs.statSync(path.join(d.state, BLOCKS)).mtimeMs && d.now() - seen < AGAIN_MINUTES * 60000)) {
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, JSON.stringify({ at: again ? d.now() : last.at, said }));
  }
  if (!again) return {};
  if (!said) return { additionalContext: 'The cloud closure you were told about is over. `shepherd place` says where work can go now.' };
  return { additionalContext: `Cloud is closed because its included compute is spent: ${said}. Until then, creating a cloud session or messaging a finished one runs it on the account owner's bill. Give that work to a local session, on the same branch if there is one. A cloud session still running can finish and push.` };
}

async function finishedWorker(d, call, blocks, list) {
  let args = call.toolArgs;
  if (typeof args === 'string') try { args = JSON.parse(args); } catch { return {}; }
  const id = args?.project_session_id;
  if (typeof id !== 'string' || !id || !blocks?.length) return {};
  // Listing sessions asks the app, so the database first says whether this could be a cloud worker.
  const workers = await d.sql(SESSIONS);
  const known = workers.find((w) => w.workspaceId === id || w.id === id);
  if (known ? !maybeCloud(known) : !workers.some(maybeCloud)) return {};
  const matches = (await list(d)).filter((r) => rowIds(r).includes(id));
  if (matches.length !== 1) throw new Error('session not found');
  const [row] = matches;
  if (row.kind !== 'workspace' || row.isRunning || row.state === 'working') return {};
  const worker = workers.find((w) => w.id === row.id || (w.workspaceId && w.workspaceId === row.workspaceId));
  if (!worker || (!worker.env && row.remote)) throw new Error('location unavailable');
  if (worker.env !== 'managed-sandbox') return {};
  const block = blocks.filter((b) => holds(b, row.projectRepo ?? worker.repo)).sort((a, b) => b.until - a.until)[0];
  if (!block) return {};
  const branch = row.branch || worker.branch;
  return { additionalContext: `Cloud is closed until ${day(block.until)}. This cloud worker isn't running, and a message wakes it on the account owner's bill. ${branch ? `Its branch is ${branch}: carry on there with a local worker.` : 'Carry on with a local worker.'}` };
}

export async function cloudHook(d, event, call, { list = rows } = {}) {
  if (event === 'preToolUse') {
    try { return await reuse(d, call); } catch (error) {
      log(d, `could not look for a finished worker to take this job: ${error.message}`);
      return {};
    }
  }
  let raw;
  try { raw = fs.readFileSync(path.join(d.state, BLOCKS), 'utf8'); } catch (error) {
    if (error.code !== 'ENOENT') log(d, `could not read the cloud block: ${error.code}`);
    return {};
  }
  let blocks = null;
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
  try { out = await cloudHook(deps({ copilotHome, state }), event, JSON.parse(fs.readFileSync(0, 'utf8'))); } catch (error) {
    log({ state, now: Date.now }, `could not run: ${error.message}`);
  }
  fs.writeSync(1, JSON.stringify(out));
}
