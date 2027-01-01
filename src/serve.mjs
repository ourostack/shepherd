// The resident read path. Every new connection to the app's socket makes the app call GitHub's REST API for its account
// bootstrap, so a caller that polls `sessions`, `session` or `messages` every few seconds costs real quota. The resident
// `watch --every` instead shares one app connection for reads over a small local Unix socket; the CLI
// tries that socket first and reads directly (a new connection) only when nothing is serving.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { APP_DOWN, ShepherdError } from './error.mjs';
import { beforeWrite, ListingSocket, readinessCheck, socketUrl } from './socket.mjs';
import { hasMessageFallback, runOperation } from './operate.mjs';
import { RESUME_T } from './resume.mjs';
import { deps } from './sessions.mjs';

export const SERVED_VERBS = ['sessions', 'session', 'messages', 'catch-up-ready'];
export const SERVE_CALL_MS = 15000;
const CONNECT_MS = 5000;

// macOS gives each user one temporary folder, but a command run over SSH has no TMPDIR to name it. os.tmpdir() then says /tmp,
// where no watch is listening, and the command opens its own connection to the app. So ask the system, not the environment.
let userTemp;
function tempFolder() {
  if (process.env.TMPDIR || process.platform !== 'darwin') return os.tmpdir();
  if (userTemp === undefined) {
    try { userTemp = execFileSync('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { userTemp = ''; }
  }
  return userTemp || os.tmpdir();
}

// Short enough for the 104-byte Unix socket limit however deep the home folder is; one per Copilot home, and per user.
export function servePath(copilotHome) {
  const key = createHash('sha256').update(path.resolve(copilotHome)).digest('hex').slice(0, 10);
  return path.join(tempFolder(), `shepherd-${process.getuid?.() ?? 'u'}-${key}.sock`);
}

// These requests can get answers without an ID even when we supplied one.
const untagged = (m) => !m.request_id || [
  'list_workspaces', 'list_general_chat_sessions', 'list_models', 'set_session_model',
  'list_repositories', 'list_projects', 'rename_session', 'archive_session',
].includes(m.type);

// Closing cancels a send. Creates can fail without an ID, and a guarded write can
// need a fresh sidebar listing in beforeSend. A mode change can wait minutes for an
// idle session to start. Keep each such write alone until it settles.
const needsOwnSocket = (m, beforeSend) => m.type === 'send_message' || m.type === 'set_session_mode' || m.type.startsWith('create_')
  || (beforeSend && untagged(m) && !m.type.startsWith('list_'));

// Only exchanges that may receive untagged answers queue behind one another on the read socket.
export function heldExchange(copilotHome) {
  let current = null;
  let retryAt = 0, pause = 100, retry;
  let stopped = false;
  const queue = new Set();
  const connections = new Set();
  const idleWrites = new Set();
  const unavailable = () => ({ type: 'socket_error', message: `the app is not serving. Fix: ${APP_DOWN}.` });
  const backoff = () => {
    retryAt = performance.now() + pause;
    pause = Math.min(pause * 2, CONNECT_MS);
  };
  const drop = (connection) => {
    if (!connections.delete(connection)) return;
    idleWrites.delete(connection);
    if (current === connection) {
      current = null;
      backoff();
    }
    clearTimeout(connection.timer);
    connection.socket.close();
    for (const job of connection.jobs) job.finish(unavailable());
  };
  const open = (url, isolated = false) => {
    const socket = new ListingSocket(url);
    const connection = { url, socket, jobs: new Set(), opened: false, hello: false };
    connections.add(connection);
    if (!isolated) connection.timer = setTimeout(() => drop(connection), CONNECT_MS);
    socket.addEventListener('open', () => {
      clearTimeout(connection.timer);
      connection.opened = true;
      for (const job of connection.jobs) void job.send();
    });
    socket.addEventListener('message', (e) => {
      let frame;
      try { frame = JSON.parse(String(e.data)); } catch { return; }
      if (!frame?.type) return;
      if (frame.type === 'socket_error' && !frame.request_id) return drop(connection);
      if (frame.type === 'server_hello') connection.hello = true;
      if (connection.check?.answer(frame)) {
        answered(connection);
        return;
      }
      for (const job of connection.jobs) {
        if (!job.sent) continue;
        if (frame.request_id ? !job.ids.has(frame.request_id) : !job.untagged) continue;
        job.receive(frame);
      }
    });
    socket.addEventListener('error', () => drop(connection));
    socket.addEventListener('close', () => drop(connection));
    return connection;
  };
  function takeWriter(needsUntagged) {
    const url = socketUrl(copilotHome);
    for (const connection of idleWrites) {
      if (connection.url !== url) { drop(connection); continue; }
      // A late chat notification from a create could otherwise confirm an unrelated archive.
      if (needsUntagged && connection.used) continue;
      idleWrites.delete(connection);
      return connection;
    }
    return open(url, true);
  }
  function releaseWriter(connection, job, last) {
    // A mode result names its session, so it settles the request even without an ID.
    const confirmed = job.single && (last?.type === 'session_mode_result' || last?.request_id && job.ids.has(last.request_id)
      && (job.sending ? /^session_message_(sent|queued)$/.test(last.type) : /^(session|workspace|repository)_created$/.test(last.type)));
    // A burst of parallel resumes should leave at most one warm socket per resume slot.
    if ((!confirmed && !job.denied) || stopped || !connections.has(connection) || idleWrites.size >= RESUME_T.concurrency) {
      drop(connection);
      return;
    }
    if (confirmed) connection.used = true;
    idleWrites.add(connection);
  }
  function answered(connection) {
    clearTimeout(connection.timer);
    connection.check = null;
    if (connection === current) pause = 100;
  }
  function retire(connection, failed) {
    if (current === connection) {
      current = null;
      if (failed) backoff();
    }
    if (!connection.jobs.size) drop(connection);
  }
  function releaseReader(connection, job, last, got) {
    if (job.exclusive) connection.exclusive = null;
    if (current !== connection) {
      if (!connection.jobs.size) drop(connection);
      return;
    }
    const unanswered = job.sent && !last && job.expectsReply;
    // A runtime may not answer even when the app is fine. Its late reply has its own
    // ID. A partial response already proves the socket works; otherwise check the app.
    if (unanswered && job.probe && connection.hello) {
      if (!got.length && !connection.check) {
        // Don't queue other requests behind this check. Their own answers prove liveness too.
        connection.check = readinessCheck(true);
        connection.timer = setTimeout(() => retire(connection, true), connection.check.waitMs);
        try { connection.socket.send(JSON.stringify(connection.check.message)); } catch { retire(connection, true); }
      }
      return;
    }
    // An incomplete untagged exchange can still answer the next caller. A single
    // tagged refusal, unlike one half of a listing, leaves no reply outstanding.
    const incomplete = job.exclusive && last?.type === 'error' && (!last.request_id || !job.single);
    if (unanswered || incomplete || (!connection.opened && !connection.jobs.size)) retire(connection, !incomplete);
  }
  function next() {
    clearTimeout(retry);
    if (!queue.size || stopped) return;
    const delay = retryAt - performance.now();
    if (delay > 0) { retry = setTimeout(next, delay); return; }
    try {
      const url = socketUrl(copilotHome);
      if (current && current.url !== url) {
        const old = current;
        current = null;
        drop(old);
      }
      current ??= open(url);
    } catch {
      if (current) drop(current);
      else backoff();
      for (const job of queue) job.finish(unavailable());
      return;
    }
    const connection = current;
    for (const job of queue) {
      if (connection !== current) break;
      if (job.exclusive && connection.exclusive) continue;
      queue.delete(job);
      job.start(connection);
    }
  }
  function exchange(messages, options = {}) {
    const { done, waitMs = 10000, keep = () => true, beforeSend, deadline = Infinity, fresh = false } = options;
    const isolated = fresh || messages.some((m) => needsOwnSocket(m, beforeSend));
    const exclusive = !isolated && messages.some(untagged);
    const sending = messages.some((m) => m.type === 'send_message');
    return new Promise((resolve, reject) => {
      if (stopped) return resolve(beforeWrite([unavailable()]));
      if (performance.now() >= deadline || waitMs <= 0) return resolve(beforeWrite([]));
      const got = [];
      // A queued listing has its own response budget. An absolute deadline also bounds its wait in line.
      const queued = exclusive && current?.exclusive;
      let end = queued ? deadline : Math.min(deadline, performance.now() + waitMs);
      let timer = Number.isFinite(end) ? setTimeout(finish, end - performance.now()) : null;
      let over = false;
      const job = {
        exclusive, sending, single: messages.length === 1,
        untagged: isolated || exclusive || !messages.length, ids: new Set(messages.map((m) => m.request_id)),
        expectsReply: messages.length > 0 || !!done,
        probe: !exclusive && messages.length > 0 && messages.every((m) => m.type === 'probe_session_liveness' || m.type === 'get_session_queue'),
        start(connection) {
          if (queued) {
            clearTimeout(timer);
            end = Math.min(deadline, performance.now() + waitMs);
            timer = setTimeout(finish, end - performance.now());
          }
          job.connection = connection;
          if (exclusive) connection.exclusive = job;
          connection.jobs.add(job);
          if (connection.opened) void job.send();
        },
        async send() {
          try {
            if (performance.now() >= end) return finish();
            if (beforeSend) {
              const allowed = beforeSend();
              if (!(allowed?.then ? await allowed : allowed)) {
                job.denied = true;
                return finish();
              }
            }
            if (over) return;
            if (isolated && beforeSend) {
              let url;
              try { url = socketUrl(copilotHome); } catch { return finish(unavailable()); }
              if (url !== job.connection.url) return finish(unavailable());
            }
            if (performance.now() >= end) return finish();
            job.sent = true;
            for (const m of messages) job.connection.socket.send(JSON.stringify(m));
          } catch (error) { finish(null, error); }
        },
        receive(frame) {
          try {
            if (performance.now() >= end) return finish();
            // A second send to the same session cannot take the first one's late receipt.
            if (sending && job.connection.used && !frame.request_id) return;
            if (!keep(frame)) return;
            if (messages.length && job.connection === current && frame.type !== 'server_hello') answered(job.connection);
            got.push(frame);
            if (done?.(frame, got)) finish(frame);
          } catch (error) { finish(null, error); }
        },
        finish,
      };
      function finish(last, error) {
        if (over) return;
        over = true;
        clearTimeout(timer);
        queue.delete(job);
        const connection = job.connection;
        if (last?.type === 'socket_error' && got.at(-1) !== last) {
          got.push(sending && job.sent ? { type: 'socket_error', message: 'the app closed the socket before confirming the request; delivery may have started' } : last);
        }
        if (connection) {
          connection.jobs.delete(job);
          if (isolated) releaseWriter(connection, job, last);
          else releaseReader(connection, job, last, got);
        }
        if (error) reject(error);
        else resolve(job.sent ? got : beforeWrite(got));
        queueMicrotask(next);
      }
      if (isolated) {
        let connection;
        try { connection = fresh ? open(socketUrl(copilotHome), true) : takeWriter(messages.some(untagged)); } catch { return finish(unavailable()); }
        job.start(connection);
        return;
      }
      queue.add(job);
      next();
    });
  }
  exchange.supportsBeforeSend = true;
  exchange.greeted = () => current?.hello;
  exchange.close = () => {
    stopped = true;
    clearTimeout(retry);
    for (const job of queue) job.finish(unavailable());
    for (const connection of connections) drop(connection);
  };
  return exchange;
}

const wire = (e) => (e instanceof ShepherdError ? { code: e.code, problem: e.problem, fix: e.fix } : { code: 'error', problem: e instanceof Error ? e.message : String(e), fix: 'run the same shepherd command again' });

// Serves the read verbs on servePath(copilotHome) until close(). `d` is the usual deps; its exchange is replaced by the held one.
// A request is one JSON line { verb, args }; the answer is one JSON line { ok: true, result } or { ok: false, error }.
export async function startReadServer(d, { path: sockPath = servePath(d.copilotHome), catchUp = false, canResume = () => false, shared } = {}) {
  const held = shared ?? heldExchange(d.copilotHome);
  const served = { ...d, exchange: held };
  // A leftover file from a watch that died: removed when nothing answers on it, refused when another watch does.
  if (fs.existsSync(sockPath)) {
    const alive = await new Promise((resolve) => { const c = net.connect(sockPath, () => { c.destroy(); resolve(true); }); c.on('error', () => resolve(false)); });
    if (alive) throw new ShepherdError({ code: 'serve-running', problem: `another shepherd is already serving reads at ${sockPath}`, fix: 'stop it, or leave it be: its answers are the same' });
    fs.rmSync(sockPath, { force: true });
  }
  const server = net.createServer((conn) => {
    let buffer = '';
    conn.on('error', () => {});
    conn.on('data', async (chunk) => {
      buffer += chunk;
      const end = buffer.indexOf('\n');
      if (end < 0) return;
      const line = buffer.slice(0, end);
      buffer = '';
      let reply;
      try {
        const { verb, args } = JSON.parse(line);
        if (!SERVED_VERBS.includes(verb)) throw new ShepherdError({ code: 'unknown-verb', problem: `${String(verb)} is not a read this server answers`, fix: `use one of ${SERVED_VERBS.join(', ')}` });
        const result = verb === 'catch-up-ready'
          ? { ready: catchUp && Boolean(d.admissionDir), resume: catchUp && canResume() }
          : await runOperation(verb, args ?? {}, served);
        reply = { ok: true, result };
      } catch (e) { reply = { ok: false, error: wire(e) }; }
      conn.end(`${JSON.stringify({ ...reply, messageLookups: true })}\n`);
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(sockPath, resolve); });
  try { fs.chmodSync(sockPath, 0o600); } catch { /* the folder is already the user's */ }
  return { path: sockPath, close: () => new Promise((resolve) => { if (!shared) held.close(); server.close(() => { fs.rmSync(sockPath, { force: true }); resolve(); }); }) };
}

// Asks a resident watch for a read. Resolves to its result, or null when nothing is serving (the caller reads directly);
// throws the ShepherdError the operation raised, so a refusal reads the same either way. SHEPHERD_NO_SERVE=1 skips it.
export function readViaWatch(copilotHome, verb, args, { path: sockPath = servePath(copilotHome), waitMs = SERVE_CALL_MS } = {}) {
  if (process.env.SHEPHERD_NO_SERVE || !SERVED_VERBS.includes(verb) || !fs.existsSync(sockPath)) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    let buffer = '';
    let settled = false;
    let sent = false;
    const settle = (fn, value) => { if (settled) return; settled = true; clearTimeout(timer); conn.destroy(); fn(value); };
    const conn = net.connect(sockPath, () => {
      sent = true;
      conn.write(`${JSON.stringify({ verb, args })}\n`);
    });
    // The resident may already have found a successor or ruled out this ID. Only its listing can authorize a fallback.
    const unavailable = () => {
      if (settled) return;
      if (sent && verb === 'messages' && args?.sent === undefined && args?.request_id === undefined
        && hasMessageFallback(deps({ copilotHome }), args?.session_id)) {
        settle(reject, new ShepherdError({ code: 'read-unavailable', problem: 'the resident did not return the message history', fix: 'retry the same messages command' }));
      } else settle(resolve, null);
    };
    const timer = setTimeout(unavailable, waitMs);
    conn.on('error', unavailable);
    conn.on('data', (chunk) => { buffer += chunk; });
    conn.on('end', () => {
      let reply;
      try { reply = JSON.parse(buffer); } catch { unavailable(); return; }
      // Older residents ignore these filters, even when they return an operation error.
      if (verb === 'messages' && (args?.sent !== undefined || args?.request_id !== undefined) && reply.messageLookups !== true) {
        settle(resolve, null);
        return;
      }
      if (reply.ok) settle(resolve, reply.result);
      else settle(reject, new ShepherdError({ code: reply.error.code, problem: reply.error.problem, fix: reply.error.fix }));
    });
  });
}
