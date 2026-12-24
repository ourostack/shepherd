// The resident read path, against the pretend app: reads asked of a resident watch share its one app connection,
// a refusal reads the same either way, and with no watch serving the read goes direct.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { messages } from '../src/operate.mjs';
import { deps } from '../src/sessions.mjs';
import { rows } from '../src/rows.mjs';
import { appReady } from '../src/socket.mjs';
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

const cli = (args, home, timeout) => new Promise((resolve) => {
  const child = spawn(process.execPath, [bin, ...args], { env: { ...process.env, HOME: home }, timeout });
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
  });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-serve-none-'));
  try {
    assert.equal(fs.existsSync(servePath(root)), false);
    assert.equal(await readViaWatch(root, 'sessions', {}), null);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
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
