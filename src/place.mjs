// Where a lane should run: the cloud, the mini (this Mac), or the laptop, from what each can take right now. The mini is
// memory-bound, so a lane that does not need it goes to the cloud, and one that does goes to the laptop while the mini is
// loaded and the laptop has fresh admission proof (heartbeat + fresh admission/capacity reading). Inputs are counts and times
// only: the mini's memory pressure, swap-ins and load, the laptop's heartbeat and admission/capacity reading, and the cloud
// 403 windows recorded with `shepherd place cloud-blocked`. `report` counts where the last days' lanes ran and whether the
// local ones needed to.
import { execFileGroup as execFile } from './group-exec.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { memoryStress, readStress, realProbes } from './responsiveness.mjs';

export const LIMITS = {
  staleIntervals: 2,
  defaultIntervalSec: 600,
  admitFreshSec: 120,
  pressureLevel: 2,
  swapoutPerS: 100,
  load5PerCore: 2,
  blockMinutes: 60,
  minDiskGb: 10,
};
export const PLACES = ['cloud', 'mini', 'laptop'];
const BLOCKS = 'cloud-blocks.json';
const LOG = 'place-log.jsonl';
const CONFIG = 'place.json';
// ~/.config/shepherd/place.json like the other duties' config (SHEPHERD_PLACE_CONFIG overrides it); the state folder's copy is read when that is absent.
export const placeConfigFile = (env = process.env, home = os.homedir()) => env.SHEPHERD_PLACE_CONFIG || path.join(home, '.config', 'shepherd', CONFIG);
const HISTORY_READ_BYTES = 40e6;
const ADMIT_HOLD_EXIT = 75;
const DIRECT_CAPACITY_KEYS = ['pressure', 'memory_pressure', 'swapout_per_s', 'swapoutPerS', 'swapInsPerSec', 'swap_ins_per_s', 'load5', 'load1'];

// Commands and files only the mini has: a lane that touches one of these was right to run here.
const MINI_MARKERS = [/launchctl/, /data\.db/, /Library\/(Caches|LaunchAgents)/, /\bhousesitter (deploy|restart|status|doctor)/, /\bshepherd (sessions|retire|watch|status|quota|open|message|wakes|stuck|trust|sidebar)/, /\.local\/agency/, /npm (i|install) -g/, /\bsqlite3\b/];

const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } };
const at = (d, name) => path.join(d.state, name);
const laptopConfig = (d) => (readJson(placeConfigFile(), null) ?? readJson(at(d, CONFIG), {}))?.laptop;
const mins = (ms) => Math.round(ms / 60000);
const nonNegMins = (ms) => Math.max(0, mins(ms));
const finiteNum = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const posNum = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);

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

// The mini is loaded when it is short of memory (pressure, or swap-ins, see memoryStress). Swap fullness and a high load
// average alone are not signs of it: macOS keeps swap near full by design, and the mini answers fast at a load of 40 on 18 cores.
export function miniState(reading = {}) {
  const s = memoryStress(reading);
  return { pressure: s.pressure, swapInsPerSec: s.swapInsPerSec, load1: s.load1, cores: s.cores, loaded: s.stressed, why: s.why };
}

function embeddedAdmission(beat) {
  if (beat.admission && typeof beat.admission === 'object') return beat.admission;
  if (beat.admit && typeof beat.admit === 'object') return beat.admit;
  if (DIRECT_CAPACITY_KEYS.some((k) => beat[k] != null)) return beat;
  return null;
}

function staleAgeText(ageMs, limitSec) {
  const ageMin = nonNegMins(ageMs);
  const limitMin = Math.round(limitSec / 60);
  return ageMin > limitMin && limitSec % 60 === 0
    ? `${ageMin} min old, over the ${limitMin} min limit`
    : `${Math.round(ageMs / 1000)} s old, over the ${limitSec} s limit`;
}

function evaluateAdmission(raw, defaultTs, now, admitFreshSec) {
  if (!raw || typeof raw !== 'object') {
    return { status: 'unknown', why: 'the laptop admission state is unknown', admission: null };
  }
  const explicitHold = raw.hold === true || raw.admit === false || raw.ok === false;
  if (!explicitHold && typeof raw.error === 'string' && raw.error.trim()) {
    return { status: 'unknown', why: `the laptop admission state is unknown: ${raw.error.trim()}`, admission: null };
  }
  const admitTs = raw.at != null ? Date.parse(raw.at) : defaultTs;
  if (!Number.isFinite(admitTs)) {
    return { status: 'unknown', why: 'the laptop admission reading has no valid time', admission: null };
  }
  const admitAgeMs = now - admitTs;
  const admitAgeMin = nonNegMins(admitAgeMs);
  const pressure = finiteNum(raw.pressure ?? raw.memory_pressure);
  const swapoutPerSec = finiteNum(raw.swapout_per_s ?? raw.swapoutPerSec);
  const swapInsPerSec = finiteNum(raw.swapInsPerSec ?? raw.swap_ins_per_s);
  const load1 = finiteNum(raw.load1);
  const load5 = finiteNum(raw.load5);
  const cores = posNum(raw.cores);
  const busy = finiteNum(raw.busy);
  const explicitWhy = Array.isArray(raw.why)
    ? raw.why.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim())
    : typeof raw.why === 'string' && raw.why.trim()
      ? [raw.why.trim()]
      : [];
  const metricWhy = [];
  if (pressure !== null && pressure >= LIMITS.pressureLevel) {
    metricWhy.push(`memory pressure level ${pressure} (hold at ${LIMITS.pressureLevel})`);
  }
  if (swapoutPerSec !== null && swapoutPerSec > LIMITS.swapoutPerS) {
    metricWhy.push(`swapping out ${Math.round(swapoutPerSec)} pages/s (hold over ${LIMITS.swapoutPerS})`);
  }
  if (swapInsPerSec !== null) {
    const sw = memoryStress({ pressure: null, swapInsPerSec, load1, cores: cores ?? 1 });
    if (sw.stressed) metricWhy.push(sw.why);
  }
  if (load5 !== null && cores !== null && load5 > LIMITS.load5PerCore * cores) {
    metricWhy.push(`5-minute load ${Number(load5.toFixed(1))} over ${LIMITS.load5PerCore * cores}`);
  }
  const held = explicitHold || metricWhy.length > 0;
  const holdWhy = explicitHold
    ? (explicitWhy.length ? explicitWhy : metricWhy.length ? metricWhy : ['admission hold'])
    : metricWhy;
  const admission = {
    at: new Date(admitTs).toISOString(),
    ageMin: admitAgeMin,
    hold: held,
    why: holdWhy,
    pressure,
    swapoutPerSec,
    ...(swapInsPerSec !== null ? { swapInsPerSec } : {}),
    load1,
    load5,
    cores,
    ...(busy !== null ? { busy } : {}),
    ...(raw.source ? { source: String(raw.source) } : {}),
  };
  if (admitAgeMs > admitFreshSec * 1000) {
    const note = held ? `; last reading held: ${holdWhy.join('; ')}` : '';
    return { status: 'unknown', why: `the laptop admission reading is ${staleAgeText(admitAgeMs, admitFreshSec)}${note}`, admission };
  }
  if (held) {
    return { status: 'unavailable', why: `the laptop is holding new lanes: ${holdWhy.join('; ')}`, admission };
  }
  const hasMemory = pressure !== null || swapoutPerSec !== null || swapInsPerSec !== null;
  const hasLoad = (load5 !== null || load1 !== null) && cores !== null;
  if (!hasMemory && !hasLoad) {
    return { status: 'unknown', why: 'the laptop capacity is unknown: admission reading has no memory or load measurements', admission };
  }
  if (!hasMemory) {
    return { status: 'unknown', why: 'the laptop capacity is unknown: admission reading has no memory pressure or swap measurements', admission };
  }
  if (!hasLoad) {
    return { status: 'unknown', why: 'the laptop capacity is unknown: admission reading has no load measurements', admission };
  }
  const memPart = pressure !== null
    ? `memory pressure ${pressure}`
    : swapoutPerSec !== null
      ? `swapping out ${Math.round(swapoutPerSec)}/s`
      : `${swapInsPerSec} swap-ins/s`;
  const loadPart = load5 !== null
    ? `5-minute load ${Number(load5.toFixed(1))}/${LIMITS.load5PerCore * cores}`
    : `load ${Number(load1.toFixed(1))}/${cores} cores`;
  return { status: 'ready', detail: `${memPart}, ${loadPart}`, admission };
}

// The laptop's heartbeat plus fresh admission/capacity telemetry as a verdict: status is 'ready', 'unavailable', or 'unknown'.
// A fresh heartbeat alone never proves capacity; missing or stale admission data stays 'unknown' (ready: false).
export function laptopState(beat, now, opts = {}) {
  if (!beat || typeof beat !== 'object') return { ready: false, status: 'unknown', why: 'no laptop heartbeat' };
  const written = Date.parse(beat.at);
  if (!Number.isFinite(written)) return { ready: false, status: 'unknown', why: 'the laptop heartbeat has no time' };
  const intervalSec = posNum(beat.interval_sec) ?? LIMITS.defaultIntervalSec;
  const limit = intervalSec * LIMITS.staleIntervals * 1000;
  const age = now - written;
  const ageMin = nonNegMins(age);
  if (age > limit) return { ready: false, status: 'unknown', why: `the laptop heartbeat is ${ageMin} min old`, ageMin };
  if (typeof beat.error === 'string' && beat.error.trim()) {
    return { ready: false, status: 'unknown', why: `the laptop heartbeat collection failed: ${beat.error.trim()}`, ageMin };
  }
  if (beat.hub?.connected === false) return { ready: false, status: 'unavailable', why: 'the laptop is up but its hub is not connected', ageMin };
  if (beat.disk?.free_gb != null && beat.disk.free_gb < LIMITS.minDiskGb) return { ready: false, status: 'unavailable', why: `the laptop has ${beat.disk.free_gb} GB free`, ageMin };

  const admitFreshSec = posNum(opts.admitFreshSec) ?? LIMITS.admitFreshSec;
  const rawAdmit = opts.admit != null ? opts.admit : embeddedAdmission(beat);
  if (!rawAdmit) {
    if (beat.healthy === false) return { ready: false, status: 'unavailable', why: 'the laptop heartbeat reports unhealthy', ageMin };
    if (beat.hub && beat.hub.connected !== true && (beat.hub.unknown || beat.hub.error)) {
      return { ready: false, status: 'unknown', why: `the laptop hub state is unknown: ${beat.hub.unknown || beat.hub.error}`, ageMin };
    }
    return { ready: false, status: 'unknown', why: 'the laptop capacity is unknown: heartbeat has no admission or load/memory data', ageMin };
  }

  const judged = evaluateAdmission(rawAdmit, opts.admit != null ? now : written, now, admitFreshSec);
  const withAdmit = judged.admission ? { admission: judged.admission } : {};
  if (judged.status === 'unavailable') return { ready: false, status: 'unavailable', why: judged.why, ageMin, ...withAdmit };
  if (beat.healthy === false) return { ready: false, status: 'unavailable', why: 'the laptop heartbeat reports unhealthy', ageMin, ...withAdmit };
  if (judged.status === 'unknown') return { ready: false, status: 'unknown', why: judged.why, ageMin, ...withAdmit };
  if (beat.hub && beat.hub.connected !== true && (beat.hub.unknown || beat.hub.error)) {
    return { ready: false, status: 'unknown', why: `the laptop hub state is unknown: ${beat.hub.unknown || beat.hub.error}`, ageMin, ...withAdmit };
  }
  return { ready: true, status: 'ready', why: `laptop heartbeat ${ageMin} min old; ${judged.detail}`, ageMin, ...withAdmit };
}

// The answer: one place and a one-line reason. `local` is a lane that needs local tools or state; `miniOnly` needs state only the mini has.
export function decide({ local = false, miniOnly = false, mini, laptop, cloud }) {
  const done = (place, why) => ({ place, why });
  if (miniOnly) return done('mini', mini.loaded ? `it needs state only the mini has; the mini is loaded (${mini.why}), so hold other lanes if you can` : 'it needs state only the mini has');
  const parts = [];
  if (!local) {
    if (!cloud.blocked) return done('cloud', 'it needs nothing local, and cloud is the default');
    parts.push(`cloud is blocked for ${cloud.minutesLeft} more min (403)`);
  }
  const probed = mini.pressure !== null || mini.swapInsPerSec !== null;
  if (!mini.loaded) {
    const room = probed ? (local ? 'it needs local tools and the mini has room' : 'the mini has room') : (local ? 'it needs local tools (host memory probes unavailable, assuming room)' : 'host memory probes unavailable, assuming room');
    return done('mini', [...parts, room].join('; '));
  }
  const laptopStatus = laptop.status ?? (laptop.ready ? 'ready' : 'unavailable');
  if (laptop.ready && laptopStatus === 'ready') return done('laptop', [...parts, `the mini is loaded (${mini.why})`, laptop.why].join('; '));
  if (laptopStatus === 'unknown') {
    return done('mini', [...parts, `the mini is loaded (${mini.why}) and ${laptop.why}: laptop readiness is unknown, so hold other lanes or check the laptop live`].join('; '));
  }
  return done('mini', [...parts, `the mini is loaded (${mini.why}) and ${laptop.why}: no other host can take work, so hold other lanes if you can`].join('; '));
}

// The laptop heartbeat the config names: { laptop: { gist, file, gh } }, read through the gh CLI. Null when unset or unreadable.
export function laptopBeat(d) {
  const cfg = laptopConfig(d);
  if (!cfg?.gist) return Promise.resolve(null);
  return new Promise((resolve) => execFile(cfg.gh || 'gh', ['gist', 'view', cfg.gist, '-f', cfg.file || 'laptop.json'], { timeout: 20000 }, (err, out) => {
    try { resolve(err ? null : JSON.parse(String(out))); } catch { resolve(null); }
  }));
}

function parseJsonObject(out) {
  const text = String(out || '').trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].startsWith('{')) continue;
      try {
        const parsed = JSON.parse(lines[i]);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
      } catch { /* try earlier line */ }
    }
    return null;
  }
}

// Optional live remote admission probe from config: { laptop: { admit: ["cmd", ...args] } } (or a command path string).
// Matches `housesitter admit --json`: exit 0 admits, exit 75 holds (and still prints JSON on stdout). Returns null when unconfigured.
export function laptopAdmit(d) {
  const admit = laptopConfig(d)?.admit;
  const argv = Array.isArray(admit)
    ? admit.filter((x) => typeof x === 'string' && x.length > 0)
    : typeof admit === 'string' && admit.trim()
      ? [admit.trim()]
      : [];
  if (!argv.length) return Promise.resolve(null);
  return new Promise((resolve) => execFile(argv[0], argv.slice(1), { timeout: 15000 }, (err, out, stderr) => {
    if (err?.killed) return resolve({ error: 'admission probe timed out' });
    const parsed = parseJsonObject(out);
    if (parsed && (!err || err.code === ADMIT_HOLD_EXIT || parsed.hold === true || parsed.admit === false || parsed.ok === false)) {
      const now = d?.now ? d.now() : Date.now();
      return resolve({ at: new Date(now).toISOString(), ...parsed, source: parsed.source || 'live' });
    }
    if (err?.code === ADMIT_HOLD_EXIT) {
      const line = String(out || stderr || '').trim().split('\n').map((l) => l.trim()).filter(Boolean).at(-1) || '';
      const why = line.replace(/^hold:\s*/i, '').trim() || `admission probe exited ${ADMIT_HOLD_EXIT}`;
      const now = d?.now ? d.now() : Date.now();
      return resolve({ at: new Date(now).toISOString(), hold: true, why: [why], source: 'live' });
    }
    if (err) {
      const detail = String(stderr || out || '').trim().split('\n').filter(Boolean).at(-1) || err.message || `exit ${err.code ?? 'error'}`;
      return resolve({ error: detail });
    }
    return resolve({ error: 'admission probe returned invalid JSON' });
  }));
}

// How to start a lane on the laptop. The app's create_session remote_host_id cannot target it, so this is the Agency Hub route: `mac session` posts the prompt to the laptop's own Copilot app. Config: { laptop: { hub, cwd, mac } }.
export function laptopStart(d) {
  const cfg = laptopConfig(d) ?? {};
  return { route: 'hub', hub: cfg.hub ?? null, command: `${cfg.mac || './mac'} session laptop open ${cfg.cwd || '~/personal-desk'} '<prompt>' --agent desk:worker` };
}

export function liveProbes(d) {
  const base = realProbes(d);
  return { loadavg: base.loadavg, cores: base.cores, stress: () => readStress(base), laptop: () => laptopBeat(d), laptopAdmit: () => laptopAdmit(d) };
}

function canProbeAdmit(beat, now) {
  if (!beat || typeof beat !== 'object') return false;
  const written = Date.parse(beat.at);
  if (!Number.isFinite(written)) return false;
  const intervalSec = posNum(beat.interval_sec) ?? LIMITS.defaultIntervalSec;
  if (now - written > intervalSec * LIMITS.staleIntervals * 1000) return false;
  if (typeof beat.error === 'string' && beat.error.trim()) return false;
  if (beat.hub?.connected === false) return false;
  if (beat.disk?.free_gb != null && beat.disk.free_gb < LIMITS.minDiskGb) return false;
  return true;
}

export async function place(d, { repo = null, local = false, miniOnly = false } = {}, probes = liveProbes(d)) {
  const now = d.now();
  const mini = miniState(await probes.stress());
  const beat = await probes.laptop();
  const admit = probes.laptopAdmit && canProbeAdmit(beat, now)
    ? await Promise.resolve(probes.laptopAdmit()).catch((e) => ({ error: e?.message || 'admission probe failed' }))
    : null;
  const laptop = laptopState(beat, now, { admit });
  const cloud = cloudState(d, repo, now);
  const answer = decide({ local, miniOnly, mini, laptop, cloud });
  const result = { ...answer, repo, local, miniOnly, mini, laptop, cloud, ...(answer.place === 'laptop' ? { start: laptopStart(d) } : {}) };
  try {
    fs.mkdirSync(d.state, { recursive: true });
    fs.appendFileSync(at(d, LOG), `${JSON.stringify({ at: now, repo, local, miniOnly, place: answer.place, why: answer.why })}\n`);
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
  const laptopStatus = r.laptop.status ?? (r.laptop.ready ? 'ready' : 'unknown');
  const l = r.laptop.why ? `${laptopStatus} (${r.laptop.why})` : laptopStatus;
  const miniDetail = r.mini.pressure === null && r.mini.swapInsPerSec === null
    ? `memory probes unavailable, load ${r.mini.load1 ?? '?'}/${r.mini.cores} cores`
    : `memory pressure ${r.mini.pressure ?? '?'} (1 normal), ${r.mini.swapInsPerSec ?? '?'} swap-ins/s, load ${r.mini.load1 ?? '?'}/${r.mini.cores} cores`;
  return `${r.place}: ${r.why}\n  mini: ${miniDetail}; laptop: ${l}; cloud: ${r.cloud.blocked ? `blocked ${r.cloud.minutesLeft} more min` : 'open'}${r.start ? `\n  start: ${r.start.command}${r.start.hub ? ` (hub device ${r.start.hub})` : ''}` : ''}`;
}

export function renderReport(r) {
  const head = `last ${r.days} days: ${r.lanes} lanes: ${r.cloud} cloud, ${r.mini} local on the mini, ${r.remote} on another host`;
  const mini = `local lanes: ${r.neededLocal} touched something only the mini has, ${r.couldCloud} did not (could have run in the cloud), ${r.noHistory} have no history to read`;
  const rows = r.byCoordinator.map((c) => `  ${c.coordinator.slice(0, 40)}: ${c.cloud} cloud, ${c.mini} mini (${c.neededLocal} needed, ${c.couldCloud} could-cloud, ${c.noHistory} no history), ${c.remote} other`);
  const asked = Object.entries(r.placements).map(([p, n]) => `${n} ${p}`).join(', ');
  return [head, mini, ...rows, `place answers: ${asked || 'none recorded yet'}`].join('\n');
}
