// The size watch: over-limit histories are flagged and their coordinators asked to hand off. It never archives an idle giant.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OVERSIZE_BYTES, handoffNudge, noticeOversizedSessions, readOversize, softRotateNudge, whereItLeftOff } from '../src/size-watch.mjs';
import { fakeApp, NOW, row, sessionHistory, sparseHistory, testDeps, working } from './fake-sidebar.mjs';
import { CHAT_SESSION, copilotReplies } from './fake-copilot.mjs';
import { namedPredecessor } from '../src/handoff.mjs';
import { RELAYED_LABEL } from '../src/operate.mjs';
import { statePath, writeJson } from '../src/store.mjs';
import { holdFile, holdNotice, macHold } from '../src/hold.mjs';

const MB = 1024 ** 2;
const GB = 1024 ** 3;
const COORDINATOR = '66666666-0000-4000-8000-000000000000';
const GIANT = '55555555-0000-4000-8000-000000000001';
const COLD = '77777777-0000-4000-8000-000000000003';
const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), name));

// A test deps whose asks, owner notices and archives are recorded here, with the archive faked (no giant is compressed).
function watchDeps(home, { tell = async () => ({ ok: true, error: null }), send, archive } = {}) {
  const sent = [];
  const archived = [];
  const d = testDeps(home, { app: fakeApp() });
  return {
    d: {
      ...d,
      tell,
      send: send ?? (async (id, text) => { sent.push({ id, text }); return { ok: true, error: null }; }),
      archive: archive ?? (async (r, reason, note) => { archived.push({ id: r.id, reason, note }); return true; }),
    },
    sent,
    archived,
  };
}

test('an over-limit history the sidebar no longer lists is flagged, and nothing is messaged or archived', async () => {
  const home = tmp('size-flag-');
  sparseHistory(home, GIANT, OVERSIZE_BYTES + 1);
  sparseHistory(home, 'small', 10 * MB);
  const { d, sent, archived } = watchDeps(home);
  assert.deepEqual((await noticeOversizedSessions([row('small')], d)).nudged, 0);
  assert.deepEqual(Object.keys(readOversize(d)), [GIANT]);
  assert.equal(readOversize(d)[GIANT].unlisted, true);
  assert.deepEqual(sent, []);
  assert.deepEqual(archived, []);
  fs.rmSync(home, { recursive: true, force: true });
});

test('a running giant and its smaller coordinator are asked at once, and again only once the giant has grown by half', async () => {
  const home = tmp('size-ask-');
  sparseHistory(home, GIANT, 514 * MB);
  const { d, sent } = watchDeps(home);
  const rows = [row(GIANT, { name: 'Ouro fix: labs', coordinatingCreatorSessionId: COORDINATOR, ...working }), row(COORDINATOR, { state: 'idle' })];
  const first = await noticeOversizedSessions(rows, d);
  assert.deepEqual([first.nudged, first.archived], [1, 0]);
  assert.deepEqual(sent.map((m) => m.id), [COORDINATOR, GIANT]);
  assert.match(sent[0].text, /514 MB history[\s\S]*checkpoint[\s\S]*Succeeds: [\s\S]*Keep images out of chat/);
  assert.doesNotMatch(sent[0].text, /archived for you/);
  assert.equal(readOversize(d)[GIANT].nudges, 1);
  sparseHistory(home, GIANT, Math.floor(514 * MB * 1.49));
  await noticeOversizedSessions(rows, d);
  assert.equal(sent.length, 2, 'not yet 1.5 times its size at the last ask');
  sparseHistory(home, GIANT, Math.ceil(514 * MB * 1.5));
  await noticeOversizedSessions(rows, d);
  assert.equal(sent.length, 4);
  assert.match(sent[2].text, /This is ask 2: it was 514 MB at the last one/);
  fs.rmSync(home, { recursive: true, force: true });
});

test('a giant with no coordinator it can reach is put to the owner once, and tried again when the owner could not be told', async () => {
  const home = tmp('size-owner-');
  sparseHistory(home, COLD, 2 * GB);
  const told = [];
  let answer = { ok: false, error: 'down' };
  const { d } = watchDeps(home, { tell: async (text) => { told.push(text); return answer; } });
  const rows = [row(COLD, { state: 'idle', isRunning: false })];
  assert.deepEqual((await noticeOversizedSessions(rows, d)).nudged, 0);
  assert.equal(readOversize(d)[COLD].to, 'owner');
  assert.equal(readOversize(d)[COLD].nudgedAt, undefined);
  answer = { ok: true, error: null };
  assert.equal((await noticeOversizedSessions(rows, d)).nudged, 1);
  assert.equal((await noticeOversizedSessions(rows, d)).nudged, 0, 'told once');
  assert.equal(told.length, 2);
  assert.match(told[0], /cannot be nudged without reloading them[\s\S]*"session 7777" \(2.0 GB\)/);
  fs.rmSync(home, { recursive: true, force: true });
});

test('an idle giant is never archived, however long after the ask, and the Mac\'s memory is never read', async () => {
  const home = tmp('size-keep-');
  sparseHistory(home, GIANT, 1_097 * MB);
  const iso = (ms) => new Date(ms).toISOString();
  const { d, archived } = watchDeps(home);
  fs.mkdirSync(path.join(home, 'state'), { recursive: true });
  fs.writeFileSync(path.join(home, 'state', 'oversize.json'), JSON.stringify({ sessions: { [GIANT]: { bytes: 1_097 * MB, name: 'Lane', nudgedAt: iso(NOW - 3 * 86_400_000), nudgedBytes: 1_097 * MB, nudges: 1, to: COORDINATOR } } }));
  const r = await noticeOversizedSessions([row(GIANT, { name: 'Lane', state: 'idle', isRunning: false, coordinatingCreatorSessionId: COORDINATOR, lastActivity: iso(NOW - 3 * 86_400_000) }), row(COORDINATOR)], { ...d, memory: () => { throw new Error('memory was read'); } });
  assert.equal(r.archived, 0);
  assert.deepEqual(archived, []);
  assert.deepEqual(r.actions.map((a) => a.what), ['flag']);
  fs.rmSync(home, { recursive: true, force: true });
});

test('a stopped giant whose coordinator cannot be reached is handed off, and its record says so instead of only flagging it', async () => {
  const home = tmp('size-unreached-');
  sparseHistory(home, GIANT, 616 * MB);
  // The record a pass left before: flagged, with no outcome.
  fs.mkdirSync(path.join(home, 'state'), { recursive: true });
  fs.writeFileSync(path.join(home, 'state', 'oversize.json'), JSON.stringify({ sessions: { [GIANT]: { bytes: 577_236_975, name: 'Drain: example/project' } } }));
  const refused = { ok: false, reply: 'socket_error', error: "socket_error: the app's socket refused or dropped the connection" };
  const { d } = watchDeps(home, { send: async () => refused });
  const handed = [];
  const handoff = async (r, bytes) => { handed.push({ id: r.id, bytes }); return { ok: true, successor_id: COLD, name: 'Drain: example/project (2)' }; };
  const rows = [row(GIANT, { name: 'Drain: example/project', coordinatingCreatorSessionId: COORDINATOR }), row(COORDINATOR, { state: 'idle' })];
  const r = await noticeOversizedSessions(rows, d, { autoHandoff: true, handoff });
  const entry = readOversize(d)[GIANT];
  assert.equal(entry.to, 'handoff');
  assert.equal(entry.successorId, COLD);
  assert.match(entry.askError, /^66666666: socket_error/);
  assert.equal(entry.bytes, 616 * MB);
  assert.equal(entry.checkedAt, new Date(NOW).toISOString());
  assert.deepEqual(handed, [{ id: GIANT, bytes: 616 * MB }]);
  assert.deepEqual(r.actions.map((a) => [a.what, a.done]), [['flag', true], ['ask', false], ['handoff', true]]);
  assert.match(r.actions[1].error, /socket_error/);
  fs.rmSync(home, { recursive: true, force: true });
});

test('a running giant nobody could be asked for is recorded as unreached and asked again on the next pass', async () => {
  const home = tmp('size-unreached-run-');
  sparseHistory(home, GIANT, 600 * MB);
  let answer = { ok: false, reply: 'no reply', error: null };
  const sent = [];
  const { d } = watchDeps(home, { send: async (id) => { sent.push(id); return answer; } });
  const rows = [row(GIANT, { ...working })];
  await noticeOversizedSessions(rows, d, { autoHandoff: true, handoff: async () => assert.fail('a running giant is asked, not handed off') });
  assert.deepEqual([readOversize(d)[GIANT].to, readOversize(d)[GIANT].askError], ['unreached', '55555555: no reply']);
  answer = { ok: true, error: null };
  assert.equal((await noticeOversizedSessions(rows, d, { autoHandoff: true })).nudged, 1);
  const entry = readOversize(d)[GIANT];
  assert.deepEqual([entry.to, entry.nudges, entry.askError], [GIANT, 1, undefined]);
  assert.deepEqual(sent, [GIANT, GIANT]);
  fs.rmSync(home, { recursive: true, force: true });
});

test('a hand-off that fails is recorded with its error, and the owner is told', async () => {
  const home = tmp('size-handoff-fail-');
  sparseHistory(home, COLD, 700 * MB);
  const told = [];
  const { d } = watchDeps(home, { tell: async (text) => { told.push(text); return { ok: true, error: null }; } });
  const r = await noticeOversizedSessions([row(COLD)], d, { autoHandoff: true, handoff: async () => ({ ok: false, error: 'the app did not answer in time' }) });
  const entry = readOversize(d)[COLD];
  assert.deepEqual([entry.to, entry.handoffError, entry.handedOffAt], ['owner', 'the app did not answer in time', undefined]);
  assert.deepEqual(r.actions.map((a) => [a.what, a.done]), [['flag', true], ['handoff', false], ['owner', true]]);
  assert.equal(told.length, 1);
  fs.rmSync(home, { recursive: true, force: true });
});

test('the size watch\'s own hand-off starts a successor and leaves the giant in the sidebar until the successor has taken a turn', async () => {
  const home = tmp('size-cold-');
  sparseHistory(home, COLD, 640 * MB);
  const frames = [];
  const replies = copilotReplies({ chats: [{ id: COLD, permissionMode: 'manual' }] });
  const d = {
    ...testDeps(home),
    sql: async (q) => q.includes('FROM sessions s') ? [{ permission_mode: null, auto_approve: 1 }] : [],
    exchange: async (messages) => { frames.push(...messages); return messages.flatMap((m) => replies(m) ?? []); },
  };
  const r = await noticeOversizedSessions([row(COLD, { name: 'Lane', projectRepo: null })], d, { autoHandoff: true });
  assert.equal(r.handedOff, 1);
  assert.equal(frames.find((m) => m.type === 'create_session').permission_mode, 'manual');
  assert.deepEqual([readOversize(d)[COLD].to, readOversize(d)[COLD].successorId], ['handoff', CHAT_SESSION]);
  assert.match(frames.find((m) => m.type === 'send_message' && m.session_id === CHAT_SESSION).prompt, new RegExp(`Succeeds: ${COLD}`));
  assert.deepEqual(frames.filter((m) => /^archive_/.test(m.type)), [], 'not archived in the pass that handed it off');
  fs.rmSync(home, { recursive: true, force: true });
});

test('a successor that is archived or gone does not count: the giant is handed off again, and its record says which successor lapsed', async () => {
  const home = tmp('size-lapsed-');
  sparseHistory(home, GIANT, 616 * MB);
  const ARCHIVED = '88888888-0000-4000-8000-000000000008';
  const FRESH = '99999999-0000-4000-8000-000000000009';
  const { d } = watchDeps(home);
  // The hand-off record outlives the sidebar: it still names a successor that has since been archived.
  writeJson(statePath(d, 'lineage'), { sessions: { [ARCHIVED]: { predecessor: GIANT, at: new Date(NOW - 5 * 86_400_000).toISOString() } } });
  writeJson(statePath(d, 'oversize'), { sessions: { [GIANT]: { bytes: 616 * MB, name: 'Drain', to: 'successor', successorId: ARCHIVED } } });
  const handed = [];
  const handoff = async (r) => { handed.push(r.id); return { ok: true, successor_id: FRESH }; };
  const rows = [row(GIANT, { name: 'Drain' })];
  await noticeOversizedSessions(rows, d, { autoHandoff: true, handoff });
  let entry = readOversize(d)[GIANT];
  assert.deepEqual([entry.to, entry.successorId, entry.lapsedSuccessorId], ['handoff', FRESH, ARCHIVED]);

  // Its own hand-off gets ten minutes for the successor to be listed, then lapses too when it never is.
  await noticeOversizedSessions(rows, { ...d, now: () => NOW + 9 * 60_000 }, { autoHandoff: true, handoff });
  assert.deepEqual(handed, [GIANT]);
  await noticeOversizedSessions(rows, { ...d, now: () => NOW + 11 * 60_000 }, { autoHandoff: true, handoff });
  assert.deepEqual(handed, [GIANT, GIANT]);
  entry = readOversize(d)[GIANT];
  assert.deepEqual([entry.to, entry.lapsedSuccessorId], ['handoff', FRESH]);

  // A listed successor still counts, and nothing is handed off.
  await noticeOversizedSessions([...rows, row(FRESH, { name: 'Drain (2)' })], { ...d, now: () => NOW + 30 * 60_000 }, { autoHandoff: true, handoff });
  assert.deepEqual(handed, [GIANT, GIANT]);
  fs.rmSync(home, { recursive: true, force: true });
});

test('a plan reports the flags and asks it would make and changes nothing', async () => {
  const home = tmp('size-plan-');
  sparseHistory(home, GIANT, 600 * MB);
  const { d, sent, archived } = watchDeps(home);
  const r = await noticeOversizedSessions([row(GIANT, { state: 'idle', isRunning: false, lastActivity: new Date(NOW - 3600_000).toISOString() })], d, { apply: false });
  assert.deepEqual(r.actions.map((a) => [a.what, a.done]), [['flag', false], ['owner', false]]);
  assert.deepEqual(sent, []);
  assert.deepEqual(archived, []);
  assert.equal(fs.existsSync(path.join(d.state, 'oversize.json')), false);
  fs.rmSync(home, { recursive: true, force: true });
});

test('where a session left off names its branch, cuts credentials from a push URL, and says so when there is nothing', () => {
  const home = tmp('size-where-');
  sparseHistory(home, 'ws', 20 * MB, '{"command":"git push -q https://x-access-token:TOKEN@github.com/example/website.git feature/x 2>&1 | grep -v x"}\n');
  const d = testDeps(home);
  assert.equal(whereItLeftOff({ id: 'ws', branch: 'home', projectRepo: 'example/website' }, d), 'branch home in example/website; last push `git push -q https://github.com/example/website.git feature/x`');
  assert.equal(whereItLeftOff({ id: 'missing', branch: null, projectRepo: null }, d), 'no push or pull request in the end of its history');
  fs.rmSync(home, { recursive: true, force: true });
});

test('the hand-off ask says the size in MB, and counts asks', () => {
  assert.match(handoffNudge('A\nname', 700 * MB), /700 MB history/);
  assert.match(handoffNudge('A', 2 * GB, 1), /This is ask 2\./);
});

// A hold declared on this Mac, in the file the watch reads by default, for as long as `run` takes.
async function underHold(text, run) {
  const file = holdFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof text === 'string' ? text : JSON.stringify(text));
  try { return await run(file); } finally { fs.rmSync(file, { force: true }); }
}
const HOLD = { what: 'archive, read or delete no session history', why: 'a sign-in incident is being looked into\n(example/repo#12)', who: 'the incident lead' };
const OWNER_TODAY = 'These sessions have histories over 500 MB and cannot be nudged without reloading them. They need a hand-off to a fresh successor session (checkpoint, tail, archive); keep images out of chat:\n- "Lane" (614 MB)';

test('a hold on this Mac leads the owner\'s message, which then asks for no archive; with none, or once lifted, it is as before', async () => {
  const home = tmp('size-hold-owner-');
  sparseHistory(home, COLD, 614 * MB);
  const told = [];
  const { d, archived } = watchDeps(home, { tell: async (text) => { told.push(text); return { ok: false, error: 'down' }; } });
  const rows = [row(COLD, { name: 'Lane', state: 'idle', isRunning: false })];
  await noticeOversizedSessions(rows, d);
  await underHold(HOLD, () => noticeOversizedSessions(rows, d));
  await noticeOversizedSessions(rows, d);
  await underHold({ ...HOLD, reading: 'allowed' }, () => noticeOversizedSessions(rows, d));
  assert.deepEqual([told[0], told[2]], [OWNER_TODAY, OWNER_TODAY]);
  assert.equal(told[3], told[1], 'a hold that allows reading tells the owner the same');
  assert.ok(told[1].startsWith('A hold is on for this Mac: archive, read or delete no session history. Why: a sign-in incident is being looked into (example/repo#12). Who lifts it: the incident lead. Until it is lifted, leave every session named below, and its history, as it is. A fresh'), told[1]);
  assert.match(told[1], /A fresh session can still start[\s\S]*leave out the usual line that starts with `Succeeds:`[\s\S]*"Lane" \(614 MB\), session 77777777-/);
  assert.doesNotMatch(told[1], /checkpoint, tail, archive/);
  assert.deepEqual(archived, []);
  fs.rmSync(home, { recursive: true, force: true });
});

test('a hold leads both asks a running session gets, and neither asks for its old log to be read; it stops no ask', async () => {
  for (const [bytes, today] of [[614 * MB, handoffNudge('Lane', 614 * MB, 0, undefined, GIANT)], [400 * MB, softRotateNudge('Lane', 400 * MB, GIANT)]]) {
    const ask = async () => {
      const home = tmp('size-hold-ask-');
      sparseHistory(home, GIANT, bytes);
      const { d, sent } = watchDeps(home);
      assert.equal((await noticeOversizedSessions([row(GIANT, { name: 'Lane', ...working })], d)).nudged, 1);
      fs.rmSync(home, { recursive: true, force: true });
      return sent[0].text;
    };
    assert.equal(await ask(), today);
    const held = await underHold(HOLD, ask);
    assert.match(held, /^A hold is on for this Mac: /);
    assert.match(held, /not from the old log[\s\S]*leave out the usual line that starts with `Succeeds:`/);
    assert.ok(held.includes(`Name the old session (${GIANT})`));
    assert.doesNotMatch(held, /Succeeds: |tail of the old log|Shepherd retire this session/);
  }
});

test('a damaged or half-filled hold still counts as one, and the message says what is wrong with it', async () => {
  assert.equal(macHold(), null);
  await underHold('{ "what": ', (file) => {
    assert.match(holdNotice(macHold()), /^A hold is on for this Mac, but its record does not say what it covers\. /);
    assert.ok(holdNotice(macHold()).includes(`(${file} is not valid JSON; find out from whoever set it.)`));
  });
  await underHold({ what: 'archive nothing', who: ' ' }, () => assert.match(holdNotice(macHold()), /archive nothing\. \([^)]*does not say "why", "who"; find out/));
  await underHold('\uFEFF{"what":"a","why":"b","who":"c"}', () => assert.deepEqual(macHold(), { what: 'a', why: 'b', who: 'c', problem: null, reading: null }));
  await underHold({ what: 'a', why: 'b', who: 'c', reading: 'allowed' }, () => assert.equal(macHold().reading, 'allowed'));
  const dir = tmp('size-hold-dir-');
  assert.match(macHold(dir).problem, /could not be read/);
  assert.match(holdNotice(macHold(dir)), /do not archive, delete or open it/);
  fs.rmSync(dir, { recursive: true, force: true });
  await underHold('null', () => assert.match(macHold().problem, /"what", "why", "who"/));
});

function stoppedGiant(t, { existing = false, automation = false } = {}) {
  const home = tmp('size-hold-cold-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const history = sparseHistory(home, COLD, 614 * MB, '\n{"type":"user.message","data":{"content":"Old log text"}}\n');
  const checkpoints = path.join(path.dirname(history), 'checkpoints');
  fs.mkdirSync(checkpoints);
  fs.writeFileSync(path.join(checkpoints, 'latest.md'), 'Old checkpoint');
  const frames = [], told = [];
  const { d, archived } = watchDeps(home, { tell: async (text) => { told.push(text); return { ok: true }; } });
  const replies = copilotReplies({ chats: [{ id: COLD, permissionMode: 'manual' }] });
  d.exchange = async (messages) => { frames.push(...messages); return messages.flatMap((m) => replies(m) ?? []); };
  d.sql = async (q) => q.includes('FROM sessions s') ? [{ permission_mode: 'manual' }]
    : automation && q.includes('FROM session_automations') ? [{ name: 'Daily', prompt: 'Check the queue' }] : [];
  const rows = [row(COLD, { name: 'Lane', projectRepo: null, automation })];
  const listSuccessor = (prompt) => {
    sessionHistory(home, CHAT_SESSION, prompt, { turned: true });
    rows.push(row(CHAT_SESSION, { name: 'Next' }));
  };
  if (existing) listSuccessor(`Succeeds: ${COLD}\n\nCarry on.`);
  const pass = (apply = true) => noticeOversizedSessions(rows, d, { autoHandoff: true, apply });
  return { d, rows, frames, told, archived, listSuccessor, pass };
}

for (const existing of [false, true]) {
  test(`a stopped 614 MB session with a ${existing ? 'pre-existing' : 'new'} successor: one hand-off notice and one archive receipt under a hold`, async (t) => {
    for (const held of [true, false]) {
      const { d, frames, told, archived, listSuccessor, pass } = stoppedGiant(t, { existing });
      const run = async () => {
        const first = await pass();
        assert.equal(first.handedOff, 1);
        assert.deepEqual(archived, []);
        const sends = frames.filter((m) => m.type === 'send_message');
        assert.equal(frames.filter((m) => m.type === 'create_session').length, existing ? 0 : 1);
        assert.deepEqual(sends.map((m) => m.session_id), existing ? [] : [CHAT_SESSION]);
        if (!existing) {
          const { prompt } = sends[0];
          assert.ok(prompt.startsWith(`${RELAYED_LABEL}\n`));
          const kickoff = prompt.slice(RELAYED_LABEL.length + 1);
          if (held) {
            assert.match(kickoff, /^A hold is on for this Mac: archive, read or delete no session history\. Why: .*Who lifts it: the incident lead\./);
            assert.match(prompt, /leave the old session[\s\S]*card, issue or pull request/);
            assert.doesNotMatch(prompt, /latest\.md|Old log text|recent tail|is being archived/i);
          } else {
            assert.ok(kickoff.startsWith(`Succeeds: ${COLD}\n`));
            assert.match(prompt, /latest\.md[\s\S]*Old log text/);
          }
          assert.deepEqual(namedPredecessor(prompt, CHAT_SESSION, () => null), { predecessor: COLD, marker: 'structured' });
          listSuccessor(prompt);
        }
        assert.equal(told.length, held ? 1 : 0);
        if (held) {
          assert.match(told[0], /^A hold is on for this Mac: .*Who lifts it: the incident lead\./);
          assert.ok(told[0].includes(COLD) && told[0].includes(CHAT_SESSION));
          assert.match(told[0], /"Lane".*614 MB/);
          assert.match(told[0], existing ? /existing successor.*no new message/i : /started .*successor/i);
          assert.match(told[0], /can archive.*first turn.*checks/i);
          assert.doesNotMatch(told[0], /is being archived|needs a fresh session|was archived|restore-history/i);
        }
        assert.equal(readOversize(d)[COLD].to, 'handoff');
        assert.equal((await pass()).archived, 1);
        assert.deepEqual(archived.map((a) => a.id), [COLD]);
        if (held) {
          assert.match(told[1], /^A hold is on[\s\S]*archived "Lane"/);
          assert.ok(told[1].includes(`shepherd restore-history ${COLD}`));
          assert.doesNotMatch(told[1], /started a new successor|can archive/);
        }
        await pass();
        assert.equal(told.length, held ? 2 : 0);
        assert.equal(frames.filter((m) => m.type === 'send_message').length, sends.length);
      };
      if (held) await underHold(HOLD, run);
      else await run();
    }
  });
}

test('a damaged hold still warns the successor and owner without claiming an automation is being archived', async (t) => {
  const { frames, told, pass } = stoppedGiant(t, { automation: true });
  await underHold('{', async () => {
    await pass();
    const prompt = frames.find((m) => m.type === 'send_message').prompt.slice(RELAYED_LABEL.length + 1);
    for (const text of [prompt, told[0]]) assert.match(text, /^A hold is on for this Mac, .*not valid JSON/);
    assert.match(prompt, /Daily/);
    assert.doesNotMatch(prompt, /is being archived|save_session_automation|latest\.md/);
  });
});

test('a new hold at archive or an undelivered notice reports the confirmed archive, without another hand-off', async (t) => {
  for (const late of [true, false]) {
    const { d, pass, told } = stoppedGiant(t, { existing: true });
    const tell = d.tell;
    d.tell = async () => ({ ok: false, error: 'down' });
    const first = late ? await pass() : await underHold(HOLD, () => pass());
    assert.equal(first.actions.find((a) => a.what === 'owner')?.error, late ? undefined : 'down');
    d.tell = tell;
    await underHold(HOLD, async () => {
      const second = await pass();
      assert.deepEqual([second.handedOff, second.archived], [0, 1]);
      assert.match(told[0], /^A hold is on[\s\S]*archived "Lane"/);
      assert.ok(told[0].includes(`shepherd restore-history ${COLD}`));
      await pass();
      assert.equal(told.length, 1);
    });
  }
});

test('a saved successor is reported once, not newly scheduled for archive or messaged', async (t) => {
  const { d, pass, frames, told, archived } = stoppedGiant(t, { existing: true });
  writeJson(statePath(d, 'lineage'), { sessions: { [CHAT_SESSION]: { predecessor: COLD, turned: true } } });
  await pass();
  assert.deepEqual(told, []);
  await underHold(HOLD, async () => {
    await pass(false);
    assert.deepEqual(told, []);
    await pass();
    await pass();
    assert.equal(told.length, 1);
    assert.match(told[0], /existing successor.*no new message.*did not schedule an archive/);
    assert.deepEqual(frames, []);
    assert.deepEqual(archived, []);
    assert.equal(readOversize(d)[COLD].handedOffAt, undefined);
  });
});

test('a hold declared while retirement is blocked warns once, before any archive', async (t) => {
  const { pass, told, archived } = stoppedGiant(t, { existing: true, automation: true });
  await pass();
  await underHold(HOLD, async () => {
    await pass();
    await pass();
    assert.equal(told.length, 1);
    assert.match(told[0], /previously recorded successor.*can archive/);
    assert.deepEqual(archived, []);
  });
});

test('a failed archive report can reach the owner even after the predecessor and log are gone', async (t) => {
  const { d, pass, rows, told, archived } = stoppedGiant(t, { existing: true });
  await pass();
  await underHold(HOLD, async () => {
    const tell = d.tell;
    d.tell = async () => { throw new Error('offline'); };
    const result = await pass();
    assert.equal(result.actions.find((a) => a.what === 'owner').error, 'offline');
    assert.equal(result.archived, 1);
    rows.shift();
    d.historySize = () => 0;
    d.tell = tell;
    await pass();
    await pass();
    assert.equal(told.length, 1);
    assert.ok(told[0].includes(`shepherd restore-history ${COLD}`));
    assert.equal(archived.length, 1);
    assert.equal(readOversize(d)[COLD], undefined);
  });
});

test('an unconfirmed archive never produces a receipt or restore instruction', async (t) => {
  const { d, pass, told } = stoppedGiant(t, { existing: true });
  d.archive = async () => false;
  await underHold(HOLD, async () => {
    await pass();
    const second = await pass();
    assert.ok(second.actions.some((a) => a.what === 'hold' && /did not confirm/.test(a.why)));
    assert.equal(told.length, 1);
    assert.doesNotMatch(told[0], /archived "Lane"|restore-history/);
  });
});

test('an ask gives a sleeping coordinator as long to load as any send', async () => {
  const home = tmp('size-wait-');
  sparseHistory(home, GIANT, 514 * MB);
  const { d } = watchDeps(home);
  delete d.send;
  const waits = [];
  d.exchange = async ([m], options) => {
    if (m.type === 'send_message') waits.push(options.waitMs);
    return [{ type: 'session_message_sent', request_id: m.request_id }];
  };
  await noticeOversizedSessions([row(GIANT, { ...working })], d);
  assert.deepEqual(waits, [600_000]);
  fs.rmSync(home, { recursive: true, force: true });
});

test('a hold and a Desk schedule both reach the owner and a running session', async (t) => {
  const home = tmp('size-hold-schedule-');
  process.env.DESK_DRAINS_DIR = home;
  t.after(() => { delete process.env.DESK_DRAINS_DIR; });
  sparseHistory(home, COLD, 614 * MB);
  fs.writeFileSync(path.join(home, 'schedules.json'), JSON.stringify({ schedules: [{ name: 'Builds', session: COLD, everyMinutes: 30, prompt: 'Check' }] }));
  const told = [];
  const { d, sent } = watchDeps(home, { tell: async (text) => { told.push(text); return { ok: true }; } });
  for (const running of [false, true]) {
    await underHold(HOLD, () => noticeOversizedSessions([row(COLD, { name: 'Lane', state: running ? 'working' : 'idle', isRunning: running })], d, { autoHandoff: !running }));
  }
  assert.equal(told.length, 1);
  for (const text of [told[0], sent.at(-1)?.text]) {
    assert.match(text, /^A hold is on for this Mac:/);
    assert.match(text, /leave out the usual line that starts with `Succeeds:`/);
    assert.match(text, /Desk schedules still wake the old session: "Builds"/);
    assert.doesNotMatch(text, /verified successor/, 'a fresh session under a hold is not one');
  }
});

test('a schedule that turns up after a hand-off reaches the owner once, and keeps the old session', async (t) => {
  for (const hold of [null, HOLD]) {
    const home = tmp('size-late-schedule-');
    process.env.DESK_DRAINS_DIR = home;
    t.after(() => { delete process.env.DESK_DRAINS_DIR; });
    sparseHistory(home, COLD, 614 * MB);
    const told = [];
    let down = true;
    const { d, archived } = watchDeps(home, { tell: async (text) => { told.push(text); return down ? { ok: false, error: 'down' } : { ok: true }; } });
    const rows = [row(COLD, { name: 'Lane', state: 'idle', isRunning: false })];
    const handoff = async () => {
      fs.writeFileSync(path.join(home, 'schedules.json'), JSON.stringify({ schedules: [{ name: 'Builds', session: COLD, everyMinutes: 30, prompt: 'Check' }] }));
      return { ok: true, successor_id: CHAT_SESSION, archived: false, desk_schedules: [{ name: 'Builds', session: COLD, source: 'schedules.json' }], note: 'Desk schedules: "Builds" in "schedules.json".' };
    };
    const pass = () => (hold ? underHold(hold, () => noticeOversizedSessions(rows, d, { autoHandoff: true, handoff })) : noticeOversizedSessions(rows, d, { autoHandoff: true, handoff }));
    await pass();
    rows.push(row(CHAT_SESSION));
    down = false;
    await pass();
    await pass();
    // Once the successor has worked, the same schedule is also shown as redirected to it. That is not news.
    sessionHistory(home, CHAT_SESSION, `Succeeds: ${COLD}\n\nCarry on.`, { turned: true });
    const after = await pass();
    assert.ok(after.actions.some((action) => action.reason === 'desk-schedules' && action.desk_schedules[0].routing), 'the redirect is what this checks');
    await pass();
    const about = told.filter((text) => /Desk schedules still wake the old session/.test(text));
    assert.equal(about.length, 2, 'the pass that could not reach the owner is made up for, then it stays quiet');
    for (const text of about) assert.match(text, /handed off to [\w-]+: .*"Builds"/);
    assert.equal(about.every((text) => text.startsWith('A hold is on')), Boolean(hold));
    assert.deepEqual(archived, []);
  }
});
