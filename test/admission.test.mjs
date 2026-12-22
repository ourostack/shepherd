// Shepherd holds no work for memory, counts or spacing: every send, start, restore and duty goes to the app.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sendTo } from '../src/socket.mjs';
import { create, deliver, runWorkflow } from '../src/operate.mjs';
import { resumeStuck } from '../src/stuck-resume.mjs';
import { wakeSender } from '../src/wakes.mjs';
import { fakeApp, NOW, row, testDeps } from './fake-sidebar.mjs';
import { admissionFor } from '../src/admission.mjs';
import { deps } from '../src/sessions.mjs';
import { stageCatchUp, releaseDue } from '../src/catch-up.mjs';

const first = 'aaaaaaaa-0000-4000-8000-000000000001';
const second = 'bbbbbbbb-0000-4000-8000-000000000002';
const stuck = (id) => row(id, { state: 'stuck', lastActivity: new Date(NOW - 60000).toISOString() });

function world(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-open-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const app = fakeApp();
  const frames = [];
  let time = NOW;
  const client = () => ({
    ...testDeps(home, { app }),
    admissionDir: path.join(home, 'admission'),
    now: () => time,
    exchange: async (messages) => {
      frames.push(...messages);
      return app.exchange(messages);
    },
  });
  return { client, app, frames, advance: (ms) => { time += ms; } };
}

test('a burst of stopped sessions is resumed in one pass: no spacing, no session limit', async (t) => {
  const w = world(t);
  const items = Array.from({ length: 24 }, (_, i) => stuck(`work-${i}`));
  assert.equal(await resumeStuck(items, w.client()), 24);
  assert.equal(w.app.sent.length, 24);
});

test('concurrent callers all deliver, and no reservation record is kept', async (t) => {
  const w = world(t);
  const sent = await Promise.all([sendTo(w.client(), first, 'one'), deliver(w.client(), second, 'two', 'immediate'), sendTo(w.client(), 'third', 'three')]);
  assert.deepEqual(sent.map(s => s.ok), [true, true, true]);
  assert.equal(w.frames.some(f => f.type === 'probe_session_liveness'), false, 'no liveness probe gates a send');
  assert.equal(fs.existsSync(path.join(w.client().admissionDir, 'session-starts.db')), false);
});

test('creates, workflows and wakes are never held', async (t) => {
  const w = world(t);
  const d = w.client();
  d.exchange = async ([m]) => {
    if (m.type === 'create_session') return [{ type: 'session_created', session_id: first, request_id: m.request_id }];
    if (m.type === 'set_session_mode') return [{ type: 'session_mode_result', session_id: first }];
    if (m.type === 'run_workflow_now') return [{ type: 'workflow_run_started', run: { session_id: second } }];
    return w.app.exchange([m]);
  };
  for (let i = 0; i < 5; i++) {
    const made = await create(d, { kickoff: { prompt: 'start' }, as_user: true });
    assert.notEqual(made.held, true);
    assert.equal(made.delivery_state, 'accepted');
    assert.equal((await runWorkflow(d, 'nightly')).ok, true);
  }
  assert.notEqual((await wakeSender(w.client())(second, 'woken', 'enqueue')).held, true);
});

test('an enrolled host keeps its catch-up queue in one directory and reads no capacity', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-enrolled-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const copilotHome = path.join(home, '.copilot');
  fs.mkdirSync(path.join(home, '.config', 'shepherd'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'shepherd', 'stuck-resume.json'), '{"enabled":true}');
  const a = deps({ copilotHome, state: path.join(home, 'a') });
  const b = deps({ copilotHome, state: path.join(home, 'b') });
  assert.equal(a.admissionDir, b.admissionDir);
  assert.equal(a.capacity, undefined, 'no capacity reading exists to hold on');
  assert.deepEqual(admissionFor(path.join(os.tmpdir(), 'nobody-here', '.copilot')), {});
});

function nativeApp(t, w) {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const file = path.join(w.client().copilotHome, 'data.db');
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, execution_location TEXT, archived_at TEXT, is_running INTEGER DEFAULT 0, was_interrupted INTEGER DEFAULT 0);
    CREATE TABLE app_state(key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE workspaces(id TEXT PRIMARY KEY, session_id TEXT, archived_at TEXT, explicitly_opened INTEGER, host_id TEXT, updated_at TEXT);
    CREATE TABLE session_automations(id TEXT PRIMARY KEY, session_id TEXT, next_run_at TEXT, paused_at TEXT, execution TEXT, updated_at TEXT)`);
  return db;
}

test('a cold opener keeps the last route, marks running work interrupted and defers open workspaces; one release brings them all back', (t) => {
  const w = world(t);
  const db = nativeApp(t, w);
  db.exec(`INSERT INTO app_state VALUES ('lastRoutePath', '/session/other');
    INSERT INTO sessions VALUES ('one', 'local', NULL, 1, 0), ('two', 'local', NULL, 0, 0), ('three', 'local', NULL, 1, 0), ('away', 'cloud', NULL, 1, 0);
    INSERT INTO workspaces VALUES ('a', 'one', NULL, 1, 'local', 'v1'), ('b', 'two', NULL, 1, 'local', 'v1'), ('c', 'three', NULL, 0, 'local', 'v1'), ('d', 'away', NULL, 1, 'cloud', 'v1')`);
  assert.throws(() => stageCatchUp(w.client()), /resident watch/);
  assert.throws(() => stageCatchUp(w.client(), { ready: true }), /interrupted-session recovery/);
  assert.equal(stageCatchUp(w.client(), { ready: true, resume: true }).restoring, 1);
  assert.equal(db.prepare("SELECT value FROM app_state WHERE key='lastRoutePath'").get().value, '/session/other');
  assert.deepEqual(db.prepare('SELECT id FROM sessions WHERE was_interrupted=1 ORDER BY id').all().map(r => r.id), ['one', 'three']);
  const opened = () => db.prepare('SELECT id FROM workspaces WHERE explicitly_opened=1 ORDER BY id').all().map(r => r.id);
  assert.deepEqual(opened(), ['d']);
  assert.deepEqual(releaseDue(w.client()), { released: 0, workspaceRestored: true, restored: 2 });
  assert.deepEqual(opened(), ['a', 'b', 'd']);
});

test('every overdue automation is released at once, and pauses we did not make are left alone', (t) => {
  const w = world(t);
  const db = nativeApp(t, w);
  const add = (id, due, paused = null, location = 'local') => {
    db.prepare('INSERT INTO sessions(id, execution_location) VALUES (?, ?)').run(id, location);
    db.prepare("INSERT INTO session_automations VALUES (?, ?, ?, ?, 'session', ?)").run(id, id, new Date(due).toISOString(), paused, new Date(NOW - 3600000).toISOString());
  };
  const enabled = () => db.prepare('SELECT id FROM session_automations WHERE paused_at IS NULL ORDER BY id').all().map(r => r.id);
  for (let i = 0; i < 24; i++) add(`timer-${i}`, NOW - 600000 + i);
  add('paused', NOW - 800000, new Date(NOW - 2000).toISOString());
  add('remote', NOW - 400000, null, 'cloud');
  add('later', NOW + 3600000);
  assert.throws(() => stageCatchUp(w.client()), /resident watch/);
  assert.equal(enabled().length, 26, 'no new pause without a resident to release it');
  assert.equal(stageCatchUp(w.client(), { ready: true }).held, 24);
  assert.deepEqual(enabled(), ['later', 'remote']);
  assert.equal(releaseDue(w.client()).released, 24);
  assert.equal(enabled().length, 26);
  assert.ok(!enabled().includes('paused'));
  assert.equal(releaseDue(w.client()).released, 0, 'nothing is released twice');
});
