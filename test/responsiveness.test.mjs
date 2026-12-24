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
  assert.deepEqual(r, { at: 1e12, load1: 12.3, cores: 18, swapPct: 40, pressure: 1, swapIns: 1000, swapInsPerSec: null, gitMs: [20, 20], appMs: null });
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
  const calm = Array.from({ length: 20 }, (_, i) => ({ at: i, load1: 5, swapPct: 50, pressure: 1, swapInsPerSec: 0, gitMs: [i === 19 ? 60000 : 30], appMs: 100 }));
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
  const calm = Array.from({ length: 20 }, (_, i) => ({ at: i, load1: 40, swapPct: 97, pressure: 1, swapInsPerSec: 0, gitMs: [30], appMs: 10 }));
  assert.equal(judge(calm).ok, true);
});

test('a listing is timed beside the hello: every ten minutes in the watch, always on read, judged against the send wait', async () => {
  const d = fresh(1e12);
  let lists = 0;
  const p = probes({ appMs: async () => 6, listMs: async () => { lists += 1; return 30004; } });
  assert.equal((await sample(d, p)).listMs, 30004);
  d.now = () => 1e12 + 60000;
  assert.equal('listMs' in await sample(d, p), false, 'not on the next pass');
  d.now = () => 1e12 + LIST_EVERY_MS;
  await sample(d, p);
  const v = await status(d, true, p);
  assert.equal(lists, 3, 'read always lists');
  assert.equal(v.appP95Ms, 6);
  assert.equal(v.listP95Ms, 30004);
  assert.equal(v.ok, false);
  assert.deepEqual(v.misses, ['3 of 3 listings did not finish within 30000 ms']);
  const text = render(v);
  assert.match(text, /app answers {2}6 ms {2}\(target under 2000 ms; a hello, not a listing\)/);
  assert.match(text, /app lists {4}over 30000 ms, not finished {2}\(target under 30000 ms, the wait a send allows; one listing every 10 min\)/);

  const late = judge([{ at: 1, listMs: 30004 }, { at: 2, listMs: 30002 }, { at: 3, listMs: 900 }]);
  assert.equal(late.listsLate, 2);
  assert.deepEqual(late.misses, ['2 of 3 listings did not finish within 30000 ms']);
});

test('the listing probe records a listing that ran out of time on an open socket, and nothing when the app is not serving', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'resp-list-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const d = { exchange: (m, o) => exchange(home, m, { ...o, waitMs: 200 }) };
  assert.equal(await realProbes(d).listMs(), null);
  const app = await startFakeApp(home, { reply: (m) => (/^list_/.test(m.type) ? [] : null) });
  t.after(() => app.close());
  assert.ok(await realProbes(d).listMs() >= 200);
});
