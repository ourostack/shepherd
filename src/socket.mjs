// One conversation with the GitHub Copilot app's local WebSocket. The app's port and token are in <home>/run/.
import { noteAutomatic } from './automatic-messages.mjs';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { APP_DOWN, ShepherdError } from './error.mjs';
import { prepareSend } from './model-fallback.mjs';
import { compressHistory, restoreHistory, waitForArchive } from './compress.mjs';
import { lookupSessionIds, rowMatchesId, rowsWithArchivedMeta } from './rows.mjs';

export const ARCHIVE_WAIT_MS = 20000;

const read = (copilotHome, name) => fs.readFileSync(path.join(copilotHome, 'run', name), 'utf8').trim().split(/\s+/)[0];

// The app's observer socket URL, from <home>/run/ws.port and ws.token. Throws when the app is not serving.
export function socketUrl(copilotHome) {
  const port = read(copilotHome, 'ws.port');
  const token = read(copilotHome, 'ws.token');
  return `ws://127.0.0.1:${port}/?token=${encodeURIComponent(token)}&observer=1`;
}

// Node's WebSocket has no abort after open. Keep the listing socket in its own thread so even an app
// that ignores the close handshake cannot keep the CLI alive or accumulate resident connections.
export class ListingSocket extends EventTarget {
  #worker;
  #closing;

  constructor(url) {
    super();
    this.#worker = new Worker(new URL('./listing-socket.mjs', import.meta.url), { workerData: url, execArgv: [] });
    this.#worker.on('message', ({ type, data }) => {
      if (!this.#closing) this.dispatchEvent(new MessageEvent(type, { data }));
    });
    this.#worker.on('error', () => this.dispatchEvent(new Event('error')));
    this.#worker.on('exit', () => {
      clearTimeout(this.#closing);
      this.#closing = true;
      this.dispatchEvent(new Event('close'));
    });
  }

  send(text) { this.#worker.postMessage(text); }

  close() {
    if (this.#closing) return;
    this.#worker.postMessage(null);
    this.#closing = setTimeout(() => this.#worker.terminate(), 100);
  }
}

// Keep the evidence on the local result, not a frame from the app. A timeout can return an empty
// array both before and after a write; only this exchange knows which happened.
const unwritten = new WeakSet();
export function beforeWrite(frames) {
  unwritten.add(frames);
  return frames;
}

// Send `messages`, then collect what the app says until done(message) or waitMs passes. keep filters what is collected.
export function exchange(copilotHome, messages, { done = () => false, waitMs = 10000, keep = () => true, beforeSend, deadline, signal } = {}) {
  const expired = () => deadline !== undefined && performance.now() >= deadline;
  if (signal?.aborted || expired()) return Promise.resolve(beforeWrite([]));
  let url;
  try { url = socketUrl(copilotHome); } catch {
    return Promise.resolve(beforeWrite([{ type: 'socket_error', message: `no ws.port or ws.token in ${path.join(copilotHome, 'run')}: the app is not serving. Fix: ${APP_DOWN}.` }]));
  }
  if (typeof WebSocket !== 'function') throw new ShepherdError({ code: 'node-too-old', problem: 'this Node has no global WebSocket', fix: 'run it on Node 22.18 or newer' });
  return new Promise((resolve, reject) => {
    const got = [];
    let ws;
    try { ws = deadline ? new ListingSocket(url) : new WebSocket(url); } catch { resolve(beforeWrite([{ type: 'socket_error' }])); return; }
    let attempted = false;
    let over = false;
    const finish = (error) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      try { ws.close(); } catch { /* closed */ }
      if (error) reject(error);
      else resolve(attempted ? got : beforeWrite(got));
    };
    const cancel = () => finish();
    signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(finish, deadline === undefined ? waitMs : Math.min(waitMs, deadline - performance.now()));
    ws.addEventListener('open', async () => {
      if (over || expired()) return finish();
      try {
        if (beforeSend) {
          const allowed = beforeSend();
          if (!(allowed?.then ? await allowed : allowed) || over || expired()) return finish();
        }
        attempted = true;
        for (const m of messages) ws.send(JSON.stringify(m));
      } catch (error) { finish(error); }
    });
    ws.addEventListener('message', (e) => {
      if (over || expired()) return finish();
      let j; try { j = JSON.parse(String(e.data)); } catch { return; }
      if (!keep(j)) return;
      got.push(j);
      if (done(j, got)) finish();
    });
    ws.addEventListener('error', () => { got.push({ type: 'socket_error' }); finish(); });
    ws.addEventListener('close', () => {
      if (over) return;
      const warning = messages.some((m) => m.type === 'send_message') ? '; delivery may have started' : '';
      got.push({ type: 'socket_error', message: `the app closed the socket before confirming the request${warning}` });
      finish();
    });
  });
}

// The app greets a connection only once. A fresh ID checks that it still answers after sleep.
export function readinessCheck(greeted) {
  const request_id = greeted ? randomUUID() : null;
  return {
    message: request_id ? { type: 'list_workflows', request_id } : null,
    answer: request_id ? (j) => j.request_id === request_id && j.type === 'workflow_list' : (j) => j.type === 'server_hello',
    waitMs: 3000,
  };
}

export async function appReady(deps) {
  const { message, answer, waitMs } = readinessCheck(deps.exchange.greeted?.());
  return (await deps.exchange(message ? [message] : [], { done: answer, keep: answer, waitMs })).some(answer);
}

// The app's own words for a send that failed: its message, else its error text, else which reply it gave. A success is null.
export function sendError(last) {
  if (!last || /^session_message_(sent|queued)$/.test(last.type)) return null;
  const text = [last.message, last.error?.message, last.error, last.data?.message, last.data?.error, last.reason].find((v) => typeof v === 'string' && v.trim());
  if (text) return text.trim().slice(0, 200);
  if (last.type === 'socket_error') return "socket_error: the app's socket refused or dropped the connection";
  return last.type === 'error' ? 'the app answered with an error and no text' : null;
}

const NOT_FOUND = /not found/i;

// Only an affirmative rejection of this request permits an issue retry. A generic error may
// describe a failure after dispatch, and a nested uncertainty overrides a refusal label.
function issueDispatchError(frames, id) {
  const rejection = (v) => /^(?:session[ _-])?(?:not[ _-]found|(?:is )?archived|(?:is )?stopped|(?:is )?inactive)$/i.test(v.trim())
    || v === `${id} is archived` || v === `Failed to send message: not found: session ${id}`;
  const last = frames.at(-1);
  let refused = false, uncertain = false;
  for (const frame of frames) {
    const parts = [frame];
    for (const part of parts) {
      for (const [key, value] of Object.entries(part)) {
        if (typeof value === 'string' && /history_preserved/i.test(value)) return 'history_preserved: delivery is unknown';
        if ((key === 'data' || key === 'error') && value && typeof value === 'object' && !Array.isArray(value)) {
          parts.push(value);
          continue;
        }
        if ((key === 'request_id' && value === last.request_id) || (key === 'session_id' && value === id)
          || (key === 'type' && (value === 'error' || (value === 'session_dispatch_state' && part.dispatch_may_have_started === false)))) continue;
        const negative = (key === 'delivery_state' && value === 'not_sent') || (key === 'dispatch_may_have_started' && value === false)
          || (['code', 'error_code', 'message', 'error', 'reason'].includes(key) && typeof value === 'string' && rejection(value));
        if (!negative) uncertain = true;
        else if (frame === last) refused = true;
      }
    }
  }
  return uncertain || !refused ? 'delivery is unknown' : null;
}

export async function sendOnce(deps, id, prompt, waitMs, delivery, { deliveryEvidence = false, requestId } = {}) {
  // Best effort: a session restored after its history was compressed gets it back before it resumes. A restore that
  // can't run (deps without historyPath, an id that isn't a session id, a failed gunzip) never stops the send.
  if (typeof deps.historyPath === 'function') await restoreHistory(deps, id);
  const error = await prepareSend(deps, id);
  if (error) return { ok: false, reply: 'model_fallback_failed', error, ...(deliveryEvidence ? { notSent: true } : {}) };
  noteAutomatic(deps.state, prompt);
  const request_id = requestId ?? randomUUID();
  const mine = (j) => j.request_id === request_id && (j.session_id === undefined || j.session_id === id)
    && (j.data?.session_id === undefined || j.data.session_id === id);
  const got = await deps.exchange([{ type: 'send_message', session_id: id, prompt, delivery_mode: delivery, request_id }], {
    keep: (j) => j.type === 'socket_error' || (deliveryEvidence ? mine(j)
      : j.request_id === request_id || (j.session_id === id && /message_(sent|queued|delivery)/.test(j.type))),
    done: (j) => /^(session_message_sent|session_message_queued|session_message_delivery_unknown|error|socket_error)$/.test(j.type),
    // A session whose runtime is not loaded loads first, often for more than 20 s; closing early cancels the send.
    waitMs,
  });
  const last = got.at(-1);
  if (deliveryEvidence && unwritten.has(got)) return { ok: false, reply: last?.type === 'socket_error' ? 'socket_error' : 'no reply', notSent: true, error: sendError(last) };
  const message = deliveryEvidence && last && mine(last) && typeof last.message_id === 'string' && last.message_id.trim()
    ? { message_id: last.message_id } : {};
  if (deliveryEvidence && last && last.type !== 'socket_error') {
    if (!mine(last)) return { ok: false, reply: 'session_message_delivery_unknown', error: 'delivery is unknown', said: sendError(last) };
    if (last.type === 'error') {
      const error = issueDispatchError(got, id);
      if (error) return { ...message, ok: false, reply: 'session_message_delivery_unknown', error, said: sendError(last) };
    }
  }
  return {
    ok: Boolean(last && /session_message_(sent|queued)/.test(last.type)),
    reply: last?.type || 'no reply',
    ...message,
    error: sendError(last),
  };
}

// Resolves a project-session id or alias after the socket answers "not found": checks data.db, then the sidebar.
async function resolveAfterNotFound(deps, id) {
  const dbMatches = await lookupSessionIds(deps, id);
  if (dbMatches.length === 1 && dbMatches[0].sessionId && dbMatches[0].sessionId.toLowerCase() !== String(id).toLowerCase()) {
    return dbMatches[0];
  }
  if (typeof deps.exchange === 'function') {
    try {
      const { live, archived } = await rowsWithArchivedMeta(deps, typeof deps.now === 'function' ? deps.now() : Date.now());
      const liveMatches = live.filter((r) => rowMatchesId(r, id));
      if (liveMatches.length === 1 && liveMatches[0].id.toLowerCase() !== String(id).toLowerCase()) {
        return { sessionId: liveMatches[0].id, name: liveMatches[0].name, archived: false, matchedBy: 'project-session' };
      }
      const archivedMatches = archived.filter((r) => rowMatchesId(r, id));
      if (archivedMatches.length === 1 && archivedMatches[0].id.toLowerCase() !== String(id).toLowerCase()) {
        const lower = String(id).trim().toLowerCase();
        const isCopilotPrefix = lower.length >= 8 && archivedMatches[0].id.toLowerCase().startsWith(lower);
        return { sessionId: archivedMatches[0].id, name: archivedMatches[0].name, archived: true, matchedBy: isCopilotPrefix ? 'session' : 'project-session' };
      }
    } catch { /* keep the original send error */ }
  }
  return null;
}

// Send a prompt to a session; ok when the app queued or sent it. A session whose history was compressed gets it back first.
// delivery is 'immediate' (the app admits it at the session's next turn boundary) or 'enqueue' (after the current run ends).
// When the app replies "not found" for a project-session id, resolves it to its Copilot session id once and retries (or names it).
// With deliveryEvidence, notSent marks a message that was never written, and an error that is not a clear refusal is delivery unknown.
export async function sendTo(deps, id, prompt, waitMs, delivery = 'immediate', { deliveryEvidence = false } = {}) {
  const first = await sendOnce(deps, id, prompt, waitMs, delivery, { deliveryEvidence });
  if (first.ok || first.reply !== 'error' || !NOT_FOUND.test(first.error ?? '')) return first;
  const resolved = await resolveAfterNotFound(deps, id);
  if (!resolved) return first;
  if (!resolved.archived) {
    const retried = await sendOnce(deps, resolved.sessionId, prompt, waitMs, delivery, { deliveryEvidence });
    if (retried.ok) return retried;
    const label = resolved.name ? `"${resolved.name}" (${resolved.sessionId})` : resolved.sessionId;
    return { ...retried, error: retried.error ? `${retried.error} (resolved project-session id ${id} -> ${label})` : retried.error };
  }
  const label = resolved.name ? `"${resolved.name}" (${resolved.sessionId})` : resolved.sessionId;
  const prefix = resolved.matchedBy !== 'session' ? 'project-session id of ' : '';
  return { ...first, error: `${first.error} (${prefix}archived session ${label})` };
}

// Archive a session row from snapshot or the sessions query. A row with a workspace archives the workspace, and deletes
// its worktree only when the row says it is one and keepWorktree is not set; a row without one archives the session.
// Once the app confirms, the session's history is compressed (after the app's database shows it archived).
// Removes a cloud session's sidebar entry. Used only when the app's archive says the GitHub task is already archived (409) and
// leaves the row listed; the archived task on GitHub is untouched. Not reversible in the app.
export async function deleteWorkspace(deps, row, { waitMs = ARCHIVE_WAIT_MS } = {}) {
  if (!row.workspaceId) return { ok: false, error: 'no workspace to delete' };
  const request_id = randomUUID();
  const got = await deps.exchange([{ type: 'delete_workspace', workspace_id: row.workspaceId, request_id }], { keep: (j) => j.request_id === request_id || j.type === 'socket_error', done: (j) => j.request_id === request_id || j.type === 'socket_error', waitMs });
  const hit = got.find((j) => j.request_id === request_id || j.type === 'socket_error');
  return { ok: hit?.type === 'workspace_deleted', error: hit?.type === 'workspace_deleted' ? null : hit ? String(hit.message || hit.type).slice(0, 200) : 'the app did not confirm the delete' };
}

export const ALREADY_ARCHIVED = /already archived/i;

export async function archive(deps, row, { keepWorktree = false, waitMs = ARCHIVE_WAIT_MS, compress = true, beforeSend, listed, refreshListed, leaveSchedules } = {}) {
  // The wake and succession checks themselves use the socket through sessions.mjs.
  const { changedScheduleWarning, deskSchedules, scheduleNames, scheduleWarning, schedulesChanged, wakeConsequence } = await import('./desk-schedules.mjs');
  const request_id = randomUUID();
  const workspace = Boolean(row.workspaceId);
  const msg = workspace
    ? { type: 'archive_workspace', workspace_id: row.workspaceId, delete_worktree: row.workspaceType === 'worktree' && !keepWorktree, request_id }
    : { type: 'archive_session', session_id: row.id, request_id };
  const okType = workspace ? 'workspace_archived' : 'general_chat_sessions_changed';
  let ready = false, warning;
  const guard = async () => {
    const config = deskSchedules();
    if (refreshListed && (config.entries.length || leaveSchedules !== undefined)) listed = await refreshListed();
    warning = await scheduleWarning(deps, row, listed, { keepWorktree, config, leaveSchedules });
    if (warning && (!warning.leave_schedules || warning.leave_schedules !== leaveSchedules)) return false;
    // Nothing asynchronous may intervene between final retirement authorization and dispatch.
    if (beforeSend && await beforeSend() !== true) return false;
    if (schedulesChanged(config)) {
      warning = await scheduleWarning(deps, row, listed, { keepWorktree }) ?? changedScheduleWarning(row);
      return false;
    }
    ready = true;
    return true;
  };
  const verdict = (j) => {
    if (j.type === 'socket_error') return 'fail';
    if (!ready) return 'ignore';
    if (j.type === okType && (!workspace || j.request_id === request_id)) return 'ok';
    return j.request_id === request_id ? 'fail' : 'ignore';
  };
  const options = { keep: (j) => verdict(j) !== 'ignore', done: (j) => verdict(j) !== 'ignore', waitMs };
  if (deps.exchange.supportsBeforeSend) options.beforeSend = guard;
  const held = () => ({ ok: false, session_id: row.id, compressed: null, ...(warning ?? { error: 'archive check failed' }) });
  if (!options.beforeSend && !await guard()) return held();
  const got = await deps.exchange([msg], options);
  if (!ready && warning) return held();
  const hit = got.find((j) => verdict(j) !== 'ignore');
  const ok = hit !== undefined && verdict(hit) === 'ok';
  const out = {
    ok,
    session_id: row.id,
    error: ok ? null : hit ? String(hit.message || hit.type).slice(0, 200) : `the app did not confirm the archive within ${Math.round(waitMs / 1000)} s. Fix: check the session with shepherd status, then try again.`,
    compressed: null,
  };
  if (ok && warning) {
    out.desk_schedules = warning.desk_schedules;
    const known = out.desk_schedules.length ? ` Desk schedules unchanged: ${scheduleNames(out.desk_schedules)}.` : '';
    out.note = `Archived ${row.id}.${known}${warning.unchecked ? ' Its Desk schedules could not all be checked, so there may be others.' : ''} ${wakeConsequence}`;
  }
  if (ok && compress) {
    await waitForArchive(deps, row.id);
    out.compressed = await compressHistory(deps, row.id);
  }
  return out;
}
