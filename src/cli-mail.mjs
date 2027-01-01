// Messages to a command-line session (`copilot -p`), which the app does not hold and which takes no input once it has started.
// Copilot runs the hooks in <copilot home>/hooks in every session, so Shepherd leaves the message in its state folder and the
// session's own hook prints it after the current tool call, or as the agent is about to finish. Nothing is stopped.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BLOCKS } from './cloud-followup.mjs';
import { AGAIN_MINUTES, SHOWN } from './cloud-hook.mjs';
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

// It runs after every tool call of every session, so the shell starts Node only for a session with something of its own to read.
// Copilot writes a hook's input without waiting for room, so it uses a whole core from the start of the hook until the input is
// read, and on a Mac with many pipes open a new pipe holds only 512 bytes. So the shell reads the input itself, first, in one
// hook: starting `cat`, Node or a second hook keeps that core busy for longer. The shell reads a byte at a time, so `cat` takes
// what is left of a large input.
const READ = `IFS= read -r -d '' -n 16384 call && call="$call$(cat)"`;

function hookText(d, node) {
  const dir = root(d);
  const blocks = quote(path.join(d.state, BLOCKS));
  const mail = (event) => `for f in ${quote(path.join(dir, 'waiting'))}/*.json; do [ -e "$f" ] || break; id=\${f##*/}; id=\${id%%.*}; case "$call" in *"$id"*) printf %s "$call" | ${quote(node)} ${quote(path.join(dir, 'hook.mjs'))} ${quote(dir)} ${event}${event === 'postToolUse' ? ` ${blocks} ${quote(path.join(dir, 'cloud-hook.mjs'))} ${quote(d.copilotHome)} ${quote(d.state)}` : ''}; exit;; esac; done`;
  // Node starts only when there is a block this session wasn't told of lately. The call names its session first.
  const cloud = (event) => `if [ -e ${blocks} ]; then id=\${call#*'"sessionId":"'}; id=\${id%%'"'*}; case "$call" in *get_session*) told= ;; *) told=$(find ${quote(path.join(d.state, SHOWN))}/"$id" -newer ${blocks} -mmin -${AGAIN_MINUTES} 2>/dev/null) ;; esac; if [ -z "$told" ]; then printf %s "$call" | ${quote(node)} ${quote(path.join(dir, 'cloud-hook.mjs'))} ${quote(d.copilotHome)} ${quote(d.state)} ${event} 2>/dev/null && exit; fi; fi`;
  const command = (...parts) => ({ type: 'command', timeoutSec: 60, bash: [READ, ...parts, "echo '{}'"].join('; ') });
  // Copilot refuses the call when this kind of hook fails, so it ends well whatever happened to Node.
  const reuse = { type: 'command', timeoutSec: 20, matcher: '(?:.*[./_-])?create_session',
    bash: `${READ}; case "$call" in *create_session*) out=$(printf %s "$call" | ${quote(node)} ${quote(path.join(dir, 'cloud-hook.mjs'))} ${quote(d.copilotHome)} ${quote(d.state)} preToolUse 2>/dev/null) && [ -n "$out" ] && printf %s "$out" && exit 0;; esac; echo '{}'` };
  // A call with a message waiting asks the message's hook for the cloud line too, so one call can still bring both.
  return `${JSON.stringify({ version: 1, hooks: { preToolUse: [reuse], userPromptSubmitted: [command(cloud('userPromptSubmitted'))], postToolUse: [command(mail('postToolUse'), cloud('postToolUse'))], agentStop: [command(mail('agentStop'))] } }, null, 2)}\n`;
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
  // A release's folder goes when a newer one is kept, and a session keeps the hook it started with, so it calls this one file.
  put(path.join(dir, 'cloud-hook.mjs'), `import { runCloudHook } from ${JSON.stringify(new URL('./cloud-hook.mjs', import.meta.url).href)};\nawait runCloudHook(process.argv.slice(2));\n`);
  put(hookFile(d), hookText(d, node));
  const since = path.join(dir, 'since.json');
  if (!had || !Number.isFinite(readJson(since, {}).at)) writeJson(since, { at: now }, { strict: true });
}

// When the live process that holds a session started, or null when the session has ended. A process that started after the lock
// was written only reuses the number. It asks about that one process: listing them all can take over 15 seconds on a busy Mac.
async function heldSince(d, id) {
  const { parseProcessStart, readInuseLockPids, readProcessField } = await import('./abrupt-recovery.mjs');
  const running = d.isRunning ?? ((pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } });
  for (const pid of readInuseLockPids(d.copilotHome, id, { strict: true })) {
    if (!running(pid)) continue;
    const lock = fs.statSync(path.join(sessionsRoot(d), id, `inuse.${pid}.lock`), { throwIfNoEntry: false });
    let started;
    try { started = parseProcessStart(await (d.readProcessField ?? readProcessField)(pid, 'lstart')).ms; }
    catch (error) { if (!running(pid)) continue; throw error; }
    if (!Number.isFinite(started)) throw new Error('ps gave no start time');
    if (lock && started <= lock.mtimeMs + 2000) return started;
  }
  return null;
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
  try { live = await heldSince(d, id); }
  catch (error) { return `could not check whether session ${id} is still running (${error.code ?? error.message}). It is safe to send again`; }
  if (live === null) return `session ${id} has ended: no process on its machine holds it, so nothing would read the message. To carry on its work, resume it there with copilot --resume=${id}, or start a new session`;
  const { at } = readJson(path.join(root(d), 'since.json'), {});
  if (!Number.isFinite(at) || !fs.existsSync(hookFile(d))) return `session ${id} is running on the command line, but its machine has no Shepherd hook for it to read messages through. Shepherd's resident watch installs the hook there, for sessions that start afterwards`;
  // ps gives whole seconds.
  if (live < at) return `session ${id} is running on the command line, and it started before Shepherd's hook was installed, so it cannot read messages. Wait for it to finish, or stop it and resume it with copilot --resume=${id}, which loads the hook`;
  return null;
}

// Copilot cuts a hook's text here. The marker goes last, so finding it in the history shows the whole message arrived.
const TEXT_MAX = 10240;
export function mailText(text, ref) {
  const whole = `${text}\n\n<!-- shepherd-request: ${ref} -->`;
  const over = Buffer.byteLength(whole) - TEXT_MAX;
  return over > 0 ? { over } : { text: whole };
}

export function leaveMail(d, { id, ref, text }) {
  const name = `${id}.${String(d.now()).padStart(15, '0')}.${ref}.json`;
  writeJson(path.join(root(d), 'waiting', name), { text }, { strict: true });
}

// Read: the message is in the session's history, and the agent has taken a step since.
function evidence(d, { session_id: id, request_id: ref, cursor }) {
  const file = d.historyPath(id);
  const size = fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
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
  const dir = root(d);
  const find = (box) => names(path.join(dir, box)).find((f) => f.endsWith(`.${check.request_id}.json`));
  try {
    let seen = evidence(d, check);
    const live = seen === 'read' || await heldSince(d, check.session_id) !== null;
    // It may have read the message and ended since the first look.
    if (!live) seen = evidence(d, check);
    if (seen === 'read') return { ...checked, receipt_state: 'received', receipt_note: 'The agent took its next step with this message in front of it.' };
    // Take it back, so a session resumed later cannot read what its sender was told it never read.
    if (!live) for (const box of ['waiting', 'claimed']) { const left = find(box); if (left) move(path.join(dir, box, left), path.join(dir, 'unread', left)); }
    if (!live && seen) return { ...checked, receipt_state: 'not_observed', receipt_note: 'The session ended before its agent took a step with this message. It is in the history, so the agent sees it if the session is resumed.' };
    if (!live || find('unread')) return { ...checked, receipt_state: 'not_observed', receipt_note: 'The session ended before its agent read this message, and it will not be delivered now.' };
    return { ...checked, receipt_state: 'queued', receipt_note: !seen && find('waiting')
      ? 'The agent has not read it yet. It arrives when a tool call succeeds or the agent is about to finish; an idle session gets it in its next turn.'
      : 'Handed to the session. The agent has not taken its next step yet.' };
  } catch (error) {
    return { ...checked, receipt_state: 'unavailable', receipt_note: `Shepherd could not check the session (${error.code ?? error.message}). Do not resend.` };
  }
}

const move = (from, to) => { try { fs.renameSync(from, to); } catch (error) { if (error.code !== 'ENOENT') throw error; } };

// One pass of upkeep: the hook is in place, a message a killed hook took goes back, one for an ended session stops waiting
// so it cannot arrive in a later resume, and old copies go.
export async function tendCliMail(d) {
  installCliHook(d);
  const at = (box, name = '') => path.join(root(d), box, name);
  const age = (file) => d.now() - (fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? d.now());
  for (const name of names(at('claimed'))) if (age(at('claimed', name)) > CLAIM_MS) move(at('claimed', name), at('waiting', name));
  for (const name of names(at('waiting'))) {
    // One session that cannot be checked is left for the next pass.
    if (await heldSince(d, name.split('.')[0]).catch(() => undefined) === null) move(at('waiting', name), at('unread', name));
  }
  const told = path.join(d.state, SHOWN);
  for (const id of fs.existsSync(told) ? fs.readdirSync(told) : []) if (age(path.join(told, id)) > KEEP_MS) fs.rmSync(path.join(told, id), { force: true });
  for (const box of ['given', 'unread']) for (const name of names(at(box))) if (age(at(box, name)) > KEEP_MS) fs.rmSync(at(box, name), { force: true });
}
