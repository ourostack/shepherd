// Ouroboros' voice in the app: a message to a session goes out as a peer message from a durable app session named "Ouroboros", the
// way one session messages another, never as a prompt the app shows as the owner's own. The app's socket has no frame for a
// peer message (its send_session_message is a tool a session's agent calls), so that chat's agent makes the call: Shepherd
// asks it to, then reads its history to see that the call went out with exactly the text it was given.
import { APP_DOWN, ShepherdError } from './error.mjs';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { formatForApp } from './format.mjs';
import { allSuccessions, claimants } from './handoff.mjs';
import { readFrom, readTail } from './history.mjs';
import { MAX_HISTORY_BYTES } from './sessions.mjs';
import { readJson, statePath, writeJson } from './store.mjs';

export const IDENTITY_NAME = 'Ouroboros';
export const IDENTITY_MODEL = 'claude-haiku-4.5';
export const IDENTITY_PROJECT = 'ourostack/shepherd';
export const identityProject = (env = process.env) => env.SHEPHERD_IDENTITY_PROJECT || IDENTITY_PROJECT;
export const RELAY_WAIT_MS = 120000;
// How long an unconfirmed relay request must be old before Shepherd checks whether it was lost.
export const LOST_REQUEST_MS = 10 * 60_000;
// Errors that mean the app could not start or keep the relay's runtime, not that a message was refused. Add a signature here.
export const RELAY_START_FAILURES = [/session host is disposed/i, /JSON-RPC connection is closed/i, /session replaced before message dispatch/i];
// This many such failures in a row, the first and last this far apart, retire the relay on the next send.
export const RELAY_RETIRE_FAILURES = 2;
export const RELAY_RETIRE_SPAN_MS = 5 * 60_000;
const PROBE_WAIT_MS = 10000;
const POLL_MS = 1000;
const TOOL = 'send_session_message';
const identityFile = (d) => statePath(d, 'identity');
const same = (got, want) => isRecord(got) && Object.keys(got).length === Object.keys(want).length && Object.keys(want).every((k) => got[k] === want[k]);
const isRecord = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const fileIdentity = (stat) => stat ? `${stat.dev}:${stat.ino}` : null;

// The relay request the identity session's agent is given: its one tool call, as JSON, and the rule to change nothing.
export const relayRequest = (args, requestId) => `Relay request. Call the ${TOOL} tool exactly once with the JSON object below as its arguments, then reply "sent". Copy the argument JSON verbatim, including escapes. If you must enter decoded values, decode the JSON once; do not rewrite, normalize punctuation, or add arguments.\nRequest ID (not a tool argument): ${requestId}\n${JSON.stringify(args).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)}`;

// The relay's tool arguments for a send: the target and the message formatted for the app's markdown. The tool takes no delivery mode.
export const relayArgs = (id, message) => ({ session_id: id, message: formatForApp(message) });

// The identity session: the stored one while the app still lists it, else a new session named Ouroboros (which is stored).
export async function identity(d, { rows, create }) {
  const stored = readJson(identityFile(d), {}).session_id;
  const listed = await rows(d);
  const row = listed.find((r) => r.id === stored);
  if (typeof stored === 'string' && row) return { id: stored, name: IDENTITY_NAME, row };
  return makeIdentity(d, create);
}

async function makeIdentity(d, create) {
  // A chat shows to its peers as "General Chat" whatever its title; a project session shows under its name.
  const made = await create(d, { name: IDENTITY_NAME, project_id: identityProject(), workspace_type: 'branch', kickoff: { model: IDENTITY_MODEL } });
  if (!made.ok || !made.session_id) throw new ShepherdError({ code: 'no-identity', problem: `the app would not make Ouroboros' own session (${made.error ?? 'no reason given'})`, fix: APP_DOWN });
  writeJson(identityFile(d), { session_id: made.session_id, name: IDENTITY_NAME, at: new Date(d.now()).toISOString() });
  return { id: made.session_id, name: IDENTITY_NAME };
}

// Shepherd's recorded hand-offs (lineage and successions), or none when they cannot be read.
function recordedSuccessions(d) {
  try { return allSuccessions(d); } catch { return {}; }
}

// Where a relay to `id` goes: the newest listed session in its recorded hand-off chain, else `id` itself.
export function relayTarget(d, id, listed) {
  const live = new Set((listed ?? []).map((r) => r?.id));
  const successions = recordedSuccessions(d);
  const seen = new Set([id]);
  let found = id;
  for (let at = claimants(id, successions)[0]?.id; at; at = claimants(at, successions)[0]?.id) {
    // Sessions that claim to succeed each other own nothing for certain.
    if (seen.has(at)) return id;
    seen.add(at);
    if (live.has(at)) found = at;
  }
  return found;
}

// Every session recorded as taking over `id`'s job, directly or across hand-offs.
function successorsOf(d, id) {
  const successions = recordedSuccessions(d);
  const found = new Set();
  for (const queue = [id]; queue.length;) {
    for (const { id: next } of claimants(queue.shift(), successions)) {
      if (next !== id && !found.has(next)) { found.add(next); queue.push(next); }
    }
  }
  return found;
}

const delivered = (end) => end?.success === true && !toolFailure(end.result);
const failureOf = (end) => String(end.error?.message ?? toolFailure(end.result) ?? 'the app did not confirm the message').slice(0, 200);
const otherCall = (got, want) => {
  if (!isRecord(got)) return 'other arguments';
  if (got.session_id === want.session_id) return got.message === want.message ? 'extra arguments' : 'a different message';
  return got.message === want.message ? `the same message for ${got.session_id}, which is not a recorded successor of ${want.session_id}` : `another message for ${got.session_id}`;
};

// Older prompts lack interactionId. Exclude further steps of the run already in progress at submission.
function precedingRun(file) {
  for (const line of readTail(file, 128 * 1024).reverse()) {
    if (!line.includes('assistant.turn_start')) continue;
    try {
      const event = JSON.parse(line);
      if (event.type === 'assistant.turn_start' && event.agentId === undefined) return event.data?.interactionId;
    } catch { /* A partial line cannot identify a run. */ }
  }
}

// Tie an exact call and its completion to the run that consumed the unique relay prompt. The app records a run as one turn per
// model step, each turn_start carrying the run's interactionId; a run ends with a step that called no tools, or when another run
// starts. Without an interactionId the prompt's own turn is its run. Once that run has ended its outcome is final: an exact
// successful call is 'sent', so is the same message sent to one of `request.successors` (sessions recorded as succeeding the
// target), and anything else 'failed'. Until then only an exact call settles it.
export function relayOutcome(lines, args, since, calls = new Map(), request = null) {
  if (request) request.moved ??= new Map();
  for (const line of lines) {
    if (!line) continue;
    if (request?.ended) break;
    let e;
    try { e = JSON.parse(line); } catch {
      if (request) { request.phase = null; calls.clear(); request.moved.clear(); }
      continue;
    }
    if (!isRecord(e) || e.agentId !== undefined) continue;
    const data = e.data;
    if (request) {
      if (e.type === 'user.message') {
        if (data?.content === request.prompt) {
          request.phase = 'submitted';
          request.expectedRun = typeof data.interactionId === 'string' ? data.interactionId : null;
        } else if (request.phase === 'submitted' && !request.expectedRun) request.phase = null;
      }
      // A prompt queued mid-turn is recorded before the earlier turn ends; only its own turn's end closes it.
      // A new turn start while it runs means its end went unrecorded, so that closes it too, without a verdict.
      if (e.type === 'assistant.turn_start') {
        const run = typeof data?.interactionId === 'string' ? data.interactionId : null;
        // A queued prompt can precede several more steps of the previous interaction.
        if (!request.phase) request.previousRun = run;
        if (request.phase === 'submitted' && (request.expectedRun ? run !== request.expectedRun : run && run === request.previousRun)) continue;
        if (request.phase === 'submitted') Object.assign(request, { phase: 'running', run, tools: false });
        else if (request.phase === 'between' && run === request.run) Object.assign(request, { phase: 'running', tools: false });
        else if (request.phase === 'between') Object.assign(request, { phase: null, ended: true });
        else request.phase = null;
      }
      const owner = request.run ?? request.expectedRun;
      if (owner && data?.interactionId && data.interactionId !== owner) continue;
      if (request.phase === 'running' && (e.type === 'tool.execution_start' || (e.type === 'assistant.message' && data?.toolRequests?.length))) request.tools = true;
      if (e.type === 'assistant.turn_end' && request.phase === 'running') {
        if (request.run && request.tools) request.phase = 'between';
        else Object.assign(request, { phase: null, ended: true });
      }
      if (['abort', 'session.shutdown', 'session.resume', 'session.start'].includes(e.type)) request.phase = null;
      if (request.phase !== 'running' && request.phase !== 'between') continue;
    }
    const id = data?.toolCallId;
    if (e.type === 'tool.execution_start' && data?.toolName === TOOL && typeof id === 'string'
      && (!request || request.phase === 'running') && Date.parse(e.timestamp) >= since) {
      const got = data.arguments;
      if (same(got, args)) calls.set(id, null);
      else if (request && isRecord(got) && request.successors?.has(got.session_id) && same(got, { ...args, session_id: got.session_id })) request.moved.set(id, { session_id: got.session_id, end: null });
      else if (request) request.other ??= otherCall(got, args);
    }
    if (e.type === 'tool.execution_complete' && calls.has(id)) calls.set(id, data);
    if (e.type === 'tool.execution_complete' && request?.moved.has(id)) request.moved.get(id).end = data;
  }
  const ends = [...calls.values()];
  if (ends.some(delivered)) return { state: 'sent' };
  if (request?.ended) {
    const moved = [...request.moved.values()];
    const to = moved.find((m) => delivered(m.end));
    if (to) return { state: 'sent', successor: to.session_id, note: `the relay sent it to ${to.session_id}, which succeeds ${args.session_id}` };
    const tried = [...ends, ...moved.map((m) => m.end)].filter(Boolean).at(-1);
    const why = tried ? `; its call failed: ${failureOf(tried)}` : request.other ? `; it called ${TOOL} with ${request.other}` : '';
    return { state: 'failed', final: true, error: `the relay's turn ended without the exact ${TOOL} call${why}` };
  }
  if (ends.length && ends.every(Boolean)) return { state: 'failed', error: failureOf(ends.at(-1)) };
  return { state: 'pending' };
}

function toolFailure(result) {
  if (typeof result === 'string') {
    try { return toolFailure(JSON.parse(result)); } catch { return null; }
  }
  if (!isRecord(result)) return null;
  if (result.isError === true || result.ok === false) return result.error?.message || result.error || (typeof result.content === 'string' && result.content) || 'the relay tool reported an error';
  if (result.structuredContent) return toolFailure(result.structuredContent);
  if (typeof result.content === 'string') return toolFailure(result.content);
  if (Array.isArray(result.content)) {
    for (const block of result.content) {
      const error = block?.type === 'text' ? toolFailure(block.text) : null;
      if (error) return error;
    }
  }
  return null;
}

const SETTLE_SCAN_BYTES = 8 * 1024 * 1024;

// The recovery lock names its process. A lock whose process is gone is abandoned; one takeover claim at a time
// re-checks it under that claim before replacing it. Anything unclear stays held.
function claimRecovery(lock) {
  try { return createLock(lock); } catch (error) {
    if (error.code !== 'EEXIST' || !abandoned(lock)) throw error;
    let takeover;
    try { takeover = fs.openSync(`${lock}.takeover`, 'wx', 0o600); } catch { throw error; }
    try {
      if (!abandoned(lock)) throw error;
      fs.unlinkSync(lock);
      return createLock(lock);
    } finally {
      fs.closeSync(takeover);
      fs.unlinkSync(`${lock}.takeover`);
    }
  }
}

function createLock(lock) {
  const fd = fs.openSync(lock, 'wx', 0o600);
  fs.writeSync(fd, String(process.pid));
  return fd;
}

function lockOwner(lock) {
  try { return Number(fs.readFileSync(lock, 'utf8')); } catch { return null; }
}

function abandoned(lock) {
  const owner = lockOwner(lock);
  if (!Number.isSafeInteger(owner) || owner <= 0 || owner === process.pid) return false;
  try { process.kill(owner, 0); return false; } catch (error) { return error.code === 'ESRCH'; }
}

function releaseRecovery(lock, fd) {
  fs.closeSync(fd);
  if (lockOwner(lock) === process.pid) fs.rmSync(lock, { force: true });
}

// The record's outcome from the relay history: relayOutcome's 'sent' or final 'failed'; 'absent' when every byte after the
// record's offset was read and none names its request ID; otherwise 'pending'.
function recoveredOutcome(d, relayId, previous) {
  const pending = { state: 'pending' };
  if (!Number.isSafeInteger(previous.offset) || previous.offset < 0 || !isRecord(previous.args) || typeof previous.requestId !== 'string' || !previous.requestId) return pending;
  if (previous.key) {
    const saved = readJson(receiptFile(d, previous.key.id), null);
    if (saved?.requestId === previous.requestId && saved.relayId === relayId && saved.key?.fingerprint === previous.key.fingerprint && saved.outcome) return saved.outcome;
  }
  const file = d.historyPath(relayId);
  const history = fs.statSync(file, { throwIfNoEntry: false });
  if (previous.history && previous.history !== fileIdentity(history)) return pending;
  const size = history?.size ?? 0;
  if (size < previous.offset || size > MAX_HISTORY_BYTES) return pending;
  const calls = new Map();
  const request = { prompt: relayRequest(previous.args, previous.requestId), phase: null, previousRun: previous.previousRun, successors: successorsOf(d, previous.args.session_id) };
  let offset = previous.offset;
  let outcome = { state: 'pending' };
  let named = false;
  while (offset < size) {
    let skipped = false;
    const read = readFrom(file, offset, Math.min(SETTLE_SCAN_BYTES, size - offset), undefined, () => { skipped = true; });
    if (read.offset <= offset) return pending;
    if (skipped) return pending;
    offset = read.offset;
    named ||= read.lines.some((line) => line.includes(previous.requestId));
    outcome = relayOutcome(read.lines, previous.args, 0, calls, request);
    if (outcome.state === 'sent' || outcome.final) break;
  }
  const after = fs.statSync(file, { throwIfNoEntry: false });
  if (history && (fileIdentity(after) !== fileIdentity(history) || after.size < offset)) return pending;
  if (outcome.state === 'sent' || outcome.final) return outcome;
  if (outcome.error) return { ...pending, error: outcome.error };
  return !named && offset === size && (after?.size ?? 0) === size ? { state: 'absent' } : pending;
}

const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function receiptFile(d, key) {
  if (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key)) throw new Error('invalid peer receipt key');
  return path.join(d.state, 'peer-receipts', `${key}.json`);
}

export function peerKey({ idempotency_key: key, session_id, message, delivery_mode, as_user }) {
  if (key === undefined) return null;
  if (typeof key !== 'string' || !key.trim() || as_user === true) {
    throw new ShepherdError({ code: 'bad-idempotency-key', problem: '--idempotency-key needs a nonempty key for a peer message', fix: 'use shepherd send <id> --message <text> --idempotency-key <key> without --as-user' });
  }
  return { id: digest(key), fingerprint: digest([session_id, message, delivery_mode ?? 'immediate']) };
}

// Reserve the key before dispatch. Keep the original history cursor, not another copy of the message.
function recordReceipt(d, relayId, record, outcome) {
  if (!record.key) return;
  const file = receiptFile(d, record.key.id);
  const receipt = { ...record, args: undefined, relayId, outcome };
  if (outcome) {
    const saved = readJson(file, null);
    if (saved?.requestId === record.requestId && saved.outcome) return;
    return writeJson(file, receipt, { strict: true });
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(receipt), { flag: 'wx', mode: 0o600 });
}

export function rememberReplyHistory(d, key, requestId, identity) {
  const file = receiptFile(d, key.id);
  const saved = readJson(file, null);
  if (saved?.requestId !== requestId || !saved.key?.context?.cursor) throw new Error('missing reply receipt');
  const cursor = saved.key.context.cursor;
  if (cursor.identity && cursor.identity !== identity) throw new Error('the target history was replaced');
  cursor.identity = identity;
  writeJson(file, saved, { strict: true });
}

// A retry only reads the original request. It never needs to resolve the sidebar or start a new relay.
export function priorPeerSend(d, key, sessionId, message) {
  if (!key) return null;
  const file = receiptFile(d, key.id);
  let saved;
  try {
    saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!saved?.requestId || saved.key?.id !== key.id || !saved.relayId || !saved.target) throw new Error('incomplete receipt');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    return { ok: false, status: 'failed', session_id: sessionId, delivery_state: 'unknown', error: `delivery is unknown: could not read ${file}. Check shepherd messages ${sessionId} before retrying with the same key` };
  }
  if (saved.key.fingerprint !== key.fingerprint) {
    return { ok: false, status: 'failed', session_id: sessionId, delivery_state: 'not_sent', error: `not sent: this key belongs to a different request (${saved.requestId}). Use the original inputs or choose a new key for a new send` };
  }
  const args = relayArgs(saved.target, message);
  let outcome = saved.outcome;
  if (!outcome) {
    try {
      outcome = recoveredOutcome(d, saved.relayId, { ...saved, args });
      if (outcome.state === 'sent' || outcome.final) recordReceipt(d, saved.relayId, saved, outcome);
    } catch { /* Missing evidence never permits a second dispatch. */ }
  }
  const ok = outcome?.state === 'sent';
  const to = outcome?.successor ?? saved.target;
  return {
    ...saved.key.context, ok, status: ok ? 'sent' : 'failed', request_id: saved.requestId, reused: true, session_id: to,
    from: IDENTITY_NAME, from_session_id: saved.relayId, message: args.message, delivery_state: ok ? 'accepted' : 'unknown',
    ...(outcome?.note ? { note: outcome.note } : {}),
    ...(!ok ? { error: `delivery is unknown: ${outcome?.error ?? 'no receipt yet'} for request ${saved.requestId}. Run shepherd messages ${to} or retry with the same key to check again. Nothing was resent` } : {}),
  };
}

// One request on the app's socket and its own reply, or null when the app gave none.
async function probe(d, frame) {
  const request_id = randomUUID();
  const mine = (j) => j.request_id === request_id || j.type === 'socket_error';
  try {
    const got = await d.exchange([{ ...frame, request_id }], { keep: mine, done: mine, waitMs: PROBE_WAIT_MS });
    const last = got.at(-1);
    return last?.request_id === request_id ? last : null;
  } catch { return null; }
}

// A request the relay never recorded is lost once nothing in the app can still run it: the relay has no runtime and the app
// holds no queue for it, or a queue without anything that could be the request (a truncated copy counts). Any unclear probe
// keeps it pending.
async function lostRequest(d, relayId, previous, { anyAge = false } = {}) {
  const since = Date.parse(previous.since);
  if (!anyAge && (!Number.isFinite(since) || d.now() - since < LOST_REQUEST_MS)) return false;
  if (typeof d.exchange !== 'function') return false;
  const live = await probe(d, { type: 'probe_session_liveness', session_id: relayId });
  if (live?.type !== 'session_liveness_result' || live.status !== 'idle_without_runtime' || live.is_running === true || live.error) return false;
  const queue = await probe(d, { type: 'get_session_queue', session_id: relayId });
  if (queue?.type === 'command_result' && queue.error_code === 'session_not_attached') return true;
  if (queue?.type !== 'session_queue' || queue.error || !Array.isArray(queue.data?.items)) return false;
  return !queue.data.items.some((item) => {
    const text = JSON.stringify(item) ?? '';
    return text.includes(previous.requestId) || text.includes('Relay request.');
  });
}

const failuresFile = (d, relayId) => path.join(d.state, `relay-failures-${relayId}.json`);
const clearFailures = (d, relayId) => { try { fs.rmSync(failuresFile(d, relayId), { force: true }); } catch { /* the counter is best effort */ } };

// A relay send the app could not start counts toward retiring that relay; any other error neither counts nor resets.
function countStartFailure(d, relayId, error) {
  if (!RELAY_START_FAILURES.some((signature) => signature.test(String(error)))) return;
  const previous = readJson(failuresFile(d, relayId), {});
  const at = new Date(d.now()).toISOString();
  const count = Number.isSafeInteger(previous.count) && previous.count > 0 ? previous.count : 0;
  writeJson(failuresFile(d, relayId), { relay: relayId, count: count + 1, first: count ? previous.first : at, last: at, error: String(error).slice(0, 200) });
}

// What the old relay's request record says: none, its receipt was found ('sent'), its run ended without one ('failed'), it never
// reached the relay and nothing in the app holds it ('lost'), or it may still run ('live').
async function oldRequest(d, relayId, pending) {
  if (!fs.existsSync(pending)) return 'none';
  const previous = readJson(pending, {});
  if (previous.recoverable !== true) return 'live';
  const outcome = recoveredOutcome(d, relayId, previous);
  if (outcome.state === 'sent' || outcome.state === 'failed') return outcome.state;
  const lost = outcome.state === 'absent' && await lostRequest(d, relayId, previous, { anyAge: true }) && recoveredOutcome(d, relayId, previous).state === 'absent';
  return lost ? 'lost' : 'live';
}

const retiredFile = (d, relayId) => path.join(d.state, `identity.retired-${relayId}.json`);

// A relay the app has repeatedly failed to start is set aside for a fresh one, once its last request cannot still run. Its session is
// never archived or deleted; identity.retired-<id>.json keeps the record and why. identity.json names the old relay until the new one
// is made, so a concurrent send never makes a second one; if the app will not make it, the handoff is undone and tried again next send.
async function retireStuckRelay(d, from, { create }) {
  const failures = readJson(failuresFile(d, from.id), null);
  const first = Date.parse(failures?.first), last = Date.parse(failures?.last);
  if (!(failures?.count >= RELAY_RETIRE_FAILURES) || !(last - first >= RELAY_RETIRE_SPAN_MS)) return from;
  const pending = path.join(d.state, `relay-${from.id}.json`);
  const recovery = `${pending}.recovery`;
  let lock;
  try { lock = claimRecovery(recovery); } catch { return from; }
  const aside = retiredFile(d, from.id);
  try {
    const stored = readJson(identityFile(d), null);
    if (stored?.session_id !== from.id) return from;
    const old = await oldRequest(d, from.id, pending);
    // A found receipt is a confirmed send: the relay runs after all.
    if (old === 'sent') clearFailures(d, from.id);
    if (!['none', 'lost', 'failed'].includes(old)) return from;
    const reason = `${failures.count} sends failed to start the relay between ${failures.first} and ${failures.last}: ${failures.error}`;
    try { writeJson(aside, { ...stored, retired_at: new Date(d.now()).toISOString(), reason }, { strict: true }); } catch { return from; }
    let next;
    try {
      next = await makeIdentity(d, create);
      if (readJson(identityFile(d), {}).session_id !== next.id) throw new ShepherdError({ code: 'no-identity', problem: `the new relay ${next.id} could not be recorded in ${identityFile(d)}`, fix: `check write access to ${d.state} and try again` });
    } catch (error) {
      fs.rmSync(aside, { force: true });
      throw error;
    }
    fs.rmSync(pending, { force: true });
    clearFailures(d, from.id);
    (d.log ?? console.error)(`relay ${from.id}: retired after ${failures.count} failed starts (${failures.error}); new relay ${next.id}; the old session keeps its history (${aside})`);
    return next;
  } finally {
    releaseRecovery(recovery, lock);
  }
}

// Sends `message` to session `id`, or to the newest listed session recorded as succeeding it, as a peer message from Ouroboros.
// `requested` names the session the caller was asked for when it already resolved `id`; follow: false sends to `id` exactly.
// Resolves { ok, from, from_session_id, session_id, requested_session_id?, message, note?, error }.
export async function sendAsPeer(d, id, message, mode, { rows, create, deliver, requested = id, follow = true, key }) {
  let listed;
  const list = async () => (listed ??= await rows(d));
  // The stored relay is read before the sidebar, so a handoff that lands meanwhile is seen below.
  const from = await retireStuckRelay(d, await identity(d, { rows: list, create }), { create });
  const to = follow ? relayTarget(d, id, await list()) : id;
  if (to !== requested) (d.log ?? console.error)(`relay: ${requested} has been succeeded by ${to} in Shepherd's succession records; relaying to ${to}`);
  const args = relayArgs(to, message);
  const base = { from: from.name, from_session_id: from.id, session_id: to, ...(to !== requested ? { requested_session_id: requested } : {}), message: args.message };
  const notSent = (error) => ({ ok: false, ...base, delivery_state: 'not_sent', error: `not sent: ${error}` });
  if (from.row?.awaiting || from.row?.state === 'waiting') return notSent(`the relay session ${from.id} is waiting for ${from.row.awaiting ?? 'input'}; run shepherd open ${from.id} and resolve it before retrying`);
  const bytes = d.historySize(from.id);
  if (bytes > MAX_HISTORY_BYTES) return notSent(`the relay session ${from.id} has ${bytes} history bytes, over the ${MAX_HISTORY_BYTES}-byte resume limit; run shepherd messages ${from.id} to read its tail and arrange a relay handoff without resuming or deleting that history`);
  const pending = path.join(d.state, `relay-${from.id}.json`);
  const recovery = `${pending}.recovery`;
  const inspect = `Run shepherd messages ${from.id} and shepherd messages ${to}, then shepherd open ${from.id} to check whether the request ran before retrying`;
  // An unconfirmed request can still run later. Keep its guard across CLI exits, so another send cannot claim its receipt.
  let fd;
  try {
    fs.mkdirSync(path.dirname(pending), { recursive: true });
    // Serialize retiring a recovered guard with claiming the next request.
    const recoveryFd = claimRecovery(recovery);
    try {
      // Another invocation may have finished this key while we resolved the sidebar. Leave any later guard alone.
      if (key && fs.existsSync(receiptFile(d, key.id))) return notSent('this key already has a request; retry with the same key to check it');
      if (fs.existsSync(retiredFile(d, from.id))) return notSent(`the relay ${from.id} was just handed off to a fresh one; send again to use it`);
      try {
        fd = fs.openSync(pending, 'wx', 0o600);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const previous = readJson(pending, {});
        if (previous.recoverable !== true) throw error;
        const outcome = recoveredOutcome(d, from.id, previous);
        const was = previous.target ?? 'an unknown target';
        if (outcome.state === 'sent' || outcome.final) recordReceipt(d, from.id, previous, outcome);
        if (outcome.state === 'sent') clearFailures(d, from.id);
        if (outcome.successor) (d.log ?? console.error)(`relay ${from.id}: sent request ${previous.requestId} for ${was} to its successor ${outcome.successor}`);
        const sentArgs = outcome.successor ? { ...previous.args, session_id: outcome.successor } : previous.args;
        if (!key && !previous.key && outcome.state === 'sent' && same(sentArgs, args)) return { ok: true, ...base, request_id: previous.requestId, delivery_state: 'accepted', error: null, ...(outcome.note ? { note: outcome.note } : {}) };
        if (outcome.state === 'failed') (d.log ?? console.error)(`relay ${from.id}: request ${previous.requestId} for ${was} failed: ${outcome.error}; the relay is free for the next send`);
        if (outcome.state === 'absent') {
          if (!await lostRequest(d, from.id, previous) || recoveredOutcome(d, from.id, previous).state !== 'absent') throw error;
          (d.log ?? console.error)(`relay ${from.id}: cleared lost request ${previous.requestId} for ${was} (since ${previous.since}; not in history, no runtime, not queued)`);
        } else if (outcome.state !== 'sent' && outcome.state !== 'failed') throw error;
        fs.unlinkSync(pending);
        fd = fs.openSync(pending, 'wx', 0o600);
      }
    } finally {
      releaseRecovery(recovery, recoveryFd);
    }
  } catch (error) {
    if (error.code === 'EEXIST') {
      if (error.path === recovery) return notSent(`another process is checking the relay record. If no sender is still running, inspect ${pending} and ${recovery} before clearing the abandoned recovery lock`);
      const previous = readJson(pending, {});
      return notSent(`the relay has an unresolved request${previous.target ? ` for ${previous.target}` : ''}. Run shepherd messages ${from.id} and inspect ${pending}; only after confirming the old request completed or was cancelled, remove that record and retry`);
    }
    return notSent(`could not record the relay request (${error.code ?? error.message}); check write access to ${path.dirname(pending)} before retrying`);
  }
  // settled: the relay's run ended without the send, so nothing more can come of this request.
  let dispatched = false, confirmed = false, settled = false, record;
  const unresolved = (error) => {
    let recordError = '';
    try { fs.writeFileSync(pending, JSON.stringify({ ...record, recoverable: true })); }
    catch (failure) { recordError = ` Could not mark the record for automatic recovery (${failure.code ?? failure.message}).`; }
    return { ok: false, ...base, delivery_state: 'unknown', error: `delivery is unknown: ${error}; the request may still run. ${inspect}. No automatic retry was made. Unresolved request: ${pending}.${recordError}` };
  };
  try {
    const since = d.now();
    const file = d.historyPath(from.id);
    const history = fs.statSync(file, { throwIfNoEntry: false });
    let offset = history?.size ?? 0;
    const requestId = randomUUID();
    const previousRun = precedingRun(file);
    const request = { prompt: relayRequest(args, requestId), phase: null, previousRun, successors: successorsOf(d, to) };
    record = { target: to, requested, args, since: new Date(since).toISOString(), offset, history: fileIdentity(history), requestId, previousRun, key };
    fs.writeFileSync(fd, JSON.stringify(record));
    fs.closeSync(fd);
    fd = undefined;
    recordReceipt(d, from.id, record);
    base.request_id = requestId;
    const calls = new Map();
    const deadline = since + (d.relayWaitMs ?? RELAY_WAIT_MS);
    dispatched = true;
    const asked = await deliver({ ...d, sendWaitMs: Math.min(d.sendWaitMs ?? RELAY_WAIT_MS, d.relayWaitMs ?? RELAY_WAIT_MS) }, from.id, request.prompt, 'immediate');
    if (!asked.ok && asked.delivery_state === 'not_sent') {
      dispatched = false;
      return notSent(asked.error);
    }
    let error = asked.ok ? null : `the relay request was not confirmed: ${asked.error}`;
    if (!asked.ok) countStartFailure(d, from.id, asked.error);
    while (!error) {
      const before = offset;
      let skipped = false;
      const next = readFrom(file, offset, 1024 * 1024, undefined, () => { skipped = true; });
      if (skipped) { error = 'the relay history skipped an oversized event while waiting for its receipt'; break; }
      if (record.history && fileIdentity(fs.statSync(file, { throwIfNoEntry: false })) !== record.history) { error = 'the relay history was replaced while waiting for its receipt'; break; }
      if (next.offset < offset) { error = 'the relay history was truncated while waiting for its receipt'; break; }
      offset = next.offset;
      const outcome = relayOutcome(next.lines, args, 0, calls, request);
      if (outcome.state === 'sent') {
        confirmed = true;
        clearFailures(d, from.id);
        const result = { ...base, session_id: outcome.successor ?? to, delivery_state: 'accepted', ...(outcome.note ? { note: outcome.note } : {}) };
        try { recordReceipt(d, from.id, record, outcome); }
        catch (failure) { return { ...result, ok: false, error: `accepted, but could not save the receipt (${failure.message}). Retry with the same key to check the original request` }; }
        return { ...result, ok: true, error: null };
      }
      if (outcome.final) {
        recordReceipt(d, from.id, record, outcome);
        settled = true;
        return { ok: false, ...base, delivery_state: 'unknown', error: `delivery is unknown: ${outcome.error}. That run is over, so the relay is free for the next send. Run shepherd messages ${to} to see whether a different text arrived before sending again; no automatic retry was made` };
      }
      if (outcome.state === 'failed') { error = outcome.error; break; }
      if (d.now() >= deadline) { error = `no delivery receipt within ${Math.round((d.relayWaitMs ?? RELAY_WAIT_MS) / 1000)} s`; break; }
      if (offset === before || offset >= d.historySize(from.id)) await d.sleep(d.pollMs ?? POLL_MS);
    }
    return unresolved(error);
  } catch (error) {
    if (error instanceof ShepherdError && error.code === 'reply-timeout') {
      dispatched = false;
      return notSent(error.message);
    }
    if (dispatched) countStartFailure(d, from.id, error.message);
    return dispatched ? unresolved(error.message) : notSent(`${error.message}. Check write access to ${pending} before retrying`);
  } finally {
    try {
      if (fd !== undefined) fs.closeSync(fd);
      if (confirmed || settled || !dispatched) fs.unlinkSync(pending);
      if (!dispatched && key && base.request_id) fs.unlinkSync(receiptFile(d, key.id));
    } catch (error) {
      const cleanup = `could not clean up the relay record (${error.code ?? error.message}); inspect ${pending} before retrying`;
      if (!dispatched) return notSent(cleanup);
      return { ok: false, ...base, delivery_state: confirmed ? 'accepted' : 'unknown', error: `${confirmed ? 'the relay confirmed delivery, but ' : 'delivery is unknown: '}${cleanup}` };
    }
  }
}
