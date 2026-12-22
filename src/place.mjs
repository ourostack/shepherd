// Where a lane should run, by where its work belongs: a lane that needs nothing local goes to the cloud, and one that needs local
// tools or state goes to the mini (this Mac). A host is judged by whether it answers, never by a memory, swap or load reading:
// the mini is the one answering now, and the laptop is alive while its heartbeat is fresh and its hub is connected. A live
// laptop is named as where to go if a lane cannot start on the mini. Cloud 403 windows are recorded with `shepherd place
// cloud-blocked`. `report` counts where the last days' lanes ran and whether the local ones needed to.
import { execFileGroup as execFile } from './group-exec.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const LIMITS = { staleIntervals: 2, defaultIntervalSec: 600, blockMinutes: 60 };
export const PLACES = ['cloud', 'mini', 'laptop'];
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

// Whether the laptop answers: its heartbeat is fresh, its collection did not fail and its hub is connected. Nothing it reports
// about its memory, swap, load or disk is read.
export function laptopState(beat, now) {
  if (!beat || typeof beat !== 'object') return { alive: false, why: 'no laptop heartbeat' };
  const written = Date.parse(beat.at);
  if (!Number.isFinite(written)) return { alive: false, why: 'the laptop heartbeat has no time' };
  const ageMin = nonNegMins(now - written);
  if (now - written > (posNum(beat.interval_sec) ?? LIMITS.defaultIntervalSec) * LIMITS.staleIntervals * 1000) return { alive: false, why: `the laptop heartbeat is ${ageMin} min old`, ageMin };
  if (typeof beat.error === 'string' && beat.error.trim()) return { alive: false, why: `the laptop heartbeat collection failed: ${beat.error.trim()}`, ageMin };
  if (beat.hub?.connected === false) return { alive: false, why: 'the laptop is up but its hub is not connected', ageMin };
  return { alive: true, why: `laptop heartbeat ${ageMin} min old`, ageMin };
}

// The answer: one place and a one-line reason, and a live laptop as `fallback` for a lane that may run there. `local` is a lane
// that needs local tools or state; `miniOnly` needs state only the mini has.
export function decide({ local = false, miniOnly = false, laptop, cloud }) {
  if (miniOnly) return { place: 'mini', why: 'it needs state only the mini has' };
  if (!local && !cloud.blocked) return { place: 'cloud', why: 'it needs nothing local, and cloud is the default' };
  const why = [...(local ? ['it needs local tools'] : [`cloud is blocked for ${cloud.minutesLeft} more min (403)`]), 'the mini is answering'];
  if (laptop?.alive) why.push(`if it cannot start there, the laptop is alive (${laptop.why})`);
  return { place: 'mini', why: why.join('; '), ...(laptop?.alive ? { fallback: 'laptop' } : {}) };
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

export const liveProbes = (d) => ({ laptop: () => laptopBeat(d) });

export async function place(d, { repo = null, local = false, miniOnly = false } = {}, probes = liveProbes(d)) {
  const now = d.now();
  const laptop = laptopState(await probes.laptop(), now);
  const cloud = cloudState(d, repo, now);
  const answer = decide({ local, miniOnly, laptop, cloud });
  const result = { ...answer, repo, local, miniOnly, laptop, cloud, ...(answer.fallback ? { start: laptopStart(d) } : {}) };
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
  const start = r.start ? `\n  laptop start: ${r.start.command}${r.start.hub ? ` (hub device ${r.start.hub})` : ''}` : '';
  return `${r.place}: ${r.why}\n  laptop: ${r.laptop.alive ? 'alive' : 'not answering'} (${r.laptop.why}); cloud: ${r.cloud.blocked ? `blocked ${r.cloud.minutesLeft} more min` : 'open'}${start}`;
}

export function renderReport(r) {
  const head = `last ${r.days} days: ${r.lanes} lanes: ${r.cloud} cloud, ${r.mini} local on the mini, ${r.remote} on another host`;
  const mini = `local lanes: ${r.neededLocal} touched something only the mini has, ${r.couldCloud} did not (could have run in the cloud), ${r.noHistory} have no history to read`;
  const rows = r.byCoordinator.map((c) => `  ${c.coordinator.slice(0, 40)}: ${c.cloud} cloud, ${c.mini} mini (${c.neededLocal} needed, ${c.couldCloud} could-cloud, ${c.noHistory} no history), ${c.remote} other`);
  const asked = Object.entries(r.placements).map(([p, n]) => `${n} ${p}`).join(', ');
  return [head, mini, ...rows, `place answers: ${asked || 'none recorded yet'}`].join('\n');
}
