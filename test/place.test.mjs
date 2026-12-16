// shepherd place: each branch of the answer (cloud, mini, laptop), the cloud 403 windows, remote readiness (ready vs unavailable vs unknown), live admission probes, and the report.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LIMITS, blockCloud, clearCloud, cloudState, decide, laptopAdmit, laptopBeat, laptopState, miniState, place, placeConfigFile, renderPlace, report } from '../src/place.mjs';
import { readStress } from '../src/responsiveness.mjs';
import { fakeHistoryDeps } from './fake-history.mjs';
import { historyFile } from '../src/index.mjs';

const NOW = 1e12;
const tmp = (n) => fs.mkdtempSync(path.join(os.tmpdir(), n));
const fresh = () => ({ state: tmp('place-'), now: () => NOW });
const calm = miniState({ pressure: 1, swapInsPerSec: 0, load1: 4, cores: 18 });
const busy = miniState({ pressure: 4, swapInsPerSec: 5000, load1: 60, cores: 18 });
const admitOk = (over = {}) => ({
  at: new Date(NOW - 30000).toISOString(),
  hold: false,
  why: [],
  pressure: 1,
  swapout_per_s: 0,
  load1: 2.4,
  load5: 2.1,
  cores: 12,
  ...over,
});
const admitHeld = (over = {}) => ({
  at: new Date(NOW - 30000).toISOString(),
  hold: true,
  why: ['memory pressure level 2 (hold at 2)', '5-minute load 80.9 over 24'],
  pressure: 2,
  swapout_per_s: 0,
  load1: 82.0,
  load5: 80.9,
  cores: 12,
  ...over,
});
const bareBeat = (over = {}) => ({ at: new Date(NOW - 6 * 60000).toISOString(), interval_sec: 600, hub: { connected: true }, disk: { free_gb: 100 }, ...over });
const beat = (over = {}) => ({ at: new Date(NOW - 60000).toISOString(), interval_sec: 600, hub: { connected: true }, disk: { free_gb: 100 }, admission: admitOk(), ...over });
const up = laptopState(beat(), NOW);
const down = laptopState(null, NOW);
const held = laptopState(beat({ admission: admitHeld() }), NOW);
const open = { blocked: false };
const blocked = { blocked: true, minutesLeft: 30 };

test('a lane that needs nothing local goes to the cloud', () => {
  assert.equal(decide({ mini: busy, laptop: up, cloud: open }).place, 'cloud');
  assert.equal(decide({ mini: calm, laptop: down, cloud: open }).place, 'cloud');
});

test('a local lane goes to the mini while it has room, and to the laptop once it is loaded', () => {
  assert.equal(decide({ local: true, mini: calm, laptop: up, cloud: open }).place, 'mini');
  const r = decide({ local: true, mini: busy, laptop: up, cloud: open });
  assert.equal(r.place, 'laptop');
  assert.match(r.why, /memory pressure critical/);
});

test('a loaded mini refuses laptop when readiness is unknown or unavailable, and keeps the two distinct', () => {
  const noBeat = decide({ local: true, mini: busy, laptop: down, cloud: open });
  assert.equal(noBeat.place, 'mini');
  assert.match(noBeat.why, /no laptop heartbeat/);
  assert.match(noBeat.why, /laptop readiness is unknown/);

  const noTelemetry = laptopState(bareBeat(), NOW);
  assert.equal(noTelemetry.ready, false);
  assert.equal(noTelemetry.status, 'unknown');
  const unknownDec = decide({ local: true, mini: busy, laptop: noTelemetry, cloud: open });
  assert.equal(unknownDec.place, 'mini');
  assert.match(unknownDec.why, /no admission or load\/memory data/);
  assert.match(unknownDec.why, /laptop readiness is unknown/);

  assert.equal(held.ready, false);
  assert.equal(held.status, 'unavailable');
  const heldDec = decide({ local: true, mini: busy, laptop: held, cloud: open });
  assert.equal(heldDec.place, 'mini');
  assert.match(heldDec.why, /holding new lanes/);
  assert.match(heldDec.why, /5-minute load 80\.9 over 24/);
  assert.match(heldDec.why, /no other host can take work/);
});

test('a lane that needs mini-only state goes to the mini even when it is loaded', () => {
  assert.equal(decide({ local: true, miniOnly: true, mini: busy, laptop: up, cloud: open }).place, 'mini');
  assert.equal(decide({ miniOnly: true, mini: calm, laptop: up, cloud: open }).why, 'it needs state only the mini has');
});

test('while cloud is blocked by a 403, a lane that could go there goes where there is room', () => {
  assert.equal(decide({ mini: calm, laptop: up, cloud: blocked }).place, 'mini');
  const r = decide({ mini: busy, laptop: up, cloud: blocked });
  assert.equal(r.place, 'laptop');
  assert.match(r.why, /cloud is blocked for 30 more min/);
  assert.equal(decide({ mini: busy, laptop: down, cloud: blocked }).place, 'mini');
  assert.equal(decide({ mini: busy, laptop: held, cloud: blocked }).place, 'mini');
});

test('the mini is loaded by memory pressure or swap-ins, not by swap fullness or load alone, and unreadable numbers never load it', () => {
  assert.equal(miniState({ pressure: 2, swapInsPerSec: 0, load1: 1, cores: 18 }).loaded, true);
  assert.equal(miniState({ pressure: 1, swapInsPerSec: 1000, load1: 1, cores: 18 }).loaded, true);
  assert.equal(miniState({ pressure: 1, swapInsPerSec: 300, load1: 40, cores: 18 }).loaded, true, 'steady swap-ins under load');
  assert.equal(miniState({ pressure: 1, swapInsPerSec: 300, load1: 4, cores: 18 }).loaded, false, 'steady swap-ins with no load');
  assert.equal(miniState({ pressure: 1, swapInsPerSec: 0, load1: 94.8, cores: 18, swapPct: 97 }).loaded, false, 'a high load with swap nearly full is a healthy Mac');
  assert.equal(miniState({ pressure: null, swapInsPerSec: null, load1: null, cores: 18 }).loaded, false);
});

test('a fresh heartbeat alone without admission or capacity data is unknown, never ready', () => {
  const s = laptopState(bareBeat(), NOW);
  assert.equal(s.ready, false);
  assert.equal(s.status, 'unknown');
  assert.equal(s.ageMin, 6);
  assert.match(s.why, /no admission or load\/memory data/);
});

test('the laptop is ready only with a fresh heartbeat, connected hub, disk to spare, and fresh admitting capacity telemetry', () => {
  const ok = laptopState(beat(), NOW);
  assert.equal(ok.ready, true);
  assert.equal(ok.status, 'ready');
  assert.equal(ok.admission.hold, false);
  assert.equal(ok.admission.pressure, 1);
  assert.equal(ok.admission.load5, 2.1);

  // 19-minute-old heartbeat is still live when paired with a fresh live admission reading (even if live probe omits `at`).
  const olderBeatWithLiveAdmit = laptopState(bareBeat({ at: new Date(NOW - 19 * 60000).toISOString() }), NOW, { admit: admitOk({ at: undefined }) });
  assert.equal(olderBeatWithLiveAdmit.ready, true);
  assert.equal(olderBeatWithLiveAdmit.status, 'ready');
  assert.equal(olderBeatWithLiveAdmit.ageMin, 19);

  // Stale heartbeat (21 min), missing time, and failed heartbeat collect fallback are unknown.
  const stale = laptopState(beat({ at: new Date(NOW - 21 * 60000).toISOString() }), NOW);
  assert.equal(stale.ready, false);
  assert.equal(stale.status, 'unknown');
  assert.match(stale.why, /21 min old/);

  const noTime = laptopState({ interval_sec: 600 }, NOW);
  assert.equal(noTime.ready, false);
  assert.equal(noTime.status, 'unknown');

  const fallback = laptopState(beat({ error: 'mini-status.sh timed out' }), NOW);
  assert.equal(fallback.ready, false);
  assert.equal(fallback.status, 'unknown');
  assert.match(fallback.why, /heartbeat collection failed: mini-status\.sh timed out/);

  // Disconnected hub, low disk, and unhealthy heartbeat are confirmed unavailable.
  const noHub = laptopState(beat({ hub: { connected: false } }), NOW);
  assert.equal(noHub.ready, false);
  assert.equal(noHub.status, 'unavailable');
  assert.match(noHub.why, /hub is not connected/);

  const lowDisk = laptopState(beat({ disk: { free_gb: 3 } }), NOW);
  assert.equal(lowDisk.ready, false);
  assert.equal(lowDisk.status, 'unavailable');
  assert.match(lowDisk.why, /3 GB free/);

  const unhealthy = laptopState(beat({ healthy: false }), NOW);
  assert.equal(unhealthy.ready, false);
  assert.equal(unhealthy.status, 'unavailable');
  assert.match(unhealthy.why, /reports unhealthy/);

  // Timed-out hub probe is unknown when admission is open, but unavailable when admission is actively holding.
  const hubUnknown = laptopState(beat({ hub: { unknown: 'agency hub status timed out' } }), NOW);
  assert.equal(hubUnknown.ready, false);
  assert.equal(hubUnknown.status, 'unknown');
  assert.match(hubUnknown.why, /hub state is unknown/);

  const hubUnknownHeld = laptopState(beat({ hub: { unknown: 'agency hub status timed out' }, admission: admitHeld() }), NOW);
  assert.equal(hubUnknownHeld.ready, false);
  assert.equal(hubUnknownHeld.status, 'unavailable');
  assert.match(hubUnknownHeld.why, /holding new lanes/);
});

test('remote capacity metrics hold on pressure, swap rate, and 5-minute load over limit, even without explicit hold: true', () => {
  const highPressure = laptopState(beat({ admission: admitOk({ pressure: 2 }) }), NOW);
  assert.equal(highPressure.ready, false);
  assert.equal(highPressure.status, 'unavailable');
  assert.match(highPressure.why, /memory pressure level 2/);

  const highLoad5 = laptopState(beat({ admission: admitOk({ load5: 75.6, cores: 12 }) }), NOW);
  assert.equal(highLoad5.ready, false);
  assert.equal(highLoad5.status, 'unavailable');
  assert.match(highLoad5.why, /5-minute load 75\.6 over 24/);

  const atLoad5Limit = laptopState(beat({ admission: admitOk({ load5: 24, cores: 12 }) }), NOW);
  assert.equal(atLoad5Limit.ready, true);
  assert.equal(atLoad5Limit.status, 'ready');

  const highSwapout = laptopState(beat({ admission: admitOk({ swapout_per_s: 101 }) }), NOW);
  assert.equal(highSwapout.ready, false);
  assert.equal(highSwapout.status, 'unavailable');
  assert.match(highSwapout.why, /swapping out 101 pages\/s/);

  const highSwapIns = laptopState(beat({ admission: admitOk({ swapout_per_s: null, swapInsPerSec: 1000 }) }), NOW);
  assert.equal(highSwapIns.ready, false);
  assert.equal(highSwapIns.status, 'unavailable');
  assert.match(highSwapIns.why, /1000 pages a second swapped in/);

  const busySwapIns = laptopState(beat({ admission: admitOk({ swapout_per_s: null, swapInsPerSec: 250, load1: 24, load5: 10, cores: 12 }) }), NOW);
  assert.equal(busySwapIns.ready, false);
  assert.equal(busySwapIns.status, 'unavailable');

  // Swap fullness alone is not a hold signal; admit alias and direct beat capacity fields work too.
  const fullSwapCalm = laptopState(bareBeat({ at: new Date(NOW - 30000).toISOString(), admit: admitOk({ swap_pct: 98 }) }), NOW);
  assert.equal(fullSwapCalm.ready, true);
  assert.equal(fullSwapCalm.status, 'ready');

  const directHeld = laptopState(bareBeat({ at: new Date(NOW - 30000).toISOString(), pressure: 2, load5: 80.9, cores: 12 }), NOW);
  assert.equal(directHeld.ready, false);
  assert.equal(directHeld.status, 'unavailable');

  // A confirmed bad metric still reports unavailable even when sibling metrics are null.
  const partialDanger = laptopState(beat({ admission: { at: new Date(NOW - 10000).toISOString(), hold: false, pressure: 4, load5: null, cores: null } }), NOW);
  assert.equal(partialDanger.ready, false);
  assert.equal(partialDanger.status, 'unavailable');
});

test('stale, invalid, or incomplete admission readings stay unknown instead of ready', () => {
  // 6-minute-old admission reading from a gist heartbeat exceeds the 2-minute freshness bar.
  const staleAdmit = laptopState(bareBeat({ admission: admitOk({ at: new Date(NOW - 6 * 60000).toISOString() }) }), NOW);
  assert.equal(staleAdmit.ready, false);
  assert.equal(staleAdmit.status, 'unknown');
  assert.match(staleAdmit.why, /6 min old, over the 2 min limit/);

  // Just past 2 minutes uses seconds so the message never contradicts itself.
  const barelyStale = laptopState(beat({ admission: admitOk({ at: new Date(NOW - 130000).toISOString() }) }), NOW);
  assert.equal(barelyStale.ready, false);
  assert.equal(barelyStale.status, 'unknown');
  assert.match(barelyStale.why, /130 s old, over the 120 s limit/);

  // Stale admission that had held stays unknown while preserving the last held reason.
  const staleHeld = laptopState(bareBeat({ admission: admitHeld({ at: new Date(NOW - 6 * 60000).toISOString() }) }), NOW);
  assert.equal(staleHeld.ready, false);
  assert.equal(staleHeld.status, 'unknown');
  assert.match(staleHeld.why, /last reading held:.*5-minute load 80\.9 over 24/);

  // Explicit invalid admission.at does not silently inherit beat.at.
  const badAdmitTime = laptopState(beat({ admission: admitOk({ at: 'not-a-date' }) }), NOW);
  assert.equal(badAdmitTime.ready, false);
  assert.equal(badAdmitTime.status, 'unknown');
  assert.match(badAdmitTime.why, /no valid time/);

  // Empty/partial all-clear readings cannot claim ready.
  const emptyAdmit = laptopState(beat({ admission: { at: new Date(NOW - 10000).toISOString(), hold: false, pressure: null, swapout_per_s: null, load5: null, load1: null, cores: 12 } }), NOW);
  assert.equal(emptyAdmit.ready, false);
  assert.equal(emptyAdmit.status, 'unknown');
  assert.match(emptyAdmit.why, /no memory or load measurements/);

  const noMemory = laptopState(beat({ admission: { at: new Date(NOW - 10000).toISOString(), hold: false, pressure: null, swapout_per_s: null, load5: 2.0, cores: 12 } }), NOW);
  assert.equal(noMemory.ready, false);
  assert.equal(noMemory.status, 'unknown');
  assert.match(noMemory.why, /no memory pressure or swap measurements/);

  const noLoad = laptopState(beat({ admission: { at: new Date(NOW - 10000).toISOString(), hold: false, pressure: 1, load5: null, load1: null, cores: null } }), NOW);
  assert.equal(noLoad.ready, false);
  assert.equal(noLoad.status, 'unknown');
  assert.match(noLoad.why, /no load measurements/);

  // Failed live probe reports unknown.
  const failedProbe = laptopState(bareBeat(), NOW, { admit: { error: 'admission probe timed out' } });
  assert.equal(failedProbe.ready, false);
  assert.equal(failedProbe.status, 'unknown');
  assert.match(failedProbe.why, /admission probe timed out/);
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

test('place reads the probes, answers, renders ready/unavailable/unknown cleanly, and keeps a one-line record', async () => {
  const d = fresh();
  const probes = { stress: async () => ({ pressure: 4, swapInsPerSec: 5000, load1: 60, cores: 18 }), laptop: async () => beat() };
  const r = await place(d, { repo: 'o/a', local: true }, probes);
  assert.equal(r.place, 'laptop');
  assert.equal(r.laptop.status, 'ready');
  assert.equal(r.start.route, 'hub');
  assert.match(r.start.command, /session laptop open/);
  assert.match(renderPlace(r), /laptop: ready \(/);
  assert.deepEqual(r.mini, { pressure: 4, swapInsPerSec: 5000, load1: 60, cores: 18, loaded: true, why: 'memory pressure critical, 5000 pages a second swapped in' });
  const log = fs.readFileSync(path.join(d.state, 'place-log.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(log.map((l) => [l.place, l.repo]), [['laptop', 'o/a']]);

  // 6-minute-old heartbeat + live admission probe holding -> unavailable, no laptop placement, no start command.
  const heldResult = await place(d, { repo: 'o/a', local: true }, {
    stress: async () => ({ pressure: 4, swapInsPerSec: 5000, load1: 60, cores: 18 }),
    laptop: async () => bareBeat(),
    laptopAdmit: async () => admitHeld(),
  });
  assert.equal(heldResult.place, 'mini');
  assert.equal(heldResult.start, undefined);
  assert.equal(heldResult.laptop.ready, false);
  assert.equal(heldResult.laptop.status, 'unavailable');
  assert.match(renderPlace(heldResult), /laptop: unavailable \(/);

  // 6-minute-old heartbeat + live admission probe admitting -> ready, selects laptop.
  const liveReady = await place(d, { repo: 'o/a', local: true }, {
    stress: async () => ({ pressure: 4, swapInsPerSec: 5000, load1: 60, cores: 18 }),
    laptop: async () => bareBeat(),
    laptopAdmit: async () => admitOk(),
  });
  assert.equal(liveReady.place, 'laptop');
  assert.equal(liveReady.laptop.ready, true);
  assert.equal(liveReady.laptop.status, 'ready');
  assert.equal(liveReady.start.route, 'hub');

  // 6-minute-old heartbeat + live admission probe throwing -> unknown, never false-ready.
  const probeErr = await place(d, { repo: 'o/a', local: true }, {
    stress: async () => ({ pressure: 4, swapInsPerSec: 5000, load1: 60, cores: 18 }),
    laptop: async () => bareBeat(),
    laptopAdmit: async () => { throw new Error('remote unreachable'); },
  });
  assert.equal(probeErr.place, 'mini');
  assert.equal(probeErr.laptop.ready, false);
  assert.equal(probeErr.laptop.status, 'unknown');
  assert.match(probeErr.laptop.why, /remote unreachable/);
  assert.match(renderPlace(probeErr), /laptop: unknown \(/);

  // Missing heartbeat skips live admission probe altogether.
  let admitCalls = 0;
  const skipped = await place(d, { repo: 'o/a', local: true }, {
    stress: async () => ({ pressure: 4, swapInsPerSec: 5000, load1: 60, cores: 18 }),
    laptop: async () => null,
    laptopAdmit: async () => { admitCalls++; return admitOk(); },
  });
  assert.equal(admitCalls, 0);
  assert.equal(skipped.laptop.status, 'unknown');

  const cloud = await place(d, {}, probes);
  assert.equal(cloud.place, 'cloud');
  assert.equal(cloud.start, undefined);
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

test('laptopAdmit runs the configured command and handles exit 0, exit 75 holds (JSON or text), and errors', async () => {
  const dir = tmp('place-admit-');
  const cfg = path.join(dir, 'place.json');
  const d = { state: dir, now: () => NOW };
  const script = (name, body) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return p;
  };
  const okCmd = script('admit-ok', `echo '${JSON.stringify(admitOk())}'`);
  const holdJsonCmd = script('admit-hold-json', `echo '${JSON.stringify(admitHeld())}'\nexit 75`);
  const holdTextCmd = script('admit-hold-text', `echo 'hold: memory pressure level 2 (hold at 2); 5-minute load 80.9 over 24'\nexit 75`);
  const failCmd = script('admit-fail', `echo 'bus offline' >&2\nexit 1`);
  const badJsonCmd = script('admit-bad', `echo 'not json'`);

  const saved = process.env.SHEPHERD_PLACE_CONFIG;
  try {
    process.env.SHEPHERD_PLACE_CONFIG = cfg;
    assert.equal(await laptopAdmit(d), null, 'unconfigured returns null');

    fs.writeFileSync(cfg, JSON.stringify({ laptop: { admit: [okCmd] } }));
    const rOk = await laptopAdmit(d);
    assert.equal(rOk.hold, false);
    assert.equal(rOk.pressure, 1);
    assert.equal(rOk.source, 'live');

    fs.writeFileSync(cfg, JSON.stringify({ laptop: { admit: [holdJsonCmd] } }));
    const rHold = await laptopAdmit(d);
    assert.equal(rHold.hold, true);
    assert.equal(rHold.load5, 80.9);
    const sHold = laptopState(bareBeat(), NOW, { admit: rHold });
    assert.equal(sHold.ready, false);
    assert.equal(sHold.status, 'unavailable');
    assert.match(sHold.why, /5-minute load 80\.9 over 24/);

    fs.writeFileSync(cfg, JSON.stringify({ laptop: { admit: holdTextCmd } }));
    const rHoldText = await laptopAdmit(d);
    assert.equal(rHoldText.hold, true);
    assert.match(rHoldText.why[0], /memory pressure level 2/);
    const sHoldText = laptopState(bareBeat(), NOW, { admit: rHoldText });
    assert.equal(sHoldText.ready, false);
    assert.equal(sHoldText.status, 'unavailable');

    fs.writeFileSync(cfg, JSON.stringify({ laptop: { admit: [failCmd] } }));
    const rFail = await laptopAdmit(d);
    assert.match(rFail.error, /bus offline/);
    const sFail = laptopState(bareBeat(), NOW, { admit: rFail });
    assert.equal(sFail.ready, false);
    assert.equal(sFail.status, 'unknown');

    fs.writeFileSync(cfg, JSON.stringify({ laptop: { admit: [badJsonCmd] } }));
    const rBad = await laptopAdmit(d);
    assert.match(rBad.error, /invalid JSON/);
  } finally {
    if (saved === undefined) delete process.env.SHEPHERD_PLACE_CONFIG; else process.env.SHEPHERD_PLACE_CONFIG = saved;
  }
});

test('place degrades cleanly on a host without macOS memory probes, Copilot app state, or valid config files', async () => {
  const d = fresh();
  fs.writeFileSync(path.join(d.state, 'cloud-blocks.json'), '{}\n');
  fs.writeFileSync(path.join(d.state, 'place.json'), 'null\n');
  let slept = 0;
  const stress = await readStress({
    loadavg: () => [2.4, 1.5, 1.0],
    cores: () => 0,
    pressure: async () => NaN,
    swapIns: async () => NaN,
  }, 2000, async () => { slept++; });
  assert.equal(slept, 0, 'unreadable swapIns skips the 2s wait');
  assert.deepEqual(stress, { pressure: null, swapInsPerSec: null, load1: 2.4, cores: 1, stressed: false, why: '' });

  const probes = { stress: async () => stress, laptop: async () => null };
  const cloudAnswer = await place(d, { repo: 'example/project' }, probes);
  assert.equal(cloudAnswer.place, 'cloud');
  assert.equal(cloudAnswer.laptop.status, 'unknown');
  assert.match(renderPlace(cloudAnswer), /memory probes unavailable/);
  assert.match(renderPlace(cloudAnswer), /laptop: unknown \(no laptop heartbeat\)/);

  const localAnswer = await place(d, { repo: 'example/project', local: true }, probes);
  assert.equal(localAnswer.place, 'mini');
  assert.match(localAnswer.why, /host memory probes unavailable, assuming room/);
  assert.match(renderPlace(localAnswer), /memory probes unavailable, load 2\.4\/1 cores/);
});
