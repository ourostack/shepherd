// Recommend a home for a new lane. Placement reads existing health records; it never starts or stops work. Before it
// answers, it records a cloud block for a cloud start the app recorded as refused or as finding the included compute spent.
import { execFileGroup as execFile } from './group-exec.mjs';
import { FILE as READINGS, LIST_EVERY_MS, TARGETS } from './responsiveness.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readTail } from './history.mjs';
import { ownedLock } from './store.mjs';
import { ShepherdError } from './error.mjs';
import { monthlyUsage } from './cloud-usage.mjs';
import { BLOCKS, FOLLOW_UP, cloudBlocks, holds, ownerOf, warnCoordinators } from './cloud-followup.mjs';
export { cloudBlocks };

export const LIMITS = {
  staleIntervals: 2, defaultIntervalSec: 600, blockMinutes: 60,
  readingMs: 2 * 60000, minFreeGiB: 20, load1PerCore: 3, load5PerCore: 2,
  busySwapIns: 200, busyLoadPerCore: 1.5, swapOutsPerSec: 100,
};
// Cloud starts are read from histories changed in the last lookback (newest first, at most `files`, the last `tailBytes`
// of each); a judged start is remembered for `keepHours`.
export const CLOUD_START = { lookbackMinutes: 180, files: 60, tailBytes: 1024 * 1024, keepHours: 24 };
export const PLACES = ['cloud', 'mini', 'laptop', 'host', 'provision', 'wait'];
const STARTS = 'cloud-starts.json';
const BILLING_CACHE = 'cloud-usage.json';
const BILLING_CACHE_MS = 5 * 60000;
const BILLING_CACHE_VERSION = 2;
const REASONS = ['manual', 'refused', 'spent'];
const BLOCKING = ['refused', 'spent'];
const LOG = 'place-log.jsonl';
const CONFIG = 'place.json';
// ~/.config/shepherd/place.json like the other duties' config (SHEPHERD_PLACE_CONFIG overrides it); the state folder's copy is read when that is absent.
export const placeConfigFile = (env = process.env, home = os.homedir()) => env.SHEPHERD_PLACE_CONFIG || path.join(home, '.config', 'shepherd', CONFIG);
const HISTORY_READ_BYTES = 40e6;

// Commands and files only the mini has: a lane that touches one of these was right to run here.
const MINI_MARKERS = [/launchctl/, /data\.db/, /Library\/(Caches|LaunchAgents)/, /\bhousesitter (deploy|restart|status|doctor)/, /\bshepherd (sessions|retire|watch|status|quota|open|message|wakes|stuck|trust|sidebar)/, /\.local\/agency/, /npm (i|install) -g/, /\bsqlite3\b/];

const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } };
const writeJson = (d, name, value) => {
  fs.mkdirSync(d.state, { recursive: true });
  const tmp = `${at(d, name)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value)}\n`);
  fs.renameSync(tmp, at(d, name));
};
function clearUsageCache(d, owner) {
  try {
    const cache = readJson(at(d, BILLING_CACHE), {});
    if (!isRecord(cache)) return;
    if (owner) delete cache[owner];
    else for (const key of Object.keys(cache)) delete cache[key];
    writeJson(d, BILLING_CACHE, cache);
  } catch { /* an explicit reopening still takes effect if cache cleanup fails */ }
}
const at = (d, name) => path.join(d.state, name);
function placeConfig(d) {
  for (const file of [placeConfigFile(), at(d, CONFIG)]) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) {
      if (error.code !== 'ENOENT') throw new ShepherdError({ code: 'place-config', problem: 'could not read place.json', fix: 'have the owner check that place.json is readable and valid JSON, then retry shepherd place' });
    }
  }
  return {};
}
const laptopConfig = (d) => (readJson(placeConfigFile(), null) ?? readJson(at(d, CONFIG), {}))?.laptop;
const mins = (ms) => Math.round(ms / 60000);
const nonNegMins = (ms) => Math.max(0, mins(ms));
const nonnegative = (v) => Number.isFinite(v) && v >= 0;
const isRecord = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const utc = (ms) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const commandLine = (words) => words.map((word, i) => i > 0 && /^[A-Za-z0-9_./:@,=+-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`).join(' ');

const printable = (v) => typeof v === 'string' && v.trim().length > 0 && !/[\u0000-\u001f\u007f-\u009f]/.test(v);
const argv = (v) => Array.isArray(v) && v.length > 0 && v.every((word) => typeof word === 'string' && !/[\u0000-\u001f\u007f-\u009f]/.test(word)) && printable(v[0]);
function capacityConfig(d) {
  const cfg = placeConfig(d) ?? {};
  const invalid = (field, expected) => { throw new ShepherdError({ code: 'place-config', problem: `${field} in place.json ${expected}`, fix: 'have the owner correct place.json, then retry shepherd place' }); };
  if (!isRecord(cfg)) invalid('the configuration', 'must be an object');
  if (cfg.hosts !== undefined) {
    if (!Array.isArray(cfg.hosts)) invalid('hosts', 'must be an array');
    const ids = new Set();
    for (const [i, h] of cfg.hosts.entries()) {
      if (!isRecord(h) || !printable(h.id) || ids.has(h.id)) invalid(`hosts[${i}].id`, 'must be a unique, nonempty printable ID');
      ids.add(h.id);
      if (!printable(h.heartbeat) || !path.isAbsolute(h.heartbeat)) invalid(`hosts[${i}].heartbeat`, 'must be an absolute path to a capacity snapshot');
      if (!argv(h.start)) invalid(`hosts[${i}].start`, 'must be a program and string arguments');
      if (h.local !== undefined && typeof h.local !== 'boolean') invalid(`hosts[${i}].local`, 'must be true or false');
    }
  }
  if (cfg.provision !== undefined) {
    const p = cfg.provision;
    if (!isRecord(p) || !argv(p.command) || !p.command.slice(1).includes('{workId}')
      || p.command.some((v) => v.includes('{workId}') && v !== '{workId}') || p.command[0] === '{workId}') {
      invalid('provision.command', 'must be a program and string arguments, including {workId} as a whole argument');
    }
    if (p.idempotent !== true) invalid('provision.idempotent', 'must be true: the owner must ensure concurrent calls with the same work ID return the same machine');
    if (p.local !== undefined && typeof p.local !== 'boolean') invalid('provision.local', 'must be true or false');
  }
  return { hosts: cfg.hosts, provision: cfg.provision };
}

function configuredHosts(config, now, local) {
  return config.map((h) => {
    const state = (eligible, why) => ({ id: h.id, local: h.local === true, eligible, why });
    if (local && h.local !== true) return state(false, 'this host is not configured for local tools or state');
    let beat;
    try { beat = JSON.parse(fs.readFileSync(h.heartbeat, 'utf8')); } catch {
      return state(false, 'could not read capacity snapshot; have the owner refresh it');
    }
    if (!isRecord(beat) || typeof beat.available !== 'boolean' || beat.error) return state(false, 'invalid capacity snapshot; have the owner refresh it');
    const at = timestamp(beat.at);
    if (!Number.isFinite(at) || at > now || now - at > LIMITS.readingMs) return state(false, 'no fresh capacity snapshot; have the owner refresh it');
    return state(beat.available, beat.available ? `owner reports room; capacity reading ${nonNegMins(now - at)} min old` : 'owner reports no room');
  });
}

// The included compute resets at the start of the billing cycle, 00:00 UTC on the 1st of each month for metered products.
export const nextReset = (ms) => { const t = new Date(ms); return Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 1); };

const sameScope = (a, b) => (a.repo ?? null) === (b.repo ?? null) && (a.owner ?? null) === (b.owner ?? null);

// Atomic rename alone lets a simultaneous shorter request overwrite a longer one it never saw.
function updateBlocks(d, update) {
  fs.mkdirSync(d.state, { recursive: true });
  const lock = at(d, `${BLOCKS}.lock`);
  let marker;
  const deadline = performance.now() + 1000;
  while (!marker) {
    try { marker = ownedLock(lock, 'cloud'); } catch (error) {
      // The owner can also release the lock while ownedLock is reading its marker.
      if (error.code !== 'EEXIST' && error.code !== 'ENOENT') throw error;
      if (performance.now() >= deadline) throw new ShepherdError({ code: 'cloud-busy', problem: 'another cloud block update is still in progress', fix: 'check shepherd place cloud-status and retry the command' });
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try { return update(); } finally {
    fs.unlinkSync(marker);
    fs.rmdirSync(lock);
  }
}

export const validOwner = (owner) => typeof owner === 'string' && /^[a-z0-9][a-z0-9-]*$/i.test(owner);
function scopeOf(repo, owner) {
  if (owner == null) return { repo };
  if (repo !== null || !validOwner(owner)) throw new TypeError('Give one owner or one repository.');
  return { repo: null, owner: owner.toLowerCase() };
}

const longestFirst = (a, b) => b.until - a.until || Number(b.reason === 'spent') - Number(a.reason === 'spent');
const covers = (b, scope) => scope.repo ? holds(b, scope.repo) : !b.repo && (!b.owner || b.owner === scope.owner);

// Reserve before sending. A concurrent placement or an uncertain reply must never repeat a notice.
export function notifySpent(d) {
  return warnCoordinators(d, (before) => updateBlocks(d, () => {
    const blocks = cloudBlocks(d);
    const spent = blocks.filter((b) => b.reason === 'spent');
    // A listing started before another owner's stop cannot reserve that owner's notice.
    const pending = spent.filter((b) => !b.notified && before.some((p) =>
      sameScope(p, b) && p.at === b.at && p.until === b.until && p.usage === b.usage && p.start === b.start));
    const fresh = pending.filter((b) => !spent.some((prior) => prior.notified && covers(prior, b)));
    if (pending.length) {
      for (const b of pending) b.notified = true;
      writeJson(d, BLOCKS, blocks);
    }
    return fresh.sort(longestFirst);
  }));
}

const publicBlock = (b) => ({ repo: b.repo ?? null, ...(b.owner ? { owner: b.owner } : {}), until: b.until, reason: REASONS.includes(b.reason) ? b.reason : 'manual', ...(Number.isFinite(b.at) ? { at: b.at } : {}), ...(b.usage ? { usage: true } : {}) });

export function cloudStatus(d, repo) {
  return cloudBlocks(d).filter((b) => !repo || holds(b, repo)).sort(longestFirst).map(publicBlock);
}

// Only cloud-open can shorten a manual block. Keep blocks recorded from starts independently.
export function blockCloud(d, { repo = null, owner, minutes, spent = false } = {}) {
  const scope = scopeOf(repo, owner);
  return updateBlocks(d, () => {
    const now = d.now();
    const block = { until: spent ? nextReset(now) : now + (minutes ?? LIMITS.blockMinutes) * 60000, ...scope, reason: spent ? 'spent' : 'manual', at: now };
    if (!Number.isFinite(new Date(block.until).getTime()) || block.until <= now) {
      throw new ShepherdError({ code: 'bad-duration', problem: 'the block has no valid end time', fix: 'use shepherd place cloud-blocked --minutes with a positive duration within the calendar range' });
    }
    const blocks = cloudBlocks(d, now).sort(longestFirst);
    const manual = (b) => !b.start && !b.usage && sameScope(b, scope);
    // Keep the spend signal until reset even if a timed block will outlast it.
    const kept = blocks.find((b) => manual(b) && (spent
      ? b.reason === 'spent' && b.until >= block.until
      : longestFirst(b, block) <= 0 || (b.reason === 'spent' && minutes === undefined)));
    if (!kept) {
      const other = blocks.filter((b) => !manual(b) || b.until > block.until || (b.reason === 'spent' && !spent));
      writeJson(d, BLOCKS, [...other, block]);
    }
    const result = kept ? { ...publicBlock(kept), kept: true } : block;
    const effective = blocks.find((b) => covers(b, scope));
    if (effective && longestFirst(effective, result) < 0) result.effective = publicBlock(effective);
    return result;
  });
}

// An explicit open also covers starts asked before it but judged afterwards.
export function clearCloud(d, { repo = null, owner } = {}) {
  const scope = scopeOf(repo, owner);
  return updateBlocks(d, () => {
    const now = d.now();
    const kept = cloudBlocks(d, now).filter((b) => (repo !== null || scope.owner) && !sameScope(b, scope));
    writeJson(d, BLOCKS, kept);
    if (repo === null) {
      const record = startsRecord(d);
      if (scope.owner) {
        record.openedOwners[scope.owner] = now;
        delete record.usageReads[scope.owner];
        delete record.usageCommitted[scope.owner];
      } else {
        record.openedAt = now;
        record.usageReads = {};
        record.usageCommitted = {};
      }
      writeJson(d, STARTS, record);
      clearUsageCache(d, scope.owner);
    }
    return kept;
  });
}

export function describeBlock(b) {
  const scope = b.owner ? `${b.owner}'s repositories` : b.repo ?? 'every repository';
  const reason = b.usage ? 'usage reached the configured reserve' : b.reason === 'spent' ? 'included compute spent' : b.reason === 'refused' ? 'start refused' : 'blocked by hand';
  return `cloud is closed for ${scope} until ${new Date(b.until).toISOString()} (${reason})`;
}

// Why cloud is closed, from the block's reason, scope and times alone: never the words of the failure.
function closedWhy(reason, block, minutesLeft) {
  const scope = block.owner ? ` for ${block.owner}'s repositories` : '';
  const when = Number.isFinite(block.at) ? ` at ${utc(block.at)}` : '';
  const source = block.start ? `a cloud start was refused for it${when}` : 'recorded by hand';
  if (block.usage) return `cloud usage${scope} reached the configured reserve, so cloud is closed until ${utc(block.until)}, when the allowance resets`;
  if (reason === 'spent') return `cloud's included compute is spent${scope} (${source}), so cloud is closed until ${utc(block.until)}, when it resets, or until shepherd place cloud-open after the budget changes`;
  if (reason === 'refused') return `cloud refused a start${scope}${when}, so it is closed for ${minutesLeft} more min`;
  return `cloud is blocked for ${minutesLeft} more min (recorded by hand)`;
}

export function cloudState(d, repo, now = d.now()) {
  const hit = cloudBlocks(d, now).filter((b) => holds(b, repo)).sort(longestFirst)[0];
  if (!hit) return { blocked: false };
  const minutesLeft = mins(hit.until - now);
  const reason = REASONS.includes(hit.reason) ? hit.reason : 'manual';
  return { blocked: true, until: hit.until, minutesLeft, reason, why: closedWhy(reason, hit, minutesLeft), ...(Number.isFinite(hit.at) ? { at: hit.at } : {}), ...(hit.owner ? { owner: hit.owner } : {}) };
}

// ---------- cloud starts ----------

// What a failed start's words say, first match wins. A rate or model limit, a server error, a network error or a
// cancellation is only a failure. A status number counts only where it reads as a status (HTTP 500, status 503, "(500)",
// "502 Bad Gateway"), so a refusal that mentions 500 included minutes is still read for what it says. Spent needs both what is spent (a budget, spending limit, included, compute or sandbox
// usage, or the payment method) and that it ran out or stopped usage: a bare quota, billing or budget word is not enough
// for a month-long block. Refused: a 403, a 402 or a denial. Anything else is only a failure. The words are read here and
// never kept or shown: a block says only its reason and when.
const status = (codes) => new RegExp(`\\bHTTP(?:/\\d(?:\\.\\d)?)?[\\s:]+(?:${codes})\\b|\\bstatus(?: code)?[\\s:=]+(?:${codes})\\b|\\((?:${codes})\\)`, 'i');
const FAILURES = [
  ['a rate or model limit', new RegExp(`premium request|ai credits?|rate limit|too many requests|${status('429').source}`, 'i')],
  ['a server error', new RegExp(`bad gateway|service unavailable|gateway time-?out|internal server error|\\b5\\d\\d server error|${status('5\\d\\d').source}`, 'i')],
  ['a network error', /network error|network is unreachable|ECONN\w*|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up/i],
  ['a cancellation', /\bcancel(?:l?ed)?\b|\babort(?:ed)?\b|\binterrupted\b/i],
];
const SPEND = /\bbudget\b|spending limit|included (?:compute )?usage|compute (?:usage|allowance)|sandbox usage|payment method/i;
const SPENT = /\b(?:reached|exceeded|exhausted|used up|use up|ran out|run out|depleted|insufficient|blocked)\b|limit reached|no valid payment method|stop usage/i;
const USED_MINUTES = /(?:^|[.:;!])\s*all \d+ included compute minutes are used up\b/i;
const REFUSED = /\b40[23]\b|payment required|forbidden|denied|not (?:allowed|permitted|enabled|entitled)|refused/i;
const CREATE = /(?:^|[._-])create_session$/;

const textOf = (v) => (typeof v === 'string' ? v : isRecord(v) ? (typeof v.content === 'string' ? v.content : typeof v.message === 'string' ? v.message : JSON.stringify(v)) : '');

// How a create_session call ended: failed with its words, or answered. A tool can answer with its error in the content.
function ending(data) {
  const error = textOf(data.error);
  const result = textOf(data.result);
  if (data.success === false || error) return { failed: true, text: [error, result].filter(Boolean).join(' ') };
  let body = null;
  try { body = JSON.parse(result); } catch { /* plain text */ }
  if (isRecord(body) && (body.ok === false || body.success === false || (body.error && !body.session_id))) return { failed: true, text: textOf(body.error) || result };
  if (/^\s*(?:error|failed|failure)\b/i.test(result)) return { failed: true, text: result };
  return { failed: false, text: '' };
}

// Pure. The cloud starts in one history: each create_session call with execution_location "cloud", when it was asked,
// the project it named, and how it ended (null while it has not).
export function cloudStartCalls(lines) {
  const calls = new Map();
  for (const l of lines) {
    if (!l) continue;
    const start = l.includes('"tool.execution_start"') && l.includes('create_session');
    const end = !start && l.includes('"tool.execution_complete"') && [...calls.values()].some((c) => !c.done && l.includes(c.call));
    if (!start && !end) continue;
    let e;
    try { e = JSON.parse(l); } catch { continue; }
    const data = isRecord(e.data) ? e.data : {};
    const when = Date.parse(e.timestamp);
    if (e.type === 'tool.execution_start') {
      const args = isRecord(data.arguments) ? data.arguments : {};
      if (CREATE.test(String(data.toolName ?? '')) && args.execution_location === 'cloud' && typeof data.toolCallId === 'string' && Number.isFinite(when) && !calls.has(data.toolCallId)) {
        const project = typeof args.project_id === 'string' && args.project_id ? args.project_id : null;
        calls.set(data.toolCallId, { call: data.toolCallId, at: when, project, done: null });
      }
    } else if (e.type === 'tool.execution_complete') {
      const c = calls.get(data.toolCallId);
      if (c && !c.done) c.done = { at: Number.isFinite(when) ? when : c.at, ...ending(data) };
    }
  }
  return [...calls.values()];
}

// Pure. What one cloud start that has ended says: { reason, at, kind? } where reason is 'spent' or 'refused' for a block,
// 'failed' (with the kind of failure) for one that is not a refusal, or 'ok'. null while it has not ended: a start that
// never answers is not judged.
export function judgeStart(start) {
  if (!start.done) return null;
  const at = start.done.at;
  if (!start.done.failed) return { reason: 'ok', at };
  const text = String(start.done.text ?? '').replace(/\s+/g, ' ').slice(0, 4000);
  const failure = FAILURES.find(([, re]) => re.test(text));
  if (failure) return { reason: 'failed', kind: failure[0], at };
  if (USED_MINUTES.test(text) || (SPEND.test(text) && SPENT.test(text))) return { reason: 'spent', at };
  if (REFUSED.test(text)) return { reason: 'refused', at };
  return { reason: 'failed', kind: 'an error Shepherd does not recognise', at };
}

// The asking session's repository, from the session.start line at the top of its history.
function sessionRepository(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(65536);
    const first = buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, 0)).split('\n')[0];
    const repo = JSON.parse(first)?.data?.context?.repository;
    return typeof repo === 'string' && repo.includes('/') ? repo : null;
  } catch { return null; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

// The cloud starts the app recorded in this Mac's recent session histories, each with its session id and the owner its
// repository bills (null when neither the project nor the asking session names one).
export async function readCloudStarts(d, now = d.now()) {
  if (!d.copilotHome) return [];
  const root = path.join(d.copilotHome, 'session-state');
  let names;
  try { names = fs.readdirSync(root); } catch { return []; }
  const since = now - CLOUD_START.lookbackMinutes * 60000;
  const recent = [];
  for (const id of names) {
    const file = path.join(root, id, 'events.jsonl');
    try { const { mtimeMs } = fs.statSync(file); if (mtimeMs >= since) recent.push({ id, file, mtimeMs }); } catch { /* no history */ }
  }
  recent.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const starts = recent.slice(0, CLOUD_START.files).flatMap(({ id, file }) => {
    const calls = cloudStartCalls(readTail(file, CLOUD_START.tailBytes));
    if (!calls.length) return [];
    const repository = sessionRepository(file);
    return calls.map((c) => ({ ...c, session: id, repository: c.project ? null : repository }));
  });
  let owners = new Map();
  if (starts.some((s) => s.project) && d.sql) {
    try { owners = new Map((await d.sql('SELECT id, github_owner FROM projects')).map((p) => [p.id, p.github_owner])); } catch { /* no app database here */ }
  }
  return starts.map(({ project, repository, ...s }) => {
    const owner = project ? owners.get(project) : ownerOf(repository);
    return { ...s, owner: typeof owner === 'string' && owner ? owner.toLowerCase() : null };
  });
}

function startsRecord(d) {
  const raw = readJson(at(d, STARTS), {});
  return { seen: isRecord(raw?.seen) ? raw.seen : {}, openedAt: Number.isFinite(raw?.openedAt) ? raw.openedAt : 0,
    openedOwners: isRecord(raw?.openedOwners) ? raw.openedOwners : {}, usageReads: isRecord(raw?.usageReads) ? raw.usageReads : {},
    usageCommitted: isRecord(raw?.usageCommitted) ? raw.usageCommitted : {} };
}

const blockUntil = (v) => (v.reason === 'spent' ? nextReset(v.at) : v.at + LIMITS.blockMinutes * 60000);

// An automatic block never shortens a longer one a start recorded for the same scope, and is not written once cloud was
// opened after its start was asked.
function addBlock(d, block, now) {
  return updateBlocks(d, () => {
    const { openedAt, openedOwners } = startsRecord(d);
    if (block.askedAt < openedAt || (block.owner && block.askedAt < openedOwners[block.owner])) return null;
    const blocks = cloudBlocks(d, now);
    const same = blocks.find((b) => b.start && b.reason === block.reason && sameScope(b, block));
    if (same && same.until >= block.until) return null;
    const { askedAt, ...kept } = block;
    writeJson(d, BLOCKS, [...blocks.filter((b) => b !== same), kept]);
    return kept;
  });
}

// Judges each ended start once and records a block for one that was refused or found the compute spent: for the owner
// its repository bills, or for every repository when that is unknown. A start asked before the last cloud-open is never
// recorded. `note` is the latest start's failure when it is not a refusal.
export function noteCloudStarts(d, starts, now = d.now()) {
  const record = startsRecord(d);
  const recorded = [];
  let changed = false, latest = null;
  for (const s of starts) {
    const v = judgeStart(s);
    if (!v) continue;
    if (!latest || s.at > latest.start.at) latest = { start: s, v };
    const key = `${s.session ?? ''}:${s.call}`;
    if (record.seen[key]) continue;
    record.seen[key] = { at: s.at, reason: v.reason };
    changed = true;
    if (!BLOCKING.includes(v.reason) || blockUntil(v) <= now) continue;
    const added = addBlock(d, { until: blockUntil(v), repo: null, ...(s.owner ? { owner: s.owner } : {}), reason: v.reason, at: v.at, start: key, askedAt: s.at }, now);
    if (added) recorded.push(added);
  }
  if (changed) {
    const keep = now - CLOUD_START.keepHours * 3600000;
    updateBlocks(d, () => {
      const current = startsRecord(d);
      const seen = Object.entries({ ...record.seen, ...current.seen }).filter(([, v]) => v?.at >= keep);
      writeJson(d, STARTS, { ...current, seen: Object.fromEntries(seen) });
    });
  }
  const fresh = latest?.v.reason === 'failed' && now - latest.v.at < LIMITS.blockMinutes * 60000 && latest.start.at >= record.openedAt;
  return { recorded, note: fresh ? `the last cloud start, ${nonNegMins(now - latest.v.at)} min ago, failed with ${latest.v.kind} and was not refused, so cloud stays open` : null };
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
  if (perCore(load1) >= LIMITS.load1PerCore) return `load ${load1} (1 min) is too high for ${cores} cores`;
  if (perCore(load5) > LIMITS.load5PerCore) return `load ${load5} (5 min) is too high for ${cores} cores`;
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
    try { bytes = freeBytes(dir()); } catch { /* disk space unknown */ }
    return diskIssue(bytes, volume);
  };
  const disk = checkDisk(() => process.cwd(), 'working') || checkDisk(() => d.state, 'state');
  if (disk) return { open: false, why: disk };
  const now = d.now();
  const { latest, listing, capacity, why } = currentReadings(d.state, now);
  if (why) return { open: false, why };
  if ('appMs' in latest && !nonnegative(latest.appMs)) return { open: false, why: 'the app did not answer the latest readiness check' };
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

// Capacity must have its own timestamp: a new heartbeat cannot refresh an older collection.
function laptopIssue(beat, now) {
  let capacity = false;
  for (const r of [beat, beat.admission, beat.admit === true ? undefined : beat.admit]) {
    if (r === undefined) continue;
    if (!r || typeof r !== 'object' || r.error) return 'the health check failed';
    if (r !== beat && (('exit' in r && r.exit !== 0) || ('healthy' in r && r.healthy !== true))) return 'the laptop health check did not pass';
    if (('hold' in r && r.hold !== false) || ('ok' in r && r.ok !== true) || r.admit === false) return 'the admission check reports a hold';
    const at = timestamp(r.at);
    const { load1, load5, cores, pressure = r.memory_pressure, swapInsPerSec = r.swap_ins_per_s, swapout_per_s = r.swapoutPerSec } = r;
    if (r !== beat || [load1, load5, pressure, swapInsPerSec, swapout_per_s].some((v) => v !== undefined)) {
      if (!Number.isFinite(at) || at > now || now - at > LIMITS.readingMs) return 'no fresh capacity reading';
      const issue = capacityIssue({ load1, load5, cores, pressure, swapInsPerSec, swapout_per_s });
      if (issue) return issue;
      if (r !== beat) capacity = true;
    }
    if (hasListing(r)) {
      const issue = listingIssue({ at, list: r.list, listMs: r.listMs }, now);
      if (issue) return issue;
    }
  }
  if (!capacity) return 'no fresh capacity reading';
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
  return { alive: true, eligible: !issue, why: issue || `capacity confirmed; heartbeat ${ageMin} min old`, ageMin };
}

const hostLabel = (name, available, why) => `${name}${available ? '' : ' unavailable'}: ${why || 'health unknown'}`;

export function renderPlacementStatus({ mini, laptop }) {
  const hosts = [hostLabel('mini', mini.open, mini.why)];
  if (laptop) hosts.push(hostLabel('laptop', laptop.eligible, laptop.why));
  return `placement: ${hosts.join('; ')}`;
}

export function decide({ local = false, miniOnly = false, mini, laptop, cloud, cloudUnavailable, hosts = [], provision, workId, configured = false }) {
  if (!miniOnly && !local && !cloud.blocked && !cloudUnavailable) return { place: 'cloud', why: 'it needs nothing local, and cloud is the default' };
  const need = miniOnly ? 'it needs state only the mini has' : local ? 'it needs local tools' : cloud.why ?? cloudUnavailable ?? `cloud is blocked for ${cloud.minutesLeft} more min (403)`;
  const canUseLaptop = !miniOnly && laptop?.alive === true && laptop.eligible === true;
  const reasons = [need, hostLabel('mini', mini?.open === true, mini?.why)];
  const reported = laptop?.alive === true || laptop?.ageMin !== undefined;
  if (!miniOnly && (mini?.open !== true || (reported && !canUseLaptop))) {
    reasons.push(hostLabel('laptop', canUseLaptop, laptop?.why));
  }
  const why = reasons.join('; ');
  if (mini?.open === true) return { place: 'mini', why, ...(canUseLaptop ? { fallback: 'laptop' } : {}) };
  if (canUseLaptop) return { place: 'laptop', why };
  if (!miniOnly) {
    const host = hosts.find((h) => h.eligible === true && (!local || h.local === true));
    const hostWhy = [why, ...hosts.map((h) => hostLabel(h.id, h.eligible, h.why))].join('; ');
    if (host) return { place: 'host', host: host.id, why: hostWhy };
    if (provision && (!local || provision.local === true) && workId !== undefined) {
      return { place: 'provision', why: `${hostWhy}; no eligible host; an owner-configured command can make room (not run)`, workId,
        provision: { command: provision.command.map((v) => v === '{workId}' ? workId : v) } };
    }
    if (configured) {
      const capacityReason = !provision ? 'provisioning-unconfigured' : local && provision.local !== true ? 'local-capacity-unconfigured' : 'work-id-required';
      const missing = !provision ? 'no provisioning command is configured in place.json; wait for room or have the owner configure provision'
        : local && provision.local !== true ? 'provisioning is not configured for local tools or state; wait for a compatible host'
          : 'provisioning needs --work-id <stable-work-id>; reuse the same ID for this work';
      return { place: 'wait', reason: 'no-eligible-host', capacityReason, why: `${hostWhy}; ${missing}` };
    }
  }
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
}) => ({ mini: () => miniState(d, freeBytes), laptop: () => laptopBeat(d), starts: () => readCloudStarts(d), usage: monthlyUsage });

const calculatedBlock = (b, owner, until) => b.usage === true && !b.start && b.reason === 'spent' && sameScope(b, { owner }) && b.until === until;
const matchesBlock = (bill, blocks, owner, until) =>
  (bill.usedCents >= bill.stopCents) === blocks.some((b) => calculatedBlock(b, owner, until));

function billingStop(cfg) {
  const { includedCents, reserveCents, gh } = cfg ?? {};
  if (!Number.isSafeInteger(includedCents) || !Number.isSafeInteger(reserveCents) || reserveCents <= 0 || reserveCents >= includedCents
      || (gh !== undefined && (typeof gh !== 'string' || !gh))) return null;
  return includedCents - reserveCents;
}

function beginUsageReads(d, owners, refresh) {
  if (!owners.size) return new Map();
  return updateBlocks(d, () => {
    const record = startsRecord(d);
    const cache = readJson(at(d, BILLING_CACHE), {});
    const now = d.now(), blocks = cloudBlocks(d, now), until = nextReset(now);
    const pending = new Map([...owners].map(([owner, cfg]) => {
      const entry = cache?.[owner];
      const saved = entry?.readId && entry.readId === record.usageCommitted[owner]
        && matchesBlock(entry, blocks, owner, until) ? entry : null;
      const stop = billingStop(cfg);
      const prior = record.usageReads[owner];
      const id = randomUUID();
      // Reapplying a cached bill at the watch's stop must not supersede its in-flight reading.
      if (!refresh && stop !== null && prior?.pending && prior.refreshStop === stop
          && freshUsage(saved, new Date(now).toISOString().slice(0, 7), now)) {
        return [owner, { id, saved, refreshId: prior.id }];
      }
      record.usageReads[owner] = { id, pending: true, ...(refresh ? { refreshStop: stop } : {}) };
      return [owner, { id, saved }];
    }));
    writeJson(d, STARTS, record);
    return pending;
  });
}

function finishUsageRead(d, owner, id) {
  updateBlocks(d, () => {
    const record = startsRecord(d);
    if (record.usageReads[owner]?.id !== id) return;
    record.usageReads[owner].pending = false;
    writeJson(d, STARTS, record);
  });
}

function recordUsage(d, { owner, month, checkedAt, usedCents, stopCents, uncertain, now, until, readId, refreshId }) {
  return updateBlocks(d, () => {
    const record = startsRecord(d);
    const latest = record.usageReads[owner];
    if (latest?.id !== (refreshId ?? readId) || (refreshId && !latest.pending)) return;
    const cache = readJson(at(d, BILLING_CACHE), {});
    const next = isRecord(cache) ? { ...cache } : {};
    try {
      next[owner] = { version: BILLING_CACHE_VERSION, month, checkedAt, usedCents, stopCents, ...(uncertain ? { uncertain } : {}), readId };
      writeJson(d, BILLING_CACHE, next);
    } catch {
      return false;
    }
    const blocks = cloudBlocks(d, now);
    const calculated = (b) => calculatedBlock(b, owner, until);
    const prior = blocks.find(calculated);
    const reached = usedCents >= stopCents;
    try {
      if (reached && !prior) {
        writeJson(d, BLOCKS, [...blocks, { repo: null, owner, reason: 'spent', usage: true, at: now, until }]);
      } else if (!reached && prior) {
        writeJson(d, BLOCKS, blocks.filter((b) => !calculated(b)));
      }
    } catch {
      try { writeJson(d, BILLING_CACHE, cache); } catch { /* an uncommitted cache entry cannot be used */ }
      return false;
    }
    if (!refreshId) latest.pending = false;
    record.usageCommitted[owner] = readId;
    writeJson(d, STARTS, record);

    return true;
  });
}

function freshUsage(saved, month, now) {
  return saved?.version === BILLING_CACHE_VERSION && saved.month === month && Number.isSafeInteger(saved.checkedAt)
    && saved.checkedAt <= now && now - saved.checkedAt <= BILLING_CACHE_MS && Number.isSafeInteger(saved.usedCents) && saved.usedCents >= 0
    && Number.isSafeInteger(saved.stopCents) && saved.stopCents > 0;
}

const atMost = (bill) => typeof bill.uncertain === 'string' ? { why: `at most: ${bill.uncertain}` } : {};

function confirmUsage(d, result) {
  if (!result.readings?.size) return result;
  const { usageReads, usageCommitted } = startsRecord(d);
  const cache = readJson(at(d, BILLING_CACHE), {});
  const now = d.now();
  const blocks = cloudBlocks(d, now), until = nextReset(now);
  const notes = [...result.notes];
  let wait = false, unavailable = result.unavailable;
  const usage = result.usage.map((row) => {
    const { owner } = row;
    const read = result.readings.get(owner);
    if (!read) return row;
    const latest = Object.hasOwn(usageReads, owner) ? usageReads[owner] : null;
    const saved = cache?.[owner];
    if (latest?.id === read.id || (latest?.pending && latest.id === read.refreshId)) {
      if (read.note) notes.push(read.note);
      if (read.wait) wait = true;
      if (read.note) unavailable = true;
      return row;
    }
    if (latest && (latest.pending || saved?.readId === latest.id) && saved?.readId === usageCommitted[owner]
        && freshUsage(saved, read.month, now) && matchesBlock(saved, blocks, owner, until)) {
      return { owner, status: saved.usedCents >= saved.stopCents ? 'reached' : 'below', usedCents: saved.usedCents, stopCents: saved.stopCents, ...atMost(saved) };
    }
    if (latest) {
      wait = true;
      notes.push(`a newer monthly usage check for ${owner} superseded this reading; retry shepherd place`);
    } else {
      notes.push(`cloud was explicitly reopened for ${owner} during the billing check; retry shepherd place for current usage`);
    }
    return { owner, status: 'unavailable' };
  });
  return { ...result, usage, unavailable, wait, note: notes.length ? notes.join('; ') : undefined };
}

async function checkUsage(d, repo, read, { billing = placeConfig(d)?.billing, refresh = false } = {}) {
  if (billing === undefined) return {};
  if (!isRecord(billing)) return { note: 'could not read billing settings; check billing in place.json', unavailable: true };
  const usage = [], notes = [];
  const entries = Object.entries(billing).map(([key, cfg]) => [key.toLowerCase(), cfg]);
  const readings = beginUsageReads(d, new Map(entries.filter(([owner]) =>
    validOwner(owner) && (!repo || ownerOf(repo) === owner))), refresh);
  const until = nextReset(d.now());
  let unavailable = false, checked = false;
  for (const [owner, cfg] of entries) {
    if (!validOwner(owner)) {
      notes.push('could not read billing settings; check the organization name in place.json');
      unavailable = true;
      continue;
    }
    if (repo && ownerOf(repo) !== owner) continue;
    const readState = readings.get(owner);
    const askedAt = d.now();
    const month = new Date(askedAt).toISOString().slice(0, 7);
    readState.month = month;
    const stopCents = billingStop(cfg);
    if (stopCents === null) {
      usage.push({ owner, status: 'unavailable' });
      readState.note = `could not read usage for ${owner}; check includedCents, reserveCents and gh in place.json`;
      finishUsageRead(d, owner, readState.id);
      continue;
    }
    checked = true;
    if (askedAt >= until) {
      usage.push({ owner, status: 'unavailable' });
      continue;
    }
    let bill;
    const { saved, id: readId, refreshId } = readState;
    const cached = !refresh && freshUsage(saved, month, askedAt);
    if (cached) bill = { ...saved, complete: true };
    else {
      // The cache can expire while an unscoped ask is checking an earlier owner.
      if (refreshId) updateBlocks(d, () => {
        const record = startsRecord(d);
        if (record.usageReads[owner]?.id !== refreshId) return;
        record.usageReads[owner] = { id: readId, pending: true };
        writeJson(d, STARTS, record);
      });
      try { bill = await read(owner, askedAt, cfg.gh); } catch { bill = null; }
    }
    const now = d.now();
    const usedCents = bill?.usedCents;
    const current = Number.isSafeInteger(usedCents) && usedCents >= 0 && now < until;
    // An uncertain total is the most that can have been used, so it only matters once it reaches the stop.
    if (!current || bill.complete !== true || (bill.uncertain && usedCents >= stopCents)) {
      if (now < until && bill?.uncertain) {
        usage.push({ owner, status: 'uncertain', why: bill.uncertain });
        readState.note = `monthly usage for ${owner} is uncertain: ${bill.uncertain}; have the owner verify history and that the configured gh can read the organization's audit log, then retry shepherd place`;
      } else {
        usage.push({ owner, status: 'unavailable' });
        readState.note = bill?.timedOut
          ? `monthly usage for ${owner} is unavailable: reading ${bill.timedOut} timed out; retry shepherd place`
          : `could not read monthly usage for ${owner}; check gh access to billing and private repositories, then retry shepherd place`;
      }
      readState.wait = true;
      finishUsageRead(d, owner, readId);
      continue;
    }
    const recorded = recordUsage(d, { owner, month, checkedAt: cached ? saved.checkedAt : askedAt, usedCents, stopCents, uncertain: bill.uncertain, now, until, readId, refreshId: cached ? refreshId : undefined });
    if (recorded === false) {
      readState.wait = true;
      readState.note = `could not save monthly usage for ${owner}; check that Shepherd state is writable, then retry shepherd place`;
      finishUsageRead(d, owner, readId);
      usage.push({ owner, status: 'unavailable' });
    } else {
      usage.push({ owner, status: usedCents >= stopCents ? 'reached' : 'below', usedCents, stopCents, ...atMost(bill) });
    }
  }
  return { readings, notes, ...(usage.length ? { usage } : {}), note: notes.length ? notes.join('; ') : undefined,
    unavailable, ...(checked ? { until } : {}) };
}

export async function watchBilling(d, read = monthlyUsage) {
  const settings = placeConfig(d)?.billing;
  if (settings === undefined) return;
  // A slow bill must not hold up another owner's stop or notice.
  const owners = isRecord(settings) ? Object.entries(settings).map(([owner, cfg]) => ({ [owner]: cfg })) : [settings];
  const notes = await Promise.all(owners.map(async (billing) => {
    const result = await checkUsage(d, null, read, { billing, refresh: true });
    if (!result.readings?.size) return result.note;
    const notice = await notifySpent(d);
    const { note } = updateBlocks(d, () => confirmUsage(d, result));
    return [note, notice].filter(Boolean).join('; ');
  }));
  return notes.filter(Boolean).join('; ');
}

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

export async function place(d, { repo = null, local = false, miniOnly = false, workId } = {}, probes = liveProbes(d)) {
  if (workId !== undefined && !printable(workId)) throw new ShepherdError({ code: 'place-work-id', problem: 'the work ID must be a nonempty printable string', fix: 'retry shepherd place --work-id <stable-work-id> with the same flags and reuse that ID for this work' });
  const config = miniOnly ? {} : capacityConfig(d);
  // The cloud starts are recorded first, so a refusal since the last answer closes cloud in this one.
  const cloudCapable = !local && !miniOnly;
  const { note } = cloudCapable && probes.starts ? noteCloudStarts(d, await probes.starts(), d.now()) : { note: null };
  const billing = cloudCapable && probes.usage ? await checkUsage(d, repo, probes.usage) : {};
  const notice = cloudCapable && await notifySpent(d);
  const snapshot = () => {
    const usage = confirmUsage(d, billing);
    const cloud = cloudState(d, repo);
    const spent = cloud.blocked && cloudBlocks(d).some((b) => b.reason === 'spent' && holds(b, repo));
    return { usage, cloud, spent };
  };
  const placementSnapshot = () => billing.readings?.size ? updateBlocks(d, snapshot) : snapshot();
  let { usage, cloud, spent } = placementSnapshot();
  let hosts = {};
  if (!usage.wait && (miniOnly || local || cloud.blocked || usage.unavailable)) {
    hosts = await readHosts(d, probes, miniOnly);
    if (!local && !miniOnly) {
      ({ usage, cloud, spent } = placementSnapshot());
    }
  }
  if (usage.until !== undefined && d.now() >= usage.until) {
    usage = { wait: true, note: 'the billing month reset during placement; retry shepherd place for the new month',
      usage: usage.usage.map(({ owner }) => ({ owner, status: 'unavailable' })) };
  }
  if (usage.usage) cloud.usage = usage.usage;
  const notes = [!cloud.blocked && note, usage.note, spent && FOLLOW_UP, notice].filter(Boolean);
  if (notes.length) cloud.note = notes.join('; ');
  const { mini, laptop = { alive: false, eligible: false, why: 'not checked' } } = hosts;
  const extra = config.hosts && (miniOnly || local || cloud.blocked || usage.unavailable) ? configuredHosts(config.hosts, d.now(), local) : undefined;
  const answer = usage.wait ? { place: 'wait', reason: 'billing-unavailable', why: usage.note }
    : decide({ local, miniOnly, mini, laptop, cloud, cloudUnavailable: usage.unavailable ? usage.note : null, hosts: extra,
      provision: config.provision, workId, configured: config.hosts !== undefined || config.provision !== undefined });
  const start = answer.place === 'host' ? { start: { route: 'command', command: config.hosts.find((h) => h.id === answer.host).start } }
    : answer.place === 'laptop' || answer.fallback ? { start: laptopStart(d) } : {};
  const result = { ...answer, repo, local, miniOnly, mini, laptop, cloud, ...start, ...(extra ? { hosts: extra } : {}) };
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
  if (r.reason === 'billing-unavailable') {
    return `wait: ${[r.cloud?.why, r.cloud?.note ?? r.why].filter(Boolean).join('; ')}`;
  }
  const result = `${r.place}: ${r.why}${r.cloud?.note ? `\n  ${r.cloud.note}` : ''}`;
  if (r.place === 'wait') return `${result}\n  ${r.capacityReason === 'work-id-required' ? 'Run shepherd place again with the same flags and --work-id <stable-work-id>; reuse it for this work.' : 'Try shepherd place again with the same flags after the next health check.'}`;
  if (r.place === 'provision') return `${result}\n  work ID: ${r.workId}\n  provision (POSIX shell): ${commandLine(r.provision.command)}\n  The owner must ensure this returns the same machine for the same work ID, including concurrent calls. Placement ran nothing; run it only when authorized, then put this work on the returned host.`;
  if (!r.start) return result;
  if (r.place === 'host') return `${result}\n  start on ${r.host}: ${commandLine(r.start.command)}\n  Recommendation only; no capacity is reserved and no command was run.`;
  return `${result}${r.fallback ? '; fallback: laptop' : ''}\n  laptop start: ${r.start.command}${r.start.hub ? ` (hub device ${r.start.hub})` : ''}`;
}

export function renderReport(r) {
  const head = `last ${r.days} days: ${r.lanes} lanes: ${r.cloud} cloud, ${r.mini} local on the mini, ${r.remote} on another host`;
  const mini = `local lanes: ${r.neededLocal} touched something only the mini has, ${r.couldCloud} did not (could have run in the cloud), ${r.noHistory} have no history to read`;
  const rows = r.byCoordinator.map((c) => `  ${c.coordinator.slice(0, 40)}: ${c.cloud} cloud, ${c.mini} mini (${c.neededLocal} needed, ${c.couldCloud} could-cloud, ${c.noHistory} no history), ${c.remote} other`);
  const asked = Object.entries(r.placements).map(([p, n]) => `${n} ${p}`).join(', ');
  return [head, mini, ...rows, `place answers: ${asked || 'none recorded yet'}`].join('\n');
}
