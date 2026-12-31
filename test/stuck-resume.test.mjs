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
import { renderWatch, watchStatus } from '../src/health-watch.mjs';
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

test('a resume is on record before it is sent, and a session that carried on while it waited its turn is left alone', async (t) => {
  const home = tmp();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cut = [{ type: 'user.message', data: { content: 'Go.' } }];
  const ids = [1, 2, 3, 4, 5].map((n) => `${n}`.repeat(8) + TRACKER.slice(8)), last = ids[4];
  for (const id of ids) writeHistory(home, id, cut, NOW - 300_000);
  const d = testDeps(home, { app: fakeApp() });
  const sent = [];
  const count = await resumeStuck(ids.map((id) => row(id, { state: 'idle', wasInterrupted: true, lastActivity: STOPPED })), d, NOW, { send: async (id) => {
    sent.push(id);
    const saved = JSON.parse(fs.readFileSync(path.join(d.state, 'stuck-resume.json'), 'utf8'));
    assert.equal(saved.resumed[id].ok, false);
    writeHistory(home, last, [...cut, { type: 'assistant.turn_start' }], NOW + 60_000);
    return { ok: true };
  } });
  assert.deepEqual([count, sent], [4, ids.slice(0, 4)]);
});

test('a session that will not wake does not hold up the others', { timeout: 20_000 }, async (t) => {
  const home = tmp();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const ids = [1, 2, 3, 4, 5, 6].map((n) => `${n}`.repeat(8) + TRACKER.slice(8)), others = ids.slice(1);
  const d = testDeps(home, { app: fakeApp() });
  let giveUp;
  const sent = [];
  // The first send only settles once every other session has been sent its message.
  const count = await resumeStuck(ids.map((id) => stuck(id)), d, NOW, { send: (id) => {
    if (id === ids[0]) return new Promise((resolve) => { giveUp = () => resolve({ ok: false, reply: 'no reply', error: null }); });
    sent.push(id);
    if (sent.length === others.length) giveUp();
    return Promise.resolve({ ok: true });
  } });
  assert.deepEqual([count, sent], [5, others]);
  const { resumed } = recorded(d);
  assert.deepEqual(ids.map((id) => resumed[id].delivery), ['unknown', ...others.map(() => 'accepted')]);
});

// 2026-12-27: the app was killed, the one resume message to a session failed, and the session stayed stopped until another
// agent happened to message it.
const MIN = 60_000;
const CUT = [{ type: 'user.message', data: { content: 'Go.' }, at: NOW - 30 * MIN }, { type: 'assistant.turn_start', at: NOW - 30 * MIN }];
const crashed = (id, over = {}) => row(id, { name: 'Long task', state: 'idle', wasInterrupted: true, lastActivity: STOPPED, ...over });
function afterCrash(t, answers) {
  const home = tmp();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  writeHistory(home, TRACKER, CUT);
  const told = [], sent = [];
  const d = { ...testDeps(home, { app: fakeApp() }), tell: async (text) => { told.push(text); return { ok: true }; } };
  let clock = NOW;
  const pass = (minutes, listed = [crashed(TRACKER)]) => resumeStuck(listed, d, (clock = NOW + minutes * MIN), { send: async (id) => { sent.push(id); return answers.shift() ?? { ok: true }; } });
  const status = (at = clock) => watchStatus(d.state, { now: at, signinCfg: { enabled: false } });
  return { home, d, told, sent, pass, status };
}
const FAILURES = {
  'was never written': { ok: false, reply: 'socket_error', notSent: true, error: 'socket_error' },
  'was refused': { ok: false, reply: 'error', error: 'inactive' },
  'has an unknown delivery': { ok: false, reply: 'no reply', error: null },
};

for (const [what, failure] of Object.entries(FAILURES)) {
  // A message that may still be on its way gets the whole send time to arrive (#1482).
  const wait = failure === FAILURES['has an unknown delivery'] ? 11 : 5;
  test(`a resume that ${what} is sent again by a later pass, after ${wait} minutes`, async (t) => {
    const w = afterCrash(t, [failure]);
    assert.equal(await w.pass(0), 0);
    assert.equal(await w.pass(wait - 1), 0);
    assert.equal(w.sent.length, 1, 'not before the wait is over');
    // The failed try may have loaded the session, which clears the app's banner.
    assert.equal(await w.pass(wait, [crashed(TRACKER, { wasInterrupted: false })]), 1);
    assert.equal(w.sent.length, 2);
    assert.deepEqual(w.told, []);
  });
}

test('a session that took a turn after a resume of unknown delivery is not messaged again, even from an old listing', async (t) => {
  const w = afterCrash(t, [FAILURES['has an unknown delivery']]);
  await w.pass(0);
  writeHistory(w.home, TRACKER, [...CUT, { type: 'user.message', at: NOW + MIN }, { type: 'assistant.turn_start', at: NOW + MIN }]);
  assert.equal(await w.pass(30), 0);
  assert.equal(w.sent.length, 1);
  assert.equal(w.status().stuck, undefined);
});

test('a resume of unknown delivery that arrives late is not repeated while its turn is starting', async (t) => {
  const w = afterCrash(t, [FAILURES['has an unknown delivery']]);
  await w.pass(0);
  const late = { type: 'user.message', data: { content: 'Carry on.' }, at: NOW + 6 * MIN };
  writeHistory(w.home, TRACKER, [...CUT, late]);
  await w.pass(6, [crashed(TRACKER, { lastActivity: iso(late.at) })]);
  assert.equal(w.sent.length, 1);
});

test('a message that arrived and started no turn counts toward the same stop, so the tries stay bounded', async (t) => {
  const w = afterCrash(t, []);
  await w.pass(0);
  writeHistory(w.home, TRACKER, [...CUT, { type: 'user.message', data: { content: 'Carry on.' }, at: NOW + MIN }]);
  const again = [crashed(TRACKER, { lastActivity: iso(NOW + MIN) })];
  assert.equal(await w.pass(2, again), 0, 'it gets the wait to start its turn');
  assert.equal(await w.pass(5, again), 1);
  assert.equal(recorded(w.d).resumed[TRACKER].tries, 2);
});

test('a session still stopped after the last try shows in the watch status and the plan, and the agent is told once', async (t) => {
  const refused = FAILURES['was refused'];
  const w = afterCrash(t, [refused, refused, refused]);
  for (const at of [0, 5, 10, 11, 12, 60]) await w.pass(at);
  assert.equal(w.sent.length, 3);
  assert.deepEqual(w.status().stuck.sessions, [{ id: TRACKER, name: 'Long task', why: 'it is still stopped after 3 resume messages (the last: inactive)', since: STOPPED, fix: `shepherd send ${TRACKER} --message "Carry on where you left off."` }]);
  assert.equal(w.status(NOW + 3 * 60 * MIN).stuck, undefined, 'a list no pass has checked for an hour is not shown');
  assert.match(renderWatch(w.status()), /1 session\(s\) STILL STOPPED[^\n]*\n {2}aaaaaaaa Long task: it is still stopped after 3[^\n]*\n {4}fix: shepherd send /);
  assert.equal(stuckPlan([crashed(TRACKER)], w.d, NOW + 60 * MIN)[0].needs_somebody, true);
  assert.equal(w.told.length, 1);
  assert.match(w.told[0], /"Long task" \(aaaaaaaa\): it is still stopped/);
  await w.pass(26 * 60, [crashed(TRACKER, { wasInterrupted: false })]);
  assert.equal(w.status().stuck.sessions.length, 1, 'a day of silence does not make it quiet');
  await w.pass(27 * 60, [crashed(TRACKER, { isRunning: true, state: 'working' })]);
  assert.equal(w.status().stuck, undefined, 'it clears once the session runs');
});

test('a message the app took is not repeated, and a session that never started a turn on it is reported', async (t) => {
  const w = afterCrash(t, []);
  for (const at of [0, 4]) await w.pass(at);
  assert.equal(w.status().stuck, undefined);
  await w.pass(5);
  assert.equal(w.sent.length, 1);
  assert.match(w.status().stuck.sessions[0].why, /took its resume message, but no turn started/);
});

test('a session left alone for its size is reported with a hand-off as its fix, and its notice is left to the size watch', async (t) => {
  const w = afterCrash(t, []);
  sparseHistory(w.home, GIANT, 501 * 1024 * 1024);
  await w.pass(0, [stuck(GIANT)]);
  const [left] = w.status().stuck.sessions;
  assert.equal(left.why, 'its history is over 500 MB');
  assert.match(left.fix, new RegExp(`Succeeds: ${GIANT}`));
  assert.deepEqual([w.told, w.sent], [[], []]);
});

test('a notice the agent did not get is tried again after half an hour, not every pass', async (t) => {
  const refused = FAILURES['was refused'];
  const w = afterCrash(t, [refused, refused, refused]);
  let calls = 0;
  w.d.tell = async () => { calls += 1; return { ok: calls > 1 }; };
  for (const at of [0, 5, 10, 11, 12, 20]) await w.pass(at);
  assert.equal(calls, 1);
  for (const at of [41, 42, 80]) await w.pass(at);
  assert.equal(calls, 2);
});

test('a reported session that works again and ends its turn is not called stopped, though the app\'s banner is gone', async (t) => {
  const refused = FAILURES['was refused'];
  const w = afterCrash(t, [refused, refused, refused]);
  for (const at of [0, 5, 10, 11]) await w.pass(at);
  assert.equal(w.status().stuck.sessions.length, 1);
  // It woke, left a shell running and ended its turn, all between two passes.
  const shell = { toolCallId: 'c1', toolName: 'bash', arguments: { mode: 'async', command: 'sleep 900' } };
  writeHistory(w.home, TRACKER, [...CUT, { type: 'user.message', data: { content: 'Go on.' }, at: NOW + 12 * MIN }, { type: 'assistant.turn_start', at: NOW + 12 * MIN },
    { type: 'tool.execution_start', data: shell, at: NOW + 12 * MIN }, { type: 'assistant.turn_end', at: NOW + 13 * MIN }]);
  await w.pass(14, [crashed(TRACKER, { wasInterrupted: false, lastActivity: iso(NOW + 13 * MIN) })]);
  assert.equal(w.sent.length, 3);
  assert.equal(w.status().stuck, undefined);
});

test('loading a session that only closes its cut-off turn is not a new stop', async (t) => {
  const w = afterCrash(t, [FAILURES['has an unknown delivery']]);
  await w.pass(0);
  writeHistory(w.home, TRACKER, [...CUT, { type: 'abort', data: { reason: 'system' }, at: NOW + MIN }]);
  const again = [stuck(TRACKER, { lastActivity: iso(NOW + MIN) })];
  assert.equal(await w.pass(2, again), 0);
  assert.equal(await w.pass(11, again), 1);
  assert.equal(recorded(w.d).resumed[TRACKER].tries, 2);
});

test('a try that fails just before a session has been idle a day is still followed up', async (t) => {
  const w = afterCrash(t, [FAILURES['was refused']]);
  const listed = [crashed(TRACKER, { lastActivity: iso(NOW - 24 * 60 * MIN + MIN) })];
  await w.pass(0, listed);
  assert.equal(await w.pass(5, listed), 1);
});

test('while one send hangs, a later pass resumes a session that stopped since and leaves the hung one alone', { timeout: 20_000 }, async (t) => {
  const home = tmp();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const d = testDeps(home, { app: fakeApp() });
  const sent = [];
  let giveUp;
  const first = resumeStuck([stuck(TRACKER)], d, NOW, { send: (id) => { sent.push(id); return new Promise((resolve) => { giveUp = () => resolve({ ok: false, reply: 'no reply' }); }); } });
  const both = [stuck(TRACKER), stuck(SMALL)];
  const send = async (id) => { sent.push(id); return { ok: true }; };
  assert.equal(await resumeStuck(both, d, NOW + 6 * MIN, { send }), 1);
  assert.deepEqual(sent, [TRACKER, SMALL]);
  assert.equal(stuckPlan(both, d, NOW + 7 * MIN)[0].why, 'its resume message is on its way');
  giveUp();
  await first;
  const { resumed } = recorded(d);
  assert.deepEqual([resumed[TRACKER].delivery, resumed[SMALL].delivery], ['unknown', 'accepted'], 'neither pass overwrites the other');
  // A Shepherd that died mid-send leaves the mark behind; it lapses.
  resumed[TRACKER].delivery = 'sending';
  fs.writeFileSync(path.join(d.state, 'stuck-resume.json'), JSON.stringify({ resumed }));
  assert.equal(await resumeStuck([stuck(TRACKER)], d, NOW + 12 * MIN, { send }), 1);
});

test('overlapping passes share four places, and a queued session is judged again from the newer listing', { timeout: 20_000 }, async (t) => {
  const home = tmp();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const ids = [1, 2, 3, 4, 5, 6].map((n) => `${n}`.repeat(8) + TRACKER.slice(8));
  const d = testDeps(home, { app: fakeApp() });
  const sent = [], out = new Map();
  const send = (id) => { sent.push(id); return new Promise((resolve) => out.set(id, () => resolve({ ok: true }))); };
  const listing = ids.map((id) => stuck(id));
  const first = resumeStuck(listing, d, NOW, { send });
  await resumeStuck(listing, d, NOW + MIN, { send });
  assert.deepEqual(sent, ids.slice(0, 4), 'no place is free');
  out.get(ids[0])();
  out.get(ids[1])();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(sent, ids.slice(0, 4), 'the older pass starts nothing from its old listing');
  // The fifth is running by now, so only the sixth is sent.
  const next = resumeStuck(listing.map((r) => (r.id === ids[4] ? { ...r, isRunning: true } : r)), d, NOW + 2 * MIN, { send });
  assert.deepEqual(sent.slice(4), [ids[5]]);
  for (const id of [ids[2], ids[3], ids[5]]) out.get(id)();
  await Promise.all([first, next]);
});

test('a load that starts no turn neither repeats the notice nor drops a session from the list, even a day later', async (t) => {
  const refused = FAILURES['was refused'];
  const w = afterCrash(t, Array(9).fill(refused));
  const load = (minutes) => {
    writeHistory(w.home, TRACKER, [...CUT, { type: 'session.resume', at: NOW + minutes * MIN }]);
    return [crashed(TRACKER, { wasInterrupted: false, lastActivity: iso(NOW + minutes * MIN) })];
  };
  for (const at of [0, 5, 10, 11]) await w.pass(at);
  await w.pass(20, load(19));
  assert.equal(w.told.length, 1);
  assert.equal(w.status().stuck.sessions.length, 1);
  const late = load(26 * 60);
  assert.equal(stuckPlan(late, w.d, NOW + 26 * 60 * MIN).length, 1);
});
