// Recommend a home for a new lane. Placement reads existing health records; it never starts or stops work.
import { execFileGroup as execFile } from './group-exec.mjs';
import { FILE as READINGS, LIST_EVERY_MS, TARGETS } from './responsiveness.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const LIMITS = {
  staleIntervals: 2, defaultIntervalSec: 600, blockMinutes: 60,
  readingMs: 2 * 60000, minFreeGiB: 20, load1PerCore: 3, load5PerCore: 2,
  busySwapIns: 200, busyLoadPerCore: 1.5, swapOutsPerSec: 100,
};
export const PLACES = ['cloud', 'mini', 'laptop', 'wait'];
const BLOCKS = 'cloud-blocks.json';
const LOG = 'place-log.jsonl';
const CONFIG = 'place.json';
// ~/.config/shepherd/place.json like the other duties' config (SHEPHERD_PLACE_CONFIG overrides it); the state folder's copy is read when that is absent.
export const placeConfigFile = (env = process.env, home = os.homedir()) => env.SHEPHERD_PLACE_CONFIG || path.join(home, '.config', 'shepherd', CONFIG);
const HISTORY_READ_BYTES = 40e6;

// Commands and files only the mini has: a lane that touches one of these was right to run here.
const MINI_MARKERS = [/launchctl/, /data\.db/, /Library\/(Caches|LaunchAgents)/, /\bhousesitter (deploy|restart|status|doctor)/, /\bshepherd (sessions|retire|watch|status|quota|open|message|wakes|stuck|trust|sidebar)/, /\.local\/agency/, /npm (i|install) -g/, /\bsqlite3\b/];

const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } };
const at = (d, name) => path.join(d.state, name);
const laptopConfig = (d) => (readJson(placeConfigFile(), null) ?? readJson(at(d, CONFIG), {}))?.laptop;
const mins = (ms) => Math.round(ms / 60000);
const nonNegMins = (ms) => Math.max(0, mins(ms));
const nonnegative = (v) => Number.isFinite(v) && v >= 0;

// The 403 windows still open at `now`: { until, repo } where repo is null for a block on all repositories.
export function cloudBlocks(d, now = d.now()) {
  const raw = readJson(at(d, BLOCKS), []);
  return (Array.isArray(raw) ? raw : []).filter((b) => b && Number.isFinite(b.until) && b.until > now);
}

export function blockCloud(d, { repo = null, minutes = LIMITS.blockMinutes } = {}) {
  const now = d.now();
  const kept = cloudBlocks(d, now).filter((b) => (b.repo ?? null) !== repo);
  const block = { until: now + minutes * 60000, repo };
  fs.mkdirSync(d.state, { recursive: true });
  fs.writeFileSync(at(d, BLOCKS), `${JSON.stringify([...kept, block])}\n`);
  return block;
}

export function clearCloud(d, { repo = null } = {}) {
  const kept = cloudBlocks(d).filter((b) => repo !== null && (b.repo ?? null) !== repo);
  fs.mkdirSync(d.state, { recursive: true });
  fs.writeFileSync(at(d, BLOCKS), `${JSON.stringify(kept)}\n`);
  return kept;
}

export function cloudState(d, repo, now = d.now()) {
  const hit = cloudBlocks(d, now).filter((b) => b.repo === null || b.repo === repo).sort((a, b) => b.until - a.until)[0];
  return hit ? { blocked: true, until: hit.until, minutesLeft: mins(hit.until - now) } : { blocked: false };
}

function diskIssue(bytes, volume) {
  const where = volume ? ` on the ${volume} volume` : '';
  if (!nonnegative(bytes)) return `free disk space${where} is unknown`;
  if (bytes < LIMITS.minFreeGiB * 1024 ** 3) return `less than ${LIMITS.minFreeGiB} GiB of disk space is free${where}`;
}

// A heartbeat can supply five-minute load or swap-outs in place of the watch's load and swap-ins.
const measured = (...values) => values.some(nonnegative) && values.every((v) => v === undefined || nonnegative(v));
function overloadIssue({ load1, load5, cores, pressure, swapInsPerSec: ins, swapout_per_s: outs }) {
  const hasCores = Number.isSafeInteger(cores) && cores > 0;
  const perCore = (load) => hasCores && nonnegative(load) ? load / cores : null;
  if (perCore(load1) >= LIMITS.load1PerCore || perCore(load5) > LIMITS.load5PerCore) return 'load per core is too high';
  if (pressure === 2) return 'memory pressure warning';
  if (pressure === 4) return 'memory pressure is critical';
  if (nonnegative(outs) && outs > LIMITS.swapOutsPerSec) return 'the swap-out rate is too high';
  const busy = perCore(load1 ?? load5) >= LIMITS.busyLoadPerCore;
  if (nonnegative(ins) && (ins >= TARGETS.swapInsPerSec || (ins >= LIMITS.busySwapIns && busy))) return 'the swap-in rate is too high';
}

function capacityIssue(reading) {
  const { load1, load5, cores, pressure, swapInsPerSec: ins, swapout_per_s: outs } = reading;
  if (!Number.isSafeInteger(cores) || cores <= 0) return 'the core count is unknown';
  if (!measured(load1, load5)) return 'the load is unknown';
  const overload = overloadIssue(reading);
  if (overload) return overload;
  if (pressure !== 1) return 'memory pressure is unknown';
  if (!measured(ins, outs)) return 'the swap rate is unknown';
}

const hasListing = (r) => 'list' in r || 'listMs' in r;
function listingIssue(r, now) {
  if (!r || now - r.at > LIST_EVERY_MS + LIMITS.readingMs) return 'no recent app listing';
  if (r.list === 'timed_out') return 'the app listing timed out';
  if (r.list !== 'completed' || !nonnegative(r.listMs)) return 'the app listing is unavailable';
  if (r.listMs >= TARGETS.listMs) return 'the app listing took too long';
}

// A listing runs every ten minutes. Keep its timestamp and the latest load timestamp independently.
// An undated row needs a newer sample; it must not let a delayed write erase a more recent failure.
function currentReadings(state, now) {
  let text;
  try { text = fs.readFileSync(path.join(state, READINGS), 'utf8'); } catch { return { why: 'no responsiveness reading' }; }
  let latest, listing;
  let invalidTail = false;
  for (const line of text.split('\n')) {
    if (!line) continue;
    let r;
    try { r = JSON.parse(line); } catch { /* invalid sample */ }
    if (!Number.isSafeInteger(r?.at) || r.at > now) {
      invalidTail = true;
      continue;
    }
    if (!latest || r.at > latest.at) invalidTail = false;
    if (!latest || r.at >= latest.at) latest = r;
    if (hasListing(r) && (!listing || r.at >= listing.at)) listing = r;
  }
  if (!latest || invalidTail) return { why: 'missing or invalid reading time' };
  if (now - latest.at > LIMITS.readingMs) return { stale: true, why: 'the responsiveness reading is stale' };
  const { load1, cores, pressure, swapInsPerSec } = latest;
  return { latest, listing, capacity: { load1, cores, pressure, swapInsPerSec } };
}

// A missing reading or unreachable app rules out placement but does not prove the host is overloaded.
export function hostOverload(state, now) {
  const { capacity, stale = false } = currentReadings(state, now);
  return { overloaded: !!(capacity && overloadIssue(capacity)), stale };
}

function miniState(d, freeBytes) {
  // A checkout and the app's state can be on different filesystems.
  const checkDisk = (dir, volume) => {
    let bytes;
    try { bytes = freeBytes(dir); } catch { /* disk space unknown */ }
    return diskIssue(bytes, volume);
  };
  const disk = checkDisk(process.cwd(), 'working') || checkDisk(d.state, 'state');
  if (disk) return { open: false, why: disk };
  const now = d.now();
  const { latest, listing, capacity, why } = currentReadings(d.state, now);
  if (why) return { open: false, why };
  if ('appMs' in latest && !nonnegative(latest.appMs)) return { open: false, why: 'the app did not answer its latest hello' };
  const issue = capacityIssue(capacity) || listingIssue(listing, now);
  return issue ? { open: false, why: issue } : { open: true, why: 'within limits' };
}

const timestamp = (value) => typeof value === 'string' ? Date.parse(value) : NaN;

function laptopDiskIssue(disk, now, maxAgeMs) {
  if (disk?.error) return 'the disk space check failed';
  if (disk?.at !== undefined) {
    const at = timestamp(disk.at);
    if (!Number.isFinite(at) || at > now || now - at > maxAgeMs) return 'no fresh disk space reading';
  }
  // free_gb is rounded in decimal GB. Only the lower bound is safe when the exact byte count is absent.
  const bytes = disk?.free_bytes === undefined && nonnegative(disk?.free_gb) ? Math.max(0, disk.free_gb - 0.5) * 1e9 : disk?.free_bytes;
  return diskIssue(bytes);
}

// The normal heartbeat reports overall health. If it also carries capacity data, that evidence must
// stand on its own: a new heartbeat cannot refresh an older collection.
function laptopIssue(beat, now) {
  if (beat.healthy !== true) return beat.healthy === false ? 'the heartbeat reports unhealthy' : 'the heartbeat does not confirm health';
  for (const r of [beat, beat.admission, beat.admit === true ? undefined : beat.admit]) {
    if (r === undefined) continue;
    if (!r || typeof r !== 'object' || r.error) return 'the health check failed';
    if (r !== beat && (('exit' in r && r.exit !== 0) || ('healthy' in r && r.healthy !== true))) return 'the laptop health check did not pass';
    if (('hold' in r && r.hold !== false) || ('ok' in r && r.ok !== true) || r.admit === false) return 'the health check did not pass';
    const at = timestamp(r.at);
    const { load1, load5, cores, pressure = r.memory_pressure, swapInsPerSec = r.swap_ins_per_s, swapout_per_s = r.swapoutPerSec } = r;
    if (r !== beat || [load1, load5, pressure, swapInsPerSec, swapout_per_s].some((v) => v !== undefined)) {
      if (!Number.isFinite(at) || at > now || now - at > LIMITS.readingMs) return 'no fresh capacity reading';
      const issue = capacityIssue({ load1, load5, cores, pressure, swapInsPerSec, swapout_per_s });
      if (issue) return issue;
    }
    if (hasListing(r)) {
      const issue = listingIssue({ at, list: r.list, listMs: r.listMs }, now);
      if (issue) return issue;
    }
  }
}

export function laptopState(beat, now) {
  const offline = (why) => ({ alive: false, eligible: false, why });
  if (!beat || typeof beat !== 'object') return offline('no laptop heartbeat');
  const written = timestamp(beat.at);
  if (!Number.isFinite(written) || written > now) return offline('invalid laptop heartbeat time');
  const { interval_sec: interval = LIMITS.defaultIntervalSec } = beat;
  if (!Number.isSafeInteger(interval) || interval < 1) return offline('invalid laptop heartbeat interval');
  const ageMin = nonNegMins(now - written);
  const maxAgeMs = interval * LIMITS.staleIntervals * 1000;
  if (now - written > maxAgeMs) return { ...offline(`the laptop heartbeat is ${ageMin} min old`), ageMin };
  if (beat.error) return { ...offline('the laptop heartbeat collection failed'), ageMin };
  const disk = laptopDiskIssue(beat.disk, now, maxAgeMs);
  if (beat.hub?.connected !== true || beat.hub.error || beat.hub.unknown) {
    const why = ['no confirmed hub connection', disk].filter(Boolean).join('; ');
    return { ...offline(why), ageMin };
  }
  const issue = disk || laptopIssue(beat, now);
  return { alive: true, eligible: !issue, why: issue || `healthy heartbeat ${ageMin} min old`, ageMin };
}

const hostLabel = (name, available, why) => `${name}${available ? '' : ' unavailable'}: ${why || 'health unknown'}`;

export function renderPlacementStatus({ mini, laptop }) {
  const hosts = [hostLabel('mini', mini.open, mini.why)];
  if (laptop) hosts.push(hostLabel('laptop', laptop.eligible, laptop.why));
  return `placement: ${hosts.join('; ')}`;
}

export function decide({ local = false, miniOnly = false, mini, laptop, cloud }) {
  if (!miniOnly && !local && !cloud.blocked) return { place: 'cloud', why: 'it needs nothing local, and cloud is the default' };
  const need = miniOnly ? 'it needs state only the mini has' : local ? 'it needs local tools' : `cloud is blocked for ${cloud.minutesLeft} more min (403)`;
  const canUseLaptop = !miniOnly && laptop?.alive === true && laptop.eligible === true;
  const reasons = [need, hostLabel('mini', mini?.open === true, mini?.why)];
  const reported = laptop?.alive === true || laptop?.ageMin !== undefined;
  if (!miniOnly && (mini?.open !== true || (reported && !canUseLaptop))) {
    reasons.push(hostLabel('laptop', canUseLaptop, laptop?.why));
  }
  const why = reasons.join('; ');
  if (mini?.open === true) return { place: 'mini', why, ...(canUseLaptop ? { fallback: 'laptop' } : {}) };
  if (canUseLaptop) return { place: 'laptop', why };
  return { place: 'wait', reason: 'no-eligible-host', why };
}

// The laptop heartbeat the config names: { laptop: { gist, file, gh } }, read through the gh CLI. Null when unset or unreadable.
export function laptopBeat(d) {
  const cfg = laptopConfig(d);
  if (!cfg?.gist) return Promise.resolve(null);
  return new Promise((resolve) => execFile(cfg.gh || 'gh', ['gist', 'view', cfg.gist, '-f', cfg.file || 'laptop.json'], { timeout: 20000 }, (err, out) => {
    try { resolve(err ? null : JSON.parse(String(out))); } catch { resolve(null); }
  }));
}

// How to start a lane on the laptop. The app's create_session remote_host_id cannot target it, so this is the Agency Hub route: `mac session` posts the prompt to the laptop's own Copilot app. Config: { laptop: { hub, cwd, mac } }.
export function laptopStart(d) {
  const cfg = laptopConfig(d) ?? {};
  return { route: 'hub', hub: cfg.hub ?? null, command: `${cfg.mac || './mac'} session laptop open ${cfg.cwd || '~/personal-desk'} '<prompt>' --agent desk:worker` };
}

export const liveProbes = (d, freeBytes = (dir) => {
  const { bavail, bsize } = fs.statfsSync(dir);
  return bavail * bsize;
}) => ({ mini: () => miniState(d, freeBytes), laptop: () => laptopBeat(d) });

async function readHosts(d, probes, miniOnly) {
  let beat, state;
  if (!miniOnly) {
    try { beat = await probes.laptop?.(); } catch { /* no heartbeat */ }
  }
  try { state = await probes.mini?.(); } catch { /* no reading */ }
  const mini = typeof state?.open === 'boolean' && typeof state.why === 'string'
    ? { open: state.open, why: state.why } : { open: false, why: 'no responsiveness reading' };
  return miniOnly ? { mini } : { mini, laptop: laptopState(beat, d.now()) };
}

// Status reads the same evidence without recommending a lane or recording an ask.
export function placementStatus(d) {
  return readHosts(d, liveProbes(d), !laptopConfig(d)?.gist);
}

export async function place(d, { repo = null, local = false, miniOnly = false } = {}, probes = liveProbes(d)) {
  let cloud = cloudState(d, repo);
  let hosts = {};
  if (miniOnly || local || cloud.blocked) {
    hosts = await readHosts(d, probes, miniOnly);
    if (!local && !miniOnly) cloud = cloudState(d, repo);
  }
  const { mini, laptop = { alive: false, eligible: false, why: 'not checked' } } = hosts;
  const answer = decide({ local, miniOnly, mini, laptop, cloud });
  const start = answer.place === 'laptop' || answer.fallback ? { start: laptopStart(d) } : {};
  const result = { ...answer, repo, local, miniOnly, mini, laptop, cloud, ...start };
  try {
    fs.mkdirSync(d.state, { recursive: true });
    fs.appendFileSync(at(d, LOG), `${JSON.stringify({ at: d.now(), repo, local, miniOnly, place: answer.place, reason: answer.reason, why: answer.why })}\n`);
  } catch { /* a record, not a gate */ }
  return result;
}

export function placements(d, days = 7, now = d.now()) {
  const rows = [];
  try { for (const l of fs.readFileSync(at(d, LOG), 'utf8').split('\n').filter(Boolean)) rows.push(JSON.parse(l)); } catch { /* none yet */ }
  const recent = rows.filter((r) => now - r.at <= days * 86400000);
  const by = {};
  for (const r of recent) by[r.place] = (by[r.place] || 0) + 1;
  return by;
}

// The tool calls at the start of a lane's history, joined: the only place a mini-only command can show.
function toolCalls(file) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const buf = Buffer.alloc(Math.min(size, HISTORY_READ_BYTES));
      fs.readSync(fd, buf, 0, buf.length, 0);
      return buf.toString('utf8').split('\n').filter((l) => l.includes('"tool.execution_start"')).join('\n');
    } finally { fs.closeSync(fd); }
  } catch { return null; }
}

export const LANES = `SELECT s.id, s.execution_location AS loc, json_extract(re.kind_json, '$.envKind') AS env, coalesce(c.title, '(unnamed)') AS coord
FROM sessions s JOIN workspaces w ON w.session_id = s.id LEFT JOIN sessions c ON c.id = w.creator_session_id
LEFT JOIN remote_environments re ON re.id = CASE WHEN s.execution_location LIKE '{%' THEN json_extract(s.execution_location, '$.host_id') END
WHERE w.creator_session_id IS NOT NULL AND s.created_at > datetime('now', '-DAYS days')`;

// Where the last `days` days' lanes (sessions a coordinator started) ran, by coordinator; for the local ones, whether their
// tool calls show something only the mini has (needed) or nothing (could have run in the cloud), or there is no history to read.
export async function report(d, { days = 7 } = {}) {
  const lanes = await d.sql(LANES.replace('-DAYS', `-${Number(days)}`));
  const total = { lanes: lanes.length, cloud: 0, mini: 0, remote: 0, neededLocal: 0, couldCloud: 0, noHistory: 0 };
  const by = new Map();
  for (const l of lanes) {
    const c = by.get(l.coord) ?? { coordinator: l.coord, cloud: 0, mini: 0, remote: 0, neededLocal: 0, couldCloud: 0, noHistory: 0 };
    by.set(l.coord, c);
    const where = l.loc === 'local' || !l.loc ? 'mini' : l.env === 'managed-sandbox' ? 'cloud' : 'remote';
    c[where]++; total[where]++;
    if (where !== 'mini') continue;
    const calls = toolCalls(d.historyPath(l.id));
    const kind = calls === null ? 'noHistory' : MINI_MARKERS.some((r) => r.test(calls)) ? 'neededLocal' : 'couldCloud';
    c[kind]++; total[kind]++;
  }
  return { days, ...total, byCoordinator: [...by.values()].sort((a, b) => b.cloud + b.mini + b.remote - (a.cloud + a.mini + a.remote)), placements: placements(d, days) };
}

export function renderPlace(r) {
  const result = `${r.place}: ${r.why}`;
  if (r.place === 'wait') return `${result}\n  Try shepherd place again with the same flags after the next health check.`;
  if (!r.start) return result;
  return `${result}${r.fallback ? '; fallback: laptop' : ''}\n  laptop start: ${r.start.command}${r.start.hub ? ` (hub device ${r.start.hub})` : ''}`;
}

export function renderReport(r) {
  const head = `last ${r.days} days: ${r.lanes} lanes: ${r.cloud} cloud, ${r.mini} local on the mini, ${r.remote} on another host`;
  const mini = `local lanes: ${r.neededLocal} touched something only the mini has, ${r.couldCloud} did not (could have run in the cloud), ${r.noHistory} have no history to read`;
  const rows = r.byCoordinator.map((c) => `  ${c.coordinator.slice(0, 40)}: ${c.cloud} cloud, ${c.mini} mini (${c.neededLocal} needed, ${c.couldCloud} could-cloud, ${c.noHistory} no history), ${c.remote} other`);
  const asked = Object.entries(r.placements).map(([p, n]) => `${n} ${p}`).join(', ');
  return [head, mini, ...rows, `place answers: ${asked || 'none recorded yet'}`].join('\n');
}
