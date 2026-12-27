// resume(): the one resume message per session after a restart, the turn each must take, and the record the health watch
// follows. Runs against the pretend app's socket and temp histories; nothing touches a real app.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { MAX_HISTORY_BYTES, TAIL_BYTES, deps, exchange as realExchange, pickTargets, resume, resumeText, snapshot, stateDir } from '../src/index.mjs';
import { startFakeApp, writeHistory } from './fake-app.mjs';
import { realHomes } from './setup.mjs';

const A = 'aaaaaaaa-0000-4000-8000-000000000001', B = 'bbbbbbbb-0000-4000-8000-000000000002', C = 'cccccccc-0000-4000-8000-000000000003', BIG = 'eeeeeeee-0000-4000-8000-000000000005';
const ev = (type, data = {}, at = Date.now()) => [type, data, at];

// Fake deps: the real history and socket under a temp home; the waits are short so the tests are quick.
function world() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-resume-'));
  const state = path.join(home, 'state');
  const d = { ...deps({ copilotHome: home, state }), sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))) };
  return { home, state, d, cleanup: () => fs.rmSync(home, { recursive: true, force: true }) };
}

const FAST = { delivery: 3000, retry: 300, backoff: [0] };

test('pickTargets: what was working, what the restart interrupted, and what was named; an old crash flag is left alone', () => {
  const before = [{ id: A, state: 'busy', why: 'mid-turn' }, { id: B, state: 'idle', interrupted: true }, { id: C, state: 'idle' }];
  const after = [{ id: A, interrupted: true }, { id: B, interrupted: true }, { id: C, interrupted: true, title: 'c' }, { id: BIG, state: 'idle', oversize: MAX_HISTORY_BYTES + 1, why: 'its history is 501 MB, over the 500 MB resume cap' }];
  const t = pickTargets({ before, after, also: [BIG] });
  assert.deepEqual(t.map((x) => [x.id.slice(0, 1), x.known]), [['a', true], ['c', true], ['e', true]]);
  assert.equal(t[2].oversize, MAX_HISTORY_BYTES + 1, 'an over-cap history is carried with its size and reason');
  assert.match(t[2].sizeWhy, /500 MB resume cap/);
  assert.equal(t[0].oversize, null);
  assert.deepEqual(pickTargets({ before, after: [], also: ['dddddddd'] }).map((x) => [x.id.slice(0, 1), x.known]), [['a', false], ['d', false]]);
});

test('resumeText says when, why, the lanes it had said were running, and what to do', () => {
  const at = new Date(2026, 10, 14, 13, 5).getTime();
  assert.match(resumeText({ at, why: 'an app update' }), /^The app was restarted at 13:05 for an app update; resume where you left off\./);
  assert.match(resumeText({ at, why: null, lanes: { lanes: 3, minutes: 45 } }), /You had said 3 lanes were still running \(about 45 min from done\): the restart went ahead without waiting longer, so those lanes were stopped; restart them from their pushed state\.$/);
  assert.doesNotMatch(resumeText({ at, why: null }), /You had said/);
});

test('restart: a frozen running flag keeps the safe-point wait, but only unfinished work gets a resume prompt', async (t) => {
  const w = world();
  t.after(w.cleanup);
  const app = await startFakeApp(w.home, { turns: true });
  t.after(app.close);
  const startedAt = Date.now() - 1000;
  const mid = [ev('user.message', {}, startedAt - 5000), ev('assistant.turn_start', {}, startedAt - 4000)];
  const done = [...mid, ev('session.task_complete', {}, startedAt - 3000), ev('assistant.turn_end', {}, startedAt - 2000)];
  const ids = [A, B, C, BIG];
  w.d.sql = async () => ids.map((id) => ({ id, running: 1 }));
  writeHistory(w.home, A, done);
  writeHistory(w.home, B, mid);
  writeHistory(w.home, C, done);
  const earlier = [ev('tool.execution_complete', { result: 'x'.repeat(TAIL_BYTES) }, startedAt - 7000), ev('session.resume', { sessionId: BIG }, startedAt - 6000)];
  writeHistory(w.home, BIG, [...earlier, ...mid]);
  const before = await snapshot(w.d);
  assert.deepEqual(before.filter((s) => s.state === 'busy').map((s) => s.id), ids, 'the planned restart still waits for all four');

  // One more prompt landed and another session finished while the restart was waiting.
  writeHistory(w.home, C, [...done, ev('user.message', {}, startedAt - 500)]);
  writeHistory(w.home, BIG, [...earlier, ...mid, ev('assistant.message', { content: 'Done.' }, startedAt - 900), ev('assistant.turn_end', {}, startedAt - 500)]);
  w.d.sql = async () => ids.map((id) => ({ id, running: 0, interrupted: id !== A }));
  const targets = pickTargets({ before, after: await snapshot(w.d) });
  const log = [];
  const results = await resume(w.d, { targets, startedAt, restartedAt: startedAt, t: FAST, log: (line) => log.push(line) });
  assert.deepEqual(app.received.map((m) => m.session_id).sort(), [B, C], 'only the interrupted turn and the unstarted prompt get one message each');
  assert.deepEqual(results.map((r) => [r.id, r.outcome]), [[B, 'resumed'], [C, 'resumed']]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(w.state, 'resume-last.json'))).resumed, [B, C]);
  for (const id of [A, BIG]) assert.ok(log.some((line) => line.includes(id.slice(0, 8)) && /finished/.test(line)), log.join('\n'));
  assert.doesNotMatch(log.join('\n'), /NOT RESUMED/);
});

test('restart: incomplete history, outstanding work and explicit requests still get one resume each', async (t) => {
  const w = world();
  t.after(w.cleanup);
  const app = await startFakeApp(w.home, { turns: true });
  t.after(app.close);
  const at = Date.now() - 5000;
  const event = (type, data) => ev(type, data, at);
  const start = event('assistant.turn_start'), end = event('assistant.turn_end');
  const done = [start, event('session.task_complete'), end];
  const cases = {
    missing: null,
    orphan: [end],
    unanswered: [...done, event('user.message'), start, end],
    tool: [start, event('assistant.message', { toolRequests: [{ name: 'bash' }] }), end],
    external: [...done, event('external_tool.requested', { toolCallId: 'later' })],
    pending: [event('external_tool.requested', { toolCallId: 'open' }), ...done],
    mismatch: [event('session.resume', { sessionId: 'other' }), ...done],
    background: [event('subagent.started', { executionMode: 'background', toolCallId: 'job' }), ...done],
    clipped: [event('tool.execution_complete', { result: 'x'.repeat(TAIL_BYTES) }), ...done],
    partial: done,
    named: done,
    deferred: done,
    late: done,
  };
  w.d.sql = async () => Object.keys(cases).map((id) => ({ id, running: 1 }));
  for (const [id, events] of Object.entries(cases)) if (events) writeHistory(w.home, id, events);
  fs.appendFileSync(w.d.historyPath('partial'), '{"type":"user.message"');
  const before = await snapshot(w.d);
  const targets = pickTargets({ before, after: await snapshot(w.d), also: ['named'] });
  const startedAt = at + 1000;
  writeHistory(w.home, 'late', [...done, ev('user.message', {}, startedAt + 500)]);
  await resume(w.d, { targets, startedAt, restartedAt: startedAt, lanes: new Map([['deferred', { lanes: 2 }]]), t: FAST });
  assert.deepEqual(app.received.map((m) => m.session_id).sort(), Object.keys(cases).sort());
});

async function recover(t, histories, startedAt = Date.now()) {
  const w = world();
  t.after(w.cleanup);
  const app = await startFakeApp(w.home, { turns: true });
  t.after(app.close);
  w.d.sql = async () => Object.keys(histories).map((id) => ({ id, running: 1 }));
  for (const [id, events] of Object.entries(histories)) writeHistory(w.home, id, events);
  const targets = pickTargets({ before: await snapshot(w.d), after: await snapshot(w.d) });
  const results = await resume(w.d, { targets, startedAt, restartedAt: startedAt, t: FAST });
  return { sent: app.received.map((m) => m.session_id).sort(), results };
}

test('restart: the earlier run closing after a queued prompt does not answer it', async (t) => {
  const prompt = ev('user.message', { interactionId: 'next' });
  const answer = (interactionId) => [ev('assistant.turn_start', { interactionId }), ev('assistant.message', { interactionId, content: 'Done.' }), ev('assistant.turn_end')];
  const queued = [prompt, ...answer('earlier')];
  const { sent } = await recover(t, { queued, answered: [...queued, ...answer('next')] });
  assert.deepEqual(sent, ['queued']);
});

test('restart: shutdown after the final answer is not another turn', async (t) => {
  const start = ev('assistant.turn_start'), shutdown = ev('session.shutdown');
  const done = [start, ev('assistant.message', { content: 'Done.' }), ev('assistant.turn_end')];
  const { sent } = await recover(t, { finished: [...done, shutdown], interrupted: [...done, start, shutdown] });
  assert.deepEqual(sent, ['interrupted']);
});

test('restart: only a turn following the latest post-restart prompt counts, even in the same millisecond', async (t) => {
  const at = Date.now() - 1000;
  const prompt = ev('user.message', {}, at), start = ev('assistant.turn_start', {}, at);
  const first = [prompt, start, ev('assistant.message', { content: 'Done.' }, at), ev('assistant.turn_end', {}, at)];
  const { sent, results } = await recover(t, { later: [...first, ev('user.message', {}, at + 1)], tied: [...first, prompt], continued: [...first, prompt, start] }, at - 500);
  assert.deepEqual(sent, ['later', 'tied']);
  assert.deepEqual(results.map((r) => r.outcome), ['resumed', 'resumed', 'already continued']);
});

test('restart: read_bash can confirm the last shell finished before the final answer', async (t) => {
  const shell = [
    ev('tool.execution_start', { toolName: 'bash', toolCallId: 'start', arguments: { mode: 'async', shellId: '7' } }),
    ev('tool.execution_complete', { toolCallId: 'start', result: 'shellId: 7' }),
    ev('tool.execution_start', { toolName: 'read_bash', toolCallId: 'read', arguments: { shellId: '7' } }),
  ];
  const closed = (result) => [...shell, ev('tool.execution_complete', { toolCallId: 'read', result: { content: result } }),
    ev('assistant.turn_start'), ev('session.task_complete'), ev('assistant.turn_end')];
  const { sent } = await recover(t, {
    finished: closed('<shellId: 7 completed with exit code 0>'),
    failed: closed('dependency not found\n<shellId: 7 completed with exit code 1>'),
    waiting: closed('still running'),
    retrying: closed('dependency not found; retrying'),
    stopped: closed('one step stopped; trying again'),
    other: closed('<shellId: 8 completed with exit code 0>'),
    quoted: closed('<shellId: 7 completed with exit code 0>\nstill running'),
  });
  assert.deepEqual(sent, ['other', 'quoted', 'retrying', 'stopped', 'waiting']);
});

test('resume: a session that takes a turn is resumed, and the record the health watch follows is written', async () => {
  const w = world();
  const app = await startFakeApp(w.home, { turns: true });
  try {
    const startedAt = Date.now() - 1000;
    writeHistory(w.home, A, [ev('user.message', {}, startedAt - 5000), ev('assistant.turn_start', {}, startedAt - 4000)]);
    const targets = pickTargets({ before: [{ id: A, state: 'busy', why: 'mid-turn' }], after: [{ id: A, title: 'busy a', state: 'idle' }] });
    const restartedAt = Date.now();
    const results = await resume(w.d, { targets, startedAt, restartedAt, why: 'an app update', t: FAST });
    assert.equal(results.length, 1);
    assert.equal(results[0].outcome, 'resumed');
    assert.equal(results[0].tries, 1);
    assert.equal(results[0].title, 'busy a');
    assert.equal(app.received.length, 1);
    assert.match(app.received[0].prompt, /^The app was restarted at \d\d:\d\d for an app update; resume where you left off\./);
    const rec = JSON.parse(fs.readFileSync(path.join(w.state, 'resume-last.json'), 'utf8'));
    assert.deepEqual(rec.resumed, [A]);
    assert.equal(rec.why, 'an app update');
    assert.equal(rec.since, new Date(restartedAt).toISOString());
    assert.equal(rec.results[0].outcome, 'resumed');
  } finally {
    await app.close();
    w.cleanup();
  }
});

test('resume: a session something already continued is not messaged twice, and one a resumer messaged that never took a turn still gets ours', async () => {
  const w = world();
  const app = await startFakeApp(w.home, { turns: true });
  try {
    const startedAt = Date.now() - 10000;
    const targets = [{ id: A, why: 'was working', known: true, title: 'a', oversize: null, sizeWhy: null }, { id: B, why: 'was working', known: true, title: 'b', oversize: null, sizeWhy: null }];
    writeHistory(w.home, A, [ev('user.message', {}, startedAt + 5000), ev('assistant.turn_start', {}, startedAt + 5001)]);
    writeHistory(w.home, B, [ev('user.message', {}, startedAt + 5000)]);
    const results = await resume(w.d, { targets, startedAt, restartedAt: startedAt, t: { ...FAST, retry: 100 } });
    assert.deepEqual(results.map((r) => [r.id, r.outcome]), [[A, 'already continued'], [B, 'resumed']]);
    assert.deepEqual(app.received.map((m) => m.session_id), [B], 'only the session nobody answered gets a message');
    const rec = JSON.parse(fs.readFileSync(path.join(w.state, 'resume-last.json'), 'utf8'));
    assert.deepEqual(rec.resumed, [A, B], 'already continued counts as resumed for the health watch');
  } finally {
    await app.close();
    w.cleanup();
  }
});

test('resume: without deps.state, a test fixture\'s ids never reach the default state folder, and a real id goes to the (sandboxed) default', async () => {
  const w = world();
  const { state: _, ...noState } = w.d;
  const app = await startFakeApp(w.home, { turns: true });
  const record = path.join(stateDir(), 'resume-last.json');
  try {
    assert.ok(!realHomes.some((h) => record.startsWith(h + path.sep)), 'the default state folder is under the test home');
    const REAL = randomUUID();
    const startedAt = Date.now() - 10000;
    for (const id of [B, REAL]) writeHistory(w.home, id, [ev('user.message', {}, startedAt + 5000), ev('assistant.turn_start', {}, startedAt + 5001)]);
    const target = (id) => ({ id, why: 'was working', known: true, title: 'small', oversize: null, sizeWhy: null });
    const fixture = await resume(noState, {
      targets: [{ ...target(A), title: 'big', oversize: MAX_HISTORY_BYTES + 1, sizeWhy: 'its history is 500 MB, over the 500 MB resume cap' }, target(B)],
      startedAt: 0, restartedAt: 0, why: 'freeze', t: FAST, handoff: async () => ({ ok: true, successor_id: C }),
    });
    assert.deepEqual(fixture.map((r) => r.outcome), ['handed off', 'already continued']);
    assert.equal(fs.existsSync(record), false, 'fixture ids are not written where the real health watch would follow them');
    await resume(noState, { targets: [target(REAL)], startedAt, restartedAt: startedAt, t: FAST });
    assert.deepEqual(JSON.parse(fs.readFileSync(record, 'utf8')).resumed, [REAL]);
  } finally {
    await app.close();
    fs.rmSync(stateDir(), { recursive: true, force: true });
    w.cleanup();
  }
});

test('resume: an archived or unknown session is reported gone, not retried', async () => {
  const w = world();
  const app = await startFakeApp(w.home, { refuse: [A] });
  try {
    const targets = [{ id: A, why: 'was working', known: true, title: 'archived one', oversize: null, sizeWhy: null }, { id: C, why: 'named with --also', known: false, title: null, oversize: null, sizeWhy: null }];
    const results = await resume(w.d, { targets, startedAt: Date.now(), restartedAt: Date.now(), t: FAST });
    assert.match(results[0].outcome, /^gone: .*is archived$/);
    assert.equal(results[0].tries, undefined);
    assert.equal(results[1].outcome, 'gone: the app has no such live session (archived or deleted)');
    assert.deepEqual(app.received.map((m) => m.session_id), [A], 'the unknown one is never sent');
    assert.equal(fs.existsSync(path.join(w.state, 'resume-last.json')), false, 'nothing resumed, so no record');
  } finally {
    await app.close();
    w.cleanup();
  }
});

test('resume: a session that is delivered but never takes a turn is named with its reason after the tries', async () => {
  const w = world();
  const app = await startFakeApp(w.home, { turns: true, drop: [A] });
  try {
    const targets = [{ id: A, why: 'was working', known: true, title: 'silent', oversize: null, sizeWhy: null }];
    const log = [];
    const results = await resume(w.d, { targets, startedAt: Date.now(), restartedAt: Date.now(), t: { ...FAST, tries: 2 }, log: (l) => log.push(l) });
    assert.equal(results[0].outcome, 'NOT RESUMED after 2 tries (delivered but no new turn)');
    assert.equal(app.received.length, 2);
    assert.ok(log.some((l) => /^NOT RESUMED: 1 of 1 session\(s\): aaaaaaaa "silent": NOT RESUMED after 2 tries/.test(l)), log.join('\n'));
  } finally {
    await app.close();
    w.cleanup();
  }
});

test('resume: a history over the cap is logged and handed to heldBack, never sent', async () => {
  const w = world();
  const app = await startFakeApp(w.home, { turns: true });
  try {
    const held = [];
    w.d.heldBack = (list) => held.push(...list);
    const targets = pickTargets({ before: [], after: [{ id: BIG, title: 'big', state: 'idle', oversize: MAX_HISTORY_BYTES + 1, why: 'its history is 501 MB, over the 500 MB resume cap' }], also: [BIG] });
    const log = [];
    const results = await resume(w.d, { targets, startedAt: Date.now(), restartedAt: Date.now(), t: FAST, log: (l) => log.push(l) });
    assert.deepEqual(results, []);
    assert.equal(app.received.length, 0);
    assert.deepEqual(held, [{ id: BIG, title: 'big', bytes: MAX_HISTORY_BYTES + 1 }]);
    assert.match(log[0], /^eeeeeeee "big": NOT resumed: its history is 501 MB, over the 500 MB resume cap; it needs a hand-off to a fresh session$/);
  } finally {
    await app.close();
    w.cleanup();
  }
});

test('resume: sends go out concurrently up to a small limit, a failed send is retried after a pause, and a session that still fails is named with its reason', async () => {
  const ids = Array.from({ length: 6 }, (_, i) => `1000000${i}-0000-4000-8000-00000000000${i}`);
  const [FLAKY, DEAD] = [ids[1], ids[2]];
  const w = world();
  const app = await startFakeApp(w.home, { turns: true });
  try {
    const targets = pickTargets({ before: ids.map((id) => ({ id, state: 'busy', why: 'mid-turn' })), after: ids.map((id, i) => ({ id, title: `s${i}`, state: 'idle' })) });
    let live = 0, peak = 0;
    const failures = new Map([[FLAKY, 1], [DEAD, 99]]);
    const sleeps = [];
    const exchange = w.d.exchange;
    // A port nobody listens on: the socket never opens, so nothing was written.
    const closedHome = path.join(w.home, 'closed');
    fs.mkdirSync(path.join(closedHome, 'run'), { recursive: true });
    fs.writeFileSync(path.join(closedHome, 'run', 'ws.port'), '1');
    fs.writeFileSync(path.join(closedHome, 'run', 'ws.token'), 'tok');
    w.d.sleep = async (ms) => { sleeps.push(ms); await new Promise((r) => setTimeout(r, 1)); };
    w.d.exchange = async (messages, o) => {
      const id = messages[0]?.session_id;
      if (id && /restarted at/.test(messages[0].prompt) && failures.get(id) > 0) { failures.set(id, failures.get(id) - 1); return realExchange(closedHome, messages, o); }
      if (!/restarted at/.test(messages[0]?.prompt || '')) return exchange(messages, o);
      live++; peak = Math.max(peak, live);
      await new Promise((r) => setTimeout(r, 40));
      try { return await exchange(messages, o); } finally { live--; }
    };
    const log = [];
    const results = await resume(w.d, { targets, startedAt: Date.now(), restartedAt: Date.now(), t: { ...FAST, concurrency: 3, tries: 3, backoff: [111, 222] }, log: (l) => log.push(l) });
    assert.ok(peak > 1 && peak <= 3, `peak in flight ${peak}`);
    assert.equal(results.find((x) => x.id === FLAKY).tries, 2);
    assert.ok(sleeps.includes(111) && sleeps.includes(222), `backoff between tries: ${sleeps}`);
    assert.match(results.find((x) => x.id === DEAD).outcome, /^NOT RESUMED after 3 tries \(socket_error: the app's socket refused or dropped the connection\)/);
    assert.ok(log.some((l) => /^NOT RESUMED: 1 of 6 session\(s\): 10000002 "s2": NOT RESUMED after 3 tries \(socket_error/.test(l)), log.join('\n'));
  } finally {
    await app.close();
    w.cleanup();
  }
});

test('restart: a message the app never confirms is not sent again; a turn that follows it still counts', async (t) => {
  const closed = { type: 'socket_error', message: 'the app closed the socket before confirming the request; delivery may have started' };
  for (const [turned, reply] of [[false], [true], [false, closed], [false, { type: 'session_message_delivery_unknown' }],
    [false, { type: 'socket_error' }],
    [false, { type: 'session_dispatch_state', dispatch_may_have_started: true }],
    [false, { type: 'error', code: 'history_preserved', message: 'could not resume the session' }],
    [false, { type: 'error', error: { code: 'history_preserved', message: 'could not resume the session' } }],
    [false, { type: 'error', message: 'timed out waiting for runtime' }]]) {
    const w = world();
    t.after(w.cleanup);
    let now = Date.parse('2026-12-01T12:00:00Z');
    const startedAt = now;
    writeHistory(w.home, A, [ev('user.message', {}, now - 5000), ev('assistant.turn_start', {}, now - 4000)]);
    let sends = 0;
    const d = { ...w.d, now: () => now, sleep: async (ms) => { now += ms; }, exchange: async (frames, options) => {
      if (frames[0].type !== 'send_message') return [];
      sends += 1;
      assert.equal(options.waitMs, 600_000, 'a session that is slow to load gets the time it needs');
      now += options.waitMs;
      if (turned) writeHistory(w.home, A, [ev('user.message', {}, now), ev('assistant.turn_start', {}, now + 1)]);
      return reply ? [{ ...reply, request_id: frames[0].request_id }] : [];
    } };
    const [r] = await resume(d, { targets: [{ id: A, known: true, title: 'a' }], startedAt, restartedAt: startedAt });
    assert.equal(sends, 1);
    if (turned) assert.equal(r.outcome, 'resumed');
    else assert.match(r.outcome, /^NOT RESUMED \(the app did not confirm the message, so whether it arrived is unknown; not sent again\)$/);
  }
});
