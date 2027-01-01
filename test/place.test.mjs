// shepherd place: recommendations from synthetic responsiveness records and laptop heartbeats.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { blockCloud, clearCloud, cloudBlocks, cloudStartCalls, cloudState, decide, judgeStart, laptopBeat, laptopState, liveProbes, nextReset, place, placeConfigFile, renderPlace, report } from '../src/place.mjs';
import { monthlyUsage } from '../src/cloud-usage.mjs';
import { stateDir } from '../src/sessions.mjs';
import { ownedLock } from '../src/store.mjs';
import { fakeHistoryDeps } from './fake-history.mjs';
import { historyFile } from '../src/index.mjs';

const NOW = 1e12;
const GiB = 1024 ** 3;
const lowBytes = 553708 * 1024;
const ago = (min) => new Date(NOW - min * 60000).toISOString();
const tmp = (n) => fs.mkdtempSync(path.join(os.tmpdir(), n));
const fresh = () => ({ state: tmp('place-'), now: () => NOW });
const capacity = (over = {}) => ({ at: ago(1), load1: 2, load5: 2, cores: 12, pressure: 1, swapout_per_s: 0, ...over });
const beat = (over = {}) => ({ at: ago(1), interval_sec: 600, hub: { connected: true }, healthy: true, disk: { free_bytes: 256 * GiB, free_gb: 275 }, admission: capacity(), ...over });
const reading = (over = {}) => ({ at: NOW, load1: 4, cores: 18, pressure: 1, swapPct: 96, swapInsPerSec: 0, ...over });
const listed = (over = {}) => reading({ list: 'completed', listMs: 30, ...over });
const record = (d, ...rows) => fs.writeFileSync(path.join(d.state, 'responsiveness.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
const probes = (d, laptop = null, freeBytes = 20 * GiB) => ({ ...liveProbes(d, () => freeBytes), laptop: async () => laptop });
const alive = laptopState(beat(), NOW);
const silent = laptopState(null, NOW);
const open = { blocked: false };
const blocked = { blocked: true, minutesLeft: 30 };

const configure = (d, cfg) => fs.writeFileSync(path.join(d.state, 'place.json'), JSON.stringify(cfg));
const extraHost = (d, id = 'spare', over = {}) => {
  const heartbeat = path.join(d.state, `${id}.json`);
  fs.writeFileSync(heartbeat, JSON.stringify({ at: ago(1), available: true }));
  return { id, heartbeat, start: ['worker', 'open', id], ...over };
};
const fullHosts = { mini: () => ({ open: false, why: 'no room' }), laptop: async () => null };
const provisioner = (over = {}) => ({ command: ['capacity', 'ensure', '--work-id', '{workId}'], idempotent: true, ...over });

test('a configured host with room is offered by the existing placement request', async () => {
  const d = fresh();
  configure(d, { hosts: [extraHost(d)] });
  const r = await place(d, {}, { ...fullHosts, starts: () => [] });
  assert.equal(r.place, 'cloud', 'the unblocked cloud default is unchanged');
  blockCloud(d);
  const offered = await place(d, {}, fullHosts);
  assert.equal(offered.place, 'host');
  assert.equal(offered.host, 'spare');
  assert.deepEqual(offered.start, { route: 'command', command: ['worker', 'open', 'spare'] });
  assert.deepEqual(offered.hosts, [{ id: 'spare', local: false, eligible: true, why: 'owner reports room; capacity reading 1 min old' }]);
  assert.match(renderPlace(offered), /host: .*spare.*\n  start on spare: 'worker' open spare/);
});

test('full hosts return a stable, advisory provisioning command, never run it', async () => {
  const d = fresh(), marker = path.join(d.state, 'must-not-exist');
  const command = [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '')`, '{workId}'];
  configure(d, { hosts: [extraHost(d)], provision: provisioner({ command }) });
  fs.writeFileSync(path.join(d.state, 'spare.json'), JSON.stringify({ at: ago(1), available: false }));
  blockCloud(d);
  const requests = await Promise.all(Array.from({ length: 8 }, () => place(d, { workId: 'ticket one' }, fullHosts)));
  for (const r of requests) {
    assert.equal(r.place, 'provision');
    assert.equal(r.workId, 'ticket one');
    assert.deepEqual(r.provision, { command: command.map((v) => v === '{workId}' ? 'ticket one' : v) });
    assert.deepEqual(r, requests[0]);
    assert.equal(r.start, undefined);
  }
  assert.equal(fs.existsSync(marker), false, 'placement must never execute the suggested command');
  assert.match(renderPlace(requests[0]), /not run.*\n.*work ID: ticket one/);
  assert.match(renderPlace(requests[0]), /same machine.*same work ID/);
  assert.equal(fs.readdirSync(d.state).some((n) => /\.lock$|reservation/.test(n)), false);
});

test('waiting explains the missing capacity option, work ID or local support', async () => {
  const d = fresh();
  configure(d, { hosts: [] });
  blockCloud(d);
  const noProvision = await place(d, {}, fullHosts);
  assert.deepEqual([noProvision.place, noProvision.reason, noProvision.capacityReason],
    ['wait', 'no-eligible-host', 'provisioning-unconfigured']);
  assert.match(noProvision.why, /no provisioning command.*place.json/);
  configure(d, { provision: provisioner() });
  const noId = await place(d, {}, fullHosts);
  assert.deepEqual([noId.place, noId.capacityReason], ['wait', 'work-id-required']);
  assert.match(renderPlace(noId), /--work-id.*reuse/i);
  const local = await place(d, { local: true, workId: 'task-1' }, fullHosts);
  assert.deepEqual([local.place, local.capacityReason], ['wait', 'local-capacity-unconfigured']);
  assert.match(local.why, /local tools or state/);
  configure(d, { provision: provisioner({ local: true }) });
  assert.equal((await place(d, { local: true, workId: 'task-1' }, fullHosts)).place, 'provision');
  assert.equal((await place(d, { miniOnly: true, workId: 'task-1' }, fullHosts)).place, 'wait');
});

test('unavailable configured billing still checks owner hosts before offering new capacity', async () => {
  const d = fresh();
  configure(d, { billing: { example: { includedCents: 1000 } }, hosts: [extraHost(d)], provision: provisioner() });
  const r = await place(d, { repo: 'example/project', workId: 'task-1' }, { ...fullHosts, usage: async () => null });
  assert.equal(r.place, 'host');
  assert.equal(r.host, 'spare');
  assert.match(r.cloud.note, /reserveCents/);
});

test('configured host order, local eligibility and freshness are explicit without a host count limit', async () => {
  const d = fresh();
  const hosts = Array.from({ length: 80 }, (_, i) => extraHost(d, `spare-${i}`));
  for (const h of hosts.slice(0, -1)) fs.writeFileSync(h.heartbeat, JSON.stringify({ at: ago(1), available: false }));
  configure(d, { hosts });
  blockCloud(d);
  assert.equal((await place(d, {}, fullHosts)).host, 'spare-79');
  assert.equal((await place(d, { local: true }, fullHosts)).place, 'wait');
  hosts[79].local = true;
  configure(d, { hosts });
  assert.equal((await place(d, { local: true }, fullHosts)).host, 'spare-79');
  for (const snapshot of [
    { at: ago(3), available: true }, { at: ago(-1), available: true }, { available: true },
    { at: ago(1), available: 'true' }, { at: ago(1), available: true, error: 'private details' },
    null, '{',
  ]) {
    fs.writeFileSync(hosts[79].heartbeat, typeof snapshot === 'string' ? snapshot : JSON.stringify(snapshot));
    const r = await place(d, {}, fullHosts);
    assert.equal(r.place, 'wait', JSON.stringify(snapshot));
    assert.doesNotMatch(JSON.stringify(r), /private details/);
  }
  fs.unlinkSync(hosts[79].heartbeat);
  assert.equal((await place(d, {}, fullHosts)).place, 'wait');
  fs.writeFileSync(hosts[79].heartbeat, JSON.stringify({ at: ago(2), available: true }));
  assert.equal((await place(d, {}, fullHosts)).host, 'spare-79', 'the freshness boundary is inclusive');
  fs.writeFileSync(hosts[0].heartbeat, JSON.stringify({ at: ago(1), available: true }));
  assert.equal((await place(d, {}, fullHosts)).host, 'spare-0', 'configuration order breaks ties');
  assert.equal((await place(d, {}, { ...fullHosts, mini: () => ({ open: true, why: 'room' }) })).place, 'mini');
  assert.equal((await place(d, {}, { ...fullHosts, laptop: async () => beat() })).place, 'laptop');
});

test('invalid capacity config fails explicitly and mini-only bypasses extra hosts', async () => {
  const d = fresh();
  const h = extraHost(d);
  for (const cfg of [
    [], false, '', 42,
    { hosts: {} }, { hosts: [null] }, { hosts: [h, h] }, { hosts: [{ ...h, id: '' }] },
    { hosts: [{ ...h, heartbeat: 1 }] }, { hosts: [{ ...h, start: [] }] },
    { hosts: [{ ...h, local: 'true' }] }, { provision: null }, { provision: provisioner({ idempotent: false }) },
    { provision: provisioner({ command: ['ensure', '--id={workId}'] }) },
    { provision: provisioner({ command: ['{workId}'] }) },
    { provision: provisioner({ command: ['ensure', 1, '{workId}'] }) },
  ]) {
    configure(d, cfg);
    await assert.rejects(place(d, { local: true }, fullHosts), { code: 'place-config' }, JSON.stringify(cfg));
  }
  assert.equal((await place(d, { miniOnly: true }, fullHosts)).place, 'wait');
  configure(d, {});
  for (const workId of ['', ' ', 'id\nnext', 42]) {
    await assert.rejects(place(d, { workId }, fullHosts), { code: 'place-work-id' });
  }
});

test('printed commands quote executable names and preserve literal shell-sensitive work IDs', async () => {
  const d = fresh(), workId = "task 'one'; $(not-a-shell) <id>";
  configure(d, { provision: provisioner({ command: ['if', '{workId}'], local: true }) });
  const r = await place(d, { local: true, workId }, fullHosts);
  const command = renderPlace(r).split('\n').find((l) => l.startsWith('  provision (POSIX shell): ')).slice('  provision (POSIX shell): '.length);
  assert.ok(command.startsWith("'if' "), command);
  if (process.platform !== 'win32') {
    const bin = path.join(d.state, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'if'), '#!/bin/sh\nprintf "%s" "$1"\n', { mode: 0o755 });
    const called = spawnSync('/bin/sh', ['-c', command], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
    assert.equal(called.status, 0, called.stderr);
    assert.equal(called.stdout, workId);
  }
});

test('concurrent requests and externally repeated fake provisioning reuse one fake machine per work ID', async () => {
  const d = fresh(), machines = path.join(d.state, 'machines');
  fs.mkdirSync(machines);
  const script = path.join(d.state, 'fake-provisioner.mjs');
  fs.writeFileSync(script, `import fs from 'node:fs'; import path from 'node:path';
    const [dir, id] = process.argv.slice(2);
    const machine = path.join(dir, encodeURIComponent(id));
    fs.mkdirSync(machine, { recursive: true });
    console.log(JSON.stringify({ machine }));`);
  configure(d, { provision: provisioner({ command: [process.execPath, script, machines, '{workId}'] }) });
  blockCloud(d);
  const workId = "task 'one'; $(not-a-shell)";
  const results = await Promise.all(Array.from({ length: 4 }, () => place(d, { workId }, fullHosts)));
  assert.equal(fs.readdirSync(machines).length, 0);
  const run = ([program, ...args]) => new Promise((resolve, reject) => execFile(program, args, (err, stdout) => err ? reject(err) : resolve(JSON.parse(stdout))));
  const made = await Promise.all(results.map((r) => run(r.provision.command)));
  assert.ok(made.every((v) => v.machine === made[0].machine));
  assert.deepEqual(fs.readdirSync(machines), [encodeURIComponent(workId)]);
  const other = await place(d, { workId: 'task-two' }, fullHosts);
  assert.notDeepEqual(other.provision.command, results[0].provision.command);
  await run(other.provision.command);
  assert.equal(fs.readdirSync(machines).length, 2);
});

test('capacity help, text, JSON, failures and concurrent CLI requests agree without executing commands', async () => {
  const home = tmp('place-capacity-cli-'), d = { state: stateDir(home) };
  fs.mkdirSync(d.state, { recursive: true });
  const bin = path.resolve(import.meta.dirname, '../bin/shepherd.mjs');
  const config = path.join(d.state, 'place.json'), marker = path.join(d.state, 'must-not-run');
  const command = [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '')`, '{workId}'];
  const env = { ...process.env, HOME: home, USERPROFILE: home, SHEPHERD_PLACE_CONFIG: config };
  const run = (...args) => spawnSync(process.execPath, [bin, ...args], { env, encoding: 'utf8' });
  const ask = (...args) => run('place', '--local', ...args);
  const host = extraHost(d, 'spare', { local: true, start: command });
  fs.writeFileSync(host.heartbeat, JSON.stringify({ at: new Date().toISOString(), available: true }));
  configure(d, { hosts: [host], provision: provisioner({ command, local: true }) });
  const offered = ask('--json');
  assert.equal(offered.status, 0, offered.stderr);
  assert.equal(JSON.parse(offered.stdout).host, 'spare');
  assert.match(ask().stdout, /start on spare/);
  assert.equal(fs.existsSync(marker), false, 'host start is advisory too');
  fs.writeFileSync(host.heartbeat, JSON.stringify({ at: new Date().toISOString(), available: false }));
  const workId = "work 'one'; $notShell";
  const cliAsk = () => new Promise((resolve, reject) => execFile(process.execPath,
    [bin, 'place', '--local', '--work-id', workId, '--json'], { env }, (err, stdout) => err ? reject(err) : resolve(JSON.parse(stdout))));
  const concurrent = await Promise.all(Array.from({ length: 4 }, cliAsk));
  assert.ok(concurrent.every((r) => r.place === 'provision' && r.workId === workId));
  assert.ok(concurrent.every((r) => JSON.stringify(r.provision) === JSON.stringify(concurrent[0].provision)));
  assert.deepEqual(concurrent[0].provision.command, [...command.slice(0, -1), workId]);
  const text = ask('--work-id', workId);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /^provision: .*not run/);
  assert.match(text.stdout, /Placement ran nothing/);
  assert.equal(fs.existsSync(marker), false);
  assert.equal(ask().status, 3, 'missing work ID waits, not a misleading success');
  assert.equal(JSON.parse(ask('--json').stdout).capacityReason, 'work-id-required');
  configure(d, { hosts: [host] });
  assert.equal(JSON.parse(ask('--json').stdout).capacityReason, 'provisioning-unconfigured');
  const help = run('place', '--help'), jsonHelp = run('help', 'place', '--json');
  assert.equal(help.status, 0, help.stderr);
  assert.equal(jsonHelp.status, 0, jsonHelp.stderr);
  for (const output of [help.stdout, jsonHelp.stdout]) {
    assert.match(output, /work-id/);
    assert.match(output, /idempotent/);
    assert.match(output, /heartbeat/);
    assert.match(output, /provision/);
  }
  JSON.parse(jsonHelp.stdout);
  assert.equal(run('place', 'report', '--work-id', 'task').status, 2);
  const invalidId = ask('--work-id', '', '--json');
  assert.equal(invalidId.status, 1, invalidId.stderr);
  assert.match(invalidId.stderr, /place-work-id.*Fix:/);
  configure(d, { provision: provisioner({ idempotent: false }) });
  const invalid = ask('--json');
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /place-config.*idempotent.*Fix:/);
  fs.writeFileSync(config, '{');
  const malformed = ask();
  assert.equal(malformed.status, 1);
  assert.match(malformed.stderr, /place-config.*valid JSON/);
});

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

test('the laptop needs fresh capacity and disk space, not just a live hub', () => {
  assert.deepEqual([alive.alive, alive.eligible], [true, true]);
  assert.equal(laptopState(beat({ disk: { free_gb: 275 } }), NOW).eligible, true);
  for (const over of [
    { disk: undefined }, { disk: { free_gb: '275' } },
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
  const sample = capacity({ hold: false });
  assert.equal(laptopState(beat({ admission: sample }), NOW).eligible, true);
  for (const over of [
    { exit: 75 }, { healthy: false },
    { at: ago(3) }, { at: ago(-1) }, { at: undefined }, { hold: true, why: ['private details'] }, { hold: 'false' }, { error: 'private details' },
    { pressure: 2 }, { load5: 25 }, { cores: null }, { swapout_per_s: 101 }, { swapout_per_s: null }, { swapInsPerSec: 1000 },
    { load1: undefined, load5: 18, swapInsPerSec: 200 },
  ]) {
    const r = laptopState(beat({ admission: { ...sample, ...over } }), NOW);
    assert.deepEqual([r.alive, r.eligible], [true, false], JSON.stringify(over));
    assert.doesNotMatch(JSON.stringify(r), /private details/);
  }
  for (const over of [{ list: 'unavailable' }, { list: 'completed' }, { ...sample, pressure: 4 }, { admit: { ...sample, ok: false } }]) {
    assert.equal(laptopState(beat(over), NOW).eligible, false, JSON.stringify(over));
  }
});

test('laptop placement uses independent capacity rather than general health', async () => {
  const d = fresh();
  record(d, listed());
  const ask = (laptop, miniFree = lowBytes) => place(d, { local: true }, probes(d, laptop, miniFree));
  const room = beat({ healthy: false, windows: ['waiting'], disk: { free_bytes: 152 * GiB } });
  assert.equal((await ask(room)).place, 'laptop');
  assert.equal((await ask(room, 20 * GiB)).fallback, 'laptop');
  assert.equal(laptopState(beat({ healthy: undefined }), NOW).eligible, true);
  for (const [admission, reason] of [
    [undefined, /no fresh capacity reading/],
    [capacity({ at: ago(3) }), /no fresh capacity reading/],
    [capacity({ at: undefined }), /no fresh capacity reading/],
    [capacity({ at: new Date(NOW + 1).toISOString() }), /no fresh capacity reading/],
    [capacity({ load1: 119 }), /load 119/],
    [capacity({ pressure: 2 }), /memory pressure/],
    [capacity({ swapout_per_s: 101 }), /swap/],
    [capacity({ hold: true }), /hold/],
    [capacity({ exit: 75 }), /health check/],
    [capacity({ cores: undefined }), /core count/],
    [capacity({ load1: undefined, load5: undefined }), /load is unknown/],
    [capacity({ pressure: undefined }), /memory pressure is unknown/],
    [capacity({ swapout_per_s: undefined }), /swap rate is unknown/],
  ]) {
    const result = await ask(beat({ healthy: false, admission }));
    assert.equal(result.place, 'wait');
    assert.match(result.laptop.why, reason);
    assert.match(renderPlace(result), reason);
  }
  assert.match(laptopState(beat({ admission: undefined, admit: true, ...capacity() }), NOW).why, /no fresh capacity reading/);
  assert.match(laptopState(beat({ admit: capacity({ at: ago(3) }) }), NOW).why, /no fresh capacity reading/);
  assert.equal(laptopState(beat({ admission: capacity({ at: ago(2), load1: 35.99, load5: 24, swapout_per_s: 100 }) }), NOW).eligible, true);
  assert.match(laptopState(beat({ admission: capacity({ load1: 36 }) }), NOW).why, /load 36/);
  assert.match(laptopState(beat({ admission: capacity({ load5: 24.01 }) }), NOW).why, /load 24.01/);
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

test('a failed app readiness check rules out the mini despite a recent good listing, until the app answers again', async () => {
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
  const cfg = path.join(dir, 'override.json');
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
    fs.writeFileSync(cfg, '{');
    assert.deepEqual(await laptopBeat(d), { interval_sec: 600 }, 'a damaged primary file still falls back to the state folder');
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
const ask = (d, opts = {}) => { healthy(d); return place(d, { repo: 'example/project', ...opts }, { ...liveProbes(d, () => 256 * GiB), laptop: async () => null, ...(d.readBill && { usage: d.readBill }) }); };
// The failure's own words never reach the answer, its log or Shepherd's records.
const leaks = (d, r, ...words) => {
  const kept = ['cloud-blocks.json', 'cloud-starts.json', 'place-log.jsonl'].map((f) => { try { return fs.readFileSync(path.join(d.state, f), 'utf8'); } catch { return ''; } }).join('');
  return words.filter((w) => JSON.stringify(r).includes(w) || renderPlace(r).includes(w) || kept.includes(w));
};
// The real shape of a provisioning failure: a 500 from the billing step, which says nothing about spent compute.
const PROVISIONING_500 = "Couldn't provision a GitHub Sandbox for the cloud session: Could not complete the Sandbox billing request: github API request failed (500): sandbox provisioning failed";
const USED_MINUTES = 'All 500 included compute minutes are used up';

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
    ['500 included compute minutes', 'an error Shepherd does not recognise'],
    ['500 included compute minutes; repository disk quota exceeded', 'an error Shepherd does not recognise'],
    ['500 included compute minutes are not used up', 'an error Shepherd does not recognise'],
    ['Not all 500 included compute minutes are used up', 'an error Shepherd does not recognise'],
    ['30 of 500 included compute minutes are used up', 'an error Shepherd does not recognise'],
    [`HTTP 429: ${USED_MINUTES}`, 'a rate or model limit'],
    [`HTTP 503: ${USED_MINUTES}`, 'a server error'],
    [`ECONNRESET: ${USED_MINUTES}`, 'a network error'],
    [`Cancelled: ${USED_MINUTES}`, 'a cancellation'],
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
  coordinator(d.copilotHome, 'coord', { starts: [
    { call: 'c1', asked: NOW - 6 * MIN, end: failed('403 Forbidden: cloud sandboxes are not enabled for this repository', NOW - 5 * MIN) },
    { call: 'later', asked: NOW - 3 * MIN, end: answered(NOW - MIN) },
  ] });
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

test('used-up included compute minutes close only the billed owner until the UTC reset', async () => {
  const now = Date.parse('2026-12-28T12:00:00Z');
  const reset = Date.parse('2027-01-01T00:00:00Z');
  const d = withHome(now);
  coordinator(d.copilotHome, 'coord', { starts: [{ call: 'minutes', asked: now - 2 * MIN, end: failed(USED_MINUTES, now - MIN) }] });
  const r = await ask(d, { repo: 'example/another' });
  assert.deepEqual([r.place, r.cloud.owner, r.cloud.reason, r.cloud.until], ['mini', 'example', 'spent', reset]);
  assert.deepEqual(leaks(d, r, 'All 500', 'compute minutes', 'used up'), []);
  assert.equal((await ask(d, { repo: 'other/project' })).place, 'cloud');
  assert.equal((await ask({ ...d, now: () => reset })).place, 'cloud');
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
  const shorter = blockCloud(d);
  assert.deepEqual([shorter.kept, shorter.reason, shorter.until], [true, 'spent', b.until]);
  assert.deepEqual(cloudBlocks(d), [b]);
  assert.equal(cloudState(d, 'o/a', d.now() + 61 * MIN).reason, 'spent');
  clearCloud(d);
  d.now = () => Date.parse('2026-12-20T15:10:00Z');
  coordinator(d.copilotHome, 'coord', { repository: null, starts: [{ call: 'c10', asked: d.now() - 3 * MIN, end: failed('403 Forbidden', d.now() - 2 * MIN) }] });
  await ask(d);
  blockCloud(d, { minutes: 5 });
  assert.equal(cloudState(d, 'example/project').reason, 'refused', 'the refusal a start recorded stays under a shorter by-hand block');
  assert.match(decide({ laptop: silent, cloud: cloudState(d, 'example/project') }).why, /^cloud refused a start at 2026-12-20 15:08 UTC/);
});

test('manual blocks can extend one owner without changing other scopes or restoring a cleared refusal', async () => {
  const d = withHome();
  blockCloud(d, { owner: 'Example', minutes: 90 });
  blockCloud(d, { owner: 'example', minutes: 5 });
  assert.equal(cloudState(d, 'example/b').minutesLeft, 90);
  assert.equal(cloudState(d, 'different/b').blocked, false);
  blockCloud(d, { owner: 'example', minutes: 120 });
  assert.equal(cloudState(d, 'EXAMPLE/b').minutesLeft, 120);
  assert.equal(cloudBlocks(d).length, 1);
  blockCloud(d, { repo: 'example/a', minutes: 10 });
  blockCloud(d, { owner: 'different', spent: true });
  coordinator(d.copilotHome, 'coord', { starts: [{ call: 'before', asked: NOW - MIN, end: failed('403 Forbidden', NOW) }] });
  clearCloud(d, { owner: 'EXAMPLE' });
  assert.equal((await ask(d, { repo: 'example/b' })).place, 'cloud');
  assert.equal(cloudState(d, 'example/a').minutesLeft, 10);
  assert.equal(cloudState(d, 'different/b').reason, 'spent');
});

test('an invalid duration cannot replace a valid block with an unusable deadline', () => {
  const d = fresh();
  const spent = blockCloud(d, { spent: true });
  for (const minutes of [1e308, NaN, 2e11, -1]) {
    assert.throws(() => blockCloud(d, { minutes }), /minutes/);
    assert.deepEqual(cloudBlocks(d), [spent]);
  }
});

test('a bare cloud-blocked keeps the reset even in the final hour, unless a longer duration is explicit', () => {
  const d = withHome(Date.parse('2026-12-31T23:30:00Z'));
  const spent = blockCloud(d, { spent: true });
  assert.deepEqual(blockCloud(d), { ...spent, kept: true });
  assert.equal(cloudState(d, 'example/project', spent.until).blocked, false);
  assert.equal(blockCloud(d, { minutes: 60 }).until, Date.parse('2027-01-01T00:30:00Z'));
});

test('a competing cloud writer retries after the active update and preserves its longer deadline', (t) => {
  const d = fresh();
  const lock = path.join(d.state, 'cloud-blocks.json.lock');
  const marker = ownedLock(lock, 'cloud');
  const spent = { repo: null, until: nextReset(NOW), reason: 'spent', at: NOW };
  const stat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (file, ...args) => {
    const result = stat(file, ...args);
    if (file === marker) {
      fs.writeFileSync(path.join(d.state, 'cloud-blocks.json'), JSON.stringify([spent]));
      fs.unlinkSync(marker);
      fs.rmdirSync(lock);
    }
    return result;
  });
  assert.equal(blockCloud(d).kept, true);
  assert.deepEqual(cloudBlocks(d), [spent]);
});

test('cloud-status only reads recorded blocks; cloud-blocked shows the effective deadline, including longer overlapping blocks', () => {
  const home = tmp('place-status-');
  const bin = path.resolve(import.meta.dirname, '../bin/shepherd.mjs');
  const run = (...args) => spawnSync(process.execPath, [bin, 'place', ...args], { env: { ...process.env, HOME: home }, encoding: 'utf8' });
  const json = (...args) => {
    const r = run(...args, '--json');
    assert.equal(r.status, 0, r.stderr + r.stdout);
    return JSON.parse(r.stdout);
  };
  assert.match(run('cloud-blocked', '--help').stdout, /cloud-status/);
  const block = json('cloud-blocked', '--spent', '--owner', 'Example');
  const until = new Date(block.until).toISOString();
  const d = { state: stateDir(home), now: Date.now };
  const file = path.join(d.state, 'cloud-blocks.json');
  const before = fs.readFileSync(file, 'utf8');
  assert.match(run('cloud-status').stdout, new RegExp(`example.*${until}`));
  assert.deepEqual(json('cloud-status', '--repo', 'elsewhere/project').blocks, []);
  assert.equal(json('cloud-status', '--repo', 'example/project').blocks[0].reason, 'spent');
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(d.state), ['cloud-blocks.json']);
  assert.equal(run('cloud-open', '--owner', 'example', '--repo', 'example/project').status, 2);
  assert.equal(run('cloud-open', '--owner', 'bad/name').status, 2);
  // Use a fixed long duration even in the last hour of the month.
  json('cloud-blocked', '--owner', 'example', '--minutes', '50000');
  const kept = json('cloud-blocked', '--owner', 'example');
  assert.equal(kept.kept, true);
  assert.match(run('cloud-blocked', '--owner', 'example').stdout, /kept.*example/i);
  const narrower = json('cloud-blocked', '--repo', 'example/project');
  assert.deepEqual([narrower.effective.owner, narrower.effective.until], ['example', kept.until]);
  assert.match(run('cloud-blocked', '--repo', 'example/project').stdout, new RegExp(`example.*${new Date(kept.until).toISOString()}`));
  const still = run('cloud-open', '--repo', 'example/project');
  assert.match(still.stdout, new RegExp(`example's repositories.*${new Date(kept.until).toISOString()}.*cloud-open --owner example`));
  const global = json('cloud-blocked', '--minutes', '60000');
  const both = run('cloud-open', '--repo', 'example/project');
  assert.match(both.stdout, new RegExp(`every repository.*${new Date(global.until).toISOString()}`));
  assert.match(both.stdout, new RegExp(`example's repositories.*${new Date(kept.until).toISOString()}.*cloud-open --owner example`));
  json('cloud-blocked', '--repo', 'example/project');
  assert.equal(json('cloud-open', '--owner', 'example').blocks.length, 2);
  assert.equal(json('cloud-open').blocks.length, 0);
});

test('shepherd place records spent compute from the app\'s own history, end to end: wait (exit 3) with the reason, then cloud-open', () => {
  const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'shepherd.mjs');
  const home = tmp('place-cli-');
  const today = new Date();
  // Just after midnight on the 1st, two minutes ago was last month, and that month's block is already over.
  const refused = Math.max(today - 2 * MIN, Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));
  coordinator(home, 'coord', { starts: [{ call: 'c12', asked: refused - MIN, end: failed('402 Payment Required: budget limit reached', refused) }] });
  const run = (...args) => spawnSync(process.execPath, [bin, 'place', ...args, '--copilot-home', home, '--json'], { encoding: 'utf8' });
  const first = run('--repo', 'example/project');
  assert.equal(first.status, 3, first.stderr);
  const answer = JSON.parse(first.stdout);
  assert.deepEqual([answer.place, answer.reason, answer.cloud.reason, answer.cloud.until], ['wait', 'no-eligible-host', 'spent', nextReset(refused)]);
  assert.match(answer.why, /^cloud's included compute is spent for example's repositories \(a cloud start was refused for it at \d{4}-\d\d-\d\d \d\d:\d\d UTC\), .*; mini unavailable: .*; laptop unavailable: no laptop heartbeat$/);
  assert.doesNotMatch(first.stdout, /Payment Required|limit reached/);
  assert.equal(run('cloud-blocked', '--spent', '--minutes', '5').status, 2, '--spent and --minutes do not go together');
  const one = spawnSync(process.execPath, [bin, 'place', 'cloud-open', '--repo', 'example/project', '--copilot-home', home], { encoding: 'utf8' });
  assert.match(one.stdout, /^example\/project has no block of its own; cloud is closed for example's repositories .*included compute spent.*; shepherd place cloud-open --owner example/);
  assert.equal(run('cloud-open').status, 0);
  const opened = run('--repo', 'example/project');
  assert.deepEqual([opened.status, JSON.parse(opened.stdout).place], [0, 'cloud']);
});

test('with cloud closed for spent compute, only a local host that qualifies and has room is chosen, or the lane waits', async () => {
  const now = Date.parse('2026-12-20T15:00:00Z');
  const spentIn = () => { const d = withHome(now); coordinator(d.copilotHome, 'coord', { starts: [{ call: 'c13', asked: now - 3 * MIN, end: failed('Usage blocked: the budget for this account has been reached', now - 2 * MIN) }] }); return d; };
  const goodBeat = { ...beat(), at: new Date(now - MIN).toISOString(), admission: capacity({ at: new Date(now - MIN).toISOString() }) };
  const staleBeat = { ...beat(), at: new Date(now - 30 * MIN).toISOString() };
  const askWith = (d, { room, laptop }) => place(d, { repo: 'example/project' }, { ...liveProbes(d, () => room), laptop: async () => laptop });
  const roomy = spentIn(); healthy(roomy);
  const mini = await askWith(roomy, { room: 256 * GiB, laptop: null });
  assert.deepEqual([mini.place, mini.cloud.reason], ['mini', 'spent']);
  const full = spentIn(); healthy(full);
  const laptop = await askWith(full, { room: 10 * GiB, laptop: goodBeat });
  assert.deepEqual([laptop.place, laptop.cloud.reason, laptop.start.route], ['laptop', 'spent', 'hub']);
  assert.match(laptop.why, /; mini unavailable: less than 20 GiB of disk space is free on the working volume; laptop: capacity confirmed; heartbeat 1 min old$/);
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

test('no cloud starts are read for --local or --mini-only', async () => {
  const d = withHome();
  healthy(d);
  const localProbes = { ...probes(d), starts: () => assert.fail('read cloud starts for a local lane') };
  for (const opts of [{ local: true }, { miniOnly: true }]) assert.equal((await place(d, opts, localProbes)).place, 'mini');
});

function billingFixture(d, { amount = 7, publicAmount = 0, privateAmount = 1.5, repos = [[{ id: 1, name: 'free', visibility: 'public' }], [{ id: 2, name: 'paid', visibility: 'private' }]], audit = [[]], actions, includedCents = 1000, reserveCents = 150, broken = false, failAt, date = '2001-09-08T00:00:00Z' } = {}) {
  const row = (product, grossAmount, repositoryName) => ({ product, grossAmount, netAmount: 0, repositoryName, organizationName: 'Example', date });
  const usage = [{ usageItems: [row('sandbox', amount), row('actions', publicAmount, 'free'), ...(actions ?? [])] },
    { usageItems: [row('Actions', privateAmount, 'example/paid'), row('packages', 100, 'paid')] }];
  const billEndpoint = `organizations/example/settings/billing/usage?year=${date.slice(0, 4)}&month=${Number(date.slice(5, 7))}`;
  let reads = 0;
  d.readBill = (owner, now, gh) => monthlyUsage(owner, now, gh, async (command, endpoint) => {
    if (command !== 'fake-gh') return null;
    if (endpoint === billEndpoint) {
      fs.appendFileSync(path.join(d.state, 'requests'), 'billing\n');
      return broken || ++reads >= failAt ? null : usage;
    }
    if (endpoint === 'orgs/example/repos?type=all&per_page=100') return repos;
    const url = new URL(endpoint, 'https://example.test');
    if (url.pathname === '/orgs/example/audit-log'
        && url.searchParams.get('phrase') === `action:repo created:>=${date.slice(0, 7)}-01`) return audit;
    return null;
  });
  fs.writeFileSync(path.join(d.state, 'place.json'), JSON.stringify({ billing: { Example: { includedCents, reserveCents, gh: 'fake-gh' } } }));
}

test('all-month public Actions do not drown out small private Actions and sandbox use', async () => {
  const d = withHome();
  billingFixture(d, { publicAmount: 158782.23, amount: 200.73, privateAmount: 28.19, includedCents: 30000, reserveCents: 3000 });
  const answer = await ask(d);
  assert.deepEqual(answer.cloud.usage, [{ owner: 'example', status: 'below', usedCents: 22892, stopCents: 27000 }]);
  assert.equal(answer.place, 'cloud');
  assert.deepEqual(cloudBlocks(d), []);
});

test('placement uses monthly sandbox and listed Actions gross charges before recommending cloud', async () => {
  const d = withHome();
  let now = NOW;
  d.now = () => now;
  billingFixture(d, { amount: 6.99 });
  assert.equal((await ask(d, { repo: 'another/project' })).place, 'cloud');
  await ask(d, { local: true });
  await ask(d, { miniOnly: true });
  assert.equal(fs.existsSync(path.join(d.state, 'requests')), false);
  const below = await ask(d);
  assert.equal(below.place, 'cloud');
  assert.deepEqual(below.cloud.usage, [{ owner: 'example', status: 'below', usedCents: 849, stopCents: 850 }]);
  now += 5 * 60000 + 1;
  billingFixture(d, { amount: 7.01 });
  const over = await ask(d, { repo: null });
  assert.deepEqual([over.place, over.cloud.owner, over.cloud.reason, over.cloud.until], ['mini', 'example', 'spent', Date.parse('2001-10-01T00:00:00Z')]);
  assert.match(over.why, /usage.*reserve.*2001-10-01/);
  assert.deepEqual(over.cloud.usage, [{ owner: 'example', status: 'reached', usedCents: 851, stopCents: 850 }]);
  assert.equal((await ask(d, { repo: 'another/project' })).place, 'cloud');
  now += 5 * 60000 + 1;
  billingFixture(d, { broken: true });
  assert.equal((await ask(d)).place, 'wait', 'even with a healthy mini, an unreadable bill waits');
  assert.equal(cloudState(d, 'example/project').blocked, true, 'an unavailable reading does not erase the block');
  assert.equal(cloudState(d, 'example/project', over.cloud.until).blocked, false);
  clearCloud(d, { owner: 'example' });
  now += 5 * 60000 + 1;
  billingFixture(d, { amount: 6.5 });
  assert.equal((await ask(d)).place, 'cloud');
  now += 5 * 60000 + 1;
  billingFixture(d);
  assert.equal((await ask(d)).cloud.usage[0].status, 'reached', 'the exact threshold counts');
  assert.equal(cloudBlocks(d).length, 1);
  assert.deepEqual(leaks(d, over, 'example/paid', 'private error', 'grossAmount'), []);
});

test('three quick placement asks reuse one bill instead of hitting a refused third read', async () => {
  const d = withHome();
  let now = NOW;
  d.now = () => now;
  billingFixture(d, { amount: 6.99, failAt: 3 });
  const first = await ask(d);
  now += 10_000;
  const second = await ask(d);
  now += 10_000;
  const third = await ask(d);
  assert.deepEqual([first.place, second.place, third.place], ['cloud', 'cloud', 'cloud']);
  assert.deepEqual([first.cloud.usage, second.cloud.usage, third.cloud.usage],
    Array(3).fill([{ owner: 'example', status: 'below', usedCents: 849, stopCents: 850 }]));
  assert.equal(fs.readFileSync(path.join(d.state, 'requests'), 'utf8').split('\n').filter((line) => line === 'billing').length, 1);
});

test('a cached exact-stop reading cannot recommend cloud after the reserve changes', async () => {
  const d = withHome();
  billingFixture(d, { amount: 6.99, failAt: 2 });
  assert.equal((await ask(d)).place, 'cloud');
  configure(d, { billing: { example: { includedCents: 1000, reserveCents: 151, gh: 'fake-gh' } } });
  const answer = await ask(d);
  assert.equal(answer.place, 'mini');
  assert.equal(answer.cloud.usage[0].status, 'reached');
  assert.equal(cloudBlocks(d)[0]?.usage, true);
  assert.equal(fs.readFileSync(path.join(d.state, 'requests'), 'utf8'), 'billing\n');
});

test('out-of-order bills at the same clock tick cannot undo the newer placement decision', async () => {
  for (const [older, newer] of [[900, 800], [800, 900]]) {
    const d = withHome();
    configure(d, { billing: { example: { includedCents: 1000, reserveCents: 150 } } });
    const repo = { repo: 'example/project' };
    let release, started;
    const waiting = new Promise((resolve) => { release = resolve; });
    const reading = new Promise((resolve) => { started = resolve; });
    const delayed = place(d, repo, { usage: async () => { started(); await waiting; return { usedCents: older, complete: true }; } });
    await reading;
    const latest = await place(d, repo, { usage: async () => ({ usedCents: newer, complete: true }) });
    release();
    const late = await delayed;
    assert.deepEqual([late.place, late.cloud.blocked, late.cloud.usage], [latest.place, latest.cloud.blocked, latest.cloud.usage]);
    assert.equal(late.cloud.usage[0].usedCents, newer);
    assert.equal(cloudBlocks(d).length, Number(newer >= 850));
    const cached = JSON.parse(fs.readFileSync(path.join(d.state, 'cloud-usage.json'), 'utf8'));
    assert.equal(cached.example.usedCents, newer);
  }
});

test('an older bill cannot record or clear spending after a newer bill fails', async () => {
  for (const [older, failure] of [[900, null], [800, { uncertain: 'visibility history is incomplete' }]]) {
    const d = withHome();
    configure(d, { billing: { example: { includedCents: 1000, reserveCents: 150 } } });
    const repo = { repo: 'example/project' };
    const existing = { repo: null, owner: 'example', reason: 'spent', usage: true, at: NOW - 1, until: nextReset(NOW) };
    if (older < 850) fs.writeFileSync(path.join(d.state, 'cloud-blocks.json'), JSON.stringify([existing]));
    let release, started;
    const waiting = new Promise((resolve) => { release = resolve; });
    const reading = new Promise((resolve) => { started = resolve; });
    const delayed = place(d, repo, { usage: async () => { started(); await waiting; return { usedCents: older, complete: true }; } });
    await reading;
    const latest = await place(d, repo, { usage: async () => failure });
    assert.equal(latest.place, 'wait');
    release();
    assert.equal((await delayed).place, 'wait');
    assert.deepEqual(cloudBlocks(d), older < 850 ? [existing] : []);
    assert.equal(fs.existsSync(path.join(d.state, 'cloud-usage.json')), false);
  }
});

test('an ask checking hosts uses the newer complete bill if it clears the calculated closure', async () => {
  const d = withHome();
  let now = NOW;
  d.now = () => now;
  configure(d, { billing: { example: { includedCents: 1000, reserveCents: 150 } } });
  let release, started;
  const waiting = new Promise((resolve) => { release = resolve; });
  const checking = new Promise((resolve) => { started = resolve; });
  const repo = { repo: 'example/project' };
  const earlier = place(d, repo, { usage: async () => ({ usedCents: 900, complete: true }),
    laptop: async () => { started(); await waiting; return null; } });
  await checking;
  now += 5 * MIN + 1;
  const later = await place(d, repo, { usage: async () => ({ usedCents: 800, complete: true }) });
  assert.equal(later.place, 'cloud');
  release();
  const prior = await earlier;
  assert.deepEqual([prior.place, prior.cloud.blocked, prior.cloud.usage[0].status], ['cloud', false, 'below']);
  assert.equal(prior.cloud.note, undefined);
  assert.equal(cloudBlocks(d).length, 0);
});

test('an unscoped ask waits if a newer failed bill supersedes an owner already checked', async () => {
  const d = withHome();
  let now = NOW;
  d.now = () => now;
  configure(d, { billing: { example: { includedCents: 1000, reserveCents: 150 }, second: { includedCents: 1000, reserveCents: 150 } } });
  let release, started;
  const waiting = new Promise((resolve) => { release = resolve; });
  const checking = new Promise((resolve) => { started = resolve; });
  const earlier = place(d, {}, { usage: async (owner) => {
    if (owner === 'second') { started(); await waiting; }
    return { usedCents: 800, complete: true };
  } });
  await checking;
  now += 5 * MIN + 1;
  assert.equal((await place(d, { repo: 'example/project' }, { usage: async () => null })).place, 'wait');
  release();
  const prior = await earlier;
  assert.equal(prior.place, 'wait');
  assert.deepEqual(prior.cloud.usage[0], { owner: 'example', status: 'unavailable' });
  assert.match(prior.why, /superseded/);
  assert.equal(cloudBlocks(d).length, 0);
});

test('a later owner in an unscoped ask cannot undo a newer scoped allowance decision', async () => {
  const d = withHome();
  const first = { includedCents: 1000, reserveCents: 150 };
  configure(d, { billing: { first, second: { includedCents: 1000, reserveCents: 50 } } });
  let release, started;
  const waiting = new Promise((resolve) => { release = resolve; });
  const checking = new Promise((resolve) => { started = resolve; });
  const earlier = place(d, {}, { usage: async (owner) => {
    if (owner === 'first') { started(); await waiting; }
    return { usedCents: owner === 'first' ? 800 : 900, complete: true };
  } });
  await checking;
  configure(d, { billing: { first, second: { includedCents: 1000, reserveCents: 150 } } });
  const later = await place(d, { repo: 'second/project' }, { usage: async () => ({ usedCents: 900, complete: true }) });
  assert.equal(later.place, 'wait');
  release();
  const prior = await earlier;
  assert.equal(prior.place, 'wait');
  assert.deepEqual(prior.cloud.usage[1], { owner: 'second', status: 'reached', usedCents: 900, stopCents: 850 });
  assert.equal(cloudBlocks(d)[0]?.owner, 'second');
});

test('a billing state write failure cannot erase an existing calculated closure', async () => {
  const d = withHome();
  const block = { owner: 'example', repo: null, reason: 'spent', usage: true, at: NOW - 1, until: nextReset(NOW) };
  fs.writeFileSync(path.join(d.state, 'cloud-blocks.json'), JSON.stringify([block]));
  fs.mkdirSync(path.join(d.state, 'cloud-usage.json'));
  billingFixture(d, { amount: 6.99 });
  const answer = await ask(d);
  assert.equal(answer.place, 'wait');
  assert.match(answer.why, /could not save monthly usage/);
  assert.deepEqual(cloudBlocks(d), [block]);
});

test('a failed calculated block write cannot publish reached usage or replace the last committed bill', async (t) => {
  const d = withHome();
  configure(d, { billing: { example: { includedCents: 1000, reserveCents: 150 } } });
  const blocks = path.join(d.state, 'cloud-blocks.json');
  const original = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === blocks) throw new Error('injected block write failure');
    return original(from, to);
  });
  let release, started;
  const waiting = new Promise((resolve) => { release = resolve; });
  const checking = new Promise((resolve) => { started = resolve; });
  const repo = { repo: 'example/project' };
  const earlier = place(d, repo, { usage: async () => { started(); await waiting; return null; } });
  await checking;
  const later = await place(d, repo, { usage: async () => ({ usedCents: 900, complete: true }) });
  release();
  for (const result of [later, await earlier]) {
    assert.equal(result.place, 'wait');
    assert.equal(result.cloud.usage[0].status, 'unavailable');
  }
  assert.deepEqual(cloudBlocks(d), []);

  t.mock.restoreAll();
  await place(d, repo, { usage: async () => ({ usedCents: 849, complete: true }) });
  configure(d, { billing: { example: { includedCents: 1000, reserveCents: 151 } } });
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === blocks) throw new Error('injected block write failure');
    return original(from, to);
  });
  const unexpectedRead = async () => { throw new Error('the cache should still be usable'); };
  assert.equal((await place(d, repo, { usage: unexpectedRead })).place, 'wait');
  t.mock.restoreAll();
  const recovered = await place(d, repo, { usage: unexpectedRead });
  assert.equal(recovered.cloud.usage[0].status, 'reached');
  assert.equal(cloudBlocks(d)[0]?.usage, true);
});

test('a pending unscoped ask does not invalidate a committed owner cache', async () => {
  const d = withHome();
  const cfg = { includedCents: 1000, reserveCents: 150 };
  configure(d, { billing: { first: cfg, second: cfg } });
  const second = { repo: 'second/project' };
  await place(d, second, { usage: async () => ({ usedCents: 800, complete: true }) });
  let release, started;
  const waiting = new Promise((resolve) => { release = resolve; });
  const checking = new Promise((resolve) => { started = resolve; });
  const earlier = place(d, {}, { usage: async (owner) => {
    assert.equal(owner, 'first');
    started();
    await waiting;
    return { usedCents: 800, complete: true };
  } });
  await checking;
  let reads = 0;
  const later = await place(d, second, { usage: async () => { reads++; return null; } });
  release();
  assert.equal((await earlier).place, 'cloud');
  assert.equal(later.place, 'cloud');
  assert.equal(reads, 0);
});

test('opening an owner invalidates a cached spent bill so a changed allowance can be read immediately', async () => {
  const d = withHome();
  billingFixture(d, { amount: 7.01 });
  assert.equal((await ask(d)).cloud.reason, 'spent');
  clearCloud(d, { owner: 'example' });
  billingFixture(d, { amount: 6.5 });
  const reopened = await ask(d);
  assert.equal(reopened.place, 'cloud');
  assert.deepEqual(reopened.cloud.usage, [{ owner: 'example', status: 'below', usedCents: 800, stopCents: 850 }]);
});

test('a failed first bill after rollover is not cached or recorded as spent, and a good reading restores cloud', async () => {
  const d = withHome(Date.parse('2001-09-30T23:59:00Z'));
  let now = d.now();
  d.now = () => now;
  billingFixture(d, { amount: 6.99, date: '2001-09-30T00:00:00Z' });
  assert.equal((await ask(d)).place, 'cloud');
  now = Date.parse('2001-10-01T00:00:00Z');
  billingFixture(d, { broken: true, date: '2001-10-01T00:00:00Z' });
  const failed = await ask(d);
  assert.equal(failed.place, 'wait');
  assert.deepEqual(failed.cloud.usage, [{ owner: 'example', status: 'unavailable' }]);
  assert.match(failed.why, /could not read monthly usage for example/);
  assert.equal(failed.cloud.blocked, false);
  assert.equal(cloudBlocks(d).length, 0);
  billingFixture(d, { amount: 6.99, date: '2001-10-01T00:00:00Z' });
  const recovered = await ask(d);
  assert.equal(recovered.place, 'cloud');
  assert.deepEqual(recovered.cloud.usage, [{ owner: 'example', status: 'below', usedCents: 849, stopCents: 850 }]);
});

test('an unscoped ask cannot carry an earlier owner’s bill across the UTC reset', async () => {
  const d = withHome();
  const reset = nextReset(NOW);
  let now = reset - 1000;
  d.now = () => now;
  configure(d, { billing: { example: { includedCents: 1000, reserveCents: 150 }, second: { includedCents: 1000, reserveCents: 150 } } });
  const answer = await place(d, {}, { usage: async (owner) => {
    if (owner === 'example') return now < reset ? { usedCents: 800, complete: true } : null;
    now = reset;
    return { usedCents: 100, complete: true };
  } });
  assert.equal(answer.place, 'wait');
  assert.match(answer.why, /billing month reset/);
  const fresh = await place(d, {}, { usage: async () => ({ usedCents: 100, complete: true }) });
  assert.equal(fresh.place, 'cloud');
  assert.equal(cloudBlocks(d).length, 0);
});

const visibilityChange = (date, previous_visibility = 'private', visibility = 'public') =>
  ({ action: 'repo.access', repo: 'example/free', repo_id: 1, created_at: Date.parse(date), previous_visibility, visibility });
const actionsRow = (date, grossAmount) =>
  ({ date, grossAmount, netAmount: 0, organizationName: 'example', repositoryName: 'free', product: 'actions' });

test('discounted Actions count on private days even for a currently public repository', async () => {
  const setup = ({ includedCents, reserveCents, publicAmount }) => {
    const d = withHome();
    billingFixture(d, { amount: 228.61, publicAmount: 158782.23, privateAmount: 0, includedCents, reserveCents,
      actions: [actionsRow('2001-09-04T00:00:00Z', publicAmount)],
      audit: [[visibilityChange('2001-09-05T12:00:00Z')]] });
    return d;
  };
  const below = await ask(setup({ includedCents: 33000, reserveCents: 3000, publicAmount: 67.95 }));
  assert.equal(below.place, 'cloud');
  assert.deepEqual(below.cloud.usage, [{ owner: 'example', status: 'below', usedCents: 29656, stopCents: 30000 }]);

  const spentHome = setup({ includedCents: 30000, reserveCents: 3000, publicAmount: 67.95 });
  const spent = await ask(spentHome);
  assert.notEqual(spent.place, 'cloud');
  assert.deepEqual(spent.cloud.usage, [{ owner: 'example', status: 'reached', usedCents: 29656, stopCents: 27000 }]);
  assert.equal(spent.cloud.reason, 'spent');
  assert.match(spent.why, /usage.*reserve/);
  const cached = await ask(spentHome);
  assert.notEqual(cached.place, 'cloud');
  assert.equal(cached.cloud.reason, 'spent');
  assert.equal(cached.cloud.usage[0].status, 'reached');

  const boundaryHome = setup({ includedCents: 30000, reserveCents: 3000, publicAmount: 41.39 });
  const boundary = await ask(boundaryHome);
  assert.notEqual(boundary.place, 'cloud');
  assert.deepEqual(boundary.cloud.usage, [{ owner: 'example', status: 'reached', usedCents: 27000, stopCents: 27000 }]);
});

test('visibility history also excludes public days for a currently private repository', async () => {
  const d = withHome();
  billingFixture(d, {
    amount: 5, publicAmount: 1, repos: [[{ id: 1, name: 'free', visibility: 'private' }, { id: 2, name: 'paid', visibility: 'private' }]],
    actions: [actionsRow('2001-09-04T00:00:00Z', 1000), actionsRow('2001-09-05T00:00:00Z', 0.25)],
    audit: [[visibilityChange('2001-09-05T00:00:00Z', 'public', 'private')]],
  });
  assert.deepEqual((await ask(d)).cloud.usage, [{ owner: 'example', status: 'below', usedCents: 775, stopCents: 850 }]);
});

test('unreconstructable visibility explains why placement waits, without a spent block', async () => {
  const change = visibilityChange('2001-09-08T12:00:00Z');
  for (const [audit, why] of [[null, 'could not read repository visibility history'],
    [[[change]], 'a billed day spans a repository visibility change'],
    [[[{ ...change, previous_visibility: undefined }]], 'repository visibility history is incomplete'],
    [[[{ ...change, visibility: 'private' }]], 'repository visibility history is inconsistent'],
    [[[{ action: 'repo.rename', repo: 'example/renamed', old_name: 'free', repo_id: 3 }]], 'a billed repository changed identity during the month']]) {
    const d = withHome();
    billingFixture(d, { amount: 100, publicAmount: 1000, audit });
    const answer = await place(d, { repo: 'example/project' }, { usage: d.readBill });
    assert.equal(answer.place, 'wait');
    assert.deepEqual(answer.cloud.usage, [{ owner: 'example', status: 'uncertain', why }]);
    assert.match(renderPlace(answer), /is uncertain.*retry shepherd place/);
    assert.equal(cloudBlocks(d).length, 0);
    assert.equal(fs.existsSync(path.join(d.state, 'cloud-usage.json')), false);
  }
});

test('use that cannot be proven free is counted, and only holds cloud when it could reach the stop', async () => {
  const renamed = { action: 'repo.rename', repo: 'example/renamed', old_name: 'free', repo_id: 3 };
  const paid = { id: 2, name: 'paid', visibility: 'private' };
  const free = { id: 1, name: 'free', visibility: 'public' };
  for (const [setup, why] of [
    [{ audit: [[visibilityChange('2001-09-08T12:00:00Z')]] }, 'a billed day spans a repository visibility change'],
    [{ audit: [[renamed]] }, 'a billed repository changed identity during the month'],
    [{ repos: [[paid]] }, 'a billed repository is missing from the repository list'],
    [{ repos: [[{ ...free, visibility: undefined }, paid]] }, 'repository visibility is unknown'],
  ]) {
    const small = withHome();
    billingFixture(small, { amount: 5, publicAmount: 1, ...setup });
    const until = nextReset(NOW);
    fs.writeFileSync(path.join(small.state, 'cloud-blocks.json'), JSON.stringify([{ repo: null, owner: 'example', reason: 'spent', usage: true, at: NOW - 1000, until }]));
    const expected = [{ owner: 'example', status: 'below', usedCents: 750, stopCents: 850, why: `at most: ${why}` }];
    for (const answer of [await ask(small), await ask(small)]) {
      assert.equal(answer.place, 'cloud', why);
      assert.deepEqual(answer.cloud.usage, expected, 'a cached answer keeps the reason too');
    }
    assert.deepEqual(cloudBlocks(small), []);

    const exact = withHome();
    billingFixture(exact, { amount: 5, publicAmount: 2, ...setup });
    const held = await ask(exact);
    assert.equal(held.place, 'wait');
    assert.deepEqual(held.cloud.usage, [{ owner: 'example', status: 'uncertain', why }]);
    assert.deepEqual(cloudBlocks(exact), []);
  }
});

test('one unsplittable day leaves the free days of a busy public repository uncounted', async () => {
  const d = withHome();
  billingFixture(d, { amount: 5, publicAmount: 158782.23,
    actions: [actionsRow('2001-09-05T00:00:00Z', 0.25)], audit: [[visibilityChange('2001-09-05T12:00:00Z')]] });
  const answer = await ask(d);
  assert.equal(answer.place, 'cloud');
  assert.deepEqual(answer.cloud.usage.map((u) => [u.status, u.usedCents]), [['below', 675]]);
});

test('a reliable correction evicts a legacy gross-total cache and removes only its calculated closure', async () => {
  for (const protectedBlock of [null, 'manual', 'manual-spent', 'refused', 'spent']) {
    const d = withHome();
    const at = NOW - 1000, until = nextReset(NOW);
    const pathToBlocks = path.join(d.state, 'cloud-blocks.json');
    const calculated = { repo: null, owner: 'example', reason: 'spent', usage: true, at, until };
    const unrelated = { ...calculated, owner: 'another' };
    const preserved = protectedBlock && {
      repo: null, owner: 'example', reason: protectedBlock === 'manual-spent' ? 'spent' : protectedBlock,
      at, until, ...(protectedBlock === 'refused' || protectedBlock === 'spent' ? { start: 'session:call' } : {}),
    };
    fs.writeFileSync(pathToBlocks, JSON.stringify([calculated, unrelated, ...[preserved].filter(Boolean)]));
    fs.writeFileSync(path.join(d.state, 'cloud-usage.json'), JSON.stringify({ example: { month: '2001-09', checkedAt: at, usedCents: 200000 } }));

    billingFixture(d, { publicAmount: 1000, audit: null });
    const uncertain = await ask(d);
    assert.equal(uncertain.cloud.usage[0].status, 'uncertain');
    assert.ok(cloudBlocks(d).some((b) => b.usage && b.owner === 'example'), 'uncertainty leaves the existing closure in place');

    billingFixture(d, { amount: 6.99, publicAmount: 1000 });
    const corrected = await ask(d);
    assert.equal(corrected.cloud.usage[0].status, 'below');
    assert.equal(corrected.place, preserved ? 'mini' : 'cloud');
    assert.deepEqual(cloudBlocks(d), [unrelated, ...[preserved].filter(Boolean)]);
  }
});

test('unreadable usage reports wait without exposing the bill or writing spending state', async () => {
  for (const options of [{ broken: true }, { amount: 'bad' }, { repos: [{ error: 'private error' }] },
    { date: '2001-09-not-a-day', amount: 100 }, { actions: [actionsRow('2001-09-04junk', 100)] },
    { actions: [actionsRow('2001-09-07T24:00:00Z', 100)] }]) {
    const d = withHome();
    billingFixture(d, options);
    const r = await ask(d);
    assert.equal(r.place, 'wait', 'unreadable configured billing waits even with a healthy mini');
    assert.deepEqual(r.cloud.usage, [{ owner: 'example', status: 'unavailable' }]);
    assert.match(renderPlace(r), /could not read.*usage.*example/);
    assert.deepEqual(leaks(d, r, 'private error', 'example/paid', 'grossAmount'), []);
    assert.equal(cloudBlocks(d).length, 0);
    assert.equal(fs.existsSync(path.join(d.state, 'cloud-usage.json')), false);
  }
  const d = withHome();
  fs.writeFileSync(path.join(d.state, 'place.json'), JSON.stringify({ billing: { example: { includedCents: 1000 } } }));
  assert.match(renderPlace(await ask(d)), /reserveCents/);
  fs.writeFileSync(path.join(d.state, 'place.json'), '{"billing":');
  await assert.rejects(ask(d), { code: 'place-config' });
});

test('an incomplete bill does not record spending even when known charges reach the stop', async () => {
  const d = withHome();
  billingFixture(d, { amount: 8.5, repos: [[]] });
  const r = await ask(d);
  assert.notEqual(r.place, 'cloud');
  assert.equal(r.cloud.blocked, false);
  assert.equal(r.cloud.usage[0].status, 'uncertain');
  assert.match(renderPlace(r), /usage.*uncertain.*missing from the repository list/);
  const broken = await place(d, { repo: 'example/project' }, { usage: async () => { throw new Error('private details'); } });
  assert.equal(broken.cloud.blocked, false);
  assert.equal(broken.cloud.usage[0].status, 'unavailable');
  assert.deepEqual(leaks(d, broken, 'private details'), []);
});

test('place CLI reads paginated fake gh responses and describes its billing statuses in help', () => {
  const home = tmp('place-billing-cli-'), d = { state: stateDir(home), now: () => Date.now() };
  fs.mkdirSync(d.state, { recursive: true });
  const preload = path.join(home, 'fake-gh.cjs');
  // Node also launches the CLI; only its child invocation of the gh "api" subcommand is the stand-in.
  fs.writeFileSync(preload, `
    const path = require('node:path');
    const kind = process.env.FAKE_BILL;
    if (kind.endsWith('-timeout')) {
      const schedule = global.setTimeout;
      // Exercise the real child timeout without waiting a minute for every failure case.
      global.setTimeout = (fn, ms, ...args) => schedule(fn, ms === 15000 || ms === 60000 ? 500 : ms, ...args);
    }
    if (path.basename(process.argv[1] || '') === 'api') {
      const [paginate, slurp, endpoint] = process.argv.slice(2);
      if (paginate !== '--paginate' || slurp !== '--slurp') process.exit(2);
      const date = new Date().toISOString().slice(0, 10);
      const send = (payload) => require('node:fs').writeSync(1, JSON.stringify(payload));
      const row = (product, grossAmount, repositoryName) => ({
        date, organizationName: 'example', product, grossAmount, netAmount: 0, repositoryName
      });
      const stall = () => {
        // Even complete-looking partial stdout must not become a spending reading.
        send([{ usageItems: [row('sandbox', 1000)] }]);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1200);
        process.exit(0);
      };
      if (endpoint.startsWith('organizations/example/settings/billing/usage?')) {
        if (kind === 'unavailable') process.exit(1);
        if (kind === 'billing-timeout') stall();
        if (kind === 'slow') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 16000);
        send([{ usageItems: [row('sandbox', kind === 'reached' ? 270 : 200.73)] },
          { usageItems: [row('actions', 158782.23, 'free'), row('actions', 28.19, 'paid')] }]);
      } else if (endpoint === 'orgs/example/repos?type=all&per_page=100') {
        if (kind === 'repos-timeout') stall();
        send([[{ id: 1, name: 'free', visibility: 'public' }], [{ id: 2, name: 'paid', visibility: 'private' }]]);
      } else if (endpoint.startsWith('orgs/example/audit-log?include=web&per_page=100&phrase=')) {
        if (kind === 'uncertain') process.exit(1);
        if (kind === 'audit-timeout') stall();
        send([[]]);
      } else { process.exit(2); }
      process.exit(0);
    }
  `);
  const config = path.join(d.state, 'place.json');
  configure(d, { billing: { example: { gh: process.execPath, includedCents: 30000, reserveCents: 3000 } } });
  const bin = path.resolve(import.meta.dirname, '../bin/shepherd.mjs');
  const run = (kind, ...args) => spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', env: {
    ...process.env, HOME: home, USERPROFILE: home, SHEPHERD_HOME: home, SHEPHERD_PLACE_CONFIG: config,
    NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require ${JSON.stringify(preload)}`].filter(Boolean).join(' '), FAKE_BILL: kind,
  } });
  const help = run('unused', 'help', 'place', '--json');
  assert.equal(help.status, 0, help.stderr);
  for (const [kind, status, code] of [
    ['unavailable', 'unavailable', 3], ['uncertain', 'uncertain', 3],
    ['billing-timeout', 'unavailable', 3], ['repos-timeout', 'unavailable', 3], ['audit-timeout', 'unavailable', 3],
    ['slow', 'below', 0], ['below', 'below', 0], ['reached', 'reached', 3],
  ]) {
    assert.match(help.stdout, new RegExp(status));
    const cache = path.join(d.state, 'cloud-usage.json');
    fs.rmSync(cache, { force: true });
    const result = run(kind, 'place', '--repo', 'example/project', '--json');
    assert.equal(result.status, code, result.stderr || result.stdout);
    const placement = JSON.parse(result.stdout);
    assert.equal(placement.cloud.usage[0].status, status);
    if (status === 'below') assert.equal(placement.cloud.usage[0].usedCents, 22892);
    if (kind === 'unavailable') assert.match(placement.why, /check gh access/);
    if (kind.endsWith('-timeout')) {
      const stage = { 'billing-timeout': 'billing usage', 'repos-timeout': 'repository list', 'audit-timeout': 'repository visibility history' }[kind];
      assert.equal(placement.place, 'wait');
      assert.match(placement.why, new RegExp('reading ' + stage + ' timed out; retry shepherd place'));
      assert.doesNotMatch(placement.why, /check gh access|uncertain/);
      assert.equal(fs.existsSync(cache), false);
      assert.deepEqual(cloudBlocks(d), []);
    }
    if (status === 'uncertain') assert.match(placement.why, /configured gh can read.*audit log.*retry shepherd place/);
    if (status === 'uncertain' || status === 'unavailable') assert.equal(placement.cloud.blocked, false);
  }
});

test('a late bill cannot undo an explicit reopening or impose the previous month’s block in the new month', async () => {
  for (const crossing of [false, true]) {
    const d = withHome();
    billingFixture(d);
    const r = await place(d, { repo: 'example/project' }, { usage: async () => {
      if (crossing) d.now = () => Date.parse('2001-10-01T00:00:00Z');
      if (!crossing) clearCloud(d, { owner: 'example' });
      return { usedCents: 900, complete: true };
    } });
    if (crossing) {
      assert.notEqual(r.place, 'cloud');
      assert.deepEqual(r.cloud.usage, [{ owner: 'example', status: 'unavailable' }], 'an old-month bill cannot clear the current-month gate');
    } else {
      assert.equal(r.place, 'cloud', 'an explicit reopening during the read wins');
      assert.equal(r.cloud.usage[0].status, 'unavailable', 'the invalidated reading is not shown as effective');
    }
    assert.equal(cloudBlocks(d).length, 0);
  }
});

test('a leftover hold.json does not hide a refused cloud start', async (t) => {
  const run = () => {
    const d = withHome();
    coordinator(d.copilotHome, 'coord', { starts: [{ call: 'h1', asked: NOW - 3 * MIN, end: failed('403 Forbidden', NOW - 2 * MIN) }] });
    return ask(d);
  };
  const clean = await run();
  assert.deepEqual([clean.place, clean.cloud.reason, clean.cloud.owner], ['mini', 'refused', 'example']);
  const file = path.join(os.homedir(), '.config', 'shepherd', 'hold.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{"what":"session histories","why":"evidence","who":"its owner"}');
  t.after(() => { fs.rmSync(file); delete process.env.SHEPHERD_HOLD_CONFIG; });
  assert.deepEqual(await run(), clean);
  process.env.SHEPHERD_HOLD_CONFIG = path.join(tmp('place-old-'), 'hold.json');
  fs.writeFileSync(process.env.SHEPHERD_HOLD_CONFIG, '{');
  assert.deepEqual(await run(), clean);
});
