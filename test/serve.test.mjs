// The resident read path, against the pretend app: reads asked of a resident watch share its one app connection,
// a refusal reads the same either way, and with no watch serving the read goes direct.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deps } from '../src/sessions.mjs';
import { rows } from '../src/rows.mjs';
import { heldExchange, readViaWatch, servePath, startReadServer } from '../src/serve.mjs';
import { startFakeApp } from './fake-app.mjs';
import { copilotReplies } from './fake-copilot.mjs';

const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'shepherd.mjs');
const LANE = 'a1000000-0000-4000-8000-000000000001';
const workspaces = [{ id: 'w1', name: 'Lane', workspaceType: 'worktree', session: { sessionId: LANE, isRunning: false, updatedAt: new Date().toISOString(), executionLocation: 'local' } }];

async function withServer(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-serve-'));
  const appHome = path.join(root, 'app');
  const app = await startFakeApp(appHome, { reply: copilotReplies({ workspaces }) });
  const server = await startReadServer(deps({ copilotHome: appHome, state: path.join(root, 'state') }));
  try { return await fn({ appHome, app, root }); } finally {
    await server.close();
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const cli = (args, home) => new Promise((resolve) => {
  const child = spawn(process.execPath, [bin, ...args], { env: { ...process.env, HOME: home } });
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

async function withHeld(t, reply) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-held-'));
  const app = await startFakeApp(home, { reply });
  const held = heldExchange(home);
  t.after(async () => {
    held.close();
    await app.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const d = { ...deps({ copilotHome: home }), exchange: (frames, opts) => held(frames, { ...opts, waitMs: 1000 }) };
  return { app, d };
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
