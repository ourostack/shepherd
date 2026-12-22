// The size watch: over-limit histories are flagged and their coordinators asked to hand off. It never archives an idle giant.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OVERSIZE_BYTES, handoffNudge, noticeOversizedSessions, readOversize, whereItLeftOff } from '../src/size-watch.mjs';
import { fakeApp, NOW, row, sparseHistory, testDeps, working } from './fake-sidebar.mjs';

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
