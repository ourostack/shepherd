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
import { socketUrl } from './socket.mjs';
import { runOperation } from './operate.mjs';

export const SERVED_VERBS = ['sessions', 'session', 'messages', 'catch-up-ready'];
export const SERVE_CALL_MS = 15000;
const CONNECT_MS = 5000;

// Short enough for the 104-byte Unix socket limit however deep the home folder is; one per Copilot home, and per user.
export function servePath(copilotHome) {
  const key = createHash('sha256').update(path.resolve(copilotHome)).digest('hex').slice(0, 10);
  return path.join(os.tmpdir(), `shepherd-${process.getuid?.() ?? 'u'}-${key}.sock`);
}

// Queued reads reuse one socket. A dropped connection or an incomplete untagged exchange needs a fresh one on the next call.
export function heldExchange(copilotHome) {
  let current = null;
  let opening = null;
  let queue = Promise.resolve();
  const close = (connection) => {
    if (current === connection) current = null;
    try { connection?.socket.close(); } catch { /* closed */ }
  };
  const open = () => {
    if (current) return Promise.resolve(current);
    opening ??= new Promise((resolve) => {
      let url;
      try { url = socketUrl(copilotHome); } catch { resolve(null); return; }
      let socket;
      try { socket = new WebSocket(url); } catch { resolve(null); return; }
      const connection = { socket, listener: null };
      const timer = setTimeout(() => { try { socket.close(); } catch { /* closed */ } resolve(null); }, CONNECT_MS);
      const drop = () => {
        if (current === connection) current = null;
        connection.listener?.({ type: 'socket_error', message: 'the app closed the held socket' });
      };
      socket.addEventListener('open', () => { clearTimeout(timer); current = connection; resolve(connection); });
      socket.addEventListener('message', (e) => { try { connection.listener?.(JSON.parse(String(e.data))); } catch { /* not JSON */ } });
      socket.addEventListener('error', () => { clearTimeout(timer); drop(); resolve(null); });
      socket.addEventListener('close', () => { clearTimeout(timer); drop(); resolve(null); });
    }).finally(() => { opening = null; });
    return opening;
  };
  const once = async (messages, { done = () => false, waitMs = 10000, keep = () => true, beforeSend } = {}) => {
    const connection = await open();
    if (!connection) return [{ type: 'socket_error', message: `the app is not serving. Fix: ${APP_DOWN}.` }];
    if (beforeSend && !beforeSend()) return [];
    return new Promise((resolve) => {
      const got = [];
      let over = false;
      const finish = (last) => {
        if (over) return;
        over = true;
        clearTimeout(timer);
        connection.listener = null;
        // A late untagged reply would otherwise look like the next caller's answer.
        if ((!last || last.type === 'error' || last.type === 'socket_error') && messages.some((m) => !m.request_id)) close(connection);
        resolve(got);
      };
      const timer = setTimeout(finish, waitMs);
      connection.listener = (j) => {
        if (j.type !== 'socket_error' && !keep(j)) return;
        got.push(j);
        if (j.type === 'socket_error' || done(j, got)) finish(j);
      };
      try { for (const m of messages) connection.socket.send(JSON.stringify(m)); } catch { connection.listener({ type: 'socket_error' }); }
    });
  };
  const exchange = (messages, opts) => {
    const run = queue.then(() => once(messages, opts));
    queue = run.catch(() => {});
    return run;
  };
  exchange.close = () => close(current);
  return exchange;
}

const wire = (e) => (e instanceof ShepherdError ? { code: e.code, problem: e.problem, fix: e.fix } : { code: 'error', problem: e instanceof Error ? e.message : String(e), fix: 'run the same shepherd command again' });

// Serves the read verbs on servePath(copilotHome) until close(). `d` is the usual deps; its exchange is replaced by the held one.
// A request is one JSON line { verb, args }; the answer is one JSON line { ok: true, result } or { ok: false, error }.
export async function startReadServer(d, { path: sockPath = servePath(d.copilotHome), catchUp = false, canResume = () => false } = {}) {
  const held = heldExchange(d.copilotHome);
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
  return { path: sockPath, close: () => new Promise((resolve) => { held.close(); server.close(() => { fs.rmSync(sockPath, { force: true }); resolve(); }); }) };
}

// Asks a resident watch for a read. Resolves to its result, or null when nothing is serving (the caller reads directly);
// throws the ShepherdError the operation raised, so a refusal reads the same either way. SHEPHERD_NO_SERVE=1 skips it.
export function readViaWatch(copilotHome, verb, args, { path: sockPath = servePath(copilotHome), waitMs = SERVE_CALL_MS } = {}) {
  if (process.env.SHEPHERD_NO_SERVE || !SERVED_VERBS.includes(verb) || !fs.existsSync(sockPath)) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    let buffer = '';
    let settled = false;
    const settle = (fn, value) => { if (settled) return; settled = true; clearTimeout(timer); conn.destroy(); fn(value); };
    const conn = net.connect(sockPath, () => conn.write(`${JSON.stringify({ verb, args })}\n`));
    const timer = setTimeout(() => settle(resolve, null), waitMs);
    conn.on('error', () => settle(resolve, null));
    conn.on('data', (chunk) => { buffer += chunk; });
    conn.on('end', () => {
      let reply;
      try { reply = JSON.parse(buffer); } catch { settle(resolve, null); return; }
      if (reply.ok) settle(resolve, reply.result);
      else settle(reject, new ShepherdError({ code: reply.error.code, problem: reply.error.problem, fix: reply.error.fix }));
    });
  });
}
