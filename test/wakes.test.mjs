// Wake runners, against fakes: the command's output is parsed, each wake goes to its session once the last one there has
// landed, replaces takes back the queued ones, and the state and config are read and written. No app and no real command
// is touched beyond a node one-liner.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UNANSWERED, UNANSWERED_KEEP_MS, WAKE_HOLD_MS, explicitStopReason, formatWakeDecision, parseWakeOutput, planWakes, readWakeDecisions, readWakeStates, recordWakeDecisions, resolveWakeTarget, runCommand, runDueWakes, runWakeRunner, runWakeRunners, runnerDeps, stoppedReason, unansweredWakes, wakeDelivered, wakeSender, wakeStatusLines, wakesConfig, withdrawQueued } from '../src/wakes.mjs';
import { resolveRoleSession, send as operateSend } from '../src/operate.mjs';
import { deps as realDeps, stateDir } from '../src/sessions.mjs';
import { heldExchange } from '../src/serve.mjs';
import { drainsDir, drainTargets } from '../src/store.mjs';
import { remoteFile } from '../src/remote-wakes.mjs';
import { startFakeApp } from './fake-app.mjs';
import { fakeApp, NOW, row, sessionHistory, sparseHistory, testDeps, writeHistory } from './fake-sidebar.mjs';

const SESSION = 'aaaaaaaa-0000-4000-8000-0000000000a1';
const OTHER = 'aaaaaaaa-0000-4000-8000-0000000000a2';
const RUNNER = { name: 'issues', command: ['/bin/poller', 'poll'], everySeconds: 300, delivery: 'immediate', session: SESSION };
const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), name));
const printed = (value) => ({ ok: true, stdout: JSON.stringify(value), error: null });

// A fake command line: `poll` prints what the test set, every other argv is a `done` report that lands in `reports`.
function world(output, send = async () => ({ ok: true, error: null })) {
  const w = {
    reports: [],
    sent: [],
    replaced: [],
    reportResult: { ok: true, stdout: '', error: null },
    output: printed(output),
    delivered: new Set(),
    run: async (argv) => {
      if (argv[1] === 'poll') return w.output;
      w.reports.push(argv);
      return w.reportResult;
    },
    send: async (session, message, _delivery, replaces) => {
      w.sent.push([session, message]);
      if (replaces) w.replaced.push([session, replaces]);
      return send(session, message);
    },
    deps: (now = NOW) => ({ run: w.run, send: w.send, delivered: (_s, message) => w.delivered.has(message), now }),
    go: (previous, now = NOW) => runWakeRunner(RUNNER, w.deps(now), previous),
  };
  return w;
}

test('the command output is read as wakes and status lines, cleaned and bounded, and a bad shape is refused', () => {
  const status = ['fine', 'bad\u0007line\nwith break', '', 4, 'x'.repeat(400), ...Array.from({ length: 30 }, (_, i) => `l${i}`)];
  const out = parseWakeOutput(JSON.stringify({ wakes: [{ message: 'm', session: 's', done: ['a', 'b'] }, { message: 'n' }], status }));
  assert.deepEqual(out.wakes, [{ message: 'm', session: 's', done: ['a', 'b'] }, { message: 'n' }]);
  assert.equal(out.status.length, 20);
  assert.deepEqual(out.status.slice(0, 2), ['fine', 'bad line with break']);
  assert.equal(out.status[2].length, 300);
  assert.deepEqual(parseWakeOutput(JSON.stringify({ wakes: [] })).status, []);
  for (const [stdout, message] of [
    ['not json', 'the command did not print JSON'],
    ['[]', 'no "wakes" array'],
    ['null', 'no "wakes" array'],
    ['{"wakes":"x"}', 'no "wakes" array'],
    ['{"wakes":[null]}', 'wakes[0] has no message'],
    ['{"wakes":[{"message":" "}]}', 'wakes[0] has no message'],
    ['{"wakes":[{"message":"m","session":" "}]}', 'wakes[0].session'],
    ['{"wakes":[{"message":"m","replaces":4}]}', 'wakes[0].replaces'],
    ['{"wakes":[{"message":"m","done":[]}]}', 'wakes[0].done'],
    ['{"wakes":[{"message":"m","done":[1]}]}', 'wakes[0].done'],
  ]) assert.throws(() => parseWakeOutput(stdout), (e) => e.message.includes(message), stdout);
});

test('a command runs with no shell and returns what it printed; a failure is named by its program and first stderr line', async () => {
  assert.deepEqual(await runCommand([process.execPath, '-e', "process.stdout.write('$HOME;ok')"], 10_000), { ok: true, stdout: '$HOME;ok', error: null });
  const failed = await runCommand([process.execPath, '-e', "console.error('first\\nsecond'); process.exit(3)"], 10_000);
  assert.equal(failed.ok, false);
  assert.match(failed.error, /^node failed: first$/);
  assert.match((await runCommand(['/nonexistent/program'], 10_000)).error, /^program failed: .*ENOENT/);
  assert.equal((await runCommand([process.execPath, '-e', 'setTimeout(() => {}, 5000)'], 100)).ok, false);
});

const deskPoll = () => ({ ...RUNNER, name: 'drain', command: ['node', path.join(drainsDir(), 'run.mjs'), 'poll'] });
const hostReading = (state, over = {}) => fs.writeFileSync(path.join(state, 'responsiveness.jsonl'), JSON.stringify({
  at: NOW, pressure: 1, load1: 4, cores: 12, swapInsPerSec: 0, swapPct: 96, ...over,
}));

test('Desk issue polls get more time only for a fresh, measured overload, and callbacks keep their limit', async () => {
  const state = tmp('wake-budget-');
  const runner = deskPoll();
  const runOnce = async (command, callback = false) => {
    const budget = [];
    const run = async (argv, ms) => {
      budget.push(ms);
      return printed({ wakes: callback && argv === command ? [{ message: 'Update', done: ['report'] }] : [] });
    };
    await runWakeRunner({ ...runner, command }, { ...world().deps(), state, run });
    return budget;
  };
  assert.deepEqual(await runOnce(runner.command), [120000]);
  for (const over of [
    {}, { at: NOW - 120001, pressure: 2 }, { at: NOW + 1, pressure: 4 }, { pressure: null },
    { swapInsPerSec: null }, { cores: 0, load1: 99 }, { appMs: null, list: 'unavailable' },
  ]) {
    hostReading(state, over);
    assert.deepEqual(await runOnce(runner.command), [120000], JSON.stringify(over));
  }
  for (const over of [
    { pressure: 2, appMs: null, list: 'unavailable' }, { load1: 76 }, { swapInsPerSec: 1000 },
    { load1: 18, swapInsPerSec: 200 },
  ]) {
    hostReading(state, over);
    assert.deepEqual(await runOnce(runner.command, true), [240000, 120000], JSON.stringify(over));
  }
  const script = path.join(drainsDir(), 'releases', 'v1', 'plugins/desk/mcp/scripts/drains.js');
  assert.deepEqual(await runOnce([process.execPath, script, 'poll', '--json']), [240000]);
  for (const command of [
    RUNNER.command, ['node', '/other/run.mjs', 'poll'], ['node', runner.command[1], 'schedule', 'poll'],
    ['node', script, 'ack'], ['other', runner.command[1], 'poll'], [...runner.command, '--bad-flag'],
  ]) assert.deepEqual(await runOnce(command), [120000], JSON.stringify(command));
  assert.equal(fs.existsSync(path.join(state, 'place-log.jsonl')), false);
});

test('Desk issue poll timeout wins over stderr, is dated at finish, and ages in both status formats', async () => {
  const home = tmp('wake-status-');
  const d = { state: stateDir(home), now: () => now };
  let now = NOW;
  fs.mkdirSync(d.state, { recursive: true });
  hostReading(d.state, { pressure: 2 });
  const runner = deskPoll();
  const run = async (_argv, ms) => {
    now += ms + 1000;
    hostReading(d.state, { at: now, pressure: 2, swapInsPerSec: 1200, list: 'unavailable' });
    return { ok: false, timedOut: true, error: 'private stderr: quota', stdout: 'private output' };
  };
  await runDueWakes(d, [runner], new Map(), NOW, 1000, run);
  const saved = readWakeStates(d.state).drain;
  assert.equal(saved.lastErrorCode, 'poll-timeout');
  assert.match(saved.lastError, /^poll-timeout: host overloaded/);
  assert.equal(saved.lastRunAt, new Date(NOW).toISOString());
  assert.equal(saved.lastErrorAt, new Date(NOW + 241000).toISOString());
  assert.equal(saved.lastErrorAgeSeconds, undefined);
  assert.doesNotMatch(JSON.stringify(saved), /private|quota/);
  const config = path.join(home, 'wakes.json');
  fs.writeFileSync(config, JSON.stringify({ enabled: false, runners: [runner] }));
  const status = (...flags) => {
    const clock = `Date.now = () => ${now}`;
    const bin = path.resolve(import.meta.dirname, '../bin/shepherd.mjs');
    const result = spawnSync(process.execPath, [`--import=data:text/javascript,${encodeURIComponent(clock)}`, bin, 'wakes', 'status', ...flags], {
      encoding: 'utf8', env: { HOME: home, SHEPHERD_HOME: home, SHEPHERD_WAKES_CONFIG: config, TMPDIR: os.tmpdir() },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /private stderr|private output|quota/);
    return result.stdout;
  };
  now += 3 * 60000;
  assert.match(status(), /poll-timeout: host overloaded.*3m ago/);
  now += 10000;
  assert.deepEqual(JSON.parse(status('--json')).runners[0].state, { ...saved, lastErrorAgeSeconds: 190 });
  await runWakeRunners(d.state, [runner], runnerDeps(d, now, async () => printed({ wakes: [] })));
  const recovered = readWakeStates(d.state).drain;
  assert.equal(recovered.lastError, undefined);
  assert.equal(recovered.lastErrorAt, undefined);
  assert.equal(recovered.lastErrorCode, undefined);
});

test('Desk issue polls classify only the process group timeout and do not claim stale host pressure', async () => {
  const state = tmp('wake-timeout-');
  const runner = deskPoll();
  for (const [failure, code, finish, reason] of [
    [{ killed: true, code: null }, 'poll-timeout', 'healthy', /^poll-timeout: 240s limit/],
    [{ killed: true, code: null }, 'poll-timeout', 'stale', /overloaded at poll start.*stale/],
    [{ killed: true, code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }, 'poll-failed', 'busy', /output.*limit/],
    [{ code: null, signal: 'SIGTERM' }, 'poll-failed', 'busy', /SIGTERM/],
    [{ code: 17 }, 'poll-failed', 'busy', /exit.*17/],
    [{ code: 'ENOENT' }, 'poll-failed', 'busy', /executable.*not found/],
    [{ code: 'EACCES' }, 'poll-failed', 'busy', /permission denied/],
    [{ code: 'EPERM' }, 'poll-failed', 'busy', /permission denied/],
    [{ code: 'private code', signal: 'private signal' }, 'poll-failed', 'busy', /command failed/],
  ]) {
    let now = NOW;
    hostReading(state, { pressure: 2 });
    const fakeExec = (_file, _args, opts, cb) => {
      now += opts.timeout;
      if (finish !== 'stale') hostReading(state, { at: now, pressure: finish === 'healthy' ? 1 : 2 });
      cb(failure, 'private output', 'private stderr: quota timed out');
    };
    const run = (_argv, ms) => runCommand(['/nonexistent/command'], ms, fakeExec);
    const d = { state, now: () => now };
    const r = (await runWakeRunners(state, [runner], runnerDeps(d, NOW, run))).drain;
    assert.equal(r.lastErrorCode, code);
    assert.match(r.lastError, reason);
    assert.doesNotMatch(JSON.stringify(r), /private|quota|nonexistent/);
    if (finish !== 'stale') assert.doesNotMatch(r.lastError, /overloaded/);
  }
});

test('an unrelated poll keeps its own command error even when the exit code is known', async () => {
  const run = async () => ({ ok: false, code: 9, error: 'first stderr line' });
  assert.equal((await runWakeRunner(RUNNER, { ...world().deps(), run })).lastError, 'first stderr line');
});

for (const route of ['delivered', 'fallback', 'other runner']) test(`Desk issue poll send time follows confirmation: ${route}`, async () => {
  const state = tmp('wake-confirm-');
  hostReading(state, { pressure: 2 });
  const runner = route === 'other runner' ? RUNNER : deskPoll();
  let now = NOW;
  const iso = (offset) => new Date(NOW + offset * 1000).toISOString();
  const run = async (argv) => {
    if (argv[0] === 'ack') { now += 20000; return printed({ ok: true }); }
    now += 150000;
    return printed({ wakes: [{ message: 'Update', fallback: OTHER, done: ['ack'], seenAt: iso(route === 'other runner' ? -10 : 120) }] });
  };
  const send = async (session) => {
    now += 10000;
    return route === 'fallback' && session === SESSION ? { ok: false, refused: true, error: 'not found' } : { ok: true };
  };
  const states = await runWakeRunners(state, [runner], { ...world().deps(), run, send, clock: () => now });
  const saved = states[runner.name];
  assert.equal(saved.lastRunAt, iso(0));
  assert.equal(saved.open[route === 'fallback' ? OTHER : SESSION].at, iso(0));
  const [entry] = readWakeDecisions(state);
  const [sent, delay] = route === 'fallback' ? [170, 50] : route === 'delivered' ? [160, 40] : [0, 10];
  assert.equal(entry.decision, route === 'fallback' ? 'fallback' : 'delivered');
  assert.deepEqual([entry.at, entry.sentAt, entry.delaySeconds], [iso(sent), iso(sent), delay]);
});

test('a healthy Desk poll timeout and subsequent invalid response each report their own failure', async () => {
  const state = tmp('wake-poll-error-');
  const runner = deskPoll();
  let now = NOW;
  const d = { state, now: () => now };
  hostReading(state);
  const run = async (_argv, ms) => {
    assert.equal(ms, 120000);
    now += ms;
    return { ok: false, timedOut: true, error: 'private details' };
  };
  const first = (await runWakeRunners(state, [runner], runnerDeps(d, now, run))).drain;
  assert.equal(first.lastErrorCode, 'poll-timeout');
  assert.doesNotMatch(first.lastError, /overloaded|private/);
  const invalid = async () => { now += 500; return { ok: true, stdout: 'private invalid output' }; };
  const next = (await runWakeRunners(state, [runner], runnerDeps(d, now, invalid))).drain;
  assert.equal(next.lastErrorCode, 'poll-failed');
  assert.equal(next.lastErrorAt, new Date(now).toISOString());
  assert.match(next.lastError, /JSON/);
  assert.doesNotMatch(JSON.stringify(next), /private|poll-timeout/);
});

test('each wake goes to its session, the runner\'s session when it names none, and each delivery is reported', async () => {
  const w = world({ wakes: [{ message: 'one', session: OTHER, done: ['/bin/poller', 'ack', '1'] }, { message: 'two', done: ['/bin/poller', 'ack', '2'] }], status: ['polled just now'] });
  const state = await w.go();
  assert.deepEqual(w.sent, [[OTHER, 'one'], [SESSION, 'two']]);
  assert.deepEqual(w.reports, [['/bin/poller', 'ack', '1'], ['/bin/poller', 'ack', '2']]);
  const at = new Date(NOW).toISOString();
  assert.deepEqual(state, {
    lastRunAt: at, lastWakes: 2, lastDelivered: 2, status: ['polled just now'],
    open: { [OTHER]: { at, message: 'one' }, [SESSION]: { at, message: 'two' } },
  });
});

test('a wake is delivered immediately unless the runner asks for enqueue', async () => {
  const w = world({ wakes: [{ message: 'one' }] });
  await w.go();
  assert.equal(w.sent.length, 1);
  const calls = [];
  await runWakeRunner({ ...RUNNER, delivery: 'enqueue' }, { ...w.deps(), send: async (...args) => { calls.push(args); return { ok: true, error: null }; } });
  assert.deepEqual(calls[0], [SESSION, 'one', 'enqueue', undefined]);
});

test('a new wake is held while the last one sent to its session has not reached it, and goes once that one lands', async () => {
  const w = world({ wakes: [{ message: 'first', done: ['/bin/poller', 'ack', '1'] }] });
  const first = await w.go();
  w.output = printed({ wakes: [{ message: 'second', done: ['/bin/poller', 'ack', '2'] }] });
  const second = await w.go(first, NOW + 300_000);
  assert.deepEqual(w.sent, [[SESSION, 'first']]);
  assert.deepEqual(w.reports[1], ['/bin/poller', 'ack', '2', '--error', 'held: the wake sent 5 min ago has not reached the session yet']);
  assert.equal(second.lastDelivered, 0);
  assert.deepEqual(second.open, { [SESSION]: { at: new Date(NOW).toISOString(), message: 'first' } });
  assert.match(second.lastError, /^could not deliver a wake: held:/);
  w.delivered.add('first');
  const third = await w.go(second, NOW + 600_000);
  assert.deepEqual(w.sent, [[SESSION, 'first'], [SESSION, 'second']]);
  assert.deepEqual(third.open, { [SESSION]: { at: new Date(NOW + 600_000).toISOString(), message: 'second' } });
  w.delivered.add('second');
  w.output = printed({ wakes: [] });
  assert.equal((await w.go(third, NOW + 900_000)).open, undefined);
});

test('a wake that names what it replaces is sent rather than held, and takes the older queued ones back', async () => {
  const w = world({ wakes: [{ message: 'first', replaces: 'News:' }] });
  const first = await w.go();
  w.output = printed({ wakes: [{ message: 'second', replaces: 'News:', done: ['/bin/poller', 'ack', '2'] }] });
  const second = await w.go(first, NOW + 300_000);
  assert.deepEqual(w.sent, [[SESSION, 'first'], [SESSION, 'second']]);
  assert.deepEqual(w.replaced, [[SESSION, 'News:'], [SESSION, 'News:']]);
  assert.deepEqual(w.reports, [['/bin/poller', 'ack', '2']]);
  assert.equal(second.lastDelivered, 1);
  assert.equal(second.lastError, undefined);
});

test('a wake that never shows up is lost after the hold, and each session is held on its own', async () => {
  const w = world({ wakes: [{ message: 'a', session: 's1' }] });
  const first = await w.go();
  w.output = printed({ wakes: [{ message: 'b', session: 's1' }, { message: 'c', session: 's2' }] });
  const held = await w.go(first, NOW + 60_000);
  assert.deepEqual(w.sent.map(([session]) => session), ['s1', 's2']);
  assert.equal(held.open.s1.message, 'a');
  assert.equal(held.open.s2.message, 'c');
  w.output = printed({ wakes: [{ message: 'd', session: 's1' }] });
  const later = await w.go(held, NOW + WAKE_HOLD_MS + 1000);
  assert.deepEqual(w.sent.at(-1), ['s1', 'd']);
  assert.equal(later.open.s1.message, 'd');
});

test('a failed command keeps what is in flight, and delivers nothing', async () => {
  const w = world({ wakes: [{ message: 'a' }] });
  const first = await w.go();
  w.output = { ok: false, stdout: '', error: 'poller failed: no token' };
  assert.deepEqual((await w.go(first, NOW + 1000)).open, first.open);
  assert.deepEqual(await w.go(undefined, NOW + 2000), { lastRunAt: new Date(NOW + 2000).toISOString(), lastError: 'poller failed: no token' });
  w.output = { ok: false, stdout: '', error: null };
  assert.equal((await w.go()).lastError, 'the command failed');
  w.output = { ok: true, stdout: 'oops', error: null };
  assert.equal((await w.go()).lastError, 'the command did not print JSON');
  assert.equal(w.sent.length, 1);
});

test('no wakes means nothing is sent', async () => {
  const w = world({ wakes: [] });
  assert.deepEqual(await w.go(), { lastRunAt: new Date(NOW).toISOString(), lastWakes: 0, lastDelivered: 0, status: [] });
  assert.equal(w.sent.length, 0);
});

test('a refused send is reported with its reason, and a refusal with none still gets one, so the command keeps the wake', async () => {
  const w = world({ wakes: [{ message: 'a', done: ['/bin/poller', 'ack', 'a'] }, { message: 'b', done: ['/bin/poller', 'ack', 'b'] }] }, async (_s, message) => ({ ok: false, error: message === 'a' ? 'the app did not answer in time' : null }));
  const state = await w.go();
  assert.deepEqual(w.reports, [['/bin/poller', 'ack', 'a', '--error', 'the app did not answer in time'], ['/bin/poller', 'ack', 'b', '--error', 'the app refused the message']]);
  assert.equal(state.lastDelivered, 0);
  assert.equal(state.lastError, 'could not deliver a wake: the app did not answer in time');
});

test('a send that throws is a failed wake, and the next wake still goes', async () => {
  let calls = 0;
  const w = world({ wakes: [{ message: 'a' }, { message: 'b' }] }, async () => {
    if (calls++ === 0) throw new Error('socket closed');
    return { ok: true, error: null };
  });
  const state = await w.go();
  assert.equal(state.lastDelivered, 1);
  assert.equal(state.lastError, 'could not deliver a wake: socket closed');
});

test('a wake that names no session, with the runner having none, fails without sending', async () => {
  const w = world({ wakes: [{ message: 'a', done: ['/bin/poller', 'ack', 'a'] }] });
  const state = await runWakeRunner({ name: 'issues', command: RUNNER.command, everySeconds: 300, delivery: 'immediate' }, w.deps());
  assert.equal(w.sent.length, 0);
  assert.deepEqual(w.reports, [['/bin/poller', 'ack', 'a', '--error', 'the wake names no session and the runner has none']]);
  assert.match(state.lastError, /names no session/);
});

test('a failed report of a delivery is said, with the command\'s reason', async () => {
  const w = world({ wakes: [{ message: 'a', done: ['/bin/poller', 'ack', 'a'] }] });
  w.reportResult = { ok: false, stdout: '', error: 'poller failed: busy' };
  assert.deepEqual(
    { lastDelivered: (await w.go()).lastDelivered, lastError: (await w.go()).lastError },
    { lastDelivered: 1, lastError: "could not report a wake's delivery: poller failed: busy" },
  );
  w.reportResult = { ok: false, stdout: '', error: null };
  assert.equal((await w.go()).lastError, "could not report a wake's delivery: the command failed");
});

test('runWakeRunners saves each runner\'s state, runs only the due ones, and forgets runners no longer configured', async () => {
  const dir = tmp('wake-states-');
  try {
    const runs = [];
    const deps = { run: async (argv) => { runs.push(argv[0]); return printed({ wakes: [], status: ['ok'] }); }, send: async () => ({ ok: true, error: null }), delivered: () => false, now: NOW };
    const a = { name: 'a', command: ['a'] };
    const b = { name: 'b', command: ['b'] };
    await runWakeRunners(dir, [a, b], deps);
    assert.deepEqual(Object.keys(readWakeStates(dir)), ['a', 'b']);
    runs.length = 0;
    await runWakeRunners(dir, [a, b], { ...deps, now: NOW + 1000 }, new Set(['b']));
    assert.deepEqual(runs, ['b']);
    assert.equal(readWakeStates(dir).a.lastRunAt, new Date(NOW).toISOString());
    assert.equal(readWakeStates(dir).b.lastRunAt, new Date(NOW + 1000).toISOString());
    await runWakeRunners(dir, [b], deps, new Set());
    assert.deepEqual(Object.keys(readWakeStates(dir)), ['b']);
    assert.deepEqual(readWakeStates(path.join(dir, 'missing')), {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runDueWakes runs each runner at its own everySeconds, not on every pass', async () => {
  const dir = tmp('wake-due-');
  try {
    const marker = path.join(dir, 'ran');
    const runner = {
      name: 'slow',
      command: [process.execPath, '-e', `require('fs').appendFileSync(${JSON.stringify(marker)}, 'x'); process.stdout.write('{"wakes":[]}')`],
      everySeconds: 300,
      delivery: 'immediate',
    };
    const d = { ...testDeps(dir), state: dir };
    const due = new Map();
    const passAt = async (now) => Object.keys(await runDueWakes({ ...d, now: () => now }, [runner], due, now));
    assert.deepEqual(await passAt(NOW), ['slow']);
    assert.deepEqual(await passAt(NOW + 60_000), []);
    assert.deepEqual(await passAt(NOW + 300_000), ['slow']);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'xx');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the wake config is off with no file, reads the runners when enabled, and a bad one is refused', () => {
  const dir = tmp('wake-config-');
  try {
    assert.deepEqual(wakesConfig(path.join(dir, 'none.json')), { enabled: false, runners: [] });
    const file = path.join(dir, 'wakes.json');
    fs.writeFileSync(file, JSON.stringify({ enabled: true, runners: [{ name: ' issues ', command: ['/bin/poller', 'poll'], session: SESSION }, { name: 'quick', command: ['/bin/q'], everySeconds: 60, delivery: 'enqueue' }] }));
    assert.deepEqual(wakesConfig(file), {
      enabled: true,
      runners: [
        { name: 'issues', command: ['/bin/poller', 'poll'], everySeconds: 300, delivery: 'immediate', session: SESSION },
        { name: 'quick', command: ['/bin/q'], everySeconds: 60, delivery: 'enqueue' },
      ],
    });
    fs.writeFileSync(file, JSON.stringify({ enabled: false, runners: [{ name: 'x', command: ['/bin/x'] }] }));
    assert.equal(wakesConfig(file).enabled, false);
    for (const runners of [[{ name: '', command: ['x'] }], [{ name: 'a', command: [] }], [{ name: 'a', command: ['x'], everySeconds: 5 }], [{ name: 'a', command: ['x'], delivery: 'soon' }], [{ name: 'a', command: ['x'] }, { name: 'a', command: ['y'] }]]) {
      fs.writeFileSync(file, JSON.stringify({ enabled: true, runners }));
      assert.throws(() => wakesConfig(file), (e) => e.code === 'wakes-config' && e.message.includes('wakes.json: runners['), JSON.stringify(runners));
    }
    fs.writeFileSync(file, '{ not json');
    assert.throws(() => wakesConfig(file), (e) => e.code === 'wakes-config' && /is not valid JSON/.test(e.message));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the sender takes back the user-side queued messages with the prefix, and still sends when that fails', async () => {
  const home = tmp('wake-queue-');
  try {
    const app = fakeApp();
    const removed = [];
    const queue = [
      { id: 'q1', kind: 'message', source: 'user', display_text: 'News: old' },
      { id: 'q2', kind: 'message', source: 'agent', display_text: 'News: from an agent' },
      { id: 'q3', kind: 'message', source: 'user', display_text: 'Other' },
    ];
    let fail = false;
    const d = {
      ...testDeps(home, { app }),
      exchange: async (messages, opts) => {
        const [m] = messages;
        if (m.type === 'get_session_queue') {
          if (fail) throw new Error('socket closed');
          return [{ type: 'session_queue', request_id: m.request_id, data: { items: queue } }];
        }
        if (m.type === 'remove_session_queue_item') { removed.push(m.id); return [{ type: 'ok', request_id: m.request_id }]; }
        return app.exchange(messages, opts);
      },
    };
    assert.equal(await withdrawQueued(d, SESSION, 'News:'), 1);
    assert.deepEqual(removed, ['q1']);
    assert.deepEqual(await wakeSender(d)(SESSION, 'new', 'immediate', 'News:'), { ok: true, error: null });
    assert.deepEqual(app.sent, [{ id: SESSION, text: 'new' }]);
    fail = true;
    assert.deepEqual(await wakeSender(d)(SESSION, 'again', 'enqueue', 'News:'), { ok: true, error: null });
    assert.equal(app.sent.length, 2);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a wake counts as delivered when the session log has a user message that starts with it, sent after the wake', () => {
  const home = tmp('wake-log-');
  try {
    writeHistory(home, SESSION, [{ type: 'user.message', data: { content: 'New issue in a/b: fix   the  thing' }, at: NOW + 1000 }]);
    const d = testDeps(home);
    assert.equal(wakeDelivered(d, SESSION, 'New issue in a/b: fix the thing', NOW), true);
    assert.equal(wakeDelivered(d, SESSION, 'New issue in a/b: fix the thing', NOW + 600_000), false, 'an older message is not this one');
    assert.equal(wakeDelivered(d, OTHER, 'New issue in a/b', NOW), false, 'a session with no log');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('planWakes shows what each runner would send and sends nothing', async () => {
  const plans = await planWakes([
    { name: 'a', command: ['a'], session: SESSION },
    { name: 'b', command: ['b'] },
  ], async (argv) => (argv[0] === 'a'
    ? printed({ wakes: [{ message: 'hi' }, { message: 'yo', session: OTHER, replaces: 'News' }], status: ['ok'] })
    : { ok: false, stdout: '', error: 'b failed: no token' }));
  assert.deepEqual(plans, [
    { name: 'a', error: null, status: ['ok'], wakes: [{ session: SESSION, message: 'hi', replaces: null }, { session: OTHER, message: 'yo', replaces: 'News' }] },
    { name: 'b', error: 'b failed: no token', status: [], wakes: [] },
  ]);
});

test('planWakes previews each named claim at observation, including claims on replies, without reporting delivery', async () => {
  const repo = 'example/widgets';
  const seenAt = '2026-11-16T16:00:00.000Z';
  const commit = 'a'.repeat(40), handoff = 'b'.repeat(64);
  const event = { number: 1, title: 'A widget', seenAt, why: 'carry on' };
  const carryOn = { id: 101, at: '2026-11-16T13:30:00Z' };
  const w = world({
    wakes: [
      { message: 'ordinary', events: [{ ...event, priorClaim: carryOn }] },
      { repo, seenAt: '2026-11-16T12:00:00Z', message: 'Issue updates', done: ['report', 'ack'], events: [
        { ...event, carryOn },
        { ...event, number: 2, why: 'reply', carryOn: { ...carryOn, commit } },
        { ...event, number: 3, carryOn: { ...carryOn, id: 103, handoff } },
        { ...event, number: 4, seenAt: '2026-11-16T13:30:01Z', carryOn: { ...carryOn, commit, handoff } },
      ] },
    ],
    pickups: [{ repo, number: 5, priorClaim: carryOn }],
  });
  const [plan] = await planWakes([RUNNER], w.run);
  assert.match(plan.error, /shared pickup/);
  assert.deepEqual(plan.wakes[0], { session: SESSION, message: 'ordinary', replaces: null });
  assert.deepEqual(plan.wakes[1].claims, [
    { number: 1, seenAt, quietSeconds: 9000, hasHandoff: false, url: 'https://github.com/example/widgets/issues/1#issuecomment-101' },
    { number: 2, seenAt, quietSeconds: 9000, hasHandoff: false, url: `https://github.com/example/widgets/commit/${commit}` },
    { number: 3, seenAt, quietSeconds: 9000, hasHandoff: true, url: 'https://github.com/example/widgets/issues/3#issuecomment-103' },
    { number: 4, seenAt: '2026-11-16T13:30:01Z', quietSeconds: 1, hasHandoff: true, url: `https://github.com/example/widgets/commit/${commit}` },
  ]);
  assert.doesNotMatch(JSON.stringify(plan), /b{64}|priorClaim|carryOn|A widget|report/);
  assert.deepEqual(w.reports, []);
});

test('planWakes flags malformed claims without losing valid claims or ordinary wakes or echoing unsafe fields', async () => {
  const carryOn = { id: 4, at: '2026-02-01T06:00:00Z' };
  const event = { number: 2, title: 'A widget', why: 'reply', seenAt: '2026-02-01T07:00:00Z', carryOn };
  const bad = [
    { carryOn: null }, { number: -1 }, { seenAt: '2026-02-30T08:00:00Z' }, { seenAt: '2026-02-01T05:00:00Z' },
    ...[{ id: 0 }, { id: 'unsafe' }, { id: 1e20 }, { at: '2025' }, { commit: '../unsafe' },
      { commit: 'A'.repeat(40) }, { handoff: ['b'.repeat(64)] }, { handoff: 'unsafe' }]
      .map((fields) => ({ carryOn: { ...carryOn, ...fields } })),
  ];
  const badRepos = ['example/..', 'unsafe/path?query', 'example/widgets.git', undefined, 'example/widgets\n'];
  const output = printed({ wakes: [
    { repo: 'example/widgets', message: 'mixed', events: [...bad.map((fields) => ({ ...event, ...fields })), event] },
    { message: 'ordinary' },
    ...badRepos.map((repo) => ({ repo, message: 'bad repo', events: [event] })),
  ] });
  const [plan] = await planWakes([RUNNER], async () => output);
  assert.equal(plan.error, null);
  assert.equal(plan.deliveryBlocked, undefined);
  assert.equal(plan.wakes[0].invalidClaims, bad.length);
  assert.equal(plan.wakes[0].claims.length, 1);
  assert.equal(plan.wakes[1].message, 'ordinary');
  assert.deepEqual(plan.wakes.slice(2).map((wake) => wake.invalidClaims), badRepos.map(() => 1));
  assert.doesNotMatch(JSON.stringify(plan), /unsafe|b{64}|example\/\.\./);
});

test('planWakes retains claim previews and the delivery error when one repository blocks the whole runner', async () => {
  const event = { number: 2, title: 'A widget', why: 'reply', seenAt: '2026-02-01T07:00:00Z', carryOn: { id: 4, at: '2026-02-01T06:00:00Z' } };
  for (const repo of [null, '  ', 42]) {
    const output = printed({ wakes: [
      { message: 'ordinary' },
      { repo, message: 'invalid', events: [event] },
      { repo: 'example/widgets', message: 'valid', events: [event] },
    ], pickups: [{ repo: 'example/widgets', number: 8 }] });
    const reason = /wakes\[1\]\.repo is not a repository name/;
    assert.throws(() => parseWakeOutput(output.stdout), reason);
    const [plan] = await planWakes([RUNNER], async () => output);
    assert.match(plan.error, reason);
    assert.match(plan.error, /shared pickup/);
    assert.equal(plan.deliveryBlocked, true);
    assert.equal(plan.wakes[0].message, 'ordinary');
    assert.equal(plan.wakes[1].invalidClaims, 1);
    assert.equal(plan.wakes[2].claims[0].quietSeconds, 3600);
  }
});

test('the status line shows last run, wakes delivered, open wakes and last error per runner, then the command\'s own lines', () => {
  const states = {
    issues: { lastRunAt: new Date(NOW - 20_000).toISOString(), lastWakes: 1, lastDelivered: 1, status: ['polled just now, 7 open'] },
    slow: { lastRunAt: new Date(NOW - 4 * 3_600_000).toISOString(), lastWakes: 3, lastDelivered: 2, lastError: 'could not deliver a wake: archived', open: { [SESSION]: { at: NOW, message: 'x' } } },
    broken: { lastRunAt: new Date(NOW - 12 * 60_000).toISOString(), lastError: 'the command did not print JSON' },
  };
  const runners = ['issues', 'slow', 'broken', 'fresh'].map((name) => ({ name, command: ['x'] }));
  assert.deepEqual(wakeStatusLines(runners, states, NOW), [
    'wake runner issues: ran just now, 1/1 wake delivered',
    'polled just now, 7 open',
    'wake runner slow: ran 4h ago, 2/3 wakes delivered, 1 open, last error: could not deliver a wake: archived',
    'wake runner broken: ran 12m ago, last error: the command did not print JSON',
    'wake runner fresh: not run yet',
  ]);
});

test('a slow runner does not hold up the others, is not started twice, and every runner keeps its own state', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wakes-slow-'));
  try {
    // The runner commands are in-process: the slow one waits on a gate the test opens, so nothing races a process start-up.
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const started = [];
    const run = async (argv) => {
      started.push(argv[1]);
      if (argv[1] === 'slow') await gate;
      return printed({ wakes: [], status: [] });
    };
    const runners = ['slow', 'fast'].map((name) => ({ name, command: ['cmd', name], everySeconds: 10 }));
    const d = { state: dir, now: () => 0 };
    const due = new Map();
    assert.deepEqual(Object.keys(await runDueWakes(d, runners, due, 0, 200, run)), ['fast'], 'the pass returns without waiting for the slow runner');
    assert.deepEqual(Object.keys(await runDueWakes(d, runners, due, 20000, 200, run)), ['fast'], 'the slow runner is still going, so it is not started again');
    assert.deepEqual(started.filter((name) => name === 'slow'), ['slow'], 'the slow runner started once');
    release();
    await until(() => readWakeStates(dir).slow?.lastRunAt);
    const states = readWakeStates(dir);
    assert.ok(states.slow.lastRunAt && states.fast.lastRunAt, 'both states are in the file');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(fn, ms = 5000) { for (const end = Date.now() + ms; Date.now() < end && !fn();) await new Promise((r) => setTimeout(r, 50)); }

test('a runner that times out takes its whole process tree with it', async () => {
  const runner = `const { spawn } = require('node:child_process');
const g = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'], { stdio: 'inherit' });
console.log(g.pid); setInterval(() => {}, 1000);`;
  const r = await runCommand([process.execPath, '-e', runner], 4000);
  assert.equal(r.ok, false);
  const pid = Number(r.stdout.trim());
  assert.ok(pid > 0);
  await until(() => !alive(pid));
  assert.equal(alive(pid), false, 'the grandchild, which ignores SIGTERM, is gone');
});

test('a runner that exits normally leaves no grandchild behind', async () => {
  const runner = `const { spawn } = require('node:child_process');
const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
g.unref(); console.log(g.pid);`;
  const r = await runCommand([process.execPath, '-e', runner], 10_000);
  assert.equal(r.ok, true);
  const pid = Number(r.stdout.trim());
  await until(() => !alive(pid));
  assert.equal(alive(pid), false);
});

test('a wake the app did not answer in time is remembered for an hour, and unansweredWakes counts them across runners in a window', async () => {
  const w = world({ wakes: [{ message: 'a', session: SESSION }, { message: 'b', session: OTHER }] }, async (session) => (session === SESSION ? { ok: false, error: UNANSWERED } : { ok: false, error: 'refused' }));
  const first = await w.go();
  const at = new Date(NOW).toISOString();
  assert.deepEqual(first.unanswered, [at]);
  const later = NOW + 10 * 60000;
  const second = await w.go(first, later);
  assert.deepEqual(second.unanswered, [at, new Date(later).toISOString()]);
  const ok = world({ wakes: [] });
  assert.deepEqual((await ok.go(second, NOW + UNANSWERED_KEEP_MS + 1)).unanswered, [new Date(later).toISOString()]);
  assert.equal((await ok.go(second, later + UNANSWERED_KEEP_MS)).unanswered, undefined);
  const states = { issues: second, schedules: { unanswered: [new Date(later - 40 * 60000).toISOString(), new Date(later - 60000).toISOString()] }, quiet: {} };
  assert.equal(unansweredWakes(states, later, 30 * 60000), 3);
  assert.equal(unansweredWakes(states, later + 25 * 60000, 30 * 60000), 2);
  assert.equal(unansweredWakes(states, later - 1, 30 * 60000), 2, 'a time after now is not counted');
  assert.equal(unansweredWakes(null, later), 0);
});

const DRAIN_1 = '11111111-0000-4000-8000-000000000001';
const DRAIN_2 = '22222222-0000-4000-8000-000000000002';
const OWNER = '99999999-0000-4000-8000-000000000009';
const lane = (sessionId, name, { isRunning = false, wasInterrupted = false, archivedAt = null } = {}) => ({
  id: `w-${sessionId.slice(0, 4)}`, name, branch: 'work', workspaceType: 'worktree', checkoutBindings: [{ repoFullName: 'example/widget' }],
  ...(archivedAt ? { archivedAt } : {}),
  session: { sessionId, isRunning, wasInterrupted, updatedAt: new Date(NOW - 60_000).toISOString(), executionLocation: 'local' },
});

function issuePoll(t, ack = () => printed({ ok: true, changed: true })) {
  const home = tmp('wake-issues-');
  const dir = drainsDir();
  fs.mkdirSync(dir, { recursive: true });
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const repo = 'example/widget';
  const config = path.join(dir, 'config.json');
  const state = path.join(dir, 'state.json');
  const events = [{ number: 42, title: 'Repair build', updatedAt: '2026-11-16T15:58:00Z', seenAt: '2026-11-16T16:00:00.000Z', why: 'new issue' }];
  fs.writeFileSync(config, JSON.stringify({ drains: [{ repo, session: DRAIN_1 }] }));
  fs.writeFileSync(state, JSON.stringify({ [repo]: { pending: events } }));
  const id = 'ed9064a9b15a41b9';
  const script = path.join(dir, 'releases', 'a'.repeat(40), 'plugins/desk/mcp/scripts/drains.js');
  const replaces = `New or changed issues in ${repo}:`;
  const wake = {
    id, repo, session: DRAIN_1, message: `${replaces} #42 Repair build (new issue). Drain them.`, replaces, events,
    done: [process.execPath, script, 'ack', '--repo', repo, '--wake', id, `--session=${DRAIN_1}`, '--config', config, '--state', state],
  };
  const runner = { name: 'issues', command: ['node', path.join(dir, 'run.mjs'), 'poll'], everySeconds: 60, delivery: 'immediate' };
  const workspaces = [lane(DRAIN_1, 'Worker', { wasInterrupted: true }), lane(OWNER, 'Owner')];
  sessionHistory(home, DRAIN_1, 'First turn.', { turned: true });
  const app = fakeApp({ workspaces });
  const d = testDeps(home, { app });
  const reports = [];
  const poll = { wakes: [wake] };
  const run = async (argv) => {
    if (argv === runner.command) return printed(poll);
    reports.push(argv);
    return ack(argv);
  };
  const go = async (now = NOW) => (await runWakeRunners(d.state, [runner], runnerDeps(d, now, run))).issues;
  return { home, config, state, workspaces, wake, runner, app, d, reports, poll, go };
}

function capturedIssue(t, reply, ack) {
  const poll = issuePoll(t, ack);
  const { d, app, wake } = poll;
  d.sql = async () => [];
  const file = path.join(d.state, 'issue-wakes', wake.id);
  const sends = [];
  const writes = [];
  d.exchange = async (frames, options) => {
    const [frame] = frames;
    if (frame.type === 'remove_session_queue_item' || frame.type === 'set_session_model') writes.push(frame);
    if (frame.type !== 'send_message') return app.exchange(frames, options);
    sends.push(frame);
    return reply ? reply(frame, sends.length) : [];
  };
  const land = (data = {}, { session = sends.at(-1).session_id, at = NOW + 1000, agentId } = {}) => {
    const frame = sends.at(-1);
    const event = { type: 'user.message', timestamp: new Date(at).toISOString(), agentId,
      data: { content: frame.prompt, requestId: frame.request_id, ...data } };
    fs.appendFileSync(d.historyPath(session), `${JSON.stringify(event)}\n`);
  };
  return { ...poll, file, sends, writes, land };
}

for (const accepted of [false, true]) test(`a late exact issue receipt clears only Desk pending after restart (accepted: ${accepted})`, async (t) => {
  let beforeWrite;
  let attempts = 0;
  const { go, file, sends, reports, writes, d, wake, workspaces, land, runner, config, state } = capturedIssue(t, (m) => {
    beforeWrite = fs.readFileSync(file, 'utf8');
    if (!accepted) throw new Error('socket closed');
    return [{ type: 'session_message_queued', request_id: m.request_id, message_id: 'app-message' }];
  }, (argv) => {
    if (argv.includes('--error') || ++attempts <= Number(accepted) + 1) return { ok: false, error: 'ack unavailable' };
    return printed({ ok: true, changed: true });
  });
  runner.command.push('--pickup-receipts', '--config', config, '--state', state);
  runner.delivery = accepted ? 'enqueue' : 'immediate';
  const first = await go();
  assert.equal(first.lastDelivered, Number(accepted));
  assert.ok(beforeWrite.includes(sends[0].request_id));
  assert.ok(!beforeWrite.includes('Repair build'));
  fs.rmSync(path.join(d.state, 'wake-runners.json'));
  workspaces[0].session.isRunning = true;
  land(accepted ? { requestId: undefined, message_id: 'app-message' } : {});
  const failed = await go(NOW + 2000);
  assert.match(failed.lastError, /ack unavailable/);
  const recovered = await go(NOW + 3000);
  assert.equal(recovered.lastError, undefined);
  assert.equal(recovered.lastDelivered, 0);
  assert.equal(recovered.open, undefined);
  const entry = readWakeDecisions(d.state).at(-1);
  assert.equal(entry.decision, 'acknowledged');
  assert.equal(entry.sentAt, undefined);
  assert.equal(entry.resolvedSession, DRAIN_1);
  await go(NOW + 4000);
  assert.equal(sends.length, 1);
  assert.deepEqual(writes, []);
  assert.deepEqual(reports.slice(1), [wake.done, wake.done]);
});

test('issue delivery stays unknown across empty, unavailable, queued and ambiguous evidence and shows the original age', async (t) => {
  const { go, d, reports, sends, writes, land, runner } = capturedIssue(t);
  runner.fallback = OWNER;
  const exchange = d.exchange;
  let items = [];
  d.exchange = async (frames, opts) => frames[0].type === 'get_session_queue'
    ? [{ type: 'session_queue', request_id: frames[0].request_id, data: { items } }] : exchange(frames, opts);
  await go();
  const [m] = sends;
  const held = async (minutes) => {
    const result = await go(NOW + minutes * 60000);
    assert.match(result.lastError, /held: issue-delivery-unknown:/);
    const reason = readWakeDecisions(d.state).at(-1).reason;
    assert.doesNotMatch(reason, /Repair build|[a-f0-9]{8}|\.json/);
    if (minutes > 30) assert.ok(reason.includes(`${minutes} min`), reason);
  };
  await held(1);
  items = [{ id: 'pending', kind: 'message', source: 'user', display_text: m.prompt, request_id: m.request_id }];
  await held(31);
  items = undefined;
  land({}, { at: NOW - 1 });
  land({}, { agentId: 'child' });
  land({ content: 'different' });
  land({ requestId: 'unrelated' });
  land({ requestId: undefined });
  await held(45);
  land();
  land();
  await held(100);
  assert.equal(sends.length, 1);
  assert.deepEqual(writes, []);
  assert.ok(reports.every((argv) => argv.includes('--error')));
});

for (const kind of ['plain', 'broken', 'edited']) test(`an issue claim with ${kind} data never authorizes an ack or resend`, async (t) => {
  const { file, go, land, sends, reports } = capturedIssue(t);
  await go();
  land();
  const text = kind === 'plain' ? DRAIN_1 : kind === 'broken' ? '{' : fs.readFileSync(file, 'utf8').replace(sends[0].request_id, OTHER);
  fs.writeFileSync(file, text);
  assert.match((await go()).lastError, /issue-delivery-unknown:/);
  assert.equal(fs.readFileSync(file, 'utf8'), text);
  assert.ok(reports.every((argv) => argv.includes('--error')));
  assert.equal(sends.length, 1);
});

test('only one concurrent poll can report the exact issue receipt, even while the callback waits', async (t) => {
  const finish = Promise.withResolvers();
  const { go, land, sends, reports } = capturedIssue(t, null, (argv) => argv.includes('--error') ? printed({}) : finish.promise);
  await go();
  land();
  const first = go();
  const second = go();
  await Promise.race([first, second]);
  finish.resolve(printed({ ok: true, changed: true }));
  await Promise.all([first, second]);
  assert.equal(sends.length, 1);
  assert.equal(reports.filter((argv) => !argv.includes('--error')).length, 1);
});

test('a changed Desk offer, route, callback or pending list cannot settle an earlier issue delivery', async (t) => {
  const { go, land, sends, reports, wake, workspaces, state, runner } = capturedIssue(t);
  workspaces[0].session.wasInterrupted = false;
  runner.fallback = OWNER;
  await go();
  land();
  const original = structuredClone(wake);
  for (const change of [
    () => { delete wake.id; },
    () => { wake.id = 'feedfeedfeedfeed'; },
    () => { wake.message += ' Check first.'; },
    () => { wake.events[0].title = 'Different'; },
    () => { wake.done[1] = '/other/mcp/scripts/drains.js'; },
    () => { wake.done[6] = 'other'; },
    () => { delete wake.done; },
    () => { wake.replaces = 'Other:'; wake.message = 'Other prompt'; },
    () => { wake.session = OWNER; wake.done[7] = `--session=${OWNER}`; },
    () => { workspaces[0].session.hostId = 'elsewhere'; },
    () => { delete workspaces[0].session.hostId; workspaces[0].id = 'changed'; },
    () => { workspaces[0].archivedAt = new Date(NOW).toISOString(); },
    () => { delete workspaces[0].archivedAt; workspaces[0].id = 'w-1111'; fs.writeFileSync(state, JSON.stringify({ [wake.repo]: { pending: [] } })); },
  ]) {
    Object.assign(wake, structuredClone(original));
    change();
    assert.match((await go()).lastError, /held:/);
  }
  assert.equal(reports.length, 1);
  assert.equal(sends.length, 1);
});

test('a correlated issue refusal permits one retry across concurrent polls and restarts', async (t) => {
  const { go, d, sends, reports } = capturedIssue(t, (m) => [{ type: 'error', request_id: m.request_id, message: 'not found' }]);
  await go();
  fs.rmSync(path.join(d.state, 'wake-runners.json'));
  await Promise.all([go(), go()]);
  fs.rmSync(path.join(d.state, 'wake-runners.json'));
  assert.match((await go()).lastError, /held:/);
  assert.equal(sends.length, 2);
  assert.notEqual(sends[0].request_id, sends[1].request_id);
  assert.ok(reports.every((argv) => argv.includes('--error')));
});

for (const kind of ['late receipt', 'queued', 'ambiguous', 'immediate fallback']) test(`a retry cannot erase prior issue evidence: ${kind}`, async (t) => {
  const { go, runner, d, workspaces, sends, writes, reports, land, wake } = capturedIssue(t,
    (m) => [{ type: 'error', request_id: m.request_id, message: 'session not found' }]);
  Object.assign(workspaces[0].session, { wasInterrupted: false, isRunning: true });
  const fallback = kind === 'immediate fallback';
  if (fallback) runner.fallback = OWNER;
  const exchange = d.exchange;
  let checks = 0;
  d.exchange = (frames, opts) => {
    const [m] = frames;
    if (m.type === 'get_session_queue' && sends.length === 1 && ++checks === (fallback ? 1 : 2)) {
      if (kind === 'queued' || kind === 'ambiguous') {
        const item = { kind: 'message', source: 'user', display_text: wake.message, id: 'old',
          ...(kind === 'queued' && { request_id: sends[0].request_id }) };
        return [{ type: 'session_queue', request_id: m.request_id, data: { items: [item] } }];
      }
      land();
    }
    return exchange(frames, opts);
  };
  await go();
  if (!fallback) await go();
  assert.equal(sends.length, 1);
  assert.deepEqual(writes, []);
  if (kind === 'queued' || kind === 'ambiguous') {
    await go();
    assert.equal(sends.length, 1);
    assert.ok(reports.every((argv) => argv.includes('--error')));
    land();
  }
  await go();
  assert.deepEqual(reports.filter((argv) => !argv.includes('--error')), [wake.done]);
  assert.equal(sends.length, 1);
});

for (const [kind, error] of [
  ['empty', {}], ['generic', { message: 'provider failed' }], ['unknown', { delivery_state: 'unknown' }],
  ['nested', { message: 'session not found', data: { error: { delivery_state: 'unknown' } } }],
  ['nested dispatch', { code: 'session_not_found', error: { dispatch_may_have_started: true } }],
  ['conflicting dispatch', { code: 'session_not_found', message: 'dispatch may have started' }],
  ['unrecognized qualifier', { code: 'session_not_found', data: { error: { reason: 'unexpected provider answer' } } }],
  ['unknown field', { code: 'session_not_found', warning: 'dispatch may have started' }],
]) test(`a correlated ${kind} error is not a proven issue refusal`, async (t) => {
  const { go, runner, sends } = capturedIssue(t, (m) => [{ type: 'error', request_id: m.request_id, ...error }]);
  runner.fallback = OWNER;
  await go();
  await go();
  assert.equal(sends.length, 1);
});

for (const change of ['retry workspace', 'fallback host', 'fallback workspace', 'pending', 'alias', 'broken routing']) {
  test(`an issue ${change} change before dispatch preserves a late primary receipt`, async (t) => {
    const fallback = change !== 'retry workspace';
    const remote = remoteFile();
    fs.mkdirSync(path.dirname(remote), { recursive: true });
    t.after(() => fs.rmSync(remote, { force: true }));
    const { d, runner, workspaces, state, wake, sends, go, land, reports } = capturedIssue(t, (m) => {
      if (change === 'pending') fs.writeFileSync(state, JSON.stringify({ [wake.repo]: { pending: [] } }));
      if (change === 'alias') fs.writeFileSync(remote, JSON.stringify({ sessions: { [OTHER]: { host: 'elsewhere' } } }));
      if (change === 'broken routing') fs.writeFileSync(remote, '{');
      return [{ type: 'error', request_id: m.request_id, code: 'session_not_found' }];
    });
    if (fallback) runner.fallback = change === 'alias' ? OTHER : OWNER;
    workspaces[1].sessionAliases = [OTHER];
    const exchange = d.exchange;
    let queries = 0;
    d.exchange = (frames, opts) => {
      const [m] = frames;
      if (m.type === 'get_session_queue' && m.session_id === DRAIN_1 && sends.length && ++queries === (fallback ? 1 : 2)) {
        if (change === 'retry workspace') workspaces[0].id = 'moved';
        if (change === 'fallback host') workspaces[0].session.hostId = 'elsewhere';
        if (change === 'fallback workspace') workspaces[1].id = 'moved';
      }
      return exchange(frames, opts);
    };
    await go();
    if (!fallback) await go();
    assert.equal(sends.length, 1);
    assert.ok(reports.every((argv) => argv.includes('--error')));
    workspaces[0].id = 'w-1111';
    delete workspaces[0].session.hostId;
    // A rejected fallback is no longer relevant to checking the primary receipt.
    workspaces.pop();
    fs.rmSync(remote, { force: true });
    fs.writeFileSync(state, JSON.stringify({ [wake.repo]: { pending: wake.events } }));
    land();
    for (const type of ['assistant.turn_start', 'assistant.turn_end']) {
      fs.appendFileSync(d.historyPath(DRAIN_1), `${JSON.stringify({ type, timestamp: new Date(NOW + 2000).toISOString(), data: {} })}\n`);
    }
    await go(NOW + 3000);
    assert.deepEqual(reports.filter((argv) => !argv.includes('--error')), [wake.done]);
    assert.equal(sends.length, 1);
  });
}

test('an archived primary cannot send its initial fallback after Desk clears pending during queue lookup', async (t) => {
  const { d, runner, state, workspaces, go, sends, reports } = capturedIssue(t);
  runner.fallback = OWNER;
  workspaces[0].archivedAt = new Date(NOW).toISOString();
  const exchange = d.exchange;
  d.exchange = (frames, opts) => {
    if (frames[0].type === 'get_session_queue') fs.writeFileSync(state, '{}');
    return exchange(frames, opts);
  };
  await go();
  assert.deepEqual(sends, []);
  assert.ok(reports.every((argv) => argv.includes('--error')));
});

for (const change of ['workspace', 'workspace host', 'session host']) {
  test(`an archived primary changing ${change} during queue lookup blocks issue fallback`, async (t) => {
    const { d, runner, workspaces, go, sends, writes, reports, wake } = capturedIssue(t);
    runner.fallback = OWNER;
    const archived = workspaces[0];
    archived.archivedAt = new Date(NOW).toISOString();
    const exchange = d.exchange;
    d.exchange = (frames, opts) => {
      const [m] = frames;
      if (m.type === 'get_session_queue') {
        if (change === 'workspace') archived.id = 'moved';
        if (change === 'workspace host') archived.hostId = 'elsewhere';
        if (change === 'session host') archived.session.hostId = 'elsewhere';
        return [{ type: 'session_queue', request_id: m.request_id, data: { items: [
          { id: 'old', kind: 'message', source: 'user', display_text: wake.message },
        ] } }];
      }
      return exchange(frames, opts);
    };
    assert.match((await go()).lastError, /held:/);
    assert.deepEqual(writes, []);
    assert.deepEqual(sends, []);
    assert.deepEqual(reports, []);
  });
}

for (const change of ['workspace', 'host', 'pending', 'fallback primary']) test(`a changed ${change} during issue retry acceptance blocks only the ack`, async (t) => {
  const fallback = change === 'fallback primary';
  const { go, state, home, runner, wake, workspaces, land, reports, sends } = capturedIssue(t, (m, count) => {
    if (count === 1) return [{ type: 'error', request_id: m.request_id, code: 'session_not_found' }];
    if (change === 'pending') fs.writeFileSync(state, JSON.stringify({ [wake.repo]: { pending: [] } }));
    else if (change === 'workspace') workspaces[0].id = 'changed';
    else workspaces[0].session.hostId = 'elsewhere';
    return [{ type: 'session_message_sent', request_id: m.request_id }];
  });
  if (fallback) {
    runner.fallback = OWNER;
    sessionHistory(home, OWNER, 'First turn.', { turned: true });
  }
  await go();
  if (!fallback) await go();
  assert.equal(sends.length, 2);
  assert.ok(reports.every((argv) => argv.includes('--error')));
  land();
  assert.match((await go()).lastError, /held:/);
  assert.ok(reports.every((argv) => argv.includes('--error')));
  workspaces[0].id = 'w-1111';
  delete workspaces[0].session.hostId;
  fs.writeFileSync(state, JSON.stringify({ [wake.repo]: { pending: wake.events } }));
  await go();
  assert.deepEqual(reports.filter((argv) => !argv.includes('--error')), [wake.done]);
  assert.equal(sends.length, 2);
});

test('a busy issue lock still shows the original claim age without trusting a damaged timestamp', async (t) => {
  const { go, file, sends } = capturedIssue(t);
  await go();
  fs.mkdirSync(`${file}.lock`);
  assert.match((await go(NOW + 100 * 60000)).lastError, /100 min/);
  fs.writeFileSync(file, JSON.stringify({ data: { since: 1 } }));
  fs.utimesSync(file, new Date(NOW), new Date(NOW));
  assert.match((await go(NOW + 110 * 60000)).lastError, /110 min/);
  assert.equal(sends.length, 1);
});

function servingDrain(poll, { digest = true, warning = false } = {}) {
  const { workspaces, wake } = poll;
  const worker = { ...lane(DRAIN_2, 'Next worker'), archivedAt: null };
  workspaces.push(worker);
  wake.session = DRAIN_2;
  wake.done[7] = `--session=${DRAIN_2}`;
  const successor = { from: DRAIN_1, to: DRAIN_2, predecessor: DRAIN_1, at: new Date(NOW - 3600_000).toISOString() };
  if (warning) {
    successor.unconfirmed = DRAIN_1;
    wake.message += ` Session ${DRAIN_1} may already have seen some of these: the app would not resume it to confirm delivery (history_preserved), so check each issue's latest comments and labels before acting on it.`;
  }
  const { record, watch, save } = savedOffer(poll);
  if (!digest) delete watch.messageSha256;
  record.successor = successor;
  save();
  return { ...poll, worker, successor, record, watch, save };
}

for (const digest of [true, false]) for (const warning of [true, false]) {
  test(`the exact healthy serving successor receives one unchanged issue wake (digest: ${digest}, warning: ${warning})`, async (t) => {
    const { go, wake, reports, app } = servingDrain(issuePoll(t), { digest, warning });
    const result = await go();
    assert.equal(result.lastDelivered, 1, result.lastError);
    assert.deepEqual(reports, [wake.done]);
    assert.match((await go()).lastError, /already claimed/);
    assert.deepEqual(app.sent, [{ id: DRAIN_2, text: wake.message }]);
  });
}

test('a serving successor checks the claim owner against the configured session, including after another handoff', async (t) => {
  const { go, config, record, successor, save, wake, app } = servingDrain(issuePoll(t));
  successor.predecessor = OTHER;
  fs.writeFileSync(config, JSON.stringify({ drains: [{ repo: wake.repo, session: DRAIN_1, account: 'example', claimAs: 'worker' }] }));
  record.claimOwner = JSON.stringify(['example', 'worker', DRAIN_2]);
  save();
  assert.match((await go()).lastError, /issue-claim-owner/);
  record.claimOwner = JSON.stringify(['example', 'worker', DRAIN_1]);
  save();
  assert.equal((await go()).lastDelivered, 1);
  assert.deepEqual(app.sent, [{ id: DRAIN_2, text: wake.message }]);
});

for (const warning of [true, false]) test(`a serving successor cannot use a stale digest after the warning changes (warning: ${warning})`, async (t) => {
  const poll = servingDrain(issuePoll(t), { warning });
  if (warning) delete poll.successor.unconfirmed;
  else poll.successor.unconfirmed = DRAIN_1;
  poll.save();
  checkIssueReason(poll, await poll.go(), 'held', 'message');
});

test('a serving successor cannot take an earlier owner’s offer when both owner records change together', async (t) => {
  const poll = servingDrain(issuePoll(t));
  const { app, d, record, config, wake, save } = poll;
  const changeOwner = (account) => {
    fs.writeFileSync(config, JSON.stringify({ drains: [{ repo: wake.repo, session: DRAIN_1, account, claimAs: 'worker' }] }));
    record.claimOwner = JSON.stringify([account, 'worker', DRAIN_1]);
    save();
  };
  changeOwner('first');
  let checked = false;
  d.exchange = async (messages, opts) => {
    if (messages[0].type === 'get_session_queue') {
      checked = true;
      changeOwner('second');
    }
    return app.exchange(messages, opts);
  };
  const result = await poll.go();
  assert.equal(checked, true);
  checkIssueReason(poll, result, 'held', 'claim-owner');
});

for (const [name, change] of [
  ['interrupted', ({ worker }) => { worker.session.wasInterrupted = true; }],
  ['workspace interrupted', ({ worker }) => { worker.wasInterrupted = true; }],
  ['unknown interruption', ({ worker }) => { delete worker.session.wasInterrupted; }],
  ['invalid interruption', ({ worker }) => { worker.session.wasInterrupted = 'false'; }],
  ['waiting for input', ({ home }) => { writeHistory(home, DRAIN_2, [{ type: 'tool.execution_start', data: { toolCallId: 'ask', toolName: 'ask_user' } }]); }],
  ['person stopped', ({ home }) => { writeHistory(home, DRAIN_2, [{ type: 'abort', data: { reason: 'user_abort' } }]); }],
  ['unconfirmed archive', ({ worker }) => { delete worker.archivedAt; }],
  ['archived', ({ worker }) => { worker.archivedAt = new Date(NOW).toISOString(); }],
  ['unknown host', ({ worker }) => { delete worker.session.executionLocation; }],
  ['shared alias', ({ workspaces }) => { workspaces[0].sessionAliases = [DRAIN_2]; }],
  ['alias only', ({ worker }) => { worker.session.sessionId = OTHER; worker.sessionAliases = [DRAIN_2]; }],
  ['short original', ({ config, successor, wake }) => {
    successor.from = DRAIN_1.slice(0, 8);
    fs.writeFileSync(config, JSON.stringify({ drains: [{ repo: wake.repo, session: successor.from }] }));
  }],
  ['wrong original', ({ successor }) => { successor.from = OTHER; }],
  ['padded configured ID', ({ config, wake }) => {
    fs.writeFileSync(config, JSON.stringify({ drains: [{ repo: wake.repo, session: ` ${DRAIN_1}` }] }));
  }],
  ['original is the same row', ({ worker, workspaces }) => {
    workspaces.shift();
    worker.sessionAliases = [DRAIN_1];
  }],
  ['hidden predecessor alias', ({ worker, workspaces }) => {
    workspaces.shift();
    worker.aliases = [DRAIN_1];
  }],
  ['different destination', ({ successor }) => { successor.to = OTHER; }],
  ['candidate', ({ record }) => { record.targetGone = { candidate: { session: DRAIN_2 } }; }],
  ['held', ({ record }) => { record.hold = 'private'; }],
  ['missing watch', ({ record }) => { delete record.wakeWatch; }],
  ['stale predecessor', ({ successor }) => { successor.predecessor = DRAIN_2; }],
  ['malformed unconfirmed ID', ({ successor }) => { successor.unconfirmed = 'short'; }],
  ['pending recovery', ({ record }) => { record.recoverAt = new Date(NOW).toISOString(); }],
  ['stale watch', ({ watch }) => { watch.offeredSession = OTHER; }],
  ['altered legacy warning', ({ wake }) => { wake.message += ' private'; }],
]) test(`a legacy warning cannot authorize a serving successor: ${name}`, async (t) => {
  const poll = servingDrain(issuePoll(t), { digest: false, warning: true });
  poll.runner.fallback = OWNER;
  change(poll);
  poll.save();
  assert.equal((await poll.go()).lastDelivered, 0);
  assert.deepEqual(poll.app.sent, []);
  assert.ok(poll.reports.every((args) => args.includes('--error')));
});

for (const [name, change] of [
  ['interruption', ({ worker }) => { worker.session.wasInterrupted = true; }],
  ['workspace interruption', ({ worker }) => { worker.wasInterrupted = true; }],
  ['hidden predecessor alias', ({ worker, workspaces }) => {
    workspaces.shift();
    worker.session.sessionIds = [DRAIN_1];
  }],
  ['different route', ({ successor }) => { successor.from = OTHER; }],
  ['replacement with the same destination', ({ successor }) => { successor.at = new Date(NOW).toISOString(); }],
  ['pending target', ({ record }) => { record.targetGone = { candidate: { session: OTHER } }; }],
  ['missing warning proof', ({ watch }) => { delete watch.messageSha256; }],
  ['new host', ({ worker }) => { worker.session.hostId = 'other'; }],
  ['changed batch', ({ record }) => { record.pending = []; }],
]) test(`the serving successor is verified again before queue withdrawal: ${name}`, async (t) => {
  const poll = servingDrain(issuePoll(t), { warning: true });
  const { d, app, wake } = poll;
  const writes = [];
  let checked = false;
  d.exchange = async (messages, opts) => {
    const [m] = messages;
    if (m.type === 'get_session_queue') {
      checked = true;
      change(poll);
      poll.save();
      return [{ request_id: m.request_id, data: { items: [{ id: 'old', kind: 'message', source: 'user', display_text: wake.message }] } }];
    }
    if (m.type !== 'list_workspaces') writes.push(m.type);
    return app.exchange(messages, opts);
  };
  assert.match((await poll.go()).lastError, /held: issue-/);
  assert.equal(checked, true);
  assert.deepEqual(writes, []);
});

test('an uncertain send to the serving successor cannot be repeated or redirected', async (t) => {
  const { runner, go, sends, reports } = servingDrain(capturedIssue(t));
  runner.fallback = OWNER;
  assert.equal((await go()).lastDelivered, 0);
  assert.match((await go()).lastError, /held: issue-delivery-unknown/);
  assert.deepEqual(sends.map((m) => m.session_id), [DRAIN_2]);
  assert.ok(reports.every((args) => args.includes('--error')));
});

test('a changed serving route after a send holds its acknowledgement and never sends again', async (t) => {
  const poll = servingDrain(capturedIssue(t, (m) => {
    poll.successor.from = OTHER;
    poll.save();
    return [{ type: 'session_message_sent', request_id: m.request_id }];
  }));
  assert.match((await poll.go()).lastError, /held: issue-delivery-unknown/);
  assert.match((await poll.go()).lastError, /held: issue-delivery-unknown/);
  assert.deepEqual(poll.sends.map((m) => m.session_id), [DRAIN_2]);
  assert.deepEqual(poll.reports, []);
});

for (const reason of ['dispatch', 'unrelated', 'session', 'timeout', 'message ID']) test(`an issue error with ${reason} evidence cannot authorize a retry or fallback`, async (t) => {
  const { go, runner, sends } = capturedIssue(t, (m) => [
    ...(reason === 'dispatch' ? [{ type: 'session_dispatch_state', request_id: m.request_id, dispatch_may_have_started: true }] : []),
    { type: 'error', request_id: reason === 'unrelated' ? OTHER : m.request_id, session_id: reason === 'session' ? OTHER : m.session_id,
      ...(reason === 'message ID' ? { message_id: 'app-message' } : {}),
      message: reason === 'timeout' ? 'delivery timed out' : 'not found' },
  ]);
  runner.fallback = OWNER;
  await go();
  await go();
  assert.equal(sends.length, 1);
});

test('an exact issue receipt overrides an earlier refusal even if the ack fails and the history rotates', async (t) => {
  const { go, d, sends, land, reports, wake } = capturedIssue(t, (m) => [{ type: 'error', request_id: m.request_id, message: 'session not found' }],
    () => printed({ ok: true, changed: false }));
  await go();
  land();
  assert.match((await go()).lastError, /did not confirm/);
  assert.deepEqual(reports[1], wake.done);
  fs.unlinkSync(d.historyPath(DRAIN_1));
  await go();
  assert.equal(sends.length, 1);
});

test('an abandoned issue owner can be replaced to check a late receipt without retrying', async (t) => {
  const { go, file, land, sends, reports, wake } = capturedIssue(t);
  await go();
  const lock = `${file}.lock`;
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, `issue-12345-${DRAIN_1}`), '');
  t.mock.method(process, 'kill', (pid, signal) => {
    assert.deepEqual([pid, signal], [12345, 0]);
    throw Object.assign(new Error('gone'), { code: 'ESRCH' });
  });
  land();
  assert.equal((await go()).lastDelivered, 0);
  assert.deepEqual(reports[1], wake.done);
  assert.equal(sends.length, 1);
  assert.equal(fs.existsSync(lock), false);
});

test('Desk can decline an exact issue receipt without consuming the next acknowledgement', async (t) => {
  let answer;
  const { go, d, sends, reports, land, wake } = capturedIssue(t, null, () => ({ ...printed(answer), code: 0 }));
  await go();
  land();
  for (answer of [{ ok: true, changed: false }, { ok: false, changed: true }, { changed: true }]) {
    assert.match((await go()).lastError, /did not confirm/);
    const entry = readWakeDecisions(d.state).at(-1);
    assert.equal(entry.decision, 'held');
    assert.match(entry.reason, /^issue-ack-unconfirmed:/);
    assert.equal(entry.sentAt, undefined);
  }
  answer = { ok: true, changed: true };
  assert.equal((await go()).lastError, undefined);
  assert.deepEqual(reports.slice(1), [wake.done, wake.done, wake.done, wake.done]);
  assert.equal(sends.length, 1);
});

test('a failed pre-write retry stays spent after a restart', async (t) => {
  const { go, d, app, home } = issuePoll(t);
  const offline = realDeps({ copilotHome: home, state: d.state });
  let attempts = 0;
  d.exchange = (messages, opts) => {
    if (messages[0].type !== 'send_message') return app.exchange(messages, opts);
    attempts++;
    return offline.exchange(messages, opts);
  };
  await go();
  await go();
  assert.equal(attempts, 2);
  fs.rmSync(path.join(d.state, 'wake-runners.json'));
  d.exchange = app.exchange;
  assert.match((await go()).lastError, /held:/);
  assert.deepEqual(app.sent, []);
});

test('immediate issue fallback consumes the one retry and checks its own destination on a later poll', async (t) => {
  const { go, runner, home, wake, sends, land, reports } = capturedIssue(t, (m, number) => number === 1
    ? [{ type: 'error', request_id: m.request_id, message: 'session not found' }] : []);
  runner.fallback = OWNER;
  sessionHistory(home, OWNER, 'First turn.', { turned: true });
  await go();
  land({}, { session: DRAIN_1 });
  assert.match((await go()).lastError, /held:/);
  land();
  assert.equal((await go()).lastDelivered, 0);
  assert.deepEqual(sends.map((frame) => frame.session_id), [DRAIN_1, OWNER]);
  assert.deepEqual(reports.filter((argv) => !argv.includes('--error')), [wake.done]);
});

for (const phase of ['queue', 'reply', 'receipt']) test(`a replaced issue claim survives a stale ${phase} handle`, async (t) => {
  const { go, d, file, sends, writes, reports, land } = capturedIssue(t, (m) => {
    if (phase === 'reply') fs.writeFileSync(file, OTHER);
    return [{ type: 'error', request_id: m.request_id, message: 'session not found' }];
  });
  if (phase === 'receipt') {
    await go();
    land();
  }
  const exchange = d.exchange;
  let listed = 0;
  d.exchange = (messages, options) => {
    const [m] = messages;
    if ((phase === 'queue' && m.type === 'get_session_queue') || (phase === 'receipt' && m.type === 'list_workspaces' && ++listed === 2)) {
      fs.writeFileSync(file, OTHER);
    }
    return exchange(messages, options);
  };
  assert.match((await go()).lastError, /held:/);
  await go();
  assert.equal(fs.readFileSync(file, 'utf8'), OTHER);
  assert.equal(sends.length, phase === 'queue' ? 0 : 1);
  assert.deepEqual(writes, []);
  assert.ok(reports.every((argv) => argv.includes('--error')));
});

test('wakes status shows the shared pickup Shepherd did not send alongside the ordinary Desk wake it delivered', async (t) => {
  const repo = 'example/widgets';
  const at = new Date(NOW).toISOString();
  const updatedAt = '2026-11-16T15:58:00Z';
  const marker = '<!-- ouro-drain-status -->\n<!-- ouro-pickup 00000000-0000-4000-8000-000000000007';
  const pickup = {
    repo, number: 7, title: 'Repair a widget', updatedAt, seenAt: at, why: 'new issue',
    claimMarker: `${marker} claim -->`, answerMarker: `${marker} answer -->`, code: 'drains_pickup_unconfirmed',
    message: `Read ${repo}#7 and check who is working on it. Use the draining-issues skill. End your visible claim or answer with claimMarker or answerMarker, then check pickupState for the comment ID.`,
  };
  const status = [`issue drain ${repo} -> shared pickup (1 unconfirmed): last ok poll ${at} (lag 0s), 1 open`];
  const pickupState = { [repo]: [{ number: 7, updatedAt, offeredAt: at, status: 'unconfirmed', resume: ['poll', '--resume', `${repo}#7`] }] };
  const { go, runner, app, d, wake, reports, poll } = issuePoll(t);
  Object.assign(poll, { at, calls: 3, errors: [], status, pickupState, pickups: [pickup] });
  await go();
  const states = readWakeStates(d.state);
  assert.match(states.issues.lastError, /cannot deliver 1 shared pickup: example\/widgets#7.*drains status/);
  assert.deepEqual(states.issues.status, status);
  assert.deepEqual([states.issues.lastDelivered, states.issues.lastWakes], [1, 1]);
  assert.deepEqual(app.sent, [{ id: DRAIN_1, text: wake.message }]);
  assert.deepEqual(reports, [wake.done]);

  poll.wakes = [];
  poll.pickups = [];
  const next = await go();
  assert.equal(next.lastError, undefined);
  const logged = readWakeDecisions(d.state, { limit: 20 });
  const lines = wakeStatusLines([runner], readWakeStates(d.state), NOW, logged);
  assert.deepEqual(logged.map((entry) => entry.decision), ['undeliverable', 'delivered']);
  assert.ok(lines.some((line) => /undeliverable.*shared pickup.*example\/widgets#7.*drains status.*--config.*--state/.test(line)));
  assert.doesNotMatch(JSON.stringify([states, logged]), /ouro-pickup|Repair a widget|draining-issues/);

  poll.resumed = pickup;
  assert.match((await go()).lastError, /shared pickup.*example\/widgets#7/);
  poll.pickups = [{ ...pickup, number: 8 }];
  assert.match((await go()).lastError, /2 shared pickups: example\/widgets#8 and 1 more/);
  assert.deepEqual(app.sent, [{ id: DRAIN_1, text: wake.message }]);
  assert.deepEqual(reports, [wake.done]);
});

test('a shared pickup leaves an ordinary wake held with only its own reason in the callback', async () => {
  const w = world({ wakes: [{ message: 'earlier' }] });
  const previous = await w.go();
  w.output = printed({ pickups: [{ repo: 'example/widgets', number: 7 }], wakes: [{ message: 'waiting', done: ['ack'] }] });
  const held = await w.go(previous, NOW + 60_000);
  assert.match(held.lastError, /shared pickup.*could not deliver a wake: held:/);
  assert.deepEqual(held.open, previous.open);
  assert.deepEqual(w.sent, [[SESSION, 'earlier']]);
  assert.deepEqual(w.reports, [['ack', '--error', 'held: the wake sent 1 min ago has not reached the session yet']]);
});

test('malformed pickups cannot hide a wake failure, run a callback or leak private fields', async () => {
  for (const fields of [
    { pickups: null }, { pickups: { message: 'private' } }, { pickups: [null] },
    { pickups: [{ repo: 'private\ntext', number: 7, done: ['private'] }] },
    { pickups: [], resumed: { repo: '/private/path', number: 7, message: 'private' } },
  ]) {
    const w = world({ wakes: [{ message: 'ordinary', done: ['ack'] }], ...fields, status: ['poll complete'] },
      async () => ({ ok: false, error: 'socket closed' }));
    const state = await w.go();
    assert.match(state.lastError, /pickup.*socket closed/);
    assert.doesNotMatch(state.lastError, /private/);
    assert.deepEqual(state.status, ['poll complete']);
    assert.deepEqual(w.sent, [[SESSION, 'ordinary']]);
    assert.deepEqual(w.reports, [['ack', '--error', 'socket closed']]);
  }
});

test('an interrupted idle issue drain gets the actual Desk wake in one ordinary send', async (t) => {
  const { go, wake, app, d, reports } = issuePoll(t);
  const result = await go();
  assert.deepEqual(app.sent, [{ id: DRAIN_1, text: wake.message }]);
  assert.deepEqual(reports, [wake.done]);
  assert.equal(result.lastDelivered, 1);
  assert.equal(result.open[DRAIN_1].message, wake.message);
  assert.equal(readWakeDecisions(d.state)[0].decision, 'delivered');
});

test('an unanswered workspace lookup can use a fresh plain listing for the same issue drain', async (t) => {
  const { home, d, go, wake, reports, workspaces } = issuePoll(t);
  workspaces[0].archivedAt = null;
  let listings = 0;
  const app = await startFakeApp(home, { reply(m) {
    if (m.type === 'list_workspaces') {
      if (++listings === 2 || m.prefer_hydrated) return [];
      return [{ type: 'workspace_list', request_id: m.request_id, workspaces, hydration_complete: false }];
    }
    if (m.type === 'list_general_chat_sessions') return [{ type: 'general_chat_sessions_list', request_id: m.request_id, sessions: [] }];
    if (m.type === 'get_session_queue') return [{ type: 'session_queue', request_id: m.request_id, data: { items: [] } }];
  } });
  const held = heldExchange(home);
  t.after(async () => { held.close(); await app.close(); });
  d.exchange = (messages, opts) => held(messages, messages[0].type === 'list_workspaces' && listings === 1
    ? { ...opts, waitMs: 100 } : opts);
  d.exchange.supportsBeforeSend = true;
  const result = await go();
  assert.equal(result.lastDelivered, 1, result.lastError);
  assert.deepEqual(reports, [wake.done]);
  assert.deepEqual(app.received.filter((m) => m.type === 'send_message').map((m) => [m.session_id, m.prompt]), [[DRAIN_1, wake.message]]);
  assert.ok(listings >= 5, 'routing, timeout, fresh lookup, dispatch check and acknowledgement check');
});

function plainDispatch(t) {
  const poll = issuePoll(t);
  const { d, app, workspaces, wake } = poll;
  const [drain] = workspaces;
  drain.archivedAt = null;
  drain.session.isRunning = true;
  drain.session.wasInterrupted = false;
  const writes = [];
  let listings = 0;
  d.exchange = async (messages, opts) => {
    const [m] = messages;
    if (m.type === 'list_workspaces') {
      const frames = await app.exchange(messages, opts);
      if (++listings === 2) return [frames[1]];
      if (listings === 3) frames[0].hydration_complete = false;
      return frames;
    }
    if (m.type === 'get_session_queue') {
      poll.onQueue?.();
      return [{ request_id: m.request_id, data: { items: [{ id: 'old', kind: 'message', source: 'user', display_text: wake.message }] } }];
    }
    writes.push(m.type);
    return app.exchange(messages, opts);
  };
  return Object.assign(poll, { drain, writes });
}

test('a plain dispatch checks the offered batch, leaving unread siblings pending', async (t) => {
  const { go, wake, app, state, reports, drain } = plainDispatch(t);
  drain.projectSessionId = OTHER;
  drain.sessionAliases = [SESSION];
  const unread = { ...wake.events[0], number: 43, waitForRead: true };
  fs.writeFileSync(state, JSON.stringify({ [wake.repo]: { pending: [unread, ...wake.events] } }));
  const result = await go();
  assert.equal(result.lastDelivered, 1, result.lastError);
  assert.deepEqual(reports, [wake.done]);
  assert.match((await go()).lastError, /already claimed/);
  assert.deepEqual(app.sent, [{ id: DRAIN_1, text: wake.message }]);
});

test('one poll distinguishes three lookup outcomes for the same drain', async (t) => {
  const { go, wake, app, poll, state, config, d, workspaces } = issuePoll(t);
  const [drain] = workspaces;
  Object.assign(drain, { archivedAt: null, projectSessionId: OTHER });
  for (const [repo, id] of [['example/paper', '43b59ce0f57f1e10'], ['example/ink', 'ab1635b625279b4e']]) {
    poll.wakes.push({ ...wake, id, repo, message: wake.message.replace(wake.repo, repo), replaces: wake.replaces.replace(wake.repo, repo),
      done: wake.done.map((part) => part === wake.repo ? repo : part === wake.id ? id : part) });
  }
  fs.writeFileSync(config, JSON.stringify({ drains: poll.wakes.map(({ repo, session }) => ({ repo, session })) }));
  const states = Object.fromEntries(poll.wakes.map(({ repo, events }) => [repo, { pending: events }]));
  states['example/ink'].pending = [...wake.events, { ...wake.events[0], number: 43, waitForRead: true }];
  fs.writeFileSync(state, JSON.stringify(states));
  let listings = 0;
  d.exchange = async (messages, opts) => {
    if (messages[0].type === 'list_workspaces') {
      if (++listings === 2) throw new Error('private');
      if ([3, 4, 5].includes(listings)) return [{ type: 'general_chat_sessions_list', sessions: [] }];
    }
    return app.exchange(messages, opts);
  };
  assert.equal((await go()).lastDelivered, 1);
  const [failed, timeout, sent] = readWakeDecisions(d.state);
  assert.match(failed.reason, /^held: issue-list-unavailable:/);
  assert.match(timeout.reason, /^held: issue-list-timeout:/);
  assert.equal(sent.decision, 'delivered');
  assert.deepEqual(app.sent, [{ id: DRAIN_1, text: poll.wakes[2].message }]);
});

test('a replaced claim stops a plain dispatch without touching its replacement or calling Desk', async (t) => {
  const poll = plainDispatch(t);
  const { d, wake, go, writes, reports } = poll;
  const file = path.join(d.state, 'issue-wakes', wake.id);
  poll.onQueue = () => fs.writeFileSync(file, 'private replacement');
  assert.match((await go()).lastError, /held: issue-claim-changed:/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'private replacement');
  assert.deepEqual(writes, []);
  assert.deepEqual(reports, []);
});

for (const [index, [reason, change]] of [
  ['confirmation-missing', ({ drain }) => { delete drain.archivedAt; }],
  ['destination-changed', ({ drain }) => { drain.id = 'private'; }],
  ['destination-changed', ({ drain }) => { drain.projectSessionId = OTHER; }],
  ['pending-changed', ({ state, wake }) => { fs.writeFileSync(state, JSON.stringify({ [wake.repo]: { pending: [] } })); }],
  ['pending-changed', ({ state, wake }) => {
    fs.writeFileSync(state, JSON.stringify({ [wake.repo]: { pending: [...wake.events, { ...wake.events[0], number: 43, waitForRead: 'true' }] } }));
  }],
  ['pending-changed', ({ state, wake }) => {
    fs.writeFileSync(state, JSON.stringify({ [wake.repo]: { pending: [{ ...wake.events[0], waitForRead: true }] } }));
  }],
  ['drain-changed', ({ config, wake }) => { fs.writeFileSync(config, JSON.stringify({ drains: [{ repo: wake.repo, session: OTHER }] })); }],
].entries()) test(`a plain dispatch distinguishes issue-${reason} from a changed claim (case ${index + 1})`, async (t) => {
  const poll = plainDispatch(t);
  poll.onQueue = () => change(poll);
  const result = await poll.go();
  assert.deepEqual(poll.writes, []);
  checkIssueReason(poll, result, 'held', reason);
});

test('a prompt mismatch during a plain dispatch is not reported as a changed claim', async (t) => {
  const poll = plainDispatch(t);
  poll.wake.message += ' private';
  checkIssueReason(poll, await poll.go(), 'held', 'message');
  assert.deepEqual(poll.writes, []);
});

test('a running drain cannot take unknown wording without saved message evidence', async (t) => {
  const poll = issuePoll(t);
  poll.workspaces[0].archivedAt = null;
  Object.assign(poll.workspaces[0].session, { isRunning: true, wasInterrupted: false });
  poll.wake.message += ' private';
  poll.runner.fallback = OWNER;
  checkIssueReason(poll, await poll.go(), 'held', 'message');
});

for (const missing of ['archivedAt', 'isRunning', 'host']) {
  test(`a complete list after a plain one still needs the drain's ${missing}`, async (t) => {
    const poll = issuePoll(t);
    const { d, app, workspaces } = poll;
    const [drain] = workspaces;
    drain.archivedAt = null;
    let lists = 0;
    d.exchange = async (messages, opts) => {
      const frames = await app.exchange(messages, opts);
      if (messages[0].type === 'list_workspaces') {
        frames[0].hydration_complete = ++lists > 1;
        if (lists > 1) {
          if (missing === 'archivedAt') delete drain.archivedAt;
          if (missing === 'isRunning') delete drain.session.isRunning;
          if (missing === 'host') delete drain.session.executionLocation;
        }
      }
      return frames;
    };
    checkIssueReason(poll, await poll.go(), 'held', 'confirmation-missing');
  });
}

function savedOffer(poll) {
  const { wake, state } = poll;
  const watch = { id: wake.id, session: wake.session, offeredSession: wake.session, numbers: wake.events.map((e) => e.number),
    messageSha256: createHash('sha256').update(wake.message).digest('hex') };
  const record = { pending: wake.events, wakeWatch: watch };
  const save = () => fs.writeFileSync(state, JSON.stringify({ [wake.repo]: record }));
  save();
  return { record, watch, save };
}

test('a verified Desk message reaches the same interrupted drain once, including its review instructions', async (t) => {
  const poll = plainDispatch(t);
  const { go, wake, drain, reports, app } = poll;
  Object.assign(drain.session, { isRunning: false, wasInterrupted: true });
  wake.message += ' Review the ended hold before resuming: café.';
  savedOffer(poll);
  const result = await go();
  assert.equal(result.lastDelivered, 1, result.lastError);
  assert.deepEqual(reports, [wake.done]);
  assert.match((await go()).lastError, /already claimed/);
  assert.deepEqual(app.sent, [{ id: DRAIN_1, text: wake.message }]);
});

for (const [change, alter] of [
  ['bad digest', (watch) => { watch.messageSha256 = null; }],
  ['different prompt', (watch) => { watch.messageSha256 = 'a'.repeat(64); }],
  ['wrong batch', (watch) => { watch.id = 'private'; }],
  ['wrong destination', (watch) => { watch.offeredSession = OTHER; }],
  ['wrong session', (watch) => { watch.session = OTHER; }],
  ['wrong issues', (watch) => { watch.numbers = [43]; }],
]) test(`invalid Desk evidence cannot fall through to a legacy running drain: ${change}`, async (t) => {
  const poll = issuePoll(t);
  Object.assign(poll.workspaces[0].session, { isRunning: true, wasInterrupted: false });
  const { watch, save } = savedOffer(poll);
  alter(watch);
  save();
  poll.runner.fallback = OWNER;
  checkIssueReason(poll, await poll.go(), 'held', 'message');
});

for (const change of ['removed', 'replaced', 'pending']) test(`a saved Desk offer is checked again before withdrawing a queue item: ${change}`, async (t) => {
  const poll = plainDispatch(t);
  const { record, watch, save } = savedOffer(poll);
  poll.onQueue = () => {
    if (change === 'removed') delete watch.messageSha256;
    if (change === 'replaced') watch.messageSha256 = 'a'.repeat(64);
    if (change === 'pending') record.pending = [];
    save();
  };
  checkIssueReason(poll, await poll.go(), 'held', change === 'pending' ? 'pending-changed' : 'message');
  assert.deepEqual(poll.writes, []);
});

for (const [index, [reason, change]] of [
  ['confirmation-missing', ({ drain }) => { delete drain.archivedAt; }],
  ['confirmation-missing', ({ drain }) => { delete drain.session.executionLocation; }],
  ['message', ({ wake }) => { wake.message = 'Unrelated private text'; }],
  ['claim-owner', ({ config, wake }) => { fs.writeFileSync(config, JSON.stringify({ drains: [{ repo: wake.repo, session: wake.session, account: 'example', claimAs: 'other' }] })); }],
  ['successor-to', ({ record }) => { record.successor = { from: OTHER, to: DRAIN_1, unconfirmed: OTHER }; }],
  ['pending-changed', ({ record }) => { record.pending = []; }],
  ['drain-changed', ({ config, wake }) => { fs.writeFileSync(config, JSON.stringify({ drains: [{ repo: wake.repo, session: OTHER }] })); }],
].entries()) test(`a matching Desk digest alone cannot authorize a send: ${reason} (case ${index + 1})`, async (t) => {
  const poll = issuePoll(t);
  const [drain] = poll.workspaces;
  drain.archivedAt = null;
  Object.assign(drain.session, { isRunning: true, wasInterrupted: false });
  poll.wake.message += ' Check the review reminder.';
  const { record, save, watch } = savedOffer(poll);
  change({ ...poll, drain, record });
  watch.messageSha256 = createHash('sha256').update(poll.wake.message).digest('hex');
  save();
  checkIssueReason(poll, await poll.go(), 'held', reason);
});

test('a later offer with the same events cannot use an earlier message digest', async (t) => {
  const poll = plainDispatch(t);
  const { wake, go, app, reports } = poll;
  wake.message += ' Check this review.';
  savedOffer(poll);
  wake.message += ' The earlier session may already have seen it.';
  checkIssueReason(poll, await go(), 'held', 'message');
  savedOffer(poll);
  assert.equal((await go()).lastDelivered, 1);
  assert.deepEqual(app.sent, [{ id: DRAIN_1, text: wake.message }]);
  assert.deepEqual(reports.at(-1), wake.done);
});

for (const direction of ['full to short', 'short to full', 'short retained', 'same prefix', 'full']) {
  test(`the saved alert identity cannot substitute for a full drain destination: ${direction}`, async (t) => {
    const poll = issuePoll(t);
    const { wake, config, workspaces, app, go, reports } = poll;
    const [drain] = workspaces;
    drain.archivedAt = null;
    drain.session.wasInterrupted = false;
    const prefix = DRAIN_1.slice(0, 8);
    const { watch, save } = savedOffer(poll);
    if (direction === 'short to full') {
      watch.session = watch.offeredSession = prefix;
      save();
      watch.session = watch.offeredSession = DRAIN_1;
    }
    if (direction === 'full to short') {
      watch.offeredSession = wake.session = prefix;
      wake.done[7] = `--session=${prefix}`;
      fs.writeFileSync(config, JSON.stringify({ drains: [{ repo: wake.repo, session: prefix }] }));
    }
    if (direction === 'short retained') watch.session = prefix;
    if (direction === 'same prefix') watch.session = `${prefix}${DRAIN_2.slice(8)}`;
    save();
    const result = await go();
    if (direction === 'full' || direction === 'short to full') {
      assert.equal(result.lastDelivered, 1, result.lastError);
      assert.deepEqual(app.sent, [{ id: DRAIN_1, text: wake.message }]);
      assert.deepEqual(reports, [wake.done]);
    } else {
      assert.deepEqual(app.sent, []);
      assert.match(result.lastError, /held: issue-(session|message):/);
    }
  });
}

for (const [problem, change] of [
  ['missing host', ([w]) => { delete w.session.executionLocation; }],
  ['conflicting host', ([w]) => { w.hostId = 'other'; }],
  ['missing archive state', ([w]) => { delete w.archivedAt; }],
  ['conflicting archive state', ([w]) => { w.session.isArchived = true; }],
  ['archived target', ([w]) => { w.archivedAt = new Date(NOW).toISOString(); }],
  ['conflicting session', ([w]) => { w.activeSessionId = OTHER; }],
  ['conflicting project', ([w]) => { w.projectSessionId = OTHER; w.session.projectSessionId = OWNER; }],
  ['unknown running state', ([w]) => { delete w.session.isRunning; }],
  ['missing session', (ws) => { ws.shift(); }],
  ['prefix only', ([w]) => { w.session.sessionId += '-longer'; }],
  ['shared alias', (ws, chats) => { chats.push({ id: OTHER, sessionAliases: [DRAIN_1] }); }],
  ['incomplete chat list', (_ws, _chats, frame) => { frame.hasMore = true; }],
]) test(`a plain drain listing holds without using the owner: ${problem}`, async (t) => {
  const { d, runner, app, workspaces, go, reports } = issuePoll(t);
  runner.fallback = OWNER;
  const chats = [];
  const chatList = { type: 'general_chat_sessions_list', sessions: chats };
  workspaces[0].archivedAt = null;
  Object.assign(workspaces[0].session, { wasInterrupted: false, isRunning: true });
  change(workspaces, chats, chatList);
  const writes = [];
  d.exchange = async (messages, opts) => {
    const [m] = messages;
    if (m.type === 'list_workspaces') return [{ type: 'workspace_list', workspaces, hydration_complete: false }, chatList];
    if (m.type !== 'get_session_queue') writes.push(m.type);
    return app.exchange(messages, opts);
  };
  const result = await go();
  assert.match(result.lastError, /held: issue-/);
  assert.deepEqual(writes, []);
  assert.equal(reports[0].at(-2), '--error');
});

for (const fault of ['ack-batch', 'prefix']) test(`a malformed offer cannot reach a running drain or call an unverified callback: ${fault}`, async (t) => {
  const poll = issuePoll(t);
  const { wake, workspaces, runner, app, go, reports } = poll;
  workspaces[0].archivedAt = null;
  Object.assign(workspaces[0].session, { isRunning: true, wasInterrupted: false });
  savedOffer(poll);
  runner.fallback = OWNER;
  if (fault === 'ack-batch') wake.done[6] = 'private';
  else wake.replaces = wake.message = 'private';
  assert.match((await go()).lastError, new RegExp(`held: issue-${fault}:`));
  assert.deepEqual(app.sent, []);
  assert.deepEqual(reports, []);
});

test('an unread sibling becoming deliverable stops a running legacy drain before queue withdrawal', async (t) => {
  const poll = issuePoll(t);
  const { workspaces, wake, state, d, app } = poll;
  Object.assign(workspaces[0].session, { isRunning: true, wasInterrupted: false });
  const sibling = { ...wake.events[0], number: 43, waitForRead: true };
  const save = () => fs.writeFileSync(state, JSON.stringify({ [wake.repo]: { pending: [...wake.events, sibling] } }));
  save();
  const writes = [];
  d.exchange = async (messages, opts) => {
    const [m] = messages;
    if (m.type === 'get_session_queue') {
      delete sibling.waitForRead;
      save();
      return [{ request_id: m.request_id, data: { items: [{ id: 'old', kind: 'message', source: 'user', display_text: wake.message }] } }];
    }
    if (m.type !== 'list_workspaces') writes.push(m.type);
    return app.exchange(messages, opts);
  };
  const result = await poll.go();
  assert.deepEqual(writes, []);
  checkIssueReason(poll, result, 'held', 'pending-changed');
});

for (const refused of [true, false]) test(`a missing saved digest cannot authorize recovery (refused: ${refused})`, async (t) => {
  const poll = capturedIssue(t, (m) => refused ? [{ type: 'error', request_id: m.request_id, message: 'session not found' }] : []);
  const { go, workspaces, land, sends, reports } = poll;
  workspaces[0].archivedAt = null;
  const { watch, save } = savedOffer(poll);
  await go();
  if (!refused) land();
  delete watch.messageSha256;
  save();
  assert.match((await go()).lastError, /held:/);
  assert.equal(sends.length, 1);
  assert.ok(reports.every((argv) => argv.includes('--error')));
});

for (const confirmed of [true, false]) test(`a witnessed refusal checks the fallback before spending a retry (confirmed: ${confirmed})`, async (t) => {
  const poll = capturedIssue(t, (m, count) => count === 1 ? [{ type: 'error', request_id: m.request_id, message: 'session not found' }]
    : [{ type: 'session_message_sent', request_id: m.request_id }]);
  const { go, workspaces, runner, sends, reports, file, wake } = poll;
  workspaces[0].archivedAt = null;
  if (confirmed) workspaces[1].archivedAt = null;
  savedOffer(poll);
  runner.fallback = OWNER;
  const result = await go();
  assert.deepEqual(sends.map((m) => m.session_id), confirmed ? [DRAIN_1, OWNER] : [DRAIN_1]);
  if (confirmed) assert.deepEqual(reports, [wake.done]);
  else {
    assert.match(result.lastError, /issue-confirmation-missing/);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).data.attempt, 1);
  }
});

test('a new Desk hold blocks an otherwise unchanged claim before any queue write', async (t) => {
  const poll = plainDispatch(t);
  const { record, save } = savedOffer(poll);
  const { wake, config } = poll;
  fs.writeFileSync(config, JSON.stringify({ drains: [{ repo: wake.repo, session: wake.session, account: 'example', claimAs: 'worker' }] }));
  record.claimOwner = JSON.stringify(['example', 'worker', wake.session]);
  save();
  poll.onQueue = () => { record.hold = 'private'; save(); };
  checkIssueReason(poll, await poll.go(), 'held', 'drain-held');
  assert.deepEqual(poll.writes, []);
});

test('a drain retries a silent workspace request only once and needs both lists again', async (t) => {
  const { go, app, d, workspaces } = issuePoll(t);
  workspaces[0].archivedAt = null;
  let lists = 0;
  d.exchange = async (messages, opts) => {
    if (messages[0].type !== 'list_workspaces') return app.exchange(messages, opts);
    return ++lists === 1 ? [{ type: 'general_chat_sessions_list', sessions: [] }] : [{ type: 'workspace_list', workspaces }];
  };
  assert.match((await go()).lastError, /held: issue-list-timeout: .*chat/);
  assert.equal(lists, 2);
  assert.deepEqual(app.sent, []);
});

test('a second listing cannot erase a chat that also claimed the drain ID', async (t) => {
  const { go, app, d, workspaces } = issuePoll(t);
  workspaces[0].archivedAt = null;
  let first = true;
  d.exchange = async (messages, opts) => {
    if (!first) return app.exchange(messages, opts);
    first = false;
    return [{ type: 'general_chat_sessions_list', sessions: [{ id: OTHER, sessionAliases: [DRAIN_1] }] }];
  };
  assert.match((await go()).lastError, /held: issue-/);
  assert.deepEqual(app.sent, []);
});

for (const prior of ['same', 'shared', 'remote', 'archived', 'different owner']) {
  test(`a retry checks the earlier chat evidence for a chat drain: ${prior}`, async (t) => {
    const { go, app, d, wake } = issuePoll(t);
    const chat = { id: DRAIN_1, executionLocation: 'local', archivedAt: null, isRunning: false };
    const earlier = [{ ...chat }];
    if (prior === 'shared') earlier.push({ id: OTHER, sessionAliases: [DRAIN_1] });
    if (prior === 'remote') earlier[0].executionLocation = 'remote';
    if (prior === 'archived') earlier[0].archivedAt = new Date(NOW).toISOString();
    if (prior === 'different owner') earlier[0] = { ...chat, id: OTHER, sessionAliases: [DRAIN_1] };
    let lists = 0;
    d.exchange = async (messages, opts) => {
      if (messages[0].type !== 'list_workspaces') return app.exchange(messages, opts);
      if (++lists === 1) return [{ type: 'general_chat_sessions_list', sessions: earlier }];
      return [{ type: 'workspace_list', workspaces: [] }, { type: 'general_chat_sessions_list', sessions: [chat] }];
    };
    const result = await go();
    if (prior === 'same') assert.deepEqual(app.sent, [{ id: DRAIN_1, text: wake.message }]);
    else {
      assert.match(result.lastError, /held: issue-/);
      assert.deepEqual(app.sent, []);
    }
  });
}

test('an unfinished workspace cannot hide a verified drain or share its address', async (t) => {
  const { go, wake, workspaces, app, reports } = issuePoll(t);
  workspaces[0].archivedAt = null;
  const unfinished = { id: 'building', session: {}, sessionAliases: [DRAIN_1] };
  workspaces.push(unfinished);
  assert.match((await go()).lastError, /held: issue-identity-shared/);
  unfinished.sessionAliases = [OTHER];
  unfinished.session.isRunning = true;
  assert.match((await go()).lastError, /held: issue-list-running/);
  delete unfinished.session;
  assert.equal((await go()).lastDelivered, 1);
  assert.deepEqual(app.sent, [{ id: DRAIN_1, text: wake.message }]);
  assert.deepEqual(reports.at(-1), wake.done);
});

for (const change of ['remote', 'unknown archive state', 'moved']) {
  test(`a running drain verified on a plain list is checked again before writing: ${change}`, async (t) => {
    const { go, workspaces, app, d, wake } = issuePoll(t);
    const [drain] = workspaces;
    drain.archivedAt = null;
    Object.assign(drain.session, { isRunning: true, wasInterrupted: false });
    const writes = [];
    let changed = false;
    d.exchange = async (messages, opts) => {
      const [m] = messages;
      if (m.type === 'get_session_queue') {
        changed = true;
        if (change === 'remote') drain.session.hostId = 'other';
        if (change === 'unknown archive state') delete drain.archivedAt;
        if (change === 'moved') drain.id = 'moved';
        return [{ request_id: m.request_id, data: { items: [{ id: 'old', kind: 'message', source: 'user', display_text: wake.message }] } }];
      }
      if (m.type !== 'list_workspaces') writes.push(m.type);
      const frames = await app.exchange(messages, opts);
      if (!changed) frames[0].hydration_complete = false;
      return frames;
    };
    assert.match((await go()).lastError, /held: issue-/);
    assert.equal(changed, true);
    assert.deepEqual(writes, []);
  });
}

test('a mixed poll keeps the drain lookup separate from ordinary wakes', async (t) => {
  const { go, workspaces, app, poll, wake } = issuePoll(t);
  workspaces[0].archivedAt = null;
  workspaces.push({ id: 'building' });
  poll.wakes.push({ session: OWNER, message: 'Ordinary wake' });
  assert.equal((await go()).lastDelivered, 2);
  assert.deepEqual(app.sent, [{ id: DRAIN_1, text: wake.message }, { id: OWNER, text: 'Ordinary wake' }]);
});

test('a stopped plain drain keeps its name and ID out of the hold reason', async (t) => {
  const poll = issuePoll(t);
  poll.workspaces[0].archivedAt = null;
  poll.workspaces.push({ id: 'building' });
  poll.d.historySize = () => 501 * 1024 * 1024;
  checkIssueReason(poll, await poll.go(), 'held', 'stopped');
});

for (const [index, [reason, responses]] of [
  ['list-refused', ([w]) => [{ type: 'error', request_id: w.request_id, message: 'private' }]],
  ['list-refused', (_messages, [w, c]) => [{ ...w, ok: false, error: 'private' }, c]],
  ['list-unavailable', () => [{ type: 'socket_error', message: 'private' }]],
  ['list-multiple', (_messages, [w, c]) => [w, w, c]],
  ['list-mismatch', ([w], [ws, c]) => [ws, { ...c, request_id: w.request_id }]],
  ['list-incomplete', (_messages, [w]) => [{ ...w, partial: true }]],
].entries()) test(`a drain lookup reports issue-${reason} without retrying or exposing the reply (case ${index + 1})`, async (t) => {
  const poll = issuePoll(t);
  const { d, app, runner } = poll;
  runner.fallback = OWNER;
  let lists = 0;
  d.exchange = async (messages, opts) => {
    const frames = await app.exchange(messages, opts);
    if (messages[0].type === 'list_workspaces' && ++lists === 2) return responses(messages, frames);
    return frames;
  };
  checkIssueReason(poll, await poll.go(), 'held', reason);
  assert.equal(lists, 2);
});

for (const interrupted of [false, true]) test(`a mixed Desk receipt poll sends the named batch only once (interrupted: ${interrupted})`, async (t) => {
  const { runner, config, state, workspaces, poll, go, wake, reports, app } = issuePoll(t, () => ({ ok: false, error: 'ack unavailable' }));
  workspaces[0].session.wasInterrupted = interrupted;
  runner.command.push('--pickup-receipts', '--config', config, '--state', state);
  poll.pickups = [{ repo: 'example/widgets', number: 7, message: 'Shared pickup', ack: ['unused'] }];
  const first = await go();
  assert.match(first.lastError, /cannot deliver 1 shared pickup: example\/widgets#7/);
  assert.deepEqual(reports, [wake.done]);
  const second = await go();
  assert.deepEqual([first.lastDelivered, second.lastDelivered], [1, 0]);
  assert.match(second.lastError, /already claimed/);
  assert.deepEqual(app.sent, [{ id: DRAIN_1, text: wake.message }]);
});

const remoteWorkspace = () => ({
  id: 'remote-workspace', hostId: 'other', sessionAliases: [DRAIN_2],
  session: { sessionId: DRAIN_2, isRunning: false, executionLocation: { remote: { host_id: 'other' } } },
});
const emptyWorkspace = () => ({ id: 'empty', hostId: 'local', session: null, sessionAliases: ['empty', OTHER] });

for (const [kind, other] of [['remote', remoteWorkspace], ['sessionless', emptyWorkspace]]) {
  for (const interrupted of [false, true]) test(`an unrelated ${kind} workspace cannot block an idle issue drain (interrupted: ${interrupted})`, async (t) => {
    const { workspaces, app, wake, go, reports, d } = issuePoll(t);
    workspaces[0].session.wasInterrupted = interrupted;
    workspaces.push(other());
    await go();
    assert.equal(readWakeDecisions(d.state)[0].decision, 'delivered');
    assert.deepEqual(reports, [wake.done]);
    assert.match((await go()).lastError, /already claimed/);
    assert.deepEqual(app.sent, [{ id: DRAIN_1, text: wake.message }]);
  });
}

test('a direct Desk poll can name its current drain by full project-session id', async (t) => {
  const { go, runner, wake, workspaces, app, config, state } = issuePoll(t);
  const project = '88888888-0000-4000-8000-000000000008';
  workspaces[0].id = project;
  wake.session = project;
  wake.done[7] = `--session=${project}`;
  runner.command = [...wake.done.slice(0, 2), '--json', 'poll', '--config', config, `--state=${state}`];
  fs.writeFileSync(config, JSON.stringify({ drains: [{ repo: wake.repo, session: project }] }));
  assert.equal((await go()).lastDelivered, 1);
  assert.deepEqual(app.sent, [{ id: DRAIN_1, text: wake.message }]);
});

function checkIssueReason({ d, app, reports, wake, runner }, result, decision, token) {
  const [entry] = readWakeDecisions(d.state);
  assert.equal(entry.decision, decision);
  assert.match(entry.reason, new RegExp(`^${decision === 'held' ? 'held: ' : ''}issue-${token}: .+`));
  assert.doesNotMatch(entry.reason, /example\/|Worker|private|\.json|[0-9a-f]{8}/);
  assert.ok(wakeStatusLines([runner], { issues: result }, NOW, [entry]).at(-1).includes(entry.reason));
  assert.deepEqual(reports, wake.done ? [[...wake.done, '--error', entry.reason]] : []);
  assert.deepEqual(app.sent, []);
}

for (const [kind, remoteFirst, localAlias, dbAlias] of [
  ['configured alias, remote first', true, OTHER],
  ['configured alias, local first', false, OTHER],
  ['selected session ID', true, DRAIN_2],
  ['selected session ID from a database alias', true, DRAIN_2, true],
]) test(`an ordinary issue wake holds before routing a shared ${kind}`, async (t) => {
  const poll = issuePoll(t);
  const { workspaces, wake, runner, config, d, app } = poll;
  workspaces[0].session.wasInterrupted = false;
  workspaces[0].sessionAliases = [localAlias];
  const remote = remoteWorkspace();
  if (dbAlias) {
    d.sql = async (q) => q.includes('workspace_session_aliases') ? [{ alias_id: OTHER, session_id: DRAIN_2 }] : [];
  } else remote.sessionAliases = [OTHER];
  if (remoteFirst) workspaces.unshift(remote);
  else workspaces.push(remote);
  wake.session = OTHER;
  wake.done[7] = `--session=${OTHER}`;
  fs.writeFileSync(config, JSON.stringify({ drains: [{ repo: wake.repo, session: OTHER }] }));
  runner.fallback = OWNER;
  const requests = [];
  d.exchange = async (messages, opts) => {
    requests.push(...messages.map((m) => m.type));
    return app.exchange(messages, opts);
  };
  checkIssueReason(poll, await poll.go(), 'held', 'identity-shared');
  assert.deepEqual(requests, ['list_workspaces', 'list_general_chat_sessions']);
  assert.equal(fs.existsSync(path.join(d.state, 'issue-wakes', wake.id)), false);
});

test('a selected row absent from the verified session IDs has its own hold reason', async (t) => {
  const { d, wake } = issuePoll(t);
  const deps = runnerDeps(d, NOW);
  const listed = await deps.listSessions();
  listed[0] = { ...listed[0], id: OTHER, aliases: [DRAIN_1] };
  const result = await deps.resolveTarget(listed, wake, { check: () => null });
  assert.equal(result.hold, true);
  assert.match(result.reason, /^issue-identity-missing: /);
});

test('an ordinary issue wake can still queue behind a running drain', async (t) => {
  const { workspaces, wake, runner, d, app, go } = issuePoll(t);
  workspaces[0].session.wasInterrupted = false;
  workspaces[0].session.isRunning = true;
  workspaces.push(remoteWorkspace());
  runner.delivery = 'enqueue';
  const modes = [];
  d.exchange = async (messages, opts) => {
    for (const m of messages) if (m.type === 'send_message') modes.push(m.delivery_mode);
    return app.exchange(messages, opts);
  };
  assert.equal((await go()).lastDelivered, 1);
  assert.deepEqual(app.sent, [{ id: DRAIN_1, text: wake.message }]);
  assert.deepEqual(modes, ['enqueue']);
});

for (const phase of ['second listing', 'queue lookup']) for (const remoteFirst of [false, true]) {
  test(`a running drain holds a shared alias at ${phase} (remote first: ${remoteFirst})`, async (t) => {
    const poll = issuePoll(t);
    const { workspaces, wake, runner, config, d, app } = poll;
    Object.assign(workspaces[0].session, { wasInterrupted: false, isRunning: true });
    workspaces[0].sessionAliases = [OTHER];
    wake.session = OTHER;
    wake.done[7] = `--session=${OTHER}`;
    fs.writeFileSync(config, JSON.stringify({ drains: [{ repo: wake.repo, session: OTHER }] }));
    runner.delivery = 'enqueue';
    runner.fallback = OWNER;
    const writes = [];
    let listings = 0;
    d.exchange = async (messages, opts) => {
      const [m] = messages;
      if (m.type === 'list_workspaces') listings++;
      if (phase === 'second listing' ? m.type === 'list_workspaces' && listings === 2 : m.type === 'get_session_queue') {
        const remote = { ...remoteWorkspace(), sessionAliases: [OTHER] };
        if (remoteFirst) workspaces.unshift(remote);
        else workspaces.push(remote);
      }
      if (m.type === 'get_session_queue') {
        return [{ request_id: m.request_id, data: { items: [{ id: 'old', kind: 'message', source: 'user', display_text: wake.message }] } }];
      }
      if (['remove_session_queue_item', 'send_message', 'set_session_model'].includes(m.type)) writes.push(m.type);
      return app.exchange(messages, opts);
    };
    const result = await poll.go();
    assert.deepEqual(writes, []);
    checkIssueReason(poll, result, 'held', 'identity-shared');
    assert.equal(fs.existsSync(path.join(d.state, 'issue-wakes', wake.id)), false);
  });
}

for (const successor of [true, false]) test(`an archived drain still routes an issue batch to its ${successor ? 'successor' : 'fallback'}`, async (t) => {
  const { workspaces, runner, home, app, go, reports, wake } = issuePoll(t);
  workspaces[0].archivedAt = new Date(NOW).toISOString();
  runner.fallback = OWNER;
  if (successor) {
    workspaces.push(lane(DRAIN_2, 'Next worker'));
    sessionHistory(home, DRAIN_2, `Succeeds: ${DRAIN_1}`, { turned: true });
  }
  assert.equal((await go()).lastDelivered, 1);
  assert.deepEqual(app.sent.map(({ id }) => id), [successor ? DRAIN_2 : OWNER]);
  assert.deepEqual(reports, [wake.done]);
});

for (const [token, change] of [
  ['role', (w) => { w.role = 'Worker'; }],
  ['schedule', (w) => { w.name = 'schedule'; }],
  ['manifest', (w) => { w.occurrence = 'other'; }],
  ['ack-missing', (w) => { delete w.done; }],
  ['repo', (w) => { w.repo = 'private'; }],
  ['session', (w) => { w.session = DRAIN_1.slice(0, 8); }],
  ['id', (w) => { delete w.id; }],
  ['id-empty', (w) => { w.id = ''; }],
  ['events', (w) => { delete w.events; }],
  ['events-empty', (w) => { w.events = []; }],
  ['number', (w) => { w.events[0].number = 1.5; }],
  ['number-range', (w) => { w.events[0].number = 0; }],
  ['title', (w) => { delete w.events[0].title; }],
  ['prefix', (w) => { w.replaces = 'private'; }],
  ['digest', (w) => { w.id = w.done[6] = 'feedfeedfeedfeed'; }],
  ['poll-missing', (_, argv) => { argv.length = 1; }],
  ['poll-node', (_, argv) => { argv[0] = 'other'; }],
  ['ack-script', (w) => { w.done[1] = '/other/run.mjs'; }],
  ['ack-path', (w) => { w.done[1] = 'private/mcp/scripts/drains.js'; }],
  ['poll-script', (_, argv) => { argv[1] = '/other/run.mjs'; }],
  ['poll-arguments', (_, argv) => { argv.push('--private'); }],
  ['poll-arguments', (_, argv) => { argv.push('--pickup-receipts', '--private'); }],
  ['poll-arguments', (_, argv) => { argv.push('--pickup-receipts', '--resume', 'example/widgets#7'); }],
  ['poll-arguments', (_, argv) => { argv.push('--pickup-receipts=false'); }],
  ['poll-arity', (_, argv) => { argv.push('--pickup-receipts', 'true'); }],
  ['poll-arity', (_, argv) => { argv.splice(2, 0, 'schedule'); }],
  ['poll-action', (_, argv) => { argv[2] = 'status'; }],
  ['ack-node', (w) => { w.done[0] = 'other'; }],
  ['ack-arity', (w) => { w.done.push('--private'); }],
  ['ack-action', (w) => { w.done[2] = 'status'; }],
  ['ack-repo-flag', (w) => { w.done[3] = '--private'; }],
  ['ack-wake-flag', (w) => { w.done[5] = '--private'; }],
  ['ack-session-flag', (w) => { w.done[7] = `--private=${DRAIN_1}`; }],
  ['ack-config-flag', (w) => { w.done[8] = '--private'; }],
  ['ack-state-flag', (w) => { w.done[10] = '--private'; }],
  ['ack-repo', (w) => { w.done[4] = 'example/other'; }],
  ['ack-batch', (w) => { w.done[6] = 'other'; }],
  ['ack-session', (w) => { w.done[7] = `--session=${OWNER}`; }],
  ['ack-config', (w) => { w.done[9] += '.old'; }],
  ['ack-state', (w) => { w.done[11] += '.old'; }],
  ['message', (w) => { w.message = `${w.replaces} #42 Unrelated task. Drain them.`; }],
]) test(`an interrupted drain reports issue-${token} without lifting the stop`, async (t) => {
  const poll = issuePoll(t);
  change(poll.wake, poll.runner.command);
  const result = await poll.go();
  assert.match(result.lastError, /interrupted/);
  checkIssueReason(poll, result, 'undeliverable', token);
});

test('an interrupted successor stays stopped even when Desk names it directly in the poll and ack', async (t) => {
  const { go, wake, state, workspaces, home, app, d } = issuePoll(t);
  fs.writeFileSync(state, JSON.stringify({ [wake.repo]: { pending: wake.events, successor: { from: DRAIN_1, to: DRAIN_2 } } }));
  assert.match((await go()).lastError, /interrupted/);
  workspaces.push(lane(DRAIN_2, 'Next worker', { wasInterrupted: true }));
  sessionHistory(home, DRAIN_2, `Succeeds: ${DRAIN_1}`, { turned: true });
  assert.match((await go()).lastError, /issue-handoff: .*interrupted/);
  assert.equal(readWakeDecisions(d.state).at(-1).resolvedSession, DRAIN_2);
  wake.session = DRAIN_2;
  wake.done[7] = `--session=${DRAIN_2}`;
  assert.match((await go()).lastError, /issue-stopped: .*interrupted/);
  assert.equal(readWakeDecisions(d.state).at(-1).resolvedSession, DRAIN_2);
  assert.deepEqual(app.sent, []);
});

test('an interrupted remote drain cannot use the local issue exception', async (t) => {
  const poll = issuePoll(t);
  poll.workspaces[0].hostId = 'elsewhere';
  checkIssueReason(poll, await poll.go(), 'undeliverable', 'row-remote');
});

test('a Desk successor warning cannot bypass the previous issue batch reservation', async (t) => {
  const { go, wake, state, workspaces, app } = issuePoll(t, () => ({ ok: false, error: 'ack unavailable' }));
  assert.equal((await go()).lastDelivered, 1);
  workspaces.push(lane(DRAIN_2, 'Next worker'));
  fs.writeFileSync(state, JSON.stringify({ [wake.repo]: {
    pending: wake.events, successor: { from: DRAIN_1, to: DRAIN_2, predecessor: DRAIN_1, unconfirmed: DRAIN_1 },
  } }));
  wake.session = DRAIN_2;
  wake.done[7] = `--session=${DRAIN_2}`;
  wake.message += ` Session ${DRAIN_1} may already have seen some of these: the app would not resume it to confirm delivery (history_preserved), so check each issue's latest comments and labels before acting on it.`;
  assert.match((await go()).lastError, /held:/);
  assert.match((await go()).lastError, /held:/);
  workspaces.at(-1).session.wasInterrupted = true;
  assert.match((await go()).lastError, /interrupted/);
  assert.deepEqual(app.sent.map((send) => send.id), [DRAIN_1]);
});

for (const [index, [reason, alter]] of [
  ['list-unavailable', ({ d }) => { d.exchange = async () => { throw new Error('private'); }; }],
  ['list-archive', ({ workspaces }) => { workspaces[0].session.archivedAt = new Date(NOW).toISOString(); }],
  ['list-host', ({ workspaces }) => { workspaces.push({ ...remoteWorkspace(), hostId: 'wrong' }); }],
  ['list-host', ({ workspaces }) => {
    const other = remoteWorkspace();
    other.session.hostId = 'local';
    workspaces.push(other);
  }],
  ['list-host', ({ workspaces }) => {
    const other = remoteWorkspace();
    other.hostId = other.session.executionLocation.remote.host_id = '  ';
    workspaces.push(other);
  }],
  ['list-host', ({ workspaces }) => { workspaces.push({ ...remoteWorkspace(), executionLocation: 'local' }); }],
  ['list-host', ({ workspaces }) => {
    const other = remoteWorkspace();
    other.session.executionLocation.local = true;
    workspaces.push(other);
  }],
  ['list-host', ({ workspaces }) => { workspaces[0].session.executionLocation = { remote: { host_id: 'other' } }; }],
  ['list-running', ({ workspaces }) => { workspaces.push({ ...emptyWorkspace(), isRunning: true }); }],
  ['list-sessionless', ({ workspaces }) => { workspaces.push({ ...emptyWorkspace(), sessionId: DRAIN_1 }); }],
  ['list-duplicate', ({ workspaces }) => { workspaces.push({ ...workspaces[0] }); }],
  ['list-session', ({ workspaces }) => { workspaces.push({ id: 'other', session: true }); }],
  ['list-id', ({ workspaces }) => { workspaces.push({ ...emptyWorkspace(), sessionAliases: [null] }); }],
  ['list-id', ({ workspaces }) => { workspaces[0].session.sessionId = 'not an id'; }],
  ['list-unidentified', ({ workspaces }) => { workspaces.push({ id: 'other' }); }],
  ['list-incomplete', ({ d, app }) => {
    d.exchange = async (...args) => (await app.exchange(...args)).map((f) => ({ ...f, partial: true }));
  }],
  ['list-incomplete', ({ d, app }) => {
    d.exchange = async (...args) => (await app.exchange(...args)).map((f) => ({ ...f, hasMore: true }));
  }],
  ['list-incomplete', ({ d, app, workspaces }) => {
    workspaces.shift();
    d.exchange = async (...args) => {
      d.exchange = app.exchange;
      return (await app.exchange(...args)).map((f) => ({ ...f, truncated: true }));
    };
  }],
  ['identity-shared', ({ workspaces }) => { workspaces.push({ ...emptyWorkspace(), sessionAliases: ['empty', DRAIN_1] }); }],
  ['identity-shared', ({ workspaces }) => { workspaces.push({ ...remoteWorkspace(), sessionAliases: [workspaces[0].id] }); }],
  ['host-remote', ({ workspaces }) => { workspaces[0].session.hostId = 'elsewhere'; }],
  ['host-remote', ({ workspaces }) => { workspaces[0].executionLocation = 'cloud'; }],
  ['host-remote', ({ workspaces }) => { workspaces[0].hostId = 'elsewhere'; }],
  ['workspace-changed', ({ workspaces }) => { workspaces[0].id = 'different-workspace'; }],
  ['project-changed', ({ workspaces }) => { workspaces[0].projectSessionId = 'different-project'; }],
  ['session-missing', ({ workspaces }) => { workspaces[0].session.sessionId = DRAIN_2; }],
  ['session-changed', ({ workspaces }) => {
    workspaces[0].session.sessionId = DRAIN_2;
    workspaces[0].sessionAliases = [DRAIN_1];
  }],
  ['redirected', ({ workspaces, home }) => {
    workspaces.push(lane(DRAIN_2, 'Next worker'));
    sessionHistory(home, DRAIN_2, `Succeeds: ${DRAIN_1}`, { turned: true });
  }],
  ['running', ({ workspaces }) => { workspaces[0].session.isRunning = true; }],
  ['not-idle', ({ home }) => { writeHistory(home, DRAIN_1, [{ type: 'assistant.turn_start', at: NOW - 600_000 }]); }],
  ['alias-changed', ({ workspaces }) => { delete workspaces[0].sessionAliases; }],
  ['routing-unavailable', () => { fs.writeFileSync(remoteFile(), 'private'); }],
  ['route-remote', () => { fs.writeFileSync(remoteFile(), JSON.stringify({ sessions: { [DRAIN_1]: { host: 'elsewhere' } } })); }],
  ['resolved-remote', () => { fs.writeFileSync(remoteFile(), JSON.stringify({ sessions: { [DRAIN_1]: { host: 'elsewhere' } } })); }],
  ['config-unavailable', ({ config }) => { fs.rmSync(config); }],
  ['drains-invalid', ({ config }) => { fs.writeFileSync(config, '{}'); }],
  ['drain-missing', ({ setDrains }) => setDrains([])],
  ['drain-duplicate', ({ setDrains }) => setDrains([DRAIN_1, DRAIN_2])],
  ['drain-invalid', ({ setDrains }) => setDrains([null])],
  ['drain-changed', ({ setDrains }) => setDrains([DRAIN_2])],
  ['state-unavailable', ({ state }) => { fs.rmSync(state); }],
  ['state-missing', ({ state }) => { fs.writeFileSync(state, '{}'); }],
  ['successor-from', ({ setState }) => setState({ successor: { from: DRAIN_1, to: DRAIN_2 } })],
  ['successor-to', ({ setState }) => setState({ successor: { from: DRAIN_2, to: DRAIN_1 } })],
  ['target-gone', ({ setState }) => setState({ targetGone: { candidate: DRAIN_2 } })],
  ['pending-changed', ({ setState }) => setState({ pending: [] })],
].entries()) test(`a changed issue drain reports issue-${reason} before any write (case ${index + 1})`, async (t) => {
  const poll = issuePoll(t);
  const { go, app, workspaces, d, config, state, wake, runner } = poll;
  runner.fallback = OWNER;
  const setDrains = (sessions) => fs.writeFileSync(config, JSON.stringify({ drains: sessions.map((session) => ({ repo: wake.repo, session })) }));
  const setState = (fields) => fs.writeFileSync(state, JSON.stringify({ [wake.repo]: { pending: wake.events, ...fields } }));
  if (reason === 'alias-changed' || reason === 'resolved-remote') {
    workspaces[0].sessionAliases = [OTHER];
    wake.session = OTHER;
    wake.done[7] = `--session=${OTHER}`;
    setDrains([OTHER]);
  }
  const remote = remoteFile();
  fs.mkdirSync(path.dirname(remote), { recursive: true });
  t.after(() => fs.rmSync(remote, { force: true }));
  const writes = [];
  d.exchange = async (messages, opts) => {
    const [m] = messages;
    if (m.type === 'get_session_queue') {
      alter({ ...poll, setDrains, setState });
      return [{ request_id: m.request_id, data: { items: [{ id: 'old', kind: 'message', source: 'user', display_text: wake.message }] } }];
    }
    if (['remove_session_queue_item', 'send_message', 'set_session_model'].includes(m.type)) writes.push(m.type);
    return app.exchange(messages, opts);
  };
  checkIssueReason(poll, await go(), 'held', reason);
  assert.deepEqual(writes, []);
  assert.equal(fs.existsSync(path.join(d.state, 'issue-wakes', wake.id)), false);
});

test('an issue listing error stays private and prevents fallback', async (t) => {
  const poll = issuePoll(t);
  poll.runner.fallback = OWNER;
  poll.d.exchange = async () => { throw new Error('private'); };
  checkIssueReason(poll, await poll.go(), 'held', 'list-failed');
});

test('a Desk issue wake still respects an interrupted session’s stop, stuck loop, archive and resume cap', async (t) => {
  const { go, home, workspaces, d, app } = issuePoll(t);
  d.historySize = () => 501 * 1024 * 1024;
  assert.match((await go()).lastError, /500 MB resume cap/);
  d.historySize = () => 0;
  for (const reason of ['user_initiated', 'remote_command', 'user_abort']) {
    writeHistory(home, DRAIN_1, [{ type: 'abort', data: { reason }, at: NOW - 300_000 }]);
    assert.match((await go()).lastError, /stopped by the person/, reason);
    assert.deepEqual(app.sent, [], reason);
  }
  writeHistory(home, DRAIN_1, [{ type: 'assistant.turn_start', at: NOW - 600_000 }]);
  assert.match((await go()).lastError, /loop stopped/);
  workspaces[0].archivedAt = new Date(NOW).toISOString();
  assert.match((await go()).lastError, /archived/);
  assert.deepEqual(app.sent, []);
});

for (const interrupted of [true, false]) test(`uncertain issue wake delivery stays held on an interrupted drain (initial interruption: ${interrupted})`, async (t) => {
  const { go, runner, wake, d, reports, app, workspaces } = issuePoll(t);
  workspaces[0].session.wasInterrupted = interrupted;
  runner.delivery = 'enqueue';
  runner.fallback = OWNER;
  const sent = [];
  d.exchange = async (messages, opts) => {
    const [m] = messages;
    if (m.type !== 'send_message') return app.exchange(messages, opts);
    sent.push(m);
    return [{ type: 'session_message_delivery_unknown', request_id: m.request_id, message: 'delivery is unknown' }];
  };
  const result = await go();
  assert.deepEqual(sent, [{ type: 'send_message', session_id: DRAIN_1, prompt: wake.message, delivery_mode: 'enqueue', request_id: sent[0]?.request_id }]);
  assert.deepEqual(reports, [[...wake.done, '--error', 'delivery is unknown']]);
  assert.equal(result.lastDelivered, 0);
  assert.equal(result.open, undefined);
  workspaces[0].session.wasInterrupted = true;
  assert.match((await go()).lastError, /held:.*unknown/);
  assert.equal(sent.length, 1, 'a later poll cannot redispatch the same unconfirmed batch');
  assert.equal(reports[1].at(-2), '--error');
});

test('a failed issue ack cannot redispatch a batch, but a new multi-issue batch still goes', async (t) => {
  const { go, wake, app, reports, d, state } = issuePoll(t, () => ({ ok: false, error: 'ack unavailable' }));
  assert.match((await go()).lastError, /ack unavailable/);
  fs.rmSync(path.join(d.state, 'wake-runners.json'));
  assert.match((await go()).lastError, /held:/);
  assert.equal(app.sent.length, 1);
  assert.equal(reports[1].at(-2), '--error');

  const first = wake.events[0];
  wake.events = Array.from({ length: 21 }, (_, i) => ({
    ...first, number: i + 1, title: i === 0 ? '  Fresh\n batch  ' : i === 1 ? 'x'.repeat(122) : 'Change',
  }));
  const rest = Array.from({ length: 18 }, (_, i) => `#${i + 3} Change (new issue)`).join(', ');
  wake.message = `${wake.replaces} #1 Fresh batch (new issue), #2 ${'x'.repeat(119)}… (new issue), ${rest}, and 1 more. Drain them.`;
  wake.id = 'f3b5dc83726078fc';
  wake.done[6] = wake.id;
  fs.writeFileSync(state, JSON.stringify({ [wake.repo]: { pending: wake.events } }));
  assert.equal((await go()).lastDelivered, 1);
  assert.equal(app.sent.length, 2);
  assert.equal(app.sent[1].text, wake.message);
});

test('overlapping Desk polls reserve one send before either gets a reply', async (t) => {
  const { go, app, d, reports } = issuePoll(t);
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  d.exchange = async (messages, opts) => {
    const reply = await app.exchange(messages, opts);
    if (messages[0].type === 'send_message' && app.sent.length === 1) {
      started.resolve();
      await finish.promise;
    }
    return reply;
  };
  const first = go();
  await started.promise;
  const second = await go();
  finish.resolve();
  assert.equal((await first).lastDelivered, 1);
  assert.equal(second.lastDelivered, 0);
  assert.equal(app.sent.length, 1);
  assert.equal(reports.filter((argv) => !argv.includes('--error')).length, 1);
});

test('an issue send that throws after dispatch cannot release its batch or trigger fallback', async (t) => {
  const { go, app, runner, d } = issuePoll(t);
  runner.fallback = OWNER;
  d.exchange = async (messages, opts) => {
    const reply = await app.exchange(messages, opts);
    if (messages[0].type === 'send_message') throw new Error('socket closed');
    return reply;
  };
  assert.match((await go()).lastError, /socket closed/);
  assert.match((await go()).lastError, /held:/);
  assert.deepEqual(app.sent.map((send) => send.id), [DRAIN_1]);
});

for (const interrupted of [true, false]) {
  test(`an issue drain that moves during model lookup cannot change settings (interrupted: ${interrupted})`, async (t) => {
    const { go, d, workspaces, app, home } = issuePoll(t);
    workspaces[0].session.wasInterrupted = interrupted;
    d.sql = async () => [{ id: DRAIN_1, model: 'retired' }];
    d.createConfigFile = path.join(home, 'create.json');
    fs.writeFileSync(d.createConfigFile, JSON.stringify({ model_fallback: 'available' }));
    const writes = [];
    d.exchange = async (messages, opts) => {
      const [m] = messages;
      if (m.type === 'list_models') {
        workspaces[0].session.hostId = 'elsewhere';
        return [{ type: 'models', request_id: m.request_id, models: ['available'] }];
      }
      if (!m.type.startsWith('list_') && m.type !== 'get_session_queue') writes.push(m.type);
      return app.exchange(messages, opts);
    };
    const result = await go();
    assert.deepEqual(writes, []);
    assert.match(result.lastError, /held:/);
  });

  for (const [field, code] of [
    ['code', interrupted ? { code: 'history_preserved' } : { error: { code: 'history_preserved' } }],
    ['data.error', { data: { error: 'history_preserved' } }],
  ]) test(`structured history_preserved in ${field} keeps the issue batch and blocks fallback (interrupted: ${interrupted})`, async (t) => {
    const { go, d, runner, reports, workspaces, app } = issuePoll(t);
    workspaces[0].session.wasInterrupted = interrupted;
    runner.fallback = OWNER;
    d.exchange = async (messages, opts) => {
      const [m] = messages;
      const reply = await app.exchange(messages, opts);
      if (m.type !== 'send_message' || m.session_id !== DRAIN_1) return reply;
      return [{ type: 'error', request_id: m.request_id, message: 'could not resume', ...code }];
    };
    assert.equal((await go()).lastDelivered, 0);
    assert.match(reports[0].at(-1), /history_preserved/);
    assert.match((await go()).lastError, /held:/);
    assert.deepEqual(app.sent.map((send) => send.id), [DRAIN_1]);
  });

  test(`a missing socket before issue dispatch lets the next poll send (interrupted: ${interrupted})`, async (t) => {
    const { go, d, workspaces, app, home, reports, wake } = issuePoll(t);
    workspaces[0].session.wasInterrupted = interrupted;
    const offline = realDeps({ copilotHome: home, state: d.state });
    d.exchange = (messages, opts) => messages[0].type === 'send_message'
      ? offline.exchange(messages, opts) : app.exchange(messages, opts);
    d.exchange.supportsBeforeSend = true;
    assert.match((await go()).lastError, /no ws.port/);
    assert.equal(reports[0].at(-2), '--error');
    d.exchange = app.exchange;
    assert.equal((await go()).lastDelivered, 1);
    assert.deepEqual(app.sent, [{ id: DRAIN_1, text: wake.message }]);
  });

  test(`a ${interrupted ? 'timeout' : 'socket error without dispatch evidence'} keeps the issue batch reserved`, async (t) => {
    const { go, d, workspaces, app } = issuePoll(t);
    workspaces[0].session.wasInterrupted = interrupted;
    d.exchange = async (messages, opts) => messages[0].type === 'send_message'
      ? (interrupted ? [] : [{ type: 'socket_error' }]) : app.exchange(messages, opts);
    assert.equal((await go()).lastDelivered, 0);
    d.exchange = app.exchange;
    assert.match((await go()).lastError, /held:/);
    assert.deepEqual(app.sent, []);
  });
}

test('a failed check on the active send socket holds the batch before dispatch', async (t) => {
  const poll = issuePoll(t);
  const { d, go, app, workspaces } = poll;
  d.exchange = async (messages, opts) => {
    if (messages[0].type === 'send_message') {
      workspaces.push({ ...remoteWorkspace(), sessionAliases: [DRAIN_1] });
      if (!await opts.beforeSend()) return [];
    }
    return app.exchange(messages, opts);
  };
  d.exchange.supportsBeforeSend = true;
  checkIssueReason(poll, await go(), 'held', 'identity-shared');
  workspaces.pop();
  d.exchange = app.exchange;
  assert.equal((await go()).lastDelivered, 1);
});

for (const running of [false, true]) for (const uncertain of [false, true]) {
  test(`a late queue check cannot release a dispatched issue batch (running: ${running}, uncertain: ${uncertain})`, async (t) => {
    const { go, wake, workspaces, d, app } = issuePoll(t);
    Object.assign(workspaces[0].session, { isRunning: running, wasInterrupted: !running });
    const stale = Promise.withResolvers();
    let delayListing = false, queueCheck;
    d.exchange = async (messages, opts) => {
      const [m] = messages;
      if (m.type === 'get_session_queue') {
        return [{ request_id: m.request_id, data: { items: [{ id: 'old', kind: 'message', source: 'user', display_text: wake.message }] } }];
      }
      if (m.type === 'remove_session_queue_item') {
        delayListing = true;
        queueCheck = opts.beforeSend();
        return [{ type: 'socket_error' }];
      }
      if (m.type === 'list_workspaces' && delayListing) {
        delayListing = false;
        return stale.promise;
      }
      if (m.type !== 'send_message') return app.exchange(messages, opts);
      if (!await opts.beforeSend()) return [];
      const reply = await app.exchange(messages, opts);
      stale.resolve([]);
      await queueCheck;
      return uncertain ? [{ type: 'session_message_delivery_unknown', request_id: m.request_id, message: 'delivery is unknown' }] : reply;
    };
    d.exchange.supportsBeforeSend = true;
    const first = await go();
    d.exchange = app.exchange;
    const second = await go();
    assert.deepEqual(app.sent, [{ id: DRAIN_1, text: wake.message }]);
    assert.equal(first.lastDelivered, uncertain ? 0 : 1);
    if (uncertain) assert.match(first.lastError, /delivery is unknown/);
    assert.match(second.lastError, /already claimed/);
  });
}

for (const phase of ['before open', 'during check', 'after write']) test(`an issue socket timeout ${phase} releases only a proven unwritten batch`, async (t) => {
  const { go, home, d, app, reports } = issuePoll(t);
  const original = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  const pending = Promise.withResolvers();
  let socket, writes = 0, checking = false;
  globalThis.WebSocket = class extends EventTarget {
    constructor() {
      super();
      socket = this;
      if (phase !== 'before open') queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    send() { writes++; }
    close() {}
  };
  fs.mkdirSync(path.join(home, 'run'));
  fs.writeFileSync(path.join(home, 'run', 'ws.port'), '1234');
  fs.writeFileSync(path.join(home, 'run', 'ws.token'), 'test');
  const local = realDeps({ copilotHome: home, state: d.state });
  d.exchange = (messages, opts) => {
    if (messages[0].type !== 'send_message') return app.exchange(messages, opts);
    return local.exchange(messages, { ...opts, waitMs: 15, beforeSend: async () => {
      checking = true;
      if (phase === 'during check') await pending.promise;
      return opts.beforeSend();
    } });
  };
  d.exchange.supportsBeforeSend = true;
  assert.equal((await go()).lastDelivered, 0);
  assert.equal(reports[0].at(-2), '--error');
  assert.equal(checking, phase !== 'before open');
  if (phase === 'before open') socket.dispatchEvent(new Event('open'));
  pending.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(writes, phase === 'after write' ? 1 : 0);
  d.exchange = app.exchange;
  assert.equal((await go()).lastDelivered, phase === 'after write' ? 0 : 1);
  assert.equal(writes + app.sent.length, 1);
});

test('resolveRoleSession matches exact, case-insensitive, numbered generations, delimited suffixes, and Succeeds chains while rejecting missing and ambiguous roles', () => {
  const home = tmp('wake-role-resolve-');
  try {
    const d = testDeps(home);
    // Exact and case-insensitive with extra whitespace.
    const single = [row(DRAIN_1, { name: 'Widget  Issue Drain' }), row(OWNER, { name: 'Owner' })];
    assert.equal(resolveRoleSession(d, single, 'widget issue drain').row.id, DRAIN_1);
    assert.equal(resolveRoleSession(d, single, 'unrelated role').code, 'no-role');
    assert.equal(resolveRoleSession(d, [row(DRAIN_1, { name: 'Widget issue drain helper' })], 'widget issue drain').code, 'no-role');

    // Numbered hand-off generation beats older generation without needing config edits, and sub-lane does not interfere.
    const generations = [
      row(DRAIN_1, { name: 'Widget issue drain' }),
      row(DRAIN_2, { name: 'Widget issue drain (2)' }),
      row(OTHER, { name: 'Widget issue drain - PR 42' }),
    ];
    assert.equal(resolveRoleSession(d, generations, 'widget issue drain').row.id, DRAIN_2);

    // Space-number / # / v2 variants match too.
    assert.equal(resolveRoleSession(d, [row(DRAIN_2, { name: 'Widget issue drain 3' })], 'widget issue drain').row.id, DRAIN_2);
    assert.equal(resolveRoleSession(d, [row(DRAIN_2, { name: 'Widget issue drain #2' })], 'widget issue drain').row.id, DRAIN_2);
    assert.equal(resolveRoleSession(d, [row(DRAIN_2, { name: 'Widget issue drain v2' })], 'widget issue drain').row.id, DRAIN_2);

    // Delimited suffix matches when no exact or numbered session exists.
    assert.equal(resolveRoleSession(d, [row(DRAIN_2, { name: 'Widget issue drain — successor' })], 'widget issue drain').row.id, DRAIN_2);

    // Hand-off chain (`Succeeds:`) follows from an old role session even when the successor has a different name.
    sessionHistory(home, DRAIN_1, 'Original.');
    sessionHistory(home, DRAIN_2, `Succeeds: ${DRAIN_1}\n\nTaking over.`);
    const handed = [row(DRAIN_1, { name: 'Widget issue drain' }), row(DRAIN_2, { name: 'Fresh successor' })];
    const followed = resolveRoleSession(d, handed, 'widget issue drain');
    assert.equal(followed.ok, true);
    assert.equal(followed.row.id, DRAIN_2);
    assert.equal(followed.from, DRAIN_1);
    assert.match(followed.note, /delivered to its successor Fresh successor/);

    // Archived role with no live successor is not picked.
    const archivedOnly = [row(OWNER, { name: 'Widget issue drain', archived: true })];
    assert.equal(resolveRoleSession(d, archivedOnly, 'widget issue drain').code, 'archived-role');

    // Two unrelated live peers with the same role name (no Succeeds link) are ambiguous.
    const dupes = [row(SESSION, { name: 'Widget issue drain' }), row(OTHER, { name: 'Widget issue drain' })];
    const ambig = resolveRoleSession(d, dupes, 'widget issue drain');
    assert.equal(ambig.ok, false);
    assert.equal(ambig.code, 'ambiguous-role');
    assert.match(ambig.reason, /ambiguous: matches 2 live sessions/);

    // Two unrelated delimited peers with no exact match are also ambiguous.
    const delimitedDupes = [row(SESSION, { name: 'Widget issue drain - alpha' }), row(OTHER, { name: 'Widget issue drain - beta' })];
    assert.equal(resolveRoleSession(d, delimitedDupes, 'widget issue drain').code, 'ambiguous-role');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('wakesConfig, parseWakeOutput and planWakes support role, fallback, fallbackRole, repo, seenAt and decisions, and reject invalid shapes', () => {
  const dir = tmp('wake-schema-');
  try {
    const file = path.join(dir, 'wakes.json');
    fs.writeFileSync(file, JSON.stringify({
      enabled: true,
      runners: [
        { name: 'red-main', command: ['/bin/red-main'], role: ' widget issue drain ', fallback: { role: 'owner', session: OWNER } },
        { name: 'alerts', command: ['/bin/alerts'], session: SESSION, fallbackRole: ' owner ' },
      ],
    }));
    assert.deepEqual(wakesConfig(file), {
      enabled: true,
      runners: [
        { name: 'red-main', command: ['/bin/red-main'], everySeconds: 300, delivery: 'immediate', role: 'widget issue drain', fallback: { role: 'owner', session: OWNER } },
        { name: 'alerts', command: ['/bin/alerts'], everySeconds: 300, delivery: 'immediate', session: SESSION, fallbackRole: 'owner' },
      ],
    });
    for (const badRunner of [
      { name: 'a', command: ['x'], role: ' ' },
      { name: 'a', command: ['x'], fallback: '' },
      { name: 'a', command: ['x'], fallback: {} },
      { name: 'a', command: ['x'], fallback: { role: '' } },
      { name: 'a', command: ['x'], fallbackRole: 7 },
    ]) {
      fs.writeFileSync(file, JSON.stringify({ enabled: true, runners: [badRunner] }));
      assert.throws(() => wakesConfig(file), (e) => e.code === 'wakes-config', JSON.stringify(badRunner));
    }

    const out = parseWakeOutput(JSON.stringify({
      wakes: [{
        role: 'widget issue drain',
        fallback: OWNER,
        repo: 'example/widget',
        seenAt: '2026-11-22T06:15:34Z',
        message: 'Red main on example/widget',
      }],
      decisions: [
        { repo: 'example/other', decision: 'below threshold', seenAt: '2026-11-22T06:10:00Z', reason: '1 of 2 failing runs' },
        { repo: 'example/infra', decision: 'infra', reason: 'runner timeout' },
        { repo: 'example/counted', decision: 'counted', role: 'other drain', reason: 'already counted' },
      ],
    }));
    assert.deepEqual(out.wakes, [{
      message: 'Red main on example/widget',
      role: 'widget issue drain',
      fallback: OWNER,
      repo: 'example/widget',
      seenAt: '2026-11-22T06:15:34Z',
    }]);
    assert.deepEqual(out.decisions, [
      { decision: 'below_threshold', repo: 'example/other', seenAt: '2026-11-22T06:10:00Z', reason: '1 of 2 failing runs' },
      { decision: 'infra', repo: 'example/infra', reason: 'runner timeout' },
      { decision: 'counted', repo: 'example/counted', target: 'other drain', targetKind: 'role', reason: 'already counted' },
    ]);

    for (const [stdout, expected] of [
      ['{"wakes":[{"message":"m","role":" "}]}', 'wakes[0].role'],
      ['{"wakes":[{"message":"m","fallback":{}}]}', 'wakes[0].fallback'],
      ['{"wakes":[{"message":"m","seenAt":"not-a-date"}]}', 'wakes[0].seenAt'],
      ['{"wakes":[],"decisions":"nope"}', 'non-array "decisions"'],
      ['{"wakes":[],"decisions":[{"decision":"mystery"}]}', 'decisions[0].decision'],
      ['{"wakes":[],"decisions":[{"decision":"infra","seenAt":"bad"}]}', 'decisions[0].seenAt'],
    ]) assert.throws(() => parseWakeOutput(stdout), (e) => e.message.includes(expected), stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('planWakes preserves role, fallback, repo, seenAt and decisions, and wake role overrides runner session', async () => {
  const plans = await planWakes([
    { name: 'red-main', command: ['rm'], session: SESSION, fallbackRole: 'Owner' },
  ], async () => printed({
    wakes: [{ role: 'widget issue drain', repo: 'example/widget', seenAt: '2026-11-22T06:15:34Z', message: 'Red main' }],
    decisions: [{ repo: 'example/other', decision: 'infra', reason: 'runner outage' }],
  }));
  assert.deepEqual(plans, [{
    name: 'red-main',
    error: null,
    status: [],
    decisions: [{ decision: 'infra', repo: 'example/other', reason: 'runner outage' }],
    wakes: [{
      session: null,
      role: 'widget issue drain',
      fallbackRole: 'Owner',
      repo: 'example/widget',
      seenAt: '2026-11-22T06:15:34Z',
      message: 'Red main',
      replaces: null,
    }],
  }]);
});

test('role-routed wakes resolve at send time across hand-offs and track open holds by the resolved session id', async () => {
  const home = tmp('wake-role-send-');
  try {
    const workspaces = [lane(DRAIN_2, 'Widget issue drain (2)')];
    writeHistory(home, DRAIN_2, [{ type: 'assistant.turn_end', at: NOW - 60_000 }]);
    const app = fakeApp({ workspaces });
    const d = testDeps(home, { app });
    const seenAt = new Date(NOW - 5 * 60_000).toISOString();
    const runner = { name: 'red-main', command: ['red-main'], everySeconds: 300, delivery: 'immediate' };
    const reports = [];
    let wakes = [{ role: 'widget issue drain', repo: 'example/widget', seenAt, message: 'Red main commit abc', done: ['ack', '1'] }];
    const run = async (argv) => {
      if (argv[0] === 'red-main') return printed({ wakes });
      reports.push(argv);
      return { ok: true, stdout: '', error: null };
    };

    const first = await runWakeRunners(d.state, [runner], runnerDeps(d, NOW, run));
    assert.deepEqual(app.sent, [{ id: DRAIN_2, text: 'Red main commit abc' }]);
    assert.deepEqual(reports, [['ack', '1']]);
    assert.equal(first['red-main'].lastDelivered, 1);
    assert.ok(first['red-main'].open[DRAIN_2], 'open hold is keyed by resolved session id');

    // Second wake before first lands in DRAIN_2's log is held.
    wakes = [{ role: 'widget issue drain', repo: 'example/widget', seenAt, message: 'Red main commit def', done: ['ack', '2'] }];
    const second = await runWakeRunners(d.state, [runner], runnerDeps(d, NOW + 60_000, run));
    assert.equal(app.sent.length, 1);
    assert.equal(second['red-main'].lastDelivered, 0);
    assert.match(reports[1][3], /^held:/);

    // Once DRAIN_2 logs the first wake, the next wake goes through.
    writeHistory(home, DRAIN_2, [
      { type: 'user.message', data: { content: 'Red main commit abc' }, at: NOW + 1000 },
      { type: 'assistant.turn_end', at: NOW + 2000 },
    ]);
    const third = await runWakeRunners(d.state, [runner], runnerDeps(d, NOW + 120_000, run));
    assert.equal(app.sent.length, 2);
    assert.equal(third['red-main'].lastDelivered, 1);

    const decisions = readWakeDecisions(d.state);
    assert.deepEqual(decisions.map((x) => x.decision), ['delivered', 'held', 'delivered']);
    assert.equal(decisions[0].repo, 'example/widget');
    assert.equal(decisions[0].target, 'widget issue drain');
    assert.equal(decisions[0].resolvedSession, DRAIN_2);
    assert.equal(decisions[0].resolvedName, 'Widget issue drain (2)');
    assert.equal(decisions[0].seenAt, seenAt);
    assert.equal(decisions[0].sentAt, new Date(NOW).toISOString());
    assert.equal(decisions[0].delaySeconds, 300);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('stopped, interrupted, stuck, or archived primary sessions fall through immediately to the fallback owner with a notice', async () => {
  const home = tmp('wake-fallback-');
  try {
    const scenarios = [
      {
        label: 'archived/missing session id',
        workspaces: [lane(OWNER, 'Owner')],
        setupHistory: () => writeHistory(home, OWNER, [{ type: 'assistant.turn_end', at: NOW - 60_000 }]),
        wake: { session: DRAIN_1, fallbackRole: 'owner', repo: 'example/widget', seenAt: new Date(NOW - 45_000).toISOString(), message: 'Red main 1', done: ['ack', '1'] },
        expectReason: /is archived or missing/,
      },
      {
        label: 'stopped by the person (abort)',
        workspaces: [lane(DRAIN_1, 'Widget issue drain'), lane(OWNER, 'Owner')],
        setupHistory: () => {
          writeHistory(home, DRAIN_1, [{ type: 'abort', data: { reason: 'user_initiated' }, at: NOW - 300_000 }]);
          writeHistory(home, OWNER, [{ type: 'assistant.turn_end', at: NOW - 60_000 }]);
        },
        wake: { role: 'widget issue drain', fallback: OWNER, repo: 'example/widget', seenAt: new Date(NOW - 30_000).toISOString(), message: 'Red main 2', done: ['ack', '2'] },
        expectReason: /stopped by the person/,
      },
      {
        label: 'loop stopped (stuck)',
        workspaces: [lane(DRAIN_1, 'Widget issue drain'), lane(OWNER, 'Owner')],
        setupHistory: () => {
          writeHistory(home, DRAIN_1, [{ type: 'assistant.turn_start', at: NOW - 600_000 }]);
          writeHistory(home, OWNER, [{ type: 'assistant.turn_end', at: NOW - 60_000 }]);
        },
        wake: { role: 'widget issue drain', fallback: { role: 'owner' }, repo: 'example/widget', seenAt: new Date(NOW - 20_000).toISOString(), message: 'Red main 3', done: ['ack', '3'] },
        expectReason: /loop stopped/,
      },
      {
        label: 'interrupted and not resumed',
        workspaces: [lane(DRAIN_1, 'Widget issue drain', { wasInterrupted: true }), lane(OWNER, 'Owner')],
        setupHistory: () => {
          writeHistory(home, DRAIN_1, [{ type: 'assistant.turn_end', at: NOW - 600_000 }]);
          writeHistory(home, OWNER, [{ type: 'assistant.turn_end', at: NOW - 60_000 }]);
        },
        wake: { role: 'widget issue drain', fallback: 'Owner', repo: 'example/widget', seenAt: new Date(NOW - 10_000).toISOString(), message: 'Red main 4', done: ['ack', '4'] },
        expectReason: /interrupted and has not resumed/,
      },
    ];

    for (const [idx, scenario] of scenarios.entries()) {
      const stateDir = path.join(home, `state-${idx}`);
      scenario.setupHistory();
      const app = fakeApp({ workspaces: scenario.workspaces });
      const d = testDeps(home, { app, state: stateDir });
      const reports = [];
      const runner = { name: 'red-main', command: ['poll'], everySeconds: 300, delivery: 'immediate' };
      const run = async (argv) => {
        if (argv[0] === 'poll') return printed({ wakes: [scenario.wake] });
        reports.push(argv);
        return { ok: true, stdout: '', error: null };
      };
      const states = await runWakeRunners(stateDir, [runner], runnerDeps(d, NOW, run));
      assert.equal(states['red-main'].lastDelivered, 1, scenario.label);
      assert.equal(states['red-main'].lastError, undefined, scenario.label);
      assert.equal(app.sent.length, 1, scenario.label);
      assert.equal(app.sent[0].id, OWNER, scenario.label);
      assert.match(app.sent[0].text, /^Fallback \(/, scenario.label);
      assert.match(app.sent[0].text, scenario.expectReason, scenario.label);
      assert.ok(app.sent[0].text.endsWith(`\n${scenario.wake.message}`), scenario.label);
      assert.deepEqual(reports, [scenario.wake.done], `${scenario.label}: done reports success after fallback delivery`);
      const decisions = readWakeDecisions(stateDir);
      assert.equal(decisions.length, 1, scenario.label);
      assert.equal(decisions[0].decision, 'fallback', scenario.label);
      assert.equal(decisions[0].resolvedSession, OWNER, scenario.label);
      assert.equal(decisions[0].resolvedName, 'Owner', scenario.label);
      assert.match(decisions[0].reason, scenario.expectReason, scenario.label);
      assert.equal(decisions[0].sentAt, new Date(NOW).toISOString(), scenario.label);
      assert.ok(decisions[0].delaySeconds >= 10, scenario.label);
      assert.ok(states['red-main'].open[OWNER], `${scenario.label}: fallback hold tracks owner session`);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a send refusal falls through to fallback, while UNANSWERED does not double-send, and self-fallback or double-missing is undeliverable', async () => {
  const home = tmp('wake-fallback-edge-');
  try {
    // 1. Primary appears healthy in rows(), but app refuses send_message -> falls through immediately to fallback.
    const workspaces = [lane(DRAIN_1, 'Widget issue drain'), lane(OWNER, 'Owner')];
    writeHistory(home, DRAIN_1, [{ type: 'assistant.turn_end', at: NOW - 60_000 }]);
    writeHistory(home, OWNER, [{ type: 'assistant.turn_end', at: NOW - 60_000 }]);
    const sent = [];
    const baseApp = fakeApp({ workspaces });
    const d = {
      ...testDeps(home, { app: baseApp, state: path.join(home, 's1') }),
      exchange: async (messages, opts) => {
        const [m] = messages;
        if (m.type === 'send_message' && m.session_id === DRAIN_1) {
          return [{ type: 'error', request_id: m.request_id, message: `${DRAIN_1} is archived` }];
        }
        if (m.type === 'send_message') sent.push({ id: m.session_id, text: m.prompt });
        return baseApp.exchange(messages, opts);
      },
    };
    const runner = { name: 'red-main', command: ['poll'], everySeconds: 300, delivery: 'immediate' };
    await runWakeRunners(d.state, [runner], runnerDeps(d, NOW, async () => printed({
      wakes: [{ role: 'widget issue drain', fallbackRole: 'owner', repo: 'example/widget', message: 'Red main' }],
    })));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].id, OWNER);
    assert.match(sent[0].text, /refused the wake: .*is archived/);
    assert.equal(readWakeDecisions(d.state)[0].decision, 'fallback');

    // 2. Primary times out (UNANSWERED): delivery is unknown, so do NOT double-send to fallback.
    const wUnanswered = world(
      { wakes: [{ session: DRAIN_1, fallback: OWNER, message: 'Red main', done: ['ack'] }] },
      async () => ({ ok: false, error: UNANSWERED }),
    );
    const decisionsUnanswered = [];
    const stUnanswered = await runWakeRunner(RUNNER, { ...wUnanswered.deps(), onDecisions: (entries) => decisionsUnanswered.push(...entries) });
    assert.deepEqual(wUnanswered.sent.map(([s]) => s), [DRAIN_1], 'never sends to fallback after UNANSWERED');
    assert.equal(stUnanswered.lastDelivered, 0);
    assert.equal(stUnanswered.unanswered.length, 1);
    assert.equal(decisionsUnanswered[0].decision, 'undeliverable');

    // 3. Fallback resolves to the exact same session as the failed primary -> no duplicate send, undeliverable.
    const wSame = world(
      { wakes: [{ session: DRAIN_1, fallback: DRAIN_1, message: 'Red main', done: ['ack'] }] },
      async () => ({ ok: false, error: 'session is stopped' }),
    );
    const decisionsSame = [];
    const stSame = await runWakeRunner(RUNNER, { ...wSame.deps(), onDecisions: (entries) => decisionsSame.push(...entries) });
    assert.deepEqual(wSame.sent.map(([s]) => s), [DRAIN_1], 'does not double-send when fallback is the same session');
    assert.equal(stSame.lastDelivered, 0);
    assert.equal(decisionsSame[0].decision, 'undeliverable');
    assert.match(decisionsSame[0].reason, /same session/);

    // 4. Both primary and fallback are missing -> undeliverable with combined reason and --error to done.
    const dEmpty = testDeps(home, { app: fakeApp({ workspaces: [] }), state: path.join(home, 's4') });
    const reports = [];
    const runEmpty = async (argv) => {
      if (argv[0] === 'poll') return printed({ wakes: [{ role: 'widget issue drain', fallbackRole: 'owner', repo: 'example/widget', message: 'Red main', done: ['ack'] }] });
      reports.push(argv);
      return { ok: true, stdout: '', error: null };
    };
    const stBoth = await runWakeRunners(dEmpty.state, [runner], runnerDeps(dEmpty, NOW, runEmpty));
    assert.equal(stBoth['red-main'].lastDelivered, 0);
    assert.match(stBoth['red-main'].lastError, /no live session matches role "widget issue drain"; fallback unavailable/);
    assert.equal(reports[0][1], '--error');
    assert.equal(readWakeDecisions(dEmpty.state)[0].decision, 'undeliverable');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('runner-reported decisions and Shepherd delivery decisions persist in bounded wake-decisions.jsonl and render in wakeStatusLines', async () => {
  const dir = tmp('wake-decisions-');
  try {
    const seenAt = new Date(NOW - 360_000).toISOString();
    const runner = { name: 'red-main', command: ['poll'], everySeconds: 300, delivery: 'immediate', session: SESSION };
    const deps = {
      run: async () => printed({
        wakes: [{ repo: 'example/widget', seenAt, message: 'Red main on widget' }],
        decisions: [
          { repo: 'example/other', decision: 'infra', seenAt, reason: 'runner timeout' },
          { repo: 'example/third', decision: 'below threshold', seenAt, reason: '1 of 2 failing runs' },
          { repo: 'example/fourth', decision: 'counted', seenAt, reason: 'already counted for sha' },
        ],
      }),
      send: async () => ({ ok: true, error: null }),
      delivered: () => false,
      now: NOW,
    };
    const states = await runWakeRunners(dir, [runner], deps);
    const logged = readWakeDecisions(dir);
    assert.deepEqual(logged.map((d) => [d.repo, d.decision]), [
      ['example/other', 'infra'],
      ['example/third', 'below_threshold'],
      ['example/fourth', 'counted'],
      ['example/widget', 'delivered'],
    ]);
    assert.equal(logged[3].delaySeconds, 360);
    assert.equal(logged[3].sentAt, new Date(NOW).toISOString());
    assert.equal(readWakeDecisions(dir, { repo: 'example/third' }).length, 1);

    // Runner-emitted decisions persist even when wakes is empty.
    await runWakeRunners(dir, [runner], {
      ...deps,
      run: async () => printed({ wakes: [], decisions: [{ repo: 'example/fifth', decision: 'infra', reason: 'github 502' }] }),
      now: NOW + 60_000,
    });
    assert.equal(readWakeDecisions(dir).length, 5);

    // Formatting shows repo, decision, seenAt, sentAt, delay, and reason without needing a transcript.
    const statusLines = wakeStatusLines([runner], states, NOW, logged);
    assert.ok(statusLines.some((l) => l.includes('decision [red-main] infra') && l.includes('example/other') && l.includes('runner timeout')));
    assert.ok(statusLines.some((l) => l.includes('decision [red-main] below_threshold') && l.includes('example/third')));
    assert.ok(statusLines.some((l) => l.includes('decision [red-main] delivered') && l.includes('example/widget') && l.includes(`seen ${seenAt}`) && l.includes('delay 6m')));
    assert.match(formatWakeDecision({
      runner: 'red-main', decision: 'fallback', repo: 'example/widget', fallbackFrom: 'widget issue drain',
      resolvedSession: OWNER, resolvedName: 'Owner', seenAt, sentAt: new Date(NOW).toISOString(), delaySeconds: 360, reason: 'stopped',
    }), /decision \[red-main\] fallback {2}example\/widget {2}widget issue drain -> "Owner" \(99999999\) {2}seen .* {2}sent .* {2}delay 6m {2}\(stopped\)/);

    // Decision log stays bounded to max entries.
    const boundedDir = tmp('wake-decisions-cap-');
    try {
      recordWakeDecisions(boundedDir, Array.from({ length: 12 }, (_, i) => ({ at: new Date(NOW + i * 1000).toISOString(), runner: 'r', decision: 'counted', repo: `example/r${i}` })), 5);
      const kept = readWakeDecisions(boundedDir);
      assert.equal(kept.length, 5);
      assert.equal(kept[0].repo, 'example/r7');
      assert.equal(kept[4].repo, 'example/r11');
    } finally {
      fs.rmSync(boundedDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stoppedReason treats normal idle and working sessions as healthy and flags stopped, stuck, archived, interrupted and idle oversize sessions', () => {
  assert.equal(stoppedReason(null, row(SESSION, { state: 'idle', detail: 'its turn ended' })), null);
  assert.equal(stoppedReason(null, row(SESSION, { state: 'working', isRunning: true })), null);
  assert.equal(stoppedReason(null, row(SESSION, { state: 'waiting', awaiting: 'input' })), null);
  assert.match(stoppedReason(null, row(SESSION, { archived: true })), /archived/);
  assert.match(stoppedReason(null, row(SESSION, { state: 'stopped' })), /stopped/);
  assert.match(stoppedReason(null, row(SESSION, { state: 'stuck', detail: 'not running, but its loop stopped' })), /loop stopped/);
  assert.match(stoppedReason(null, row(SESSION, { state: 'idle', detail: 'stopped by the person' })), /stopped by the person/);
  assert.match(stoppedReason(null, row(SESSION, { state: 'idle', wasInterrupted: true })), /interrupted/);
  assert.match(resolveWakeTarget(null, [row(SESSION, { state: 'idle', detail: 'stopped by the person' })], { session: SESSION }).reason, /stopped by the person/);
});

test('wakeSender and runWakeRunner deliver wakes addressed by project-session id (full, 8-char prefix, or alias) to the Copilot session id and track open holds by it', async () => {
  const home = tmp('wake-project-session-id-');
  const COPILOT_ID = 'aa100000-0000-4000-8000-000000000001';
  const PROJECT_SESS = 'bb200000-0000-4000-8000-000000000002';
  const ALIAS_ID = 'cc300000-0000-4000-8000-000000000003';
  const ARCHIVED_COPILOT = 'aaaaaaaa-1111-4000-8000-000000000011';
  const ARCHIVED_PS = 'bbbbbbbb-2222-4000-8000-000000000022';
  try {
    const workspaces = [
      {
        id: PROJECT_SESS, name: 'Widget issue drain 4', branch: 'work', workspaceType: 'worktree',
        checkoutBindings: [{ repoFullName: 'example/widget' }],
        session: { sessionId: COPILOT_ID, isRunning: false, updatedAt: new Date(NOW - 60_000).toISOString(), executionLocation: 'local' },
      },
      {
        id: ARCHIVED_PS, name: 'Widget issue drain 3', branch: 'work', workspaceType: 'worktree',
        archivedAt: new Date(NOW - 3600_000).toISOString(),
        checkoutBindings: [{ repoFullName: 'example/widget' }],
        session: { sessionId: ARCHIVED_COPILOT, isRunning: false, updatedAt: new Date(NOW - 3600_000).toISOString(), executionLocation: 'local' },
      },
      lane(OWNER, 'Owner'),
    ];
    writeHistory(home, COPILOT_ID, [{ type: 'assistant.turn_end', at: NOW - 60_000 }]);
    writeHistory(home, OWNER, [{ type: 'assistant.turn_end', at: NOW - 60_000 }]);
    const sent = [];
    const baseApp = fakeApp({ workspaces });
    const d = {
      ...testDeps(home, { app: baseApp }),
      sql: async (q) => (q.includes('workspace_session_aliases')
        ? [{ alias_id: ALIAS_ID, project_session_id: PROJECT_SESS, session_id: COPILOT_ID, name: 'Widget issue drain 4', archived: 0 }]
        : []),
      exchange: async (messages, opts) => {
        const [m] = messages;
        if (m.type === 'send_message' && m.session_id !== COPILOT_ID && m.session_id !== OWNER) {
          return [{ type: 'error', request_id: m.request_id, message: `Failed to send message: not found: session ${m.session_id}` }];
        }
        if (m.type === 'send_message') sent.push({ id: m.session_id, text: m.prompt });
        return baseApp.exchange(messages, opts);
      },
    };

    // 1. Direct wakeSender with full project-session id and 8-char prefix resolves to COPILOT_ID (never sending PROJECT_SESS raw).
    assert.deepEqual(await wakeSender(d)(PROJECT_SESS, 'Wake via project-session id', 'immediate'), { ok: true, error: null });
    assert.deepEqual(await wakeSender(d)(PROJECT_SESS.slice(0, 8), 'Wake via prefix', 'immediate'), { ok: true, error: null });
    assert.deepEqual(await wakeSender(d)(ALIAS_ID, 'Wake via db alias', 'immediate'), { ok: true, error: null });
    assert.deepEqual(sent.map((s) => s.id), [COPILOT_ID, COPILOT_ID, COPILOT_ID]);

    // 2. Direct wakeSender to an archived project-session id names the matching archived session in its error.
    const bad = await wakeSender(d)(ARCHIVED_PS, 'Wake archived', 'immediate');
    assert.equal(bad.ok, false);
    assert.match(bad.error, /Widget issue drain 3/);
    assert.match(bad.error, new RegExp(ARCHIVED_COPILOT));

    // 3. Full runWakeRunners addressed by project-session id delivers to COPILOT_ID, keys state.open by COPILOT_ID,
    //    and clears the hold once COPILOT_ID's history logs the message.
    sent.length = 0;
    const runner = { name: 'issues', command: ['poll'], everySeconds: 300, delivery: 'immediate', session: PROJECT_SESS };
    let nextWakes = [{ message: 'New issue #1', done: ['ack', '1'] }];
    const run = async (argv) => (argv[0] === 'poll' ? printed({ wakes: nextWakes }) : { ok: true, stdout: '', error: null });
    const first = await runWakeRunners(d.state, [runner], runnerDeps(d, NOW, run));
    assert.equal(first.issues.lastDelivered, 1);
    assert.deepEqual(sent, [{ id: COPILOT_ID, text: 'New issue #1' }]);
    assert.ok(first.issues.open[COPILOT_ID], 'open hold is keyed by resolved Copilot session id');
    assert.equal(first.issues.open[PROJECT_SESS], undefined);

    // Hold clears once COPILOT_ID's history shows the message.
    writeHistory(home, COPILOT_ID, [
      { type: 'assistant.turn_end', at: NOW - 60_000 },
      { type: 'user.message', data: { content: 'New issue #1' }, at: NOW + 5_000 },
    ]);
    nextWakes = [{ message: 'New issue #2', done: ['ack', '2'] }];
    const second = await runWakeRunners(d.state, [runner], runnerDeps(d, NOW + 60_000, run));
    assert.equal(second.issues.lastDelivered, 1);
    assert.equal(sent.at(-1).id, COPILOT_ID);
    assert.equal(sent.at(-1).text, 'New issue #2');

    // 4. Archived project-session id in runner falls through to fallback and names the archived session.
    sent.length = 0;
    const fbRunner = { name: 'archived-ps', command: ['poll'], everySeconds: 300, delivery: 'immediate', session: ARCHIVED_PS, fallbackRole: 'owner' };
    nextWakes = [{ message: 'New issue #3' }];
    const fbState = await runWakeRunners(path.join(home, 'state-fb'), [fbRunner], runnerDeps(d, NOW, run));
    assert.equal(fbState['archived-ps'].lastDelivered, 1);
    assert.equal(sent[0].id, OWNER);
    assert.match(sent[0].text, /Widget issue drain 3/);
    assert.match(sent[0].text, /is archived/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

const CUT_A = '10000000-0000-4000-8000-000000000001';
const CUT_B = '20000000-0000-4000-8000-000000000002';
const CUT_C = '30000000-0000-4000-8000-000000000003';
const CUT_D = '40000000-0000-4000-8000-000000000004';
const CUT_RIVAL = '50000000-0000-4000-8000-000000000005';
const CUT_RIVAL_CHILD = '60000000-0000-4000-8000-000000000006';
const CONFIRMED_T1 = new Date(NOW - 30 * 60_000).toISOString();
const CONFIRMED_T2 = new Date(NOW - 10 * 60_000).toISOString();

test('wakesConfig, parseWakeOutput and planWakes validate wake.name, wake.cutover and runner.cutovers and scope them cleanly', async (t) => {
  const dir = tmp('wake-cutover-schema-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'wakes.json');
  fs.writeFileSync(file, JSON.stringify({
    enabled: true,
    runners: [{
      name: 'schedules',
      command: ['/bin/schedules', 'poll'],
      cutovers: [{ schedule: 'epoch watchdog', from: CUT_A, to: CUT_B, confirmedAt: CONFIRMED_T1 }],
    }],
  }));
  assert.deepEqual(wakesConfig(file), {
    enabled: true,
    runners: [{
      name: 'schedules',
      command: ['/bin/schedules', 'poll'],
      everySeconds: 300,
      delivery: 'immediate',
      cutovers: [{ schedule: 'epoch watchdog', from: CUT_A, to: CUT_B, confirmedAt: CONFIRMED_T1 }],
    }],
  });

  for (const badCutovers of [
    'not-an-array',
    [null],
    [{ from: '', to: CUT_B, confirmedAt: CONFIRMED_T1 }],
    [{ from: CUT_A, to: '', confirmedAt: CONFIRMED_T1 }],
    [{ from: CUT_A, to: CUT_A, confirmedAt: CONFIRMED_T1 }],
    [{ from: CUT_A, to: CUT_B }],
    [{ from: CUT_A, to: CUT_B, confirmedAt: 'not-a-date' }],
    [{ from: CUT_A, to: CUT_B, confirmedAt: CONFIRMED_T1, schedule: ' ' }],
  ]) {
    fs.writeFileSync(file, JSON.stringify({ enabled: true, runners: [{ name: 's', command: ['s'], cutovers: badCutovers }] }));
    assert.throws(() => wakesConfig(file), (e) => e.code === 'wakes-config', JSON.stringify(badCutovers));
  }

  const parsed = parseWakeOutput(JSON.stringify({
    wakes: [{ name: 'epoch watchdog', session: CUT_A, cutover: { from: CUT_A, to: CUT_B, confirmedAt: CONFIRMED_T1 }, message: 'Watchdog tick' }],
  }));
  assert.deepEqual(parsed.wakes, [{
    name: 'epoch watchdog',
    session: CUT_A,
    cutover: { from: CUT_A, to: CUT_B, confirmedAt: CONFIRMED_T1 },
    message: 'Watchdog tick',
  }]);
  for (const badStdout of [
    '{"wakes":[{"message":"m","name":" "}]}',
    `{"wakes":[{"message":"m","cutover":{"from":"${CUT_A}","to":"${CUT_A}","confirmedAt":"${CONFIRMED_T1}"}}]}`,
    `{"wakes":[{"message":"m","cutover":{"from":"${CUT_A}","to":"${CUT_B}"}}]}`,
  ]) assert.throws(() => parseWakeOutput(badStdout), badStdout);

  const plans = await planWakes([{
    name: 'schedules',
    command: ['poll'],
    cutovers: [{ schedule: 'epoch watchdog', from: CUT_A, to: CUT_B, confirmedAt: CONFIRMED_T1 }],
  }], async () => printed({
    wakes: [
      { name: 'epoch watchdog', session: CUT_A, message: 'Watchdog tick' },
      { name: 'other job', session: CUT_A, message: 'Other tick' },
    ],
  }));
  assert.equal(plans[0].wakes[0].cutovers.length, 1, 'matching schedule carries its cutover');
  assert.equal(plans[0].wakes[1].cutovers, undefined, 'independent schedule on same predecessor does not inherit cutover');
});

test('non-cutover wakes stay on a live non-oversize predecessor even when a verified Succeeds successor exists', async (t) => {
  const home = tmp('wake-no-cutover-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const workspaces = [lane(CUT_A, 'Worker (1)'), lane(CUT_B, 'Worker (2)')];
  sessionHistory(home, CUT_A, 'Original work.', { turned: true });
  sessionHistory(home, CUT_B, `Succeeds: ${CUT_A}\n\nTaking over.`, { turned: true });
  const app = fakeApp({ workspaces });
  const d = testDeps(home, { app });
  const runner = { name: 'schedules', command: ['poll'], everySeconds: 60, delivery: 'immediate' };
  const states = await runWakeRunners(d.state, [runner], runnerDeps(d, NOW, async () => printed({
    wakes: [{ name: 'epoch watchdog', session: CUT_A, message: 'Watchdog: check lanes', replaces: 'Watchdog:' }],
  })));
  assert.equal(states.schedules.lastDelivered, 1);
  assert.deepEqual(app.sent, [{ id: CUT_A, text: 'Watchdog: check lanes' }], 'unconfirmed successor never redirects session-addressed wake');
});

test('confirmed scoped cutover routes outstanding, new, and challenge wakes over fake WebSocket app while preserving direct sends, independent jobs, and drains', async (t) => {
  const home = tmp('wake-cutover-e2e-');
  const drainsDir = tmp('wake-cutover-drains-');
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(drainsDir, { recursive: true, force: true });
  });
  const workspaces = [
    lane(CUT_A, 'Worker (1)'),
    lane(CUT_B, 'Worker (2)'),
    lane(CUT_D, 'Drain (1)'),
    lane(CUT_C, 'Drain (2)'),
  ];
  sessionHistory(home, CUT_A, 'Original work.', { turned: true });
  sessionHistory(home, CUT_B, `Succeeds: ${CUT_A}\n\nTaking over.`, { turned: true });
  sessionHistory(home, CUT_D, 'Drain original.', { turned: true });
  sessionHistory(home, CUT_C, `Succeeds: ${CUT_D}\n\nDrain takeover.`, { turned: true });
  fs.writeFileSync(path.join(drainsDir, 'config.json'), JSON.stringify({ drains: [{ repo: 'example/widget', session: CUT_D }] }));

  // Queued user messages on predecessor A: one stale watchdog wake matching `replaces`, plus one unrelated user message.
  const queues = new Map([
    [CUT_A, [
      { id: 'q-stale', kind: 'message', source: 'user', display_text: 'Watchdog: check lanes (before cutover)' },
      { id: 'q-user', kind: 'message', source: 'user', display_text: 'Please review PR #5' },
    ]],
    [CUT_B, []],
  ]);
  const withdrawn = [];
  const fakeSocket = await startFakeApp(home, {
    reply: (m) => {
      if (m.type === 'list_workspaces') return [{ type: 'workspace_list', request_id: m.request_id, workspaces }];
      if (m.type === 'list_general_chat_sessions') return [{ type: 'general_chat_sessions_list', request_id: m.request_id, sessions: [] }];
      if (m.type === 'get_session_queue') return [{ type: 'session_queue', request_id: m.request_id, data: { items: queues.get(m.session_id) ?? [] } }];
      if (m.type === 'remove_session_queue_item') {
        withdrawn.push({ session: m.session_id, id: m.id });
        queues.set(m.session_id, (queues.get(m.session_id) ?? []).filter((item) => item.id !== m.id));
        return [{ type: 'ok', request_id: m.request_id }];
      }
      return null;
    },
  });
  t.after(() => fakeSocket.close());

  const state = path.join(home, 'state');
  const d = { ...realDeps({ copilotHome: home, state }), now: () => NOW, drainTargets: () => drainTargets(drainsDir) };
  const reports = [];
  const runner = {
    name: 'schedules',
    command: ['poll'],
    everySeconds: 60,
    delivery: 'immediate',
    cutovers: [{ schedule: 'epoch watchdog', from: CUT_A, to: CUT_B, confirmedAt: CONFIRMED_T1 }],
  };

  // Seed a pre-cutover outstanding wake hold on predecessor A plus an unrelated open hold on A.
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, 'wake-runners.json'), JSON.stringify({
    schedules: {
      lastRunAt: new Date(NOW - 120_000).toISOString(),
      open: { [CUT_A]: { at: new Date(NOW - 120_000).toISOString(), message: 'Watchdog: check lanes (before cutover)' } },
    },
  }));

  // 1. Outstanding wake retry + independent job on the same predecessor A in the same poll pass.
  let nextWakes = [
    { name: 'epoch watchdog', session: CUT_A, message: 'Watchdog: check lanes (outstanding)', replaces: 'Watchdog:', done: ['ack', 'outstanding'] },
    { name: 'independent job', session: CUT_A, message: 'Independent tick', replaces: 'Independent', done: ['ack', 'independent'] },
  ];
  const run = async (argv) => {
    if (argv[0] === 'poll') return printed({ wakes: nextWakes });
    reports.push(argv);
    return { ok: true, stdout: '', error: null };
  };
  const pass1 = await runWakeRunners(state, [runner], runnerDeps(d, NOW, run));
  assert.equal(pass1.schedules.lastDelivered, 2);
  const sentMessages = () => fakeSocket.received.filter((m) => m.type === 'send_message').map((m) => ({ id: m.session_id, text: m.prompt }));
  assert.deepEqual(sentMessages(), [
    { id: CUT_B, text: 'Watchdog: check lanes (outstanding)' },
    { id: CUT_A, text: 'Independent tick' },
  ], 'cut-over schedule lands on B while independent schedule stays on A');
  assert.deepEqual(withdrawn, [{ session: CUT_A, id: 'q-stale' }], 'stale queued wake on predecessor is withdrawn');
  assert.deepEqual(queues.get(CUT_A).map((q) => q.id), ['q-user'], 'unrelated user queue item on predecessor stays untouched');
  assert.ok(pass1.schedules.open[CUT_B], 'cut-over delivery opens hold on B');
  assert.equal(pass1.schedules.open[CUT_A].message, 'Independent tick', 'stale watchdog hold on A was cleared while independent job tracks A');

  // 2. New wake and challenge wake (including per-wake cutover without runner config) both land on B.
  nextWakes = [
    { name: 'epoch watchdog', session: CUT_A, message: 'Watchdog: new interval', replaces: 'Watchdog:', done: ['ack', 'new'] },
    { name: 'challenge check', session: CUT_A, cutover: { from: CUT_A, to: CUT_B, confirmedAt: CONFIRMED_T1 }, message: 'Watchdog: challenge verify', replaces: 'Watchdog:', done: ['ack', 'challenge'] },
  ];
  const pass2 = await runWakeRunners(state, [runner], runnerDeps(d, NOW + 60_000, run));
  assert.equal(pass2.schedules.lastDelivered, 2);
  assert.deepEqual(sentMessages().slice(-2), [
    { id: CUT_B, text: 'Watchdog: new interval' },
    { id: CUT_B, text: 'Watchdog: challenge verify' },
  ]);
  assert.deepEqual(reports, [['ack', 'outstanding'], ['ack', 'independent'], ['ack', 'new'], ['ack', 'challenge']]);

  // 3. Ordinary direct `shepherd send` to predecessor A still reaches A directly.
  const direct = await operateSend(d, { session_id: CUT_A, message: 'Direct operator check', as_user: true });
  assert.equal(direct.ok, true);
  assert.equal(direct.session_id, CUT_A);
  assert.equal(direct.followed_from, undefined);
  assert.equal(sentMessages().at(-1).id, CUT_A);

  // 4. Legitimate issue-drain redirect (without any cutover field) still routes D -> C.
  const drainRunner = { name: 'drains', command: ['poll'], everySeconds: 60, delivery: 'immediate' };
  nextWakes = [{ session: CUT_D, message: 'New issue #10', done: ['ack', 'drain'] }];
  const drainPass = await runWakeRunners(path.join(home, 'state-drain'), [drainRunner], runnerDeps(d, NOW, run));
  assert.equal(drainPass.drains.lastDelivered, 1);
  assert.equal(sentMessages().at(-1).id, CUT_C);

  // 5. Oversize (>500 MB) non-cutover redirect still works without regression.
  const overHome = tmp('wake-oversize-preserve-');
  t.after(() => fs.rmSync(overHome, { recursive: true, force: true }));
  const overApp = fakeApp({ workspaces: [lane(CUT_A, 'Giant (1)'), lane(CUT_B, 'Giant (2)')] });
  const overD = testDeps(overHome, { app: overApp });
  sparseHistory(overHome, CUT_A, 520 * 1024 * 1024);
  sessionHistory(overHome, CUT_B, `Succeeds: ${CUT_A}`, { turned: true });
  const overRunner = { name: 'oversize', command: ['poll'], everySeconds: 60, delivery: 'immediate' };
  await runWakeRunners(overD.state, [overRunner], runnerDeps(overD, NOW, async () => printed({ wakes: [{ session: CUT_A, message: 'Oversize wake' }] })));
  assert.equal(overApp.sent[0].id, CUT_B);

  const decisions = readWakeDecisions(state);
  assert.equal(decisions.filter((x) => x.decision === 'delivered' && x.resolvedSession === CUT_B).length, 3);
  assert.match(decisions[0].reason, /confirmed cutover 10000000 -> 20000000/);
});

test('multi-hop confirmed cutover (A -> B -> C) traverses live or archived intermediate hops and holds on broken or cyclic chains', async (t) => {
  const home = tmp('wake-cutover-multihop-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const workspaces = [lane(CUT_A, 'Worker (1)'), lane(CUT_B, 'Worker (2)'), lane(CUT_C, 'Worker (3)')];
  sessionHistory(home, CUT_A, 'Origin.', { turned: true });
  sessionHistory(home, CUT_B, `Succeeds: ${CUT_A}`, { turned: true, at: NOW - 7200_000 });
  sessionHistory(home, CUT_C, `Succeeds: ${CUT_B}`, { turned: true, at: NOW - 3600_000 });
  const app = fakeApp({ workspaces });
  const d = testDeps(home, { app });

  // 1. Chained runner cutovers A -> B -> C with all three live.
  const chainedRunner = {
    name: 'schedules',
    command: ['poll'],
    everySeconds: 60,
    delivery: 'immediate',
    cutovers: [
      { schedule: 'epoch watchdog', from: CUT_A, to: CUT_B, confirmedAt: CONFIRMED_T1 },
      { schedule: 'epoch watchdog', from: CUT_B, to: CUT_C, confirmedAt: CONFIRMED_T2 },
    ],
  };
  await runWakeRunners(path.join(home, 's1'), [chainedRunner], runnerDeps(d, NOW, async () => printed({
    wakes: [{ name: 'epoch watchdog', session: CUT_A, message: 'Chained wake' }],
  })));
  assert.deepEqual(app.sent, [{ id: CUT_C, text: 'Chained wake' }]);

  // 2. Direct multi-hop cutover { from: A, to: C } when middle hop B is archived.
  app.sent.length = 0;
  workspaces.splice(1, 1); // archive B
  await runWakeRunners(path.join(home, 's2'), [{ name: 'schedules', command: ['poll'], everySeconds: 60, delivery: 'immediate' }], runnerDeps(d, NOW, async () => printed({
    wakes: [{ name: 'epoch watchdog', session: CUT_A, cutover: { from: CUT_A, to: CUT_C, confirmedAt: CONFIRMED_T2 }, message: 'Direct multi-hop' }],
  })));
  assert.deepEqual(app.sent, [{ id: CUT_C, text: 'Direct multi-hop' }]);

  // 3. Unconfirmed extra hop: cutover confirms A -> B only while B is live and C unilaterally claims Succeeds: B -> stays on B.
  app.sent.length = 0;
  workspaces.splice(1, 0, lane(CUT_B, 'Worker (2)'));
  await runWakeRunners(path.join(home, 's3'), [{ name: 'schedules', command: ['poll'], everySeconds: 60, delivery: 'immediate' }], runnerDeps(d, NOW, async () => printed({
    wakes: [{ name: 'epoch watchdog', session: CUT_A, cutover: { from: CUT_A, to: CUT_B, confirmedAt: CONFIRMED_T1 }, message: 'Stops at B' }],
  })));
  assert.deepEqual(app.sent, [{ id: CUT_B, text: 'Stops at B' }], 'does not jump past confirmed target B to unconfirmed C');

  // 4. Broken intermediate hop (B does not succeed A) holds closed.
  const brokenHome = tmp('wake-cutover-broken-');
  t.after(() => fs.rmSync(brokenHome, { recursive: true, force: true }));
  sessionHistory(brokenHome, CUT_A, 'Origin.', { turned: true });
  sessionHistory(brokenHome, CUT_B, 'Unrelated kickoff.', { turned: true });
  sessionHistory(brokenHome, CUT_C, `Succeeds: ${CUT_B}`, { turned: true });
  const brokenApp = fakeApp({ workspaces: [lane(CUT_A, 'W1'), lane(CUT_B, 'W2'), lane(CUT_C, 'W3')] });
  const brokenD = testDeps(brokenHome, { app: brokenApp });
  const brokenReports = [];
  const brokenState = await runWakeRunners(brokenD.state, [{ name: 'schedules', command: ['poll'], everySeconds: 60, delivery: 'immediate' }], runnerDeps(brokenD, NOW, async (argv) => {
    if (argv[0] === 'poll') return printed({ wakes: [{ name: 's', session: CUT_A, cutover: { from: CUT_A, to: CUT_C, confirmedAt: CONFIRMED_T2 }, message: 'Should hold', done: ['ack'] }] });
    brokenReports.push(argv);
    return { ok: true, stdout: '', error: null };
  }));
  assert.equal(brokenApp.sent.length, 0);
  assert.equal(brokenState.schedules.lastDelivered, 0);
  assert.equal(readWakeDecisions(brokenD.state)[0].decision, 'held');
  assert.match(brokenReports[0][2], /^held: .*does not confirm Succeeds:/);

  // 5. Cyclic cutover hops (A -> B, B -> A) hold closed.
  const cyclicRes = resolveWakeTarget(d, [row(CUT_A, { name: 'W1' }), row(CUT_B, { name: 'W2' })], {
    name: 'epoch watchdog',
    session: CUT_A,
    cutovers: [
      { schedule: 'epoch watchdog', from: CUT_A, to: CUT_B, confirmedAt: CONFIRMED_T1 },
      { schedule: 'epoch watchdog', from: CUT_B, to: CUT_A, confirmedAt: CONFIRMED_T2 },
    ],
  }, { now: NOW });
  assert.equal(cyclicRes.ok, false);
  assert.equal(cyclicRes.hold, true);
  assert.equal(cyclicRes.code, 'cutover-cycle');
});

test('confirmed cutover holds on stale ownership, ambiguity, stopped targets, explicit predecessor stop, and unverified claims (never falling back)', async (t) => {
  const home = tmp('wake-cutover-controls-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const workspaces = [
    lane(CUT_A, 'Worker (1)'),
    lane(CUT_B, 'Worker (2)'),
    lane(CUT_C, 'Worker (3)'),
    lane(CUT_D, 'Other Worker'),
    lane(OWNER, 'Owner'),
  ];
  sessionHistory(home, CUT_A, 'Origin.', { turned: true });
  sessionHistory(home, CUT_B, `Succeeds: ${CUT_A}`, { turned: true, at: NOW - 7200_000 });
  sessionHistory(home, CUT_C, `Succeeds: ${CUT_B}`, { turned: true, at: NOW - 3600_000 });
  sessionHistory(home, CUT_D, 'Independent.', { turned: true });
  sessionHistory(home, OWNER, 'Owner.', { turned: true });

  const runHoldCase = async (label, { runner, wake, ws = workspaces, setup = () => {} }) => {
    const caseHome = tmp('wake-cutover-case-');
    t.after(() => fs.rmSync(caseHome, { recursive: true, force: true }));
    sessionHistory(caseHome, CUT_A, 'Origin.', { turned: true });
    sessionHistory(caseHome, CUT_B, `Succeeds: ${CUT_A}`, { turned: true, at: NOW - 7200_000 });
    sessionHistory(caseHome, CUT_C, `Succeeds: ${CUT_B}`, { turned: true, at: NOW - 3600_000 });
    sessionHistory(caseHome, CUT_D, 'Independent.', { turned: true });
    sessionHistory(caseHome, OWNER, 'Owner.', { turned: true });
    setup(caseHome);
    const app = fakeApp({ workspaces: ws });
    const d = testDeps(caseHome, { app });
    const reports = [];
    const states = await runWakeRunners(d.state, [runner], runnerDeps(d, NOW, async (argv) => {
      if (argv[0] === 'poll') return printed({ wakes: [wake] });
      reports.push(argv);
      return { ok: true, stdout: '', error: null };
    }));
    assert.equal(app.sent.length, 0, `${label}: must not deliver to predecessor, target, or fallback`);
    assert.equal(states[runner.name].lastDelivered, 0, label);
    const decisions = readWakeDecisions(d.state);
    assert.equal(decisions[0].decision, 'held', label);
    assert.equal(reports[0][1], '--error', label);
    assert.match(reports[0][2], /^held:/, label);
    return { reason: decisions[0].reason, error: reports[0][2] };
  };

  const baseRunner = { name: 'schedules', command: ['poll'], everySeconds: 60, delivery: 'immediate', fallbackRole: 'owner' };

  // 1. Stale ownership: cutover predecessor does not match wake session.
  const staleFrom = await runHoldCase('stale from', {
    runner: baseRunner,
    wake: { name: 'epoch watchdog', session: CUT_D, cutover: { from: CUT_A, to: CUT_B, confirmedAt: CONFIRMED_T1 }, message: 'Watchdog', done: ['ack'] },
  });
  assert.match(staleFrom.reason, /does not match target/);

  // 2. Stale ownership: wake cutover pins superseded B while runner moved B -> C.
  const staleTip = await runHoldCase('superseded wake cutover', {
    runner: {
      ...baseRunner,
      cutovers: [
        { schedule: 'epoch watchdog', from: CUT_A, to: CUT_B, confirmedAt: CONFIRMED_T1 },
        { schedule: 'epoch watchdog', from: CUT_B, to: CUT_C, confirmedAt: CONFIRMED_T2 },
      ],
    },
    wake: { name: 'epoch watchdog', session: CUT_A, cutover: { from: CUT_A, to: CUT_B, confirmedAt: CONFIRMED_T1 }, message: 'Challenge', done: ['ack'] },
  });
  assert.match(staleTip.reason, /superseded session/);

  // 3. Stale ownership: out-of-order confirmedAt across hops.
  const badOrder = await runHoldCase('out-of-order confirmedAt', {
    runner: {
      ...baseRunner,
      cutovers: [
        { schedule: 'epoch watchdog', from: CUT_A, to: CUT_B, confirmedAt: CONFIRMED_T2 },
        { schedule: 'epoch watchdog', from: CUT_B, to: CUT_C, confirmedAt: CONFIRMED_T1 },
      ],
    },
    wake: { name: 'epoch watchdog', session: CUT_A, message: 'Watchdog', done: ['ack'] },
  });
  assert.match(badOrder.reason, /earlier than prior hop/);

  // 4. Stale ownership: schedule mismatch on wake.cutover.schedule.
  const badSchedule = await runHoldCase('schedule mismatch', {
    runner: baseRunner,
    wake: { name: 'epoch watchdog', session: CUT_A, cutover: { schedule: 'other schedule', from: CUT_A, to: CUT_B, confirmedAt: CONFIRMED_T1 }, message: 'Watchdog', done: ['ack'] },
  });
  assert.match(badSchedule.reason, /scoped to schedule "other schedule"/);

  // 5. Unverified: future confirmedAt.
  const futureConfirm = await runHoldCase('future confirmedAt', {
    runner: baseRunner,
    wake: { name: 'epoch watchdog', session: CUT_A, cutover: { from: CUT_A, to: CUT_B, confirmedAt: new Date(NOW + 10 * 60_000).toISOString() }, message: 'Watchdog', done: ['ack'] },
  });
  assert.match(futureConfirm.reason, /in the future/);

  // 6. Unverified: successor has Succeeds: A and is still running its first turn (not yet completed).
  const unturned = await runHoldCase('unturned running successor', {
    runner: baseRunner,
    ws: [lane(CUT_A, 'Worker (1)'), lane(CUT_B, 'Worker (2)', { isRunning: true }), lane(OWNER, 'Owner')],
    wake: { name: 'epoch watchdog', session: CUT_A, cutover: { from: CUT_A, to: CUT_B, confirmedAt: CONFIRMED_T1 }, message: 'Watchdog', done: ['ack'] },
    setup: (h) => sessionHistory(h, CUT_B, `Succeeds: ${CUT_A}`, { turned: false }),
  });
  assert.match(unturned.reason, /has not completed its first turn/);

  // 6b. Stuck successor (not running, stopped mid-turn) also holds closed.
  const stuckTarget = await runHoldCase('stuck successor', {
    runner: baseRunner,
    wake: { name: 'epoch watchdog', session: CUT_A, cutover: { from: CUT_A, to: CUT_B, confirmedAt: CONFIRMED_T1 }, message: 'Watchdog', done: ['ack'] },
    setup: (h) => sessionHistory(h, CUT_B, `Succeeds: ${CUT_A}`, { turned: false }),
  });
  assert.match(stuckTarget.reason, /loop stopped/);

  // 7. Unverified: successor is not live in the sidebar (archived/missing).
  const missingTarget = await runHoldCase('archived successor', {
    runner: baseRunner,
    ws: [lane(CUT_A, 'Worker (1)'), lane(CUT_B, 'Worker (2)', { archivedAt: new Date(NOW - 60_000).toISOString() }), lane(OWNER, 'Owner')],
    wake: { name: 'epoch watchdog', session: CUT_A, cutover: { from: CUT_A, to: CUT_B, confirmedAt: CONFIRMED_T1 }, message: 'Watchdog', done: ['ack'] },
  });
  assert.match(missingTarget.reason, /is archived/);

  // 8. Ambiguous: rival live claimant also claims Succeeds: A.
  const rivalClaim = await runHoldCase('rival live claimants', {
    runner: baseRunner,
    ws: [lane(CUT_A, 'Worker (1)'), lane(CUT_B, 'Worker (2)'), lane(CUT_RIVAL, 'Worker (rival)'), lane(OWNER, 'Owner')],
    wake: { name: 'epoch watchdog', session: CUT_A, cutover: { from: CUT_A, to: CUT_B, confirmedAt: CONFIRMED_T1 }, message: 'Watchdog', done: ['ack'] },
    setup: (h) => sessionHistory(h, CUT_RIVAL, `Succeeds: ${CUT_A}`, { turned: true }),
  });
  assert.match(rivalClaim.reason, /live successor claimants/);

  // 9. Ambiguous: conflicting cutover targets for A.
  const conflictingTargets = await runHoldCase('conflicting cutover targets', {
    runner: {
      ...baseRunner,
      cutovers: [
        { schedule: 'epoch watchdog', from: CUT_A, to: CUT_B, confirmedAt: CONFIRMED_T1 },
        { schedule: 'epoch watchdog', from: CUT_A, to: CUT_D, confirmedAt: CONFIRMED_T2 },
      ],
    },
    wake: { name: 'epoch watchdog', session: CUT_A, message: 'Watchdog', done: ['ack'] },
  });
  assert.match(conflictingTargets.reason, /conflicting cutover targets/);

  // 10. Stopped successor (stopped by person, stuck, interrupted) holds closed.
  const stoppedTarget = await runHoldCase('stopped successor', {
    runner: baseRunner,
    wake: { name: 'epoch watchdog', session: CUT_A, cutover: { from: CUT_A, to: CUT_B, confirmedAt: CONFIRMED_T1 }, message: 'Watchdog', done: ['ack'] },
    setup: (h) => writeHistory(h, CUT_B, [
      { type: 'user.message', data: { content: `Succeeds: ${CUT_A}` }, at: NOW - 600_000 },
      { type: 'assistant.turn_end', at: NOW - 500_000 },
      { type: 'abort', data: { reason: 'user_initiated' }, at: NOW - 60_000 },
    ]),
  });
  assert.match(stoppedTarget.reason, /stopped by the person/);

  const interruptedTarget = await runHoldCase('interrupted successor', {
    runner: baseRunner,
    ws: [lane(CUT_A, 'Worker (1)'), lane(CUT_B, 'Worker (2)', { wasInterrupted: true }), lane(OWNER, 'Owner')],
    wake: { name: 'epoch watchdog', session: CUT_A, cutover: { from: CUT_A, to: CUT_B, confirmedAt: CONFIRMED_T1 }, message: 'Watchdog', done: ['ack'] },
  });
  assert.match(interruptedTarget.reason, /interrupted and has not resumed/);

  // 11. Explicit stop on predecessor is preserved (never redirected past an explicit user stop).
  const explicitStopPred = await runHoldCase('explicit stop on predecessor', {
    runner: baseRunner,
    wake: { name: 'epoch watchdog', session: CUT_A, cutover: { from: CUT_A, to: CUT_B, confirmedAt: CONFIRMED_T1 }, message: 'Watchdog', done: ['ack'] },
    setup: (h) => writeHistory(h, CUT_A, [
      { type: 'user.message', data: { content: 'Origin.' }, at: NOW - 600_000 },
      { type: 'abort', data: { reason: 'user_initiated' }, at: NOW - 60_000 },
    ]),
  });
  assert.match(explicitStopPred.reason, /preserving explicit stop/);

  // 12. Session listing unavailable when cutover is declared holds closed instead of sending to predecessor.
  const noListSent = [];
  const noListDecisions = [];
  const noListState = await runWakeRunner(
    { name: 'schedules', command: ['poll'], everySeconds: 60, delivery: 'immediate' },
    {
      run: async () => printed({ wakes: [{ name: 'epoch watchdog', session: CUT_A, cutover: { from: CUT_A, to: CUT_B, confirmedAt: CONFIRMED_T1 }, message: 'Watchdog' }] }),
      send: async (...args) => { noListSent.push(args); return { ok: true, error: null }; },
      delivered: () => false,
      onDecisions: (entries) => noListDecisions.push(...entries),
      now: NOW,
    },
  );
  assert.equal(noListSent.length, 0);
  assert.equal(noListState.lastDelivered, 0);
  assert.equal(noListDecisions[0].decision, 'held');
  assert.match(noListDecisions[0].reason, /session listing is unavailable/);

  // 13. Already-migrated wake targeting B with runner cutover A -> B still verifies and delivers cleanly to B.
  const migHome = tmp('wake-cutover-migrated-');
  t.after(() => fs.rmSync(migHome, { recursive: true, force: true }));
  sessionHistory(migHome, CUT_A, 'Origin.', { turned: true });
  sessionHistory(migHome, CUT_B, `Succeeds: ${CUT_A}`, { turned: true });
  const migApp = fakeApp({ workspaces: [lane(CUT_A, 'Worker (1)'), lane(CUT_B, 'Worker (2)')] });
  const migD = testDeps(migHome, { app: migApp });
  await runWakeRunners(migD.state, [{
    name: 'schedules', command: ['poll'], everySeconds: 60, delivery: 'immediate',
    cutovers: [{ schedule: 'epoch watchdog', from: CUT_A, to: CUT_B, confirmedAt: CONFIRMED_T1 }],
  }], runnerDeps(migD, NOW, async () => printed({ wakes: [{ name: 'epoch watchdog', session: CUT_B, message: 'Already on B' }] })));
  assert.deepEqual(migApp.sent, [{ id: CUT_B, text: 'Already on B' }]);

  // 14. Unscoped runner cutover A -> B redirects A while leaving unrelated session D untouched.
  const unscopedApp = fakeApp({ workspaces: [lane(CUT_A, 'Worker (1)'), lane(CUT_B, 'Worker (2)'), lane(CUT_D, 'Independent')] });
  const unscopedD = testDeps(migHome, { app: unscopedApp, state: path.join(migHome, 's-unscoped') });
  sessionHistory(migHome, CUT_D, 'Independent.', { turned: true });
  await runWakeRunners(unscopedD.state, [{
    name: 'schedules', command: ['poll'], everySeconds: 60, delivery: 'immediate',
    cutovers: [{ from: CUT_A, to: CUT_B, confirmedAt: CONFIRMED_T1 }],
  }], runnerDeps(unscopedD, NOW, async () => printed({
    wakes: [
      { session: CUT_A, message: 'On A -> B' },
      { session: CUT_D, message: 'Stays on D' },
    ],
  })));
  assert.deepEqual(unscopedApp.sent, [
    { id: CUT_B, text: 'On A -> B' },
    { id: CUT_D, text: 'Stays on D' },
  ]);

  // 15. Role-based wake rejects rival live Succeeds claimants as ambiguous-role instead of picking newest.
  const roleHome = tmp('wake-role-rival-');
  t.after(() => fs.rmSync(roleHome, { recursive: true, force: true }));
  sessionHistory(roleHome, CUT_A, 'Origin.', { turned: true });
  sessionHistory(roleHome, CUT_B, `Succeeds: ${CUT_A}`, { turned: true, at: NOW - 7200_000 });
  sessionHistory(roleHome, CUT_RIVAL, `Succeeds: ${CUT_A}`, { turned: true, at: NOW - 3600_000 });
  const roleD = testDeps(roleHome);
  const ambigRole = resolveRoleSession(roleD, [row(CUT_A, { name: 'Widget Watchdog' }), row(CUT_B, { name: 'Fresh 1' }), row(CUT_RIVAL, { name: 'Fresh 2' })], 'widget watchdog');
  assert.equal(ambigRole.ok, false);
  assert.equal(ambigRole.code, 'ambiguous-role');

  // 16. Archived rival with live descendant still holds cutover as ambiguous.
  const branchHome = tmp('wake-cutover-branch-rival-');
  t.after(() => fs.rmSync(branchHome, { recursive: true, force: true }));
  sessionHistory(branchHome, CUT_A, 'Origin.', { turned: true });
  sessionHistory(branchHome, CUT_B, `Succeeds: ${CUT_A}`, { turned: true });
  sessionHistory(branchHome, CUT_RIVAL, `Succeeds: ${CUT_A}`, { turned: true });
  sessionHistory(branchHome, CUT_RIVAL_CHILD, `Succeeds: ${CUT_RIVAL}`, { turned: true });
  const branchD = testDeps(branchHome);
  const branchRes = resolveWakeTarget(branchD, [
    row(CUT_A, { name: 'W1' }),
    row(CUT_B, { name: 'W2' }),
    row(CUT_RIVAL, { name: 'Rival archived', archived: true }),
    row(CUT_RIVAL_CHILD, { name: 'Rival live child' }),
  ], { session: CUT_A, cutover: { from: CUT_A, to: CUT_B, confirmedAt: CONFIRMED_T1 } }, { now: NOW });
  assert.equal(branchRes.ok, false);
  assert.equal(branchRes.hold, true);
  assert.equal(branchRes.code, 'cutover-ambiguous');

  // 17. Role-based wake with confirmed cutover delivers when verified and holds when stale.
  const roleCutRes = resolveWakeTarget(migD, [
    row(CUT_A, { name: 'Epoch Watchdog' }),
    row(CUT_B, { name: 'Epoch Watchdog (2)' }),
  ], { role: 'epoch watchdog', cutover: { from: CUT_A, to: CUT_B, confirmedAt: CONFIRMED_T1 } }, { now: NOW });
  assert.equal(roleCutRes.ok, true);
  assert.equal(roleCutRes.session, CUT_B);
  assert.equal(roleCutRes.cutover, true);
  const roleStaleRes = resolveWakeTarget(migD, [
    row(CUT_D, { name: 'Epoch Watchdog' }),
    row(CUT_B, { name: 'Other' }),
  ], { role: 'epoch watchdog', cutover: { from: CUT_A, to: CUT_B, confirmedAt: CONFIRMED_T1 } }, { now: NOW });
  assert.equal(roleStaleRes.ok, false);
  assert.equal(roleStaleRes.hold, true);
  assert.equal(roleStaleRes.code, 'cutover-stale');
});

test('confirmed cutover routes past unarchived crash-stopped predecessor (state="stopped", detail="killed") while still holding on explicit person stops, history user_initiated aborts, and killed targets', (t) => {
  const home = tmp('wake-cutover-crash-pred-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const PRED = 'aa900000-0000-4000-8000-00000000000b';
  const SUCC = 'bb900000-0000-4000-8000-00000000000c';
  const d = testDeps(home);
  const cutover = { from: PRED, to: SUCC, confirmedAt: new Date(NOW - 30_000).toISOString(), schedule: 'worker-loop' };
  const wakeSpec = { name: 'worker-loop', session: PRED, cutover };

  // Predecessor crashed mid-turn (no user_initiated abort) and remains unarchived in sidebar as state="stopped", detail="killed".
  writeHistory(home, PRED, [
    { type: 'user.message', data: { content: 'Run assignment.' }, at: NOW - 120_000 },
    { type: 'assistant.turn_start', data: {}, at: NOW - 60_000 },
  ]);
  sessionHistory(home, SUCC, `Succeeds: ${PRED}\n\nResume step 2.`, { turned: true, at: NOW - 20_000 });

  const predKilled = row(PRED, { name: 'Worker (2)', state: 'stopped', detail: 'killed', isRunning: false });
  const succLive = row(SUCC, { name: 'Worker (3)', state: 'idle', detail: 'its turn ended', isRunning: false });

  // Non-person crash detail on predecessor allows cutover to verified live successor C.
  assert.equal(explicitStopReason(predKilled, d), null);
  const delivered = resolveWakeTarget(d, [predKilled, succLive], wakeSpec, { now: NOW });
  assert.equal(delivered.ok, true);
  assert.equal(delivered.session, SUCC);
  assert.equal(delivered.cutover, true);

  // Target C in state="stopped", detail="killed" STILL holds closed via stoppedReason.
  const succKilled = row(SUCC, { name: 'Worker (3)', state: 'stopped', detail: 'killed', isRunning: false });
  assert.match(stoppedReason(d, succKilled), /stopped \(killed\)/);
  const heldDeadTarget = resolveWakeTarget(d, [predKilled, succKilled], wakeSpec, { now: NOW });
  assert.equal(heldDeadTarget.ok, false);
  assert.equal(heldDeadTarget.hold, true);
  assert.equal(heldDeadTarget.code, 'cutover-stopped');
  assert.equal(heldDeadTarget.session, SUCC);

  // Explicit person stop detail on predecessor holds closed.
  const predPersonStop = row(PRED, { name: 'Worker (2)', state: 'stopped', detail: 'stopped by the person', isRunning: false });
  const heldPersonDetail = resolveWakeTarget(d, [predPersonStop, succLive], wakeSpec, { now: NOW });
  assert.equal(heldPersonDetail.ok, false);
  assert.equal(heldPersonDetail.hold, true);
  assert.equal(heldPersonDetail.code, 'cutover-stopped');

  // Ambiguous bare state="stopped" with no crash detail fails closed.
  const predBareStopped = row(PRED, { name: 'Worker (2)', state: 'stopped', detail: '', isRunning: false });
  const heldBare = resolveWakeTarget(d, [predBareStopped, succLive], wakeSpec, { now: NOW });
  assert.equal(heldBare.ok, false);
  assert.equal(heldBare.hold, true);
  assert.equal(heldBare.code, 'cutover-stopped');

  // History user_initiated abort on predecessor holds closed EVEN WHEN row detail says "killed" or is empty.
  writeHistory(home, PRED, [
    { type: 'user.message', data: { content: 'Run assignment.' }, at: NOW - 120_000 },
    { type: 'abort', data: { reason: 'user_initiated' }, at: NOW - 60_000 },
  ]);
  for (const predRow of [predKilled, predBareStopped]) {
    assert.match(explicitStopReason(predRow, d), /stopped by the person/);
    const heldByHistory = resolveWakeTarget(d, [predRow, succLive], wakeSpec, { now: NOW });
    assert.equal(heldByHistory.ok, false);
    assert.equal(heldByHistory.hold, true);
    assert.equal(heldByHistory.code, 'cutover-stopped');
    assert.match(heldByHistory.reason, /preserving explicit stop/);
  }
});


