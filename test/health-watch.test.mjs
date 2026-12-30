// The six-hour health watch: which resumed sessions are healthy, asked again once, reported once when still broken; the
// roster it follows; and the agent notice. Fakes only: the pretend app's socket, temp folders, and a fake ouro.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deps } from '../src/index.mjs';
import { WHY, counts, diagnose, erroredSince, healthDeps, importRoster, pass, readWatch, renderWatch, tellAgent, watchStatus } from '../src/health-watch.mjs';
import { morning, queue } from '../src/signin.mjs';
import { startFakeApp, writeHistory } from './fake-app.mjs';

const A = 'aaaaaaaa-0000-4000-8000-000000000001', B = 'bbbbbbbb-0000-4000-8000-000000000002', C = 'cccccccc-0000-4000-8000-000000000003', D = 'dddddddd-0000-4000-8000-000000000004', E = 'eeeeeeee-0000-4000-8000-000000000005';
const ev = (type, data = {}, at = Date.now()) => [type, data, at];
const MIN = 60000;

test('erroredSince and diagnose: no turn, an error after the last turn, stuck busy and healthy are told apart', () => {
  const since = Date.parse('2026-11-15T12:00:00Z');
  const at = (m) => since + m * MIN;
  const line = (type, data = {}, t = 0) => JSON.stringify({ type, data, timestamp: new Date(t).toISOString() });
  const turn = line('assistant.turn_start', {}, at(2));
  const err = line('session.error', { message: 'rate limited' }, at(3));
  const base = { since, now: at(30), mtime: at(29), row: { interrupted: 0 }, working: false };
  assert.equal(erroredSince([turn, err], since).message, 'rate limited');
  assert.equal(erroredSince([err, line('assistant.turn_start', {}, at(4))], since), null, 'a turn after the error is a retry');
  assert.equal(diagnose({ ...base, lines: [turn] }), null);
  assert.equal(diagnose({ ...base, lines: [turn, err] }).kind, 'erroring');
  assert.equal(diagnose({ ...base, lines: [] }).kind, 'silent');
  assert.match(diagnose({ ...base, lines: [], row: { interrupted: 1 } }).why, /still flags it interrupted/);
  assert.equal(diagnose({ ...base, now: at(3), lines: [] }).kind, 'waiting', 'a session has 5 minutes to take a turn');
  assert.equal(diagnose({ ...base, now: at(200), mtime: at(60), working: true, lines: [turn] }).kind, 'stuck');
  assert.equal(diagnose({ ...base, now: at(200), mtime: at(190), working: true, lines: [turn] }), null, 'busy with recent steps is working');
  assert.equal(diagnose({ ...base, row: null, lines: [] }).kind, 'gone');
});

const watcher = (command) => [
  ev('assistant.turn_start'),
  ev('tool.execution_start', { toolCallId: 't', toolName: 'bash', arguments: { mode: 'async', description: 'watch build', command } }),
  ev('tool.execution_complete', { toolCallId: 't', result: 'shellId: 7' }),
  ev('assistant.message', { toolRequests: [] }),
  ev('assistant.turn_end'),
];
const command = 'while true; do\n  check-build --queue release-123\n  sleep 240\ndone';
const live = ' PID COMMAND\n 123 bash -c while true; do check-build --queue release-123; sleep 240; done';
const dead = ' PID COMMAND\n 124 bash -c while true; do check-build --queue release-456; sleep 240; done';

const check = (events, ps, minutes = 120) => diagnose({
  since: 0, now: (minutes + 1) * MIN, mtime: MIN, row: {}, working: true, processes: () => ps,
  lines: events.map(([type, data]) => JSON.stringify({ type, data, timestamp: new Date(MIN) })),
});

test('diagnose names a live quiet shell even after two hours', () => {
  assert.deepEqual(check(watcher(command), live), { kind: 'waiting', why: 'waiting on shell "watch build"' });
});

test('diagnose recognizes a dead shell even before the history ages', () => {
  assert.deepEqual(check(watcher(command), dead, 1), { kind: 'stuck', why: 'waiting on shell "watch build", whose process is gone' });
});

test('diagnose keeps the 90-minute boundary mid-turn, even with an earlier watcher', () => {
  const mid = [...watcher(command), ev('assistant.turn_start')];
  assert.equal(check(mid, live, 90), null);
  assert.match(check(mid, live, 91).why, /no step.*91 min/);
});

test('diagnose recognizes a sync overrun without changing its mid-turn timeout', () => {
  const events = watcher(command);
  events[1][1].arguments.mode = 'sync';
  events[2][1].result = '<command with shellId: 7 is still running after 30 seconds.';
  assert.deepEqual(check(events, live), { kind: 'waiting', why: 'waiting on shell "watch build"' });
  assert.deepEqual(check(events, dead, 1), { kind: 'stuck', why: 'waiting on shell "watch build", whose process is gone' });
  assert.equal(check([...events, ev('assistant.turn_start')], live, 90), null);
});

test('diagnose falls back to history age for unmatchable commands, unavailable ps and background agents', () => {
  for (const [events, ps] of [
    [watcher('sleep 1'), dead], [watcher(command), null], [watcher(command), ''],
    [[ev('assistant.turn_start'), ev('subagent.started', { executionMode: 'background' }), ev('assistant.turn_end')], dead],
  ]) {
    assert.equal(check(events, ps, 1), null);
    assert.match(check(events, ps).why, /no step.*120 min/);
  }
});

function world() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-watch-'));
  const home = path.join(root, 'copilot');
  const state = path.join(root, 'state');
  fs.mkdirSync(home, { recursive: true });
  return { root, home, state, told: [], cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

// The watch's deps over a real history under a temp home, with the app's database faked by `rows`.
function watchDeps(w, rows) {
  const base = { ...deps({ copilotHome: w.home, state: w.state }), sleep: async () => {}, sql: async () => rows };
  const d = healthDeps({ home: w.root, base });
  d.tell = async (t) => { w.told.push(t); return { ok: true }; };
  return d;
}

const writeRoster = (w, o) => { fs.mkdirSync(w.state, { recursive: true }); fs.writeFileSync(path.join(w.state, 'resume-last.json'), JSON.stringify(o)); };

test('watch status leaves retired waiting-job evidence alone and keeps health and stuck diagnostics', () => {
  const w = world();
  const now = Date.parse('2026-12-29T08:00:00Z');
  try {
    const d = watchDeps(w, []);
    d.writeState({ roster: { since: now - MIN, until: new Date(now + 6 * 3600000).toISOString(), why: 'restart', sessions: {
      [A]: { title: 'resumed work', status: 'pending', problem: 'has not yet taken a turn' },
    } } });
    const file = path.join(w.state, 'job-watch.json');
    const saved = JSON.stringify({ checked: new Date(now).toISOString(), sessions: [
      { id: 'retired-job', source: 'cli', state: 'needs review', waits: [] },
    ], told: {} });
    fs.writeFileSync(file, saved);
    const modified = fs.statSync(file).mtimeMs;
    fs.writeFileSync(path.join(w.state, 'stuck-resume.json'), JSON.stringify({
      checked: new Date(now).toISOString(),
      left: [{ id: B, name: 'stopped work', why: 'no reply', since: new Date(now - MIN).toISOString() }],
    }));

    const status = watchStatus(w.state, { now });
    assert.equal(Object.hasOwn(status, 'jobs'), false);
    assert.equal(status.counts.pending, 1);
    const text = renderWatch(status, now);
    assert.match(text, /health watch: 1 session\(s\) resumed after restart/);
    assert.match(text, /pending aaaaaaaa resumed work: has not yet taken a turn/);
    assert.match(text, /stuck resume: 1 session\(s\) STILL STOPPED/);
    assert.match(text, /bbbbbbbb stopped work: no reply/);
    assert.doesNotMatch(text, /job watch:|retired-job/);
    assert.equal(fs.readFileSync(file, 'utf8'), saved);
    assert.equal(fs.statSync(file).mtimeMs, modified);
  } finally {
    w.cleanup();
  }
});

test('a live watcher clears a stale broken report without a resend or notice', async () => {
  const w = world();
  try {
    const d = watchDeps(w, [{ id: A, loc: 'local', running: 0 }]);
    writeHistory(w.home, A, watcher(command));
    d.now = () => Date.now() + 120 * MIN;
    d.processes = () => live;
    d.writeState({ roster: { since: Date.now() - MIN, until: new Date(d.now() + MIN), sessions: {
      [A]: { status: 'broken', problem: 'stuck', resent: new Date() },
    } } });
    const result = await pass({}, d);
    assert.equal(result.counts.broken, 0);
    assert.equal(result.counts.pending, 1);
    assert.equal(d.readState().roster.sessions[A].problem, 'waiting on shell "watch build"');
    assert.deepEqual(result.acts, []);
    assert.deepEqual(w.told, []);
  } finally {
    w.cleanup();
  }
});

test('importRoster: the newest resume record this watch has not followed; an empty one starts nothing', () => {
  const w = world();
  try {
    writeRoster(w, { at: '2026-11-15T20:09:28Z', why: null, since: '2026-11-15T20:09:00Z', resumed: [A, B], results: [{ id: A, title: 'a', outcome: 'resumed' }, { id: B, title: 'b', outcome: 'NOT RESUMED after 3 tries (socket_error)' }] });
    const r = importRoster(w.state, null);
    assert.equal(r.since, Date.parse('2026-11-15T20:09:00Z'));
    assert.equal(r.why, 'the app starting again');
    assert.deepEqual(r.sessions, [{ id: A, title: 'a', outcome: 'resumed' }, { id: B, title: 'b', outcome: 'NOT RESUMED after 3 tries (socket_error)' }]);
    assert.equal(importRoster(w.state, r), null, 'already followed');
    writeRoster(w, { at: '2026-11-15T20:19:00Z', why: null, since: '2026-11-15T20:19:00Z', resumed: [], results: [] });
    assert.equal(importRoster(w.state, r), null, 'an empty record starts nothing');
    writeRoster(w, { at: '2026-11-16T08:00:00Z', why: 'an app update', since: '2026-11-16T08:00:00Z', resumed: [C], results: [] });
    const n = importRoster(w.state, r);
    assert.equal(n.why, 'an app update');
    assert.deepEqual(n.sessions, [{ id: C, title: null, outcome: 'resumed' }]);
    assert.equal(importRoster(w.state, n), null, 'an older record never replaces a newer roster');
  } finally {
    w.cleanup();
  }
});

test('a silent session is asked again once, then reported by name once; healthy ones are never mentioned', async () => {
  const w = world();
  const since = Date.now() - 12 * MIN;
  const app = await startFakeApp(w.home, { turns: true, drop: [B] });
  try {
    writeHistory(w.home, A, [ev('user.message', {}, since + MIN), ev('assistant.turn_start', {}, since + 3 * MIN)]);
    writeHistory(w.home, C, [ev('user.message', {}, since + MIN), ev('assistant.turn_start', {}, since + 2 * MIN), ev('session.error', { message: 'model unavailable' }, since + 3 * MIN)]);
    writeHistory(w.home, D, [ev('user.message', {}, since + MIN), ev('assistant.turn_start', {}, since + 4 * MIN), ev('assistant.turn_end', {}, since + 5 * MIN)]);
    const rows = [A, B, C, D].map((id) => ({ id, title: { [A]: 'took its turn', [B]: 'never answers', [C]: 'errored out', [D]: 'finished long ago' }[id], running: 0, interrupted: 0, loc: 'local' }));
    writeRoster(w, { at: new Date(since + MIN).toISOString(), why: null, since: new Date(since).toISOString(), resumed: [A, B, C, D], results: rows.map((r) => ({ id: r.id, title: r.title, outcome: 'resumed' })) });
    const d = watchDeps(w, rows);
    const lines = [];
    const opts = { t: { deliver: 3000 } };
    const r1 = await pass(opts, d, (l) => lines.push(l));
    assert.deepEqual(counts(r1.roster), { ok: 2, pending: 0, 'asked-again': 2, broken: 0, gone: 0 });
    assert.deepEqual(app.received.map((m) => m.session_id).sort(), [B, C].sort(), 'only the two with a problem are asked again');
    assert.match(app.received[0].prompt, /^The app was restarted at \d\d:\d\d for the app starting again \(this is a second message/);
    assert.deepEqual(w.told, [], 'asking again is not reported');
    // The second message has had its ten minutes and B still has not taken a turn; C answered it.
    await new Promise((r) => setTimeout(r, 60));
    const st = d.readState();
    st.roster.sessions[B].resent = new Date(Date.now() - 11 * MIN).toISOString();
    st.roster.sessions[C].resent = new Date(Date.now() - 11 * MIN).toISOString();
    d.writeState(st);
    const r2 = await pass(opts, d, (l) => lines.push(l));
    assert.equal(r2.roster.sessions[C].status, 'ok', 'C answered the second message');
    assert.equal(r2.roster.sessions[B].status, 'broken');
    assert.equal(w.told.length, 1);
    assert.match(w.told[0], /1 of 4 resumed sessions stayed broken even after I sent the resume a second time: "never answers" \(bbbbbbbb\): silent: no turn since the app came back.*the other 3 are fine\./);
    assert.equal(app.received.length, 2, 'it asks once, not forever: B and C, once each');
    await pass(opts, d, (l) => lines.push(l));
    assert.equal(w.told.length, 1, 'told once');
    const text = renderWatch(readWatch(w.state));
    assert.match(text, /health watch: 4 session\(s\) resumed after the app starting again.*3 healthy, 0 waiting, 0 asked again, 1 BROKEN/);
    assert.match(text, /broken bbbbbbbb never answers: silent/);
    assert.ok(lines.some((l) => /aaaaaaaa .*healthy/.test(l)), 'a healthy session is noted in the log');
    assert.ok(!lines.some((l) => /(aaaaaaaa|dddddddd).*(broken|asked|resume once more)/.test(l)), 'healthy sessions are never called broken or asked again');
  } finally {
    await app.close();
    w.cleanup();
  }
});

test('a session busy with no step for 90 minutes is stuck; after the six hours the watch ends', async () => {
  const w = world();
  const since = Date.now() - 4 * 3600000;
  const file = writeHistory(w.home, E, [ev('user.message', {}, since + 1000), ev('assistant.turn_start', {}, since + 2000)]);
  const old = new Date(Date.now() - 3 * 3600000);
  fs.utimesSync(file, old, old);
  const app = await startFakeApp(w.home);
  try {
    writeRoster(w, { at: new Date(since).toISOString(), why: null, since: new Date(since).toISOString(), resumed: [E], results: [{ id: E, title: 'stuck one', outcome: 'resumed' }] });
    const d = watchDeps(w, [{ id: E, title: 'stuck one', running: 1, interrupted: 0, loc: 'local' }]);
    const r = await pass({ t: { deliver: 3000 } }, d);
    assert.match(r.roster.sessions[E].problem, /^stuck: busy, with no step in its history for 1\d\d min/);
    assert.equal(app.received.length, 1);
    const st = d.readState();
    st.roster.until = new Date(Date.now() - 1000).toISOString();
    d.writeState(st);
    assert.equal((await pass({ t: { deliver: 3000 } }, d)).action, 'finished');
    assert.equal(app.received.length, 1, 'nothing is sent after the six hours');
  } finally {
    await app.close();
    w.cleanup();
  }
});

test('while the app is away no session is asked again or called broken; when it is back, each still gets its second message', async () => {
  const w = world();
  const since = Date.now() - 30 * MIN;
  let app;
  try {
    writeHistory(w.home, A, [ev('user.message', {}, since + MIN)]);
    writeHistory(w.home, B, [ev('user.message', {}, since + MIN)]);
    writeRoster(w, { at: new Date(since).toISOString(), why: null, since: new Date(since).toISOString(), resumed: [A, B], results: [] });
    const d = watchDeps(w, [A, B].map((id) => ({ id, title: id, running: 0, interrupted: 0, loc: 'local' })));
    await pass({ t: { deliver: 3000 } }, d);
    const st = d.readState();
    st.roster.sessions[B].resent = new Date(Date.now() - 11 * MIN).toISOString(); // asked again before the app went away
    d.writeState(st);
    const away = await pass({ t: { deliver: 3000 } }, d);
    assert.deepEqual(Object.values(away.roster.sessions).map((s) => [s.status, s.problem]), [['pending', 'the app is not running'], ['pending', 'the app is not running']]);
    assert.equal(away.roster.sessions[A].resent, undefined);
    assert.deepEqual(w.told, []);
    app = await startFakeApp(w.home);
    const back = await pass({ t: { deliver: 3000 } }, d);
    assert.deepEqual(app.received.map((m) => m.session_id), [A]);
    assert.equal(back.roster.sessions[B].status, 'asked-again');
    assert.deepEqual(w.told, []);
  } finally {
    await app?.close();
    w.cleanup();
  }
});

test('a session that is gone from the app is dropped from the roster without a message', async () => {
  const w = world();
  try {
    writeRoster(w, { at: new Date().toISOString(), why: null, since: new Date().toISOString(), resumed: [A], results: [{ id: A, title: 'archived since', outcome: 'resumed' }] });
    const d = watchDeps(w, []);
    const r = await pass({}, d, () => {});
    assert.equal(r.roster.sessions[A].status, 'gone');
    assert.deepEqual(w.told, []);
  } finally {
    w.cleanup();
  }
});

test('tellAgent runs ouro msg with the reason and logs each attempt; without ouro it logs the failure and never throws', async () => {
  const w = world();
  const bin = path.join(w.root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'ouro'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${path.join(bin, 'argv.txt')}'\n`, { mode: 0o755 });
  try {
    const tell = tellAgent({ state: w.state, home: w.root, env: { ...process.env, PATH: bin } });
    assert.deepEqual(await tell('one line'), { ok: true, error: null });
    assert.deepEqual(fs.readFileSync(path.join(bin, 'argv.txt'), 'utf8').split('\n').slice(0, 6), ['msg', '--to', 'ouroboros', '--why', WHY, 'one line']);
    const none = tellAgent({ state: w.state, home: w.root, env: { ...process.env, PATH: path.join(w.root, 'empty') } });
    const r = await none('again');
    assert.equal(r.ok, false);
    assert.match(r.error, /the ouro CLI was not found/);
    const log = fs.readFileSync(path.join(w.state, 'told.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(log.map((x) => [x.text, x.ok]), [['one line', true], ['again', false]]);
  } finally {
    w.cleanup();
  }
});

test('with a personal agent in signin.json, tellAgent sends it the message over ouro a2a message instead', async () => {
  const w = world();
  const bin = path.join(w.root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const ouro = path.join(bin, 'ouro');
  fs.writeFileSync(ouro, `#!/bin/sh\nprintf '%s\\n' "$@" > '${path.join(bin, 'argv.txt')}'\necho '{"ok":true}'\n`, { mode: 0o755 });
  const card = 'http://127.0.0.1:18922/.well-known/agent-card.json';
  try {
    const tell = tellAgent({ state: w.state, home: w.root, env: { ...process.env, PATH: path.join(w.root, 'empty') }, personal: { card, ouro } });
    assert.deepEqual(await tell('stayed broken'), { ok: true, error: null });
    assert.deepEqual(fs.readFileSync(path.join(bin, 'argv.txt'), 'utf8').split('\n').slice(0, 9), ['a2a', 'message', '--to', card, '--text', 'stayed broken', '--json', '--why', WHY]);
    fs.writeFileSync(ouro, `#!/bin/sh\necho '{"ok":false,"reason":"not a friend"}'\n`, { mode: 0o755 });
    const r = await tell('again');
    assert.equal(r.ok, false);
    assert.match(r.error, /not a friend/);
    const cfgDir = path.join(w.root, '.config', 'shepherd');
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(path.join(cfgDir, 'signin.json'), JSON.stringify({ personal: { card, ouro: path.join(bin, 'ouro') } }));
    fs.writeFileSync(ouro, `#!/bin/sh\nprintf '%s\\n' "$@" > '${path.join(bin, 'argv2.txt')}'\n`, { mode: 0o755 });
    const env = { ...process.env, PATH: path.join(w.root, 'empty') };
    delete env.SHEPHERD_SIGNIN_CONFIG;
    assert.deepEqual(await tellAgent({ state: w.state, home: w.root, env })('from the config'), { ok: true, error: null });
    assert.deepEqual(fs.readFileSync(path.join(bin, 'argv2.txt'), 'utf8').split('\n').slice(0, 4), ['a2a', 'message', '--to', card]);
  } finally {
    w.cleanup();
  }
});

test('watchStatus turns broken 2 h past cfg.hour with failed morning sign-ins, adds to counts.broken, and clears after a send', async () => {
  const w = world();
  try {
    const cfg = { session: A, hour: 8, personal: null, work: [], housesitter: null };
    let clock = new Date(2026, 11, 12, 6, 0).getTime();
    const d = { state: w.state, now: () => clock };
    const ask = queue(d, { what: 'publish token', why: 'release blocked', resume: 'node release.mjs --resume', tool: 'release', evidence: { command: 'npm whoami', output: 'ENEEDAUTH: login required' } });

    // 08:05: send fails, still under 2 h -> not broken yet.
    clock = new Date(2026, 11, 12, 8, 5).getTime();
    await morning(d, cfg, async () => ({ ok: false, error: 'history_preserved' }));
    assert.deepEqual(watchStatus(w.state, { now: clock, signinCfg: cfg }), { watch: null, last_pass: null, counts: null });

    // 10:05 (> 2 h past hour=8): turns broken even with no health-watch roster, and stays read-only.
    clock = new Date(2026, 11, 12, 10, 5).getTime();
    await morning(d, cfg, async () => ({ ok: false, error: 'the app did not answer in time' }));
    const qFile = path.join(w.state, 'signin-queue.json');
    const beforeRead = fs.readFileSync(qFile, 'utf8');
    const st = watchStatus(w.state, { now: clock, signinCfg: cfg });
    assert.equal(fs.readFileSync(qFile, 'utf8'), beforeRead, 'watchStatus is read-only');
    assert.equal(st.counts.broken, 1);
    assert.equal(st.signin.broken, true);
    assert.deepEqual(st.signin.ids, [ask.id]);
    assert.equal(st.signin.lastError, 'the app did not answer in time');
    assert.equal(st.signin.undeliveredMinutes, 125);
    const text = renderWatch(st, clock);
    assert.match(text, /broken morning sign-ins: 1 item\(s\) undelivered for 2h5m/);
    assert.match(text, /last error: the app did not answer in time/);
    assert.match(text, /shepherd signin preview/);

    // With an existing health-watch roster that already has 1 broken session, counts.broken sums both.
    fs.writeFileSync(path.join(w.state, 'health-watch.json'), JSON.stringify({
      roster: { since: clock - 3600000, until: clock + 3600000, why: 'restart', sessions: { [A]: { title: 'ok one', status: 'ok' }, [B]: { title: 'bad one', status: 'broken', problem: 'silent' } } },
      last_pass: new Date(clock).toISOString(),
    }));
    const combined = watchStatus(w.state, { now: clock, signinCfg: cfg });
    assert.equal(combined.counts.ok, 1);
    assert.equal(combined.counts.broken, 2);
    assert.equal(combined.signin.broken, true);

    // Next successful send clears the broken sign-in state and restores counts.broken to the session count.
    clock = new Date(2026, 11, 12, 10, 10).getTime();
    assert.equal((await morning(d, cfg, async () => ({ ok: true }))).sent, true);
    const cleared = watchStatus(w.state, { now: clock, signinCfg: cfg });
    assert.equal(cleared.signin, undefined);
    assert.equal(cleared.counts.broken, 1);
    assert.doesNotMatch(renderWatch(cleared, clock), /broken morning sign-ins/);
  } finally {
    w.cleanup();
  }
});
