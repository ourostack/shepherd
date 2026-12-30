// Wakes for sessions on another Mac, offline: a pretend ssh (fake-ssh.mjs) runs the far side's command line under a real zsh with
// a fake remote home, and the far side is this checkout's own `shepherd deliver-wake` against a pretend app (fake-app.mjs). The
// runner reports success only on a matching log entry, and failure only on a refusal before sending. No real host, app or
// account is touched, and both Macs' state lives in the test's temporary folder.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { REMOTE_NODES, REMOTE_SHEPHERD, deliveriesDir, findWake, judgeRemote, markedText, markerLine, payloadDigest, readRecord, readRecords, remoteCommand, remoteConfig, remoteWakeLines, saveRecord, wakeId, wireOccurrence } from '../src/remote-wakes.mjs';
import { parseWakeOutput, runDueWakes, runWakeRunner, runWakeRunners, wakeSender } from '../src/wakes.mjs';
import { historyFile, stateDir } from '../src/sessions.mjs';
import { retireLegacySchedule } from '../src/schedule-retirement.mjs';
import * as shepherd from '../src/index.mjs';
import { startFakeApp } from './fake-app.mjs';
import { copilotReplies } from './fake-copilot.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(here, '..', 'bin', 'shepherd.mjs');
const FAKE_SSH = path.join(here, 'fake-ssh.mjs');
const FAR = 'b1000000-0000-4000-8000-0000000000b1';
const LOCAL = 'b2000000-0000-4000-8000-0000000000b2';
const GONE = 'b3000000-0000-4000-8000-0000000000b3';
const RUNNER = { name: 'schedules', command: ['/bin/desk', 'poll'], everySeconds: 300, delivery: 'immediate' };
const TRICKY = `Check what's left (in "Desk's" queue): run \`ls *.md\` and [a-z]?? then echo $HOME; rm -rf ~/x && echo 'done' | tee >(cat) \\ end\nsecond line — ünïcødé`;

const lane = (id, sessionId) => ({
  id, name: `Lane ${id}`, branch: 'b', workspaceType: 'worktree', checkoutBindings: [{ repoFullName: 'example/project' }],
  session: { sessionId, isRunning: false, updatedAt: new Date(Date.now() - 60_000).toISOString(), executionLocation: 'local' },
});
const event = (type, data, at = Date.now()) => JSON.stringify({ type, data, timestamp: new Date(at).toISOString() });
const settle = async (until, ms = 20_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) if (until()) return;
  throw new Error('timed out waiting');
};

// Two Macs in one temporary folder: this Mac's state, and the far Mac's home with its app (one live session, FAR).
async function withMacs(fn, { reply = null, hosts = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-remote-'));
  const state = stateDir(root);
  const farHome = path.join(root, 'far');
  const appHome = path.join(farHome, '.copilot');
  const base = copilotReplies({ workspaces: [lane('w-far', FAR)] });
  const queue = [];
  const app = await startFakeApp(appHome, { turns: true, reply: (m) => {
    if (m.type === 'send_message') return reply?.(m, appHome) ?? null;
    if (m.type === 'get_session_queue') return [{ type: 'command_result', request_id: m.request_id, session_id: m.session_id,
      data: { items: queue, in_flight_steering_count: 0, steering_messages: [] } }];
    return base(m);
  } });
  const history = historyFile(appHome, FAR);
  fs.mkdirSync(path.dirname(history), { recursive: true });
  fs.writeFileSync(history, `${[event('user.message', { content: 'Carry on.' }, Date.now() - 120_000), event('assistant.message', { content: 'Done.' }, Date.now() - 110_000), event('assistant.turn_end', {}, Date.now() - 100_000)].join('\n')}\n`);
  const sshConfig = path.join(root, 'ssh.json');
  const log = path.join(root, 'ssh.log');
  const setHost = (mode) => fs.writeFileSync(sshConfig, JSON.stringify({ log, hosts: { laptop: { home: farHome, mode } } }));
  setHost('up');
  const remoteFile = path.join(root, 'remote.json');
  fs.writeFileSync(remoteFile, JSON.stringify({ sessions: { [FAR]: { host: 'laptop' }, [GONE]: { host: 'laptop' } }, hosts: hosts ?? { laptop: { node: process.execPath, shepherd: BIN } } }));
  const w = {
    root, state, farHome, appHome, app, history, setHost, queue,
    reports: [],
    localSends: [],
    reportOk: true,
    output: { wakes: [] },
    sends: () => app.received.filter((m) => m.type === 'send_message'),
    calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []),
    contents: () => fs.readFileSync(history, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.type === 'user.message').map((e) => e.data.content),
    deps: (timeoutMs) => ({
      run: async (argv) => {
        if (argv[1] === 'poll') return { ok: true, stdout: JSON.stringify(w.output), error: null };
        w.reports.push(argv);
        return w.reportOk ? { ok: true, stdout: '', error: null } : { ok: false, stdout: '', error: 'desk failed: state is locked' };
      },
      send: async (session, message) => { w.localSends.push([session, message]); return { ok: true, error: null }; },
      delivered: () => false,
      now: Date.now(),
      remote: { config: remoteConfig(remoteFile), state, ssh: [process.execPath, FAKE_SSH, sshConfig], ...(timeoutMs ? { timeoutMs } : {}) },
    }),
    go: (wakes, { timeoutMs, onDecisions } = {}) => {
      w.output = { wakes };
      return runWakeRunner(RUNNER, { ...w.deps(timeoutMs), ...(onDecisions ? { onDecisions } : {}) }, {});
    },
    records: () => readRecords(state),
  };
  try { return await fn(w); } finally {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const wake = (occurrence, message = 'Run the nightly sweep.', extra = {}) => ({
  id: `w-${occurrence}`, name: 'nightly', session: FAR, occurrence, nextAt: '2026-12-24T03:00:00.000Z', seenAt: '2026-12-24T03:00:05.000Z',
  message, replaces: message, done: ['/bin/desk', 'schedule', 'ack', '--name', 'nightly', '--wake', `w-${occurrence}`], ...extra,
});
const idOf = (occurrence, message) => wakeId(occurrence, FAR, payloadDigest(message));

// Pause either side of an await while a second runner uses the same files.
function runnerWorld(state = fs.mkdtempSync(path.join(os.tmpdir(), 'offers-'))) {
  const calls = [];
  const reports = [];
  const decisions = [];
  const w = {
    state, calls, reports, decisions, sessions: new Map([[FAR, { host: 'far' }]]),
    answer: () => 'present',
    receipt: () => ({ ok: true, changed: true }),
    records: () => readRecords(state),
    go: (wakes, runner = RUNNER) => runWakeRunner(runner, {
      now: Date.now(),
      listSessions: w.listSessions,
      resolveTarget: w.resolveTarget,
      onDecisions: (items) => decisions.push(...items),
      run: async (argv) => {
        if (argv[1] === 'poll') return { ok: true, stdout: JSON.stringify({ wakes }) };
        reports.push(argv);
        return { ok: true, stdout: JSON.stringify(await w.receipt()), ...w.exit };
      },
      send: w.send ?? (async () => assert.fail('unexpected local send')),
      remote: {
        state, config: { sessions: w.sessions }, configError: w.configError,
        call: async (_ssh, record, _hosts, { check }) => {
          calls.push({ check, record });
          const result = await w.answer(record, check);
          return { code: w.remoteCode ?? 0, stdout: JSON.stringify({
            contract: 1, state: result, session_id: record.session, occurrence: wireOccurrence(record),
            wake_id: record.wakeId, payload_digest: record.digest, ...(result === 'refused' ? { error: 'not live' } : {}), ...w.evidence,
          }) };
        },
      },
    }),
  };
  return w;
}

const version = (generation, id = `token-${generation}`) => wake('slot', 'Same text.', { generation, id, done: ['ack', id] });

const token = 'b4000000-0000-4000-8000-0000000000b4';
const schedule = (release, id = token) => wake('scheduled', 'A gate passed.', {
  receipt: 'desk-schedule-v1', id, alertOnly: true, gate: { events: ['one'] },
  done: [process.execPath, `/example/drains/releases/${release.repeat(40)}/plugins/desk/mcp/scripts/drains.js`,
    'schedule', 'ack', '--config', '/config', '--name', 'nightly', '--wake', id, '--state', '/state'],
});
const accepted = { ok: true, changed: true, id: token, reason: 'recorded' };

// Exercise the public entry with a private home, one check-only transport on PATH and a recording callback.
function confirmationHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'confirm-'));
  const state = stateDir(home);
  const config = path.join(home, '.config', 'shepherd');
  const dir = path.join(home, 'ouroboros-skills', 'desk', 'drains');
  const script = path.join(dir, 'releases', 'a'.repeat(40), 'plugins', 'desk', 'mcp', 'scripts', 'drains.js');
  const launcher = path.join(dir, 'run.mjs');
  const bin = path.join(home, 'bin');
  for (const folder of [config, bin, path.dirname(script)]) fs.mkdirSync(folder, { recursive: true });
  const { HOME, XDG_STATE_HOME, PATH } = process.env;
  t.after(() => Object.assign(process.env, { HOME, XDG_STATE_HOME, PATH }));
  Object.assign(process.env, { HOME: home, XDG_STATE_HOME: home, PATH: bin });
  const runner = { ...RUNNER, command: [process.execPath, launcher, 'schedule', 'poll', '--config', '/config', '--state', '/state'] };
  const configure = (over = {}) => fs.writeFileSync(path.join(config, 'wakes.json'), JSON.stringify({ enabled: true, runners: [{ ...runner, ...over }] }));
  configure();
  fs.writeFileSync(path.join(config, 'remote.json'), JSON.stringify({ sessions: { [FAR]: { host: 'far' } } }));
  fs.writeFileSync(launcher, "throw Error('must never poll')");
  const log = path.join(home, 'effects');
  fs.writeFileSync(log, '');
  const effects = () => fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  fs.writeFileSync(path.join(bin, 'ssh'), `#!/bin/sh\nexec "${process.execPath}" "${home}/check.cjs" "$@"\n`, { mode: 0o700 });
  fs.writeFileSync(path.join(home, 'check.cjs'), `
    const fs = require('node:fs');
    const input = JSON.parse(fs.readFileSync(0, 'utf8'));
    const check = process.argv.at(-2) === 'far' && process.argv.at(-1).includes("'--check'");
    fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ check, id: input.wake_id }) + '\\n');
    if (!check) process.exit(2);
    const file = process.env.HOME + '/reply';
    const answer = reply => console.log(JSON.stringify({ ...input, contract: 1, state: 'present', ...reply }));
    const replies = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : {};
    if (replies.pause) {
      fs.writeFileSync(file + '.ready', '');
      const until = Date.now() + 15000;
      const wait = () => {
        if (fs.existsSync(file + '.resume')) return answer({});
        if (Date.now() > until) process.exit(3);
        setTimeout(wait, 20);
      };
      wait();
    } else if (Array.isArray(replies)) replies.forEach(answer);
    else answer(replies);
  `);
  fs.writeFileSync(script, `
    const fs = require('node:fs');
    fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv) + '\\n');
    if (fs.existsSync(process.env.HOME + '/publishing')) fs.writeFileSync(fs.readFileSync(process.env.HOME + '/publishing', 'utf8'), '{');
    const file = process.env.HOME + '/receipt';
    const finish = () => console.log(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : JSON.stringify({ ok: true, changed: true, reason: 'recorded', id: process.argv[process.argv.indexOf('--wake') + 1] }));
    if (fs.existsSync(file + '.pause')) {
      const until = Date.now() + 15000;
      const wait = () => {
        if (fs.existsSync(file + '.resume')) return finish();
        if (Date.now() > until) process.exit(3);
        setTimeout(wait, 20);
      };
      wait();
    } else finish();
  `);
  const land = async (minute) => {
    const now = new Date(Date.UTC(2026, 0, 1, 1, minute)).toISOString();
    const occurrence = createHash('sha1').update(JSON.stringify(['nightly', now])).digest('hex').slice(0, 16);
    const finding = { ...schedule('a', randomUUID()), occurrence, nextAt: now, seenAt: now };
    finding.done[1] = script;
    delete finding.gate;
    const w = runnerWorld(state);
    w.answer = () => 'uncertain';
    await w.go([finding]);
    w.answer = () => 'present';
    await w.go([]);
    const pin = readRecord(state, occurrence).pin;
    assert.equal(pin.phase, 'landed');
    assert.equal(pin.lastError, 'no current offer authorizes this receipt');
    assert.deepEqual(w.reports, []);
    return pin;
  };
  const confirm = (pin, authorize = () => true) => shepherd.confirmScheduleReceipt({ occurrence: pin.occurrence, offerId: pin.offerId, authorize });
  return { home, state, land, configure, effects, confirm };
}

test('origin confirmation checks four existing findings out of order and invokes only their original callbacks once', async (t) => {
  const w = confirmationHome(t);
  const pins = [];
  for (const minute of [1, 2, 3, 4]) pins.push(await w.land(minute));
  const newer = await w.land(5);
  const expected = [];
  for (const pin of pins.reverse()) {
    const before = readRecord(w.state, pin.occurrence).pin;
    const seen = [];
    assert.deepEqual(await w.confirm(pin, (candidate) => { seen.push(candidate); return true; }),
      { ok: true, changed: true, id: pin.manifest.id, offerId: pin.offerId, occurrence: pin.occurrence });
    assert.deepEqual(seen, [before, before]);
    expected.push({ check: true, id: pin.wakeId }, pin.done);
    const saved = readRecord(w.state, pin.occurrence);
    assert.equal(saved.pin.phase, 'acked');
    assert.deepEqual(saved.scheduleSettlement, { id: pin.manifest.id, retired: [] });
    await assert.rejects(w.confirm(pin));
  }
  assert.deepEqual(w.effects(), expected);
  assert.deepEqual(readRecord(w.state, newer.occurrence).pin, newer);
  assert.equal(readRecords(w.state).length, 5);
});

test('origin confirmation races can consume the original callback only once', async (t) => {
  const w = confirmationHome(t);
  const pin = await w.land(1);
  const results = await Promise.allSettled([w.confirm(pin), w.confirm(pin)]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.deepEqual(w.effects().filter(Array.isArray), [pin.done]);
  assert.ok(w.effects().filter((effect) => !Array.isArray(effect)).every((effect) => effect.check));
  assert.equal(readRecord(w.state, pin.occurrence).pin.phase, 'acked');
});

test('origin confirmation survives an empty poll and a new finding during its callback', async (t) => {
  const w = confirmationHome(t);
  const original = await w.land(1);
  fs.writeFileSync(path.join(w.home, 'receipt.pause'), '');
  const pending = w.confirm(original);
  await settle(() => w.effects().some(Array.isArray));
  const other = runnerWorld(w.state);
  await other.go([]);
  const newer = await w.land(2);
  fs.writeFileSync(path.join(w.home, 'receipt.resume'), '');
  assert.equal((await pending).id, original.manifest.id);
  assert.deepEqual(other.calls, []);
  assert.deepEqual(w.effects().filter(Array.isArray), [original.done]);
  assert.equal(readRecord(w.state, original.occurrence).pin.phase, 'acked');
  assert.deepEqual(readRecord(w.state, newer.occurrence).pin, newer);
});

test('origin confirmation invalidates a pending positive check when a later check contradicts it', async (t) => {
  const w = confirmationHome(t);
  const pin = await w.land(1);
  const file = path.join(w.home, 'reply');
  fs.writeFileSync(file, JSON.stringify({ pause: true }));
  const first = assert.rejects(w.confirm(pin));
  await settle(() => fs.existsSync(`${file}.ready`));
  fs.writeFileSync(file, JSON.stringify({ state: 'mismatch' }));
  await assert.rejects(w.confirm(pin));
  fs.writeFileSync(`${file}.resume`, '');
  await first;
  assert.deepEqual(w.effects().filter(Array.isArray), []);
  assert.equal(readRecord(w.state, pin.occurrence).pin.phase, 'landed');
});

test('origin confirmation rejects multiple transport answers', async (t) => {
  const w = confirmationHome(t);
  const pin = await w.land(1);
  fs.writeFileSync(path.join(w.home, 'reply'), JSON.stringify([{ state: 'mismatch' }, { state: 'present' }]));
  await assert.rejects(w.confirm(pin));
  assert.deepEqual(w.effects().filter(Array.isArray), []);
});

test('origin confirmation ignores an unpublished unrelated binding while recording a receipt', async (t) => {
  const w = confirmationHome(t);
  const pin = await w.land(1);
  const staged = path.join(w.state, 'schedule-occurrences', `${randomUUID()}.json.123.1234567890.abcdef`);
  fs.writeFileSync(path.join(w.home, 'publishing'), staged);
  assert.equal((await w.confirm(pin)).changed, true);
  assert.equal(readRecord(w.state, pin.occurrence).pin.phase, 'acked');
  assert.deepEqual(w.effects().filter(Array.isArray), [pin.done]);
});

test('origin confirmation refuses missing evidence and changed authority without making a new pin or binding', async (t) => {
  const w = confirmationHome(t);
  const pin = await w.land(1);
  await assert.rejects(w.confirm({ ...pin, occurrence: '0'.repeat(16) }));
  await assert.rejects(w.confirm({ ...pin, offerId: randomUUID() }));
  await assert.rejects(w.confirm(pin, () => false));
  await assert.rejects(w.confirm(pin, async () => true));
  w.configure({ name: 'wrong' });
  await assert.rejects(w.confirm(pin));
  w.configure();
  const file = path.join(w.state, 'schedule-occurrences', `${pin.manifest.id}.json`);
  fs.renameSync(file, `${file}.old`);
  await assert.rejects(w.confirm(pin));
  assert.equal(fs.existsSync(file), false);
  fs.renameSync(path.dirname(file), path.join(w.home, 'unavailable-index'));
  await assert.rejects(w.confirm(pin));
  assert.equal(fs.existsSync(path.dirname(file)), false);
  assert.deepEqual(w.effects(), []);
  assert.deepEqual(readRecords(w.state), [pin]);
});

test('origin confirmation refuses a second UUID claiming the same landing and a changed callback file', async (t) => {
  const w = confirmationHome(t);
  const pin = await w.land(1);
  const id = randomUUID();
  const file = path.join(w.state, 'schedule-occurrences', `${id}.json`);
  fs.writeFileSync(file, JSON.stringify({ id, occurrence: pin.occurrence }));
  await assert.rejects(w.confirm(pin));
  assert.deepEqual(w.effects(), []);
  fs.renameSync(file, path.join(w.home, 'other-binding'));
  let calls = 0;
  await assert.rejects(w.confirm(pin, () => {
    if (++calls === 2) fs.appendFileSync(pin.done[1], '\n// no longer the same release\n');
    return true;
  }));
  assert.deepEqual(w.effects(), [{ check: true, id: pin.wakeId }]);
  assert.equal(readRecord(w.state, pin.occurrence).pin.phase, 'landed');
});

test('origin confirmation fences changes to runner, callback, generation, pin or producer during authorization', async (t) => {
  const w = confirmationHome(t);
  for (const change of ['runner', 'callback', 'generation', 'replacement', 'withdrawal']) {
    w.configure();
    const pin = await w.land(w.effects().length + 1);
    let calls = 0;
    await assert.rejects(w.confirm(pin, () => {
      if (++calls === 1) return true;
      if (change === 'withdrawal') return false;
      if (change === 'runner') w.configure({ name: 'different' });
      else {
        const slot = readRecord(w.state, pin.occurrence);
        if (change === 'callback') slot.pin.done[1] = slot.pin.done[1].replace('a'.repeat(40), 'b'.repeat(40));
        if (change === 'generation') slot.pin.generation++;
        if (change === 'replacement') slot.pin.offerId = randomUUID();
        slot.pin.wakeId = wakeId(wireOccurrence(slot.pin), pin.session, pin.digest);
        saveRecord(w.state, slot);
      }
      return true;
    }));
    assert.equal(calls, 2);
    assert.equal(readRecord(w.state, pin.occurrence).pin.phase, 'landed');
  }
  assert.equal(w.effects().length, 5);
  assert.ok(w.effects().every((effect) => effect.check));
});

test('origin confirmation never reports an ambiguous check or retries an ambiguous receipt', async (t) => {
  const w = confirmationHome(t);
  const pin = await w.land(1);
  for (const reply of [{ state: 'absent' }, { state: 'refused' }, { journal: null }, { wake_id: randomUUID() }]) {
    fs.writeFileSync(path.join(w.home, 'reply'), JSON.stringify(reply));
    await assert.rejects(w.confirm(pin));
  }
  assert.ok(w.effects().every((effect) => effect.check));
  fs.writeFileSync(path.join(w.home, 'reply'), '{}');
  fs.writeFileSync(path.join(w.home, 'receipt'), JSON.stringify({ ...accepted, id: randomUUID() }));
  await assert.rejects(w.confirm(pin));
  await assert.rejects(w.confirm(pin));
  assert.deepEqual(w.effects().filter(Array.isArray), [pin.done]);
  assert.equal(readRecord(w.state, pin.occurrence).pin.phase, 'landed');
});

async function waitingSchedule(original = schedule('a')) {
  const w = runnerWorld();
  w.answer = () => 'uncertain';
  await w.go([original]);
  w.answer = () => 'present';
  w.receipt = () => accepted;
  return w;
}

test('a fresh landing and exact schedule receipt settle only the original across releases', async () => {
  const w = await waitingSchedule();
  w.answer = () => 'absent';
  await w.go([schedule('b')]);
  await w.go([schedule('c'), schedule('c')]);
  assert.deepEqual(w.reports, []);
  assert.equal(w.records().filter((r) => r.blocked).length, 2);
  w.answer = () => 'present';
  await w.go([]);
  assert.equal(w.records()[0].phase, 'landed');
  assert.deepEqual(w.reports, []);
  const retired = readRecord(w.state, 'scheduled').held;
  const result = await w.go([schedule('c'), schedule('c')]);
  assert.equal(result.lastDelivered, 1);
  assert.deepEqual(w.reports, [schedule('a').done]);
  assert.equal(w.records().length, 1);
  assert.equal(w.records()[0].phase, 'acked');
  for (const release of ['b', 'a', 'c', 'd']) assert.equal((await w.go([schedule(release)])).lastDelivered, 0);
  assert.deepEqual(readRecord(w.state, 'scheduled').scheduleSettlement, { id: token, retired });
  assert.deepEqual(remoteWakeLines(w.records(), Date.now()), []);
  assert.equal(w.decisions.filter((d) => d.decision === 'delivered').length, 1);
  assert.equal(w.reports.length, 1);
  assert.deepEqual(w.calls.map((c) => c.check), [false, false, false, true, true], 'asked again while it was pending, never after it landed');
  assert.ok(w.calls.every((c) => c.record.wakeId === w.records()[0].wakeId));
});

test('one schedule UUID cannot route to different occurrences or escape to local delivery', async () => {
  for (const occurrence of ['other', undefined]) {
    for (const prior of [false, true]) {
      const w = prior ? await waitingSchedule() : runnerWorld();
      const local = [];
      w.send = async (session) => { local.push(session); return { ok: true }; };
      w.receipt = () => accepted;
      const other = { ...schedule('b'), occurrence, session: occurrence ? FAR : LOCAL, message: 'Changed.' };
      const result = await w.go(prior ? [other] : [schedule('a'), other]);
      assert.equal(result.lastDelivered, 0);
      assert.match(result.lastError, /occurrence/);
      assert.deepEqual(local, []);
      assert.deepEqual(w.reports, []);
      assert.equal(w.calls.filter((c) => !c.check).length, prior ? 1 : 0);
      if (prior) {
        await w.go([schedule('a')]);
        assert.deepEqual(w.reports, []);
      }
    }
  }
});

test('a local-only runner rejects conflicting schedule UUIDs before routing', async () => {
  const wakes = [schedule('a'), { ...schedule('b'), occurrence: 'other', message: 'Changed.' }];
  const sent = [];
  const result = await runWakeRunner(RUNNER, {
    now: Date.now(),
    run: async () => ({ ok: true, stdout: JSON.stringify({ wakes }) }),
    send: async (session) => { sent.push(session); return { ok: true }; },
  });
  assert.deepEqual(sent, []);
  assert.equal(result.lastDelivered, 0);
});

for (const overlap of [true, false]) {
  test(`a local schedule binds its UUID before ${overlap ? 'a concurrent remote poll during listing' : 'a later remote poll after restart'}`, async () => {
    const local = runnerWorld();
    const remote = runnerWorld(local.state);
    const a = { ...schedule('a'), session: LOCAL };
    const b = { ...schedule('b'), occurrence: 'different', message: 'Changed.' };
    const listing = Promise.withResolvers();
    const released = Promise.withResolvers();
    const sent = [];
    local.send = async (session) => { sent.push(session); return { ok: true }; };
    local.receipt = remote.receipt = () => accepted;
    if (overlap) {
      local.listSessions = () => { listing.resolve(); return released.promise; };
    }
    const original = local.go([a]);
    if (overlap) await listing.promise;
    else await original;
    const second = await remote.go([b]);
    released.resolve([{ id: LOCAL, name: 'target', state: 'idle' }]);
    assert.equal((await original).lastDelivered, 1);
    assert.equal(second.lastDelivered, 0);
    assert.match(second.lastError, /occurrence/);
    assert.deepEqual(sent, [LOCAL]);
    assert.deepEqual(remote.calls, []);
    assert.deepEqual([...local.reports, ...remote.reports], [a.done]);
    assert.deepEqual(remote.records(), []);
    const independent = runnerWorld();
    independent.receipt = () => accepted;
    assert.equal((await independent.go([b])).lastDelivered, 1, 'the same fixture UUID in separate state is independent');
  });
}

test('unchanged local work can retry after a refusal, but damaged UUID evidence stops both routes', async () => {
  const w = runnerWorld();
  const a = { ...schedule('a'), session: LOCAL };
  let sends = 0;
  w.send = async () => ++sends === 1 ? { ok: false, error: 'refused', refused: true } : { ok: true };
  assert.equal((await w.go([a])).lastDelivered, 0);
  assert.equal((await w.go([a])).lastDelivered, 1);
  const file = path.join(w.state, 'schedule-occurrences', `${token}.json`);
  assert.equal(fs.existsSync(file), true);
  fs.writeFileSync(file, '{');
  for (const offer of [a, { ...schedule('b'), occurrence: 'other' }]) {
    assert.equal((await w.go([offer])).lastDelivered, 0);
  }
  assert.equal(sends, 2);
  assert.deepEqual(w.calls, []);
  assert.equal(w.reports.length, 2);
  assert.equal(fs.readFileSync(file, 'utf8'), '{');
});

test('removing the protocol marker cannot reuse a local receipt UUID for another occurrence', async () => {
  const w = runnerWorld();
  const a = { ...schedule('a'), session: LOCAL };
  const sent = [];
  w.send = async (session) => { sent.push(session); return { ok: true }; };
  await w.go([a]);
  await w.go([{ ...a, id: GONE, occurrence: 'changed-id' }]);
  await w.go([{ ...a, receipt: undefined, occurrence: undefined }]);
  await w.go([{ ...schedule('b'), receipt: undefined, occurrence: 'other' }]);
  assert.deepEqual(sent, [LOCAL]);
  assert.deepEqual(w.calls, []);
  assert.deepEqual(w.reports, [a.done]);
});

test('an unmarked Desk UUID cannot send locally or claim the later verified occurrence', async () => {
  const w = runnerWorld();
  const sent = [];
  w.send = async (session) => { sent.push(session); return { ok: true }; };
  w.receipt = () => accepted;
  const unmarked = { ...schedule('a'), receipt: undefined, session: LOCAL };
  for (const offer of [unmarked, { ...unmarked, occurrence: undefined, id: undefined }]) {
    const held = await w.go([offer]);
    assert.equal(held.lastDelivered, 0);
    assert.match(held.lastError, /receipt/);
  }
  assert.deepEqual(sent, []);
  assert.deepEqual(w.reports, []);
  const verified = { ...schedule('b'), occurrence: 'other' };
  assert.equal((await w.go([verified])).lastDelivered, 1);
  assert.deepEqual(w.reports, [verified.done]);
});

test('a legacy Desk key and a generic callback with a UUID keep their local delivery path', async () => {
  const w = runnerWorld();
  w.send = async () => ({ ok: true });
  const legacy = { ...schedule('a', '1234567890abcdef'), receipt: undefined, session: LOCAL };
  const generic = { ...legacy, id: token, occurrence: 'generic', done: ['ack', '--wake', token] };
  assert.equal((await w.go([legacy, generic])).lastDelivered, 2);
  assert.deepEqual(w.reports, [legacy.done, generic.done]);
});

test('local and fallback sends recheck a schedule binding after asynchronous target resolution', async () => {
  for (const route of ['primary', 'fallback', 'no target']) {
    const w = runnerWorld();
    const sent = [];
    w.listSessions = async () => [];
    w.send = async (session) => { sent.push(session); return { ok: true }; };
    w.resolveTarget = async (_listed, spec) => {
      if (route === 'fallback' && spec.session === LOCAL) return { ok: false, reason: 'not live', session: LOCAL };
      await Promise.resolve();
      const file = path.join(w.state, 'schedule-occurrences', `${token}.json`);
      if (route === 'primary') fs.rmSync(file);
      else fs.writeFileSync(file, '{');
      return route === 'no target' ? { ok: false, reason: 'not live' } : { ok: true, session: spec.session };
    };
    const offer = { ...schedule('a'), session: LOCAL, ...(route === 'fallback' ? { fallback: { session: GONE } } : {}) };
    const result = await w.go([offer]);
    assert.equal(result.lastDelivered, 0, route);
    assert.match(result.lastError, /binding/);
    assert.deepEqual(sent, []);
    assert.deepEqual(w.reports, []);
  }
});

test('a lost binding during a local send stops the callback', async () => {
  const w = runnerWorld();
  w.send = async () => {
    fs.rmSync(path.join(w.state, 'schedule-occurrences', `${token}.json`));
    return { ok: true };
  };
  const result = await w.go([{ ...schedule('a'), session: LOCAL }]);
  assert.match(result.lastError, /binding/);
  assert.equal(result.lastDelivered, 0);
  assert.deepEqual(w.reports, []);
});

test('the local sender rechecks at queue removal and dispatch after resolving the session', async () => {
  const w = runnerWorld();
  const effects = [];
  const offer = { ...schedule('a'), session: LOCAL };
  const replies = copilotReplies({ workspaces: [lane('w-local', LOCAL)] });
  w.send = wakeSender({
    state: w.state, now: Date.now, history: () => ({ lines: [] }),
    exchange: async (messages, options) => messages.flatMap((m) => {
      if (m.type === 'get_session_queue') {
        assert.equal(options.waitMs, 120_000, 'reading a queue loads no session, so it does not wait as long as a send');
        fs.rmSync(path.join(w.state, 'schedule-occurrences', `${token}.json`));
        return [{ request_id: m.request_id, data: { items: [{ id: 'queued', source: 'user', kind: 'message', display_text: offer.message }] } }];
      }
      if (['remove_session_queue_item', 'send_message'].includes(m.type)) effects.push(m.type);
      return replies(m) ?? [];
    }),
  });
  await w.go([offer]);
  assert.deepEqual(effects, []);
  assert.deepEqual(w.reports, []);
});

test('a runner without remote routing cannot send a previously pinned schedule locally', async () => {
  const w = await waitingSchedule();
  const sent = [];
  await runWakeRunners(w.state, [RUNNER], {
    now: Date.now(),
    run: async () => ({ ok: true, stdout: JSON.stringify({ wakes: [schedule('a')] }) }),
    send: async (session) => { sent.push(session); return { ok: true }; },
  });
  assert.deepEqual(sent, []);
});

test('losing the binding during session listing stops the local schedule before sending', async () => {
  const w = runnerWorld();
  const sent = [];
  w.send = async (session) => { sent.push(session); return { ok: true }; };
  w.listSessions = async () => {
    fs.rmSync(path.join(w.state, 'schedule-occurrences', `${token}.json`));
    return [{ id: LOCAL, name: 'target', state: 'idle' }];
  };
  const result = await w.go([{ ...schedule('a'), session: LOCAL }]);
  assert.match(result.lastError, /binding/);
  assert.deepEqual(sent, []);
  assert.deepEqual(w.reports, []);
});

test('a missing state directory or unavailable binding prevents only the schedule from routing', async () => {
  const w = runnerWorld();
  const sent = [];
  const a = { ...schedule('a'), session: LOCAL };
  const ordinary = { session: LOCAL, message: 'Ordinary.' };
  w.send = async (_, message) => { sent.push(message); return { ok: true }; };
  fs.writeFileSync(path.join(w.state, 'schedule-occurrences'), 'not a directory');
  await w.go([a, ordinary]);
  await runWakeRunner(RUNNER, { now: Date.now(), send: w.send, run: async () => ({ ok: true, stdout: JSON.stringify({ wakes: [a, ordinary] }) }) });
  assert.deepEqual(sent, [ordinary.message, ordinary.message]);
  assert.deepEqual(w.reports, []);
});

test('another runner revokes outstanding schedule authority without taking ownership', async () => {
  for (const stage of ['answer', 'receipt']) {
    const w = await waitingSchedule();
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    w[stage] = () => { started.resolve(); return release.promise; };
    const first = w.go([schedule('b')]);
    await started.promise;
    const other = { ...schedule('b'), message: 'Changed.' };
    await w.go([other], { ...RUNNER, name: 'other' });
    release.resolve(stage === 'answer' ? 'present' : accepted);
    assert.equal((await first).lastDelivered, 0);
    await w.go([schedule('b')]);
    const slot = readRecord(w.state, 'scheduled');
    assert.equal(slot.owner, RUNNER.name);
    assert.ok(slot.conflict);
    assert.equal(slot.scheduleSettlement, undefined);
    assert.equal(w.reports.length, stage === 'answer' ? 0 : 1);
    assert.equal(w.calls.filter((c) => !c.check).length, 2, 'the conflicting offer is never sent');
  }
});

test('an identical schedule check cannot steal the initial send owner’s confirmed refusal', async () => {
  const w = runnerWorld();
  const a = schedule('a');
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  w.answer = (_record, check) => {
    if (check) return 'absent';
    started.resolve();
    return release.promise;
  };
  const first = w.go([a]);
  await started.promise;
  await w.go([a]);
  release.resolve('refused');
  await first;
  assert.deepEqual(w.calls.map((c) => c.check), [false, true]);
  assert.deepEqual(w.reports, [[...a.done, '--error', 'far refused it, nothing was sent: not live']]);
  assert.deepEqual(w.records(), []);
});

test('a post-ack conflict preserves the original proof and shows both manifests in status', async () => {
  const w = await waitingSchedule();
  await w.go([schedule('b')]);
  const before = readRecord(w.state, 'scheduled');
  w.answer = () => 'absent';
  const conflict = { ...schedule('c'), message: 'Changed.' };
  await w.go([conflict]);
  const after = readRecord(w.state, 'scheduled');
  assert.deepEqual(after.pin, before.pin);
  assert.deepEqual(after.scheduleSettlement, before.scheduleSettlement);
  assert.equal(after.held.length, 1);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'status-'));
  saveRecord(stateDir(root), after);
  const result = JSON.parse(execFileSync(process.execPath, [BIN, 'wakes', 'status', '--json'], {
    encoding: 'utf8', timeout: 10000, env: { HOME: root, SHEPHERD_HOME: root, TMPDIR: os.tmpdir() },
  }));
  assert.deepEqual(result.remote.map((r) => r.manifest), [before.pin.manifest, after.held[0].manifest]);
  assert.deepEqual(w.reports, [schedule('a').done]);
});

test('schedule success requires a string reason as well as the exact UUID', async () => {
  for (const reason of [undefined, 1]) {
    const w = await waitingSchedule();
    w.receipt = () => ({ ...accepted, reason });
    assert.equal((await w.go([schedule('b')])).lastDelivered, 0);
    const slot = readRecord(w.state, 'scheduled');
    assert.equal(slot.scheduleSettlement, undefined);
    assert.equal(slot.held.length, 1);
    assert.equal(slot.pin.phase, 'landed');
  }
});

test('status explains an old schedule hold before another poll without suggesting a manual receipt', () => {
  const { done, receipt, ...manifest } = schedule('a', '1234567890abcdef');
  const [line] = remoteWakeLines([{ manifest, done, phase: 'landed', runner: RUNNER.name, session: FAR, host: 'far' }], Date.now());
  assert.match(line, /predates verified receipts|no verified receipt/i);
  assert.doesNotMatch(line, /before reporting|retrying/);
});

test('a confirmed refusal still reports --error without demanding a delivery receipt', async () => {
  const w = runnerWorld();
  const a = schedule('a');
  w.answer = () => 'refused';
  const failed = await w.go([a]);
  assert.equal(failed.lastDelivered, 0);
  assert.deepEqual(w.reports, [[...a.done, '--error', 'far refused it, nothing was sent: not live']]);
  assert.deepEqual(w.records(), []);
  w.answer = () => 'present';
  w.receipt = () => accepted;
  assert.equal((await w.go([a])).lastDelivered, 1);
  assert.deepEqual(w.reports.at(-1), a.done);
});

test('the original callback works with the default schedule paths and a JSON flag', async () => {
  const minimal = (release) => {
    const a = schedule(release);
    return { ...a, done: [...a.done.slice(0, 4), '--name', 'nightly', '--wake', token, '--json'] };
  };
  const w = await waitingSchedule(minimal('a'));
  assert.equal((await w.go([minimal('b')])).lastDelivered, 1);
  assert.deepEqual(w.reports, [minimal('a').done]);
});

test('a cached landing cannot replace positive evidence on the current check', async () => {
  for (const evidence of [{ error: 'unknown' }, { journal: null }, { dispatched: true }, { wake_id: token }]) {
    const w = await waitingSchedule();
    await w.go([]);
    w.evidence = evidence;
    assert.equal((await w.go([schedule('b')])).lastDelivered, 0);
    assert.deepEqual(w.reports, []);
    assert.equal(w.records().length, 2);
  }
});

test('a release change cannot clear an old hold without proof that every replacement was untouched', async () => {
  for (const change of [
    { attempts: 1 }, { claimed: true }, { dispatched: true }, { dispatched: null }, { journal: {} },
    { lastTriedAt: 'earlier' }, { blocked: false }, { lastError: 'the app took it (session_message_queued)' },
  ]) {
    const w = await waitingSchedule();
    w.answer = () => 'absent';
    await w.go([schedule('b')]);
    const slot = readRecord(w.state, 'scheduled');
    Object.assign(slot.held[0], change);
    saveRecord(w.state, slot);
    w.answer = () => 'present';
    assert.equal((await w.go([schedule('c')])).lastDelivered, 0);
    assert.deepEqual(w.reports, []);
    assert.equal(w.records().length, 3);
  }
});

test('an unconfirmed callback on the pinned release leaves every replacement held, including after restart', async () => {
  const w = await waitingSchedule();
  w.receipt = () => { throw new Error('lost callback result'); };
  await w.go([schedule('b')]);
  w.receipt = () => accepted;
  await w.go([schedule('b')]);
  await w.go([schedule('c')]);
  assert.deepEqual(w.reports, [schedule('a').done]);
  assert.equal(w.records().length, 3);
  assert.equal(w.records()[0].phase, 'landed');
  assert.match(w.records()[0].lastError, /receipt/i);
});

test('an ambiguous or negative schedule receipt is never retried, even on the same release', async () => {
  for (const exit of [
    { stdout: '' }, { stdout: '{' }, { stdout: '{"ok":true,"changed":true}' },
    { stdout: JSON.stringify({ ...accepted, id: FAR }) },
    { stdout: JSON.stringify({ ...accepted, changed: false }) },
    { stdout: JSON.stringify({ ...accepted, ok: false }) },
    { ok: false, error: 'lost exit' },
  ]) {
    const w = await waitingSchedule();
    w.exit = exit;
    assert.equal((await w.go([schedule('a')])).lastDelivered, 0);
    delete w.exit;
    await w.go([schedule('a')]);
    await w.go([schedule('b')]);
    assert.deepEqual(w.reports, [schedule('a').done]);
    assert.equal(w.records()[0].phase, 'landed');
    assert.equal(w.records().length, 2);
    assert.match(w.records()[0].lastError, /receipt/i);
  }
});

test('a lost original callback result keeps all release holds, even when the runner later returns', async () => {
  for (const exit of [{ ok: false }, { stdout: JSON.stringify({ ...accepted, id: FAR }) }, { stdout: 'no proof' }]) {
    const w = await waitingSchedule();
    w.exit = exit;
    assert.equal((await w.go([schedule('b')])).lastDelivered, 0);
    delete w.exit;
    await w.go([schedule('a')]);
    await w.go([schedule('b')]);
    assert.deepEqual(w.reports, [schedule('a').done]);
    assert.equal(w.records().length, 2);
    assert.equal(w.records()[0].phase, 'landed');
  }
});

test('an overlapping poll withdraws schedule authority while checking the landing', async () => {
  for (const poll of [[], [schedule('c')], [{ ...schedule('b'), gate: {} }]]) {
    const w = await waitingSchedule();
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    w.answer = () => { started.resolve(); return release.promise; };
    const first = w.go([schedule('b')]);
    await started.promise;
    w.answer = () => 'absent';
    await w.go(poll);
    release.resolve('present');
    assert.equal((await first).lastDelivered, 0);
    assert.deepEqual(w.reports, []);
    assert.ok(w.records().some((r) => r.blocked));
  }
});

test('an old schedule key cannot prove a late landing, even on its original release', async () => {
  const old = { ...schedule('a', '1234567890abcdef'), receipt: undefined };
  const w = await waitingSchedule(old);
  await w.go([old]);
  await w.go([{ ...old, done: schedule('b', old.id).done }]);
  await w.go([schedule('b')]);
  assert.deepEqual(w.reports, []);
  assert.match(w.records()[0].lastError, /original.*receipt|receipt.*original/i);
  assert.equal(w.calls.filter((c) => !c.check).length, 1);
});

async function legacyWorld(t, pending = false, evidence = {}, code = 0) {
  const home = process.env.HOME;
  process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-'));
  t.after(() => { process.env.HOME = home; });
  const config = path.join(os.homedir(), '.config', 'shepherd');
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, 'remote.json'), JSON.stringify({ sessions: { [FAR]: { host: 'far' } } }));
  fs.writeFileSync(path.join(config, 'wakes.json'), JSON.stringify({ runners: [RUNNER] }));
  const w = runnerWorld(stateDir());
  const key = (values) => createHash('sha1').update(JSON.stringify(values)).digest('hex').slice(0, 16);
  const { name, nextAt, message } = wake('legacy');
  const occurrence = key([name, nextAt]);
  const id = key([name, FAR, message, nextAt]);
  const copy = (release) => wake(occurrence, message, { id, done: schedule(release, id).done });
  const started = Promise.withResolvers(), answer = Promise.withResolvers();
  w.answer = () => { started.resolve(); return pending ? answer.promise : 'uncertain'; };
  const sending = w.go([copy('a')]);
  if (pending) await started.promise;
  else await sending;
  w.answer = () => 'present';
  w.evidence = evidence;
  w.remoteCode = code;
  await w.go([copy('b')]);
  w.evidence = {};
  w.remoteCode = 0;
  await w.go([copy('c')]);
  const slot = () => readRecord(w.state, occurrence);
  const offer = slot().pin.offerId;
  const retire = (change = {}) => retireLegacySchedule({
    occurrence, offer, inspect: () => payloadDigest('debt'),
    advance: (_pin, _proof, finished) => ({ changed: !finished, at: '2026-12-25T00:00:00.000Z', nextAt: '2026-12-25T01:00:00.000Z' }),
    ...change,
  });
  return { w, slot, retire, copy, occurrence, offer, finish: () => { answer.resolve('present'); return sending; } };
}

test('contradictory legacy landing evidence survives later polls and cannot retire a debt', async (t) => {
  for (const evidence of [{ ok: false }, { error: 'conflict' }, { journal: null }, { dispatched: true }]) {
    await t.test(JSON.stringify(evidence), async (t) => {
      const { slot, retire, w, copy } = await legacyWorld(t, false, evidence);
      assert.equal(slot().pin.phase, 'pending');
      assert.equal(slot().pin.landedAt, undefined);
      assert.equal(slot().pin.conflictingLanding, true);
      const before = slot();
      w.evidence = {};
      await w.go([]);
      await w.go([copy('b')]);
      assert.throws(() => retire(), /cannot verify/);
      assert.deepEqual(slot(), before);
      assert.deepEqual(w.reports, []);
    });
  }
});

test('a contradictory check after landing keeps the landing and prevents retirement', async (t) => {
  const { slot, retire, w, copy } = await legacyWorld(t);
  const landed = slot().pin.landedAt;
  w.evidence = { ok: false, error: 'conflict', journal: null };
  await w.go([copy('c')]);
  assert.equal(slot().pin.landedAt, landed);
  assert.equal(slot().pin.conflictingLanding, true);
  assert.throws(() => retire(), /cannot verify/);
});

test('a matching contradictory check at exit 1 blocks legacy retirement even after a clean poll', async (t) => {
  const evidence = { ok: false, error: 'private diagnostic', journal: null };
  const { slot, retire, w } = await legacyWorld(t, false, evidence, 1);
  assert.throws(() => retire(), /cannot verify/);
  assert.equal(slot().pin.phase, 'pending');
  assert.equal(slot().pin.conflictingLanding, true);
  assert.doesNotMatch(JSON.stringify(slot()), /private diagnostic/);
  assert.deepEqual(w.reports, []);
});

test('a nonzero check alone or a contradiction for another wake cannot poison a legacy landing', async (t) => {
  for (const evidence of [{}, { ok: false, wake_id: randomUUID() }]) {
    await t.test(JSON.stringify(evidence), async (t) => {
      const { slot, retire } = await legacyWorld(t, false, evidence, 1);
      assert.equal(slot().pin.phase, 'landed');
      assert.equal(retire().changed, true);
    });
  }
});

// Point LEGACY_SHEPHERD_ROOT at an offline copy of 0.22.50 to exercise its actual inventory and writer as well.
test('prepared and retired records expose no mutable slot or work to a pre-retirement poll', async (t) => {
  const { slot, retire, w, copy, occurrence } = await legacyWorld(t);
  const dir = process.env.LEGACY_SHEPHERD_ROOT;
  const old = dir && await import(path.join(dir, 'src', 'remote-wakes.mjs'));
  const runner = dir && await import(path.join(dir, 'src', 'wakes.mjs'));
  const file = path.join(w.state, 'remote-wakes', `${payloadDigest(occurrence).slice(0, 32)}.json`);
  assert.throws(() => retire({ advance: () => { throw new Error('interrupted'); } }), /interrupted/);
  for (const phase of ['prepared', 'retired']) {
    if (phase === 'retired') retire();
    const before = fs.readFileSync(file, 'utf8');
    const guard = JSON.parse(before);
    assert.equal(guard.version, 2);
    assert.equal(guard.owner, undefined);
    assert.equal(guard.pin, undefined);
    assert.equal(guard.held, undefined);
    assert.equal(slot().scheduleRetirement.phase, phase);
    if (!old) continue;
    assert.ok(old.readRecord(w.state, occurrence).unreadable);
    assert.deepEqual(old.readRecords(w.state), []);
    let effects = 0;
    for (const wakes of [[], [copy('a')], [copy('d')]]) {
      const ran = await runner.runWakeRunner(RUNNER, {
        now: Date.now(), run: async (argv) => {
          if (argv !== RUNNER.command) effects++;
          return { ok: true, stdout: JSON.stringify({ wakes }) };
        },
        send: async () => { effects++; },
        remote: { state: w.state, config: { sessions: w.sessions }, call: async () => { effects++; } },
      });
      assert.equal(ran.lastDelivered, 0);
      assert.equal(fs.readFileSync(file, 'utf8'), before);
    }
    assert.equal(effects, 0);
  }
});

test('a check that sees the landing before the original send returns cannot authorize retirement', async (t) => {
  const { slot, retire, finish, w } = await legacyWorld(t, true);
  assert.equal(slot().pin.phase, 'landed');
  assert.throws(() => retire(), /cannot verify/);
  await finish();
  assert.deepEqual(w.reports, []);
  assert.equal(retire().changed, true);
});

test('retiring one landed legacy schedule fences a running check, preserves the entire audit and never records delivery', async (t) => {
  const { w, slot, retire, copy, occurrence, offer } = await legacyWorld(t);
  const running = Promise.withResolvers(), answer = Promise.withResolvers();
  w.answer = () => { running.resolve(); return answer.promise; };
  const checking = w.go([copy('b')]);
  await running.promise;
  const before = slot();
  assert.throws(() => retire({ advance: () => { throw new Error('interrupted'); } }), /interrupted/);
  assert.equal(slot().scheduleRetirement.phase, 'prepared');
  assert.equal(slot().observation, undefined);
  const pending = JSON.parse(execFileSync(process.execPath, [BIN, 'wakes', 'status', '--json'], { encoding: 'utf8' }));
  assert.equal(pending.retirements[0].retry, `node '/example/drains/run.mjs' schedule retire --occurrence ${occurrence} --offer ${offer} --config '/config' --state '/state'`);
  assert.doesNotMatch(JSON.stringify(pending.retirements), /releases\/|schedule ack|nightly sweep/);
  answer.resolve('present');
  await checking;
  const calls = w.calls.length;
  await w.go([copy('d')]);
  assert.equal(retire().changed, true);
  const closed = slot();
  assert.deepEqual(closed.pin, before.pin);
  assert.deepEqual(closed.scheduleRetirement.retired, before.held);
  assert.equal(closed.scheduleRetirement.reason, 'missing-legacy-proof');
  assert.deepEqual(closed.held, []);
  assert.deepEqual(w.records(), []);
  assert.equal(retire().changed, false);
  assert.throws(() => retire({ offer: before.held[0].offerId }));
  await w.go([copy('a'), copy('c')]);
  await w.go([{ ...schedule('d'), occurrence }]);
  await w.go([]);
  assert.deepEqual(slot(), closed);
  assert.equal(w.calls.length, calls);
  assert.deepEqual(w.reports, []);
  const status = JSON.parse(execFileSync(process.execPath, [BIN, 'wakes', 'status', '--json'], { encoding: 'utf8' }));
  assert.deepEqual(status.remote, []);
  assert.equal(status.retirements[0].offerId, offer);
  assert.equal(status.retirements[0].phase, 'retired');
});

test('a receipt, a claimed or inconsistent copy, another binding or an ambiguous lock prevents retirement before Desk advances', async (t) => {
  const { w, slot, retire, occurrence } = await legacyWorld(t);
  const original = slot();
  let inspected = 0;
  const refused = () => {
    assert.throws(() => retire({ inspect: () => { inspected++; return payloadDigest('debt'); } }));
    assert.equal(inspected, 0);
  };
  for (const edit of [
    s => { s.pin.phase = 'acked'; s.pin.ackedAt = s.pin.landedAt; },
    s => { s.pin.lastError = 'could not report this offer: timeout'; }, s => { s.pin.rejected = true; },
    s => { s.reporting = s.observation; }, s => { s.sendOwner = s.observation; },
    s => { s.scheduleReport = payloadDigest('sent'); }, s => { s.scheduleSettlement = { id: token, retired: [] }; },
    s => { s.held[1].attempts++; }, s => { s.held[0].journal = null; }, s => { s.held[1].blocked = false; },
    s => { s.held[0].lastError = 'the app took it (session_message_queued)'; },
    s => { s.held[1].manifest.receipt = 'desk-schedule-v1'; },
    s => { s.held[1].generation = 2; }, s => { s.held[0].done[5] = '/different'; },
    s => { s.held[1].host = 'different'; }, s => { s.pin.manifest.seenAt = s.pin.firstAt; },
    s => { s.pin.manifest.receipt = 'desk-schedule-v1'; },
  ]) {
    const candidate = structuredClone(original);
    edit(candidate);
    for (const o of [candidate.pin, ...candidate.held]) o.wakeId = wakeId(wireOccurrence(o), o.session, o.digest);
    saveRecord(w.state, candidate);
    refused();
    assert.deepEqual(slot(), candidate);
  }
  saveRecord(w.state, original);
  const index = path.join(w.state, 'schedule-occurrences');
  fs.mkdirSync(index);
  const binding = path.join(index, `${token}.json`);
  fs.writeFileSync(binding, JSON.stringify({ id: token, occurrence }));
  refused();
  fs.unlinkSync(binding);
  const lock = path.join(w.state, 'remote-wakes', `${payloadDigest(occurrence).slice(0, 32)}.json.lock`);
  fs.mkdirSync(lock);
  refused();
  const marker = path.join(lock, `retire-${process.pid}-${randomUUID()}`);
  fs.writeFileSync(marker, '');
  refused();
  fs.unlinkSync(marker);
  fs.writeFileSync(path.join(lock, `retire-100000000-${randomUUID()}`), '');
  t.mock.method(process, 'kill', (pid, signal) => {
    assert.equal(pid, 100000000);
    assert.equal(signal, 0);
    throw Object.assign(new Error('gone'), { code: 'ESRCH' });
  });
  assert.equal(retire().changed, true);
  assert.equal(fs.existsSync(lock), false);
});

test('a previous failed report remains ambiguous, even if the receipt marker is missing', async () => {
  const w = await waitingSchedule();
  await w.go([]);
  const slot = readRecord(w.state, 'scheduled');
  slot.pin.lastError = 'could not report this offer: timed out';
  saveRecord(w.state, slot);
  await w.go([schedule('b')]);
  await w.go([schedule('b')]);
  assert.deepEqual(w.reports, []);
  assert.equal(w.records().length, 2);
});

test('every schedule copy needs the complete original offer and callback, except the release SHA', async () => {
  const b = schedule('b');
  for (const change of [
    { done: undefined }, { done: [...b.done, '--wake', token] }, { done: b.done.with(0, 'sh') },
    { done: b.done.with(1, b.done[1].replace('example', 'other')) },
    { done: b.done.with(1, b.done[1].replace('b'.repeat(40), 'latest')) },
    { done: b.done.with(5, '/different') }, { done: b.done.with(9, FAR) },
    { receipt: undefined }, { id: FAR }, { generation: 0 }, { gate: { events: ['two'] } }, { session: LOCAL },
  ]) {
    const w = await waitingSchedule();
    await w.go([b, { ...b, ...change }]);
    assert.deepEqual(w.reports, [], JSON.stringify(change));
    assert.equal(w.calls.filter((c) => !c.check).length, 1);
  }
  for (const invalid of [
    schedule('a', 'short'), { ...b, done: b.done.with(0, 'sh') }, { ...b, done: b.done.with(9, FAR) },
    { ...b, done: b.done.with(1, b.done[1].replace('b'.repeat(40), 'latest')) },
  ]) {
    const w = runnerWorld();
    await w.go([invalid]);
    assert.deepEqual(w.reports, []);
    assert.deepEqual(w.calls, []);
  }
});

test('a remap, a different delivery mode or a prior contradictory offer prevents schedule settlement', async () => {
  for (const change of ['remap', 'mode', 'versioned', 'changed']) {
    const w = await waitingSchedule();
    if (change === 'remap') w.sessions.set(FAR, { host: 'moved' });
    if (change === 'versioned') await w.go([{ ...schedule('b'), generation: 1 }]);
    if (change === 'changed') await w.go([{ ...schedule('b'), message: 'edited' }]);
    await w.go([schedule('c')], change === 'mode' ? { ...RUNNER, delivery: 'enqueue' } : RUNNER);
    assert.deepEqual(w.reports, []);
    assert.equal(w.calls.filter((c) => !c.check).length, 1);
  }
});

test('only the same current schedule can overlap a receipt without withdrawing it', async () => {
  for (const poll of [[schedule('b'), schedule('b')], [schedule('c')], [schedule('b'), { ...schedule('b'), done: undefined }], []]) {
    const w = await waitingSchedule();
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    w.receipt = () => { started.resolve(); return release.promise; };
    const first = w.go([schedule('b')]);
    await started.promise;
    await w.go(poll);
    release.resolve(accepted);
    const identical = poll.length === 2 && !!poll[1].done;
    assert.equal((await first).lastDelivered, identical ? 1 : 0);
    await w.go([schedule('b')]);
    assert.equal(w.records()[0].phase, identical ? 'acked' : 'landed');
    assert.deepEqual(w.reports, [schedule('a').done]);
    assert.equal(w.calls.filter((c) => !c.check).length, 2, 'nothing is asked again once it landed');
  }
});

test('the runner rechecks the entire hold and its landing before and after a schedule callback', async () => {
  for (const when of ['check', 'callback']) {
    for (const change of [
      (s) => { s.held[0].attempts = 1; }, (s) => { s.held[0].dispatched = true; },
      (s) => { delete s.held[0].blocked; }, (s) => { s.held[0].phase = 'landed'; },
      (s) => { s.pin.rejected = true; }, (s) => { s.highest = 4; },
      (s) => { delete s.claimed; }, (s) => { delete s.pin.landedAt; s.pin.phase = 'pending'; },
      (s) => { s.observation = 'changed'; }, (s) => { s.reporting = 'changed'; },
    ]) {
      const w = await waitingSchedule();
      await w.go([]);
      const race = () => {
        const slot = readRecord(w.state, 'scheduled');
        change(slot);
        saveRecord(w.state, slot);
      };
      if (when === 'check') w.answer = () => { race(); return 'present'; };
      else w.receipt = () => { race(); return accepted; };
      assert.equal((await w.go([schedule('b')])).lastDelivered, 0);
      assert.equal(w.reports.length, when === 'check' ? 0 : 1);
      assert.equal(w.records().length, 2);
      assert.ok(w.records().every((r) => r.phase !== 'acked'));
      if (when === 'callback') {
        await w.go([schedule('b')]);
        assert.equal(w.reports.length, 1);
      }
    }
  }
});

test('concurrent identical polls before listing finishes make exactly one dispatch claim', async () => {
  const w = runnerWorld();
  const listing = Promise.withResolvers();
  const release = Promise.withResolvers();
  w.listSessions = () => { listing.resolve(); return release.promise; };
  w.answer = (_record, check) => check ? 'absent' : 'present';
  const first = w.go([version(1)]);
  await listing.promise;
  delete w.listSessions;
  await w.go([version(1)]);
  release.resolve([]);
  await first;
  assert.deepEqual(w.calls.map((c) => c.check), [false]);
  assert.deepEqual(w.reports, [version(1).done]);
  assert.equal(w.records()[0].phase, 'acked');
});

test('an identical poll during SSH checks only and does not cancel a confirmed refusal', async () => {
  const w = runnerWorld();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  w.answer = (_record, check) => {
    if (check) return 'absent';
    started.resolve();
    return release.promise;
  };
  const first = w.go([version(1)]);
  await started.promise;
  await w.go([version(1)]);
  release.resolve('refused');
  await first;
  assert.deepEqual(w.calls.map((c) => c.check), [false, true]);
  assert.deepEqual(w.reports, [[...version(1).done, '--error', 'far refused it, nothing was sent: not live']]);
  assert.deepEqual(w.records(), []);
});

test('competing unversioned offers stay distinct from the first poll through reconciliation', async () => {
  for (const change of [{ done: ['other'] }, { events: ['A', 'B'], done: ['other'] }]) {
    for (const initial of [true, false]) {
      const w = runnerWorld();
      const a = wake('competing', 'Same text.', { events: ['A'] });
      const b = { ...a, ...change };
      w.answer = () => 'uncertain';
      if (!initial) await w.go([a]);
      await w.go([a, b, b]);
      w.answer = () => 'present';
      await w.go([a]);
      assert.deepEqual(w.reports, [], `competing ${initial ? 'initial' : 'later'} callback cannot be forgotten`);
      assert.deepEqual(w.records().map((record) => record.done), [a.done, b.done]);
      assert.ok(w.calls.filter((c) => !c.check).length <= 1);
      assert.ok(w.decisions.some((entry) => entry.decision === 'held'));
    }
  }
});

test('a nonzero exit with an explicit negative receipt permanently rejects that callback', async () => {
  for (const result of [{ ok: false }, { ok: true, changed: false }]) {
    const w = runnerWorld();
    w.exit = { ok: false, error: 'producer refused this receipt' };
    w.receipt = () => result;
    const first = await w.go([version(1)]);
    assert.equal(first.lastDelivered, 0);
    delete w.exit;
    w.receipt = () => ({ ok: true, changed: true });
    await w.go([version(1)]);
    assert.deepEqual(w.reports, [version(1).done]);
    assert.equal(w.records()[0].phase, 'landed');
    assert.ok(w.decisions.every((entry) => entry.decision === 'held'));
  }
});

test('a rejected legacy refusal receipt cannot replay its callback on a later poll', async () => {
  const w = runnerWorld();
  const a = wake('rejected');
  w.answer = () => 'refused';
  w.exit = { ok: false, error: 'producer refused this receipt' };
  w.receipt = () => ({ changed: false });
  await w.go([a]);
  delete w.exit;
  w.receipt = () => ({ ok: true, changed: true });
  await w.go([a]);
  assert.equal(w.reports.length, 1);
  assert.deepEqual(w.records(), [], 'the refused attempt is released');
  const b = { ...a, id: 'replacement', done: ['ack', 'replacement'] };
  w.answer = () => 'present';
  await w.go([b]);
  assert.deepEqual(w.reports.at(-1), b.done);
});

test('an unclaimed reservation can yield to identical copies of a replacement, but only a fresh poll may dispatch it', async () => {
  const w = runnerWorld();
  const listing = Promise.withResolvers();
  const release = Promise.withResolvers();
  w.listSessions = () => { listing.resolve(); return release.promise; };
  const first = w.go([version(1)]);
  await listing.promise;
  delete w.listSessions;
  await w.go([version(2), version(2)]);
  release.resolve([]);
  await first;
  assert.deepEqual(w.calls, []);
  await w.go([version(2), version(2)]);
  assert.deepEqual(w.reports, [version(2).done]);
  assert.equal(w.calls.length, 1);
  assert.equal(w.calls[0].check, false);
});

test('an unclaimed reservation never yields to competing copies of a replacement', async () => {
  const w = runnerWorld();
  const listing = Promise.withResolvers();
  const release = Promise.withResolvers();
  w.listSessions = () => { listing.resolve(); return release.promise; };
  const first = w.go([version(1)]);
  await listing.promise;
  delete w.listSessions;
  const next = version(2);
  await w.go([next, { ...next, done: ['different', next.id] }]);
  release.resolve([]);
  await first;
  await w.go([next, next]);
  assert.deepEqual(w.calls, []);
  assert.deepEqual(w.reports, []);
});

test('typed unknown delivery from the production sender cannot release a local replacement on connection closed', async () => {
  for (const type of ['session_message_delivery_unknown', 'socket_error']) {
    const w = runnerWorld();
    w.answer = () => 'refused';
    await w.go([version(1)]);
    const local = { ...version(2), session: LOCAL };
    const replies = copilotReplies({ workspaces: [lane('w-local', LOCAL)] });
    const sends = [];
    w.send = wakeSender({
      state: w.state, now: Date.now, history: () => ({ lines: [] }),
      exchange: async (messages) => messages.flatMap((m) => {
        if (m.type !== 'send_message') return replies(m) ?? [];
        sends.push(m.session_id);
        return [{ type, session_id: m.session_id, request_id: m.request_id, message: 'connection closed' }];
      }),
    });
    const held = await w.go([local]);
    assert.equal(held.lastDelivered, 0);
    assert.match(held.lastError, /held.*connection closed/);
    await w.go([local]);
    await w.go([version(3)]);
    assert.deepEqual(sends, [LOCAL]);
    assert.equal(w.calls.length, 1, 'no further remote send');
    assert.equal(w.reports.length, 1, 'only the initial confirmed remote refusal was reported');
    assert.equal(w.records().find((r) => r.session === LOCAL).phase, 'pending');
  }
});

test('a local replacement waits for confirmed remote refusal and a fresh poll, then goes only once', async () => {
  for (const verdict of ['refused', 'uncertain', 'absent', 'present']) {
    const w = runnerWorld();
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const local = { ...version(2), session: LOCAL };
    const sends = [];
    w.send = async (session, message) => { sends.push([session, message]); return { ok: true }; };
    w.answer = (_record, check) => {
      if (check) return 'absent';
      started.resolve();
      return release.promise;
    };
    const first = w.go([version(1)]);
    await started.promise;
    await w.go([local]);
    release.resolve(verdict);
    await first;
    await w.go([version(1)]);
    assert.deepEqual(sends, []);
    assert.deepEqual(w.reports, []);
    const fresh = await w.go([local, local]);
    await w.go([local]);
    await w.go([version(1)]);
    const allowed = verdict === 'refused';
    assert.equal(fresh.lastDelivered, allowed ? 1 : 0);
    assert.deepEqual(sends, allowed ? [[LOCAL, local.message]] : []);
    assert.deepEqual(w.reports, allowed ? [local.done] : []);
    assert.ok(w.calls.every((c) => c.record.host === 'far'));
  }
});

test('a local replacement cannot be inferred from a bad mapping or retried after an uncertain local send', async () => {
  const w = runnerWorld();
  w.answer = () => 'refused';
  await w.go([version(1)]);
  const local = { ...version(2), session: LOCAL };
  let sends = 0;
  w.send = async () => { sends += 1; return { ok: false, reply: 'no reply', error: 'unknown' }; };
  w.configError = 'invalid mapping';
  await w.go([local]);
  assert.equal(sends, 0);
  delete w.configError;
  await w.go([local]);
  await w.go([local]);
  await w.go([version(3)]);
  assert.equal(sends, 1);
  assert.equal(w.calls.length, 1);
  assert.equal(w.reports.length, 1);
});

test('a newer held generation fences late landing, rollback, identical reappearance and a stale callback', async () => {
  const w = runnerWorld();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const a = version(1);
  const b = version(2);
  w.answer = (_record, check) => {
    if (check) return 'absent';
    started.resolve();
    return release.promise;
  };
  const first = w.go([a]);
  await started.promise;
  assert.equal(w.records()[0].phase, 'pending', 'reserve before dispatch');
  await w.go([b, b]);
  release.resolve('present');
  assert.equal((await first).lastDelivered, 0);
  w.answer = () => 'present';
  await w.go([a]);
  await w.go([version(3, a.id)]);
  await w.go([b]);
  assert.deepEqual(w.reports, []);
  assert.equal(w.calls.filter((c) => !c.check).length, 1);
  const records = w.records();
  assert.deepEqual(records.map((r) => r.generation).sort(), [1, 2, 3]);
  assert.equal(new Set(records.map((r) => r.offerId)).size, 3);
  assert.equal(new Set(records.map((r) => r.wakeId)).size, 3);
  assert.ok(w.decisions.some((entry) => entry.decision === 'held' && /stale|generation/.test(entry.reason)));
});

test('a newer poll fences a late refusal and cannot itself send until a fresh poll after proven non-dispatch', async () => {
  const w = runnerWorld();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  w.answer = (_record, check) => {
    if (check) return 'absent';
    started.resolve();
    return release.promise;
  };
  const first = w.go([version(1)]);
  await started.promise;
  await w.go([version(2)]);
  release.resolve('refused');
  await first;
  assert.deepEqual(w.reports, []);
  assert.equal(w.calls.filter((c) => !c.check).length, 1);
  w.answer = () => 'present';
  await w.go([version(1)]);
  assert.deepEqual(w.reports, []);
  await w.go([version(2)]);
  assert.deepEqual(w.reports, [version(2).done]);
  assert.equal(w.calls.filter((c) => !c.check).length, 2);
});

test('a completed poll withdraws old authority before waiting on unrelated local session listing', async () => {
  const w = runnerWorld();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const listing = Promise.withResolvers();
  const listed = Promise.withResolvers();
  w.answer = (_record, check) => {
    if (check) return 'absent';
    started.resolve();
    return release.promise;
  };
  const first = w.go([version(1)]);
  await started.promise;
  w.listSessions = () => { listing.resolve(); return listed.promise; };
  const newer = w.go([version(2)]);
  await listing.promise;
  release.resolve('present');
  await first;
  listed.resolve([]);
  await newer;
  assert.deepEqual(w.reports, []);
  assert.equal(w.records().length, 2);
});

test('an omitted offer cannot earn a callback from a pending check', async () => {
  const w = runnerWorld();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  w.answer = (_record, check) => {
    if (check) return 'present';
    started.resolve();
    return release.promise;
  };
  const first = w.go([version(1)]);
  await started.promise;
  await w.go([]);
  release.resolve('present');
  await first;
  assert.deepEqual(w.reports, []);
  assert.equal(w.records()[0].phase, 'landed');
  assert.match(w.records()[0].lastError, /no current offer/);
});

test('receipt rejection, a missing required callback and a conflicting callback never count as delivery', async () => {
  const w = runnerWorld();
  const a = version(2);
  w.receipt = () => ({ ok: true, changed: false, reason: 'not current' });
  const state = await w.go([a]);
  assert.equal(state.lastDelivered, 0);
  assert.match(state.lastError, /not current|rejected/);
  assert.equal(w.records()[0].phase, 'landed');
  await w.go([{ ...a, done: undefined }]);
  await w.go([{ ...a, done: ['other', a.id] }]);
  assert.deepEqual(w.reports, [a.done]);
  assert.ok(w.decisions.every((entry) => entry.decision === 'held'));
  const optional = runnerWorld();
  assert.equal((await optional.go([wake('optional', 'No receipt.', { done: undefined })])).lastDelivered, 1);
  assert.equal(optional.records()[0].phase, 'acked');
  assert.deepEqual(optional.reports, []);
});

test('a versioned callback must carry its own token and explicitly accept the receipt', async () => {
  const w = runnerWorld();
  const a = version(1);
  await w.go([{ ...a, done: ['ack', 'other'] }]);
  assert.deepEqual(w.reports, []);
  assert.equal(w.calls.length, 0);
  await w.go([version(0)]);
  assert.equal(w.calls.length, 0, 'a held generation still fences older work');
  const missing = runnerWorld();
  missing.receipt = () => undefined;
  assert.equal((await missing.go([a])).lastDelivered, 0);
  assert.equal(missing.records()[0].phase, 'landed');
  const refusal = runnerWorld();
  refusal.answer = () => 'refused';
  await refusal.go([a, a]);
  assert.deepEqual(refusal.reports, [[...a.done, '--error', 'far refused it, nothing was sent: not live']]);
  assert.deepEqual(refusal.records(), []);
  await refusal.go([version(0)]);
  assert.equal(refusal.calls.length, 1);
  await refusal.go([version(2, a.id)]);
  assert.equal(refusal.calls.length, 1, 'a token from a refused generation cannot be reused');
  await refusal.go([version(3)]);
  assert.equal(refusal.calls.length, 2, 'a fresh offer after proven non-dispatch can send');
});

test('conflicting current offers do not choose a callback by array position or admit a stale reappearance', async () => {
  for (const other of [{ ...version(4), done: ['other', 'token-4'] }, version(4, 'another-token')]) {
    const w = runnerWorld();
    await w.go([version(1), version(4), other]);
    await w.go([version(1)]);
    await w.go([version(4)]);
    assert.deepEqual(w.reports, []);
    assert.equal(w.calls.length, 0);
    assert.ok(w.decisions.every((entry) => entry.decision === 'held'));
  }
});

test('a mixed poll cannot revive the original callback by listing it before the replacement', async () => {
  const w = runnerWorld();
  const a = wake('mixed');
  const b = { ...a, id: 'second', events: ['A', 'B'], done: ['ack', 'second'] };
  w.answer = () => 'uncertain';
  await w.go([a]);
  w.answer = () => 'present';
  await w.go([a, b]);
  await w.go([a]);
  assert.deepEqual(w.reports, []);
  assert.equal(w.records().length, 2);
});

test('a newer generation on disk prevents both callback paths even if the original pin still exists', async () => {
  for (const verdict of ['present', 'refused']) {
    const w = runnerWorld();
    w.answer = () => {
      const dir = path.join(w.state, 'remote-wakes');
      const file = path.join(dir, fs.readdirSync(dir).find((name) => name.endsWith('.json')));
      const slot = JSON.parse(fs.readFileSync(file, 'utf8'));
      fs.writeFileSync(file, JSON.stringify({ ...slot, highest: 2 }));
      return verdict;
    };
    const state = await w.go([version(1)]);
    assert.deepEqual(w.reports, []);
    assert.equal(state.lastDelivered, 0);
    assert.match(state.lastError, /stale/);
  }
});

test('the producer rejecting a receipt fences a later replay of the same token', async () => {
  const w = runnerWorld();
  w.receipt = () => ({ ok: true, changed: false });
  await w.go([version(1)]);
  await w.go([version(1)]);
  assert.deepEqual(w.reports, [version(1).done]);
  assert.equal(w.records()[0].phase, 'landed');
});

test('a resumed check cannot approve a modified callback, manifest, destination or generation on disk', async () => {
  for (const change of [{ done: ['wrong'] }, { host: 'another' }, { generation: 8 }, { manifest: {} }]) {
    const w = runnerWorld();
    w.answer = () => 'absent';
    await w.go([version(1)]);
    const dir = path.join(w.state, 'remote-wakes');
    const file = path.join(dir, fs.readdirSync(dir).find((name) => name.endsWith('.json')));
    const slot = JSON.parse(fs.readFileSync(file, 'utf8'));
    Object.assign(slot.pin, change);
    fs.writeFileSync(file, JSON.stringify(slot));
    w.answer = () => 'present';
    const result = await w.go([version(1)]);
    assert.match(result.lastError, /damaged/);
    assert.equal(w.calls.length, 1);
    assert.deepEqual(w.reports, []);
  }
});

test('a replacement during a callback cannot be overwritten by the old reply', async () => {
  const w = runnerWorld();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  w.receipt = () => { started.resolve(); return release.promise; };
  const first = w.go([version(1)]);
  await started.promise;
  await w.go([version(2)]);
  release.resolve({ ok: true, changed: true });
  const result = await first;
  assert.equal(result.lastDelivered, 0);
  assert.deepEqual(w.reports, [version(1).done]);
  assert.equal(w.records().length, 2);
  assert.equal(w.records().find((r) => r.generation === 1).phase, 'landed');
});

test('the same unversioned offer needs the complete original manifest and current callback', async () => {
  for (const change of [{ events: ['A', 'B'] }, { replaces: 'Other' }, { nextAt: 'changed' }, { done: ['another'] }, { id: 'other' }]) {
    const w = runnerWorld();
    const first = wake('same', 'Same text.', { events: ['A'] });
    w.answer = () => 'uncertain';
    await w.go([first, first]);
    w.answer = () => 'present';
    const replacement = { ...first, ...change };
    await w.go([replacement]);
    await w.go([first]);
    assert.deepEqual(w.reports, []);
    assert.equal(w.calls.filter((c) => !c.check).length, 1);
    assert.equal(w.records().length, 2);
    assert.deepEqual(w.records()[0].manifest.events, ['A']);
    assert.deepEqual(w.records()[1].manifest.events, replacement.events);
  }
});

test('the occurrence guard survives another runner and an acknowledgement older than 90 days', async () => {
  const w = runnerWorld();
  const first = version(1);
  await w.go([first]);
  readRecords(w.state, Date.now() + 91 * 86400000);
  await w.go([version(2)], { ...RUNNER, name: 'other' });
  await w.go([version(2)]);
  assert.deepEqual(w.reports, [first.done]);
  assert.equal(w.calls.filter((c) => !c.check).length, 1);
  assert.equal(w.records()[0].phase, 'acked');
});

test('a wake for a session on another Mac arrives byte-exact through the far shell, and is acked once that session\'s log shows it', async () => {
  await withMacs(async (w) => {
    const first = wake('0123456789abcdef', TRICKY);
    const state = await w.go([first]);
    const [call] = w.calls();
    const wire = JSON.parse(call.input);
    const id = idOf(wire.occurrence, TRICKY);
    assert.notEqual(wire.occurrence, first.occurrence, 'the offer, not the shared cause, identifies the wire proof');
    assert.equal(w.sends().length, 1);
    assert.equal(w.sends()[0].session_id, FAR, 'sent to the exact session, never a redirect');
    assert.deepEqual(w.contents().at(-1), markedText(TRICKY, id), 'apostrophes, quotes, parentheses, globs and $ arrive byte-exact');
    assert.ok(w.contents().at(-1).endsWith(`\n\n${markerLine(id)}`));
    assert.deepEqual(w.reports, [first.done]);
    assert.deepEqual(w.localSends, [], 'a remote wake never goes through the local sender');
    assert.equal(state.lastDelivered, 1);
    assert.deepEqual(call.options, ['BatchMode=yes', 'ConnectTimeout=10']);
    assert.ok(!call.command.includes('sweep') && !call.command.includes(FAR), 'the message and session go on stdin, never on the far command line');
    assert.equal(JSON.parse(call.input).message, TRICKY);
    assert.equal(w.records()[0].phase, 'acked');

    // A repeat can check the marker, but cannot repeat an accepted callback.
    await w.go([first]);
    assert.equal(w.sends().length, 1);
    assert.deepEqual(w.reports, [first.done]);
    assert.ok(w.calls()[1].command.includes("'--check'"), 'a landed occurrence is only read, never sent');
  });
});

test('an ssh client killed mid-send holds the wake; after a restart the same id is read back from the log, never resent, then acked', async () => {
  await withMacs(async (w) => {
    const first = wake('1111111111111111');
    w.setHost('slow');
    const held = await w.go([first], { timeoutMs: 1500 });
    assert.deepEqual(w.reports, [], 'no done while the answer is unknown');
    assert.match(held.lastError, /timed out; the far side may have sent it/);
    assert.equal(w.records()[0].phase, 'pending');
    const [record] = w.records();
    await settle(() => w.sends().length === 1 && w.contents().some((c) => c.includes(record.wakeId)));
    // A restart: nothing in memory, only the record on disk.
    w.setHost('up');
    const lines = remoteWakeLines(w.records(), Date.now());
    assert.match(lines[0], /remote wake nightly \[schedules\] occurrence 11111111 -> b1000000 on laptop: held/);
    await w.go([first]);
    assert.equal(w.sends().length, 1, 'the far side found it in the log and did not send again');
    assert.deepEqual(w.reports, [first.done]);
  });
});

test('a failed poll can find a lost delivery but cannot authorize its callback', async () => {
  await withMacs(async (w) => {
    const first = wake('2222222222222222');
    w.setHost('cut');
    const held = await w.go([first]);
    assert.equal(w.sends().length, 1);
    assert.deepEqual(w.reports, []);
    assert.match(held.lastError, /was cut off \(SIGKILL\)/);
    w.setHost('up');
    // Not offered this pass (the scheduler's poll failed): the record is still settled, read only.
    const failing = { ...w.deps(), run: async (argv) => (argv[1] === 'poll' ? { ok: false, stdout: '', error: 'desk failed' } : (w.reports.push(argv), { ok: true, stdout: '', error: null })) };
    await runWakeRunner(RUNNER, failing, {});
    assert.ok(w.calls().at(-1).command.includes("'--check'"));
    assert.equal(w.sends().length, 1);
    assert.deepEqual(w.reports, []);
    assert.equal(w.records()[0].phase, 'landed');
    assert.match(remoteWakeLines(w.records(), Date.now())[0], /held|waiting/i);
    await w.go([first]);
    assert.deepEqual(w.reports, [first.done]);
  });
});

test('an unreachable host holds the wake; it arrives once the host is back', async () => {
  await withMacs(async (w) => {
    const first = wake('3333333333333333');
    w.setHost('down');
    const decisions = [];
    const held = await w.go([first], { onDecisions: (d) => decisions.push(...d) });
    assert.equal(w.sends().length, 0);
    assert.deepEqual(w.reports, []);
    assert.match(held.lastError, /ssh could not reach laptop: ssh: connect to host laptop port 22: Connection refused/);
    assert.equal(decisions[0].decision, 'held');
    const [line] = remoteWakeLines(w.records(), Date.now());
    assert.match(line, /on laptop: held since just now \(ssh could not reach laptop.*\); nothing is acked until laptop shows it in that session's log; on laptop, shepherd messages b1000000-/);
    w.setHost('up');
    await w.go([]);
    assert.equal(w.sends().length, 0, 'nobody offers it now, so it is only looked for');
    await w.go([first]);
    assert.equal(w.sends().length, 1);
    assert.deepEqual(w.reports, [first.done]);
    await w.go([first]);
    assert.equal(w.sends().length, 1);
    assert.deepEqual(remoteWakeLines(w.records(), Date.now()), []);
  });
});

test('after a lost ack, the original landing never credits a replacement with a different prompt and session', async () => {
  await withMacs(async (w) => {
    const first = wake('4444444444444444', undefined, { events: [{ detail: 'private-manifest' }] });
    w.reportOk = false;
    const s1 = await w.go([first]);
    assert.equal(w.sends().length, 1);
    assert.match(s1.lastError, /could not report a wake's delivery: desk failed/);
    assert.equal(w.records()[0].phase, 'landed');
    w.reportOk = true;
    const rekeyed = wake('4444444444444444', 'Run the nightly sweep, now with more.', { id: 'w-rekeyed', session: LOCAL, done: ['/bin/desk', 'schedule', 'ack', '--name', 'nightly', '--wake', 'w-rekeyed'] });
    w.output = { wakes: [rekeyed] };
    const states = await runWakeRunners(w.state, [RUNNER], w.deps());
    assert.equal(states.schedules.lastDelivered, 0, 'status must not credit the unseen replacement');
    const status = (...args) => execFileSync(process.execPath, [BIN, 'wakes', 'status', ...args], {
      encoding: 'utf8', timeout: 10000, env: { HOME: w.root, SHEPHERD_HOME: w.root, TMPDIR: os.tmpdir() },
    });
    const result = JSON.parse(status('--json'));
    assert.deepEqual(w.reports, [first.done], 'neither the stale callback nor the unseen replacement may settle');
    assert.ok(result.decisions.some((entry) => entry.decision === 'held'));
    assert.equal(result.decisions.some((entry) => entry.decision === 'delivered'), false);
    assert.equal(result.remote.length, 2);
    for (const { done, ...manifest } of [first, rekeyed]) {
      const record = result.remote.find((r) => r.manifest?.id === manifest.id);
      assert.deepEqual(record?.manifest, manifest);
      assert.deepEqual(record.done, done);
      assert.ok(record.offerId && record.lastError);
    }
    const lines = status();
    assert.doesNotMatch(lines, /private-manifest/);
    const config = path.join(w.root, 'wakes.json');
    fs.writeFileSync(config, JSON.stringify({ enabled: true, runners: [] }));
    const poll = execFileSync(process.execPath, [BIN, 'wakes', 'poll', '--json'], {
      encoding: 'utf8', timeout: 10000, env: { HOME: w.root, SHEPHERD_HOME: w.root, SHEPHERD_WAKES_CONFIG: config, TMPDIR: os.tmpdir() },
    });
    assert.equal(JSON.parse(poll).remote.length, 2);
    assert.doesNotMatch(poll, /private-manifest|"manifest"/);
    assert.match(lines, /landed, receipt held/);
    assert.match(lines, /held, not sent/);
    assert.equal(w.sends().length, 1);
    assert.deepEqual(w.localSends, [], 'the pinned record wins over today\'s routing');
    const [send, check] = w.calls();
    assert.ok(check.command.includes("'--check'"));
    assert.equal(check.host, send.host);
    assert.equal(check.input, send.input);
    const original = w.records().find((r) => r.message === first.message);
    assert.deepEqual(original.done, first.done);
    assert.equal(original.phase, 'landed');
  });
});

test('a reoffer carrying another event cannot spend the original landing, even with the same text and session', async () => {
  await withMacs(async (w) => {
    const first = wake('events', 'Review changes.', { events: ['A'], done: ['ack', 'A'] });
    const next = { ...first, id: 'next', events: ['A', 'B'], done: ['ack', 'A,B'] };
    w.setHost('down');
    await w.go([first]);
    const [original] = w.records();
    fs.appendFileSync(w.history, `${event('user.message', { content: markedText(first.message, original.wakeId) })}\n`);
    w.setHost('up');
    const state = await w.go([next]);
    assert.deepEqual(w.reports, []);
    assert.equal(state.lastDelivered, 0);
    assert.equal(w.sends().length, 0);
    assert.ok(w.calls().at(-1).command.includes("'--check'"));
    assert.deepEqual(w.records().find((r) => r.wakeId === original.wakeId).done, first.done);
  });
});

test('a later occurrence with the same text is a new wake: it is delivered and acked', async () => {
  await withMacs(async (w) => {
    await w.go([wake('5555555555555555')]);
    await w.go([wake('6666666666666666')]);
    assert.equal(w.sends().length, 2);
    assert.equal(w.reports.length, 2);
    const ids = w.contents().filter((c) => c.startsWith('Run the nightly sweep.')).map((c) => c.split('\n').at(-1));
    assert.equal(new Set(ids).size, 2);
  });
});

test('a queued-only send and a journal with no event never ack, are not sent again at once, and do not block a later occurrence', async () => {
  let queued = 0;
  await withMacs(async (w) => {
    const first = wake('7777777777777777');
    const s1 = await w.go([first]);
    assert.deepEqual(w.reports, [], 'queued is not landed');
    assert.match(s1.lastError, /the app took it \(session_message_queued\) but it is not in the session's log yet; if it doesn't arrive, it goes again in 5 minutes/);
    const s2 = await w.go([first]);
    assert.equal(w.sends().length, 1, 'it was sent moments ago');
    assert.deepEqual(w.reports, [], 'a cached outcome is no proof');
    assert.match(s2.lastError, /dispatched before but is not in the session's log; it goes again 5 minutes after the last send/);
    // A text-only match (same words, no id, or another id) earns no credit.
    fs.appendFileSync(w.history, `${event('user.message', { content: first.message })}\n${event('user.message', { content: markedText(first.message, idOf('ffffffffffffffff', first.message)) })}\n`);
    await w.go([first]);
    assert.deepEqual(w.reports, []);
    // The gate re-ran and the scheduler moved to a new occurrence: it goes, and the held one stays held without its done.
    const later = wake('8888888888888888', 'Run the nightly sweep (gate passed).');
    await w.go([later]);
    assert.deepEqual(w.reports, [later.done]);
    assert.equal(w.records().find((r) => r.occurrence === first.occurrence).phase, 'pending');
    // The app admits the queued one at last: the next read finds it and acks it with its own done.
    const original = w.records().find((r) => r.occurrence === first.occurrence);
    fs.appendFileSync(w.history, `${event('user.message', { content: markedText(first.message, original.wakeId) })}\n`);
    await w.go([first]);
    assert.deepEqual(w.reports, [later.done, first.done]);
    assert.equal(w.sends().length, 2);
  }, { reply: (m) => (queued++ < 1 ? [{ type: 'session_message_queued', session_id: m.session_id, request_id: m.request_id, message_id: 'm-q' }] : null) });
});

for (const phase of ['pending', 'landed', 'acked']) {
  test(`a refused check keeps the ${phase} record and never reports failure for the earlier attempt`, async () => {
    const w = runnerWorld();
    const first = wake('check-refused');
    w.answer = () => phase === 'pending' ? 'uncertain' : 'present';
    w.receipt = () => ({ ok: true, changed: phase !== 'landed' });
    await w.go([first]);
    assert.equal(w.records()[0].phase, phase);
    const before = w.reports.length;
    w.answer = () => 'refused';
    const state = await w.go(phase === 'pending' ? [] : [first]);
    assert.equal(w.calls.at(-1).check, true);
    assert.equal(w.reports.length, before);
    assert.equal(w.records()[0].phase, phase);
    assert.match(state.lastError, /held.*not live/);
  });
}

for (const [name, arrange, sent, arrived] of [
  ['the app lost it', () => {}, 2, true],
  ['the app still has it queued', (w, text) => { w.queue.push({ id: 'q', kind: 'message', source: 'user', text }); }, 1, false],
  ['it arrived after all', (w, text) => fs.appendFileSync(w.history, `${event('user.message', { content: text })}\n`), 1, true],
  ['somebody stopped the session', (w) => fs.appendFileSync(w.history, `${event('abort', { reason: 'user_abort' })}\n`), 1, false],
]) test(`a wake whose first send never showed up is tried again after 5 minutes: ${name}`, async () => {
  let lost = true;
  await withMacs(async (w) => {
    const first = wake('lost-send');
    await w.go([first]);
    lost = false;
    assert.equal(w.sends().length, 1);
    const [{ wakeId: id }] = w.records();
    const journal = path.join(deliveriesDir(stateDir(w.farHome)), `${id}.json`);
    const old = new Date(Date.now() - 6 * 60000);
    fs.utimesSync(journal, old, old);
    arrange(w, markedText(first.message, id));
    await w.go([first]);
    assert.equal(w.sends().length, sent);
    assert.ok(w.sends().every((m) => JSON.stringify(m).includes(id)), 'every copy carries the same ID');
    assert.deepEqual(w.reports, arrived ? [first.done] : []);
    await w.go([first]);
    assert.equal(w.sends().length, sent);
  }, { reply: (m) => (lost ? [{ type: 'session_message_queued', session_id: m.session_id, request_id: m.request_id, message_id: 'm-q' }] : null) });
});

test('a wake already queued with concurrent steering is not dispatched again', async (t) => {
  for (const type of ['command_result', 'session_queue']) {
    for (const steering of [{ in_flight_steering_count: 1, steering_messages: [] },
      { in_flight_steering_count: 0, steering_messages: [{ text: 'Continue other work' }] }]) {
      await t.test(`${type}: ${steering.in_flight_steering_count ? 'count' : 'message'}`, async (t) => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wake-queue-'));
        const state = path.join(home, 'state');
        const message = 'Scheduled job';
        const occurrence = 'queue-proof';
        const digest = payloadDigest(message);
        const id = wakeId(occurrence, FAR, digest);
        const base = copilotReplies({ workspaces: [lane('w-far', FAR)] });
        const app = await startFakeApp(home, { turns: true, reply: (m) => m.type === 'get_session_queue'
          ? [{ type, request_id: m.request_id, session_id: m.session_id,
            data: { items: [{ kind: 'message', text: markedText(message, id) }], ...steering } }]
          : m.type === 'send_message' ? null : base(m) });
        t.after(() => app.close());
        const history = historyFile(home, FAR);
        fs.mkdirSync(path.dirname(history), { recursive: true });
        fs.writeFileSync(history, `${event('assistant.turn_end')}\n`);
        const journal = path.join(deliveriesDir(state), `${id}.json`);
        fs.mkdirSync(path.dirname(journal), { recursive: true });
        fs.writeFileSync(journal, JSON.stringify({ phase: 'dispatching' }));
        const old = new Date(Date.now() - 6 * 60000);
        fs.utimesSync(journal, old, old);
        const result = await shepherd.deliverWake(shepherd.deps({ copilotHome: home, state }), {
          session_id: FAR, occurrence, message, payload_digest: digest, wake_id: id, delivery_mode: 'enqueue',
        });
        assert.equal(result.state, 'uncertain');
        assert.match(result.error, /the app still has it queued/);
        assert.equal(app.received.filter((m) => m.type === 'send_message').length, 0);
      });
    }
  }
});

test('a recent journal on the far Mac holds back another send, and a late arrival is reported only for a current offer', async () => {
  await withMacs(async (w) => {
    const first = wake('journal-only');
    w.setHost('down');
    await w.go([first]);
    const id = w.records()[0].wakeId;
    const dir = deliveriesDir(stateDir(w.farHome));
    const journal = path.join(dir, `${id}.json`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(journal, JSON.stringify({ phase: 'dispatching', wake_id: id, note: 'far side only' }));
    w.setHost('up');
    await w.go([]);
    assert.doesNotMatch(JSON.stringify(w.records()), /far side only/);
    await w.go([first]);
    const held = await w.go([first]);
    assert.equal(w.sends().length, 0);
    assert.deepEqual(w.reports, []);
    assert.match(held.lastError, /goes again 5 minutes after/);
    fs.appendFileSync(w.history, `${event('user.message', { content: markedText(first.message, id) })}\n`);
    await w.go([]);
    assert.deepEqual(w.reports, [], 'no current offer authorizes a late receipt');
    assert.equal(w.records()[0].phase, 'landed');
    await w.go([first]);
    assert.deepEqual(w.reports, [first.done]);
    assert.equal(w.records()[0].phase, 'acked');
  });
});

test('legacy pins remain check-only across a missing journal, a changed mapping and a restart', async () => {
  await withMacs(async (w) => {
    const queued = wake('queued');
    const unconfirmed = wake('unconfirmed');
    const journal = wake('journal', 'Missing target.', { session: GONE });
    const outage = wake('outage');
    const errors = {
      queued: "the app took it (session_message_queued) but it is not in the session's log yet; held, never sent twice",
      unconfirmed: 'the app did not confirm it (no reply); held, never sent twice',
      journal: `it was dispatched before but is not in the session's log; held, never sent twice. Check shepherd messages ${GONE} on this Mac`,
      outage: 'ssh could not reach laptop',
    };
    for (const { occurrence, session, message, done } of [queued, unconfirmed, journal, outage]) {
      const digest = payloadDigest(message);
      saveRecord(w.state, {
        occurrence, runner: RUNNER.name, host: 'laptop', session, message, delivery: 'immediate',
        digest, wakeId: wakeId(occurrence, session, digest), done, firstAt: new Date().toISOString(),
        phase: 'pending', attempts: 1, lastError: errors[occurrence],
      });
    }
    await w.go([]);
    const deps = w.deps();
    deps.remote.config.sessions.set(FAR, { host: 'moved' });
    w.output = { wakes: [queued, unconfirmed, journal, outage] };
    await runWakeRunner(RUNNER, deps);
    assert.deepEqual(w.reports, []);
    assert.equal(w.sends().length, 0);
    assert.equal(w.calls().length, 8);
    assert.ok(w.calls().every((c) => c.host === 'laptop' && c.command.includes("'--check'")));
    assert.equal(w.records().filter((r) => r.phase === 'pending' && r.dispatched).length, 3);
  });
});

test('a refusal before sending reports the reason once per occurrence per poll and releases the record', async () => {
  await withMacs(async (w) => {
    const decisions = [];
    const gone = wake('9999999999999999', 'For a session the far app does not list.', { session: GONE });
    const state = await w.go([gone, gone], { onDecisions: (d) => decisions.push(...d) });
    const reason = `laptop refused it, nothing was sent: ${GONE} is not a live session in this app; a wake is never redirected`;
    assert.deepEqual(w.reports, [[...gone.done, '--error', reason]]);
    assert.equal(w.calls().length, 1);
    assert.equal(w.sends().length, 0);
    assert.equal(state.lastDelivered, 0);
    assert.equal(state.lastError, `could not deliver a wake: ${reason}`);
    assert.equal(decisions.length, 1);
    assert.equal(decisions[0].decision, 'undeliverable');
    assert.equal(decisions[0].reason, reason);
    assert.deepEqual(w.records(), [], 'nothing was sent, so nothing is pinned');
    await w.go([gone]);
    assert.equal(w.reports.length, 2, 'a new poll may offer the same occurrence again');
  });
});

test('a refused offer without done can use the callback of an identical duplicate only', async () => {
  await withMacs(async (w) => {
    const gone = wake('duplicate', 'Missing target.', { session: GONE });
    const bare = { ...gone, done: undefined };
    const otherTarget = { ...gone, session: FAR, done: ['wrong-target'] };
    const otherMessage = { ...gone, message: 'Another wake.', done: ['wrong-message'] };
    const rekeyed = { ...gone, id: 'new-offer', done: ['wrong-offer'] };
    await w.go([bare, otherTarget, otherMessage, rekeyed]);
    assert.deepEqual(w.reports, []);
    w.reportOk = false;
    const state = await w.go([bare, rekeyed, gone, gone]);
    assert.deepEqual(w.reports, [[...gone.done, '--error', `laptop refused it, nothing was sent: ${GONE} is not a live session in this app; a wake is never redirected`]]);
    assert.match(state.lastError, /could not report a wake's delivery/);
    assert.equal(w.calls().length, 2);
    assert.equal(w.sends().length, 0);
    assert.deepEqual(w.records(), []);
  });
});

test('after SSH loss a check never reports a refusal; the next offer gets the real answer', async () => {
  await withMacs(async (w) => {
    const gone = wake('9999999999999999', 'For a missing session.', { session: GONE });
    w.setHost('down');
    await w.go([gone]);
    w.setHost('up');
    await w.go([]);
    assert.deepEqual(w.reports, [], 'neither a connection failure nor an absent check proves refusal');
    const state = await w.go([gone]);
    assert.match(state.lastError, /not a live session/);
    assert.equal(w.reports.length, 1);
    assert.ok(w.reports[0].includes('--error'));
    assert.deepEqual(w.records(), []);
    assert.equal(w.sends().length, 0);
  });
});

test('a remote wake without an occurrence is never sent; unmapped sessions still get local wakes', async () => {
  await withMacs(async (w) => {
    const { occurrence: _o, ...bare } = wake('x');
    const held = await w.go([bare]);
    assert.match(held.lastError, /needs its schedule's occurrence id \(wake.occurrence\); nothing was sent/);
    assert.equal(w.calls().length, 0, 'no ssh for a wake that cannot be keyed');
    assert.deepEqual(w.reports, []);

    // A session that is not mapped is delivered here, as before.
    await w.go([wake('aaaaaaaaaaaaaaaa', 'Local one.', { session: LOCAL })]);
    assert.deepEqual(w.localSends, [[LOCAL, 'Local one.']]);
  });
});

test('the far Mac\'s Shepherd is found at its documented path (with its space), and a far log entry with another app id still counts', async () => {
  await withMacs(async (w) => {
    const release = path.join(w.farHome, path.dirname(path.dirname(REMOTE_SHEPHERD)));
    fs.mkdirSync(path.dirname(release), { recursive: true });
    fs.symlinkSync(path.join(here, '..'), release);
    const first = wake('bbbbbbbbbbbbbbbb', TRICKY);
    await w.go([first]);
    assert.deepEqual(w.reports, [first.done]);
    const last = fs.readFileSync(w.history, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).at(-1);
    assert.notEqual(last.data.messageId, 'b1c42c87', 'the log\'s messageId is not the id the socket answered with');
    assert.ok(!last.data.transformedContent.includes(idOf(first.occurrence, TRICKY)));
  }, {
    hosts: { laptop: { node: process.execPath } },
    // The app's log entry: its own messageId, and an envelope in transformedContent with another id and no marker.
    reply: (m, appHome) => {
      fs.appendFileSync(historyFile(appHome, m.session_id), `${event('user.message', { content: m.prompt, messageId: 'a6c2d7e0', transformedContent: '<envelope id="4526a8fa">rewritten</envelope>' })}\n`);
      return [{ type: 'session_message_sent', request_id: m.request_id, session_id: m.session_id, message_id: 'b1c42c87' }];
    },
  });
});

test('findWake credits only a user message whose own content carries the id with the same digest', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-findwake-'));
  const file = path.join(dir, 'events.jsonl');
  const message = 'Hello (world) *.md';
  const digest = payloadDigest(message);
  const id = wakeId('occ', FAR, digest);
  const write = (...lines) => fs.writeFileSync(file, `${lines.join('\n')}\n`);
  assert.equal(findWake(path.join(dir, 'missing.jsonl'), id, digest), 'absent');
  write(event('user.message', { content: message }), event('assistant.message', { content: markedText(message, id) }));
  assert.equal(findWake(file, id, digest), 'absent', 'same text without the id, or the id from the assistant, is no credit');
  write(event('user.message', { content: 'other', transformedContent: markedText(message, id) }));
  assert.equal(findWake(file, id, digest), 'absent', 'transformedContent never counts');
  write(event('user.message', { content: markedText('Hello (world) *.txt', id) }));
  assert.equal(findWake(file, id, digest), 'mismatch', 'the right id with another payload fails');
  write(event('user.message', { content: `${markedText(message, id)}\n`, messageId: 'zzz', transformedContent: '<x id="4526a8fa"/>' }), 'not json');
  assert.equal(findWake(file, id, digest), 'present');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('judgeRemote acks only a present answer for exactly this session, occurrence, id and digest from a far Shepherd with this contract', () => {
  const rec = { host: 'laptop', session: FAR, occurrence: 'occ', digest: payloadDigest('m') };
  rec.wakeId = wakeId(rec.occurrence, rec.session, rec.digest);
  const answer = (over) => ({ code: 0, stdout: `noise\n${JSON.stringify({ contract: 1, state: 'present', session_id: FAR, occurrence: 'occ', wake_id: rec.wakeId, payload_digest: rec.digest, ...over })}\n`, stderr: '' });
  assert.equal(judgeRemote(answer({}), rec).state, 'present');
  for (const [over, why] of [
    [{ session_id: GONE }, /different wake \(session_id differ\)/],
    [{ session_id: FAR.toUpperCase() }, /session_id differ/],
    [{ payload_digest: payloadDigest('n') }, /payload_digest differ/],
    [{ wake_id: idOf('occ', 'n') }, /wake_id differ/],
    [{ contract: undefined, ok: true, status: 'accepted', request_id: 'r1' }, /has no deliver-wake \(contract 1\)/],
    [{ state: 'delivered' }, /unknown state/],
  ]) {
    const v = judgeRemote(answer(over), rec);
    assert.notEqual(v.state, 'present');
    assert.match(v.reason, why);
  }
  for (const state of ['uncertain', 'mismatch', 'absent', 'refused']) assert.equal(judgeRemote(answer({ state, ok: false, request_id: 'r1' }), rec).state, state);
  for (const evidence of [{ dispatched: true }, { journal: { phase: 'dispatching' } }, { journal: null }]) {
    const verdict = judgeRemote(answer({ state: 'refused', ...evidence }), rec);
    assert.equal(verdict.state, 'uncertain');
    assert.equal(verdict.dispatched, true);
  }
  const unknown = judgeRemote(answer({ state: 'unknown', dispatched: true }), rec);
  assert.equal(unknown.state, 'unreadable');
  assert.equal(unknown.dispatched, true);
  assert.equal(judgeRemote({ ...answer({ state: 'refused' }), code: null, killed: true }, rec).state, 'uncertain');
  assert.equal(judgeRemote({ ...answer({ state: 'refused' }), code: 255 }, rec).state, 'unreachable');
  assert.equal(judgeRemote({ code: 1, stdout: '', stderr: 'shepherd: unknown-command: deliver-wake\n' }, rec).state, 'unreadable');
  assert.equal(judgeRemote({ code: 255, stdout: '', stderr: 'ssh: Could not resolve hostname laptop\n' }, rec).state, 'unreachable');
  assert.equal(judgeRemote({ code: null, killed: true, stdout: '', stderr: '' }, rec).state, 'uncertain');
});

test('remote.json maps full session ids to ssh aliases, and a bad file is refused with its fix', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-remote-config-'));
  const file = path.join(dir, 'remote.json');
  assert.deepEqual(remoteConfig(file), { sessions: new Map(), hosts: {} });
  fs.writeFileSync(file, JSON.stringify({ sessions: { [FAR]: { host: 'laptop' } }, hosts: { laptop: { node: '/opt/homebrew/bin/node', shepherd: '~/src/shepherd/bin/shepherd.mjs' } } }));
  const cfg = remoteConfig(file);
  assert.deepEqual([...cfg.sessions], [[FAR, { host: 'laptop' }]]);
  assert.deepEqual(cfg.hosts.laptop, { node: '/opt/homebrew/bin/node', shepherd: '~/src/shepherd/bin/shepherd.mjs' });
  for (const [body, problem] of [
    ['{', /not valid JSON/],
    [{}, /"sessions" must be an object/],
    [{ sessions: { b1000000: { host: 'laptop' } } }, /not a full lower-case Copilot session id/],
    [{ sessions: { [FAR]: { host: '-oProxyCommand=x' } } }, /host must be an ssh alias/],
    [{ sessions: {}, hosts: { laptop: { node: 'node' } } }, /must be an absolute path/],
  ]) {
    fs.writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body));
    assert.throws(() => remoteConfig(file), (e) => e.code === 'remote-config' && problem.test(e.problem) && /regenerate the file/.test(e.fix));
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the far command line carries only fixed words, quoted, and finds node the way Shepherd\'s installer does', () => {
  const line = remoteCommand();
  for (const node of REMOTE_NODES) assert.ok(line.includes(`'${node}'`));
  assert.ok(line.includes(`"$HOME"/'${REMOTE_SHEPHERD}'`));
  assert.match(line, /exec "\$n" "\$HOME"\/'[^']+' 'deliver-wake' '--input' '-' '--json' '--why' '[^']+'; fi; done; /);
  assert.match(remoteCommand({ node: '/usr/local/bin/node', shepherd: "~/it's here/shepherd.mjs" }, { check: true }), /^exec '\/usr\/local\/bin\/node' "\$HOME"\/'it'\\''s here\/shepherd.mjs' 'deliver-wake' .* '--check'$/);
  assert.equal(parseWakeOutput(JSON.stringify({ wakes: [{ message: 'm', occurrence: 'abc123', nextAt: 'x' }] })).wakes[0].occurrence, 'abc123');
  assert.throws(() => parseWakeOutput(JSON.stringify({ wakes: [{ message: 'm', occurrence: 'a b' }] })), /occurrence is not an occurrence id/);
});

test('a remote.json that cannot be read stops no runner: wakes with an occurrence are held, the others go on, and a fixed file delivers', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-remote-bad-'));
  const file = path.join(dir, 'remote.json');
  const sent = path.join(dir, 'sent.jsonl');
  // The runner's command prints one wake with an occurrence and one without; any other argv is a done report, logged to `sent`.
  // There is no app, so a local send fails and its done carries --error: what matters is which wakes took the local way.
  const poller = path.join(dir, 'poll.cjs');
  fs.writeFileSync(poller, `const fs = require('node:fs'); if (process.argv[2] === 'poll') process.stdout.write(JSON.stringify({ wakes: [{ message: 'scheduled', session: '${LOCAL}', occurrence: 'cccccccccccccccc', done: [process.execPath, __filename, 'ack', 'scheduled'] }, { message: 'drain', session: '${LOCAL}', done: [process.execPath, __filename, 'ack', 'drain'] }] })); else fs.appendFileSync('${sent}', process.argv.slice(2).join(' ') + '\\n');`);
  const runner = { name: 'mixed', command: [process.execPath, poller, 'poll'], everySeconds: 60, delivery: 'immediate' };
  fs.writeFileSync(file, '{ not json');
  process.env.SHEPHERD_REMOTE_CONFIG = file;
  try {
    const due = new Map();
    const d = { state: path.join(dir, 'state'), now: () => Date.now(), exchange: async () => [], history: () => ({ lines: [] }) };
    const first = await runDueWakes(d, [runner], due, Date.now(), 20_000);
    assert.match(first.mixed.lastError ?? '', /a wake for occurrence cccccccc is held: .*remote.json: not valid JSON.*fix remote.json/);
    const reports = () => (fs.existsSync(sent) ? fs.readFileSync(sent, 'utf8') : '');
    assert.ok(!reports().includes('ack scheduled'), 'the wake that may be remote is neither sent nor acked');
    assert.match(reports(), /ack drain/, 'a wake with no occurrence still goes the local way');
    fs.writeFileSync(file, JSON.stringify({ sessions: {} }));
    const second = await runDueWakes(d, [runner], due, Date.now() + 61_000, 20_000);
    assert.ok(second.mixed, 'the runner is not left marked busy');
    assert.match(reports(), /ack scheduled/);
  } finally {
    delete process.env.SHEPHERD_REMOTE_CONFIG;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
