// The resident read path, against the pretend app: reads asked of a resident watch share its one app connection,
// a refusal reads the same either way, and with no watch serving the read goes direct.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { create, deliver, messages } from '../src/operate.mjs';
import { checkpoint, saveCheck, sessionActivity } from '../src/delivery.mjs';
import { promptHash } from '../src/history.mjs';
import { recoverModels } from '../src/model-fallback.mjs';
import { deps, stateDir } from '../src/sessions.mjs';
import { rows } from '../src/rows.mjs';
import { appReady, archive, sendOnce } from '../src/socket.mjs';
import { heldExchange, readViaWatch, servePath, startReadServer } from '../src/serve.mjs';
import { startFakeApp, writeHistory } from './fake-app.mjs';
import { copilotReplies } from './fake-copilot.mjs';

const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'shepherd.mjs');
const LANE = 'a1000000-0000-4000-8000-000000000001';
const workspaces = [{ id: 'w1', name: 'Lane', workspaceType: 'worktree', session: { sessionId: LANE, isRunning: false, updatedAt: new Date().toISOString(), executionLocation: 'local' } }];

async function withServer(fn, reply = copilotReplies({ workspaces }), overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-serve-'));
  const appHome = path.join(root, 'app');
  const app = await startFakeApp(appHome, { reply });
  const server = await startReadServer({ ...deps({ copilotHome: appHome, state: path.join(root, 'state') }), ...overrides });
  try { return await fn({ appHome, app, root }); } finally {
    await server.close();
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const cli = (args, home, timeout, env = {}) => new Promise((resolve) => {
  const child = spawn(process.execPath, [bin, ...args], { env: { ...process.env, HOME: home, USERPROFILE: home, ...env }, timeout });
  let stdout = '';
  child.stdout.on('data', (c) => { stdout += c; });
  child.on('close', (status) => resolve({ status, stdout }));
  child.stdin.end();
});

test('the opener can verify a matching resident before the app is started', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-watch-ready-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const d = { ...deps({ copilotHome: home }), admissionDir: path.join(home, 'shepherd') };
  assert.equal(await readViaWatch(home, 'catch-up-ready', {}), null);
  const server = await startReadServer(d, { catchUp: true, canResume: () => true });
  try {
    assert.deepEqual(await readViaWatch(home, 'catch-up-ready', {}), { ready: true, resume: true });
  } finally { await server.close(); }
  await withServer(async ({ appHome, app }) => {
    assert.deepEqual(await readViaWatch(appHome, 'catch-up-ready', {}), { ready: false, resume: false });
    assert.equal(app.connections, 0);
  });
});

test('reads asked of the resident server share one app connection', async () => {
  await withServer(async ({ appHome, app }) => {
    for (let i = 0; i < 4; i++) {
      const r = await readViaWatch(appHome, 'sessions', {});
      assert.equal(r.sessions.length, 1);
    }
    const one = await readViaWatch(appHome, 'session', { session_id: LANE });
    assert.equal(one.id, LANE);
    assert.equal(app.connections, 1, 'five reads, one connection to the app');
  });
});

async function withHeld(t, reply, options = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-held-'));
  const app = await startFakeApp(home, { reply, ...options });
  const held = heldExchange(home);
  t.after(async () => {
    held.close();
    await app.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const d = { ...deps({ copilotHome: home }), exchange: (frames, opts) => held(frames, { ...opts, waitMs: 1000 }) };
  return { app, d, held, home };
}

const question = (held, id, options) => held([{ type: 'get_session_queue', request_id: id, session_id: id }], {
  keep: (f) => ['session_queue', 'command_result'].includes(f.type), done: () => true, waitMs: 1500, ...options,
});

test('session activity accepts only complete correlated queues without steering', async () => {
  for (const type of ['command_result', 'session_queue']) {
    const good = (m) => ({ type, request_id: m.request_id, session_id: m.session_id,
      data: { items: [], in_flight_steering_count: 0, steering_messages: [] } });
    const bad = [
      ['missing reply', () => null],
      ['wrong request', (r) => ({ ...r, request_id: 'other' })],
      ['wrong session', (r) => ({ ...r, session_id: 'other' })],
      ['wrong data session', (r) => ({ ...r, data: { ...r.data, session_id: 'other' } })],
      ['wrong command request', (r, live) => ({ ...r, request_id: live.request_id })],
      ['unattached', (r) => ({ ...r, type: 'session_not_attached' })],
      ['unknown type', (r) => ({ ...r, type: 'unrelated_result' })],
      ['missing items', (r) => ({ ...r, data: {} })],
      ['malformed items', (r) => ({ ...r, data: { items: {} } })],
      ['malformed item', (r) => ({ ...r, data: { items: [{}] } })],
      ['steering count', (r) => ({ ...r, data: { ...r.data, in_flight_steering_count: 1 } })],
      ['negative count', (r) => ({ ...r, data: { ...r.data, in_flight_steering_count: -1 } })],
      ['fractional count', (r) => ({ ...r, data: { ...r.data, in_flight_steering_count: 0.5 } })],
      ['string count', (r) => ({ ...r, data: { ...r.data, in_flight_steering_count: '0' } })],
      ['null count', (r) => ({ ...r, data: { ...r.data, in_flight_steering_count: null } })],
      ['steering message', (r) => ({ ...r, data: { ...r.data, steering_messages: [{}] } })],
      ['malformed steering', (r) => ({ ...r, data: { ...r.data, steering_messages: {} } })],
      ['null steering', (r) => ({ ...r, data: { ...r.data, steering_messages: null } })],
    ];
    for (const [field, value] of [['error', 'failed'], ['error_code', 'failed'], ['ok', false], ['success', false],
      ['partial', true], ['truncated', true], ['has_more', true], ['next_cursor', 'more']]) {
      bad.push([`envelope ${field}`, (r) => ({ ...r, [field]: value })],
        [`data ${field}`, (r) => ({ ...r, data: { ...r.data, [field]: value } })]);
    }
    for (const [name, change] of bad) {
      const result = await sessionActivity({ exchange: async ([queue, live]) => [
        change(good(queue), live),
        { type: 'session_liveness_result', request_id: live.request_id, session_id: live.session_id, status: 'responsive', is_running: false },
      ].filter(Boolean) }, LANE, 250, true);
      assert.equal(result.items, undefined, `${type}: ${name}`);
    }
    for (const data of [{ items: [] }, { items: [], in_flight_steering_count: 0, steering_messages: [] },
      { items: [{ kind: 'message', text: 'Queued work' }] },
      { items: [{ kind: 'message', text: 'Queued work' }], in_flight_steering_count: 1 },
      { items: [{ kind: 'message', text: 'Queued work' }], steering_messages: [{ text: 'Continue' }] }]) {
      const result = await sessionActivity({ exchange: async ([queue]) => [{ ...good(queue), data }] }, LANE, 250);
      assert.deepEqual(result.items, data.items, type);
    }
  }
});

test('concurrent questions get only their own answers, even out of order on the first connection', async (t) => {
  const pending = [];
  const { held, app } = await withHeld(t, (m) => {
    if (pending.length === 2) return copilotReplies()(m);
    pending.push({ type: 'session_queue', request_id: m.request_id, session_id: m.session_id });
    return pending.length === 2 ? [{ type: 'session_queue', request_id: 'unrelated' }, ...pending.reverse()] : [];
  });
  const results = await Promise.all([question(held, 'first'), question(held, 'second')]);
  assert.deepEqual(results.map((frames) => frames.map((f) => f.session_id)), [['first'], ['second']]);
  for (let i = 2; i < 20; i++) assert.equal((await question(held, String(i)))[0].session_id, String(i));
  assert.equal(app.received.length, 20);
  assert.equal(app.connections, 1);
});

test('concurrent session activity checks correlate out-of-order queue and runtime replies', async (t) => {
  for (const type of ['command_result', 'session_queue']) {
    await t.test(type, async (t) => {
      const pending = [];
      const { held } = await withHeld(t, (m) => {
        pending.push(m.type === 'get_session_queue'
          ? { type, request_id: m.request_id, session_id: m.session_id,
            data: { items: [{ kind: 'message', text: m.session_id }], in_flight_steering_count: 0, steering_messages: [] } }
          : { type: 'session_liveness_result', request_id: m.request_id, session_id: m.session_id,
            status: 'responsive', is_running: m.session_id === 'second' });
        return pending.length === 4 ? [{ type, request_id: 'unrelated', data: { items: [] } }, ...pending.reverse()] : [];
      });
      const results = await Promise.all(['first', 'second'].map((id) => sessionActivity({ exchange: held }, id, 1500, true)));
      assert.deepEqual(results.map((r) => r.items), [[{ kind: 'message', text: 'first' }], [{ kind: 'message', text: 'second' }]]);
      assert.deepEqual(results.map((r) => r.idle), [true, false]);
    });
  }
});

test('a held socket checks for a fresh answer after hello and replaces a silent peer', async (t) => {
  let silent = false;
  const { held, app } = await withHeld(t, (m) => silent ? [] : copilotReplies()(m), { ignoreClose: true });
  assert.equal(await appReady({ exchange: held }), true);
  assert.equal(await appReady({ exchange: held }), true);
  assert.equal(app.connections, 1);
  silent = true;
  assert.equal(await appReady({ exchange: held }), false);
  await t.waitFor(() => assert.equal(app.active, 0));
  silent = false;
  assert.equal((await question(held, 'new'))[0].session_id, 'new');
  assert.equal(app.connections, 2);
});

test('a restart ends outstanding questions and the next call reads the new port and token', async (t) => {
  const { held, app, home } = await withHeld(t, () => []);
  const pending = question(held, 'old');
  await t.waitFor(() => assert.equal(app.received.length, 1));
  await app.close();
  assert.equal((await pending)[0].type, 'socket_error');
  const replacement = await startFakeApp(home, { token: 'replacement', reply: copilotReplies() });
  t.after(() => replacement.close());
  assert.equal((await question(held, 'new'))[0].session_id, 'new');
  assert.deepEqual(replacement.received.map((m) => m.session_id), ['new']);
});

test('a replacement app gets the next question even if the old socket still answers', async (t) => {
  const { held, app, home } = await withHeld(t, copilotReplies());
  assert.equal((await question(held, 'old'))[0].session_id, 'old');
  const replacement = await startFakeApp(home, { token: 'replacement', reply: copilotReplies() });
  t.after(() => replacement.close());
  assert.equal((await question(held, 'new'))[0].session_id, 'new');
  assert.deepEqual(app.received.map((m) => m.session_id), ['old']);
  assert.deepEqual(replacement.received.map((m) => m.session_id), ['new']);
});

test('a held request checks permission at dispatch and never writes after its deadline', async (t) => {
  const { held, app } = await withHeld(t, copilotReplies());
  assert.equal(await appReady({ exchange: held }), true);
  const check = Promise.withResolvers();
  const started = Promise.withResolvers();
  const pending = question(held, 'late', {
    deadline: performance.now() + 300, beforeSend: () => { started.resolve(); return check.promise; },
  });
  await started.promise;
  assert.deepEqual(await pending, []);
  check.resolve(true);
  assert.deepEqual(await question(held, 'denied', { beforeSend: async () => false }), []);
  await assert.rejects(question(held, 'failed', { beforeSend: async () => { throw new Error('guard failed'); } }), /guard failed/);
  assert.equal((await question(held, 'allowed'))[0].session_id, 'allowed');
  assert.deepEqual(app.received.map((m) => m.session_id), ['allowed']);
  assert.equal(app.connections, 1);
});

test('one expired question cannot cancel an outstanding answer or discard its responsive connection', async (t) => {
  const { held, app } = await withHeld(t, (m) => m.session_id === 'next' ? copilotReplies()(m) : []);
  const long = question(held, 'long');
  await t.waitFor(() => assert.equal(app.received.length, 1));
  assert.deepEqual(await question(held, 'short', { waitMs: 150 }), []);
  app.push({ type: 'session_queue', request_id: 'long', session_id: 'long' });
  assert.equal((await long)[0].session_id, 'long');
  assert.equal((await question(held, 'next'))[0].session_id, 'next');
  assert.equal(app.connections, 1);
  assert.equal(app.active, 1);
});

test('a background health check does not block a short queue read', async (t) => {
  const { held, app } = await withHeld(t, (m) => m.session_id === 'next' ? copilotReplies()(m) : []);
  assert.equal(await appReady({ exchange: held }), true);
  assert.deepEqual(await question(held, 'silent', { waitMs: 150 }), []);
  const answer = await question(held, 'next', { waitMs: 250 });
  assert.equal(answer[0]?.session_id, 'next');
  assert.equal(app.connections, 1);
});

test('an answered queue check with a missing runtime reply does not discard the read connection', async (t) => {
  let late;
  const { held, app, d } = await withHeld(t, (m, say) => {
    if (m.type === 'probe_session_liveness') {
      late = () => say({ type: 'session_liveness_result', request_id: m.request_id, status: 'responsive', is_running: false });
      return [];
    }
    late?.();
    return copilotReplies()(m);
  });
  assert.equal(await appReady({ exchange: held }), true);
  for (let i = 0; i < 3; i++) {
    const result = await sessionActivity({ ...d, exchange: held }, LANE, 250, true);
    assert.deepEqual(result.items, []);
    assert.equal(result.idle, false, 'the late answer to a previous probe cannot establish idleness');
  }
  assert.equal(await appReady({ exchange: held }), true);
  assert.equal(app.connections, 1);
});

test('an unanswered session probe or tagged model refusal does not disconnect a responsive app', async (t) => {
  let refuse = false;
  const { held, app, d, home } = await withHeld(t, (m) => {
    if (m.type === 'list_models') return [refuse ? { type: 'error', request_id: m.request_id, message: 'unavailable' }
      : { type: 'models', request_id: m.request_id, models: ['available'] }];
    if (m.type === 'probe_session_liveness') return [];
    return copilotReplies()(m);
  });
  const watch = { ...d, state: home, sql: async () => ['one', 'two', 'three'].map((id) => ({ id, model: 'old' })),
    exchange: (messages, opts) => held(messages, { ...opts, waitMs: messages[0].type === 'probe_session_liveness' ? 250 : 3000 }) };
  assert.equal(await appReady({ exchange: held }), true);
  await recoverModels(watch, () => {}, true);
  const saved = () => JSON.parse(fs.readFileSync(path.join(home, 'model-fallback.json')));
  assert.deepEqual(saved().unanswered, ['one', 'two', 'three']);
  refuse = true;
  await recoverModels(watch, () => {}, true);
  assert.match(saved().error, /unavailable/);
  assert.equal(await appReady({ exchange: held }), true);
  assert.equal(app.connections, 1);
  assert.deepEqual(app.received.filter((m) => m.session_id).map((m) => m.session_id), ['one', 'two', 'three']);
});

test('keyed creates and kickoffs reuse an isolated connection without repeating either write', async (t) => {
  const { held, app, d, home } = await withHeld(t, copilotReplies());
  const watch = { ...d, state: home, exchange: held, sql: async () => [] };
  for (let i = 0; i < 3; i++) {
    const args = { idempotency_key: `chat-${i}`, kickoff: { prompt: `start ${i}` } };
    const result = await create(watch, args);
    assert.equal(result.delivery_state, 'accepted', result.error);
    assert.equal((await create(watch, args)).reused, true);
  }
  assert.deepEqual(app.received.map((m) => m.type), Array(3).fill(['create_session', 'set_session_mode', 'send_message']).flat());
  assert.equal(app.connections, 1, 'creates, mode changes and sends take turns on one connection');
});

test('a vetoed guarded write can check the sidebar without opening a new socket every time', async (t) => {
  const { held, app, d } = await withHeld(t, copilotReplies({ workspaces }));
  let checks = 0;
  for (let i = 0; i < 3; i++) {
    const result = await held([{ type: 'archive_session', request_id: `guard-${i}`, session_id: LANE }], {
      beforeSend: async () => {
        checks++;
        assert.equal((await rows({ ...d, exchange: held }))[0].id, LANE);
        return false;
      },
      keep: (f) => f.type === 'general_chat_sessions_changed',
      waitMs: 3000,
    });
    assert.deepEqual(result, []);
  }
  assert.equal(checks, 3);
  assert.equal(app.received.some((m) => m.type === 'archive_session'), false);
  assert.equal(app.connections, 2, 'one read socket and one reserved for writes');
});

test('an untagged late create notification cannot confirm a later archive', async (t) => {
  let late;
  const { held, app, d } = await withHeld(t, (m, say) => {
    if (m.type === 'create_session') {
      late = () => say({ type: 'general_chat_sessions_changed' });
      return copilotReplies()(m);
    }
    if (m.type === 'archive_session') {
      late();
      return [{ type: 'error', message: 'archive refused', request_id: m.request_id }];
    }
    return [];
  });
  await held([{ type: 'create_session', request_id: 'create' }], {
    keep: (f) => f.type === 'session_created', done: () => true,
  });
  const result = await archive({ ...d, exchange: held }, { id: LANE }, { compress: false, waitMs: 3000 });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'archive refused');
  assert.equal(app.connections, 2);
});

test('a timed-out send on a reused connection leaves the other send and the read socket alone', async (t) => {
  let finish;
  const { held, app, d } = await withHeld(t, (m, say) => {
    if (m.prompt === 'slow') {
      finish = () => say({ type: 'session_message_sent', request_id: m.request_id, message_id: 'accepted' });
      return [];
    }
    if (m.prompt === 'timeout') return [
      { type: 'session_message_sent', request_id: 'warm', session_id: LANE },
      { type: 'session_message_sent', session_id: LANE },
    ];
    return copilotReplies()(m);
  });
  const watch = { ...d, exchange: held };
  assert.equal(await appReady(watch), true);
  const send = (text, waitMs = 5000) => sendOnce(watch, LANE, text, waitMs, 'immediate', { requestId: text });
  assert.equal((await send('warm')).ok, true);
  const timed = send('timeout', 750);
  await t.waitFor(() => assert.ok(app.received.some((m) => m.prompt === 'timeout')));
  const slow = sendOnce(watch, LANE, 'slow', 5000, 'immediate', { deliveryEvidence: true });
  await t.waitFor(() => assert.ok(finish));
  const result = await timed;
  assert.equal(result.ok, false);
  assert.equal(result.notSent, undefined);
  await t.waitFor(() => assert.equal(app.active, 2));
  finish();
  assert.equal((await slow).message_id, 'accepted');
  assert.equal((await send('next')).ok, true);
  assert.equal(await appReady(watch), true);
  assert.equal(app.connections, 3);
  assert.deepEqual(app.received.filter((m) => m.prompt).map((m) => m.prompt), ['warm', 'timeout', 'slow', 'next']);
});

test('an app restart during a warm send guard leaves the request unwritten, never replayed', async (t) => {
  const { held, app, d, home } = await withHeld(t, copilotReplies());
  const send = (prompt, beforeSend) => sendOnce({
    ...d, exchange: (frames, opts) => held(frames, { ...opts, beforeSend }),
  }, LANE, prompt, 3000, 'immediate', { deliveryEvidence: true });
  assert.equal((await send('warm')).ok, true);
  let replacement;
  const result = await send('held', async () => {
    replacement = await startFakeApp(home, { token: 'replacement', reply: copilotReplies() });
    t.after(() => replacement.close());
    return true;
  });
  assert.equal(result.notSent, true);
  assert.equal((await send('next')).ok, true);
  assert.deepEqual(app.received.map((m) => m.prompt), ['warm']);
  assert.deepEqual(replacement.received.map((m) => m.prompt), ['next']);
  assert.equal(app.connections, 1);
});

test('a dead app after a missing runtime reply is dropped without retrying the request', async (t) => {
  const { held, app } = await withHeld(t, () => [], { ignoreClose: true });
  assert.equal(await appReady({ exchange: held }), true);
  assert.deepEqual(await question(held, 'silent', { waitMs: 200 }), []);
  await t.waitFor(() => assert.equal(app.active, 0), { timeout: 5000 });
  assert.equal(await appReady({ exchange: held }), true);
  assert.equal(app.connections, 2);
  assert.deepEqual(app.received.filter((m) => m.session_id).map((m) => m.session_id), ['silent']);
});

test('an untagged create refusal cannot fail a concurrent sidebar listing', async (t) => {
  const { held, app, d } = await withHeld(t, (m) => m.type === 'create_session'
    ? [{ type: 'error', message: 'create refused' }] : []);
  const listing = Promise.allSettled([rows({ ...d, exchange: held })]);
  await t.waitFor(() => assert.equal(app.received.length, 2));
  const refusal = await held([{ type: 'create_session', request_id: 'create' }], {
    beforeSend: () => true, keep: (f) => f.type === 'error', done: () => true, waitMs: 1500,
  });
  app.push({ type: 'workspace_list', workspaces });
  app.push({ type: 'general_chat_sessions_list', sessions: [] });
  const [result] = await listing;
  assert.equal(result.status, 'fulfilled', result.reason?.message);
  assert.equal(result.value[0].id, LANE);
  assert.deepEqual(refusal, [{ type: 'error', message: 'create refused' }]);
  assert.equal(app.received.filter((m) => m.type === 'create_session').length, 1);
});

test('a mode change waiting for its session to start does not hold up a sidebar listing', async (t) => {
  const { held, app, d } = await withHeld(t, (m) => (m.type === 'set_session_mode' ? [] : copilotReplies({ workspaces })(m)));
  const mode = held([{ type: 'set_session_mode', request_id: 'mode', session_id: LANE, mode: 'autopilot' }], {
    keep: (f) => f.type === 'session_mode_result', done: () => true, waitMs: 60000,
  });
  await t.waitFor(() => assert.equal(app.received.length, 1), { timeout: 10000 });
  assert.equal((await rows({ ...d, exchange: held }))[0].id, LANE);
  app.push({ type: 'session_mode_result', session_id: LANE });
  assert.equal((await mode)[0].session_id, LANE);
});

test('a guard still running when the watch stops cannot write a message', async (t) => {
  const { held, app, d } = await withHeld(t, copilotReplies());
  const check = Promise.withResolvers();
  const started = Promise.withResolvers();
  const guarded = { ...d, exchange: (frames, opts) => held(frames, { ...opts, beforeSend: () => {
    started.resolve();
    return check.promise;
  } }) };
  const pending = sendOnce(guarded, LANE, 'late', 5000, 'immediate', { deliveryEvidence: true });
  await started.promise;
  held.close();
  assert.equal((await pending).notSent, true);
  check.resolve(true);
  await t.waitFor(() => assert.equal(app.active, 0));
  assert.deepEqual(app.received, []);
});

test('a cancelled send closes only its own socket and never becomes safe to repeat after a write', async (t) => {
  const { held, app, d } = await withHeld(t, (m) => m.type === 'send_message' ? [] : copilotReplies()(m));
  assert.equal((await question(held, 'first'))[0].session_id, 'first');
  const guarded = { ...d, exchange: (frames, opts) => held(frames, { ...opts, beforeSend: async () => false }) };
  const denied = await sendOnce(guarded, LANE, 'denied', 1500, 'immediate', { deliveryEvidence: true });
  assert.equal(denied.notSent, true);
  const result = await deliver({ ...d, exchange: held, sendWaitMs: 500 }, LANE, 'once', 'immediate');
  assert.equal(result.delivery_state, 'unknown');
  await t.waitFor(() => assert.equal(app.active, 1));
  const before = app.connections;
  assert.equal((await question(held, 'next'))[0].session_id, 'next');
  assert.equal(app.connections, before);
  assert.deepEqual(app.received.filter((m) => m.type === 'send_message').map((m) => m.prompt), ['once']);
});

test('stopping the watch while a send is unconfirmed closes the socket without replaying it', async (t) => {
  const { held, app, d } = await withHeld(t, () => []);
  const pending = sendOnce({ ...d, exchange: held }, LANE, 'once', 5000, 'immediate', { deliveryEvidence: true });
  await t.waitFor(() => assert.equal(app.received.length, 1));
  held.close();
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.notSent, undefined);
  await t.waitFor(() => assert.equal(app.active, 0));
  assert.equal(app.received.length, 1);
});

test('a slow second listing on the resident connection needs no second greeting', async (t) => {
  const reply = copilotReplies({ workspaces });
  let slow = false;
  const { app, d } = await withHeld(t, (m) => slow ? [] : reply(m));
  assert.equal((await rows(d))[0].id, LANE);
  slow = true;
  await assert.rejects(rows(d), (e) => e.code === 'sidebar-unlisted' && /running.*in time/.test(e.problem) && /retry.*lookup/.test(e.fix));
  assert.equal(app.connections, 1);
});

for (const refused of [true, false]) test(`a late chat list after a ${refused ? 'refusal' : 'timeout'} cannot complete the next queued read`, async (t) => {
  const fresh = copilotReplies({ workspaces, chats: [{ id: 'fresh' }] });
  let late;
  const { d } = await withHeld(t, (m, say) => {
    if (!late) {
      if (m.type === 'list_workspaces') return refused ? [{ type: 'error', message: 'workspace listing refused' }] : [];
      late = () => say({ type: 'general_chat_sessions_list', sessions: [{ id: 'stale' }] });
      return [];
    }
    if (m.type === 'list_workspaces') late();
    return fresh(m);
  });
  const first = assert.rejects(rows(d), refused ? /workspace listing refused/ : /running.*in time/);
  const [, listed] = await Promise.all([first, rows(d)]);
  assert.deepEqual(listed.map((r) => r.id), [LANE, 'fresh']);
});

test('the CLI reads through the resident server instead of opening its own connection', async () => {
  await withServer(async ({ appHome, app, root }) => {
    const before = app.connections;
    const r = await cli(['sessions', '--json', '--copilot-home', appHome], root);
    assert.equal(r.status, 0);
    assert.equal(JSON.parse(r.stdout).sessions[0].id, LANE);
    assert.equal(app.connections, before + 1, 'only the server\'s own connection was ever opened');
    const direct = await cli(['sessions', '--json', '--copilot-home', appHome], root).then(() => app.connections);
    assert.equal(direct, before + 1);
  });
});

for (const mode of ['absent', 'resident', 'disabled']) test(`CLI receipt lookups with the reader ${mode} never resend`, async (t) => {
  let queued = false;
  const replies = copilotReplies({ workspaces });
  const { app, d: original, held, home } = await withHeld(t, (m) => m.type === 'get_session_queue'
    ? [{ type: 'command_result', request_id: m.request_id, session_id: m.session_id,
      data: { items: queued ? [{ kind: 'message', text: 'Earlier request', request_id: 'receipt-one' }] : [] } }]
    : replies(m));
  const d = { ...original, state: stateDir(home) };
  const server = mode !== 'absent' ? await startReadServer(d, { shared: held }) : null;
  try {
    const lookup = async (flag, ref) => {
      const result = await cli(['messages', LANE, flag, ref, '--json', '--copilot-home', home], home, 5000,
        mode === 'disabled' ? { SHEPHERD_NO_SERVE: '1' } : {});
      assert.equal(result.status, 0, result.stdout);
      return JSON.parse(result.stdout);
    };
    const calls = (ref) => ['tool.execution_start', { toolCallId: ref, toolName: 'bash',
      arguments: { command: `shepherd send ${LANE} --message Brief --why handoff --json` } }];
    writeHistory(home, LANE, [calls('send-one')]);
    assert.equal((await lookup('--sent', 'send-one')).evidence, 'recorded_intent');
    writeHistory(home, LANE, [calls('send-two')]);
    assert.equal((await lookup('--sent', 'send-two')).send_id, 'send-two', 'the next read sees the new source call');
    for (const ref of ['receipt-one', 'receipt-two']) saveCheck(d, {
      session_id: LANE, request_id: ref, sent_at: new Date().toISOString(), hash: promptHash('Earlier request'),
      cursor: checkpoint(d, LANE), delivery_state: 'accepted', status: 'queued',
    });
    assert.equal((await lookup('--request-id', 'receipt-one')).receipt_state, 'not_observed');
    queued = true;
    assert.equal((await lookup('--request-id', 'receipt-one')).receipt_state, 'queued', 'the next read sees the current queue');
    const concurrent = await Promise.all(['receipt-one', 'receipt-two'].map((ref) => lookup('--request-id', ref)));
    assert.deepEqual(concurrent.map((r) => [r.request_id, r.receipt_state]), [
      ['receipt-one', 'queued'], ['receipt-two', 'not_observed'],
    ]);
    assert.equal(app.connections, mode === 'resident' ? 1 : 6);
    assert.equal(app.received.some((m) => m.type === 'send_message'), false);
  } finally { await server?.close(); }
});

for (const ok of [false, true]) test(`an older resident's ${ok ? 'unfiltered result' : 'error'} cannot answer a CLI lookup`, async (t) => {
  const { app, home } = await withHeld(t, copilotReplies({ workspaces }));
  writeHistory(home, LANE, [['tool.execution_start', { toolCallId: 'send-one', toolName: 'bash',
    arguments: { command: `shepherd send ${LANE} --message Brief --why handoff --json` } }]]);
  const server = net.createServer((conn) => conn.once('data', () => conn.end(`${JSON.stringify(ok
    ? { ok: true, result: { messages: [{ text: 'Unfiltered conversation' }] } }
    : { ok: false, error: { code: 'no-session', problem: 'old lookup', fix: 'retry' } })}\n`)));
  await new Promise((resolve, reject) => server.once('error', reject).listen(servePath(home), resolve));
  try {
    for (const [flag, ref, field, value] of [
      ['--sent', 'send-one', 'evidence', 'recorded_intent'],
      ['--request-id', 'missing', 'receipt_state', 'unavailable'],
    ]) {
      const result = await cli(['messages', LANE, flag, ref, '--json', '--copilot-home', home], home, 5000);
      assert.equal(JSON.parse(result.stdout)[field], value, result.stdout);
      assert.doesNotMatch(result.stdout, /Unfiltered conversation|old lookup/);
    }
    assert.equal(app.connections, 1, 'only the recorded-send fallback needs the app');
    assert.equal(app.received.some((m) => m.type === 'send_message'), false);
  } finally { await new Promise((resolve) => server.close(resolve)); }
});

test('a timely listing followed by a slow database lookup never exposes a predecessor', async () => {
  const missing = 'b0000000-0000-4000-8000-000000000001';
  const old = 'c0000000-0000-4000-8000-000000000001';
  const alias = 'd0000000-0000-4000-8000-000000000001';
  let slow;
  await withServer(async ({ appHome }) => {
    for (const id of [missing, alias]) writeHistory(appHome, id, [['assistant.message', { content: 'Private predecessor.' }]]);
    writeHistory(appHome, LANE, [['user.message', { content: `Succeeds: ${old}` }], ['assistant.message', { content: 'New reply.' }]]);
    const read = (session_id, waitMs) => readViaWatch(appHome, 'messages', { session_id }, { waitMs });
    const [miss, hit, expired] = await Promise.allSettled([read(missing), read(alias), read(alias, 1000)]);
    assert.equal(miss.reason?.code, 'no-session');
    assert.equal(hit.value?.session_id, LANE);
    assert.equal(hit.value?.followed_from, old);
    assert.equal(hit.value.messages.at(-1).text, 'New reply.');
    assert.equal(expired.reason?.code, 'read-unavailable', 'a lost resident response is not a failed listing');
  }, copilotReplies({ workspaces }), { sql: async (query) => {
    slow ??= delay(3600);
    await slow;
    return query.includes('workspace_session_aliases') && query.includes(alias)
      ? [{ alias_id: alias, session_id: old, archived: 1 }] : [];
  } });
});

test('a lost resident response still lets the CLI resolve prefixes and IDs without logs directly', async (t) => {
  const old = 'b0000000-0000-4000-8000-000000000001';
  const { app, home } = await withHeld(t, copilotReplies({ workspaces }));
  writeHistory(home, LANE, [['user.message', { content: `Succeeds: ${old}` }], ['assistant.message', { content: 'Current reply.' }]]);
  const server = net.createServer((conn) => conn.once('data', () => conn.end()));
  await new Promise((resolve, reject) => server.once('error', reject).listen(servePath(home), resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const read = async (id) => JSON.parse((await cli(['messages', id, '--json', '--copilot-home', home], home, 5000)).stdout);
  const prefix = await read(LANE.slice(0, 8));
  const noLog = await read(old);
  const name = await read('long-lane-name');
  const local = await read(LANE.toUpperCase());
  assert.equal(prefix.messages?.at(-1).text, 'Current reply.');
  assert.equal(noLog.followed_from, old);
  assert.equal(noLog.session_id, LANE);
  assert.equal(name.code, 'no-session');
  assert.equal(local.code, 'read-unavailable');
  assert.equal(app.connections, 3, 'only the three ineligible reads retried directly');
});

test('a queued history read expires before the earlier resident request finishes', async (t) => {
  const waiting = Promise.withResolvers();
  const { d, held, app, home } = await withHeld(t, () => { waiting.resolve(); return []; });
  writeHistory(home, LANE, [['assistant.message', { content: 'While queued.' }]]);
  const busy = rows({ ...d, exchange: held });
  await waiting.promise;
  try {
    const read = messages({ ...d, exchange: held }, LANE);
    const result = await Promise.race([read, delay(4000, null, { ref: false })]);
    assert.equal(result?.messages[0].text, 'While queued.');
    assert.equal(result.unlisted, true);
  } finally {
    app.push({ type: 'workspace_list', workspaces });
    app.push({ type: 'general_chat_sessions_list', sessions: [] });
    assert.equal((await busy)[0].id, LANE);
  }
  assert.equal(app.received.length, 2);
});

test('opening the resident connection counts against the history listing budget', async (t) => {
  const { d, held, app, home } = await withHeld(t, () => [], { ignoreUpgrade: true });
  writeHistory(home, LANE, [['assistant.message', { content: 'While opening.' }]]);
  const read = messages({ ...d, exchange: held }, LANE);
  const result = await Promise.race([read, delay(4000, null, { ref: false })]);
  assert.equal(result?.messages[0].text, 'While opening.');
  assert.equal(app.connections, 1);
  await t.waitFor(() => assert.equal(app.active, 0), { timeout: 750 });
});

for (const resident of [false, true]) test(`repeated ${resident ? 'resident' : 'direct'} reads release sockets even when the app ignores close`, async (t) => {
  const { d, held, app, home } = await withHeld(t, () => [], { ignoreClose: true });
  writeHistory(home, LANE, [['assistant.message', { content: 'Still here.' }]]);
  const exchange = resident ? held : deps({ copilotHome: home }).exchange;
  const fast = { ...d, exchange: (frames, opts) => exchange(frames, { ...opts, waitMs: 400, deadline: performance.now() + 400 }) };
  for (let i = 1; i <= 3; i++) {
    if (resident) assert.equal(await appReady(d), true, 'the greeting opens the connection before the listing');
    assert.equal((await messages(fast, LANE)).messages[0].text, 'Still here.');
    assert.equal(app.connections, i);
    await t.waitFor(() => assert.equal(app.active, 0), { timeout: 750 });
  }
});

test('a late listing cannot answer the next messages read, which follows its own timely successor', async () => {
  const old = 'b0000000-0000-4000-8000-000000000001';
  let late;
  await withServer(async ({ appHome, app, root }) => {
    writeHistory(appHome, old, [['assistant.message', { content: 'Before.' }]]);
    writeHistory(appHome, LANE, [['user.message', { content: `Succeeds: ${old}` }], ['assistant.message', { content: 'After.' }], ['assistant.turn_end']]);
    const args = ['messages', old, '--count', '1', '--json', '--copilot-home', appHome];
    const first = await cli(args, root, 5000);
    assert.equal(first.status, 0, first.stdout);
    const local = JSON.parse(first.stdout);
    assert.equal(local.unlisted, true);
    assert.equal(local.messages[0].text, 'Before.');
    assert.equal(app.connections, 1, 'no second attempt through a direct socket');
    const second = await cli(args, root, 5000);
    assert.equal(second.status, 0, second.stdout);
    const current = JSON.parse(second.stdout);
    assert.equal(current.followed_from, old);
    assert.equal(current.session_id, LANE);
    assert.equal(current.messages[0].text, 'After.');
    assert.equal(current.unlisted, undefined);
  }, (m, say) => {
    if (m.type === 'list_general_chat_sessions') return [{ type: 'general_chat_sessions_list', sessions: [] }];
    if (!late) { late = say; return []; }
    late({ type: 'workspace_list', workspaces: [{ session: { sessionId: old } }] });
    return [{ type: 'workspace_list', workspaces }];
  });
});

test('messages exits on local history even while another read blocks the resident connection', async () => {
  const blocked = Promise.withResolvers();
  await withServer(async ({ appHome, root, app }) => {
    writeHistory(appHome, LANE, [['assistant.message', { content: 'Still readable.' }]]);
    const busy = readViaWatch(appHome, 'sessions', {});
    await Promise.race([blocked.promise, busy]);
    try {
      const r = await cli(['messages', LANE, '--json', '--copilot-home', appHome], root, 5000);
      assert.equal(r.status, 0, r.stdout);
      assert.equal(JSON.parse(r.stdout).messages[0].text, 'Still readable.');
      assert.equal(JSON.parse(r.stdout).unlisted, true);
      assert.equal(app.connections, 1);
    } finally {
      app.push({ type: 'workspace_list', workspaces });
      await busy;
    }
  }, (m) => {
    if (m.type === 'list_workspaces') { blocked.resolve(); return []; }
    return [{ type: 'general_chat_sessions_list', sessions: [] }];
  });
});

test('a refusal comes back as the same error, and with no server the read returns null for a direct one', async () => {
  await withServer(async ({ appHome }) => {
    await assert.rejects(readViaWatch(appHome, 'session', { session_id: 'no-such-session' }), (e) => e.name === 'ShepherdError' && e.code.length > 0 && /Fix:/.test(e.message));
    await assert.rejects(readViaWatch(appHome, 'messages', { session_id: LANE, sent: 'invalid lookup' }), (e) => e.code === 'bad-send-lookup');
  });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-serve-none-'));
  try {
    assert.equal(fs.existsSync(servePath(root)), false);
    assert.equal(await readViaWatch(root, 'sessions', {}), null);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("a command with no TMPDIR, as over SSH, looks for the watch in the user's own temporary folder", { skip: process.platform !== 'darwin' && 'only macOS has one' }, () => {
  const own = execFileSync('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8' }).trim();
  const ask = (env) => execFileSync(process.execPath, ['--input-type=module', '-e', `import { servePath } from ${JSON.stringify(new URL('../src/serve.mjs', import.meta.url).href)}; console.log(servePath('/some/home'));`], { encoding: 'utf8', env: { HOME: process.env.HOME, ...env } }).trim();
  assert.equal(path.dirname(ask({})), path.resolve(own));
  assert.equal(ask({}), ask({ TMPDIR: own }), 'where a watch started by launchd listens');
  assert.equal(path.dirname(ask({ TMPDIR: process.env.TMPDIR })), process.env.TMPDIR, 'a TMPDIR that is set still decides');
});

test('a socket file left by a dead watch is replaced; a live one is respected', async () => {
  await withServer(async ({ appHome }) => {
    await assert.rejects(startReadServer(deps({ copilotHome: appHome })), (e) => e.code === 'serve-running');
  });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-serve-stale-'));
  try {
    fs.writeFileSync(servePath(root), '');
    const server = await startReadServer(deps({ copilotHome: root }));
    await server.close();
    assert.equal(fs.existsSync(servePath(root)), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
