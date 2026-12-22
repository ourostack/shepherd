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
import { admitMessage, paced, pressureLevel, reserveStart, residents, vmPages } from '../src/admission.mjs';
import { deps } from '../src/sessions.mjs';
import { stageCatchUp, releaseDue } from '../src/catch-up.mjs';

const GiB = 1024 ** 3;
const GB = 1e9;
const first = 'aaaaaaaa-0000-4000-8000-000000000001';
const second = 'bbbbbbbb-0000-4000-8000-000000000002';
const stuck = (id) => row(id, { state: 'stuck', lastActivity: new Date(NOW - 60000).toISOString() });

function world(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-slots-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const app = fakeApp();
  const frames = [];
  const sample = { total: 16 * GiB, free: 12 * GiB, live: 0, running: [], webBytes: 0 };
  let time = NOW;
  const client = () => ({
    ...testDeps(home, { app }),
    now: () => time,
    capacity: () => sample,
    exchange: async (messages) => {
      frames.push(...messages);
      return app.exchange(messages);
    },
  });
  return { client, app, frames, sample, advance: (ms) => { time += ms; } };
}

test('a burst of stopped sessions drains gradually and a fresh client counts the starts already admitted', async (t) => {
  const w = world(t);
  const items = Array.from({ length: 24 }, (_, i) => stuck(`work-${i}`));
  assert.equal(await resumeStuck(items, w.client()), 1);
  assert.deepEqual(w.app.sent.map(s => s.id), ['work-0']);
  assert.equal(await resumeStuck(items, w.client()), 0);
  w.advance(60000);
  w.sample.live = 1;
  w.sample.running = ['work-0'];
  assert.equal(await resumeStuck(items, w.client()), 1);
  assert.deepEqual(w.app.sent.map(s => s.id), ['work-0', 'work-1']);
  w.advance(120000);
  w.sample.live = 3;
  assert.equal(await resumeStuck(items, w.client()), 0, 'a finished send does not free a resident session');
  w.sample.live = 1;
  assert.equal(await resumeStuck(items, w.client()), 1);
  assert.deepEqual(w.app.sent.map(s => s.id), ['work-0', 'work-1', 'work-2']);
});

test('independent unattended callers cannot spend the last slot twice while the host is still loading the first session', async (t) => {
  const w = world(t);
  w.sample.live = 2;
  const sent = await Promise.all([sendTo(paced(w.client()), first, 'one'), deliver(paced(w.client()), second, 'two', 'immediate')]);
  assert.equal(sent.filter(s => s.ok).length, 1);
  w.advance(60000);
  assert.equal((await sendTo(paced(w.client()), 'third', 'three')).ok, false);
  assert.equal(w.app.sent.length, 1);
});

test('a message sent on purpose is admitted on pressure alone: no floor, no spacing, no session limit', async (t) => {
  const w = world(t);
  Object.assign(w.sample, { free: 0, inactive: 0, pressure: 1, live: 40 });
  const sent = await Promise.all([sendTo(w.client(), first, 'one'), deliver(w.client(), second, 'two', 'enqueue'), sendTo(w.client(), 'third', 'three')]);
  assert.deepEqual(sent.map(s => s.ok), [true, true, true]);
  w.sample.pressure = 2;
  assert.match((await deliver(w.client(), 'fourth', 'four', 'enqueue')).error, /memory pressure warning/);
});

test('a session reserved moments ago is not held as still starting, and reservations expire in code', async (t) => {
  const w = world(t);
  Object.assign(w.sample, { pressure: 1 });
  const relay = 'relay-0000';
  assert.equal((await admitMessage(w.client(), first, relay)).ok, true);
  w.advance(70000);
  const again = await admitMessage(w.client(), second, relay);
  assert.equal(again.ok, true, again.error);
  assert.equal(reserveStart(paced(w.client()), relay).ok, true, 'a reserved session is already paid for');
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const file = path.join(w.client().admissionDir ?? w.client().state, 'session-starts.db');
  w.advance(121000);
  assert.equal(reserveStart(w.client(), 'later').ok, true);
  const db = new DatabaseSync(file, { readOnly: true });
  t.after(() => db.close());
  assert.deepEqual(db.prepare('SELECT id FROM starts').all().map(r => r.id), ['later'], 'expired rows are gone');
});

test('memory pressure, or unknown pressure, holds cold work before side effects; a running session can still receive messages', async (t) => {
  const w = world(t);
  const d = w.client();
  w.sample.running = [first];
  for (const pressure of [2, 4, NaN, -1]) {
    w.sample.pressure = pressure;
    assert.equal((await deliver(d, second, 'new', 'immediate')).delivery_state, 'not_sent');
    assert.equal((await create(d, { name: 'new' })).created, false);
    assert.equal((await runWorkflow(d, 'nightly')).ok, false);
    assert.equal((await wakeSender(d)(second, 'new', 'immediate', 'old')).held, true);
  }
  assert.ok(w.frames.every(f => f.type.startsWith('list_') || f.type === 'probe_session_liveness'));
  assert.equal((await sendTo(d, first, 'still here')).ok, true);
  assert.deepEqual(w.app.sent, [{ id: first, text: 'still here' }]);
});

test('the host reads free and inactive pages at the reported page size, and the kernel pressure level', () => {
  assert.deepEqual(vmPages('Mach Virtual Memory Statistics: (page size of 4096 bytes)\nPages free: 32000.\nPages inactive: 9000.'), { free: 131072000, inactive: 36864000 });
  assert.deepEqual(vmPages('(page size of 16384 bytes)\nPages free: 0.\nPages inactive: 0.'), { free: 0, inactive: 0 });
  assert.equal(vmPages('Pages free: 32000.'), null, 'never a guessed page size');
  assert.deepEqual(vmPages('(page size of 4096 bytes)\nPages inactive: 32000.'), { free: null, inactive: 131072000 });
  assert.equal(pressureLevel('1\n'), 1);
  assert.equal(pressureLevel('4'), 4);
  assert.ok(Number.isNaN(pressureLevel('')));
  assert.ok(Number.isNaN(pressureLevel('normal')));
});

// A 64 GiB host: a quarter of RAM capped at 12 GiB stays with the system, so one cold start needs 16 GiB of free+inactive.
test('a filled file cache does not hold a start: tonight\'s readings at pressure 1 are admitted', (t) => {
  for (const [free, inactive] of [[0.1, 31], [0.1, 20], [7.1, 31], [15, 20], [15.4, 19.9], [0.1, 3], [0, 0]]) {
    const w = world(t);
    Object.assign(w.sample, { total: 64 * GiB, free: Math.round(free * GB), inactive: Math.round(inactive * GB), pressure: 1, live: 4 });
    assert.equal(reserveStart(w.client(), first).ok, true, `free ${free} GB, inactive ${inactive} GB`);
  }
});

test('a balloon holds: pressure warning or critical, whatever free memory says', (t) => {
  const cases = [
    [{ free: 0.125 * GB, inactive: 3 * GB, pressure: 2 }, /memory pressure warning/],
    [{ free: 20 * GB, inactive: 20 * GB, pressure: 2 }, /memory pressure warning/],
    [{ free: 20 * GB, inactive: 20 * GB, pressure: 4 }, /memory pressure critical/],
    [{ free: 20 * GB, inactive: 20 * GB, pressure: NaN }, /memory pressure unknown/],
  ];
  for (const [reading, why] of cases) {
    const w = world(t);
    Object.assign(w.sample, { total: 64 * GiB, live: 8 }, reading, { free: Math.round(reading.free), inactive: Math.round(reading.inactive) });
    const slot = reserveStart(w.client(), first);
    assert.equal(slot.held, true, JSON.stringify(reading));
    assert.match(slot.error, why);
  }
});

test('a message to a session whose runtime is loaded needs no slot; one without a runtime is admitted like a start', async (t) => {
  const w = world(t);
  Object.assign(w.sample, { free: 0, inactive: 0, pressure: 2 });
  const status = { [first]: 'responsive', [second]: 'idle_without_runtime' };
  const d = w.client();
  const exchange = d.exchange;
  d.exchange = async (messages) => {
    const [m] = messages;
    if (m.type === 'probe_session_liveness') {
      w.frames.push(m);
      return status[m.session_id] ? [{ type: 'session_liveness_result', session_id: m.session_id, status: status[m.session_id], is_running: false, request_id: m.request_id }] : [];
    }
    return exchange(messages);
  };
  assert.deepEqual(await admitMessage(d, first), { ok: true, warm: true });
  assert.equal((await sendTo(d, first, 'warm')).ok, true);
  assert.equal((await deliver(d, first, 'warm too', 'enqueue')).delivery_state, 'accepted');
  assert.equal((await wakeSender(d)(first, 'woken', 'enqueue')).ok, true);
  assert.equal((await sendTo(d, second, 'cold')).held, true, 'loading a runtime costs what a new session does');
  assert.equal((await sendTo(d, 'unknown-session', 'cold')).held, true, 'no answer is not a loaded runtime');
  status[first] = 'unknown';
  assert.equal((await deliver(d, first, 'unclear', 'enqueue')).delivery_state, 'not_sent');
  assert.deepEqual(w.app.sent.map(s => s.id), [first, first, first]);
});

test('a relayed send reserves only the sessions whose runtimes are not loaded', async (t) => {
  const probe = (status) => async ([m]) => m.type === 'probe_session_liveness'
    ? [{ type: 'session_liveness_result', session_id: m.session_id, status: status[m.session_id] ?? 'idle_without_runtime', request_id: m.request_id }]
    : [];
  // Little free memory at pressure normal admits both cold loads; pressure warning holds them.
  const reading = { total: 64 * GiB, free: 1 * GiB, inactive: 1 * GiB, pressure: 1 };
  const both = world(t);
  Object.assign(both.sample, reading);
  const cold = { ...both.client(), exchange: probe({}) };
  assert.deepEqual(await admitMessage(cold, first, second), { ok: true });
  const pressed = world(t);
  Object.assign(pressed.sample, reading, { pressure: 2 });
  assert.match((await admitMessage({ ...pressed.client(), exchange: probe({}) }, first, second)).error, /memory pressure warning/);
  const warmRelay = world(t);
  Object.assign(warmRelay.sample, reading);
  const d = { ...warmRelay.client(), exchange: probe({ [second]: 'responsive' }) };
  assert.deepEqual(await admitMessage(d, first, second), { ok: true });
  assert.deepEqual(await admitMessage({ ...d, exchange: probe({ [first]: 'responsive', [second]: 'responsive' }) }, first, second), { ok: true, warm: true });
});

test('WebContent reduces the total session budget without subtracting its memory from free pages twice', (t) => {
  const w = world(t);
  const lines = ['  4194304 /System/WebKit/com.apple.WebKit.WebContent', '1468007 com.apple.WebKit.WebContent', '20 webview-helper', ...Array(11).fill('100 /Applications/An App/copilot-runtime')];
  Object.assign(w.sample, { total: 64 * GiB, free: 16 * GiB }, residents(lines.join('\n')));
  assert.equal(reserveStart(w.client(), first).held, true);
  w.sample.live = 10;
  assert.equal(reserveStart(w.client(), first).ok, true);
  assert.throws(() => residents('unknown com.apple.WebKit.WebContent'), /incomplete/);
});

test('a factory installation uses one reservation directory even if a duty supplies separate state', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-enrolled-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const copilotHome = path.join(home, '.copilot');
  fs.mkdirSync(path.join(home, '.config', 'shepherd'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'shepherd', 'stuck-resume.json'), '{"enabled":true}');
  const a = deps({ copilotHome, state: path.join(home, 'a') });
  const b = deps({ copilotHome, state: path.join(home, 'b') });
  assert.equal(typeof a.capacity, 'function');
  assert.equal(a.admissionDir, b.admissionDir);
  assert.equal(reserveStart(a, first).held, true, 'missing live database cannot mean zero active sessions');
});

test('a create and its first message use one slot, not two', async (t) => {
  const w = world(t);
  const d = w.client();
  const exchange = d.exchange;
  d.exchange = async ([m]) => {
    if (m.type === 'create_session') return [{ type: 'session_created', session_id: first, request_id: m.request_id }];
    if (m.type === 'set_session_mode') return [{ type: 'session_mode_result', session_id: first }];
    return exchange([m]);
  };
  const result = await create(d, { kickoff: { prompt: 'start' }, as_user: true });
  assert.equal(result.delivery_state, 'accepted');
  assert.equal(w.app.sent.length, 1);
  assert.equal((await runWorkflow(w.client(), 'other')).held, true);
});

test('a started session replaces its anonymous reservation; an uncertain workflow still consumes one slot', async (t) => {
  for (const kind of ['chat', 'workflow', 'unconfirmed']) {
    const w = world(t);
    Object.assign(w.sample, { total: 12 * GiB, free: 9 * GiB });
    const d = w.client();
    d.exchange = async ([frame]) => {
      if (frame.type === 'create_session') return [{ type: 'session_created', session_id: first, request_id: frame.request_id }];
      if (kind === 'workflow') return [{ type: 'workflow_run_started', run: { session_id: first } }];
      return [];
    };
    if (kind === 'chat') await create(d, { session_kind: 'chat' });
    else await runWorkflow(d, 'nightly');
    w.sample.live = 1;
    w.sample.running = [first];
    w.advance(60000);
    assert.equal(reserveStart(w.client(), second).ok, kind !== 'unconfirmed', kind);
  }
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

test('an over-cap cold opener admits the last route alone and retains interrupted work and open workspaces', (t) => {
  const w = world(t);
  const db = nativeApp(t, w);
  db.exec(`INSERT INTO app_state VALUES ('lastRoutePath', '/session/other');
    INSERT INTO sessions VALUES ('one', 'local', NULL, 1, 0), ('two', 'local', NULL, 0, 0), ('three', 'local', NULL, 1, 0), ('away', 'cloud', NULL, 1, 0);
    INSERT INTO workspaces VALUES ('a', 'one', NULL, 1, 'local', 'v1'), ('b', 'two', NULL, 1, 'local', 'v1'), ('c', 'three', NULL, 0, 'local', 'v1'), ('d', 'away', NULL, 1, 'cloud', 'v1')`);
  w.sample.running = ['one', 'three'];
  w.sample.pressure = 2;
  assert.throws(() => stageCatchUp(w.client(), { ready: true, resume: true }), /memory pressure/);
  assert.equal(db.prepare('SELECT count(*) n FROM sessions WHERE is_running=1').get().n, 3);
  w.sample.pressure = 1;
  assert.throws(() => stageCatchUp(w.client()), /resident watch/);
  assert.throws(() => stageCatchUp(w.client(), { ready: true }), /interrupted-session recovery/);
  assert.equal(stageCatchUp(w.client(), { ready: true, resume: true }).restoring, 1);
  w.sample.running = [];
  assert.equal(reserveStart(w.client(), 'concurrent').held, true);
  assert.equal(db.prepare("SELECT value FROM app_state WHERE key='lastRoutePath'").get().value, '/session/other');
  assert.deepEqual(db.prepare('SELECT id FROM sessions WHERE was_interrupted=1 ORDER BY id').all().map(r => r.id), ['one', 'three']);
  assert.equal(db.prepare('SELECT id FROM sessions WHERE is_running=1').get().id, 'away');
  const opened = () => db.prepare('SELECT id FROM workspaces WHERE explicitly_opened=1 ORDER BY id').all().map(r => r.id);
  assert.deepEqual(opened(), ['d']);
  w.advance(120000);
  assert.deepEqual(releaseDue(w.client()), { released: 0, workspaceRestored: true });
  assert.deepEqual(opened(), ['a', 'd']);
  assert.equal(reserveStart(w.client(), 'three').ok, true, 'restoring a preference leaves the next slot for actual work');
  db.exec("UPDATE workspaces SET updated_at='user edit' WHERE id='b'");
  w.advance(120000);
  assert.equal(releaseDue(w.client()).released, 0);
  assert.deepEqual(opened(), ['a', 'd']);
});

test('native backlog is held before open, then shares the host budget without lifting other pauses', async (t) => {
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
  assert.equal(stageCatchUp(w.client(), { ready: true }).held, 0, 'a second launch retains the same holds');
  w.sample.pressure = 2;
  assert.equal(releaseDue(w.client()).released, 0);
  assert.deepEqual(enabled(), ['later', 'remote']);
  w.sample.pressure = 1;
  assert.equal(releaseDue(w.client()).released, 1);
  assert.equal(releaseDue(w.client()).released, 0);
  assert.deepEqual(enabled(), ['later', 'remote', 'timer-0']);
  assert.equal((await sendTo(paced(w.client()), first, 'another duty')).held, true);
  db.exec("UPDATE session_automations SET paused_at = 'another pause' WHERE id = 'timer-1'; DELETE FROM session_automations WHERE id = 'timer-2'");
  w.advance(180000);
  assert.equal(releaseDue(w.client()).released, 0, 'a late native scheduler cannot accumulate a second burst');
  db.prepare("UPDATE session_automations SET next_run_at = ? WHERE id = 'timer-0'").run(new Date(NOW + 1800000).toISOString());
  w.sample.live = 1;
  w.sample.running = ['timer-0'];
  assert.equal(releaseDue(w.client()).released, 1);
  assert.deepEqual(enabled(), ['later', 'remote', 'timer-0', 'timer-3']);
  assert.equal(db.prepare("SELECT next_run_at FROM session_automations WHERE id = 'timer-3'").get().next_run_at, new Date(NOW - 599997).toISOString());
  const fired = new Set(['timer-0']);
  for (let i = 3; i < 24; i++) {
    assert.deepEqual(enabled().filter(x => x.startsWith('timer-') && !fired.has(x)), [`timer-${i}`]);
    fired.add(`timer-${i}`);
    db.prepare('UPDATE session_automations SET next_run_at = NULL WHERE id = ?').run(`timer-${i}`);
    w.advance(60000);
    w.sample.running = [`timer-${i}`];
    assert.equal(releaseDue(w.client()).released, i === 23 ? 0 : 1);
  }
  assert.equal(fired.size, 22);
});
