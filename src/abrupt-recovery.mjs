// Host-verified abrupt-loss recovery for explicitly armed, non-oversize workers mid-assignment.
//
// Separation of responsibilities:
// - Shepherd verifies local OS process release (recorded writer generation + all descendants, locks, and open handles),
//   classifies loss without inferring death from history size or silence, signs durable host-release receipts with an
//   isolated per-state Ed25519 keypair (`shepherd-ed25519-v1`), checks durable checkpoint completeness, external effect
//   reconciliation, and bounded recovery budgets, and launches fresh `Succeeds: <B>` successors via Shepherd's existing
//   session creation and lineage primitives.
// - Desk remains the sole exclusive lease-transfer and write-resumption authority. Verified local host release alone
//   never authorizes write resumption (`write-resumption` requires verified Desk authority; without it only
//   `read-only-candidate` launch is permitted when explicitly requested on an armed scope).
// - Unarmed scopes stay held (zero automatic respawn, no second daemon).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileGroup as execFile } from './group-exec.mjs';
import { nextSessionName, predecessorMeta } from './cold-handoff.mjs';
import { ShepherdError } from './error.mjs';
import { allSuccessions, liveSuccessorOf, readLineage, readSuccessions } from './handoff.mjs';
import { loopState, readTail } from './history.mjs';
import { plain } from './notice.mjs';
import { create } from './operate.mjs';
import { rowMatchesId, rows } from './rows.mjs';
import { readJson, statePath, writeJson } from './store.mjs';
import { explicitStopReason, isCrashStopDetail } from './wakes.mjs';

export const RECEIPT_SCHEMA_VERSION = 1;
export const PROVENANCE_SCHEME = 'shepherd-ed25519-v1';
export const HOST_RELEASE_VALUES = ['released', 'incomplete', 'unknown'];
export const LOSS_STATES = ['verified', 'alive', 'explicit-stop', 'stopped', 'missing-heartbeat', 'unknown'];
export const AUTHORITY_MODES = ['write-resumption', 'read-only-candidate'];
export const RECEIPT_KINDS = ['abrupt', 'planned'];
export const DEFAULT_MAX_RECOVERY_ATTEMPTS = 1;

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CARD_RE = /^[^/\s]+\/[^/\s]+$/;
const LEASE_TOKEN_RE = /^[0-9a-f]{40}$/i;
const STRICT_ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s*(.*)$/;
const START_TIME_TOLERANCE_MS = 2000;
const CLOCK_SLACK_MS = 60_000;
const PS_TIMEOUT_MS = 15_000;
const LSOF_TIMEOUT_MS = 15_000;
const MAX_PS_BUFFER = 64 << 20;
const MAX_CHECKPOINT_SUMMARY_CHARS = 3000;
const MAX_NEXT_STEP_CHARS = 1000;
const PARTIAL_SUFFIX = /\.(?:tmp|part|partial|inprogress|incomplete|staging)$/i;

const isRecord = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : null);
const isPositiveInt = (v) => Number.isInteger(v) && v > 0;
const isZombieStat = (stat) => typeof stat === 'string' && /^z/i.test(stat.trim());
const sha256Hex = (data) => crypto.createHash('sha256').update(data, 'utf8').digest('hex');

export const abruptRecoveryFile = (env = process.env, home = os.homedir()) =>
  env.SHEPHERD_RECOVERY_CONFIG || path.join(home, '.config', 'shepherd', 'recovery.json');

export const abruptRecoveryStateFile = (stateDir) => path.join(stateDir, 'abrupt-recovery.json');
export const recoveryIdentityDir = (stateDir) => path.join(stateDir, 'recovery-identity');
export const recoveryReceiptsDir = (stateDir) => path.join(stateDir, 'recovery-receipts');

// Deterministic compact JSON with lexicographically sorted keys at every object nesting level.
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

function writeFileAtomic(target, text, mode = undefined) {
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(target)}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`);
  try {
    fs.writeFileSync(tmp, text, mode !== undefined ? { encoding: 'utf8', mode } : 'utf8');
    if (mode !== undefined) {
      try { fs.chmodSync(tmp, mode); } catch { /* best effort on non-POSIX */ }
    }
    fs.renameSync(tmp, target);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* ignore cleanup error */ }
    throw error;
  }
}

function timingSafeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
  } catch {
    return false;
  }
}

export function parseProcessStart(value) {
  if (typeof value !== 'string') return { ms: null, iso: null, raw: null };
  const trimmed = value.trim();
  if (!trimmed) return { ms: null, iso: null, raw: null };
  if (STRICT_ISO_UTC.test(trimmed)) {
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? { ms, iso: new Date(ms).toISOString(), raw: null } : { ms: null, iso: null, raw: null };
  }
  // ISO-8601 with timezone offset or fractional digits
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/.test(trimmed)) {
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? { ms, iso: new Date(ms).toISOString(), raw: trimmed } : { ms: null, iso: null, raw: null };
  }
  // POSIX/BSD `ps -o lstart=` (run under LC_ALL=C TZ=UTC): "Wed Dec 16 23:25:32 2026"
  if (/^[A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4}$/.test(trimmed)) {
    const ms = Date.parse(`${trimmed} UTC`);
    return Number.isFinite(ms) ? { ms, iso: new Date(ms).toISOString(), raw: trimmed } : { ms: null, iso: null, raw: null };
  }
  return { ms: null, iso: null, raw: null };
}

function matchesProcessStart(observedStartMs, recordedStartMs) {
  if (!Number.isFinite(observedStartMs) || !Number.isFinite(recordedStartMs)) return false;
  return Math.abs(observedStartMs - recordedStartMs) <= START_TIME_TOLERANCE_MS;
}

function validateCard(raw, label = 'card') {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw !== 'string') return { ok: false, error: `${label} must be a non-empty "<track>/<task>" string` };
  const trimmed = raw.trim();
  if (!CARD_RE.test(trimmed)) return { ok: false, error: `${label} must match "<track>/<task>", got "${trimmed}"` };
  return { ok: true, value: trimmed };
}

function validateLeaseToken(raw, label = 'leaseToken') {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw !== 'string') return { ok: false, error: `${label} must be a 40-hex commit SHA string` };
  const trimmed = raw.trim();
  if (!LEASE_TOKEN_RE.test(trimmed)) return { ok: false, error: `${label} must be a 40-hex commit SHA, got "${trimmed}"` };
  return { ok: true, value: trimmed };
}

function validateSchedule(raw, label = 'schedule') {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw !== 'string' || !raw.trim()) return { ok: false, error: `${label} must be a non-empty string` };
  return { ok: true, value: raw.trim() };
}

function validateStrictIsoUtc(raw) {
  if (typeof raw !== 'string' || !STRICT_ISO_UTC.test(raw)) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

// ---------- Per-state Ed25519 identity for anti-forgery receipt provenance ----------

// Loads or creates `<state>/recovery-identity/{private.pem,public.pem}` with private mode 0600.
export function ensureRecoveryIdentity(stateDir) {
  if (!stateDir || typeof stateDir !== 'string') {
    throw new ShepherdError({ code: 'recovery-state-missing', problem: 'no state directory was provided for recovery identity', fix: 'pass --state <dir> or configure a writable Shepherd state directory' });
  }
  const dir = recoveryIdentityDir(stateDir);
  const privateKeyPath = path.join(dir, 'private.pem');
  const publicKeyPath = path.join(dir, 'public.pem');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch { /* ignore on non-POSIX */ }

  const hasPrivate = fs.existsSync(privateKeyPath);
  const hasPublic = fs.existsSync(publicKeyPath);

  if (hasPrivate) {
    let privateKeyPem;
    try {
      privateKeyPem = fs.readFileSync(privateKeyPath, 'utf8');
    } catch (error) {
      throw new ShepherdError({ code: 'recovery-identity-invalid', problem: `${privateKeyPath} cannot be read (${error.message})`, fix: 'check permissions on the recovery-identity folder and try again' });
    }
    let derivedPublicPem;
    try {
      const privObj = crypto.createPrivateKey(privateKeyPem);
      if (privObj.asymmetricKeyType !== 'ed25519') throw new Error('key is not Ed25519');
      derivedPublicPem = crypto.createPublicKey(privObj).export({ type: 'spki', format: 'pem' }).toString();
    } catch (error) {
      throw new ShepherdError({ code: 'recovery-identity-invalid', problem: `${privateKeyPath} is not a valid Ed25519 private key (${error.message})`, fix: `remove or repair ${dir}, then re-run shepherd recover release` });
    }
    if (hasPublic) {
      const existingPublicPem = fs.readFileSync(publicKeyPath, 'utf8');
      if (existingPublicPem.trim() !== derivedPublicPem.trim()) {
        throw new ShepherdError({ code: 'recovery-identity-invalid', problem: `${publicKeyPath} does not match ${privateKeyPath}`, fix: `remove or repair ${dir}, then re-run shepherd recover release` });
      }
      return { dir, privateKeyPath, publicKeyPath, privateKeyPem, publicKeyPem: existingPublicPem, keyId: sha256Hex(existingPublicPem), created: false };
    }
    writeFileAtomic(publicKeyPath, derivedPublicPem, 0o644);
    return { dir, privateKeyPath, publicKeyPath, privateKeyPem, publicKeyPem: derivedPublicPem, keyId: sha256Hex(derivedPublicPem), created: false };
  }

  if (hasPublic) {
    throw new ShepherdError({ code: 'recovery-identity-invalid', problem: `${publicKeyPath} exists without ${privateKeyPath}`, fix: `restore ${privateKeyPath} or remove ${dir} before issuing new receipts` });
  }

  const pair = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  writeFileAtomic(privateKeyPath, pair.privateKey, 0o600);
  writeFileAtomic(publicKeyPath, pair.publicKey, 0o644);
  return { dir, privateKeyPath, publicKeyPath, privateKeyPem: pair.privateKey, publicKeyPem: pair.publicKey, keyId: sha256Hex(pair.publicKey), created: true };
}

// Read-only load of `<state>/recovery-identity/public.pem`; returns null if absent, never creates keys.
export function loadRecoveryPublicKey(stateDir) {
  if (!stateDir || typeof stateDir !== 'string') return null;
  const publicKeyPath = path.join(recoveryIdentityDir(stateDir), 'public.pem');
  try {
    const publicKeyPem = fs.readFileSync(publicKeyPath, 'utf8');
    const pubObj = crypto.createPublicKey(publicKeyPem);
    if (pubObj.asymmetricKeyType !== 'ed25519') return null;
    return { publicKeyPath, publicKeyPem, keyId: sha256Hex(publicKeyPem) };
  } catch {
    return null;
  }
}

function signReceiptPayload(payload, identity) {
  const canonical = canonicalJson(payload);
  const digest = sha256Hex(canonical);
  const signature = crypto.sign(null, Buffer.from(canonical, 'utf8'), identity.privateKeyPem).toString('base64url');
  return {
    ...payload,
    provenance: {
      scheme: PROVENANCE_SCHEME,
      keyId: identity.keyId,
      digest,
      signature,
    },
  };
}

// ---------- Armed recovery configuration & bounded budget state ----------

// Reads `~/.config/shepherd/recovery.json` (or SHEPHERD_RECOVERY_CONFIG). Missing file -> off (`enabled: false, scopes: {}`).
export function abruptRecoveryConfig(file = abruptRecoveryFile()) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { enabled: false, scopes: {} };
    throw new ShepherdError({ code: 'recovery-config', problem: `${file} could not be read (${error.message})`, fix: 'check the file, or delete it to keep abrupt recovery off' });
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new ShepherdError({ code: 'recovery-config', problem: `${file} is not valid JSON (${error.message})`, fix: 'fix the JSON in recovery.json, or delete it to keep abrupt recovery off' });
  }
  const bad = (what) => new ShepherdError({ code: 'recovery-config', problem: `${file}: ${what}`, fix: 'fix recovery.json, or delete it to keep abrupt recovery off' });
  if (!isRecord(raw)) throw bad('root must be a JSON object');
  const scopes = {};
  if (raw.scopes !== undefined) {
    if (!isRecord(raw.scopes)) throw bad('scopes must be an object keyed by scope name');
    for (const [name, entry] of Object.entries(raw.scopes)) {
      if (!name.trim()) throw bad('scope name must be non-empty');
      if (!isRecord(entry)) throw bad(`scopes.${name} must be an object`);
      if (entry.maxAttempts !== undefined && (!Number.isInteger(entry.maxAttempts) || entry.maxAttempts < 1)) {
        throw bad(`scopes.${name}.maxAttempts must be a whole number, 1 or more`);
      }
      if (entry.session !== undefined && !str(entry.session)) throw bad(`scopes.${name}.session must be a non-empty session id`);
      const card = validateCard(entry.card, `scopes.${name}.card`);
      if (!card.ok) throw bad(card.error);
      const leaseToken = validateLeaseToken(entry.leaseToken, `scopes.${name}.leaseToken`);
      if (!leaseToken.ok) throw bad(leaseToken.error);
      const schedule = validateSchedule(entry.schedule, `scopes.${name}.schedule`);
      if (!schedule.ok) throw bad(schedule.error);
      if (entry.authorityMode !== undefined && !AUTHORITY_MODES.includes(entry.authorityMode)) {
        throw bad(`scopes.${name}.authorityMode must be one of ${AUTHORITY_MODES.join(', ')}`);
      }
      scopes[name.trim()] = {
        name: name.trim(),
        armed: entry.armed === true && entry.disarmed !== true,
        disarmed: entry.disarmed === true,
        maxAttempts: entry.maxAttempts ?? DEFAULT_MAX_RECOVERY_ATTEMPTS,
        ...(entry.session ? { session: entry.session.trim() } : {}),
        ...(card.value ? { card: card.value } : {}),
        ...(leaseToken.value ? { leaseToken: leaseToken.value } : {}),
        ...(schedule.value ? { schedule: schedule.value } : {}),
        ...(entry.authorityMode ? { authorityMode: entry.authorityMode } : {}),
      };
    }
  }
  return { enabled: raw.enabled === true, scopes };
}

export function readAbruptRecoveryState(stateDir) {
  if (!stateDir) return { scopes: {} };
  const parsed = readJson(abruptRecoveryStateFile(stateDir), { scopes: {} });
  return { scopes: isRecord(parsed?.scopes) ? parsed.scopes : {} };
}

function writeAbruptRecoveryState(stateDir, state) {
  if (!stateDir) return;
  writeFileAtomic(abruptRecoveryStateFile(stateDir), `${JSON.stringify(state, null, 2)}\n`);
}

// ---------- Host OS process table inspection (macOS + Linux) ----------

function psBinary() {
  return ['/bin/ps', '/usr/bin/ps'].find((p) => fs.existsSync(p)) || 'ps';
}

function lsofBinary() {
  return ['/usr/sbin/lsof', '/usr/bin/lsof'].find((p) => fs.existsSync(p)) || null;
}

// Parses `TZ=UTC LC_ALL=C ps -A -ww -o pid=,ppid=,pgid=,stat=,lstart=,command=` lines.
export function parseProcessTable(stdout) {
  const out = [];
  for (const line of String(stdout || '').split('\n')) {
    if (!line.trim()) continue;
    const m = PS_LINE.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    const pgid = Number(m[3]);
    const stat = m[4];
    const startRaw = m[5].replace(/\s+/g, ' ').trim();
    const command = m[6].trim();
    const parsedStart = parseProcessStart(startRaw);
    if (!isPositiveInt(pid) || !Number.isInteger(ppid) || !Number.isInteger(pgid)) continue;
    out.push({
      pid,
      ppid,
      pgid,
      stat,
      zombie: isZombieStat(stat),
      processStartedAt: parsedStart.iso,
      processStartRaw: startRaw,
      startMs: parsedStart.ms,
      command,
    });
  }
  return out;
}

// Queries the local OS process table under deterministic UTC/C locale.
export function listHostProcesses({ psPath = psBinary(), timeoutMs = PS_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, LC_ALL: 'C', TZ: 'UTC' };
    execFile(psPath, ['-A', '-ww', '-o', 'pid=,ppid=,pgid=,stat=,lstart=,command='], { encoding: 'utf8', timeout: timeoutMs, maxBuffer: MAX_PS_BUFFER, env }, (err, stdout, stderr) => {
      if (err) {
        const detail = String(stderr || '').trim().split('\n')[0] || err.message;
        return reject(new Error(`ps failed: ${detail}`));
      }
      resolve(parseProcessTable(stdout));
    });
  });
}

// Inspects one live non-zombie process by PID on the local host; returns null if not running.
export async function inspectProcess(pid, { listProcesses = listHostProcesses } = {}) {
  if (!isPositiveInt(pid)) return null;
  const procs = await listProcesses();
  const hit = procs.find((p) => p.pid === pid && !p.zombie && !isZombieStat(p.stat));
  if (!hit) return null;
  return {
    pid: hit.pid,
    ppid: hit.ppid,
    pgid: hit.pgid,
    processGroup: isPositiveInt(hit.pgid) ? hit.pgid : null,
    stat: hit.stat,
    processStartedAt: hit.processStartedAt,
    processStartRaw: hit.processStartRaw ?? null,
    startMs: hit.startMs,
    command: hit.command,
  };
}

// Captures a live local worker's OS generation identity (pid, processGroup, processStartedAt, host).
export async function captureWriterIdentity(pid, { host = null, sessionId = null, marker = null, listProcesses = listHostProcesses, hostname = () => os.hostname() } = {}) {
  const proc = await inspectProcess(pid, { listProcesses });
  if (!proc) return null;
  return {
    pid: proc.pid,
    processGroup: proc.processGroup,
    processStartedAt: proc.processStartedAt,
    ...(proc.processStartRaw ? { processStartRaw: proc.processStartRaw } : {}),
    host: str(host) ?? hostname(),
    ...(str(sessionId) ? { sessionId: str(sessionId) } : {}),
    ...(str(marker) ? { marker: str(marker) } : {}),
  };
}

function findOpenFilePids(file, { timeoutMs = LSOF_TIMEOUT_MS } = {}) {
  const bin = lsofBinary();
  if (!bin) return Promise.resolve({ checked: false, pids: [] });
  return new Promise((resolve, reject) => {
    execFile(bin, ['-t', '--', file], { encoding: 'utf8', timeout: timeoutMs }, (err, stdout, stderr) => {
      if (!err) {
        const pids = String(stdout || '').split('\n').map((s) => Number(s.trim())).filter(isPositiveInt);
        return resolve({ checked: true, pids });
      }
      if (err.code === 1 && !String(stderr || '').trim()) return resolve({ checked: true, pids: [] });
      reject(err);
    });
  });
}

function normalizeProcessEntry(raw) {
  if (!isRecord(raw) || !isPositiveInt(raw.pid)) return null;
  const parsed = raw.startMs != null && Number.isFinite(raw.startMs)
    ? { ms: raw.startMs, iso: new Date(raw.startMs).toISOString(), raw: str(raw.processStartRaw) }
    : parseProcessStart(raw.processStartedAt ?? raw.lstart ?? '');
  const stat = typeof raw.stat === 'string' ? raw.stat : 'S';
  return {
    pid: raw.pid,
    ppid: Number.isInteger(raw.ppid) ? raw.ppid : 0,
    pgid: Number.isInteger(raw.pgid) ? raw.pgid : (Number.isInteger(raw.processGroup) ? raw.processGroup : 0),
    stat,
    zombie: raw.zombie === true || isZombieStat(stat),
    processStartedAt: parsed.iso,
    processStartRaw: str(raw.processStartRaw) ?? parsed.raw,
    startMs: parsed.ms,
    command: typeof raw.command === 'string' ? raw.command : '',
  };
}

function isDescendantInMap(pid, ancestorPid, byPid) {
  let cur = byPid.get(pid);
  const seen = new Set();
  while (cur && !seen.has(cur.pid)) {
    seen.add(cur.pid);
    if (cur.ppid === ancestorPid) return true;
    cur = byPid.get(cur.ppid);
  }
  return false;
}

function ancestorsOfPid(pid, byPid) {
  const out = new Set();
  let cur = byPid.get(pid);
  while (cur && !out.has(cur.pid)) {
    out.add(cur.pid);
    cur = byPid.get(cur.ppid);
  }
  return out;
}

function collectSubtree(startPids, childrenByPpid, skipPids, into) {
  const queue = [...startPids];
  while (queue.length) {
    const pid = queue.shift();
    if (!isPositiveInt(pid) || skipPids.has(pid) || into.has(pid)) continue;
    into.add(pid);
    for (const child of childrenByPpid.get(pid) ?? []) {
      if (!into.has(child.pid) && !skipPids.has(child.pid)) queue.push(child.pid);
    }
  }
}

function readInuseLockPids(copilotHome, sessionId) {
  if (!copilotHome || !SAFE_ID.test(String(sessionId || ''))) return [];
  const dir = path.join(copilotHome, 'session-state', sessionId);
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const name of names) {
    const m = /^inuse\.(\d+)\.lock$/.exec(name);
    if (m && isPositiveInt(Number(m[1]))) out.push(Number(m[1]));
  }
  return out;
}

function parseHistoryEvents(lines) {
  const events = [];
  for (const line of lines) {
    if (!line || !line.startsWith('{')) continue;
    try {
      const e = JSON.parse(line);
      if (isRecord(e)) events.push(e);
    } catch { /* ignore truncated line */ }
  }
  return events;
}

function classifyHistorySignals(lines) {
  const loop = loopState(lines);
  const events = parseHistoryEvents(lines);
  let sawShutdown = false;
  let sawTaskComplete = false;
  let sawUserAbort = false;
  let sawActivity = false;
  let lastType = null;
  for (const e of events) {
    if (e.agentId !== undefined) continue;
    const type = typeof e.type === 'string' ? e.type : '';
    const data = isRecord(e.data) ? e.data : {};
    if (type === 'session.start' || type === 'session.resume') {
      sawShutdown = false;
      sawTaskComplete = false;
      sawUserAbort = false;
    }
    if (type === 'session.shutdown') sawShutdown = true;
    if (type === 'session.task_complete') sawTaskComplete = true;
    if (type === 'abort' && (!data.reason || data.reason === 'user_initiated')) sawUserAbort = true;
    if (type === 'user.message') {
      sawShutdown = false;
      sawTaskComplete = false;
      sawUserAbort = false;
      sawActivity = true;
    }
    if (type === 'assistant.turn_start' || type === 'assistant.message' || type === 'assistant.turn_end' || type === 'tool.execution_start') {
      sawActivity = true;
    }
    lastType = type;
  }
  return { loop, sawShutdown, sawTaskComplete, sawUserAbort, sawActivity, lastType };
}

function isHeartbeatMissingOrStale(heartbeat, nowMs) {
  if (!isRecord(heartbeat)) return false;
  if (heartbeat.status === 'missing' || heartbeat.status === 'stale' || heartbeat.missing === true || heartbeat.stale === true) return true;
  if (typeof heartbeat.lastAt === 'string' && heartbeat.lastAt.trim()) {
    const lastMs = Date.parse(heartbeat.lastAt);
    const maxAgeMs = Number.isFinite(heartbeat.maxAgeMs) && heartbeat.maxAgeMs > 0 ? heartbeat.maxAgeMs : null;
    if (Number.isNaN(lastMs)) return true;
    if (maxAgeMs !== null && nowMs - lastMs > maxAgeMs) return true;
  }
  return false;
}

function hasExplicitStopEvidence({ row, d = null, historySignals, stopSignal, explicitStop, assignment }) {
  if (explicitStop === true || stopSignal === 'explicit-stop') return 'explicit stop requested or recorded';
  if (assignment?.status === 'stopped-by-user' || assignment?.explicitStop === true) return 'assignment was explicitly stopped by the person';
  if (historySignals.loop.why === 'stopped by the person' || historySignals.sawUserAbort) return 'session history ends with a user-initiated stop';
  const rowStop = explicitStopReason(row, d);
  if (rowStop) return `session ${rowStop}`;
  return null;
}

// Inspects the local host OS process table, process group, descendants, session locks, and open file handles to determine
// writer-generation release (`released` | `incomplete` | `unknown`) and loss classification, signs the unified receipt
// with `<state>/recovery-identity/private.pem` (`shepherd-ed25519-v1`), and atomically persists it when `persist !== false`.
export async function inspectHostRelease(d, opts = {}) {
  const nowMs = opts.now ?? d?.now?.() ?? Date.now();
  const observedAt = new Date(nowMs).toISOString();
  const kind = opts.kind ?? 'abrupt';
  if (!RECEIPT_KINDS.includes(kind)) {
    throw new ShepherdError({ code: 'invalid-kind', problem: `kind must be "abrupt" or "planned", got "${kind}"`, fix: 'pass --kind abrupt or --kind planned' });
  }
  const cardCheck = validateCard(opts.card ?? opts.scope?.card);
  if (!cardCheck.ok) throw new ShepherdError({ code: 'invalid-card', problem: cardCheck.error, fix: 'pass --card <track>/<task>' });
  const leaseCheck = validateLeaseToken(opts.leaseToken ?? opts.scope?.leaseToken);
  if (!leaseCheck.ok) throw new ShepherdError({ code: 'invalid-lease-token', problem: leaseCheck.error, fix: 'pass --lease-token <40-hex commit sha>' });
  const scheduleCheck = validateSchedule(opts.schedule ?? opts.scope?.schedule);
  if (!scheduleCheck.ok) throw new ShepherdError({ code: 'invalid-schedule', problem: scheduleCheck.error, fix: 'pass a non-empty --schedule name' });

  const sessionId = str(opts.sessionId ?? opts.row?.id) ?? '';
  const writer = isRecord(opts.writer) ? opts.writer : {};
  const localHostName = str(opts.localHost ?? d?.hostname?.() ?? os.hostname()) ?? 'local';
  const recordedHost = str(writer.host ?? opts.host);
  const effectiveHost = recordedHost && recordedHost !== 'local' ? recordedHost : localHostName;
  const recordedPid = isPositiveInt(writer.pid) ? writer.pid : null;
  const recordedPgid = isPositiveInt(writer.processGroup) ? writer.processGroup : (isPositiveInt(writer.pgid) ? writer.pgid : null);
  const parsedRecordedStart = parseProcessStart(writer.processStartedAt ?? writer.lstart ?? '');
  const recordedStartIso = parsedRecordedStart.iso;
  const recordedStartRaw = str(writer.processStartRaw) ?? parsedRecordedStart.raw;
  const stateDir = opts.stateDir ?? opts.state ?? d?.state ?? null;
  const persist = opts.persist !== false && Boolean(stateDir || opts.receiptPath);

  const historyLines = Array.isArray(opts.historyLines)
    ? opts.historyLines
    : (sessionId && typeof d?.historyPath === 'function' ? readTail(d.historyPath(sessionId)) : []);
  const historySignals = classifyHistorySignals(historyLines);
  const heartbeatMissing = isHeartbeatMissingOrStale(opts.heartbeat, nowMs);

  const finalize = ({
    host = effectiveHost,
    pid = recordedPid,
    processGroup = recordedPgid,
    processStartedAt = recordedStartIso,
    processStartRaw = recordedStartRaw,
    descendantsChecked = false,
    descendantsGone = false,
    livePids = [],
    hostRelease,
    loss,
    reasonCode,
    reason,
    diagnostics = {},
  }) => {
    const payload = {
      schemaVersion: RECEIPT_SCHEMA_VERSION,
      kind,
      sessionId,
      host,
      pid: isPositiveInt(pid) ? pid : null,
      processGroup: isPositiveInt(processGroup) ? processGroup : null,
      processStartedAt: processStartedAt ?? null,
      ...(processStartRaw ? { processStartRaw } : {}),
      descendantsChecked: Boolean(descendantsChecked),
      descendantsGone: Boolean(descendantsGone),
      livePids: [...new Set(livePids.filter(isPositiveInt))].sort((a, b) => a - b),
      hostRelease,
      loss,
      observedAt,
      reasonCode,
      reason,
      ...(cardCheck.value ? { card: cardCheck.value } : {}),
      ...(leaseCheck.value ? { leaseToken: leaseCheck.value } : {}),
      ...(scheduleCheck.value ? { schedule: scheduleCheck.value } : {}),
    };

    let receipt = payload;
    let receiptPath = null;
    const hasIdentity = Boolean(stateDir && fs.existsSync(path.join(recoveryIdentityDir(stateDir), 'private.pem')));
    const shouldSign = opts.sign !== false && Boolean(stateDir) && (persist || opts.sign === true || hasIdentity);
    if (shouldSign) {
      const identity = ensureRecoveryIdentity(stateDir);
      receipt = signReceiptPayload(payload, identity);
      if (persist) {
        const safeSession = SAFE_ID.test(sessionId) ? sessionId : sha256Hex(sessionId || 'unknown').slice(0, 16);
        receiptPath = opts.receiptPath
          ? path.resolve(opts.receiptPath)
          : path.join(recoveryReceiptsDir(stateDir), `${safeSession}-${kind}-${receipt.provenance.digest.slice(0, 12)}.json`);
        writeFileAtomic(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
      }
    } else if (persist && opts.receiptPath) {
      receiptPath = path.resolve(opts.receiptPath);
      writeFileAtomic(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
    }

    return {
      ok: true,
      ...receipt,
      receipt,
      receiptPath,
      diagnostics,
    };
  };

  // 1. Fail closed on missing sessionId.
  if (!sessionId) {
    return finalize({
      host: localHostName,
      hostRelease: 'unknown',
      loss: 'unknown',
      reasonCode: 'unknown-writer',
      reason: 'no session id was provided for host-release verification',
    });
  }

  // 2. Fail closed on remote writer (local host cannot verify remote process trees).
  const isRemote = opts.remote === true
    || writer.remote === true
    || opts.row?.remote === true
    || (recordedHost !== null && recordedHost !== 'local' && recordedHost !== localHostName);
  if (isRemote) {
    return finalize({
      host: recordedHost && recordedHost !== 'local' ? recordedHost : 'remote',
      hostRelease: 'unknown',
      loss: 'unknown',
      reasonCode: 'remote-writer',
      reason: `writer runs on remote host "${recordedHost && recordedHost !== 'local' ? recordedHost : 'remote'}"; local process inspection cannot verify release`,
    });
  }

  // 3. Fail closed if writer generation identity (pid + processStartedAt) is missing or invalid.
  if (!recordedPid || !recordedStartIso || parsedRecordedStart.ms === null) {
    const explicitWhy = hasExplicitStopEvidence({ row: opts.row, d, historySignals, stopSignal: opts.stopSignal, explicitStop: opts.explicitStop, assignment: opts.assignment });
    if (explicitWhy) {
      return finalize({
        hostRelease: 'unknown',
        loss: 'explicit-stop',
        reasonCode: 'explicit-stop',
        reason: `${explicitWhy}; writer process identity was not provided`,
      });
    }
    if (heartbeatMissing) {
      return finalize({
        hostRelease: 'unknown',
        loss: 'missing-heartbeat',
        reasonCode: 'missing-heartbeat',
        reason: 'heartbeat is missing or stale without host-confirmed writer generation identity',
      });
    }
    return finalize({
      hostRelease: 'unknown',
      loss: 'unknown',
      reasonCode: 'unknown-writer',
      reason: 'missing recorded writer pid or valid processStartedAt generation fingerprint',
    });
  }

  // 4. Inspect real host OS process table.
  const listFn = opts.listProcesses ?? d?.listProcesses ?? listHostProcesses;
  let rawProcs;
  try {
    rawProcs = await listFn();
    if (!Array.isArray(rawProcs)) throw new Error('process table reader did not return an array');
  } catch (error) {
    return finalize({
      hostRelease: 'unknown',
      loss: 'unknown',
      reasonCode: 'host-unverified',
      reason: `host process table could not be inspected (${error?.message || String(error)})`,
    });
  }

  const allProcs = rawProcs.map(normalizeProcessEntry).filter(Boolean);
  const liveProcs = allProcs.filter((p) => !p.zombie);
  const byPid = new Map(liveProcs.map((p) => [p.pid, p]));
  const childrenByPpid = new Map();
  for (const p of liveProcs) {
    if (!childrenByPpid.has(p.ppid)) childrenByPpid.set(p.ppid, []);
    childrenByPpid.get(p.ppid).push(p);
  }

  const selfPid = isPositiveInt(opts.selfPid) ? opts.selfPid : process.pid;
  const inspectorHelpers = new Set();
  for (const p of childrenByPpid.get(selfPid) ?? []) {
    if (/^(?:\/(?:usr\/)?s?bin\/)?(?:ps|lsof)\b/.test(p.command)) inspectorHelpers.add(p.pid);
  }
  const selfAncestors = ancestorsOfPid(selfPid, byPid);

  // Check recorded writer generation (distinguishing live writer from OS PID reuse).
  const writerProc = byPid.get(recordedPid) ?? null;
  let writerAlive = false;
  let pidReused = false;
  let observedPgid = recordedPgid;
  let observedStartRaw = recordedStartRaw;
  if (writerProc) {
    if (matchesProcessStart(writerProc.startMs, parsedRecordedStart.ms)) {
      writerAlive = true;
      if (isPositiveInt(writerProc.pgid)) observedPgid = writerProc.pgid;
      if (writerProc.processStartRaw) observedStartRaw = writerProc.processStartRaw;
    } else {
      pidReused = true;
    }
  }

  // Walk ALL descendants across ppid tree, process group, explicit descendant records, marker, locks, and open handles.
  const liveDescendants = new Set();
  const skipPids = new Set([...inspectorHelpers]);

  // Layer A: ppid descendants of writer.
  if (writerAlive) {
    const directKids = (childrenByPpid.get(recordedPid) ?? []).map((p) => p.pid);
    collectSubtree(directKids, childrenByPpid, skipPids, liveDescendants);
  } else if (!pidReused) {
    // Writer exited and children may still briefly show ppid === recordedPid before reparenting to PID 1.
    const directKids = (childrenByPpid.get(recordedPid) ?? []).map((p) => p.pid);
    collectSubtree(directKids, childrenByPpid, skipPids, liveDescendants);
  } else {
    // PID was reused by a newer unrelated process; only count children started BEFORE the reused process started.
    const reusedStart = writerProc.startMs;
    const oldKids = (childrenByPpid.get(recordedPid) ?? [])
      .filter((p) => p.startMs !== null && p.startMs >= parsedRecordedStart.ms - START_TIME_TOLERANCE_MS && (reusedStart === null || p.startMs < reusedStart - START_TIME_TOLERANCE_MS))
      .map((p) => p.pid);
    collectSubtree(oldKids, childrenByPpid, skipPids, liveDescendants);
  }

  // Layer B: process-group (PGID) survivors (catches reparented children & grandchildren after SIGKILL).
  const targetPgid = observedPgid ?? recordedPid;
  if (isPositiveInt(targetPgid) && targetPgid > 1) {
    const isSharedGroup = recordedPgid !== null && recordedPgid !== recordedPid;
    for (const p of liveProcs) {
      if (p.pgid !== targetPgid) continue;
      if (p.pid === recordedPid) continue;
      if (inspectorHelpers.has(p.pid)) continue;
      if (isSharedGroup) {
        if (p.pid === selfPid || selfAncestors.has(p.pid) || isDescendantInMap(p.pid, selfPid, byPid)) continue;
        if (p.startMs !== null && p.startMs < parsedRecordedStart.ms - START_TIME_TOLERANCE_MS) continue;
      } else if (pidReused && writerProc?.pgid === targetPgid) {
        // Reused PID also became leader of the same PGID: ignore children of the newer generation.
        if (isDescendantInMap(p.pid, recordedPid, byPid) && p.startMs !== null && writerProc.startMs !== null && p.startMs >= writerProc.startMs - START_TIME_TOLERANCE_MS) {
          continue;
        }
      }
      collectSubtree([p.pid], childrenByPpid, skipPids, liveDescendants);
    }
  }

  // Layer C: explicitly recorded delegated descendants (catches detached `setsid` grandchildren in their own PGID).
  const recordedDescendants = [
    ...(Array.isArray(writer.descendants) ? writer.descendants.filter(isRecord) : []),
    ...(Array.isArray(writer.descendantPids) ? writer.descendantPids.filter(isPositiveInt).map((pid) => ({ pid })) : []),
  ];
  for (const desc of recordedDescendants) {
    if (isPositiveInt(desc.pid)) {
      const hit = byPid.get(desc.pid);
      if (hit && !inspectorHelpers.has(hit.pid)) {
        const descStart = desc.processStartedAt ? parseProcessStart(desc.processStartedAt) : { ms: null };
        if (descStart.ms === null || matchesProcessStart(hit.startMs, descStart.ms)) {
          collectSubtree([hit.pid], childrenByPpid, skipPids, liveDescendants);
        }
      }
    }
    const descPgid = isPositiveInt(desc.processGroup) ? desc.processGroup : (isPositiveInt(desc.pgid) ? desc.pgid : null);
    if (descPgid && descPgid > 1) {
      const descStart = desc.processStartedAt ? parseProcessStart(desc.processStartedAt) : { ms: parsedRecordedStart.ms };
      for (const p of liveProcs) {
        if (p.pgid !== descPgid || inspectorHelpers.has(p.pid)) continue;
        if (descStart.ms !== null && p.startMs !== null && p.startMs < descStart.ms - START_TIME_TOLERANCE_MS) continue;
        collectSubtree([p.pid], childrenByPpid, skipPids, liveDescendants);
      }
    }
  }

  // Layer D: optional writer-generation command marker.
  const marker = str(writer.marker);
  if (marker) {
    for (const p of liveProcs) {
      if (p.pid === selfPid || inspectorHelpers.has(p.pid) || isDescendantInMap(p.pid, selfPid, byPid)) continue;
      if (p.pid === recordedPid && pidReused) continue;
      if (p.command.includes(marker)) collectSubtree([p.pid], childrenByPpid, skipPids, liveDescendants);
    }
  }

  // Layer E: session-state `inuse.<pid>.lock` files.
  const lockPids = [];
  for (const lockPid of readInuseLockPids(d?.copilotHome, sessionId)) {
    if (lockPid === recordedPid && pidReused) continue;
    if (byPid.has(lockPid) && !inspectorHelpers.has(lockPid)) lockPids.push(lockPid);
  }

  // Layer F: open file handles on `events.jsonl` when present.
  const openHandlePids = [];
  let openHandlesChecked = false;
  const histPath = typeof d?.historyPath === 'function' ? d.historyPath(sessionId) : null;
  if (histPath && fs.existsSync(histPath)) {
    try {
      let openResult;
      if (typeof opts.openBy === 'function') {
        const raw = await opts.openBy(histPath);
        openResult = { checked: true, pids: (Array.isArray(raw) ? raw : []).map(Number).filter(isPositiveInt) };
      } else if (typeof d?.openBy === 'function') {
        try {
          const raw = await d.openBy(histPath);
          openResult = { checked: true, pids: (Array.isArray(raw) ? raw : []).map(Number).filter(isPositiveInt) };
        } catch (err) {
          if (err?.code === 'ENOENT') openResult = await findOpenFilePids(histPath);
          else throw err;
        }
      } else {
        openResult = await findOpenFilePids(histPath);
      }
      openHandlesChecked = openResult.checked;
      for (const pid of openResult.pids) {
        if (pid === selfPid || inspectorHelpers.has(pid)) continue;
        if (pid === recordedPid && pidReused) continue;
        if (byPid.has(pid)) openHandlePids.push(pid);
      }
    } catch (error) {
      return finalize({
        processGroup: observedPgid,
        processStartRaw: observedStartRaw,
        descendantsChecked: false,
        descendantsGone: false,
        hostRelease: 'unknown',
        loss: 'unknown',
        reasonCode: 'host-unverified',
        reason: `open-handle inspection on session history failed (${error?.message || String(error)})`,
      });
    }
  }

  const liveDescendantList = [...liveDescendants].sort((a, b) => a - b);
  const livePids = [...new Set([...(writerAlive ? [recordedPid] : []), ...liveDescendantList, ...lockPids, ...openHandlePids])].sort((a, b) => a - b);
  const descendantsGone = liveDescendantList.length === 0 && lockPids.length === 0 && openHandlePids.length === 0;
  const diagnostics = {
    writerAlive,
    pidReused,
    liveDescendants: liveDescendantList,
    lockPids,
    openHandlePids,
    openHandlesChecked,
  };

  if (writerAlive) {
    return finalize({
      processGroup: observedPgid,
      processStartRaw: observedStartRaw,
      descendantsChecked: true,
      descendantsGone,
      livePids,
      hostRelease: 'incomplete',
      loss: 'alive',
      reasonCode: 'writer-alive',
      reason: liveDescendantList.length > 0
        ? `writer generation ${recordedPid} and ${liveDescendantList.length} descendant(s) are still running`
        : `writer generation ${recordedPid} is still running`,
      diagnostics,
    });
  }

  if (!descendantsGone) {
    const reasonCode = liveDescendantList.length > 0 ? 'live-descendant' : lockPids.length > 0 ? 'lock-held' : 'open-handle';
    const reason = liveDescendantList.length > 0
      ? `writer ${recordedPid} exited, but ${liveDescendantList.length} descendant process(es) are still running (${liveDescendantList.join(', ')})`
      : lockPids.length > 0
        ? `writer ${recordedPid} exited, but session lock inuse.${lockPids[0]}.lock is still held by a live process`
        : `writer ${recordedPid} exited, but live process(es) (${openHandlePids.join(', ')}) still hold session history open`;
    return finalize({
      processGroup: observedPgid,
      processStartRaw: observedStartRaw,
      descendantsChecked: true,
      descendantsGone: false,
      livePids,
      hostRelease: 'incomplete',
      loss: 'alive',
      reasonCode,
      reason,
      diagnostics,
    });
  }

  // Host confirmed: writer generation AND every descendant/lock/handle are gone (`hostRelease: "released"`).
  // Now classify `loss` without ever inferring death from history size or silence.
  const explicitWhy = hasExplicitStopEvidence({
    row: opts.row,
    d,
    historySignals,
    stopSignal: opts.stopSignal,
    explicitStop: opts.explicitStop,
    assignment: opts.assignment,
  });
  if (explicitWhy) {
    return finalize({
      processGroup: observedPgid,
      processStartRaw: observedStartRaw,
      descendantsChecked: true,
      descendantsGone: true,
      livePids: [],
      hostRelease: 'released',
      loss: 'explicit-stop',
      reasonCode: 'explicit-stop',
      reason: `${explicitWhy}; preserving explicit user stop`,
      diagnostics,
    });
  }

  if (kind === 'planned') {
    return finalize({
      processGroup: observedPgid,
      processStartRaw: observedStartRaw,
      descendantsChecked: true,
      descendantsGone: true,
      livePids: [],
      hostRelease: 'released',
      loss: 'stopped',
      reasonCode: 'host-released',
      reason: `planned writer generation ${recordedPid} and all descendants have exited`,
      diagnostics,
    });
  }

  // Abrupt loss classification (`kind === 'abrupt'`).
  const hasAbnormalExit = (typeof writer.exitSignal === 'string' && writer.exitSignal.trim().length > 0)
    || (Number.isInteger(writer.exitCode) && writer.exitCode !== 0);
  const hasCleanExit = writer.exitCode === 0 && !writer.exitSignal;
  const hasCleanStopSignal = opts.stopSignal === 'clean-stop' || opts.assignment?.status === 'stopped' || opts.assignment?.status === 'paused' || opts.assignment?.status === 'completed';
  const hasInterruptedRow = opts.row?.wasInterrupted === true
    || opts.row?.state === 'stuck'
    || (opts.row?.state === 'stopped' && isCrashStopDetail(opts.row?.detail));
  const hasMidTurnHistory = historySignals.loop.working === true;
  const hasCleanHistoryEnd = historySignals.sawShutdown
    || historySignals.sawTaskComplete
    || (historySignals.sawActivity && !historySignals.loop.working && !hasInterruptedRow && !hasAbnormalExit);

  if (hasCleanStopSignal || (hasCleanExit && !hasMidTurnHistory && !hasInterruptedRow) || (hasCleanHistoryEnd && !hasAbnormalExit && opts.assignment?.inProgress !== true)) {
    return finalize({
      processGroup: observedPgid,
      processStartRaw: observedStartRaw,
      descendantsChecked: true,
      descendantsGone: true,
      livePids: [],
      hostRelease: 'released',
      loss: 'stopped',
      reasonCode: 'session-stopped',
      reason: 'session stopped or completed its turn cleanly, not an abrupt mid-assignment loss',
      diagnostics,
    });
  }

  const hasAbruptWitness = hasAbnormalExit
    || hasMidTurnHistory
    || hasInterruptedRow
    || opts.stopSignal === 'abrupt-crash'
    || (opts.assignment?.inProgress === true && !historySignals.sawShutdown && !historySignals.sawTaskComplete);

  if (!hasAbruptWitness) {
    if (heartbeatMissing) {
      return finalize({
        processGroup: observedPgid,
        processStartRaw: observedStartRaw,
        descendantsChecked: true,
        descendantsGone: true,
        livePids: [],
        hostRelease: 'released',
        loss: 'missing-heartbeat',
        reasonCode: 'missing-heartbeat',
        reason: 'heartbeat is missing or stale with no verified mid-assignment abrupt-loss witness',
        diagnostics,
      });
    }
    return finalize({
      processGroup: observedPgid,
      processStartRaw: observedStartRaw,
      descendantsChecked: true,
      descendantsGone: true,
      livePids: [],
      hostRelease: 'released',
      loss: 'unknown',
      reasonCode: 'loss-unverified',
      reason: 'writer exited without abrupt-loss evidence; silence or history size never establishes abrupt loss',
      diagnostics,
    });
  }

  return finalize({
    processGroup: observedPgid,
    processStartRaw: observedStartRaw,
    descendantsChecked: true,
    descendantsGone: true,
    livePids: [],
    hostRelease: 'released',
    loss: 'verified',
    reasonCode: 'host-released',
    reason: pidReused
      ? `writer generation ${recordedPid} (${recordedStartIso}) and all descendants exited (PID was later reused by another process)`
      : `writer generation ${recordedPid} and all descendants exited after verified abrupt loss`,
    diagnostics,
  });
}

// ---------- Anti-forgery & replay verification of host-release receipts ----------

// Read-only verification of a signed host-release receipt object or JSON file path.
export function verifyHostReleaseReceipt(receiptOrPath, opts = {}) {
  const nowMs = opts.now ?? Date.now();
  let receiptPath = null;
  let raw = receiptOrPath;
  if (typeof receiptOrPath === 'string') {
    receiptPath = path.resolve(receiptOrPath);
    let text;
    try {
      text = fs.readFileSync(receiptPath, 'utf8');
    } catch (error) {
      return { ok: false, valid: false, code: 'receipt-invalid', error: `receipt file ${receiptPath} could not be read (${error.message})`, receiptPath };
    }
    try {
      raw = JSON.parse(text);
    } catch (error) {
      return { ok: false, valid: false, code: 'receipt-invalid', error: `receipt file ${receiptPath} is not valid JSON (${error.message})`, receiptPath };
    }
  }
  const fail = (code, error) => ({ ok: false, valid: false, code, error, ...(receiptPath ? { receiptPath } : {}) });

  if (!isRecord(raw)) return fail('receipt-invalid', 'receipt must be a JSON object');
  if (raw.schemaVersion !== RECEIPT_SCHEMA_VERSION) return fail('receipt-invalid', `unsupported receipt schemaVersion: ${String(raw.schemaVersion)}`);
  if (!RECEIPT_KINDS.includes(raw.kind)) return fail('receipt-invalid', `invalid receipt kind: ${String(raw.kind)}`);
  if (!str(raw.sessionId) || raw.sessionId !== raw.sessionId.trim()) return fail('receipt-invalid', 'receipt sessionId must be a trimmed non-empty string');
  if (!str(raw.host) || raw.host !== raw.host.trim()) return fail('receipt-invalid', 'receipt host must be a trimmed non-empty string');
  if (!HOST_RELEASE_VALUES.includes(raw.hostRelease)) return fail('receipt-invalid', `invalid hostRelease value: ${String(raw.hostRelease)}`);
  if (!LOSS_STATES.includes(raw.loss)) return fail('receipt-invalid', `invalid loss value: ${String(raw.loss)}`);
  if (typeof raw.descendantsChecked !== 'boolean' || typeof raw.descendantsGone !== 'boolean') {
    return fail('receipt-invalid', 'descendantsChecked and descendantsGone must be booleans');
  }
  if (!Array.isArray(raw.livePids) || !raw.livePids.every(isPositiveInt)) {
    return fail('receipt-invalid', 'livePids must be an array of positive integers');
  }
  if (!str(raw.reasonCode) || typeof raw.reason !== 'string') return fail('receipt-invalid', 'receipt must include reasonCode and reason');

  if (raw.pid !== null && !isPositiveInt(raw.pid)) return fail('receipt-invalid', 'receipt pid must be a positive integer or null');
  if (raw.processGroup !== null && !isPositiveInt(raw.processGroup)) return fail('receipt-invalid', 'receipt processGroup must be a positive integer or null');
  if (raw.processStartedAt !== null && validateStrictIsoUtc(raw.processStartedAt) === null) {
    return fail('receipt-invalid', 'receipt processStartedAt must be a strict ISO-8601 UTC timestamp or null');
  }
  const observedMs = validateStrictIsoUtc(raw.observedAt);
  if (observedMs === null) return fail('receipt-invalid', 'receipt observedAt must be a strict ISO-8601 UTC timestamp');

  if (raw.card !== undefined && raw.card !== null) {
    const c = validateCard(raw.card, 'receipt.card');
    if (!c.ok || raw.card !== raw.card.trim()) return fail('receipt-invalid', c.error ?? 'receipt.card must be trimmed');
  }
  if (raw.leaseToken !== undefined && raw.leaseToken !== null) {
    const l = validateLeaseToken(raw.leaseToken, 'receipt.leaseToken');
    if (!l.ok || raw.leaseToken !== raw.leaseToken.trim()) return fail('receipt-invalid', l.error ?? 'receipt.leaseToken must be trimmed');
  }
  if (raw.schedule !== undefined && raw.schedule !== null) {
    const s = validateSchedule(raw.schedule, 'receipt.schedule');
    if (!s.ok || raw.schedule !== raw.schedule.trim()) return fail('receipt-invalid', s.error ?? 'receipt.schedule must be trimmed');
  }

  // Provenance presence & trusted key check (rejects caller-typed forged JSON and foreign keys).
  const prov = raw.provenance;
  if (!isRecord(prov) || prov.scheme !== PROVENANCE_SCHEME || !str(prov.keyId) || !str(prov.digest) || !str(prov.signature)) {
    return fail('receipt-untrusted', `receipt lacks valid ${PROVENANCE_SCHEME} provenance; unsigned or forged receipts are rejected`);
  }

  const hasExplicitPublicKey = opts.publicKeyPem !== undefined && opts.publicKeyPem !== null;
  const rawPublicKeyPem = typeof opts.publicKeyPem === 'string' && opts.publicKeyPem.trim().length > 0 ? opts.publicKeyPem : null;
  let publicKeyPem = null;
  let trustedKeyIds = [];
  if (hasExplicitPublicKey) {
    if (!rawPublicKeyPem) {
      return fail('receipt-untrusted', 'trusted public key is invalid (empty or non-string PEM)');
    }
    try {
      const pub = crypto.createPublicKey(rawPublicKeyPem);
      if (pub.asymmetricKeyType !== 'ed25519') return fail('receipt-untrusted', 'trusted public key is not Ed25519');
      const canonicalPem = pub.export({ type: 'spki', format: 'pem' }).toString();
      const rawKeyId = sha256Hex(rawPublicKeyPem);
      const canonicalKeyId = sha256Hex(canonicalPem);
      publicKeyPem = canonicalPem;
      trustedKeyIds = canonicalKeyId === rawKeyId ? [rawKeyId] : [rawKeyId, canonicalKeyId];
    } catch (error) {
      return fail('receipt-untrusted', `trusted public key is invalid (${error.message})`);
    }
  } else {
    const sd = opts.stateDir ?? opts.state ?? null;
    const loaded = loadRecoveryPublicKey(sd);
    if (!loaded) {
      return fail('receipt-untrusted', `no trusted Shepherd recovery public key found${sd ? ` in ${recoveryIdentityDir(sd)}` : ''}`);
    }
    publicKeyPem = loaded.publicKeyPem;
    trustedKeyIds = [loaded.keyId];
  }

  let keyIdMatch = false;
  for (const id of trustedKeyIds) {
    if (timingSafeHexEqual(prov.keyId, id)) keyIdMatch = true;
  }
  if (!keyIdMatch) {
    return fail('receipt-untrusted', `receipt provenance keyId (${prov.keyId.slice(0, 12)}) does not match trusted host recovery key`);
  }

  // Cryptographic integrity check (detects tampering with ANY field after issuance).
  const { provenance: _ignored, ...payload } = raw;
  const canonical = canonicalJson(payload);
  const actualDigest = sha256Hex(canonical);
  if (!timingSafeHexEqual(actualDigest, prov.digest)) {
    return fail('receipt-tampered', 'receipt payload digest does not match signed provenance digest');
  }
  let sigOk = false;
  try {
    sigOk = crypto.verify(null, Buffer.from(canonical, 'utf8'), publicKeyPem, Buffer.from(prov.signature, 'base64url'));
  } catch {
    sigOk = false;
  }
  if (!sigOk) {
    return fail('receipt-tampered', 'receipt Ed25519 signature verification failed');
  }

  // Strict factual consistency invariants & non-future timestamp check.
  if (observedMs > nowMs) {
    return fail('receipt-invalid', `receipt observedAt (${raw.observedAt}) is in the future`);
  }
  if (raw.hostRelease === 'released') {
    if (!raw.descendantsChecked || !raw.descendantsGone || raw.livePids.length > 0) {
      return fail('receipt-invalid', 'released receipt must have descendantsChecked=true, descendantsGone=true, and empty livePids');
    }
    if (!isPositiveInt(raw.pid) || raw.processStartedAt === null) {
      return fail('receipt-invalid', 'released receipt must record positive pid and strict ISO-8601 UTC processStartedAt');
    }
  }
  if (raw.hostRelease === 'incomplete' && raw.livePids.length === 0 && raw.descendantsGone) {
    return fail('receipt-invalid', 'incomplete receipt must report at least one live pid or descendantsGone=false');
  }
  if (raw.loss === 'verified' && (raw.kind !== 'abrupt' || raw.hostRelease !== 'released')) {
    return fail('receipt-invalid', 'loss="verified" is valid only when kind="abrupt" and hostRelease="released"');
  }
  if (raw.kind === 'planned' && raw.hostRelease === 'released' && raw.loss !== 'stopped' && raw.loss !== 'explicit-stop') {
    return fail('receipt-invalid', `planned release receipt must classify loss as "stopped" or "explicit-stop", got "${raw.loss}"`);
  }

  // Replay & binding checks (`sessionId`, `host`, `kind`, `pid`, `processStartedAt`, `card`, `leaseToken`, `schedule`).
  if (opts.expectedKind !== undefined && opts.expectedKind !== null && raw.kind !== opts.expectedKind) {
    return fail('receipt-mismatch', `receipt kind "${raw.kind}" does not match expected "${opts.expectedKind}"`);
  }
  if (opts.expectedSessionId !== undefined && opts.expectedSessionId !== null) {
    const wanted = String(opts.expectedSessionId).trim();
    if (raw.sessionId !== wanted) return fail('receipt-mismatch', `receipt sessionId "${raw.sessionId}" does not match expected "${wanted}"`);
  }
  if (opts.expectedHost !== undefined && opts.expectedHost !== null) {
    const wanted = String(opts.expectedHost).trim();
    if (raw.host !== wanted) return fail('receipt-mismatch', `receipt host "${raw.host}" does not match expected "${wanted}"`);
  }
  if (opts.expectedPid !== undefined && opts.expectedPid !== null && raw.pid !== opts.expectedPid) {
    return fail('receipt-mismatch', `receipt pid ${String(raw.pid)} does not match expected ${String(opts.expectedPid)}`);
  }
  if (opts.expectedProcessStartedAt !== undefined && opts.expectedProcessStartedAt !== null) {
    const wantedStart = parseProcessStart(opts.expectedProcessStartedAt);
    const receiptStart = validateStrictIsoUtc(raw.processStartedAt);
    if (wantedStart.ms === null || receiptStart === null || !matchesProcessStart(receiptStart, wantedStart.ms)) {
      return fail('receipt-mismatch', `receipt processStartedAt "${String(raw.processStartedAt)}" does not match expected writer generation`);
    }
  }

  const strict = opts.strictBindings === true;
  const receiptCard = str(raw.card);
  if (strict || opts.expectedCard !== undefined) {
    const expectedCard = str(opts.expectedCard);
    if (receiptCard !== expectedCard) {
      return fail('receipt-mismatch', `receipt card binding (${receiptCard ?? 'none'}) does not match expected card (${expectedCard ?? 'none'})`);
    }
  }
  const receiptLease = str(raw.leaseToken);
  if (strict || opts.expectedLeaseToken !== undefined) {
    const expectedLease = str(opts.expectedLeaseToken);
    if (receiptLease !== expectedLease) {
      return fail('receipt-mismatch', `receipt leaseToken binding (${receiptLease ?? 'none'}) does not match expected leaseToken (${expectedLease ?? 'none'})`);
    }
  }
  const receiptSchedule = str(raw.schedule);
  if (opts.expectedSchedule !== undefined) {
    const expectedSchedule = str(opts.expectedSchedule);
    if (receiptSchedule !== expectedSchedule) {
      return fail('receipt-mismatch', `receipt schedule binding (${receiptSchedule ?? 'none'}) does not match expected schedule (${expectedSchedule ?? 'none'})`);
    }
  }

  if (opts.requireAdmissible === true) {
    if (raw.kind === 'abrupt' && !(raw.hostRelease === 'released' && raw.loss === 'verified')) {
      return fail('receipt-not-admissible', `abrupt receipt is not admissible for recovery (hostRelease=${raw.hostRelease}, loss=${raw.loss})`);
    }
    if (raw.kind === 'planned' && !(raw.hostRelease === 'released' && raw.loss === 'stopped')) {
      return fail('receipt-not-admissible', `planned receipt is not admissible for clean handoff (hostRelease=${raw.hostRelease}, loss=${raw.loss})`);
    }
  }

  return { ok: true, valid: true, code: 'receipt-valid', receipt: raw, ...(receiptPath ? { receiptPath } : {}) };
}

// ---------- Durable checkpoint completeness gate ----------

function extractMarkdownSection(text, headingRe) {
  const m = headingRe.exec(text);
  if (!m) return null;
  const after = text.slice(m.index + m[0].length);
  const nextHeading = /\n##\s+/.exec(after);
  const body = (nextHeading ? after.slice(0, nextHeading.index) : after).trim();
  return body.length > 0 ? body : null;
}

// Verifies a durable checkpoint (JSON object, JSON file, or Markdown file) is complete, non-truncated,
// and carries preserved partial work + next concrete step.
export function verifyDurableCheckpoint(checkpointInput, { sessionId = null, verifyFiles = true } = {}) {
  const bad = (reason) => ({ ok: false, code: 'incomplete-checkpoint', reason });
  if (checkpointInput === undefined || checkpointInput === null || checkpointInput === '') {
    return bad('no durable checkpoint was provided');
  }

  let resolvedPath = null;
  let obj = null;
  if (typeof checkpointInput === 'string') {
    resolvedPath = path.resolve(checkpointInput);
    if (PARTIAL_SUFFIX.test(resolvedPath)) return bad(`checkpoint file ${path.basename(resolvedPath)} looks like an unfinished staging file`);
    let stat;
    try { stat = fs.statSync(resolvedPath); } catch { return bad(`checkpoint file ${resolvedPath} does not exist`); }
    if (!stat.isFile() || stat.size === 0) return bad(`checkpoint file ${resolvedPath} is empty or not a regular file`);
    let content;
    try { content = fs.readFileSync(resolvedPath, 'utf8'); } catch (error) { return bad(`checkpoint file ${resolvedPath} cannot be read (${error.message})`); }
    if (!content.trim()) return bad(`checkpoint file ${resolvedPath} is blank`);

    if (resolvedPath.toLowerCase().endsWith('.md')) {
      if (/<!--\s*checkpoint:(?:incomplete|partial|in-progress|torn)\s*-->/i.test(content) || /^status:\s*(?:incomplete|partial|in[-_ ]?progress|torn)\b/im.test(content)) {
        return bad('markdown checkpoint is marked incomplete or in-progress');
      }
      if (!/(?:<!--\s*checkpoint:(?:complete|ready)\s*-->|^status:\s*(?:complete|ready)\b)/im.test(content)) {
        return bad('markdown checkpoint lacks an explicit complete/ready marker');
      }
      const nextStep = str(/^next[_ ]step:\s*(.+)$/im.exec(content)?.[1]) ?? extractMarkdownSection(content, /^##\s+next\s+step\s*$/im);
      const partialWork = str(/^(?:partial|preserved)[_ ]work:\s*(.+)$/im.exec(content)?.[1]) ?? extractMarkdownSection(content, /^##\s+(?:partial|preserved)\s+work\s*$/im);
      if (!nextStep) return bad('markdown checkpoint does not state the next concrete step');
      if (!partialWork) return bad('markdown checkpoint does not record preserved partial work');
      return {
        ok: true,
        path: resolvedPath,
        generation: null,
        nextStep: nextStep.slice(0, MAX_NEXT_STEP_CHARS),
        partialWork: partialWork.slice(0, MAX_CHECKPOINT_SUMMARY_CHARS),
        artifacts: [],
        effects: undefined,
        outstandingEvent: null,
      };
    }

    try {
      obj = JSON.parse(content);
    } catch (error) {
      return bad(`checkpoint JSON is malformed or truncated (${error.message})`);
    }
  } else if (isRecord(checkpointInput)) {
    obj = checkpointInput;
    if (typeof obj.path === 'string' && obj.path.trim()) resolvedPath = path.resolve(obj.path);
  } else {
    return bad('checkpoint must be a file path or JSON object');
  }

  if (!isRecord(obj)) return bad('checkpoint payload must be a JSON object');
  if (obj.truncated === true || obj.complete === false) return bad('checkpoint is marked incomplete or truncated');
  const status = typeof obj.status === 'string' ? obj.status.trim().toLowerCase() : null;
  const isMarkedComplete = status === 'complete' || status === 'ready' || (status === null && obj.complete === true);
  if (!isMarkedComplete) {
    return bad(`checkpoint status must be "complete" or "ready" (got ${JSON.stringify(obj.status ?? 'missing')})`);
  }
  if (sessionId && str(obj.sessionId) && str(obj.sessionId) !== sessionId) {
    return bad(`checkpoint belongs to session ${str(obj.sessionId)}, not ${sessionId}`);
  }
  const nextStep = str(obj.nextStep ?? obj.next_step);
  if (!nextStep) return bad('checkpoint does not specify nextStep');

  const rawPartial = obj.partialWork ?? obj.partial_work ?? obj.preservedWork ?? obj.summary;
  let partialWorkText = null;
  if (typeof rawPartial === 'string' && rawPartial.trim()) {
    partialWorkText = rawPartial.trim();
  } else if (Array.isArray(rawPartial) && rawPartial.length > 0) {
    partialWorkText = JSON.stringify(rawPartial);
  } else if (isRecord(rawPartial) && Object.keys(rawPartial).length > 0) {
    partialWorkText = str(rawPartial.summary) ?? JSON.stringify(rawPartial);
  }
  if (!partialWorkText) return bad('checkpoint does not record preserved partialWork');

  const artifacts = [];
  const rawArtifacts = Array.isArray(obj.artifacts) ? obj.artifacts : (Array.isArray(obj.partialWork?.artifacts) ? obj.partialWork.artifacts : []);
  if (verifyFiles) {
    for (const item of rawArtifacts) {
      const entry = typeof item === 'string' ? { path: item } : isRecord(item) ? item : null;
      if (!entry || !str(entry.path)) return bad('checkpoint artifact entry is malformed');
      const full = path.resolve(resolvedPath ? path.dirname(resolvedPath) : process.cwd(), entry.path);
      if (PARTIAL_SUFFIX.test(full)) return bad(`checkpoint artifact ${entry.path} is a partial/staging file`);
      let data;
      try { data = fs.readFileSync(full); } catch { return bad(`checkpoint artifact ${entry.path} is missing or unreadable`); }
      if (data.length === 0) return bad(`checkpoint artifact ${entry.path} is empty`);
      if (str(entry.sha256)) {
        const got = crypto.createHash('sha256').update(data).digest('hex');
        if (!timingSafeHexEqual(got, str(entry.sha256))) return bad(`checkpoint artifact ${entry.path} sha256 mismatch`);
      }
      artifacts.push(full);
    }
  }

  return {
    ok: true,
    path: resolvedPath,
    generation: Number.isInteger(obj.generation) ? obj.generation : null,
    nextStep: nextStep.slice(0, MAX_NEXT_STEP_CHARS),
    partialWork: partialWorkText.slice(0, MAX_CHECKPOINT_SUMMARY_CHARS),
    artifacts,
    effects: obj.effects,
    outstandingEvent: isRecord(obj.outstandingEvent) ? obj.outstandingEvent : null,
  };
}

// ---------- External effects reconciliation gate ----------

// Every recorded external effect must be explicitly reconciled as `absent`/`confirmed_absent` or
// `applied`/`confirmed_applied` with a non-empty destination readback `ref`. Missing reconciliation fails closed.
export function verifyEffectsReconciled(effectsInput) {
  const bad = (reason, unresolved = []) => ({ ok: false, code: 'unresolved-effects', reason, unresolved });
  if (effectsInput === undefined || effectsInput === null) {
    return bad('external effect reconciliation was not supplied; supply verified effects list (empty array when none)');
  }
  let raw = effectsInput;
  if (typeof effectsInput === 'string') {
    const file = path.resolve(effectsInput);
    try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) { return bad(`effects file ${file} could not be read (${error.message})`); }
  }
  const list = Array.isArray(raw) ? raw : (isRecord(raw) && Array.isArray(raw.effects) ? raw.effects : null);
  if (!list) return bad('effects reconciliation must be an array (or { effects: [...] })');

  const unresolved = [];
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (!isRecord(item)) {
      unresolved.push({ index: i, reason: 'effect entry is not an object' });
      continue;
    }
    const id = str(item.id ?? item.operationId ?? item.key) ?? `effects[${i}]`;
    const status = typeof (item.status ?? item.reconciliation ?? item.state) === 'string'
      ? String(item.status ?? item.reconciliation ?? item.state).trim().toLowerCase()
      : 'unknown';
    if (status === 'absent' || status === 'confirmed_absent') continue;
    if (status === 'applied' || status === 'confirmed_applied') {
      const ref = str(item.ref ?? item.receipt ?? item.resultRef ?? item.destinationRef);
      if (!ref) unresolved.push({ id, status, reason: `applied effect "${id}" lacks destination readback ref` });
      continue;
    }
    unresolved.push({ id, status, reason: `effect "${id}" is "${status}" and must be reconciled before recovery` });
  }

  if (unresolved.length > 0) {
    return bad(unresolved[0].reason, unresolved);
  }
  return { ok: true, count: list.length, reconciled: true };
}

// ---------- Desk exclusive lease/transfer authority gate ----------

export function verifyDeskAuthority(authorityInput, { authorityMode = 'write-resumption', sessionId = null, scope = null, card = null, leaseToken = null, existingSuccessorId = null, now = Date.now() } = {}) {
  if (!AUTHORITY_MODES.includes(authorityMode)) {
    return { ok: false, code: 'authority-conflict', reason: `invalid authorityMode "${String(authorityMode)}"`, writeAuthorized: false };
  }

  let auth = authorityInput;
  if (typeof authorityInput === 'string') {
    const file = path.resolve(authorityInput);
    try { auth = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) {
      return { ok: false, code: 'authority-conflict', reason: `Desk authority file ${file} could not be read (${error.message})`, writeAuthorized: false };
    }
  }

  if (authorityMode === 'read-only-candidate') {
    if (isRecord(auth) && (auth.conflict === true || auth.denied === true)) {
      return { ok: false, code: 'authority-conflict', reason: str(auth.reason) ?? 'Desk reported an authority conflict for this scope', writeAuthorized: false };
    }
    return { ok: true, writeAuthorized: false, authorityMode: 'read-only-candidate', authority: null };
  }

  // `write-resumption` REQUIRES explicit, verified Desk exclusive authority.
  if (auth === undefined || auth === null) {
    return {
      ok: false,
      code: 'authority-missing',
      reason: 'Desk exclusive lease-transfer authority is required for write-resumption; verified host release alone permits only read-only-candidate',
      writeAuthorized: false,
    };
  }
  if (!isRecord(auth)) {
    return { ok: false, code: 'authority-conflict', reason: 'Desk authority payload must be a JSON object', writeAuthorized: false };
  }
  if (auth.conflict === true || auth.denied === true) {
    return { ok: false, code: 'authority-conflict', reason: str(auth.reason) ?? 'Desk authority conflict prevents write resumption', writeAuthorized: false };
  }
  if (str(auth.source)?.toLowerCase() !== 'desk') {
    return { ok: false, code: 'authority-conflict', reason: `write-resumption authority must come from source "desk", got "${String(auth.source ?? 'missing')}"`, writeAuthorized: false };
  }
  if (auth.granted !== true) {
    return { ok: false, code: 'authority-conflict', reason: 'Desk authority has not granted exclusive transfer (granted !== true)', writeAuthorized: false };
  }
  if (str(auth.mode) && str(auth.mode) !== 'write-resumption') {
    return { ok: false, code: 'authority-conflict', reason: `Desk authority mode is "${str(auth.mode)}", not "write-resumption"`, writeAuthorized: false };
  }
  const confirmedAt = str(auth.confirmedAt);
  const confirmedMs = confirmedAt ? Date.parse(confirmedAt) : NaN;
  if (!confirmedAt || Number.isNaN(confirmedMs) || confirmedMs > now + CLOCK_SLACK_MS) {
    return { ok: false, code: 'authority-conflict', reason: 'Desk authority confirmedAt is missing, invalid, or in the future', writeAuthorized: false };
  }
  const from = str(auth.from ?? auth.predecessor);
  if (!from || (sessionId && from !== sessionId)) {
    return { ok: false, code: 'authority-conflict', reason: `Desk authority predecessor (${from ?? 'missing'}) does not match session ${sessionId ?? '?'}`, writeAuthorized: false };
  }
  const authScope = str(auth.scope);
  if (scope && authScope && authScope !== scope) {
    return { ok: false, code: 'authority-conflict', reason: `Desk authority scope "${authScope}" does not match armed scope "${scope}"`, writeAuthorized: false };
  }
  const authCard = str(auth.card);
  if (card && authCard !== card) {
    return { ok: false, code: 'authority-conflict', reason: `Desk authority card (${authCard ?? 'missing'}) does not match scope card "${card}"`, writeAuthorized: false };
  }
  if (!card && authCard) {
    const c = validateCard(authCard, 'authority.card');
    if (!c.ok) return { ok: false, code: 'authority-conflict', reason: c.error, writeAuthorized: false };
  }
  const authLease = str(auth.leaseToken ?? auth.transferId ?? auth.ref);
  if (!authLease) {
    return { ok: false, code: 'authority-conflict', reason: 'Desk authority must include a non-empty leaseToken (or transferId)', writeAuthorized: false };
  }
  if (leaseToken && authLease !== leaseToken) {
    return { ok: false, code: 'authority-conflict', reason: `Desk authority leaseToken (${authLease}) does not match scope leaseToken (${leaseToken})`, writeAuthorized: false };
  }
  const authTo = str(auth.to);
  if (existingSuccessorId && authTo && authTo !== existingSuccessorId) {
    return { ok: false, code: 'authority-conflict', reason: `Desk authority names successor ${authTo}, conflicting with existing live successor ${existingSuccessorId}`, writeAuthorized: false };
  }

  return {
    ok: true,
    writeAuthorized: true,
    authorityMode: 'write-resumption',
    authority: {
      source: 'desk',
      granted: true,
      from,
      ...(authTo ? { to: authTo } : {}),
      ...(authScope ? { scope: authScope } : {}),
      ...(authCard ? { card: authCard } : {}),
      leaseToken: authLease,
      confirmedAt,
    },
  };
}

// ---------- Kickoff prompt & lineage recording ----------

// Builds the fresh successor C's kickoff prompt solely from durable state (zero caller hints).
export function abruptRecoveryPrompt({ predecessorId, name, nextName, checkpoint, authorityMode = 'write-resumption', outstandingEvent = null, where = null }) {
  const lines = [
    `Succeeds: ${predecessorId}`,
    '',
    `You are "${nextName}", the bounded recovery successor to "${plain(name || predecessorId, 80)}" (\`${predecessorId}\`) after verified abrupt local loss.`,
  ];

  if (authorityMode === 'read-only-candidate') {
    lines.push(
      '',
      '### Authority boundary: READ-ONLY CANDIDATE',
      '- Desk has NOT granted exclusive write-resumption lease authority yet.',
      '- Inspect durable state and prepare only. Do NOT perform external writes, git pushes, PR mutations, or other mutating side effects until Desk grants exclusive lease authority.',
    );
  } else {
    lines.push(
      '',
      '### Authority boundary: WRITE RESUMPTION AUTHORIZED',
      '- Host release of the prior writer generation and all descendants is verified, and Desk exclusive lease-transfer authority is confirmed for this scope.',
    );
  }

  lines.push('', '### Durable checkpoint (authoritative state)');
  if (checkpoint.path) lines.push(`- Checkpoint file: \`${checkpoint.path}\``);
  if (checkpoint.generation !== null && checkpoint.generation !== undefined) lines.push(`- Generation: ${checkpoint.generation}`);
  if (where) lines.push(`- Workspace context: ${where}`);
  lines.push(`- Preserved partial work: ${checkpoint.partialWork}`);
  lines.push(`- Next concrete step: ${checkpoint.nextStep}`);
  if (Array.isArray(checkpoint.artifacts) && checkpoint.artifacts.length > 0) {
    lines.push(`- Preserved artifacts: ${checkpoint.artifacts.map((a) => `\`${a}\``).join(', ')}`);
  }

  if (outstandingEvent && str(outstandingEvent.message)) {
    lines.push('', '### Preserved outstanding event');
    if (authorityMode === 'read-only-candidate') {
      lines.push('- An outstanding event was preserved across the crash and remains held until Desk grants write-resumption authority.');
    } else {
      lines.push('- An outstanding event was preserved across the crash and will route to you through confirmed wake cutover once your first turn completes.');
    }
  }

  lines.push(
    '',
    authorityMode === 'read-only-candidate'
      ? 'Verify the durable checkpoint above in read-only mode and report readiness without mutating external state.'
      : 'Resume directly at the next concrete step above from the durable checkpoint without redoing completed work.',
  );
  return lines.join('\n');
}

function recordRecoveryLineage(d, predecessorId, successorId) {
  if (!d?.state) return;
  const at = new Date(d.now()).toISOString();
  const lineage = readLineage(d);
  lineage[successorId] = { predecessor: predecessorId, at };
  writeJson(statePath(d, 'lineage'), { sessions: lineage });
  const successions = readSuccessions(d);
  successions[successorId] = { predecessor: predecessorId, marker: 'structured', offset: 0, at };
  writeJson(statePath(d, 'successions'), { sessions: successions });
}

// ---------- Core admission & execution (`planAbruptRecovery` / `applyAbruptRecovery`) ----------

function resolveScopeSettings(opts) {
  const cfg = isRecord(opts.config) ? opts.config : null;
  const scopeName = str(opts.scopeName ?? (typeof opts.scope === 'string' ? opts.scope : opts.scope?.name));
  const cfgScope = cfg && scopeName && isRecord(cfg.scopes?.[scopeName]) ? cfg.scopes[scopeName] : null;
  const inlineScope = isRecord(opts.scope) ? opts.scope : null;

  const sessionId = str(opts.sessionId ?? opts.row?.id ?? inlineScope?.session ?? cfgScope?.session) ?? '';
  const scopeKey = scopeName ?? (sessionId || 'unnamed');
  const maxAttempts = inlineScope?.maxAttempts ?? opts.maxAttempts ?? cfgScope?.maxAttempts ?? DEFAULT_MAX_RECOVERY_ATTEMPTS;

  const disarmed = opts.disarmed === true || inlineScope?.disarmed === true || cfgScope?.disarmed === true;
  let armed = false;
  let disarmReason = null;
  if (!disarmed) {
    if (opts.armed === true || inlineScope?.armed === true) armed = true;
    else if (cfg?.enabled === true && cfgScope?.armed === true) armed = true;
  }
  const boundScope = inlineScope ?? cfgScope;
  if (armed && boundScope) {
    if (boundScope.session && sessionId && boundScope.session !== sessionId) {
      armed = false;
      disarmReason = `scope "${scopeKey}" is armed for session ${boundScope.session}, not ${sessionId}`;
    } else if (boundScope.card && str(opts.card) && str(opts.card) !== boundScope.card) {
      armed = false;
      disarmReason = `scope "${scopeKey}" is armed for card "${boundScope.card}", not "${str(opts.card)}"`;
    } else if (boundScope.leaseToken && str(opts.leaseToken) && str(opts.leaseToken) !== boundScope.leaseToken) {
      armed = false;
      disarmReason = `scope "${scopeKey}" is armed for leaseToken ${boundScope.leaseToken}, not ${str(opts.leaseToken)}`;
    } else if (boundScope.schedule && str(opts.schedule) && str(opts.schedule) !== boundScope.schedule) {
      armed = false;
      disarmReason = `scope "${scopeKey}" is armed for schedule "${boundScope.schedule}", not "${str(opts.schedule)}"`;
    }
  }

  const card = str(opts.card ?? inlineScope?.card ?? cfgScope?.card);
  const leaseToken = str(opts.leaseToken ?? inlineScope?.leaseToken ?? cfgScope?.leaseToken);
  const schedule = str(opts.schedule ?? inlineScope?.schedule ?? cfgScope?.schedule);
  const authorityMode = opts.authorityMode ?? inlineScope?.authorityMode ?? cfgScope?.authorityMode ?? 'write-resumption';

  return { scopeKey, sessionId, armed, disarmed, disarmReason, maxAttempts, card, leaseToken, schedule, authorityMode };
}

async function evaluateAndMaybeApply(d, opts, apply) {
  const nowMs = opts.now ?? d?.now?.() ?? Date.now();
  const stateDir = opts.stateDir ?? opts.state ?? d?.state ?? null;
  const scope = resolveScopeSettings(opts);
  const { scopeKey, sessionId, armed, disarmed, disarmReason, maxAttempts, card, leaseToken, schedule, authorityMode } = scope;

  const cardCheck = validateCard(card);
  const leaseCheck = validateLeaseToken(leaseToken);
  const scheduleCheck = validateSchedule(schedule);

  const recoveryState = readAbruptRecoveryState(stateDir);
  const prevScopeState = isRecord(recoveryState.scopes[scopeKey]) ? recoveryState.scopes[scopeKey] : { attempts: 0, records: [] };
  const attempts = Number.isInteger(prevScopeState.attempts) ? prevScopeState.attempts : 0;
  const budget = { attempts, maxAttempts, remaining: Math.max(0, maxAttempts - attempts) };

  const held = (code, why, extra = {}) => ({
    ok: false,
    admitted: false,
    applied: false,
    decision: 'held',
    code,
    why,
    authorityMode,
    writeAuthorized: false,
    scope: scopeKey,
    predecessor_id: sessionId || null,
    successor_id: null,
    hostRelease: extra.receipt?.hostRelease ?? 'unknown',
    loss: extra.receipt?.loss ?? 'unknown',
    receiptPath: extra.receiptPath ?? null,
    receipt: extra.receipt ?? null,
    budget,
    ...extra,
  });

  // Gate 0: Validate scoped identifiers if supplied.
  if (!cardCheck.ok) return held('invalid-card', cardCheck.error);
  if (!leaseCheck.ok) return held('invalid-lease-token', leaseCheck.error);
  if (!scheduleCheck.ok) return held('invalid-schedule', scheduleCheck.error);
  if (!AUTHORITY_MODES.includes(authorityMode)) {
    return held('authority-conflict', `authorityMode must be "write-resumption" or "read-only-candidate", got "${String(authorityMode)}"`);
  }

  // Gate 1: Explicitly armed, bounded scope only (unarmed stays held, zero automatic respawn).
  if (!armed) {
    return held(
      'unarmed',
      disarmReason ?? (disarmed
        ? `scope "${scopeKey}" is explicitly disarmed; abrupt recovery is held`
        : `scope "${scopeKey}" is not explicitly armed for abrupt recovery`),
    );
  }

  if (!sessionId) {
    return held('unknown-writer', 'no predecessor session id was supplied for recovery');
  }

  // Gate 2: Host-confirmed writer-generation & all-descendants release + loss classification.
  let receipt;
  let receiptPath = null;
  let diagnostics = null;
  const expectedHost = str(opts.expectedHost ?? (opts.writer?.host && opts.writer.host !== 'local' ? opts.writer.host : null) ?? opts.localHost ?? d?.hostname?.() ?? os.hostname());

  if (opts.receipt !== undefined && opts.receipt !== null) {
    const verified = verifyHostReleaseReceipt(opts.receipt, {
      stateDir,
      publicKeyPem: opts.publicKeyPem,
      now: nowMs,
      expectedKind: opts.kind ?? 'abrupt',
      expectedSessionId: sessionId,
      expectedHost: opts.expectedHost !== undefined ? opts.expectedHost : (opts.remote ? undefined : expectedHost),
      expectedPid: isPositiveInt(opts.writer?.pid) ? opts.writer.pid : undefined,
      expectedProcessStartedAt: str(opts.writer?.processStartedAt) ?? undefined,
      expectedCard: cardCheck.value,
      expectedLeaseToken: leaseCheck.value,
      expectedSchedule: scheduleCheck.value ?? undefined,
      strictBindings: true,
    });
    if (!verified.ok) {
      return held(verified.code, verified.error, { receiptPath: verified.receiptPath ?? null });
    }
    receipt = verified.receipt;
    receiptPath = verified.receiptPath ?? null;
  } else {
    const inspected = await inspectHostRelease(d, {
      sessionId,
      kind: opts.kind ?? 'abrupt',
      writer: opts.writer,
      row: opts.row,
      historyLines: opts.historyLines,
      heartbeat: opts.heartbeat,
      stopSignal: opts.stopSignal,
      explicitStop: opts.explicitStop,
      assignment: opts.assignment,
      remote: opts.remote,
      host: opts.host,
      localHost: opts.localHost,
      card: cardCheck.value,
      leaseToken: leaseCheck.value,
      schedule: scheduleCheck.value,
      stateDir,
      persist: apply && opts.persist !== false,
      receiptPath: opts.receiptPath,
      listProcesses: opts.listProcesses,
      openBy: opts.openBy,
      selfPid: opts.selfPid,
      now: nowMs,
    });
    receipt = inspected.receipt;
    receiptPath = inspected.receiptPath;
    diagnostics = inspected.diagnostics;
  }

  if (receipt.hostRelease !== 'released') {
    return held(receipt.reasonCode, receipt.reason, { receipt, receiptPath, ...(diagnostics ? { diagnostics } : {}) });
  }
  if (receipt.loss !== 'verified') {
    const code = receipt.loss === 'explicit-stop'
      ? 'explicit-stop'
      : receipt.loss === 'stopped'
        ? 'session-stopped'
        : receipt.loss === 'missing-heartbeat'
          ? 'missing-heartbeat'
          : receipt.reasonCode || 'loss-unverified';
    return held(code, receipt.reason, { receipt, receiptPath, ...(diagnostics ? { diagnostics } : {}) });
  }

  // Gate 3: Complete durable checkpoint (partial work + next concrete step).
  const cp = verifyDurableCheckpoint(opts.checkpoint, { sessionId, verifyFiles: opts.verifyCheckpointFiles !== false });
  if (!cp.ok) {
    return held(cp.code, cp.reason, { receipt, receiptPath, ...(diagnostics ? { diagnostics } : {}) });
  }

  // Gate 4: Reconciled external effects (every recorded effect absent or applied with ref).
  const fx = verifyEffectsReconciled(opts.effects !== undefined ? opts.effects : cp.effects);
  if (!fx.ok) {
    return held(fx.code, fx.reason, { receipt, receiptPath, unresolvedEffects: fx.unresolved, ...(diagnostics ? { diagnostics } : {}) });
  }

  // Check for an already-live successor of `sessionId` (idempotency before spending budget or spawning duplicates).
  let liveRows = opts.listed ?? null;
  if (!liveRows && apply && typeof d?.exchange === 'function') {
    try { liveRows = await rows(d); } catch { liveRows = null; }
  }
  let existingSuccessorId = null;
  let existingSuccessorRow = null;
  if (liveRows) {
    const liveIds = liveRows.map((r) => r.id);
    const successions = allSuccessions(d, liveIds, { write: false });
    existingSuccessorId = liveSuccessorOf(sessionId, liveIds, successions);
    if (existingSuccessorId) existingSuccessorRow = liveRows.find((r) => r.id === existingSuccessorId) ?? null;
  }

  // Gate 5: Desk exclusive lease-transfer authority prerequisite.
  const auth = verifyDeskAuthority(opts.authority, {
    authorityMode,
    sessionId,
    scope: scopeKey,
    card: cardCheck.value,
    leaseToken: leaseCheck.value,
    existingSuccessorId,
    now: nowMs,
  });
  if (!auth.ok) {
    return held(auth.code, auth.reason, { receipt, receiptPath, ...(diagnostics ? { diagnostics } : {}) });
  }

  const outstandingEvent = isRecord(opts.outstandingEvent) ? opts.outstandingEvent : cp.outstandingEvent;

  // Idempotent return when a live successor for this predecessor already exists.
  if (existingSuccessorId) {
    const cutover = auth.writeAuthorized
      ? { from: sessionId, to: existingSuccessorId, confirmedAt: auth.authority.confirmedAt, ...(scheduleCheck.value ? { schedule: scheduleCheck.value } : {}) }
      : null;
    return {
      ok: true,
      admitted: true,
      applied: false,
      alreadyRecovered: true,
      decision: 'already-recovered',
      code: 'already-recovered',
      why: `live successor ${existingSuccessorId.slice(0, 8)} already exists for ${sessionId.slice(0, 8)}`,
      authorityMode,
      writeAuthorized: auth.writeAuthorized,
      scope: scopeKey,
      predecessor_id: sessionId,
      successor_id: existingSuccessorId,
      name: existingSuccessorRow?.name ?? null,
      hostRelease: receipt.hostRelease,
      loss: receipt.loss,
      receiptPath,
      receipt,
      budget,
      checkpoint: { path: cp.path, generation: cp.generation, nextStep: cp.nextStep, partialWork: cp.partialWork },
      effects: { count: fx.count, reconciled: true },
      cutover,
      outstandingEvent: outstandingEvent ? buildOutstandingEventOutcome(outstandingEvent, sessionId, cutover, auth.writeAuthorized) : null,
      ...(diagnostics ? { diagnostics } : {}),
    };
  }

  // Gate 6: Persisted bounded recovery budget.
  if (attempts >= maxAttempts) {
    return held(
      'budget-exhausted',
      `recovery budget exhausted (${attempts}/${maxAttempts} attempt(s) used for scope "${scopeKey}")`,
      { receipt, receiptPath, ...(diagnostics ? { diagnostics } : {}) },
    );
  }

  // Plan mode: read-only, zero spawns, zero budget writes.
  if (!apply) {
    return {
      ok: true,
      admitted: true,
      applied: false,
      alreadyRecovered: false,
      decision: 'planned',
      code: 'admitted',
      why: auth.writeAuthorized
        ? `all gates clear for write-resumption recovery of ${sessionId.slice(0, 8)}`
        : `all host gates clear for read-only-candidate launch of ${sessionId.slice(0, 8)} (write resumption remains held without Desk authority)`,
      authorityMode,
      writeAuthorized: auth.writeAuthorized,
      scope: scopeKey,
      predecessor_id: sessionId,
      successor_id: null,
      hostRelease: receipt.hostRelease,
      loss: receipt.loss,
      receiptPath,
      receipt,
      budget,
      checkpoint: { path: cp.path, generation: cp.generation, nextStep: cp.nextStep, partialWork: cp.partialWork },
      effects: { count: fx.count, reconciled: true },
      cutover: null,
      outstandingEvent: outstandingEvent ? { preserved: true, delivered: false } : null,
      ...(diagnostics ? { diagnostics } : {}),
    };
  }

  // Apply mode: create fresh `Succeeds: <B>` successor C solely from durable state (zero caller hints).
  const targetRow = opts.row ?? liveRows?.find((r) => rowMatchesId(r, sessionId)) ?? null;
  const meta = await predecessorMeta(d, sessionId, targetRow);
  const oldName = str(opts.name) ?? meta.name ?? sessionId;
  const nextName = nextSessionName(oldName);
  const where = meta.branch ? `branch ${meta.branch}${meta.projectRepo ? ` (${meta.projectRepo})` : ''}` : null;
  const prompt = abruptRecoveryPrompt({
    predecessorId: sessionId,
    name: oldName,
    nextName,
    checkpoint: cp,
    authorityMode,
    outstandingEvent,
    where,
  });

  const isChat = meta.sessionType === 'general_chat' || !meta.projectId;
  const permissionMode = auth.writeAuthorized ? (meta.permissionMode || 'allow-all') : 'manual';
  const kickoffMode = auth.writeAuthorized ? (meta.mode || 'autopilot') : 'plan';
  const createArgs = {
    ...(isChat ? { session_kind: 'chat' } : {
      project_id: meta.projectId,
      workspace_type: meta.workspaceType === 'branch' ? 'branch' : 'worktree',
      ...(meta.workspaceType === 'branch' && meta.branch ? { branch_name: meta.branch } : {}),
    }),
    name: nextName,
    as_user: true,
    allow_blocked_model: Boolean(meta.model),
    kickoff: {
      prompt,
      mode: kickoffMode,
      ...(meta.model ? { model: meta.model } : {}),
      ...(meta.agent ? { agent: meta.agent } : {}),
      ...(meta.reasoningEffort ? { reasoning_effort: meta.reasoningEffort } : {}),
      ...(meta.contextTier ? { context_tier: meta.contextTier } : {}),
      permission_mode: permissionMode,
    },
  };

  const createSession = opts.createSession ?? create;
  let created;
  try {
    created = await createSession(d, createArgs);
  } catch (error) {
    created = { ok: false, error: error?.message || String(error) };
  }

  const nextAttempts = attempts + 1;
  const updatedBudget = { attempts: nextAttempts, maxAttempts, remaining: Math.max(0, maxAttempts - nextAttempts) };
  const attemptAt = new Date(nowMs).toISOString();

  if (!created?.ok || !created?.session_id) {
    // Persisting failed launch attempt prevents infinite crash-loop retries.
    const nextRecords = [...(Array.isArray(prevScopeState.records) ? prevScopeState.records : []), {
      at: attemptAt,
      predecessorId: sessionId,
      successorId: created?.session_id ?? null,
      outcome: 'failed',
      error: created?.error ?? 'could not create successor session',
      authorityMode,
      receiptPath,
      ...(cardCheck.value ? { card: cardCheck.value } : {}),
      ...(leaseCheck.value ? { leaseToken: leaseCheck.value } : {}),
    }].slice(-25);
    recoveryState.scopes[scopeKey] = { attempts: nextAttempts, maxAttempts, lastAttemptAt: attemptAt, records: nextRecords };
    writeAbruptRecoveryState(stateDir, recoveryState);
    return {
      ok: false,
      admitted: true,
      applied: false,
      alreadyRecovered: false,
      decision: 'failed',
      code: 'spawn-failed',
      why: created?.error || 'could not create successor session',
      authorityMode,
      writeAuthorized: auth.writeAuthorized,
      scope: scopeKey,
      predecessor_id: sessionId,
      successor_id: created?.session_id ?? null,
      hostRelease: receipt.hostRelease,
      loss: receipt.loss,
      receiptPath,
      receipt,
      budget: updatedBudget,
      error: created?.error || 'could not create successor session',
    };
  }

  const successorId = created.session_id;
  recordRecoveryLineage(d, sessionId, successorId);

  const nextRecords = [...(Array.isArray(prevScopeState.records) ? prevScopeState.records : []), {
    at: attemptAt,
    predecessorId: sessionId,
    successorId,
    outcome: 'recovered',
    authorityMode,
    writeAuthorized: auth.writeAuthorized,
    hostRelease: receipt.hostRelease,
    loss: receipt.loss,
    receiptPath,
    checkpointGeneration: cp.generation,
    ...(cardCheck.value ? { card: cardCheck.value } : {}),
    ...(leaseCheck.value ? { leaseToken: leaseCheck.value } : {}),
  }].slice(-25);
  recoveryState.scopes[scopeKey] = { attempts: nextAttempts, maxAttempts, lastAttemptAt: attemptAt, records: nextRecords };
  writeAbruptRecoveryState(stateDir, recoveryState);

  const cutover = auth.writeAuthorized
    ? { from: sessionId, to: successorId, confirmedAt: auth.authority.confirmedAt, ...(scheduleCheck.value ? { schedule: scheduleCheck.value } : {}) }
    : null;

  return {
    ok: true,
    admitted: true,
    applied: true,
    alreadyRecovered: false,
    decision: 'recovered',
    code: 'recovered',
    why: auth.writeAuthorized
      ? `launched fresh successor "${nextName}" (${successorId.slice(0, 8)}) with write-resumption authority`
      : `launched read-only candidate "${nextName}" (${successorId.slice(0, 8)}); writes remain held until Desk grants authority`,
    authorityMode,
    writeAuthorized: auth.writeAuthorized,
    scope: scopeKey,
    predecessor_id: sessionId,
    successor_id: successorId,
    name: nextName,
    hostRelease: receipt.hostRelease,
    loss: receipt.loss,
    receiptPath,
    receipt,
    budget: updatedBudget,
    checkpoint: { path: cp.path, generation: cp.generation, nextStep: cp.nextStep, partialWork: cp.partialWork },
    effects: { count: fx.count, reconciled: true },
    cutover,
    outstandingEvent: outstandingEvent ? buildOutstandingEventOutcome(outstandingEvent, sessionId, cutover, auth.writeAuthorized) : null,
    ...(diagnostics ? { diagnostics } : {}),
  };
}

function buildOutstandingEventOutcome(event, predecessorId, cutover, writeAuthorized) {
  if (!writeAuthorized || !cutover) {
    return {
      preserved: true,
      delivered: false,
      heldReason: 'read-only-candidate does not activate write-wake cutover until Desk grants exclusive authority',
    };
  }
  const wake = {
    ...(str(event.name) ? { name: str(event.name) } : {}),
    session: predecessorId,
    message: String(event.message ?? ''),
    cutover,
    ...(str(event.repo) ? { repo: str(event.repo) } : {}),
    ...(str(event.seenAt) ? { seenAt: str(event.seenAt) } : {}),
    ...(str(event.replaces) ? { replaces: str(event.replaces) } : {}),
    ...(Array.isArray(event.done) ? { done: event.done } : {}),
  };
  return { preserved: true, delivered: false, wake };
}

export function planAbruptRecovery(d, opts = {}) {
  return evaluateAndMaybeApply(d, opts, false);
}

export function applyAbruptRecovery(d, opts = {}) {
  return evaluateAndMaybeApply(d, opts, true);
}

// Concise plain-language rendering for CLI text mode.
export function renderAbruptRecovery(result) {
  if (!result) return '';
  if (result.valid !== undefined) {
    return result.valid
      ? `valid receipt (${result.receipt.kind}): session ${result.receipt.sessionId} hostRelease=${result.receipt.hostRelease} loss=${result.receipt.loss} keyId=${result.receipt.provenance.keyId.slice(0, 12)}`
      : `invalid receipt (${result.code}): ${result.error}`;
  }
  if (result.schemaVersion === RECEIPT_SCHEMA_VERSION && result.decision === undefined) {
    return `${result.sessionId}  kind=${result.kind}  hostRelease=${result.hostRelease}  loss=${result.loss}  code=${result.reasonCode}${result.receiptPath ? `  receipt=${result.receiptPath}` : ''}  (${result.reason})`;
  }
  if (result.decision === 'held') {
    return `held (${result.code}): ${result.why} [hostRelease=${result.hostRelease}, loss=${result.loss}]`;
  }
  if (result.decision === 'planned') {
    return `would recover ${result.predecessor_id} (${result.authorityMode}): ${result.why}`;
  }
  if (result.decision === 'already-recovered') {
    return `already recovered ${result.predecessor_id} -> ${result.successor_id} (${result.authorityMode})`;
  }
  if (result.decision === 'recovered') {
    return `recovered ${result.predecessor_id} -> ${result.successor_id} (${result.authorityMode}): ${result.why}`;
  }
  return `failed (${result.code ?? 'error'}): ${result.why ?? result.error ?? 'unknown error'}`;
}
