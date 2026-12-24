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
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appReady } from './socket.mjs';
import { emptyWorkspace } from './operate.mjs';
import { chatMeta, workspaceMeta } from './rows.mjs';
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

// Targets as given, with any target left out taken from TARGETS, so an omitted listing target is still enforced.
const effective = (targets) => Object.fromEntries(Object.entries(TARGETS).map(([k, v]) => [k, Number.isFinite(targets?.[k]) ? targets[k] : v]));

// The verdict over the readings kept: p95 of git and app answer times, of completed listing times, the worst recent load,
// memory pressure and swap-in rate, and which targets are missed. A listing that timed out is a miss of its own, never a
// time. A known miss is OVER TARGET. Otherwise any unavailable listing, or no listing at all in the day, leaves the verdict
// not known, never on target. A reading without a listing (between samples) counts neither way.
export function judge(readings, targets = TARGETS) {
  const t = effective(targets);
  const git = percentile(readings.flatMap((r) => r.gitMs || []), 95);
  const app = percentile(readings.map((r) => r.appMs), 95);
  const completed = readings.filter((r) => r.list === 'completed' && Number.isFinite(r.listMs));
  const timedOut = readings.filter((r) => r.list === 'timed_out').length;
  // A completed reading without its time is no evidence of completion.
  const unavailable = readings.filter((r) => r.list === 'unavailable' || (r.list === 'completed' && !Number.isFinite(r.listMs))).length;
  const lists = { completed: completed.length, timedOut, unavailable, sampled: completed.length + timedOut + unavailable };
  const list = percentile(completed.map((r) => r.listMs), 95);
  const load = percentile(readings.map((r) => r.load1), 95);
  const swap = percentile(readings.map((r) => r.swapPct), 95);
  const pressure = percentile(readings.map((r) => r.pressure), 95);
  const swapIns = percentile(readings.map((r) => r.swapInsPerSec), 95);
  const misses = [];
  if (app !== null && app >= t.appMs) misses.push(`the app answers in ${app} ms at p95, over ${t.appMs} ms`);
  if (list !== null && list >= t.listMs) misses.push(`completed listings took ${list} ms at p95, not under ${t.listMs} ms`);
  if (timedOut) misses.push(`${timedOut} of ${lists.sampled} listings timed out after ${LIST_WAIT_MS} ms`);
  if (git !== null && git >= t.gitMs) misses.push(`git answers in ${git} ms at p95, over ${t.gitMs} ms`);
  if (pressure !== null && pressure >= t.pressure) misses.push('memory pressure is critical at p95');
  if (swapIns !== null && swapIns >= t.swapInsPerSec) misses.push(`${swapIns} pages a second are swapped in at p95, over ${t.swapInsPerSec}`);
  const unknowns = [];
  if (unavailable) unknowns.push(`${unavailable} of ${lists.sampled} listings were unavailable: the app gave no usable answer`);
  if (!lists.sampled && readings.length) unknowns.push('no listing was taken in the last day');
  return { samples: readings.length, targets: t, appP95Ms: app, listP95Ms: list, listsLate: timedOut, lists, gitP95Ms: git, loadP95: load, pressureP95: pressure, swapInsP95PerSec: swapIns, swapP95Pct: swap, ok: misses.length === 0 && unknowns.length === 0 && readings.length > 0, misses, unknowns, ...latestAppMemory(readings) };
}

export function render(v) {
  if (!v.samples) return 'responsiveness: no readings yet';
  const t = v.targets ?? TARGETS;
  const show = (x, unit) => (x === null ? 'unknown' : `${x}${unit}`);
  const l = v.lists;
  const of = (n) => `${n} of ${l.sampled} listing${l.sampled === 1 ? '' : 's'}`;
  return [
    `responsiveness: ${v.misses.length ? 'OVER TARGET' : v.ok ? 'on target' : 'NOT KNOWN'} (${v.samples} readings, p95; listings: ${l.completed} completed, ${l.timedOut} timed out, ${l.unavailable} unavailable)`,
    `  app answers  ${show(v.appP95Ms, ' ms')}  (target under ${t.appMs} ms; a hello, not a listing)`,
    `  app lists    ${v.listP95Ms === null ? 'no completed listing' : `${v.listP95Ms} ms`}  (p95 of completed listings; target under ${t.listMs} ms${t.listMs === LIST_WAIT_MS ? ', the wait a send allows' : ''}; one every ${LIST_EVERY_MS / 60000} min)`,
    `  timed out    ${of(l.timedOut)}  (each one is a miss)`,
    `  unavailable  ${of(l.unavailable)}  (no usable answer, so not known)`,
    `  git          ${show(v.gitP95Ms, ' ms')}  (target under ${t.gitMs} ms)`,
    `  load average ${show(v.loadP95, '')}`,
    `  memory       ${show(v.pressureP95, '')}  (pressure level, 1 normal, 2 warning, 4 critical; target below ${t.pressure})`,
    `  swap-ins     ${show(v.swapInsP95PerSec, ' pages/s')}  (target under ${t.swapInsPerSec})`,
    `  swap used    ${show(v.swapP95Pct, '%')}  (for the record, not a bar)`,
    ...(v.appMemory !== undefined ? [`  latest ${renderAppMemory(v.appMemory)}`] : []),
    ...v.misses.map((m) => `  miss: ${m}`),
    ...v.unknowns.map((m) => `  not known: ${m}`),
  ].join('\n');
}

// A whole list the app sent without error: an array of records (empty is fine), not one page of more.
const isRecord = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const usableList = (f, key) => Array.isArray(f[key]) && f[key].every(isRecord)
  && !f.error && !f.error_code && f.ok !== false && f.success !== false && !f.partial && !f.truncated && !f.has_more && !f.next_cursor;

// The one frame that answers a list request: the reply carrying its id, else (from an app that sends no ids) an unnumbered
// one. null when none came; false when the answer is broken: under another id, sent twice, or not a usable list.
function answerTo(frames, id) {
  const key = frames[0]?.type === 'workspace_list' ? 'workspaces' : 'sessions';
  if (frames.some((f) => f.request_id && f.request_id !== id)) return false;
  const numbered = frames.filter((f) => f.request_id === id);
  const answers = numbered.length ? numbered : frames;
  if (!answers.length) return null;
  if (numbered.length > 1 || !answers.every((f) => usableList(f, key))) return false;
  return answers[0];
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
    // How a listing ended, from the frames alone, never from how long it took. Completed: each list arrived once, whole and
    // usable, as the answer to its own request (or with no request id, from an app that sends none). Timed out: an open
    // socket with no error and not both lists when the wait ran out. Unavailable: a socket that never opened or failed, an
    // error for either request, a list sent under the other request's id or twice, or one that is partial, malformed or
    // has a live session Shepherd could not name.
    listing: async () => {
      let opened = false;
      const want = { workspace_list: randomUUID(), general_chat_sessions_list: randomUUID() };
      const ids = Object.values(want);
      const ours = (f) => !f.request_id || ids.includes(f.request_id);
      const refused = (f) => f.type === 'socket_error' || (f.type === 'error' && ours(f));
      const t = clock();
      const got = await d.exchange([{ type: 'list_workspaces', request_id: want.workspace_list }, { type: 'list_general_chat_sessions', request_id: want.general_chat_sessions_list }], {
        keep: (f) => f.type === 'server_hello' || f.type === 'socket_error' || (/^(workspace_list|general_chat_sessions_list|error)$/.test(String(f.type)) && ours(f)),
        done: (_f, all) => all.some(refused) || (all.some((f) => f.type === 'workspace_list') && all.some((f) => f.type === 'general_chat_sessions_list')),
        waitMs: LIST_WAIT_MS,
        beforeSend: () => { opened = true; return true; },
      });
      const ms = Math.round(clock() - t);
      if (got.some(refused)) return { list: 'unavailable' };
      const lists = Object.entries(want).map(([type, id]) => answerTo(got.filter((f) => f.type === type), id));
      if (lists.includes(false)) return { list: 'unavailable' };
      if (lists.every(Boolean)) {
        const [workspaces, chats] = lists;
        const live = (items) => items.filter((x) => !x.archivedAt);
        const named = live(workspaces.workspaces).every((w) => workspaceMeta(w) || emptyWorkspace(w, true)) && live(chats.sessions).every((c) => chatMeta(c));
        return named ? { list: 'completed', ms } : { list: 'unavailable' };
      }
      return { list: opened || got.some((f) => f.type === 'server_hello') ? 'timed_out' : 'unavailable' };
    },
    appMs: async () => {
      const t = process.hrtime.bigint();
      const up = await appReady(d);
      return up ? Math.round(Number(process.hrtime.bigint() - t) / 1e6) : null;
    },
  };
}
