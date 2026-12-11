// Ouroboros' voice in the app: a message to a session goes out as a peer message from a durable app session named "Ouroboros", the
// way one session messages another, never as a prompt the app shows as the owner's own. The app's socket has no frame for a
// peer message (its send_session_message is a tool a session's agent calls), so that chat's agent makes the call: Shepherd
// asks it to, then reads its history to see that the call went out with exactly the text it was given.
import { ShepherdError } from './error.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { formatForApp } from './format.mjs';
import { readFrom } from './history.mjs';
import { MAX_HISTORY_BYTES } from './sessions.mjs';
import { readJson, statePath, writeJson } from './store.mjs';

export const IDENTITY_NAME = 'Ouroboros';
export const IDENTITY_MODEL = 'claude-haiku-4.5';
export const IDENTITY_PROJECT = 'ourostack/shepherd';
export const identityProject = (env = process.env) => env.SHEPHERD_IDENTITY_PROJECT || IDENTITY_PROJECT;
export const RELAY_WAIT_MS = 120000;
const POLL_MS = 1000;
const TOOL = 'send_session_message';
const identityFile = (d) => statePath(d, 'identity');
const same = (got, want) => isRecord(got) && Object.keys(got).length === Object.keys(want).length && Object.keys(want).every((k) => got[k] === want[k]);
const isRecord = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

// The relay request the identity session's agent is given: its one tool call, as JSON, and the rule to change nothing.
export const relayRequest = (args) => `Relay request. Call the ${TOOL} tool exactly once with these arguments, then reply "sent". Pass exactly these two arguments and no others (never source_user_message), with every value exactly as written here (JSON-decode the message text), and change, add or drop nothing.\n${JSON.stringify(args)}`;

// The relay's tool arguments for a send: the target and the message formatted for the app's markdown. The tool takes no delivery mode.
export const relayArgs = (id, message) => ({ session_id: id, message: formatForApp(message) });

// The identity session: the stored one while the app still lists it, else a new session named Ouroboros (which is stored).
export async function identity(d, { rows, create }) {
  const stored = readJson(identityFile(d), {}).session_id;
  const listed = await rows(d);
  const row = listed.find((r) => r.id === stored);
  if (typeof stored === 'string' && row) return { id: stored, name: IDENTITY_NAME, row };
  // A chat shows to its peers as "General Chat" whatever its title; a project session shows under its name.
  const made = await create(d, { name: IDENTITY_NAME, project_id: identityProject(), workspace_type: 'branch', kickoff: { model: IDENTITY_MODEL } });
  if (!made.ok || !made.session_id) throw new ShepherdError({ code: 'no-identity', problem: `the app would not make Ouroboros' own session (${made.error ?? 'no reason given'})`, fix: 'open the GitHub Copilot app, let it finish starting, and try again' });
  writeJson(identityFile(d), { session_id: made.session_id, name: IDENTITY_NAME, at: new Date(d.now()).toISOString() });
  return { id: made.session_id, name: IDENTITY_NAME };
}

// What the identity session did with the request: the tool call it made after `since` with these arguments, and how it ended.
export function relayOutcome(lines, args, since, calls = new Map()) {
  for (const line of lines) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (!isRecord(e) || e.agentId !== undefined) continue;
    const data = e.data;
    if (e.type === 'tool.execution_start' && data?.toolName === TOOL && typeof data.toolCallId === 'string'
      && Date.parse(e.timestamp) >= since && same(data.arguments, args)) calls.set(data.toolCallId, null);
    if (e.type === 'tool.execution_complete' && calls.has(data?.toolCallId)) calls.set(data.toolCallId, data);
  }
  const ends = [...calls.values()];
  if (ends.some((e) => e?.success === true && !toolFailure(e.result))) return { state: 'sent' };
  if (ends.length && ends.every(Boolean)) {
    const e = ends.at(-1);
    return { state: 'failed', error: String(e.error?.message ?? toolFailure(e.result) ?? 'the app did not confirm the message').slice(0, 200) };
  }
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

// Whether an earlier unconfirmed request can no longer run: its call has since ended (sent or refused), or it never reached the relay
// session and that session's process is gone (a clean shutdown, or stopped for LOST_REQUEST_MS), which drops the app's pending queue.
// Anything less certain stays unresolved.
// How long a request that never reached a stopped relay session is given before it is judged lost: the app holds a queued message
// only while the session's process runs, and one that resumed and died before the request arrived took the request with it.
export const LOST_REQUEST_MS = 10 * 60_000;

export function settledRequest(d, relayId, previous, row = null) {
  const since = Date.parse(previous?.since);
  if (!Number.isFinite(since) || !Number.isInteger(previous.offset)) return false;
  const read = readFrom(d.historyPath(relayId), previous.offset, SETTLE_SCAN_BYTES);
  if (read.offset < previous.offset) return false;
  if (isRecord(previous.args) && relayOutcome(read.lines, previous.args, since).state !== 'pending') return true;
  for (const line of read.lines) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (!isRecord(e) || e.agentId !== undefined) continue;
    if (e.type === 'user.message' && String(e.data?.content ?? '').startsWith('Relay request.')) return false;
    if (e.type === 'session.shutdown' && Date.parse(e.timestamp) >= since) return true;
  }
  // `row` is the relay session's row from rows(): isRunning, and state 'working' while a turn runs.
  return row?.isRunning === false && row.state !== 'working' && d.now() - since >= LOST_REQUEST_MS;
}

// Sends `message` to session `id` as a peer message from Ouroboros. Resolves { ok, from, from_session_id, message, error }.
export async function sendAsPeer(d, id, message, mode, { rows, create, deliver }) {
  const from = await identity(d, { rows, create });
  const args = relayArgs(id, message);
  const base = { from: from.name, from_session_id: from.id, message: args.message };
  const notSent = (error) => ({ ok: false, ...base, delivery_state: 'not_sent', error: `not sent: ${error}` });
  if (from.row?.awaiting || from.row?.state === 'waiting') return notSent(`the relay session ${from.id} is waiting for ${from.row.awaiting ?? 'input'}; run shepherd open ${from.id} and resolve it before retrying`);
  const bytes = d.historySize(from.id);
  if (bytes > MAX_HISTORY_BYTES) return notSent(`the relay session ${from.id} has ${bytes} history bytes, over the ${MAX_HISTORY_BYTES}-byte resume limit; run shepherd messages ${from.id} to read its tail and arrange a relay handoff without resuming or deleting that history`);
  const pending = path.join(d.state, `relay-${from.id}.json`);
  const inspect = `Run shepherd messages ${from.id} and shepherd messages ${id}, then shepherd open ${from.id} to check whether the request ran before retrying`;
  // An unconfirmed request can still run later. Keep its guard across CLI exits, so another send cannot claim its receipt.
  let fd;
  const claim = () => {
    fs.mkdirSync(path.dirname(pending), { recursive: true });
    return fs.openSync(pending, 'wx', 0o600);
  };
  try {
    try {
      fd = claim();
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const seen = fs.readFileSync(pending, 'utf8');
      let previous;
      try { previous = JSON.parse(seen); } catch { throw error; }
      if (!settledRequest(d, from.id, previous, from.row)) throw error;
      // Another sender may have settled it and claimed the relay since: remove only the record that was judged.
      if (fs.readFileSync(pending, 'utf8') !== seen) throw error;
      fs.unlinkSync(pending);
      fd = claim();
    }
  } catch (error) {
    if (error.code === 'EEXIST') {
      const previous = readJson(pending, {});
      return notSent(`the relay has an unresolved request${previous.target ? ` for ${previous.target}` : ''}. Run shepherd messages ${from.id} and inspect ${pending}; only after confirming the old request completed or was cancelled, remove that record and retry`);
    }
    return notSent(`could not record the relay request (${error.code ?? error.message}); check write access to ${path.dirname(pending)} before retrying`);
  }
  let dispatched = false, confirmed = false;
  try {
    const since = d.now();
    let offset = d.historySize(from.id);
    fs.writeFileSync(fd, JSON.stringify({ target: id, args, since: new Date(since).toISOString(), offset }));
    fs.closeSync(fd);
    fd = undefined;
    const calls = new Map();
    const deadline = since + (d.relayWaitMs ?? RELAY_WAIT_MS);
    dispatched = true;
    const asked = await deliver({ ...d, sendWaitMs: Math.min(d.sendWaitMs ?? RELAY_WAIT_MS, d.relayWaitMs ?? RELAY_WAIT_MS) }, from.id, relayRequest(args), 'immediate');
    let error = asked.ok ? null : `the relay request was not confirmed: ${asked.error}`;
    while (!error) {
      const before = offset;
      const next = readFrom(d.historyPath(from.id), offset, 1024 * 1024);
      if (next.offset < offset) { error = 'the relay history was truncated while waiting for its receipt'; break; }
      offset = next.offset;
      const outcome = relayOutcome(next.lines, args, 0, calls);
      if (outcome.state === 'sent') { confirmed = true; return { ok: true, ...base, delivery_state: 'accepted', error: null }; }
      if (outcome.state === 'failed') { error = outcome.error; break; }
      if (d.now() >= deadline) { error = `no delivery receipt within ${Math.round((d.relayWaitMs ?? RELAY_WAIT_MS) / 1000)} s`; break; }
      if (offset === before || offset >= d.historySize(from.id)) await d.sleep(d.pollMs ?? POLL_MS);
    }
    return { ok: false, ...base, delivery_state: 'unknown', error: `delivery is unknown: ${error}; the request may still run. ${inspect}. No automatic retry was made. Unresolved request: ${pending}` };
  } catch (error) {
    return { ok: false, ...base, delivery_state: dispatched ? 'unknown' : 'not_sent', error: `${dispatched ? 'delivery is unknown' : 'not sent'}: ${error.message}. ${dispatched ? `${inspect}. Unresolved request: ${pending}` : `Check write access to ${pending} before retrying`}` };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (confirmed || !dispatched) fs.unlinkSync(pending);
  }
}
