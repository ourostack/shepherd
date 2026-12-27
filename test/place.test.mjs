// shepherd place: recommendations from synthetic responsiveness records and laptop heartbeats.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { blockCloud, clearCloud, cloudState, decide, laptopBeat, laptopState, liveProbes, place, placeConfigFile, renderPlace, report } from '../src/place.mjs';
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
