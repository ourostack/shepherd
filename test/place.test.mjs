// shepherd place: each branch of the answer (cloud, mini, a live laptop as fallback), the cloud 403 windows, whether the laptop answers, and the report.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LIMITS, blockCloud, clearCloud, cloudState, decide, laptopBeat, laptopState, place, placeConfigFile, renderPlace, report } from '../src/place.mjs';
import { fakeHistoryDeps } from './fake-history.mjs';
import { historyFile } from '../src/index.mjs';

const NOW = 1e12;
const tmp = (n) => fs.mkdtempSync(path.join(os.tmpdir(), n));
const fresh = () => ({ state: tmp('place-'), now: () => NOW });
const beat = (over = {}) => ({ at: new Date(NOW - 60000).toISOString(), interval_sec: 600, hub: { connected: true }, ...over });
// Everything a heartbeat may say about how loaded the laptop is. None of it is read.
const swamped = { healthy: false, disk: { free_gb: 1 }, admission: { at: new Date(NOW).toISOString(), hold: true, why: ['memory pressure 4'], pressure: 4, swapout_per_s: 9000, load5: 999, cores: 1 } };
const alive = laptopState(beat(), NOW);
const silent = laptopState(null, NOW);
const open = { blocked: false };
const blocked = { blocked: true, minutesLeft: 30 };

test('a lane that needs nothing local goes to the cloud, and one that needs mini-only state goes to the mini', () => {
  assert.deepEqual(decide({ laptop: alive, cloud: open }), { place: 'cloud', why: 'it needs nothing local, and cloud is the default' });
  assert.deepEqual(decide({ miniOnly: true, local: true, laptop: alive, cloud: open }), { place: 'mini', why: 'it needs state only the mini has' });
});

test('a local lane goes to the mini, where its work belongs, with a live laptop named as the fallback', () => {
  const r = decide({ local: true, laptop: alive, cloud: open });
  assert.equal(r.place, 'mini');
  assert.equal(r.fallback, 'laptop');
  assert.match(r.why, /^it needs local tools; the mini is answering; if it cannot start there, the laptop is alive \(laptop heartbeat 1 min old\)$/);
  assert.deepEqual(decide({ local: true, laptop: silent, cloud: open }), { place: 'mini', why: 'it needs local tools; the mini is answering' });
});

test('while cloud is blocked by a 403, a lane that could go there goes to the mini', () => {
  const r = decide({ laptop: silent, cloud: blocked });
  assert.deepEqual(r, { place: 'mini', why: 'cloud is blocked for 30 more min (403); the mini is answering' });
});

test('the laptop is alive from a fresh heartbeat with a connected hub; no pressure, swap, load, disk or health reading changes that', () => {
  assert.deepEqual(laptopState(beat(swamped), NOW), { alive: true, why: 'laptop heartbeat 1 min old', ageMin: 1 });
  assert.equal(laptopState(null, NOW).why, 'no laptop heartbeat');
  assert.equal(laptopState(beat({ at: 'never' }), NOW).why, 'the laptop heartbeat has no time');
  const stale = laptopState(beat({ at: new Date(NOW - (2 * 600 + 1) * 1000).toISOString() }), NOW);
  assert.deepEqual([stale.alive, stale.why], [false, 'the laptop heartbeat is 20 min old']);
  assert.equal(laptopState(beat({ interval_sec: 60, at: new Date(NOW - 3 * 60000).toISOString() }), NOW).alive, false, 'stale is judged against its own interval');
  assert.equal(laptopState(beat({ error: 'gh failed' }), NOW).why, 'the laptop heartbeat collection failed: gh failed');
  assert.equal(laptopState(beat({ hub: { connected: false } }), NOW).why, 'the laptop is up but its hub is not connected');
  assert.deepEqual(Object.keys(LIMITS).sort(), ['blockMinutes', 'defaultIntervalSec', 'staleIntervals']);
});

test('cloud 403 windows are per repository or global, expire, and clear', () => {
  const d = fresh();
  blockCloud(d, { repo: 'o/a', minutes: 30 });
  assert.deepEqual([cloudState(d, 'o/a').blocked, cloudState(d, 'o/b').blocked], [true, false]);
  assert.equal(cloudState(d, 'o/a').minutesLeft, 30);
  blockCloud(d, { minutes: 10 });
  assert.equal(cloudState(d, 'o/b').blocked, true);
  assert.equal(cloudState({ ...d, now: () => NOW + 11 * 60000 }, 'o/b').blocked, false, 'the window ends');
  clearCloud(d, { repo: 'o/a' });
  assert.equal(cloudState(d, 'o/a').blocked, true, 'the global window still holds');
  clearCloud(d);
  assert.equal(cloudState(d, 'o/a').blocked, false);
});

test('place reads only the laptop heartbeat, answers, renders and keeps a one-line record', async () => {
  const d = fresh();
  const r = await place(d, { repo: 'o/a', local: true }, { laptop: async () => beat(swamped), stress: async () => { throw new Error('a memory reading was taken'); } });
  assert.deepEqual([r.place, r.fallback, r.laptop.alive], ['mini', 'laptop', true]);
  assert.equal(r.mini, undefined);
  assert.equal(r.start.route, 'hub');
  assert.match(r.start.command, /session laptop open/);
  assert.match(renderPlace(r), /^mini: it needs local tools; the mini is answering; if it cannot start there, the laptop is alive/);
  assert.match(renderPlace(r), /laptop: alive \(laptop heartbeat 1 min old\); cloud: open\n  laptop start: /);
  const cloud = await place(d, { repo: 'o/a' }, { laptop: async () => beat() });
  assert.deepEqual([cloud.place, cloud.fallback, cloud.start], ['cloud', undefined, undefined]);
  const log = fs.readFileSync(path.join(d.state, 'place-log.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(log.map((l) => [l.place, l.repo]), [['mini', 'o/a'], ['cloud', 'o/a']]);
});

test('report counts lanes by where they ran and coordinator, and splits the local ones by what they touched', async () => {
  const home = tmp('place-report-');
  const call = (cmd) => `${JSON.stringify({ type: 'tool.execution_start', data: { arguments: { command: cmd } } })}\n`;
  const write = (id, text) => { fs.mkdirSync(path.join(home, 'session-state', id), { recursive: true }); fs.writeFileSync(historyFile(home, id), text); };
  write('a', call('launchctl list'));
  write('b', call('npm test'));
  const lanes = [
    { id: 'a', loc: 'local', env: null, coord: 'one' },
    { id: 'b', loc: 'local', env: null, coord: 'one' },
    { id: 'c', loc: 'local', env: null, coord: 'one' },
    { id: 'd', loc: '{"kind":"remote"}', env: 'managed-sandbox', coord: 'two' },
    { id: 'e', loc: '{"kind":"remote"}', env: 'ssh', coord: 'two' },
  ];
  const d = { ...fakeHistoryDeps(home, { sql: async () => lanes }), state: tmp('place-state-') };
  const r = await report(d, { days: 7 });
  assert.deepEqual([r.lanes, r.cloud, r.mini, r.remote, r.neededLocal, r.couldCloud, r.noHistory], [5, 1, 3, 1, 1, 1, 1]);
  assert.deepEqual(r.byCoordinator.map((c) => [c.coordinator, c.cloud, c.mini, c.remote]), [['one', 0, 3, 0], ['two', 1, 0, 1]]);
});

test('the laptop config is read from ~/.config/shepherd (or SHEPHERD_PLACE_CONFIG), then from the state folder', async () => {
  const dir = tmp('place-cfg-');
  const gh = path.join(dir, 'gh');
  fs.writeFileSync(gh, '#!/bin/sh\necho \'{"interval_sec":600}\'\n', { mode: 0o755 });
  assert.equal(placeConfigFile({}, '/h'), path.join('/h', '.config', 'shepherd', 'place.json'));
  const cfg = path.join(dir, 'place.json');
  assert.equal(placeConfigFile({ SHEPHERD_PLACE_CONFIG: cfg }, '/h'), cfg);
  const d = { state: dir };
  const saved = process.env.SHEPHERD_PLACE_CONFIG;
  try {
    process.env.SHEPHERD_PLACE_CONFIG = cfg;
    assert.equal(await laptopBeat(d), null, 'no config anywhere: no laptop');
    fs.writeFileSync(path.join(dir, 'place.json'), JSON.stringify({ laptop: { gist: 'g', gh } }));
    assert.deepEqual(await laptopBeat(d), { interval_sec: 600 }, 'the state folder copy still works');
    fs.writeFileSync(cfg, JSON.stringify({ laptop: { gist: 'g', gh: '/nonexistent' } }));
    assert.equal(await laptopBeat(d), null, 'the config file wins over the state folder copy');
  } finally {
    if (saved === undefined) delete process.env.SHEPHERD_PLACE_CONFIG; else process.env.SHEPHERD_PLACE_CONFIG = saved;
  }
});

test('place degrades cleanly with no laptop heartbeat and unreadable state files', async () => {
  const d = fresh();
  fs.writeFileSync(path.join(d.state, 'cloud-blocks.json'), '{}\n');
  fs.writeFileSync(path.join(d.state, 'place.json'), 'null\n');
  const probes = { laptop: async () => null };
  const cloudAnswer = await place(d, { repo: 'example/project' }, probes);
  assert.equal(cloudAnswer.place, 'cloud');
  assert.match(renderPlace(cloudAnswer), /laptop: not answering \(no laptop heartbeat\)/);
  const localAnswer = await place(d, { repo: 'example/project', local: true }, probes);
  assert.deepEqual([localAnswer.place, localAnswer.fallback, localAnswer.start], ['mini', undefined, undefined]);
});
