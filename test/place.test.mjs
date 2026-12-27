// shepherd place: recommendations from synthetic responsiveness records and laptop heartbeats.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { blockCloud, clearCloud, cloudStartCalls, cloudState, decide, judgeStart, laptopBeat, laptopState, liveProbes, nextReset, place, placeConfigFile, renderPlace, report } from '../src/place.mjs';
import { stateDir } from '../src/sessions.mjs';
import { fakeHistoryDeps } from './fake-history.mjs';
import { historyFile } from '../src/index.mjs';

const NOW = 1e12;
const GiB = 1024 ** 3;
const lowBytes = 553708 * 1024;
const ago = (min) => new Date(NOW - min * 60000).toISOString();
const tmp = (n) => fs.mkdtempSync(path.join(os.tmpdir(), n));
const fresh = () => ({ state: tmp('place-'), now: () => NOW });
const beat = (over = {}) => ({ at: ago(1), interval_sec: 600, hub: { connected: true }, healthy: true, disk: { free_bytes: 256 * GiB, free_gb: 275 }, ...over });
const reading = (over = {}) => ({ at: NOW, load1: 4, cores: 18, pressure: 1, swapPct: 96, swapInsPerSec: 0, ...over });
const listed = (over = {}) => reading({ list: 'completed', listMs: 30, ...over });
const record = (d, ...rows) => fs.writeFileSync(path.join(d.state, 'responsiveness.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
const probes = (d, laptop = null, freeBytes = 20 * GiB) => ({ ...liveProbes(d, () => freeBytes), laptop: async () => laptop });
const alive = laptopState(beat(), NOW);
const silent = laptopState(null, NOW);
const open = { blocked: false };
const blocked = { blocked: true, minutesLeft: 30 };

test('cloud first, then only eligible hosts, with no laptop option for mini-only work', () => {
  const mini = { open: true, why: 'within limits' };
  assert.equal(decide({ cloud: open, laptop: alive, mini }).place, 'cloud');
  assert.equal(decide({ cloud: blocked, laptop: silent, mini }).place, 'mini');
  assert.equal(decide({ cloud: blocked, laptop: alive }).place, 'laptop');
  assert.equal(decide({ cloud: open, local: true, laptop: alive, mini }).fallback, 'laptop');
  assert.equal(decide({ cloud: open, local: true, laptop: { alive: true } }).place, 'wait');
  assert.equal(decide({ cloud: open, local: true, mini: { open: 'false' } }).place, 'wait');
  assert.equal(decide({ cloud: open, miniOnly: true, laptop: alive }).place, 'wait');
  assert.equal(decide({ cloud: open, miniOnly: true, laptop: alive, mini }).fallback, undefined);
});

test('the laptop needs an affirmative, fresh health report and disk space, not just a live hub', () => {
  assert.deepEqual([alive.alive, alive.eligible], [true, true]);
  assert.equal(laptopState(beat({ disk: { free_gb: 275 } }), NOW).eligible, true);
  for (const over of [
    { healthy: false }, { healthy: undefined }, { healthy: 'true' }, { disk: undefined }, { disk: { free_gb: '275' } },
    { disk: { free_bytes: 13 * GiB, free_gb: 275 } }, { disk: { free_bytes: null, free_gb: 275 } },
    { disk: { free_gb: 21 } }, { disk: { free_bytes: -1 } },
  ]) {
    const r = laptopState(beat(over), NOW);
    assert.deepEqual([r.alive, r.eligible], [true, false], JSON.stringify(over));
  }
  for (const bad of [
    null, beat({ at: 'never' }), beat({ at: ago(-1) }), beat({ at: ago(21) }),
    beat({ interval_sec: 60, at: ago(3) }), beat({ interval_sec: -1 }), beat({ error: 'private details' }),
    beat({ hub: { connected: false } }), beat({ hub: {} }), beat({ hub: undefined }), beat({ hub: { connected: true, error: 'private details' } }),
  ]) {
    const r = laptopState(bad, NOW);
    assert.deepEqual([r.alive, r.eligible], [false, false], JSON.stringify(bad));
    assert.doesNotMatch(JSON.stringify(r), /private details/);
  }
});

test('a fresh heartbeat cannot override stale, incomplete or adverse capacity or listing evidence', () => {
  const capacity = { at: ago(1), hold: false, pressure: 1, swapout_per_s: 0, load1: 2, load5: 2, cores: 12 };
  assert.equal(laptopState(beat({ admission: capacity }), NOW).eligible, true);
  for (const over of [
    { exit: 75 }, { healthy: false },
    { at: ago(3) }, { at: ago(-1) }, { at: undefined }, { hold: true, why: ['private details'] }, { hold: 'false' }, { error: 'private details' },
    { pressure: 2 }, { load5: 25 }, { cores: null }, { swapout_per_s: 101 }, { swapout_per_s: null }, { swapInsPerSec: 1000 },
    { load1: undefined, load5: 18, swapInsPerSec: 200 },
  ]) {
    const r = laptopState(beat({ admission: { ...capacity, ...over } }), NOW);
    assert.deepEqual([r.alive, r.eligible], [true, false], JSON.stringify(over));
    assert.doesNotMatch(JSON.stringify(r), /private details/);
  }
  for (const over of [{ list: 'unavailable' }, { list: 'completed' }, { ...capacity, pressure: 4 }, { admit: { ...capacity, ok: false } }]) {
    assert.equal(laptopState(beat(over), NOW).eligible, false, JSON.stringify(over));
  }
});

test('a connected laptop needs a current disk reading for both primary and fallback placement', async () => {
  const d = fresh();
  record(d, listed());
  const ask = (disk, miniFree) => place(d, { local: true }, probes(d, beat({ disk }), miniFree));
  for (const disk of [
    { free_bytes: lowBytes, free_gb: 275 }, { free_gb: 0 }, undefined,
    { free_bytes: 32 * GiB, error: 'private details' },
    ...[ago(21), ago(-1), 'invalid'].map((at) => ({ at, free_bytes: 32 * GiB })),
  ]) {
    const here = await ask(disk, 20 * GiB);
    assert.deepEqual([here.place, here.fallback, here.start], ['mini', undefined, undefined]);
    assert.match(renderPlace(here), /laptop unavailable: .*disk/);
    if (disk?.free_gb === 0) assert.match(here.laptop.why, /less than 20 GiB/);
    const wait = await ask(disk, lowBytes);
    assert.deepEqual([wait.place, wait.reason, wait.start, wait.laptop.alive, wait.laptop.eligible],
      ['wait', 'no-eligible-host', undefined, true, false]);
    assert.doesNotMatch(JSON.stringify(wait), /private details/);
  }
  const disconnected = beat({ hub: { connected: false }, disk: { free_bytes: lowBytes } });
  const offline = await place(d, { local: true }, probes(d, disconnected));
  assert.deepEqual([offline.laptop.alive, offline.laptop.eligible, offline.fallback, offline.start], [false, false, undefined, undefined]);
  assert.match(renderPlace(offline), /laptop unavailable: .*hub.*disk/);
  const recovered = { at: ago(10), free_bytes: 20 * GiB };
  assert.equal((await ask(recovered, lowBytes)).place, 'laptop');
  assert.equal((await ask(recovered, 20 * GiB)).fallback, 'laptop');
});

test('the mini needs current load, normal pressure, low swap activity and disk space; swap fullness alone is harmless', async () => {
  const d = fresh();
  const ask = (disk) => place(d, { local: true }, probes(d, null, disk));
  for (const [over, why] of [
    [{ load1: 76 }, /load/], [{ pressure: 2 }, /pressure/], [{ pressure: 4 }, /pressure/],
    [{ swapInsPerSec: 1000 }, /swap/], [{ load1: 27, swapInsPerSec: 200 }, /swap/],
    [{ at: NOW - 120001 }, /stale/], [{ at: NOW + 1 }, /invalid|future/],
    [{ load1: null }, /load/], [{ load1: -1 }, /load/], [{ cores: 0 }, /core/], [{ cores: 1.5 }, /core/],
    [{ pressure: '1' }, /pressure/], [{ pressure: 0 }, /pressure/], [{ swapInsPerSec: null }, /swap/], [{ swapInsPerSec: -1 }, /swap/],
  ]) {
    record(d, listed(over));
    const r = await ask();
    assert.equal(r.place, 'wait', JSON.stringify(over));
    assert.match(r.why, why);
  }
  record(d, listed({ swapPct: 99, swapInsPerSec: 200 }));
  assert.equal((await ask()).place, 'mini');
  for (const disk of [20 * GiB - 1, 13 * GiB, null, NaN, '99999999999']) {
    const r = await ask(disk);
    assert.equal(r.place, 'wait');
    assert.match(r.why, /disk/);
  }
  const failed = await place(d, { miniOnly: true }, liveProbes(d, () => { throw new Error('private details'); }));
  assert.equal(failed.place, 'wait');
  assert.match(failed.why, /disk/);
  assert.doesNotMatch(JSON.stringify(failed), /private details/);
});

test('a failed app hello rules out the mini despite a recent good listing, until the app answers again', async () => {
  const d = fresh();
  const earlier = listed({ at: NOW - 60000, appMs: 50 });
  const ask = (laptop) => place(d, { local: true }, probes(d, laptop));
  for (const appMs of [null, -1, '1']) {
    record(d, earlier, reading({ appMs }));
    const r = await ask();
    assert.equal(r.place, 'wait');
    assert.match(r.why, /app/);
    assert.equal((await ask(beat())).place, 'laptop');
  }
  record(d, earlier, reading({ at: NOW - 1000, appMs: null }), reading({ appMs: 2500 }));
  assert.equal((await ask()).place, 'mini');
});

test('the latest sampled listing survives intervening readings and recovers on the next good listing', async () => {
  const d = fresh();
  const ask = () => place(d, { local: true }, probes(d));
  const earlier = listed({ at: NOW - 10 * 60000 });
  record(d, earlier, reading());
  assert.equal((await ask()).place, 'mini');
  for (const list of [
    { list: 'timed_out' }, { list: 'unavailable' }, { list: 'completed' }, { list: 'completed', listMs: -1 },
    { list: 'completed', listMs: 30000 }, { list: 'unknown' },
  ]) {
    record(d, earlier, reading({ at: NOW - 60000, ...list }), reading());
    const r = await ask();
    assert.equal(r.place, 'wait');
    assert.match(r.why, /listing/);
  }
  record(d, reading({ at: NOW - 60000, list: 'unavailable' }), listed());
  assert.equal((await ask()).place, 'mini');
  record(d, listed({ at: NOW - 13 * 60000 }), reading());
  assert.equal((await ask()).place, 'wait');
  record(d, reading());
  assert.equal((await ask()).place, 'wait');
});

test('a late write cannot conceal a newer failure, and an invalid timestamp is not evidence of health', async () => {
  const d = fresh();
  const ask = () => place(d, { local: true }, probes(d));
  record(d, reading({ list: 'unavailable' }), listed({ at: NOW - 60000 }));
  assert.equal((await ask()).place, 'wait');
  record(d, listed(), reading({ at: 'invalid', pressure: 4 }));
  assert.equal((await ask()).place, 'wait');
  record(d, listed({ at: NOW + 1000 }), reading());
  assert.equal((await ask()).place, 'wait');
  record(d, listed({ at: String(NOW) }), reading());
  assert.equal((await ask()).place, 'wait');
});

test('a malformed row cannot let a late write replace a newer listing or capacity failure', async () => {
  const d = fresh();
  const ask = () => place(d, { local: true }, probes(d));
  const delayed = listed({ at: NOW - 60000 });
  const failed = reading({ at: NOW - 30000, list: 'unavailable' });
  record(d, failed, { at: 'bad' }, delayed);
  assert.equal((await ask()).place, 'wait');
  record(d, failed, { at: 'bad' }, delayed, reading());
  assert.equal((await ask()).place, 'wait');
  record(d, failed, { at: 'bad' }, delayed, listed());
  assert.equal((await ask()).place, 'mini');
  record(d, reading({ pressure: 2 }));
  fs.appendFileSync(path.join(d.state, 'responsiveness.jsonl'), `{\n${JSON.stringify(delayed)}\n`);
  assert.equal((await ask()).place, 'wait');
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

test('open cloud skips both hosts; recorded blocks route to a healthy host or wait', async () => {
  const d = fresh();
  blockCloud(d, { repo: 'o/a', minutes: 30 });
  let checks = 0;
  const skipped = () => { checks++; };
  const cloud = await place(d, { repo: 'o/b' }, { mini: skipped, laptop: skipped });
  assert.equal(cloud.place, 'cloud');
  assert.equal(checks, 0);
  const opts = { repo: 'o/a' };
  const local = await place(d, opts, { mini: async () => ({ open: true, why: 'within limits', extra: 'private details' }), laptop: async () => null });
  assert.equal(local.place, 'mini');
  assert.doesNotMatch(JSON.stringify(local), /private details/);
  const elsewhere = await place(d, opts, probes(d, beat()));
  assert.equal(elsewhere.place, 'laptop');
  assert.match(elsewhere.why, /blocked.*30/);
  const wait = await place(d, opts, probes(d, beat({ error: 'private details' })));
  assert.deepEqual([wait.place, wait.reason, wait.start, wait.fallback], ['wait', 'no-eligible-host', undefined, undefined]);
  assert.match(wait.why, /blocked.*mini.*laptop/);
  const log = fs.readFileSync(path.join(d.state, 'place-log.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(log.map((l) => [l.place, l.repo]), [['cloud', 'o/b'], ['mini', 'o/a'], ['laptop', 'o/a'], ['wait', 'o/a']]);
  assert.equal(log.at(-1).reason, 'no-eligible-host');
  assert.doesNotMatch(JSON.stringify({ wait, log }) + renderPlace(wait), /private details|laptop start/);
});

test('a block that expires or clears during host checks sends cloud-capable work to the cloud', async () => {
  const d = fresh();
  blockCloud(d, { minutes: 1 });
  d.now = () => NOW + 50000;
  const expired = await place(d, {}, { laptop: async () => { d.now = () => NOW + 70000; return null; } });
  assert.deepEqual([expired.place, expired.cloud.blocked], ['cloud', false]);
  blockCloud(d, { repo: 'o/a' });
  const cleared = await place(d, { repo: 'o/a' }, {
    laptop: async () => beat(),
    mini: () => { clearCloud(d, { repo: 'o/a' }); return { open: true, why: 'within limits' }; },
  });
  assert.deepEqual([cleared.place, cleared.cloud.blocked, cleared.start, cleared.fallback], ['cloud', false, undefined, undefined]);
});

test('only an eligible laptop gets a start route, as the recommendation or fallback', async () => {
  const d = fresh();
  record(d, listed());
  const ask = (laptop, disk) => place(d, { local: true }, probes(d, laptop, disk));
  const mini = await ask(beat());
  assert.deepEqual([mini.place, mini.fallback, mini.start.route], ['mini', 'laptop', 'hub']);
  const laptop = await ask(beat(), 13 * GiB);
  assert.deepEqual([laptop.place, laptop.fallback, laptop.start.route], ['laptop', undefined, 'hub']);
  assert.match(renderPlace(laptop), /laptop start: .*session laptop open/);
  const low = beat({ disk: { free_bytes: 11 * GiB } });
  const here = await ask(low);
  assert.deepEqual([here.place, here.fallback, here.start], ['mini', undefined, undefined]);
  const wait = await ask(low, 13 * GiB);
  assert.deepEqual([wait.place, wait.start, wait.laptop.alive, wait.laptop.eligible], ['wait', undefined, true, false]);
  assert.match(renderPlace(wait), /disk/);
  assert.doesNotMatch(renderPlace(wait), /laptop start/);
  record(d, reading({ load1: 76, pressure: 2, list: 'unavailable' }));
  assert.equal((await ask(beat())).place, 'laptop');
  assert.equal((await ask(low)).place, 'wait');
});

test('a checkout folder that is gone is named as the reason, not the health watch', async (t) => {
  const d = fresh();
  record(d, listed());
  t.mock.method(process, 'cwd', () => { throw new Error('ENOENT: uv_cwd'); });
  const { mini } = await place(d, { miniOnly: true }, liveProbes(d, () => 256 * GiB));
  assert.deepEqual(mini, { open: false, why: 'free disk space on the working volume is unknown' });
});

test('mini-only skips the laptop even when the mini cannot take the lane', async () => {
  const d = fresh();
  let checks = 0;
  const ask = () => place(d, { miniOnly: true }, { ...probes(d), laptop: async () => { checks++; return beat(); } });
  for (const [load1, expected] of [[76, 'wait'], [3, 'mini']]) {
    record(d, listed({ load1 }));
    const r = await ask();
    assert.deepEqual([r.place, r.start, r.fallback], [expected, undefined, undefined]);
    assert.doesNotMatch(renderPlace(r), /laptop/);
  }
  assert.equal(checks, 0);
});

test('place and wakes status see a nearly full checkout even when the state volume has room', () => {
  const home = tmp('place-volumes-');
  const d = { state: stateDir(home) };
  fs.mkdirSync(d.state, { recursive: true });
  record(d, listed());
  const gh = path.join(home, 'gh');
  fs.writeFileSync(gh, '#!/bin/sh\necho checked >> "$HOME/checks"\necho "$BEAT"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(d.state, 'place.json'), JSON.stringify({ laptop: { gist: 'test', gh } }));
  const wakes = path.join(home, 'wakes.json');
  fs.writeFileSync(wakes, JSON.stringify({ enabled: true, runners: [] }));
  const bin = path.resolve(import.meta.dirname, '../bin/shepherd.mjs');
  let work = lowBytes, state = 30 * GiB, laptop = lowBytes;
  const run = (expectedExit, ...args) => {
    const stub = `import fs from "node:fs"; Date.now = () => ${NOW};
      fs.statfsSync = dir => ({ bavail: (dir === process.cwd() ? ${work} : ${state}) / 1024, bsize: 1024 });`;
    const r = spawnSync(process.execPath, [`--import=data:text/javascript,${encodeURIComponent(stub)}`, bin, ...args], {
      cwd: home, encoding: 'utf8', env: { HOME: home, SHEPHERD_HOME: home, TMPDIR: os.tmpdir(),
        SHEPHERD_WAKES_CONFIG: wakes, BEAT: JSON.stringify(beat({ disk: { free_bytes: laptop } })) },
    });
    assert.equal(r.status, expectedExit, r.stderr + r.stdout);
    return r.stdout;
  };
  const status = JSON.parse(run(0, 'wakes', 'status', '--json')).placement;
  assert.equal(fs.existsSync(path.join(d.state, 'place-log.jsonl')), false);
  const wait = JSON.parse(run(3, 'place', '--local', '--json'));
  assert.deepEqual([wait.place, wait.reason, wait.start, wait.fallback], ['wait', 'no-eligible-host', undefined, undefined]);
  assert.deepEqual(status, { mini: wait.mini, laptop: wait.laptop });
  assert.match(wait.mini.why, /20 GiB.*working volume/);
  const text = run(0, 'wakes', 'status');
  assert.match(text, /mini unavailable: .*20 GiB.*working volume/);
  assert.match(text, /laptop unavailable: .*20 GiB/);
  const checks = () => fs.readFileSync(path.join(home, 'checks'), 'utf8');
  const before = checks();
  run(0, 'wakes', 'poll');
  assert.equal(checks(), before);
  laptop = 20 * GiB;
  assert.equal(JSON.parse(run(0, 'place', '--local', '--json')).place, 'laptop');
  work = 20 * GiB;
  state = lowBytes;
  assert.match(run(0, 'place', '--local'), /20 GiB.*state volume/);
  state = 20 * GiB;
  assert.match(run(0, 'place', '--local'), /^mini: .*fallback: laptop/);
  assert.doesNotMatch(run(0, 'wakes', 'status'), /unavailable|less than/);
});

test('the CLI returns wait and exits 3 in JSON and text, then succeeds after recovery', () => {
  const home = tmp('place-cli-');
  const d = { state: stateDir(home) };
  fs.mkdirSync(d.state, { recursive: true });
  const bin = path.resolve(import.meta.dirname, '../bin/shepherd.mjs');
  const stub = 'import fs from "node:fs"; fs.statfsSync = () => ({ bavail: 5242880, bsize: 4096 });';
  const run = (...args) => spawnSync(process.execPath, [`--import=data:text/javascript,${encodeURIComponent(stub)}`, bin, 'place', '--local', ...args], {
    env: { HOME: home, SHEPHERD_HOME: home, TMPDIR: os.tmpdir() }, encoding: 'utf8',
  });
  record(d, listed({ at: Date.now(), pressure: 2 }));
  const json = run('--json');
  assert.equal(json.status, 3, json.stderr + json.stdout);
  const r = JSON.parse(json.stdout);
  assert.deepEqual([r.place, r.reason, r.start], ['wait', 'no-eligible-host', undefined]);
  assert.match(r.why, /pressure/);
  const text = run();
  assert.equal(text.status, 3, text.stderr + text.stdout);
  assert.match(text.stdout, /^wait: .*pressure/);
  assert.doesNotMatch(text.stdout, /laptop start/);
  record(d, listed({ at: Date.now() }));
  const recovered = run('--json');
  assert.equal(recovered.status, 0, recovered.stderr + recovered.stdout);
  assert.equal(JSON.parse(recovered.stdout).place, 'mini');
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
  assert.match(renderPlace(cloudAnswer), /^cloud:/);
  const localAnswer = await place(d, { repo: 'example/project', local: true }, probes);
  assert.deepEqual([localAnswer.place, localAnswer.fallback, localAnswer.start], ['wait', undefined, undefined]);
  const failed = () => { throw new Error('private details'); };
  const unknown = await place(d, { local: true }, { mini: failed, laptop: failed });
  assert.equal(unknown.place, 'wait');
  assert.doesNotMatch(JSON.stringify(unknown), /private details/);
});

// ---------- cloud starts: a coordinator's create_session call with execution_location "cloud", as the app records it ----------

const MIN = 60000;
const event = (type, data, at) => `${JSON.stringify({ type, data, id: `${type}-${at}`, timestamp: new Date(at).toISOString() })}\n`;
// A coordinator's history: its session.start (with its repository), then each cloud start asked at `asked` and how it ended.
function coordinator(home, id, { repository = 'example/project', starts = [] } = {}) {
  const lines = [event('session.start', { sessionId: id, context: { repository } }, NOW - 120 * MIN)];
  for (const s of starts) {
    lines.push(event('tool.execution_start', { toolCallId: s.call, toolName: 'create_session', arguments: { execution_location: s.where ?? 'cloud', ...(s.project ? { project_id: s.project } : {}), kickoff: { prompt: 'fix it' } } }, s.asked));
    if (s.end) lines.push(event('tool.execution_complete', { toolCallId: s.call, ...s.end.data }, s.end.at));
  }
  fs.mkdirSync(path.join(home, 'session-state', id), { recursive: true });
  fs.writeFileSync(path.join(home, 'session-state', id, 'events.jsonl'), lines.join(''));
}
const failed = (text, at) => ({ at, data: { success: false, error: { code: 'failure', message: text } } });
const answered = (at) => ({ at, data: { success: true, result: { content: "Created session 'lane' (id: c0ffee00-0000-4000-8000-000000000001) in project 'example/project'." } } });
const withHome = (now = NOW) => { const home = tmp('place-home-'); return { state: tmp('place-state-'), copilotHome: home, now: () => now }; };
const healthy = (d) => fs.writeFileSync(path.join(d.state, 'responsiveness.jsonl'), `${JSON.stringify(listed({ at: d.now() }))}\n`);
const ask = (d, opts = {}) => { healthy(d); return place(d, { repo: 'example/project', ...opts }, { ...liveProbes(d, () => 256 * GiB), laptop: async () => null }); };
// The failure's own words never reach the answer, its log or Shepherd's records.
const leaks = (d, r, ...words) => {
  const kept = ['cloud-blocks.json', 'cloud-starts.json', 'place-log.jsonl'].map((f) => { try { return fs.readFileSync(path.join(d.state, f), 'utf8'); } catch { return ''; } }).join('');
  return words.filter((w) => JSON.stringify(r).includes(w) || renderPlace(r).includes(w) || kept.includes(w));
};
// The real shape of a provisioning failure: a 500 from the billing step, which says nothing about spent compute.
const PROVISIONING_500 = "Couldn't provision a GitHub Sandbox for the cloud session: Could not complete the Sandbox billing request: github API request failed (500): sandbox provisioning failed";

test('a failed cloud start is judged by its words: spent compute, another refusal, or only a failure of a named kind', () => {
  const judge = (text) => judgeStart({ at: NOW - 5 * MIN, done: { at: NOW - 4 * MIN, failed: true, text } });
  for (const spent of ['Cloud sandbox usage is blocked: the budget for example has reached its limit', 'included compute usage exhausted for this billing cycle', 'Cloud sandbox usage is blocked once you use up your quota',
    'Cloud sandbox usage is blocked: the budget of 500 included minutes was reached', 'request failed: budget of 500 minutes reached', '429 minutes used: sandbox usage budget exhausted']) {
    assert.deepEqual(judge(spent), { reason: 'spent', at: NOW - 4 * MIN }, spent);
  }
  for (const refused of ['403 Forbidden: cloud sandboxes are not enabled for this repository', '402 Payment Required', 'access denied']) {
    assert.equal(judge(refused).reason, 'refused', `${refused}: a refusal, not spent compute`);
  }
  for (const [text, kind] of [
    [PROVISIONING_500, 'a server error'],
    ['HTTP 503', 'a server error'],
    ['HTTP/1.1 502 while checking the budget', 'a server error'],
    ['status: 500, budget exceeded', 'a server error'],
    ['500 server error', 'a server error'],
    ['HTTP 429', 'a rate or model limit'],
    ['500 included minutes', 'an error Shepherd does not recognise'],
    ['502 Bad Gateway: could not check whether the sandbox usage budget was exceeded', 'a server error'],
    ['connect ECONNRESET', 'a network error'],
    ['premium request quota exceeded', 'a rate or model limit'],
    ['403: secondary rate limit', 'a rate or model limit'],
    ['cancelled by the user', 'a cancellation'],
    ['repository disk quota exceeded', 'an error Shepherd does not recognise'],
    ['billing information unavailable', 'an error Shepherd does not recognise'],
    ['the budget could not be read', 'an error Shepherd does not recognise'],
    ['quota exceeded', 'an error Shepherd does not recognise'],
  ]) assert.deepEqual(judge(text), { reason: 'failed', kind, at: NOW - 4 * MIN }, text);
  assert.equal(judgeStart({ at: NOW - 600 * MIN, done: null }), null, 'a start that never answered is not judged');
  assert.equal(judgeStart({ at: NOW - 5 * MIN, done: { at: NOW, failed: false } }).reason, 'ok');
});

test('a refused cloud start closes cloud for the owner it bills, with nobody recording it, and says why without its words', async () => {
  const d = withHome();
  coordinator(d.copilotHome, 'coord', { starts: [{ call: 'c1', asked: NOW - 6 * MIN, end: failed('403 Forbidden: cloud sandboxes are not enabled for this repository', NOW - 5 * MIN) }] });
  const r = await ask(d);
  assert.equal(r.place, 'mini');
  assert.deepEqual([r.cloud.reason, r.cloud.owner, r.cloud.minutesLeft], ['refused', 'example', 55]);
  assert.equal(r.why, "cloud refused a start for example's repositories at 2001-09-09 01:41 UTC, so it is closed for 55 more min; mini: within limits");
  assert.deepEqual(leaks(d, r, 'Forbidden', 'not enabled'), []);
  assert.equal((await ask(d, { repo: 'other/project' })).place, 'cloud', 'another owner is not held');
  assert.equal((await ask(d, { repo: null })).place, 'mini', 'a lane that names no repository may be one of theirs');
  assert.equal((await ask({ ...d, now: () => NOW + 56 * MIN })).place, 'cloud', 'the block ends 60 minutes after the refusal');
  assert.equal(fs.readFileSync(path.join(d.state, 'cloud-blocks.json'), 'utf8').match(/"start"/g).length, 1, 'judged once, recorded once');
});

test('spent compute closes cloud until the allowance resets on the 1st (UTC), or until cloud-open after the budget changes', async () => {
  const now = Date.parse('2026-12-20T15:00:00Z');
  const d = withHome(now);
  coordinator(d.copilotHome, 'coord', { starts: [{ call: 'c3', asked: now - 3 * MIN, end: failed('Usage blocked: the budget for this account has been reached', now - 2 * MIN) }] });
  const r = await ask(d);
  assert.deepEqual([r.place, r.cloud.reason, r.cloud.until], ['mini', 'spent', Date.parse('2027-01-01T00:00:00Z')]);
  assert.equal(r.why, "cloud's included compute is spent for example's repositories (a cloud start was refused for it at 2026-12-20 14:58 UTC), so cloud is closed until 2027-01-01 00:00 UTC, when it resets, or until shepherd place cloud-open after the budget changes; mini: within limits");
  assert.deepEqual(leaks(d, r, 'Usage blocked', 'has been reached'), []);
  assert.equal((await ask({ ...d, now: () => Date.parse('2026-12-31T23:59:00Z') })).cloud.reason, 'spent', 'it holds to the end of the month');
  assert.equal((await ask({ ...d, now: () => Date.parse('2027-01-01T00:01:00Z') })).place, 'cloud', 'the allowance reset');
  clearCloud(d);
  const opened = await ask({ ...d, now: () => now + MIN });
  assert.deepEqual([opened.place, opened.cloud.blocked], ['cloud', false], 'the same refusal is never recorded again after cloud-open');
  const e = withHome(now);
  coordinator(e.copilotHome, 'coord', { starts: [{ call: 'c11', asked: now - 3 * MIN, end: failed('Usage blocked: budget reached', now - 2 * MIN) }] });
  clearCloud(e);
  assert.equal((await ask(e)).place, 'cloud', 'a refusal from before cloud-open is never recorded, even when first read after it');
  assert.equal(nextReset(Date.parse('2027-12-31T23:00:00Z')), Date.parse('2028-01-01T00:00:00Z'));
});

test('a 500 or other failure leaves cloud open and says what kind; a start that never answers, a healthy start and a local start change nothing', async () => {
  const d = withHome();
  coordinator(d.copilotHome, 'a', { starts: [{ call: 'c4', asked: NOW - 4 * MIN, end: failed(PROVISIONING_500, NOW - 3 * MIN) }] });
  const r = await ask(d);
  assert.deepEqual([r.place, r.cloud.blocked], ['cloud', false]);
  assert.equal(r.cloud.note, 'the last cloud start, 3 min ago, failed with a server error and was not refused, so cloud stays open');
  assert.match(renderPlace(r), /^cloud: it needs nothing local, and cloud is the default\n  the last cloud start, 3 min ago, failed with a server error/);
  assert.deepEqual(leaks(d, r, 'provision', 'billing request', 'GitHub Sandbox'), []);
  coordinator(d.copilotHome, 'b', { starts: [
    { call: 'c5', asked: NOW - 2 * MIN, end: answered(NOW - MIN) },
    { call: 'c6', where: 'local', asked: NOW - 2 * MIN, end: failed('403 Forbidden', NOW - MIN) },
    { call: 'c7', asked: NOW - 90 * MIN },
  ] });
  const later = await ask(d);
  assert.deepEqual([later.place, later.cloud], ['cloud', { blocked: false }]);
});

test('a start that names a project is held by the owner the app records for it; with no app database here, every repository is', async () => {
  const d = withHome();
  coordinator(d.copilotHome, 'coord', { starts: [{ call: 'c8', project: 'p-1', asked: NOW - 3 * MIN, end: failed('403 Forbidden', NOW - 2 * MIN) }] });
  const withDb = { ...d, sql: async () => [{ id: 'p-1', github_owner: 'Acme' }] };
  healthy(d);
  const r = await place(withDb, { repo: 'acme/tools' }, { ...liveProbes(withDb, () => 256 * GiB), laptop: async () => null });
  assert.deepEqual([r.place, r.cloud.owner], ['mini', 'acme']);
  assert.equal((await ask(d)).place, 'cloud', 'example/project is not acme\'s');
  const e = withHome();
  coordinator(e.copilotHome, 'coord', { starts: [{ call: 'c9', project: 'p-2', asked: NOW - 3 * MIN, end: failed('403 Forbidden', NOW - 2 * MIN) }] });
  const unknown = await ask({ ...e, sql: async () => { throw new Error('no database'); } });
  assert.deepEqual([unknown.place, unknown.cloud.owner], ['mini', undefined]);
});

test('by hand: --spent lasts until the reset, a by-hand block never replaces one a start recorded, and decide says the reason', async () => {
  const d = withHome(Date.parse('2026-12-20T15:00:00Z'));
  const b = blockCloud(d, { spent: true });
  assert.deepEqual([b.reason, b.until], ['spent', Date.parse('2027-01-01T00:00:00Z')]);
  assert.match(cloudState(d, 'o/a').why, /^cloud's included compute is spent \(recorded by hand\), so cloud is closed until 2027-01-01 00:00 UTC/);
  blockCloud(d, { minutes: 10 });
  assert.equal(cloudState(d, 'o/a').reason, 'manual', 'a by-hand block replaces the one recorded by hand');
  coordinator(d.copilotHome, 'coord', { repository: null, starts: [{ call: 'c10', asked: d.now() - 3 * MIN, end: failed('403 Forbidden', d.now() - 2 * MIN) }] });
  await ask(d);
  blockCloud(d, { minutes: 5 });
  assert.equal(cloudState(d, 'example/project').reason, 'refused', 'the refusal a start recorded stays under a shorter by-hand block');
  assert.match(decide({ laptop: silent, cloud: cloudState(d, 'example/project') }).why, /^cloud refused a start at 2026-12-20 14:58 UTC/);
});

test('shepherd place records spent compute from the app\'s own history, end to end: wait (exit 3) with the reason, then cloud-open', () => {
  const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'shepherd.mjs');
  const home = tmp('place-cli-');
  const now = Date.now();
  coordinator(home, 'coord', { starts: [{ call: 'c12', asked: now - 3 * MIN, end: failed('402 Payment Required: budget limit reached', now - 2 * MIN) }] });
  const run = (...args) => spawnSync(process.execPath, [bin, 'place', ...args, '--copilot-home', home, '--json'], { encoding: 'utf8' });
  const holdFile = path.join(tmp('place-cli-hold-'), 'hold.json');
  fs.writeFileSync(holdFile, '{"what":"session histories","why":"evidence","who":"its owner"}');
  const held = spawnSync(process.execPath, [bin, 'place', '--repo', 'example/project', '--copilot-home', home, '--json'], { encoding: 'utf8', env: { ...process.env, SHEPHERD_HOLD_CONFIG: holdFile } });
  assert.equal(held.status, 0, held.stderr);
  assert.deepEqual([JSON.parse(held.stdout).place, JSON.parse(held.stdout).cloud.unread !== undefined], ['cloud', true], 'under a hold the history is not read');
  fs.writeFileSync(holdFile, '{"what":"delete nothing","why":"evidence","who":"its owner","reading":"allowed"}');
  const allowed = spawnSync(process.execPath, [bin, 'place', '--repo', 'example/project', '--copilot-home', home, '--json'], { encoding: 'utf8', env: { ...process.env, SHEPHERD_HOLD_CONFIG: holdFile } });
  assert.equal(allowed.status, 3, allowed.stderr);
  assert.deepEqual([JSON.parse(allowed.stdout).cloud.reason, JSON.parse(allowed.stdout).cloud.unread], ['spent', undefined], 'a hold that allows reading reads the history');
  const first = run('--repo', 'example/project');
  assert.equal(first.status, 3, first.stderr);
  const answer = JSON.parse(first.stdout);
  assert.deepEqual([answer.place, answer.reason, answer.cloud.reason, answer.cloud.until], ['wait', 'no-eligible-host', 'spent', nextReset(now - 2 * MIN)]);
  assert.match(answer.why, /^cloud's included compute is spent for example's repositories \(a cloud start was refused for it at \d{4}-\d\d-\d\d \d\d:\d\d UTC\), .*; mini unavailable: .*; laptop unavailable: no laptop heartbeat$/);
  assert.doesNotMatch(first.stdout, /Payment Required|limit reached/);
  assert.equal(run('cloud-blocked', '--spent', '--minutes', '5').status, 2, '--spent and --minutes do not go together');
  const one = spawnSync(process.execPath, [bin, 'place', 'cloud-open', '--repo', 'example/project', '--copilot-home', home], { encoding: 'utf8' });
  assert.match(one.stdout, /^example\/project has no block of its own; cloud's included compute is spent for example's repositories .*; shepherd place cloud-open opens every repository/);
  assert.equal(run('cloud-open').status, 0);
  const opened = run('--repo', 'example/project');
  assert.deepEqual([opened.status, JSON.parse(opened.stdout).place], [0, 'cloud']);
});

test('with cloud closed for spent compute, only a local host that qualifies and has room is chosen, or the lane waits', async () => {
  const now = Date.parse('2026-12-20T15:00:00Z');
  const spentIn = () => { const d = withHome(now); coordinator(d.copilotHome, 'coord', { starts: [{ call: 'c13', asked: now - 3 * MIN, end: failed('Usage blocked: the budget for this account has been reached', now - 2 * MIN) }] }); return d; };
  const goodBeat = { ...beat(), at: new Date(now - MIN).toISOString() };
  const staleBeat = { ...beat(), at: new Date(now - 30 * MIN).toISOString() };
  const askWith = (d, { room, laptop }) => place(d, { repo: 'example/project' }, { ...liveProbes(d, () => room), laptop: async () => laptop });
  const roomy = spentIn(); healthy(roomy);
  const mini = await askWith(roomy, { room: 256 * GiB, laptop: null });
  assert.deepEqual([mini.place, mini.cloud.reason], ['mini', 'spent']);
  const full = spentIn(); healthy(full);
  const laptop = await askWith(full, { room: 10 * GiB, laptop: goodBeat });
  assert.deepEqual([laptop.place, laptop.cloud.reason, laptop.start.route], ['laptop', 'spent', 'hub']);
  assert.match(laptop.why, /; mini unavailable: less than 20 GiB of disk space is free on the working volume; laptop: healthy heartbeat 1 min old$/);
  const offline = spentIn(); healthy(offline);
  const wait = await askWith(offline, { room: 10 * GiB, laptop: staleBeat });
  assert.deepEqual([wait.place, wait.reason, wait.cloud.reason], ['wait', 'no-eligible-host', 'spent']);
  assert.match(wait.why, /; mini unavailable: less than 20 GiB of disk space is free on the working volume; laptop unavailable: the laptop heartbeat is 30 min old$/);
  assert.match(renderPlace(wait), /\n  Try shepherd place again with the same flags after the next health check\.$/);
  const open = withHome();
  coordinator(open.copilotHome, 'coord', { starts: [{ call: 'c14', asked: NOW - 4 * MIN, end: failed('503 Service Unavailable', NOW - 3 * MIN) }] });
  const checked = [];
  const r = await place(open, { repo: 'example/project' }, { starts: liveProbes(open).starts, mini: async () => { checked.push('mini'); return { open: false, why: 'offline' }; }, laptop: async () => { checked.push('laptop'); return null; } });
  assert.deepEqual([r.place, r.cloud.blocked, checked], ['cloud', false, []], 'a 503 and offline hosts are not spent compute: cloud stays open and no host is checked');
});

test('every form a failed create_session takes is read: an error object, a plain failed result, failed content, and an error answer', () => {
  const text = 'Cloud sandbox usage is blocked: the budget for this account has been reached';
  const forms = [
    { success: false, error: { code: 'failure', message: text } },
    { success: false, error: text },
    { success: false, result: text },
    { success: false, result: { content: text } },
    { success: true, result: { content: JSON.stringify({ ok: false, error: text }) } },
    { success: true, result: `Error: ${text}` },
  ];
  for (const form of forms) {
    const lines = (event('tool.execution_start', { toolCallId: 'f', toolName: 'create_session', arguments: { execution_location: 'cloud' } }, NOW - 2 * MIN)
      + event('tool.execution_complete', { toolCallId: 'f', ...form }, NOW - MIN)).split('\n');
    const [start] = cloudStartCalls(lines);
    assert.equal(judgeStart(start)?.reason, 'spent', JSON.stringify(form));
  }
  const ok = (event('tool.execution_start', { toolCallId: 'g', toolName: 'create_session', arguments: { execution_location: 'cloud' } }, NOW - 2 * MIN)
    + event('tool.execution_complete', { toolCallId: 'g', ...answered(NOW - MIN).data }, NOW - MIN)).split('\n');
  assert.equal(judgeStart(cloudStartCalls(ok)[0]).reason, 'ok');
});

test('no history is read for --local or --mini-only, or while a hold is on; recorded blocks, cloud-blocked and cloud-open still work', async () => {
  const d = withHome();
  coordinator(d.copilotHome, 'coord', { starts: [{ call: 'h1', asked: NOW - 3 * MIN, end: failed('403 Forbidden', NOW - 2 * MIN) }] });
  let reads = 0;
  const counted = (dd) => ({ ...liveProbes(dd, () => 256 * GiB), laptop: async () => null, starts: async () => { reads += 1; return liveProbes(dd).starts(); } });
  healthy(d);
  for (const opts of [{ local: true }, { miniOnly: true }]) assert.equal((await place(d, { repo: 'example/project', ...opts }, counted(d))).place, 'mini');
  assert.equal(reads, 0, 'a lane that cannot go to the cloud reads no history');
  const holdFile = path.join(tmp('place-hold-'), 'hold.json');
  const saved = process.env.SHEPHERD_HOLD_CONFIG;
  process.env.SHEPHERD_HOLD_CONFIG = holdFile;
  try {
    for (const hold of ['{"what":"session histories","why":"evidence","who":"its owner"}', 'not json']) {
      fs.writeFileSync(holdFile, hold);
      const r = await place(d, { repo: 'example/project' }, counted(d));
      assert.deepEqual([r.place, r.cloud.blocked, reads], ['cloud', false, 0], `${hold}: no history is read under a hold, and nothing is recorded from it`);
      assert.match(r.cloud.unread, /^a hold is on for this Mac.*, so its session histories were not read for refused cloud starts; record one with shepherd place cloud-blocked/);
      assert.match(renderPlace(r), /\n  a hold is on for this Mac.*record one with shepherd place cloud-blocked/);
    }
    assert.equal(fs.existsSync(path.join(d.state, 'cloud-starts.json')), false);
    blockCloud(d, { spent: true });
    const held = await place(d, { repo: 'example/project' }, counted(d));
    assert.deepEqual([held.place, held.cloud.reason, reads], ['mini', 'spent', 0], 'a block recorded by hand holds under the hold');
    clearCloud(d);
    assert.equal((await place(d, { repo: 'example/project' }, counted(d))).place, 'cloud', 'cloud-open works under the hold');
  } finally {
    if (saved === undefined) delete process.env.SHEPHERD_HOLD_CONFIG; else process.env.SHEPHERD_HOLD_CONFIG = saved;
  }
  const e = withHome();
  coordinator(e.copilotHome, 'coord', { starts: [{ call: 'h2', asked: NOW - 3 * MIN, end: failed('403 Forbidden', NOW - 2 * MIN) }] });
  const lifted = await ask(e);
  assert.deepEqual([lifted.place, lifted.cloud.reason, lifted.cloud.unread], ['mini', 'refused', undefined], 'with no hold, the refusal is recorded');
});

test('under a hold, a 402 for spent compute is read only when the whole record says "reading": "allowed"', async () => {
  const now = Date.parse('2026-12-27T14:41:00Z');
  const holdFile = path.join(tmp('place-hold-reading-'), 'hold.json');
  const saved = process.env.SHEPHERD_HOLD_CONFIG;
  process.env.SHEPHERD_HOLD_CONFIG = holdFile;
  const under = async (hold) => {
    const d = withHome(now);
    coordinator(d.copilotHome, 'coord', { starts: [{ call: 'r1', asked: now - 3 * MIN, end: failed('402 Payment Required: budget limit reached', now - 2 * MIN) }] });
    fs.writeFileSync(holdFile, typeof hold === 'string' ? hold : JSON.stringify(hold));
    return ask(d);
  };
  const DELETE_ONLY = { what: 'delete no session or history', why: 'records are being kept', who: 'the owner' };
  try {
    const allowed = await under({ ...DELETE_ONLY, reading: 'allowed' });
    assert.deepEqual([allowed.place, allowed.cloud.reason, allowed.cloud.until, allowed.cloud.unread], ['mini', 'spent', Date.parse('2027-01-01T00:00:00Z'), undefined], 'a delete-only hold that allows reading closes cloud until the reset');
    const plain = await under(DELETE_ONLY);
    assert.deepEqual([plain.place, plain.cloud.blocked], ['cloud', false], 'a plain hold gives today\'s answer');
    assert.equal(plain.cloud.unread, 'a hold is on for this Mac, so its session histories were not read for refused cloud starts; record one with shepherd place cloud-blocked, or, if reading them is fine, whoever set the hold can add "reading": "allowed" to hold.json');
    for (const reading of [true, 'Allowed', 'allowed ', 'yes', null]) {
      const r = await under({ ...DELETE_ONLY, reading });
      assert.deepEqual([r.place, r.cloud.blocked, r.cloud.unread === plain.cloud.unread], ['cloud', false, true], `reading: ${JSON.stringify(reading)} does not allow reading`);
    }
    for (const damaged of ['{"what":"delete nothing","reading":"allowed"', JSON.stringify({ what: 'delete nothing', why: 'kept', reading: 'allowed' }), JSON.stringify(['reading', 'allowed']), 'null']) {
      const r = await under(damaged);
      assert.deepEqual([r.place, r.cloud.blocked], ['cloud', false], `${damaged}: a damaged or incomplete hold keeps reading off`);
      assert.equal(r.cloud.unread, 'a hold is on for this Mac and its hold.json is incomplete or unreadable, so its session histories were not read for refused cloud starts; record one with shepherd place cloud-blocked');
    }
  } finally {
    if (saved === undefined) delete process.env.SHEPHERD_HOLD_CONFIG; else process.env.SHEPHERD_HOLD_CONFIG = saved;
  }
});
