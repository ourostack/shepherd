// The responsiveness bar: readings are numbers only, judged at p95 against the targets.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LIST_EVERY_MS, judge, percentile, readReadings, realProbes, render, sample, status } from '../src/responsiveness.mjs';
import { exchange } from '../src/socket.mjs';
import { startFakeApp } from './fake-app.mjs';
import { renderWatch, watchStatus } from '../src/health-watch.mjs';

const probes = (over = {}) => ({
  loadavg: () => [12.34, 10, 9],
  cores: () => 18,
  swapPct: async () => 40,
  pressure: async () => 1,
  swapIns: async () => 1000,
  worktrees: async () => ['/a', '/b', '/c', '/d'],
  gitMs: async () => 20,
  appMs: async () => 150,
  listing: async () => ({ list: 'completed', ms: 900 }),
  ...over,
});
const fresh = (now = 1e12) => ({ state: fs.mkdtempSync(path.join(os.tmpdir(), 'resp-')), now: () => now });

const app = ' 100 501 582656 Tue Dec 22 09:01:00 2026 /Applications/GitHub Copilot.app/Contents/MacOS/GitHub Copilot';
const web = '/System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit';
const table = [
  app,
  `1126 501 9856614 Tue Dec 22 09:01:01 2026 ${web}.WebContent.xpc/Contents/MacOS/com.apple.WebKit.WebContent`,
  `1127 501 10240 Tue Dec 22 09:01:02 2026 ${web}.GPU`,
  `1128 501 2048 Tue Dec 22 09:01:00 2026 ${web}.Networking`,
  '1129 501 1048576 Tue Dec 22 09:01:00 2026 /usr/local/bin/copilot-runtime',
  '1130 501 1048576 Tue Dec 22 09:01:00 2026 /Applications/Browser.app/Contents/Resources/helper',
  `1131 502 1048576 Tue Dec 22 09:01:01 2026 ${web}.WebContent`,
];

function mac(rows, owners = {}, uid = 501) {
  const run = async (file, args) => {
    if (file === '/bin/ps') return rows.join('\n');
    if (file === '/bin/launchctl' && uid === 0) {
      const owner = owners[args[1]];
      if (owner == null) throw new Error('unavailable');
      return `ppid = 1\nresponsible pid = ${owner}\nresponsible unique pid = 12345\n`;
    }
    throw new Error(`unexpected command ${file}`);
  };
  return probes({ appMemory: realProbes({}, { platform: 'darwin', uid, run }).appMemory });
}

test('the health watch reports the app with its WebKit RSS, not just the 569 MiB main process', async () => {
  const d = fresh();
  const reading = await sample(d, mac(table));
  assert.deepEqual(reading.appMemory, { rssKiB: 10451558, webKitKiB: 9868902, estimatedKiB: 9868902, unmatchedKiB: 0 });
  const status = watchStatus(d.state, { now: d.now(), signinCfg: { enabled: false } });
  assert.deepEqual(status.appMemory, { at: d.now(), ...reading.appMemory });
  assert.equal(status.counts, null);
  assert.match(renderWatch(status), /Copilot.*10207 MiB.*9638 MiB.*WebKit.*estimat/i);
  const verdict = judge(readReadings(d));
  assert.equal(verdict.ok, true);
  assert.deepEqual(verdict.misses, []);
  assert.match(render(verdict), /10207 MiB/);
  assert.doesNotMatch(JSON.stringify(readReadings(d)), /Applications|WebContent|1126|pid/i);
});

test('a responsible PID beats start time in either direction and a failed lookup uses the launch match', async () => {
  const rows = [...table, `1150 501 8192 Tue Dec 22 12:00:00 2026 ${web}.WebContent`];
  const r = await sample(fresh(), mac(rows, { 1126: 999, 1127: 100, 1150: 100 }, 0));
  assert.deepEqual(r.appMemory, { rssKiB: 603136, webKitKiB: 20480, estimatedKiB: 2048, unmatchedKiB: 0 });
});

test('a shared launch window, older helper or late restart is reported separately, never charged to Copilot', async () => {
  const d = fresh();
  const r = await sample(d, mac([
    app, '101 501 400 Tue Dec 22 09:01:00 2026 /Applications/Browser.app/Contents/MacOS/Browser',
    table[1], `1140 501 512 Tue Dec 22 09:00:59 2026 ${web}.GPU`,
    `1150 501 512 Tue Dec 22 11:30:00 2026 ${web}.WebContent`,
  ]));
  assert.deepEqual(r.appMemory, { rssKiB: 582656, webKitKiB: 0, estimatedKiB: 0, unmatchedKiB: 9857638 });
  assert.match(render(judge([r])), /at least 569 MiB.*9627 MiB.*unmatched/i);
  assert.equal((await sample(d, mac([table[1]]))).appMemory, null);
  assert.equal((await sample(d, mac([app, app.replace('100 ', '120 ')]))).appMemory, null);
});

test('a fresh read reports its own result even if the watch cannot save it', async () => {
  const d = fresh();
  d.state = path.join(d.state, 'not-a-directory');
  fs.writeFileSync(d.state, '');
  const report = await status(d, true, mac(table));
  assert.equal(report.appMemory?.rssKiB, 10451558);
  assert.match(render(report), /10207 MiB/);
  const failed = await status(d, true, probes({ appMemory: async () => { throw new Error('ps failed'); } }));
  assert.equal(failed.appMemory, null);
  assert.match(render(failed), /RSS unavailable/);
});

test('percentile picks the nearest rank and ignores missing values', () => {
  assert.equal(percentile([1, 2, 3, 4, 100, null], 95), 100);
  assert.equal(percentile([], 95), null);
  assert.equal(percentile([5], 95), 5);
});

test('a sample times at most three worktrees, keeps numbers only, and survives a failing probe', async () => {
  const d = fresh();
  const asked = [];
  const r = await sample(d, probes({ gitMs: async (dir) => { asked.push(dir); if (dir === '/b') throw new Error('not a repo'); return 20; }, appMs: async () => { throw new Error('down'); } }));
  assert.deepEqual(asked, ['/a', '/b', '/c']);
  assert.deepEqual(r, { at: 1e12, load1: 12.3, cores: 18, swapPct: 40, pressure: 1, swapIns: 1000, swapInsPerSec: null, gitMs: [20, 20], appMs: null, list: 'completed', listMs: 900 });
  assert.deepEqual(readReadings(d), [r]);
  assert.ok(!fs.readFileSync(path.join(d.state, 'responsiveness.jsonl'), 'utf8').includes('/a'), 'no paths are recorded');
});

test('readings older than a day are dropped when the next one is written', async () => {
  const d = fresh(1e12);
  await sample(d, probes());
  d.now = () => 1e12 + 25 * 3600000;
  await sample(d, probes());
  assert.equal(readReadings(d).length, 1);
});

test('the verdict misses a target at p95 and names it', () => {
  const calm = Array.from({ length: 20 }, (_, i) => ({ at: i, load1: 5, swapPct: 50, pressure: 1, swapInsPerSec: 0, gitMs: [i === 19 ? 60000 : 30], appMs: 100, list: 'completed', listMs: 900 }));
  assert.equal(judge(calm).ok, true, 'one slow probe in twenty is under p95');
  const hot = { load1: 80, swapPct: 97, pressure: 4, swapInsPerSec: 5000, gitMs: [60000], appMs: 5000 };
  const bad = judge([...calm, { at: 99, ...hot }, { at: 100, ...hot }]);
  assert.equal(bad.ok, false);
  assert.equal(bad.misses.length, 4);
  assert.equal(judge([]).ok, false);
});

test('the swap-in rate comes from the counter since the last reading, and a counter reset gives none', async () => {
  const d = fresh(1e12);
  await sample(d, probes({ swapIns: async () => 1000 }));
  d.now = () => 1e12 + 60000;
  assert.equal((await sample(d, probes({ swapIns: async () => 1000 + 60 * 5000 }))).swapInsPerSec, 5000);
  d.now = () => 1e12 + 120000;
  assert.equal((await sample(d, probes({ swapIns: async () => 10 }))).swapInsPerSec, null);
});

test('a Mac with swap nearly full but no pressure and no swap-ins is on target', () => {
  const calm = Array.from({ length: 20 }, (_, i) => ({ at: i, load1: 40, swapPct: 97, pressure: 1, swapInsPerSec: 0, gitMs: [30], appMs: 10, list: 'completed', listMs: 900 }));
  assert.equal(judge(calm).ok, true);
});

test('a listing is taken every ten minutes in the watch and on every read, and a timed-out one is a miss, never a time', async () => {
  const d = fresh(1e12);
  let lists = 0;
  const p = probes({ appMs: async () => 6, listing: async () => { lists += 1; return { list: 'timed_out' }; } });
  const first = await sample(d, p);
  assert.equal(first.list, 'timed_out');
  assert.equal('listMs' in first, false);
  d.now = () => 1e12 + 60000;
  assert.equal('list' in await sample(d, p), false, 'not sampled on the next pass');
  d.now = () => 1e12 + LIST_EVERY_MS;
  await sample(d, p);
  const v = await status(d, true, p);
  assert.equal(lists, 3, 'read always lists');
  assert.deepEqual([v.appP95Ms, v.listP95Ms, v.listsLate, v.ok], [6, null, 3, false]);
  assert.deepEqual(v.lists, { completed: 0, timedOut: 3, unavailable: 0, sampled: 3 });
  assert.deepEqual(v.misses, ['3 of 3 listings timed out after 30000 ms']);
  const text = render(v);
  assert.match(text, /^responsiveness: OVER TARGET \(4 readings, p95; listings: 0 completed, 3 timed out, 0 unavailable\)/);
  assert.match(text, /app answers {2}6 ms {2}\(target under 2000 ms; greeting or workflow list\)/);
  assert.match(text, /app lists {4}no completed listing {2}\(p95 of completed listings; target under 30000 ms, the wait a send allows; one every 10 min\)/);
  assert.match(text, /timed out {4}3 of 3 listings {2}\(each one is a miss\)/);
});

const green = { load1: 5, swapPct: 50, pressure: 1, swapInsPerSec: 0, gitMs: [30], appMs: 10 };
const at = (i, list, listMs) => ({ at: i, ...green, ...(list ? { list } : {}), ...(listMs === undefined ? {} : { listMs }) });

test('a known miss wins: completed listings make the p95, and each timeout is a miss of its own', () => {
  const v = judge([at(1, 'completed', 900), at(2, 'completed', 30000), at(3, 'timed_out'), at(4, 'unavailable')]);
  assert.deepEqual([v.listP95Ms, v.listsLate, v.ok], [30000, 1, false]);
  assert.deepEqual(v.lists, { completed: 2, timedOut: 1, unavailable: 1, sampled: 4 });
  assert.deepEqual(v.misses, ['completed listings took 30000 ms at p95, not under 30000 ms', '1 of 4 listings timed out after 30000 ms']);
  assert.deepEqual(v.unknowns, ['1 of 4 listings were unavailable: the app gave no usable answer']);
  assert.match(render(v), /^responsiveness: OVER TARGET/);
});

test('any unavailable listing leaves the verdict not known, however many others completed; readings between listings are neutral', async () => {
  const many = judge([at(1, 'completed', 900), ...Array.from({ length: 143 }, (_, i) => at(i + 2, 'unavailable'))]);
  assert.deepEqual([many.ok, many.misses, many.unknowns], [false, [], ['143 of 144 listings were unavailable: the app gave no usable answer']]);
  assert.match(render(many), /^responsiveness: NOT KNOWN[^]*unavailable {2}143 of 144 listings {2}\(no usable answer, so not known\)/);

  const d = fresh(1e12);
  await sample(d, probes());
  d.now = () => 1e12 + 60000;
  const fresh2 = await status(d, true, probes({ listing: async () => ({ list: 'unavailable' }) }));
  assert.deepEqual([fresh2.ok, fresh2.lists.completed, fresh2.lists.unavailable], [false, 1, 1], 'a cached success does not hide a fresh failure');

  assert.equal(judge([at(1, 'completed', 900), at(2), at(3)]).ok, true);
  assert.deepEqual(judge([at(1, 'completed')]).lists, { completed: 0, timedOut: 0, unavailable: 1, sampled: 1 }, 'completed without a time is not evidence');
  const unsampled = judge([at(1)]);
  assert.deepEqual([unsampled.ok, unsampled.unknowns], [false, ['no listing was taken in the last day']]);
});

test('a target left out is still enforced, and the line shows the threshold in force', () => {
  const omitted = judge([at(1, 'completed', 30000)], { appMs: 2000, gitMs: 1000, pressure: 4, swapInsPerSec: 1000 });
  assert.equal(omitted.targets.listMs, 30000);
  assert.deepEqual(omitted.misses, ['completed listings took 30000 ms at p95, not under 30000 ms']);
  const tight = judge([at(1, 'completed', 6000)], { listMs: 5000, appMs: 100 });
  assert.deepEqual(tight.misses, ['completed listings took 6000 ms at p95, not under 5000 ms']);
  assert.match(render(tight), /target under 100 ms; greeting or workflow list[^]*app lists {4}6000 ms {2}\(p95 of completed listings; target under 5000 ms; one every 10 min\)/);
});

test('the listing probe judges by the frames: completed at the limit, an open timeout, a drop after hello, a socket that never opened', async () => {
  const hello = { type: 'server_hello' };
  const lists = [{ type: 'workspace_list', workspaces: [] }, { type: 'general_chat_sessions_list', sessions: [] }];
  const probe = (frames, { opens = true, takes = 0 } = {}) => {
    let t = 0;
    const d = { exchange: async (_m, o) => { if (opens) o.beforeSend(); t += takes; return frames.filter(o.keep); } };
    return realProbes(d, { clock: () => t }).listing();
  };
  assert.deepEqual(await probe([hello, ...lists], { takes: 30000 }), { list: 'completed', ms: 30000 });
  assert.deepEqual(await probe([]), { list: 'timed_out' });
  assert.deepEqual(await probe([hello], { opens: false }), { list: 'timed_out' });
  assert.deepEqual(await probe([hello, { type: 'socket_error', message: 'the app closed the socket' }]), { list: 'unavailable' });
  assert.deepEqual(await probe([], { opens: false }), { list: 'unavailable' });
});

test('the listing probe counts only whole, usable lists as completed; a refusal or a broken list is unavailable, not a timeout', async () => {
  const probe = (frames) => realProbes({ exchange: async (_m, o) => { o.beforeSend(); return frames.filter(o.keep); } }).listing();
  const ws = (over) => ({ type: 'workspace_list', workspaces: [], ...over });
  const chats = { type: 'general_chat_sessions_list', sessions: [] };
  assert.equal((await probe([ws(), chats])).list, 'completed', 'empty lists are legitimate');
  for (const [why, bad] of [['missing', { workspaces: undefined }], ['null', { workspaces: null }], ['malformed member', { workspaces: [1] }],
    ['explicit failure', { ok: false }], ['error text', { error: 'boom' }], ['partial', { partial: true }], ['paginated', { has_more: true }], ['next page', { next_cursor: 'x' }]]) {
    assert.deepEqual(await probe([ws(bad), chats]), { list: 'unavailable' }, why);
  }
  assert.deepEqual(await probe([{ type: 'error', message: 'unknown variant list_workspaces' }]), { list: 'unavailable' });
  assert.deepEqual(await probe([{ type: 'error', request_id: 'someone-else', message: 'not ours' }]), { list: 'timed_out' });
});

test('the listing probe over a real socket: no port is unavailable, and an app that connects but never lists has timed out', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'resp-list-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const d = { exchange: (m, o) => exchange(home, m, { ...o, waitMs: 200 }) };
  assert.deepEqual(await realProbes(d).listing(), { list: 'unavailable' });
  const app = await startFakeApp(home, { reply: (m) => (/^list_/.test(m.type) ? [] : null) });
  t.after(() => app.close());
  assert.deepEqual(await realProbes(d).listing(), { list: 'timed_out' });
});

// status(read) over a fake app: reply(messages) gives the frames the app sends back, which pass through the probe's own
// keep and done as a real socket's would.
async function listedStatus(reply) {
  const exchange = async (messages, o) => {
    o.beforeSend?.();
    const got = [];
    for (const f of [{ type: 'server_hello' }, ...(messages.length ? reply(messages) : [])]) {
      if (!o.keep(f)) continue;
      got.push(f);
      if (o.done(f, got)) break;
    }
    return got;
  };
  return status({ ...fresh(), exchange }, true);
}
const SID = 'a0000000-0000-4000-8000-000000000001';
const wsList = (over = {}) => ({ type: 'workspace_list', workspaces: [{ id: 'w1', session: { sessionId: SID, isRunning: true } }], ...over });
const chatList = (over = {}) => ({ type: 'general_chat_sessions_list', sessions: [{ id: 'b0000000-0000-4000-8000-000000000002', isRunning: true }], ...over });
const answered = (ws, chats) => ([a, b]) => [wsList({ request_id: a.request_id, ...ws }), chatList({ request_id: b.request_id, ...chats })];

test('status: each list must answer its own request once; a swapped, repeated or failed answer is unavailable', async () => {
  const outcome = async (reply) => { const v = await listedStatus(reply); return [v.reading.list, v.unknowns.some((u) => /unavailable/.test(u))]; };
  assert.deepEqual(await outcome(answered()), ['completed', false]);
  assert.deepEqual(await outcome(([a, b]) => [wsList(), chatList()]), ['completed', false], 'an app that sends no ids');
  assert.deepEqual(await outcome(([a, b]) => [wsList({ request_id: 'another-request', ok: false }), wsList({ request_id: a.request_id }), chatList({ request_id: b.request_id })]), ['completed', false], 'another request is ignored');
  assert.deepEqual(await outcome(([a]) => [wsList({ request_id: a.request_id }), chatList({ request_id: a.request_id })]), ['unavailable', true], 'both under the workspace id');
  assert.deepEqual(await outcome(([a, b]) => [wsList({ request_id: b.request_id }), chatList({ request_id: a.request_id })]), ['unavailable', true], 'swapped ids');
  assert.deepEqual(await outcome(([a, b]) => [wsList({ request_id: a.request_id }), wsList({ request_id: a.request_id, ok: false }), chatList({ request_id: b.request_id })]), ['unavailable', true], 'a second, failed answer');
  assert.deepEqual(await outcome(([a, b]) => [wsList(), wsList({ ok: false }), chatList()]), ['unavailable', true], 'a failed unnumbered answer');
  const bad = { type: 'general_chat_sessions_list', sessions: [{ title: 'no id', isRunning: true }] };
  for (const [why, reply] of [
    ['numbered, then a failed one with no id', ([a, b]) => [wsList({ request_id: a.request_id }), wsList({ ok: false }), chatList({ request_id: b.request_id })]],
    ['a failed one with no id, then numbered', ([a, b]) => [wsList({ ok: false }), wsList({ request_id: a.request_id }), chatList({ request_id: b.request_id })]],
    ['two usable numbered answers', ([a, b]) => [wsList({ request_id: a.request_id }), wsList({ request_id: a.request_id }), chatList({ request_id: b.request_id })]],
    ['two chat lists with no id, the second invalid', () => [chatList(), bad, wsList()]],
    ['two chat lists with no id, the first invalid', () => [bad, chatList(), wsList()]],
    ['two usable chat lists with no id', () => [chatList(), chatList(), wsList()]],
  ]) assert.deepEqual(await outcome(reply), ['unavailable', true], why);
});

test('status: every live session in the lists must be one Shepherd can name, while empty lists and sessionless workspaces still count', async () => {
  const outcome = async (ws, chats) => (await listedStatus(answered(ws, chats))).reading.list;
  assert.equal(await outcome({ workspaces: [] }, { sessions: [] }), 'completed');
  assert.equal(await outcome({ workspaces: [{ id: 'w2', session: null }] }, { sessions: [] }), 'completed', 'an explicitly sessionless workspace');
  assert.equal(await outcome({ workspaces: [{ id: 'w3', archivedAt: '2026-12-01', session: { sessionId: 'not a session id' } }] }, {}), 'completed', 'archived rows are not judged');
  assert.equal(await outcome({}, { sessions: [{ title: 'running, no id', isRunning: true }] }), 'unavailable', 'a running chat with no usable id');
  assert.equal(await outcome({ workspaces: [{ id: 'w4', session: { sessionId: 'not a session id', isRunning: true } }] }, {}), 'unavailable', 'a workspace with an invalid session id');
  assert.equal(await outcome({ workspaces: [{ id: 'w5' }] }, {}), 'unavailable', 'a workspace whose session was left out');
  const v = await listedStatus(answered({}, { sessions: [{ isRunning: true }] }));
  assert.equal(v.ok, false);
  assert.match(render(v), /^responsiveness: (NOT KNOWN|OVER TARGET)[^]*not known: 1 of 1 listing(s)? were unavailable/);
});
