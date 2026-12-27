// Stuck resume, against fakes: a stopped session is resumed once per stop, every time it stops, and the sessions it leaves
// alone are left alone. The app is the fake socket; histories are temp files.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rows } from '../src/rows.mjs';
import { REMOTE_TIMEOUT_MS } from '../src/remote-wakes.mjs';
import { SEND_WAIT_MS } from '../src/store.mjs';
import { WAKE_SEND_MS } from '../src/wakes.mjs';
import { RESUME_SEND_MS, RESUME_TEXT, resumeStuck, stuckPlan, stuckResumeConfig } from '../src/stuck-resume.mjs';
import { NOW, fakeApp, iso, row, sparseHistory, testDeps, writeHistory } from './fake-sidebar.mjs';

// At 15:49 UTC the stopped session had stopped half an hour earlier.
const STOPPED = iso(NOW - 30 * 60_000);
const TRACKER = 'aaaaaaaa-0000-4000-8000-0000000000b1';
const GIANT = 'aaaaaaaa-0000-4000-8000-0000000000b2';
const SMALL = 'aaaaaaaa-0000-4000-8000-0000000000b3';
const stuck = (id, over = {}) => row(id, { name: 'Long task', state: 'stuck', detail: 'not running, but its loop stopped between turns', lastActivity: STOPPED, ...over });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'stuck-resume-'));
const recorded = (d) => JSON.parse(fs.readFileSync(path.join(d.state, 'stuck-resume.json'), 'utf8'));

test('a stopped session is resumed once per stop, with one message, and the record keeps it', async () => {
  const home = tmp();
  try {
    const app = fakeApp();
    const d = testDeps(home, { app });
    assert.equal(await resumeStuck([stuck(TRACKER)], d), 1);
    assert.deepEqual(app.sent, [{ id: TRACKER, text: RESUME_TEXT }]);
    assert.equal(recorded(d).resumed[TRACKER].name, 'Long task');
    assert.equal(recorded(d).resumed[TRACKER].lastActivity, STOPPED);
    assert.equal(recorded(d).resumed[TRACKER].ok, true);
    assert.equal(await resumeStuck([stuck(TRACKER)], d, NOW + 5 * 60_000), 0, 'the same stop is not resumed twice');
    assert.equal(app.sent.length, 1);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a session that stops again is resumed every time it stops: no daily count', async () => {
  const home = tmp();
  try {
    const app = fakeApp();
    const d = testDeps(home, { app });
    const stops = 10;
    for (let stop = 0; stop < stops; stop += 1) {
      await resumeStuck([stuck(TRACKER, { lastActivity: iso(NOW + stop * 60_000) })], d, NOW + stop * 60_000 + 1);
    }
    assert.equal(app.sent.length, stops);
    await resumeStuck([], d, NOW + 50 * 3_600_000);
    assert.deepEqual(recorded(d).resumed, {}, 'the record forgets resumes over a day old');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a running, remote, waiting, idle, day-old, undated or over-500-MB session is left alone', async () => {
  const home = tmp();
  try {
    sparseHistory(home, GIANT, 501 * 1024 * 1024);
    const app = fakeApp();
    const d = testDeps(home, { app });
    const listed = [
      stuck('running', { isRunning: true }),
      stuck('idle', { state: 'idle' }),
      stuck('remote', { remote: true }),
      stuck('asks', { awaiting: 'input' }),
      stuck('old', { lastActivity: iso(NOW - 25 * 3_600_000) }),
      stuck('undated', { lastActivity: null }),
      stuck(GIANT),
    ];
    assert.equal(await resumeStuck(listed, d), 0);
    assert.equal(app.sent.length, 0);
    assert.equal(await resumeStuck([stuck(SMALL)], d), 1);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a refused or failed resume is recorded as not done, and the default send goes through the app', async () => {
  const home = tmp();
  try {
    const app = fakeApp();
    const d = testDeps(home, { app });
    assert.equal(await resumeStuck([stuck(TRACKER)], d, NOW, { send: async () => { throw new Error('socket closed'); } }), 0);
    assert.equal(recorded(d).resumed[TRACKER].ok, false);
    assert.equal(await resumeStuck([stuck(SMALL)], d), 1);
    assert.equal(app.sent[0].id, SMALL);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('the plan says which stuck sessions a resume would take, and why it would leave the others, and changes nothing', async () => {
  const home = tmp();
  try {
    const app = fakeApp();
    const d = testDeps(home, { app });
    const plan = stuckPlan([stuck(TRACKER), stuck('running', { isRunning: true }), row('plain')], d);
    assert.deepEqual(plan, [
      { id: TRACKER, name: 'Long task', resume: true, why: 'not running, but its loop stopped between turns' },
      { id: 'running', name: 'Long task', resume: false, why: 'it is running' },
    ]);
    assert.equal(app.sent.length, 0);
    assert.equal(fs.existsSync(path.join(d.state, 'stuck-resume.json')), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('the stuck-resume config is off with no file, on only with "enabled": true, and a file that is not JSON is refused', () => {
  const home = tmp();
  try {
    const file = path.join(home, 'stuck-resume.json');
    assert.deepEqual(stuckResumeConfig(file), { enabled: false });
    fs.writeFileSync(file, '{"enabled": true}');
    assert.deepEqual(stuckResumeConfig(file), { enabled: true });
    fs.writeFileSync(file, '{"enabled": "yes"}');
    assert.deepEqual(stuckResumeConfig(file), { enabled: false });
    fs.writeFileSync(file, '{ not json');
    assert.throws(() => stuckResumeConfig(file), (e) => e.code === 'stuck-resume-config' && /is not valid JSON/.test(e.message));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

for (const reason of ['user_initiated', 'remote_command', 'user_abort', undefined]) {
  test(`a person's stop (${reason ?? 'no reason'}) prevents a resume even on the interrupted banner`, async (t) => {
    const home = tmp();
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const app = fakeApp({ chats: [{ id: TRACKER, isRunning: false, wasInterrupted: true }] });
    const d = testDeps(home, { app });
    const stopped = [
      { type: 'user.message', data: { content: 'Start work.' }, at: NOW - 620_000 },
      { type: 'assistant.turn_start', at: NOW - 610_000 },
      { type: 'abort', data: { reason }, at: NOW - 600_000 },
    ];
    writeHistory(home, TRACKER, stopped);
    const listed = await rows(d);
    assert.equal(await resumeStuck(listed, d), 0);
    assert.deepEqual(app.sent, []);
    assert.deepEqual(stuckPlan(listed, d), []);
    assert.equal(listed[0].state, 'idle');
    assert.equal(listed[0].detail, 'stopped by the person');

    writeHistory(home, TRACKER, [
      ...stopped,
      { type: 'user.message', data: { content: 'Continue.' } },
      { type: 'assistant.turn_start' },
      { type: 'assistant.turn_end' },
    ], NOW - 300_000);
    assert.equal(await resumeStuck(await rows(d), d), 1, 'a later unanswered message is new work');
    assert.deepEqual(app.sent.map((m) => m.id), [TRACKER]);
  });
}

test('an idle session on the interrupted banner is resumed once, and the message names what died', async () => {
  const home = tmp();
  try {
    writeHistory(home, TRACKER, [
      { type: 'session.start', data: {} },
      { type: 'subagent.started', data: { toolCallId: 'a1', agentDisplayName: 'Reviewer', agentDescription: 'review the diff', executionMode: 'background' } },
      { type: 'subagent.started', data: { toolCallId: 'a2', agentDisplayName: 'Done one', executionMode: 'background' } },
      { type: 'subagent.completed', data: { toolCallId: 'a2' } },
      { type: 'tool.execution_start', data: { toolName: 'bash', toolCallId: 'b1', arguments: { mode: 'async', shellId: 'sh1', description: 'run the suite' } } },
    ], NOW - 3600_000);
    const app = fakeApp();
    const d = testDeps(home, { app });
    const banner = row(TRACKER, { name: 'Lane', state: 'idle', wasInterrupted: true, lastActivity: STOPPED });
    assert.equal(await resumeStuck([banner], d), 1);
    assert.match(app.sent[0].text, /Reviewer \(review the diff\)/);
    assert.match(app.sent[0].text, /sh1 \(run the suite\)/);
    assert.doesNotMatch(app.sent[0].text, /Done one/);
    assert.equal(await resumeStuck([banner], d, NOW + 60_000), 0);
    assert.equal(await resumeStuck([row(SMALL, { state: 'idle', wasInterrupted: false, lastActivity: STOPPED })], d), 0);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a session the app only flags as interrupted is resumed when work waits in it, and left alone when it had finished', async () => {
  const home = tmp();
  try {
    const app = fakeApp();
    const d = testDeps(home, { app });
    const done = [{ type: 'user.message', data: { content: 'go' } }, { type: 'assistant.message', data: { content: 'done', toolRequests: [] } }, { type: 'assistant.turn_end', data: {} }];
    writeHistory(home, SMALL, done);
    // The app quit just after the message landed: the turn was closed with nothing said in it.
    writeHistory(home, TRACKER, [...done, { type: 'user.message', data: { content: 'next' } }, { type: 'assistant.turn_start', data: {} }, { type: 'assistant.turn_end', data: {} }, { type: 'session.shutdown', data: {} }]);
    const rows = [SMALL, TRACKER].map((id) => row(id, { state: 'idle', wasInterrupted: true, lastActivity: STOPPED }));
    assert.deepEqual(stuckPlan(rows, d).map((r) => r.id), [TRACKER]);
    assert.equal(await resumeStuck(rows, d), 1);
    assert.deepEqual(app.sent.map((m) => m.id), [TRACKER]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// 2026-12-21: a session replaced two days earlier was resumed after every stop of the app, next to the session doing its job.
test('a session a live one has taken over is not resumed; it is when the successor is gone', async () => {
  const home = tmp();
  try {
    const app = fakeApp();
    const d = testDeps(home, { app });
    fs.mkdirSync(d.state, { recursive: true });
    fs.writeFileSync(path.join(d.state, 'successions.json'), JSON.stringify({ sessions: { [SMALL]: { predecessor: TRACKER, marker: 'structured', at: STOPPED, turned: true, offset: 1 } } }));
    assert.deepEqual(stuckPlan([stuck(TRACKER), row(SMALL)], d).map((r) => [r.resume, r.why]), [[false, `session ${SMALL.slice(0, 8)} took over its work`]]);
    assert.equal(await resumeStuck([stuck(TRACKER), row(SMALL)], d), 0);
    assert.equal(await resumeStuck([stuck(TRACKER)], d), 1);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a stuck session, a local wake and a wake to another Mac all give a slow session as long to load as a send does', () => {
  assert.equal(SEND_WAIT_MS, 600_000);
  assert.equal(RESUME_SEND_MS, SEND_WAIT_MS);
  assert.equal(WAKE_SEND_MS, SEND_WAIT_MS);
  assert.ok(REMOTE_TIMEOUT_MS > SEND_WAIT_MS, 'ssh outlasts the wait on the far side');
});

test('a resume is on record before it is sent, and a session that carried on during a slow one before it is left alone', async () => {
  const home = tmp();
  try {
    const stuck = [{ type: 'user.message', data: { content: 'Go.' } }];
    for (const id of [TRACKER, SMALL]) writeHistory(home, id, stuck, NOW - 300_000);
    const d = testDeps(home, { app: fakeApp() });
    const listed = [TRACKER, SMALL].map((id) => row(id, { state: 'idle', wasInterrupted: true, lastActivity: STOPPED }));
    const sent = [];
    const count = await resumeStuck(listed, d, NOW, { send: async (id) => {
      sent.push(id);
      const saved = JSON.parse(fs.readFileSync(path.join(d.state, 'stuck-resume.json'), 'utf8'));
      assert.equal(saved.resumed[id].ok, false);
      writeHistory(home, SMALL, [...stuck, { type: 'assistant.turn_start' }], NOW + 60_000);
      return { ok: true };
    } });
    assert.deepEqual([count, sent], [1, [TRACKER]]);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
