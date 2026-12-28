// The resident read path. Every new connection to the app's socket makes the app call GitHub's REST API for its account
// bootstrap, so a caller that polls `sessions`, `session` or `messages` every few seconds costs real quota. The resident
// `watch --every` instead holds ONE app connection and answers those three reads over a small local Unix socket; the CLI
// tries that socket first and reads directly (a new connection) only when nothing is serving.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { APP_DOWN, ShepherdError } from './error.mjs';
import { exchange as direct, ListingSocket, socketUrl } from './socket.mjs';
import { hasMessageFallback, runOperation } from './operate.mjs';
import { deps } from './sessions.mjs';

export const SERVED_VERBS = ['sessions', 'session', 'messages', 'catch-up-ready'];
export const SERVE_CALL_MS = 15000;
const CONNECT_MS = 5000;

// Short enough for the 104-byte Unix socket limit however deep the home folder is; one per Copilot home, and per user.
export function servePath(copilotHome) {
  const key = createHash('sha256').update(path.resolve(copilotHome)).digest('hex').slice(0, 10);
  return path.join(os.tmpdir(), `shepherd-${process.getuid?.() ?? 'u'}-${key}.sock`);
}

// These requests can get answers without an ID even when we supplied one.
const untagged = (m) => !m.request_id || [
  'list_workspaces', 'list_general_chat_sessions', 'list_models', 'set_session_model',
  'list_repositories', 'list_projects', 'rename_session', 'set_session_mode', 'archive_session',
].includes(m.type);

// The watch owns one connection. Only exchanges that may receive untagged answers queue behind one another.
export function heldExchange(copilotHome) {
  let current = null;
  let retryAt = 0, pause = 100, retry;
  const stopped = new AbortController();
  const queue = new Set();
  const connections = new Set();
  const unavailable = () => ({ type: 'socket_error', message: `the app is not serving. Fix: ${APP_DOWN}.` });
  const backoff = () => {
    retryAt = performance.now() + pause;
    pause = Math.min(pause * 2, CONNECT_MS);
  };
  const drop = (connection) => {
    if (!connections.delete(connection)) return;
    if (current === connection) {
      current = null;
      backoff();
    }
    clearTimeout(connection.timer);
    connection.socket.close();
    for (const job of connection.jobs) job.finish(unavailable());
  };
  const open = (url) => {
    const socket = new ListingSocket(url);
    const connection = { url, socket, jobs: new Set(), opened: false, hello: false };
    connections.add(connection);
    connection.timer = setTimeout(() => drop(connection), CONNECT_MS);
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
  function next() {
    clearTimeout(retry);
    if (!queue.size || stopped.signal.aborted) return;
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
    const { done, waitMs = 10000, keep = () => true, beforeSend, deadline = Infinity } = options;
    const exclusive = messages.some(untagged);
    // Closing cancels a send. Creates can fail without an ID, and a guarded write can
    // need a fresh sidebar listing in beforeSend. Give those writes their own socket.
    if (messages.some((m) => m.type === 'send_message' || m.type.startsWith('create_')
      || (beforeSend && untagged(m) && !m.type.startsWith('list_')))) {
      return direct(copilotHome, messages, { ...options, deadline: Math.min(deadline, performance.now() + waitMs), signal: stopped.signal });
    }
    return new Promise((resolve, reject) => {
      if (stopped.signal.aborted) return resolve([unavailable()]);
      if (performance.now() >= deadline || waitMs <= 0) return resolve([]);
      const got = [];
      // A queued listing has its own response budget. An absolute deadline also bounds its wait in line.
      const queued = exclusive && current?.exclusive;
      let end = queued ? deadline : Math.min(deadline, performance.now() + waitMs);
      let timer = Number.isFinite(end) ? setTimeout(finish, end - performance.now()) : null;
      let over = false;
      const job = {
        exclusive, untagged: exclusive || !messages.length, ids: new Set(messages.map((m) => m.request_id)),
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
              if (!(allowed?.then ? await allowed : allowed)) return finish();
            }
            if (over || performance.now() >= end) return finish();
            job.sent = true;
            for (const m of messages) job.connection.socket.send(JSON.stringify(m));
          } catch (error) { finish(null, error); }
        },
        receive(frame) {
          try {
            if (performance.now() >= end) return finish();
            if (!keep(frame)) return;
            got.push(frame);
            if (done?.(frame, got)) {
              if (messages.length && job.connection === current) pause = 100;
              finish(frame);
            }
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
        if (last?.type === 'socket_error' && got.at(-1) !== last) got.push(last);
        if (connection) {
          connection.jobs.delete(job);
          if (job.exclusive) connection.exclusive = null;
          // A late untagged reply must never answer a later request. Let other callers finish
          // on the old connection, but don't put new work on a socket that stopped answering.
          const unanswered = job.sent && !last && (messages.length > 0 || !!done);
          if (current === connection && (unanswered || (exclusive && last?.type === 'error') || (!connection.opened && !connection.jobs.size))) {
            current = null;
            if (unanswered || !connection.opened) backoff();
          }
          if (connection !== current && !connection.jobs.size) drop(connection);
        }
        if (error) reject(error);
        else resolve(got);
        queueMicrotask(next);
      }
      queue.add(job);
      next();
    });
  }
  exchange.supportsBeforeSend = true;
  exchange.greeted = () => current?.hello;
  exchange.close = () => {
    stopped.abort();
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
      conn.end(`${JSON.stringify(reply)}\n`);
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
      if (reply.ok) settle(resolve, reply.result);
      else settle(reject, new ShepherdError({ code: reply.error.code, problem: reply.error.problem, fix: reply.error.fix }));
    });
  });
}
