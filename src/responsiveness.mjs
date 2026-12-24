// The responsiveness bar: is this Mac still answering while agents load it? Each pass takes counts-only readings:
// the load average, the memory pressure level and pages swapped in per second, how long `git rev-parse HEAD` takes in a
// few session worktrees, how long the app's socket takes to say hello, and, every LIST_EVERY_MS, how a listing of the app's
// sessions ended: completed (with its time), timed out on an open socket, or unavailable (no socket, or one that failed).
// A reading without one was not sampled. A hello is cheap for the app even when a listing is slow, so each has its own bar.
// Readings are kept for a day in
// responsiveness.jsonl (numbers only: no names, paths or session ids) and judged at the 95th percentile against a
// target: the app under 2 s, a listing under the 30 s a send waits for one, git under 1 s, memory pressure below critical,
// swap-ins under 1,000 pages a second.
// How full swap is stays in each reading for the record but is not a bar: macOS adds swap files as it needs them, so the
// percentage sits near full by design, and on this Mac it did not move with git or app slowness (correlation 0.05).
import { execFileGroup as execFile } from './group-exec.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appReady } from './socket.mjs';
import { appMemory, latestAppMemory, renderAppMemory } from './app-memory.mjs';

// The wait a read or a send gives a sidebar listing (rows.mjs) before it gives up.
export const LIST_WAIT_MS = 30000;
export const TARGETS = { appMs: 2000, listMs: LIST_WAIT_MS, gitMs: 1000, pressure: 4, swapInsPerSec: 1000 };
// A listing makes the app send every unarchived workspace, which took 39 s to over 120 s on a loaded Mac with hundreds of
// them, so the watch takes one every ten minutes, not every pass. shepherd responsiveness read always takes one.
export const LIST_EVERY_MS = 10 * 60000;
const LISTED = new Set(['completed', 'timed_out', 'unavailable']);
export const KEEP_MS = 24 * 3600000;
export const WORKTREES = 3;
export const FILE = 'responsiveness.jsonl';
const WORKTREE_SQL = "SELECT w.path AS path FROM sessions s JOIN workspaces ws ON ws.session_id = s.id JOIN worktrees w ON w.id = ws.worktree_id WHERE s.archived_at IS NULL ORDER BY s.updated_at DESC LIMIT 12";
const GIT_TIMEOUT_MS = 60000;

export function percentile(values, p) {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  return v[Math.min(v.length - 1, Math.ceil((p / 100) * v.length) - 1)];
}

const file = (d) => path.join(d.state, FILE);

export function readReadings(d, now = d.now()) {
  try {
    return fs.readFileSync(file(d), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => now - r.at <= KEEP_MS);
  } catch { return []; }
}

function record(d, reading, now) {
  try {
    const kept = [...readReadings(d, now), reading];
    fs.mkdirSync(d.state, { recursive: true });
    fs.writeFileSync(file(d), `${kept.map((r) => JSON.stringify(r)).join('\n')}\n`);
  } catch { /* a record, not a gate */ }
}

// One reading. A probe that fails records null for that number, never a guess; a git probe that times out records the timeout.
// list says whether to take a listing; by default one is taken when the last is LIST_EVERY_MS old. A listing records its
// outcome in list, and listMs only when it completed.
export async function sample(d, probes = realProbes(d), { list } = {}) {
  const at = d.now();
  const [load1] = probes.loadavg();
  const swapPct = await probes.swapPct().catch(() => null);
  const pressure = await probes.pressure().catch(() => null);
  const swapIns = await probes.swapIns().catch(() => null);
  const kept = readReadings(d, at);
  const last = kept.at(-1);
  const secs = last ? (at - last.at) / 1000 : 0;
  const swapInsPerSec = swapIns !== null && last?.swapIns != null && secs > 0 && swapIns >= last.swapIns ? Math.round((swapIns - last.swapIns) / secs) : null;
  const dirs = (await probes.worktrees().catch(() => [])).slice(0, WORKTREES);
  const gitMs = [];
  for (const dir of dirs) { const ms = await probes.gitMs(dir).catch(() => null); if (ms !== null) gitMs.push(ms); }
  const appMs = await probes.appMs().catch(() => null);
  const reading = { at, load1: Math.round(load1 * 10) / 10, cores: probes.cores(), swapPct, pressure, swapIns, swapInsPerSec, gitMs, appMs };
  const lastList = kept.findLast((r) => LISTED.has(r.list));
  if (probes.listing && (list ?? (!lastList || at - lastList.at >= LIST_EVERY_MS))) {
    const l = await probes.listing().catch(() => ({ list: 'unavailable' }));
    reading.list = LISTED.has(l?.list) ? l.list : 'unavailable';
    if (reading.list === 'completed' && Number.isFinite(l.ms)) reading.listMs = l.ms;
  }
  if (probes.appMemory) reading.appMemory = await probes.appMemory().catch(() => null);
  record(d, reading, at);
  return reading;
}

export async function status(d, read, probes) {
  const readings = readReadings(d);
  const reading = read ? await sample(d, probes, { list: true }) : null;
  // A fresh reading is still useful if the cache is unwritable.
  if (reading) readings.push(reading);
  return { ...judge(readings), reading };
}

// The verdict over the readings kept: p95 of git and app answer times, of completed listing times, the worst recent load,
// memory pressure and swap-in rate, and which targets are missed. A listing that timed out is a miss, never a time. Without a
// listing that completed or timed out there is no evidence for that bar, so the verdict is not known, never on target.
export function judge(readings, targets = TARGETS) {
  const git = percentile(readings.flatMap((r) => r.gitMs || []), 95);
  const app = percentile(readings.map((r) => r.appMs), 95);
  const outcome = (k) => readings.filter((r) => r.list === k);
  const lists = { completed: outcome('completed').filter((r) => Number.isFinite(r.listMs)).length, timedOut: outcome('timed_out').length, unavailable: outcome('unavailable').length };
  lists.sampled = lists.completed + lists.timedOut + lists.unavailable;
  const list = percentile(outcome('completed').map((r) => r.listMs), 95);
  const load = percentile(readings.map((r) => r.load1), 95);
  const swap = percentile(readings.map((r) => r.swapPct), 95);
  const pressure = percentile(readings.map((r) => r.pressure), 95);
  const swapIns = percentile(readings.map((r) => r.swapInsPerSec), 95);
  const misses = [];
  if (app !== null && app >= targets.appMs) misses.push(`the app answers in ${app} ms at p95, over ${targets.appMs} ms`);
  if (lists.timedOut) misses.push(`${lists.timedOut} of ${lists.sampled} listings did not finish within ${LIST_WAIT_MS} ms`);
  if (list !== null && list >= targets.listMs) misses.push(`the app lists its sessions in ${list} ms at p95, not under ${targets.listMs} ms`);
  const unknowns = [];
  if (!lists.completed && !lists.timedOut) {
    unknowns.push(lists.unavailable ? `no listing finished: ${lists.unavailable} could not reach the app` : 'no listing was timed in the last day');
  }
  if (git !== null && git >= targets.gitMs) misses.push(`git answers in ${git} ms at p95, over ${targets.gitMs} ms`);
  if (pressure !== null && pressure >= targets.pressure) misses.push('memory pressure is critical at p95');
  if (swapIns !== null && swapIns >= targets.swapInsPerSec) misses.push(`${swapIns} pages a second are swapped in at p95, over ${targets.swapInsPerSec}`);
  return { samples: readings.length, appP95Ms: app, listP95Ms: list, listsLate: lists.timedOut, lists, gitP95Ms: git, loadP95: load, pressureP95: pressure, swapInsP95PerSec: swapIns, swapP95Pct: swap, ok: misses.length === 0 && unknowns.length === 0 && readings.length > 0, misses, unknowns, ...latestAppMemory(readings) };
}

export function render(v) {
  if (!v.samples) return 'responsiveness: no readings yet';
  const show = (x, unit) => (x === null ? 'unknown' : `${x}${unit}`);
  return [
    `responsiveness: ${v.ok ? 'on target' : v.misses.length ? 'OVER TARGET' : 'NOT KNOWN'} (${v.samples} readings, p95)`,
    `  app answers  ${show(v.appP95Ms, ' ms')}  (target under ${TARGETS.appMs} ms; a hello, not a listing)`,
    `  app lists    ${v.listP95Ms !== null ? `${v.listP95Ms} ms` : v.lists.sampled ? 'none finished' : 'not sampled'}  (target under ${TARGETS.listMs} ms, the wait a send allows; ${v.lists.sampled ? `of ${v.lists.sampled} listings, ${v.lists.completed} finished, ${v.lists.timedOut} timed out, ${v.lists.unavailable} could not reach the app; ` : ''}one every ${LIST_EVERY_MS / 60000} min)`,
    `  git          ${show(v.gitP95Ms, ' ms')}  (target under ${TARGETS.gitMs} ms)`,
    `  load average ${show(v.loadP95, '')}`,
    `  memory       ${show(v.pressureP95, '')}  (pressure level, 1 normal, 2 warning, 4 critical; target below ${TARGETS.pressure})`,
    `  swap-ins     ${show(v.swapInsP95PerSec, ' pages/s')}  (target under ${TARGETS.swapInsPerSec})`,
    `  swap used    ${show(v.swapP95Pct, '%')}  (for the record, not a bar)`,
    ...(v.appMemory !== undefined ? [`  latest ${renderAppMemory(v.appMemory)}`] : []),
    ...v.misses.map((m) => `  miss: ${m}`),
    ...v.unknowns.map((m) => `  not known: ${m}`),
  ].join('\n');
}

const runProbe = (cmd, args, opts = {}) => new Promise((resolve, reject) => execFile(cmd, args, { timeout: GIT_TIMEOUT_MS, ...opts }, (e, out) => (e ? reject(e) : resolve(String(out)))));

export function realProbes(d, { platform = process.platform, uid = process.geteuid?.(), run = runProbe, clock = () => performance.now() } = {}) {
  return {
    appMemory: platform === 'darwin' ? () => appMemory(run, uid) : undefined,
    loadavg: () => os.loadavg(),
    cores: () => Math.max(1, os.cpus().length || 1),
    swapPct: async () => {
      const m = /total = ([\d.]+)M\s+used = ([\d.]+)M/.exec(await run('/usr/sbin/sysctl', ['-n', 'vm.swapusage']));
      return m && Number(m[1]) > 0 ? Math.round((Number(m[2]) / Number(m[1])) * 100) : null;
    },
    pressure: async () => {
      const raw = (await run('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'])).trim();
      const n = raw === '' ? NaN : Number(raw);
      return Number.isFinite(n) ? n : null;
    },
    swapIns: async () => {
      const m = /Swapins:\s+(\d+)/.exec(await run('/usr/bin/vm_stat', []));
      return m ? Number(m[1]) : null;
    },
    worktrees: async () => (await d.sql(WORKTREE_SQL)).map((r) => r.path).filter((p) => p && fs.existsSync(p)),
    gitMs: async (dir) => {
      const t = process.hrtime.bigint();
      try { await run('/usr/bin/git', ['-C', dir, 'rev-parse', 'HEAD']); } catch (e) { if (!e.killed) throw e; }
      return Math.round(Number(process.hrtime.bigint() - t) / 1e6);
    },
    // How a listing ended, from the frames alone: both lists is completed, however long it took. An open socket with no
    // lists and no error is timed out. A socket that never opened, or failed before both lists came, is unavailable.
    listing: async () => {
      let opened = false;
      const t = clock();
      const got = await d.exchange([{ type: 'list_workspaces' }, { type: 'list_general_chat_sessions' }], {
        keep: (f) => /^(server_hello|workspace_list|general_chat_sessions_list|socket_error)$/.test(String(f.type)),
        done: (_f, all) => (all.some((f) => f.type === 'workspace_list') && all.some((f) => f.type === 'general_chat_sessions_list')) || all.some((f) => f.type === 'socket_error'),
        waitMs: LIST_WAIT_MS,
        beforeSend: () => { opened = true; return true; },
      });
      if (got.some((f) => f.type === 'workspace_list') && got.some((f) => f.type === 'general_chat_sessions_list')) return { list: 'completed', ms: Math.round(clock() - t) };
      if (got.some((f) => f.type === 'socket_error')) return { list: 'unavailable' };
      return { list: opened || got.some((f) => f.type === 'server_hello') ? 'timed_out' : 'unavailable' };
    },
    appMs: async () => {
      const t = process.hrtime.bigint();
      const up = await appReady(d);
      return up ? Math.round(Number(process.hrtime.bigint() - t) / 1e6) : null;
    },
  };
}
