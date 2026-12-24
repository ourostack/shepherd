// Wakes for sessions on another Mac, offline: a pretend ssh (fake-ssh.mjs) runs the far side's command line under a real zsh with
// a fake remote home, and the far side is this checkout's own `shepherd deliver-wake` against a pretend app (fake-app.mjs). The
// runner reports success only on a matching log entry, and failure only on a refusal before sending. No real host, app or
// account is touched, and both Macs' state lives in the test's temporary folder.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { REMOTE_NODES, REMOTE_SHEPHERD, deliveriesDir, findWake, judgeRemote, markedText, markerLine, payloadDigest, readRecords, remoteCommand, remoteConfig, remoteWakeLines, saveRecord, wakeId } from '../src/remote-wakes.mjs';
import { parseWakeOutput, runDueWakes, runWakeRunner } from '../src/wakes.mjs';
import { historyFile, stateDir } from '../src/sessions.mjs';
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
  const state = path.join(root, 'here-state');
  const farHome = path.join(root, 'far');
  const appHome = path.join(farHome, '.copilot');
  const base = copilotReplies({ workspaces: [lane('w-far', FAR)] });
  const app = await startFakeApp(appHome, { turns: true, reply: (m) => (m.type === 'send_message' ? reply?.(m, appHome) ?? null : base(m)) });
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
    root, state, farHome, appHome, app, history, setHost,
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

test('a wake for a session on another Mac arrives byte-exact through the far shell, and is acked once that session\'s log shows it', async () => {
  await withMacs(async (w) => {
    const first = wake('0123456789abcdef', TRICKY);
    const state = await w.go([first]);
    const id = idOf(first.occurrence, TRICKY);
    assert.equal(w.sends().length, 1);
    assert.equal(w.sends()[0].session_id, FAR, 'sent to the exact session, never a redirect');
    assert.deepEqual(w.contents().at(-1), markedText(TRICKY, id), 'apostrophes, quotes, parentheses, globs and $ arrive byte-exact');
    assert.ok(w.contents().at(-1).endsWith(`\n\n${markerLine(id)}`));
    assert.deepEqual(w.reports, [first.done]);
    assert.deepEqual(w.localSends, [], 'a remote wake never goes through the local sender');
    assert.equal(state.lastDelivered, 1);
    const [call] = w.calls();
    assert.deepEqual(call.options, ['BatchMode=yes', 'ConnectTimeout=10']);
    assert.ok(!call.command.includes('sweep') && !call.command.includes(FAR), 'the message and session go on stdin, never on the far command line');
    assert.equal(JSON.parse(call.input).message, TRICKY);
    assert.equal(w.records()[0].phase, 'acked');

    // The scheduler offers the same occurrence again (its ack was not seen yet): nothing is sent twice, and it is acked again.
    await w.go([first]);
    assert.equal(w.sends().length, 1);
    assert.deepEqual(w.reports, [first.done, first.done]);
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
    await settle(() => w.sends().length === 1 && w.contents().some((c) => c.includes(idOf(first.occurrence, first.message))));
    // A restart: nothing in memory, only the record on disk.
    w.setHost('up');
    const lines = remoteWakeLines(w.records(), Date.now());
    assert.match(lines[0], /remote wake nightly \[schedules\] occurrence 11111111 -> b1000000 on laptop: held/);
    await w.go([first]);
    assert.equal(w.sends().length, 1, 'the far side found it in the log and did not send again');
    assert.deepEqual(w.reports, [first.done]);
  });
});

test('a lost answer (the far side sent, the reply never came back) holds, then the next pass finds it and acks without a second send', async () => {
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
    assert.deepEqual(w.reports, [first.done], 'the stored done runs once the log shows it');
  });
});

test('a host that cannot be reached holds the wake with no done and says so in status; once reachable, it is sent and acked', async () => {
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
    await w.go([first]);
    assert.equal(w.sends().length, 1);
    assert.deepEqual(w.reports, [first.done]);
    assert.deepEqual(remoteWakeLines(w.records(), Date.now()), []);
  });
});

test('a lost ack, then a re-key in the same slot (another prompt and session), sends nothing new and acks the new offer', async () => {
  await withMacs(async (w) => {
    const first = wake('4444444444444444');
    w.reportOk = false;
    const s1 = await w.go([first]);
    assert.equal(w.sends().length, 1);
    assert.match(s1.lastError, /could not report a wake's delivery: desk failed/);
    assert.equal(w.records()[0].phase, 'landed');
    w.reportOk = true;
    const rekeyed = wake('4444444444444444', 'Run the nightly sweep, now with more.', { id: 'w-rekeyed', session: LOCAL, done: ['/bin/desk', 'schedule', 'ack', '--name', 'nightly', '--wake', 'w-rekeyed'] });
    await w.go([rekeyed]);
    assert.equal(w.sends().length, 1, 'one occurrence is one message');
    assert.deepEqual(w.localSends, [], 'the pinned record wins over today\'s routing');
    assert.deepEqual(w.reports.at(-1), rekeyed.done);
    assert.equal(w.records()[0].message, first.message);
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

test('a queued-only send and a journal with no event never ack, never send twice, and do not block a later occurrence', async () => {
  let queued = 0;
  await withMacs(async (w) => {
    const first = wake('7777777777777777');
    const s1 = await w.go([first]);
    assert.deepEqual(w.reports, [], 'queued is not landed');
    assert.match(s1.lastError, /the app took it \(session_message_queued\) but it is not in the session's log yet; held, never sent twice/);
    const s2 = await w.go([first]);
    assert.equal(w.sends().length, 1, 'a journal says it was dispatched: never again');
    assert.ok(w.calls()[1].command.includes("'--check'"), 'the first answer already confirmed dispatch');
    assert.deepEqual(w.reports, [], 'a cached outcome is no proof');
    assert.match(s2.lastError, /dispatched before but is not in the session's log; held, never sent twice/);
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
    fs.appendFileSync(w.history, `${event('user.message', { content: markedText(first.message, idOf(first.occurrence, first.message)) })}\n`);
    await w.go([first]);
    assert.deepEqual(w.reports, [later.done, first.done]);
    assert.equal(w.sends().length, 2);
  }, { reply: (m) => (queued++ < 1 ? [{ type: 'session_message_queued', session_id: m.session_id, request_id: m.request_id, message_id: 'm-q' }] : null) });
});

for (const phase of ['pending', 'landed', 'acked']) {
  test(`a refused check keeps the ${phase} record and never reports failure for the earlier attempt`, async () => {
    await withMacs(async (w) => {
      const first = wake('check-refused');
      if (phase === 'pending') w.setHost('down');
      w.reportOk = phase !== 'landed';
      await w.go([first]);
      const [record] = w.records();
      assert.equal(record.phase, phase);
      const before = w.reports.length;
      // Validation refuses this check before the far side can read the log or journal.
      saveRecord(w.state, { ...record, delivery: 'invalid' });
      w.setHost('up');
      const state = await w.go(phase === 'pending' ? [] : [first]);
      assert.ok(w.calls().at(-1).command.includes("'--check'"));
      assert.equal(w.reports.length, before);
      assert.equal(w.records()[0].phase, phase);
      assert.match(state.lastError, /held.*delivery_mode/);
    });
  });
}

test('a journal seen on a later check prevents resending even after the journal disappears', async () => {
  await withMacs(async (w) => {
    const first = wake('journal-only');
    w.setHost('down');
    await w.go([first]);
    const id = idOf(first.occurrence, first.message);
    const dir = deliveriesDir(stateDir(w.farHome));
    const journal = path.join(dir, `${id}.json`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(journal, JSON.stringify({ phase: 'dispatching', wake_id: id, note: 'far side only' }));
    w.setHost('up');
    await w.go([]);
    assert.doesNotMatch(JSON.stringify(w.records()), /far side only/);
    fs.renameSync(journal, `${journal}.old`);
    await w.go([first]);
    const held = await w.go([first]);
    assert.equal(w.sends().length, 0);
    assert.deepEqual(w.reports, []);
    assert.match(held.lastError, /held.*earlier dispatch/);
    assert.ok(w.calls().slice(1).every((c) => c.command.includes("'--check'")));
    fs.appendFileSync(w.history, `${event('user.message', { content: markedText(first.message, id) })}\n`);
    await w.go([]);
    assert.deepEqual(w.reports, [first.done]);
    assert.equal(w.records()[0].phase, 'acked');
  });
});

test('legacy dispatch evidence survives a missing journal and a check that replaces the last error', async () => {
  await withMacs(async (w) => {
    const queued = wake('queued');
    const unconfirmed = wake('unconfirmed');
    const journal = wake('journal', 'Missing target.', { session: GONE });
    const outage = wake('outage', 'Retry after the outage.');
    w.setHost('down');
    await w.go([queued, unconfirmed, journal, outage]);
    const errors = {
      queued: "the app took it (session_message_queued) but it is not in the session's log yet; held, never sent twice",
      unconfirmed: 'the app did not confirm it (no reply); held, never sent twice',
      journal: `it was dispatched before but is not in the session's log; held, never sent twice. Check shepherd messages ${GONE} on this Mac`,
    };
    for (const rec of w.records()) {
      if (errors[rec.occurrence]) saveRecord(w.state, { ...rec, lastError: errors[rec.occurrence] });
    }
    w.setHost('up');
    await w.go([queued]);
    await w.go([queued, unconfirmed, journal, outage]);
    assert.deepEqual(w.reports, [outage.done]);
    assert.equal(w.sends().length, 1);
    assert.ok(w.sends()[0].prompt.startsWith(outage.message));
    assert.ok(w.calls().slice(4).every((c) => JSON.parse(c.input).occurrence === 'outage' || c.command.includes("'--check'")));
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

test('a later refusal uses the saved done and surfaces a failed report without retrying it', async () => {
  await withMacs(async (w) => {
    const gone = wake('9999999999999999', 'For a missing session.', { session: GONE });
    w.setHost('down');
    await w.go([gone]);
    w.setHost('up');
    await w.go([]);
    assert.deepEqual(w.reports, [], 'neither a connection failure nor an absent check proves refusal');
    w.reportOk = false;
    const state = await w.go([{ ...gone, done: undefined }]);
    assert.match(state.lastError, /could not report a wake's delivery: desk failed: state is locked/);
    assert.deepEqual(w.records(), []);
    await w.go([]);
    assert.equal(w.reports.length, 1);
    assert.deepEqual(w.reports[0].slice(0, -1), [...gone.done, '--error']);
    assert.match(w.reports[0].at(-1), /is not a live session/);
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
