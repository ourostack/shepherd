// Messages to a command-line session (`copilot -p`), which the app does not hold and which takes no input once it has started.
// Copilot runs the hooks in <copilot home>/hooks in every session, so Shepherd leaves the message in its state folder and the
// session's own hook prints it after the current tool call, or as the agent is about to finish. Nothing is stopped.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ShepherdError } from './error.mjs';
import { readFrom, TAIL_BYTES } from './history.mjs';
import { stableNode } from './install.mjs';
import { parseLines } from './rows.mjs';
import { readJson, sessionsRoot, writeJson } from './store.mjs';

const BOXES = ['waiting', 'claimed', 'given', 'unread'];
const CLAIM_MS = 2 * 60000;
const KEEP_MS = 7 * 24 * 3600000;
const PREFIX_MIN = 8;
const root = (d) => path.join(d.state, 'cli-mail');
const hookFile = (d) => path.join(d.copilotHome, 'hooks', 'shepherd.json');
const quote = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;
const names = (dir) => { try { return fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { return []; } };

// Most tool calls have no message waiting, so the shell answers those without starting Node.
function hookText(d, node) {
  const dir = root(d);
  const command = (event) => ({ type: 'command', timeoutSec: 60,
    bash: `for f in ${quote(path.join(dir, 'waiting'))}/*.json; do [ -e "$f" ] && exec ${quote(node)} ${quote(path.join(dir, 'hook.mjs'))} ${quote(dir)} ${event}; break; done; echo '{}'` });
  return `${JSON.stringify({ version: 1, hooks: { postToolUse: [command('postToolUse')], agentStop: [command('agentStop')] } }, null, 2)}\n`;
}

function put(file, text) {
  try { if (fs.readFileSync(file, 'utf8') === text) return false; } catch { /* not there yet */ }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
  return true;
}

// Installs the hook, and keeps when it first arrived: a session that started before then never loaded it.
export function installCliHook(d, { node = stableNode(process.execPath), now = d.now() } = {}) {
  const dir = root(d);
  for (const box of BOXES) fs.mkdirSync(path.join(dir, box), { recursive: true, mode: 0o700 });
  const had = fs.existsSync(hookFile(d));
  put(path.join(dir, 'hook.mjs'), fs.readFileSync(fileURLToPath(new URL('./cli-hook.mjs', import.meta.url)), 'utf8'));
  put(hookFile(d), hookText(d, node));
  const since = path.join(dir, 'since.json');
  if (!had || !Number.isFinite(readJson(since, {}).at)) writeJson(since, { at: now }, { strict: true });
}

// The live process that holds a session, or null when it has ended. A process that started after the lock was written only
// reuses the number.
async function holder(d, id, table) {
  const { listHostProcesses, readInuseLockPids } = await import('./abrupt-recovery.mjs');
  const pids = readInuseLockPids(d.copilotHome, id, { strict: true });
  if (!pids.length) return null;
  const processes = await (table?.() ?? (d.listProcesses ?? listHostProcesses)({ commands: false }));
  return processes.find((p) => {
    if (!pids.includes(p.pid) || p.zombie) return false;
    const lock = fs.statSync(path.join(sessionsRoot(d), id, `inuse.${p.pid}.lock`), { throwIfNoEntry: false });
    return lock && !(p.startMs > lock.mtimeMs + 2000);
  }) ?? null;
}

// The session folder a whole id, or a unique start of one, names on this machine; null when there is none.
export function cliSessionId(d, value) {
  const wanted = String(value ?? '').trim().toLowerCase();
  if (wanted.length < PREFIX_MIN || !/^[a-z0-9-]+$/.test(wanted)) return null;
  let ids;
  try { ids = fs.readdirSync(sessionsRoot(d)).filter((f) => f.toLowerCase().startsWith(wanted)); } catch { return null; }
  const exact = ids.find((f) => f.toLowerCase() === wanted);
  if (exact) return exact;
  if (ids.length > 1) throw new ShepherdError({ code: 'ambiguous-session', problem: `'${value}' matches ${ids.length} sessions`, fix: 'give the whole session id' });
  return ids[0] ?? null;
}

// Why a message cannot reach this session now, or null when it can.
export async function cliProblem(d, id) {
  let live;
  try { live = await holder(d, id); }
  catch (error) { return `could not check whether session ${id} is still running (${error.code ?? error.message}). It is safe to send again`; }
  if (!live) return `session ${id} has ended. It ran on the command line, and no process holds it now, so nothing can read a message there`;
  const { at } = readJson(path.join(root(d), 'since.json'), {});
  if (!Number.isFinite(at) || !fs.existsSync(hookFile(d))) return `session ${id} is running on the command line, and Shepherd's hook, which such a session reads messages through, is not installed on this machine. shepherd watch installs it for sessions that start afterwards`;
  // ps gives whole seconds.
  if (live.startMs < at) return `session ${id} is running on the command line, and it started before Shepherd's hook was installed, so it cannot read messages. Sessions started since can`;
  return null;
}

export const cliLabel = (label, ref) => `${label} <!-- shepherd-request: ${ref} -->`;

export function leaveMail(d, { id, ref, text }) {
  const name = `${id}.${String(d.now()).padStart(15, '0')}.${ref}.json`;
  writeJson(path.join(root(d), 'waiting', name), { text }, { strict: true });
}

// Read: the message is in the session's history, and the agent has taken a step since.
function evidence(d, { session_id: id, request_id: ref, cursor }) {
  const file = d.historyPath(id);
  const size = fs.statSync(file).size;
  let offset = cursor?.offset ?? 0, shown = false;
  while (offset < size) {
    const batch = readFrom(file, offset, Math.min(TAIL_BYTES, size - offset), undefined, () => {}, true);
    if (batch.offset <= offset) break;
    offset = batch.offset;
    for (const event of parseLines(batch.lines)) {
      if (event.agentId !== undefined) continue;
      if (shown && event.type === 'assistant.message') return 'read';
      if (event.type !== 'assistant.message' && JSON.stringify(event).includes(`shepherd-request: ${ref}`)) shown = true;
    }
  }
  return shown ? 'shown' : null;
}

export async function observeCliMail(d, check) {
  const checked = { checked_at: new Date(d.now()).toISOString() };
  try {
    // Before the history: a session that ends in between has written all it will.
    const live = await holder(d, check.session_id);
    const seen = evidence(d, check);
    if (seen === 'read') return { ...checked, receipt_state: 'received', receipt_note: 'The agent took its next step with this message in front of it.' };
    if (!live) return { ...checked, receipt_state: 'not_observed', receipt_note: 'The session ended before its agent read this message.' };
    const waiting = names(path.join(root(d), 'waiting')).some((f) => f.endsWith(`.${check.request_id}.json`));
    return { ...checked, receipt_state: 'queued', receipt_note: waiting && !seen
      ? 'Waiting for the current tool call to end. The agent has not read it yet.'
      : 'Handed to the session. The agent has not taken its next step yet.' };
  } catch (error) {
    return { ...checked, receipt_state: 'unavailable', receipt_note: `Shepherd could not check the session (${error.code ?? error.message}). Do not resend.` };
  }
}

// One pass of upkeep: the hook is in place, a message a killed hook took goes back, one for an ended session stops waiting
// (while any waits, every session's hook starts Node), and old copies go.
export async function tendCliMail(d) {
  installCliHook(d);
  const at = (box, name = '') => path.join(root(d), box, name);
  const age = (file) => d.now() - (fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? d.now());
  const move = (from, to) => { try { fs.renameSync(from, to); } catch (error) { if (error.code !== 'ENOENT') throw error; } };
  for (const name of names(at('claimed'))) if (age(at('claimed', name)) > CLAIM_MS) move(at('claimed', name), at('waiting', name));
  let table;
  const once = async () => (table ??= await (d.listProcesses ?? (await import('./abrupt-recovery.mjs')).listHostProcesses)({ commands: false }));
  for (const name of names(at('waiting'))) if (!await holder(d, name.split('.')[0], once)) move(at('waiting', name), at('unread', name));
  for (const box of ['given', 'unread']) for (const name of names(at(box))) if (age(at(box, name)) > KEEP_MS) fs.rmSync(at(box, name), { force: true });
}
