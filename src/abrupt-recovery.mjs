// Host-verified abrupt-loss recovery for explicitly armed, non-oversize workers mid-assignment.
//
// Separation of responsibilities:
// - Shepherd verifies local OS process release (recorded writer generation + all descendants, locks, and open handles),
//   classifies loss without inferring death from history size or silence, signs durable host-release receipts with an
//   isolated per-state Ed25519 keypair (`shepherd-ed25519-v1`), checks durable checkpoint completeness, external effect
//   reconciliation, and bounded recovery budgets.
// - Desk remains the sole exclusive lease-transfer and write-resumption authority through its durable Git lease ref
//   (`refs/leases/<sha256(card)>`). For `write-resumption`, Shepherd reads and verifies that Git lease ref directly
//   (rejecting caller-asserted grant JSON), binds strictly to the live non-read-only session matching Desk's `claim.owner`
//   without minting a mismatched session ID or mutating permissions, and delivers individual per-operation destination
//   outcomes without prescribing a scripted next step.
// - Verified local host release alone never authorizes write resumption (`read-only-candidate` stays read-only and is
//   never promoted). Unarmed scopes stay held (zero automatic respawn, no second daemon).
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileGroup as execFile } from './group-exec.mjs';
import { automaticMessages, noteAutomatic } from './automatic-messages.mjs';
import { stateDir as usualState } from './sessions.mjs';
import { nextSessionName, predecessorMeta } from './cold-handoff.mjs';
import { restoreHistory } from './compress.mjs';
import { ShepherdError } from './error.mjs';
import { allSuccessions, liveSuccessorOf } from './handoff.mjs';
import { foldHistory, loopState, readFrom, readTail, standingStop } from './history.mjs';
import { plain } from './notice.mjs';
import { create } from './operate.mjs';
import { rowMatchesId, rows } from './rows.mjs';
import { readJson, statePath, writeJson } from './store.mjs';
import { explicitStopReason, isCrashStopDetail, stoppedReason } from './wakes.mjs';

export const RECEIPT_SCHEMA_VERSION = 1;
export const PROVENANCE_SCHEME = 'shepherd-ed25519-v1';
export const LEASE_REF_PREFIX = 'refs/leases/';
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
const GIT_TIMEOUT_MS = 15_000;
const DELIVERY_WAIT_MS = 120_000;
const MAX_PS_BUFFER = 64 << 20;
const MAX_GIT_BUFFER = 16 << 20;
const MAX_CHECKPOINT_SUMMARY_CHARS = 3000;
const MAX_NEXT_STEP_CHARS = 1000;
const READ_ONLY_SCAN_BYTES = 65_536;
const READ_ONLY_MARKER = 'READ-ONLY CANDIDATE';
const PARTIAL_SUFFIX = /\.(?:tmp|part|partial|inprogress|incomplete|staging)$/i;

const isRecord = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : null);
const isExactTrimmed = (v) => typeof v === 'string' && v.length > 0 && v.trim() === v;
const isPositiveInt = (v) => Number.isInteger(v) && v > 0;
const isZombieStat = (stat) => typeof stat === 'string' && /^z/i.test(stat.trim());
const sha256Hex = (data) => crypto.createHash('sha256').update(data, 'utf8').digest('hex');
const squash = (s) => String(s || '').replace(/\s+/g, ' ').trim();

// Deterministic Git lease ref for one card on Desk's shared lease authority (`refs/leases/<sha256(card)>`).
export const deskLeaseRef = (card) => `${LEASE_REF_PREFIX}${sha256Hex(String(card))}`;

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
      if (entry.authorityRepo !== undefined && !str(entry.authorityRepo)) {
        throw bad(`scopes.${name}.authorityRepo must be a non-empty Git repository path`);
      }
      const selectedWorker = entry.selectedWorkerId ?? entry.selectedWorker;
      if (selectedWorker !== undefined && !str(selectedWorker)) {
        throw bad(`scopes.${name}.selectedWorkerId must be a non-empty session id`);
      }
      Object.defineProperty(scopes, name.trim(), { enumerable: true, writable: true, configurable: true, value: {
        name: name.trim(),
        armed: entry.armed === true && entry.disarmed !== true,
        disarmed: entry.disarmed === true,
        maxAttempts: entry.maxAttempts ?? DEFAULT_MAX_RECOVERY_ATTEMPTS,
        ...(entry.session ? { session: entry.session.trim() } : {}),
        ...(card.value ? { card: card.value } : {}),
        ...(leaseToken.value ? { leaseToken: leaseToken.value } : {}),
        ...(schedule.value ? { schedule: schedule.value } : {}),
        ...(entry.authorityMode ? { authorityMode: entry.authorityMode } : {}),
        ...(entry.authorityRepo ? { authorityRepo: entry.authorityRepo.trim() } : {}),
        ...(selectedWorker ? { selectedWorkerId: selectedWorker.trim() } : {}),
      } });
    }
  }
  return { enabled: raw.enabled === true, scopes };
}

export function readAbruptRecoveryState(stateDir) {
  if (!stateDir) return { scopes: {} };
  const parsed = readJson(abruptRecoveryStateFile(stateDir), { scopes: {} });
  return { scopes: isRecord(parsed?.scopes) ? parsed.scopes : {} };
}

function readRecoveryStateForWrite(stateDir) {
  if (!stateDir) return { scopes: {} };
  let text;
  try { text = fs.readFileSync(abruptRecoveryStateFile(stateDir), 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return { scopes: {} };
    throw error;
  }
  const state = JSON.parse(text);
  if (!isRecord(state?.scopes)) throw new Error('abrupt recovery state has no valid scopes');
  return state;
}

function updateRecoveryScope(stateDir, scopeKey, update) {
  // Refresh after awaited work; this read/rename is not a cross-process compare-and-swap.
  const state = readRecoveryStateForWrite(stateDir);
  const current = Object.hasOwn(state.scopes, scopeKey) ? state.scopes[scopeKey] : undefined;
  if (current !== undefined && (!isRecord(current) || !Number.isSafeInteger(current.attempts) || current.attempts < 0)) {
    throw new Error(`invalid recovery attempt state for scope "${scopeKey}"`);
  }
  state.scopes = { ...state.scopes, [scopeKey]: update(current ?? { attempts: 0, records: [], deliveries: {} }, state) };
  if (stateDir) writeFileAtomic(abruptRecoveryStateFile(stateDir), `${JSON.stringify(state, null, 2)}\n`);
  return state;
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
export function listHostProcesses({ psPath = psBinary(), timeoutMs = PS_TIMEOUT_MS, commands = true } = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, LC_ALL: 'C', TZ: 'UTC' };
    const fields = `pid=,ppid=,pgid=,stat=,lstart=,${commands ? 'command' : 'comm'}=`;
    execFile(psPath, ['-A', '-ww', '-o', fields], { encoding: 'utf8', timeout: timeoutMs, maxBuffer: MAX_PS_BUFFER, env }, (err, stdout, stderr) => {
      if (err) {
        const detail = String(stderr || '').trim().split('\n')[0] || err.message;
        return reject(new Error(`ps failed: ${detail}`));
      }
      resolve(parseProcessTable(stdout));
    });
  });
}

// When one process started, as ps prints it alone (`ps -o lstart= -p <pid>`), returned untouched. macOS pads it with
// trailing spaces; collapse whitespace before comparing it with a table's processStartRaw.
export function readProcessField(pid, field, { psPath = psBinary(), timeoutMs = PS_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    if (!isPositiveInt(pid) || field !== 'lstart') return reject(new Error('bad process field read'));
    const env = { ...process.env, LC_ALL: 'C', TZ: 'UTC' };
    execFile(psPath, ['-o', `${field}=`, '-p', String(pid)], { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 1 << 16, env }, (err, stdout) => {
      if (err) return reject(new Error(`ps failed: ${err.message}`));
      resolve(String(stdout));
    });
  });
}

// macOS's own answer for a process's executable: libproc's proc_pidpath, reached through osascript's JavaScript bridge,
// printed as one JSON string. It is the file the kernel runs, never argv[0], with symlinks resolved.
const PIDPATH_JXA = `function run(argv) {
  ObjC.bindFunction('proc_pidpath', ['int', ['int', 'void *', 'unsigned int']]);
  const data = $.NSMutableData.dataWithLength(4096);
  const n = $.proc_pidpath(Number(argv[0]), data.mutableBytes, 4096);
  if (!(n > 0)) throw new Error('proc_pidpath failed');
  return JSON.stringify(ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data.subdataWithRange($.NSMakeRange(0, n)), $.NSUTF8StringEncoding)));
}`;

// The executable one process runs, by its path on disk, never its argv[0]: /proc/<pid>/exe where there is /proc (Linux),
// else proc_pidpath (macOS). Rejects when it cannot be read.
export async function readProcessExe(pid, { proc = '/proc', osascript = '/usr/bin/osascript', timeoutMs = PS_TIMEOUT_MS } = {}) {
  if (!isPositiveInt(pid)) throw new Error('bad process exe read');
  if (fs.existsSync(`${proc}/self/exe`)) return fs.promises.readlink(`${proc}/${pid}/exe`);
  if (!fs.existsSync(osascript)) throw Object.assign(new Error('no /proc and no osascript'), { code: 'ENOENT' });
  const out = await new Promise((resolve, reject) => {
    execFile(osascript, ['-l', 'JavaScript', '-e', PIDPATH_JXA, String(pid)], { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 1 << 16 }, (err, stdout) => {
      if (err) return reject(new Error(`proc_pidpath failed: ${err.message.split('\n')[0]}`));
      resolve(String(stdout));
    });
  });
  let exe;
  try { exe = JSON.parse(out); } catch { throw new Error('proc_pidpath gave no path'); }
  if (typeof exe !== 'string' || !exe) throw new Error('proc_pidpath gave no path');
  return exe;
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

export function ancestorsOfPid(pid, byPid) {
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

// The PIDs with an inuse.<pid>.lock in a session's folder. By default, a folder that cannot be read lists none. With
// strict, only a folder that does not exist lists none; anything else that stops the listing throws, so a caller that
// needs the whole set can tell no lock from an unread one.
export function readInuseLockPids(copilotHome, sessionId, { strict = false } = {}) {
  if (!copilotHome || !SAFE_ID.test(String(sessionId || ''))) {
    if (strict) throw Object.assign(new Error('no session folder to list'), { code: 'EINVAL' });
    return [];
  }
  const dir = path.join(copilotHome, 'session-state', sessionId);
  let names;
  try { names = fs.readdirSync(dir); }
  catch (error) {
    if (strict && error.code !== 'ENOENT') throw error;
    return [];
  }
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

function hasExplicitStopEvidence({ row, d = null, standing = null, historySignals, stopSignal, explicitStop, assignment }) {
  if (explicitStop === true || stopSignal === 'explicit-stop') return 'explicit stop requested or recorded';
  if (assignment?.status === 'stopped-by-user' || assignment?.explicitStop === true) return 'assignment was explicitly stopped by the person';
  if (standing?.stopped || historySignals.loop.why === 'stopped by the person' || historySignals.sawUserAbort) return 'session history ends with a user-initiated stop';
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
  const standing = sessionId && typeof d?.historyPath === 'function' ? standingStop(d.historyPath(sessionId), null, automaticMessages(stateDir, d?.state, usualState())) : null;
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
    const explicitWhy = hasExplicitStopEvidence({ row: opts.row, d, standing, historySignals, stopSignal: opts.stopSignal, explicitStop: opts.explicitStop, assignment: opts.assignment });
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
    standing,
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

  // Someone may act on this receipt alone, so it can't call the loss verified while a stop may be hidden.
  if (standing && standing.read !== 'whole') {
    return finalize({
      processGroup: observedPgid,
      processStartRaw: observedStartRaw,
      descendantsChecked: true,
      descendantsGone: true,
      livePids: [],
      hostRelease: 'released',
      loss: 'unknown',
      reasonCode: 'stop-unverified',
      reason: `writer exited, but ${stopUnverified(sessionId, standing.read)}`,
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
// and carries preserved partial work (and optional nextStep) plus SHA-256-verified artifacts.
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
      if (!partialWork) return bad('markdown checkpoint does not record preserved partial work');
      return {
        ok: true,
        path: resolvedPath,
        generation: null,
        nextStep: nextStep ? nextStep.slice(0, MAX_NEXT_STEP_CHARS) : null,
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
    nextStep: nextStep ? nextStep.slice(0, MAX_NEXT_STEP_CHARS) : null,
    partialWork: partialWorkText.slice(0, MAX_CHECKPOINT_SUMMARY_CHARS),
    artifacts,
    effects: obj.effects,
    outstandingEvent: isRecord(obj.outstandingEvent) ? obj.outstandingEvent : null,
  };
}

// ---------- External effects reconciliation gate ----------

const DISPOSITION_BY_STATE = {
  applied: 'already_applied_do_not_replay',
  absent: 'confirmed_absent_safe_to_apply',
};

// Every recorded external effect must be explicitly reconciled as `absent` or `applied` with a non-empty destination
// readback `ref`, non-empty `key` and `destination`, no duplicate keys, and `fencing: "fenced"` (when `requireFenced`
// is true, the default). Retains and returns all per-operation destination outcomes.
export function verifyEffectsReconciled(effectsInput, { requireFenced = true, requireDisposition = false, strictDeskShape = false } = {}) {
  const bad = (reason, unresolved = []) => ({ ok: false, code: 'unresolved-effects', reason, unresolved });
  if (effectsInput === undefined || effectsInput === null) {
    return bad('external effect reconciliation was not supplied; supply verified effects list (empty array when none)');
  }
  let raw = effectsInput;
  if (typeof effectsInput === 'string') {
    const file = path.resolve(effectsInput);
    try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) { return bad(`effects file ${file} could not be read (${error.message})`); }
  }
  const list = Array.isArray(raw)
    ? raw
    : (isRecord(raw) && Array.isArray(raw.reconciledEffects)
      ? raw.reconciledEffects
      : (isRecord(raw) && Array.isArray(raw.effects) ? raw.effects : null));
  if (!list) return bad('effects reconciliation must be an array (or { effects: [...] } / { reconciledEffects: [...] })');

  const seenKeys = new Set();
  const outcomes = [];
  const unresolved = [];

  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (!isRecord(item)) {
      unresolved.push({ index: i, reason: 'effect entry is not an object' });
      continue;
    }

    const key = strictDeskShape
      ? (isExactTrimmed(item.key) ? item.key : null)
      : (item.key !== undefined ? str(item.key) : str(item.id ?? item.operationId));
    if (!key) {
      unresolved.push({ index: i, reason: `effects[${i}] is missing a non-empty key` });
      continue;
    }
    if (seenKeys.has(key)) {
      unresolved.push({ key, reason: `duplicate effect key "${key}"` });
      continue;
    }
    seenKeys.add(key);

    const destination = strictDeskShape
      ? (isExactTrimmed(item.destination) ? item.destination : null)
      : str(item.destination);
    if (!destination) {
      unresolved.push({ key, reason: `effect "${key}" is missing a non-empty destination` });
      continue;
    }

    const rawFencing = item.fencing === undefined || item.fencing === null
      ? null
      : (typeof item.fencing === 'string' ? item.fencing.trim().toLowerCase() : String(item.fencing));
    if (requireFenced) {
      if (rawFencing !== 'fenced') {
        unresolved.push({ key, destination, fencing: rawFencing ?? 'missing', reason: `effect "${key}" on "${destination}" has fencing "${rawFencing ?? 'missing'}", not "fenced"` });
        continue;
      }
    } else if (rawFencing !== null && rawFencing !== 'fenced') {
      unresolved.push({ key, destination, fencing: rawFencing, reason: `effect "${key}" on "${destination}" has fencing "${rawFencing}", not "fenced"` });
      continue;
    }

    const rawState = strictDeskShape
      ? item.state
      : (item.state ?? item.status ?? item.reconciliation);
    const normalizedRaw = typeof rawState === 'string' ? rawState.trim().toLowerCase() : 'unknown';
    let state = null;
    if (strictDeskShape) {
      if (rawState === 'applied' || rawState === 'absent') state = rawState;
    } else if (normalizedRaw === 'applied' || normalizedRaw === 'confirmed_applied') {
      state = 'applied';
    } else if (normalizedRaw === 'absent' || normalizedRaw === 'confirmed_absent') {
      state = 'absent';
    }
    if (!state) {
      unresolved.push({ key, destination, state: String(rawState ?? 'unknown'), reason: `effect "${key}" on "${destination}" is "${String(rawState ?? 'unknown')}" and must be reconciled before recovery` });
      continue;
    }

    let ref = null;
    if (state === 'applied') {
      ref = strictDeskShape
        ? (isExactTrimmed(item.ref) ? item.ref : null)
        : str(item.ref ?? item.destinationRef ?? item.resultRef ?? item.receipt);
      if (!ref) {
        unresolved.push({ key, destination, state, reason: `applied effect "${key}" on "${destination}" lacks destination readback ref` });
        continue;
      }
    } else if (item.ref !== undefined && item.ref !== null) {
      ref = strictDeskShape ? (isExactTrimmed(item.ref) ? item.ref : null) : str(item.ref);
      if (!ref) {
        unresolved.push({ key, destination, state, reason: `absent effect "${key}" on "${destination}" carries an empty ref` });
        continue;
      }
    }

    const expectedDisposition = DISPOSITION_BY_STATE[state];
    if (item.disposition !== undefined && item.disposition !== expectedDisposition) {
      unresolved.push({ key, destination, state, disposition: item.disposition, reason: `effect "${key}" disposition "${String(item.disposition)}" disagrees with state "${state}"` });
      continue;
    }
    if (requireDisposition && item.disposition !== expectedDisposition) {
      unresolved.push({ key, destination, state, reason: `effect "${key}" is missing required disposition "${expectedDisposition}"` });
      continue;
    }

    outcomes.push({
      key,
      destination,
      fencing: rawFencing ?? 'fenced',
      state,
      ...(ref ? { ref } : {}),
      disposition: expectedDisposition,
    });
  }

  if (unresolved.length > 0) {
    return bad(unresolved[0].reason, unresolved);
  }
  return { ok: true, count: outcomes.length, reconciled: true, outcomes };
}

function crossCheckDeskEffects(rawEffects, rawReconciled, rawCoverage) {
  const bad = (reason, unresolved = []) => ({ ok: false, code: 'unresolved-effects', reason, unresolved });
  if (!Array.isArray(rawEffects) || !Array.isArray(rawReconciled)) {
    return bad('Desk recoveredFrom must include both effects and reconciledEffects arrays');
  }
  const fxCheck = verifyEffectsReconciled(rawEffects, { requireFenced: true, strictDeskShape: true });
  if (!fxCheck.ok) return fxCheck;
  const recCheck = verifyEffectsReconciled(rawReconciled, { requireFenced: true, requireDisposition: true, strictDeskShape: true });
  if (!recCheck.ok) return recCheck;

  if (fxCheck.outcomes.length !== recCheck.outcomes.length) {
    return bad(`Desk recoveredFrom.effects (${fxCheck.outcomes.length}) and reconciledEffects (${recCheck.outcomes.length}) counts disagree`);
  }
  const recByKey = new Map(recCheck.outcomes.map((o) => [o.key, o]));
  for (const fx of fxCheck.outcomes) {
    const rec = recByKey.get(fx.key);
    if (!rec) return bad(`Desk recoveredFrom.reconciledEffects dropped effect "${fx.key}"`);
    if (rec.destination !== fx.destination || rec.fencing !== fx.fencing || rec.state !== fx.state || (rec.ref ?? null) !== (fx.ref ?? null) || rec.disposition !== fx.disposition) {
      return bad(`Desk recoveredFrom.reconciledEffects disagrees with effects for "${fx.key}"`);
    }
  }

  if (!isRecord(rawCoverage)) {
    return bad('Desk recoveredFrom is missing fencingCoverage');
  }
  if (rawCoverage.leaseAuthorityFenced !== true || rawCoverage.readbackRecorded !== true || rawCoverage.allReportedDestinationsFenced !== true) {
    return bad('Desk recoveredFrom.fencingCoverage does not confirm fenced readback for all reported destinations');
  }
  if (!Array.isArray(rawCoverage.unfencedDestinations) || rawCoverage.unfencedDestinations.length > 0) {
    return bad('Desk recoveredFrom.fencingCoverage reports unfenced destination(s)');
  }
  if (!Array.isArray(rawCoverage.unknownFencingDestinations) || rawCoverage.unknownFencingDestinations.length > 0) {
    return bad('Desk recoveredFrom.fencingCoverage reports unknown-fencing destination(s)');
  }
  if (!Array.isArray(rawCoverage.reportedFencedDestinations)) {
    return bad('Desk recoveredFrom.fencingCoverage is missing reportedFencedDestinations');
  }
  const fencedSet = new Set(rawCoverage.reportedFencedDestinations);
  for (const outcome of recCheck.outcomes) {
    if (!fencedSet.has(outcome.destination)) {
      return bad(`Desk recoveredFrom.fencingCoverage omits fenced destination "${outcome.destination}" for effect "${outcome.key}"`);
    }
  }

  return { ok: true, count: recCheck.outcomes.length, reconciled: true, outcomes: recCheck.outcomes, fencingCoverage: rawCoverage };
}

function outcomesMatchExactly(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  const byKey = new Map(b.map((o) => [o.key, o]));
  for (const item of a) {
    const other = byKey.get(item.key);
    if (!other) return false;
    if (other.destination !== item.destination || other.fencing !== item.fencing || other.state !== item.state || (other.ref ?? null) !== (item.ref ?? null) || other.disposition !== item.disposition) {
      return false;
    }
  }
  return true;
}

// ---------- Desk exclusive Git lease authority verification ----------

function cleanGitEnv(baseEnv = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (k.startsWith('GIT_')) continue;
    if (v !== undefined) out[k] = v;
  }
  out.LC_ALL = 'C';
  out.TZ = 'UTC';
  return out;
}

function isBareGitDir(repoDir) {
  try {
    if (fs.existsSync(path.join(repoDir, '.git'))) return false;
    return fs.statSync(path.join(repoDir, 'HEAD')).isFile()
      && fs.statSync(path.join(repoDir, 'objects')).isDirectory();
  } catch {
    return false;
  }
}

function runReadOnlyGit(repoDir, args, { git = null, env = process.env } = {}) {
  if (typeof git === 'function') {
    const res = git(repoDir, args);
    return {
      status: res?.status ?? 1,
      stdout: String(res?.stdout ?? ''),
      stderr: String(res?.stderr ?? ''),
      error: res?.error ?? null,
    };
  }
  const gitArgs = isBareGitDir(repoDir)
    ? ['--git-dir', repoDir, ...args]
    : ['-C', repoDir, ...args];
  const run = spawnSync('git', gitArgs, {
    encoding: 'utf8',
    env: cleanGitEnv(env),
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: MAX_GIT_BUFFER,
    windowsHide: true,
  });
  return {
    status: run.status,
    stdout: String(run.stdout ?? ''),
    stderr: String(run.stderr ?? ''),
    error: run.error ?? null,
  };
}

function singleParentOf(repoDir, oid, gitOpts) {
  const run = runReadOnlyGit(repoDir, ['rev-list', '--parents', '-n', '1', oid], gitOpts);
  if (run.status !== 0) return null;
  const parts = run.stdout.trim().split(/\s+/);
  return parts.length === 2 && parts[0] === oid && LEASE_TOKEN_RE.test(parts[1]) ? parts[1] : null;
}

function readGitClaimAt(repoDir, oid, expectedCard, gitOpts) {
  const cat = runReadOnlyGit(repoDir, ['cat-file', '-p', `${oid}:claim.json`], gitOpts);
  if (cat.status !== 0) return { ok: false, detail: `commit ${oid.slice(0, 12)} has no readable claim.json` };
  let parsed;
  try { parsed = JSON.parse(cat.stdout); } catch (error) {
    return { ok: false, detail: `commit ${oid.slice(0, 12)} claim.json is not valid JSON (${error.message})` };
  }
  if (!isRecord(parsed) || !isExactTrimmed(parsed.card) || !isExactTrimmed(parsed.owner) || !isExactTrimmed(parsed.host)) {
    return { ok: false, detail: `commit ${oid.slice(0, 12)} claim.json is missing required card, owner, or host` };
  }
  if (expectedCard !== null && parsed.card !== expectedCard) {
    return { ok: false, detail: `commit ${oid.slice(0, 12)} claim.json card "${parsed.card}" does not match "${expectedCard}"` };
  }
  if (parsed.revision !== undefined && (!Number.isInteger(parsed.revision) || parsed.revision < 0)) {
    return { ok: false, detail: `commit ${oid.slice(0, 12)} claim.json revision is invalid` };
  }
  if (parsed.transfer !== undefined && parsed.recovery !== undefined) {
    return { ok: false, detail: `commit ${oid.slice(0, 12)} claim.json cannot carry both transfer and recovery` };
  }
  const claimedMs = validateStrictIsoUtc(parsed.claimedAt);
  if (claimedMs === null) {
    return { ok: false, detail: `commit ${oid.slice(0, 12)} claim.json claimedAt is not a strict ISO-8601 UTC timestamp` };
  }
  return { ok: true, claim: parsed, claimedMs };
}

function walkDeskRecoveryFreezeChain({
  repoDir,
  card,
  freezeOid,
  freezeClaim,
  expectedFromOwner,
  expectedFromHost,
  expectedFromToken,
  expectedReceipt,
  expectedSchedule,
  stateDir,
  publicKeyPem,
  now,
  gitOpts,
}) {
  const expectedReceiptCanonical = canonicalJson(expectedReceipt);
  const visited = new Set();
  const freezeClaims = [];
  const supersededOwners = [];
  let curOid = freezeOid;
  let curClaim = freezeClaim;

  while (true) {
    if (visited.has(curOid)) {
      return { ok: false, code: 'authority-conflict', reason: `recovery freeze chain on ${card} contains a cycle at ${curOid.slice(0, 12)}` };
    }
    visited.add(curOid);

    const r = curClaim.recovery;
    if (!isRecord(r) || r.kind !== 'abrupt') {
      return { ok: false, code: 'authority-conflict', reason: `recovery freeze commit ${curOid.slice(0, 12)} is missing valid abrupt recovery metadata` };
    }
    const curInitMs = validateStrictIsoUtc(r.initiatedAt);
    if (curInitMs === null || curInitMs > now) {
      return { ok: false, code: 'authority-conflict', reason: `recovery freeze commit ${curOid.slice(0, 12)} initiatedAt is invalid or in the future` };
    }
    if (
      curClaim.owner !== expectedFromOwner
      || curClaim.host !== expectedFromHost
      || r.fromOwner !== expectedFromOwner
      || r.fromHost !== expectedFromHost
      || r.fromToken !== expectedFromToken
      || !isExactTrimmed(r.targetOwner)
      || r.targetOwner === expectedFromOwner
      || !isExactTrimmed(r.targetHost)
      || !isRecord(r.receipt)
      || canonicalJson(r.receipt) !== expectedReceiptCanonical
    ) {
      return { ok: false, code: 'authority-conflict', reason: `recovery freeze commit ${curOid.slice(0, 12)} for ${card} disagrees with recovery metadata or receipt` };
    }
    freezeClaims.push(curClaim);

    const parentOid = singleParentOf(repoDir, curOid, gitOpts);
    if (!parentOid) {
      return { ok: false, code: 'authority-conflict', reason: `recovery freeze commit ${curOid.slice(0, 12)} for ${card} must have strictly one parent` };
    }

    const hasSup = r.supersededToken !== undefined
      || r.supersededTargetOwner !== undefined
      || r.supersededTargetHost !== undefined
      || r.supersededReceipt !== undefined;

    if (hasSup) {
      if (
        !LEASE_TOKEN_RE.test(String(r.supersededToken ?? ''))
        || parentOid !== r.supersededToken
        || !isExactTrimmed(r.supersededTargetOwner)
        || r.supersededTargetOwner === r.targetOwner
        || !isExactTrimmed(r.supersededTargetHost)
        || !isRecord(r.supersededReceipt)
      ) {
        return { ok: false, code: 'authority-conflict', reason: `superseding recovery freeze ${curOid.slice(0, 12)} parent or supersession metadata is invalid` };
      }
      const prevRead = readGitClaimAt(repoDir, parentOid, card, gitOpts);
      if (!prevRead.ok || !isRecord(prevRead.claim.recovery)) {
        return { ok: false, code: 'authority-conflict', reason: `superseded freeze commit ${parentOid.slice(0, 12)} for ${card} is missing or invalid` };
      }
      const prevR = prevRead.claim.recovery;
      if (prevR.targetOwner !== r.supersededTargetOwner || prevR.targetHost !== r.supersededTargetHost) {
        return { ok: false, code: 'authority-conflict', reason: `superseding freeze ${curOid.slice(0, 12)} disagrees with superseded target identity` };
      }
      const prevInitMs = validateStrictIsoUtc(prevR.initiatedAt);
      if (prevInitMs === null || curInitMs < prevInitMs) {
        return { ok: false, code: 'authority-conflict', reason: `superseding recovery freeze ${curOid.slice(0, 12)} predates prior freeze` };
      }
      const supCheck = verifyHostReleaseReceipt(r.supersededReceipt, {
        stateDir,
        publicKeyPem,
        now,
        expectedKind: 'abrupt',
        expectedCard: card,
        expectedLeaseToken: parentOid,
        expectedSessionId: r.supersededTargetOwner,
        expectedHost: r.supersededTargetHost,
        ...(expectedSchedule && str(r.supersededReceipt.schedule) ? { expectedSchedule } : {}),
        strictBindings: true,
        requireAdmissible: true,
      });
      if (!supCheck.ok) {
        return { ok: false, code: supCheck.code, reason: `superseding freeze receipt invalid: ${supCheck.error}` };
      }
      const supObservedMs = validateStrictIsoUtc(r.supersededReceipt.observedAt);
      if (supObservedMs === null || supObservedMs < prevInitMs || supObservedMs > curInitMs) {
        return { ok: false, code: 'receipt-invalid', reason: `superseding receipt observedAt on ${card} falls outside [${prevR.initiatedAt}, ${r.initiatedAt}]` };
      }
      supersededOwners.push(r.supersededTargetOwner);
      curOid = parentOid;
      curClaim = prevRead.claim;
      continue;
    }

    if (parentOid !== expectedFromToken) {
      return { ok: false, code: 'authority-conflict', reason: `recovery freeze parent ${parentOid.slice(0, 12)} for ${card} does not match fromToken ${expectedFromToken.slice(0, 12)}` };
    }
    const fromRead = readGitClaimAt(repoDir, expectedFromToken, card, gitOpts);
    if (!fromRead.ok) {
      return { ok: false, code: 'authority-conflict', reason: `predecessor lease commit ${expectedFromToken.slice(0, 12)} for ${card} is invalid (${fromRead.detail})` };
    }
    const fromClaim = fromRead.claim;
    if (fromClaim.owner !== expectedFromOwner || fromClaim.host !== expectedFromHost || fromClaim.transfer !== undefined || fromClaim.recovery !== undefined) {
      return { ok: false, code: 'authority-conflict', reason: `predecessor lease commit ${expectedFromToken.slice(0, 12)} for ${card} does not prove prior exclusive ownership` };
    }
    if (fromRead.claimedMs > now) {
      return { ok: false, code: 'authority-conflict', reason: `predecessor lease commit ${expectedFromToken.slice(0, 12)} claimedAt is in the future` };
    }
    if (freezeClaims.some((fc) => fc.claimedAt !== fromClaim.claimedAt)) {
      return { ok: false, code: 'authority-conflict', reason: `recovery freeze claimedAt for ${card} disagrees with predecessor lease commit` };
    }
    if (curInitMs < fromRead.claimedMs) {
      return { ok: false, code: 'authority-conflict', reason: `recovery freeze initiatedAt (${r.initiatedAt}) predates predecessor claimedAt (${fromClaim.claimedAt})` };
    }
    return { ok: true, fromClaim, fromClaimMs: fromRead.claimedMs, baseInitMs: curInitMs, supersededOwners };
  }
}

function readOptionalConflictInput(authorityInput) {
  if (authorityInput === undefined || authorityInput === null) return null;
  if (isRecord(authorityInput)) return authorityInput;
  if (typeof authorityInput === 'string' && authorityInput.trim()) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.resolve(authorityInput), 'utf8'));
      return isRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

// Verifies Desk exclusive lease authority directly from Desk's durable Git lease ref (`refs/leases/<sha256(card)>`).
// Rejects caller-asserted JSON grants as proof for `write-resumption`.
export function verifyDeskAuthority(authorityInput, {
  authorityMode = 'write-resumption',
  authorityRepo = null,
  sessionId = null,
  card = null,
  leaseToken = null,
  fromToken = null,
  currentLeaseToken = null,
  selectedWorkerId = null,
  schedule = null,
  stateDir = null,
  publicKeyPem = undefined,
  now = Date.now(),
  git = null,
  env = process.env,
} = {}) {
  const fail = (code, reason, extra = {}) => ({ ok: false, code, reason, writeAuthorized: false, ...extra });

  if (!AUTHORITY_MODES.includes(authorityMode)) {
    return fail('authority-conflict', `invalid authorityMode "${String(authorityMode)}"`);
  }

  if (authorityMode === 'read-only-candidate') {
    const raw = readOptionalConflictInput(authorityInput);
    if (raw && (raw.conflict === true || raw.denied === true)) {
      return fail('authority-conflict', str(raw.reason) ?? 'Desk reported an authority conflict for this scope');
    }
    return { ok: true, writeAuthorized: false, authorityMode: 'read-only-candidate', authority: null };
  }

  // `write-resumption` REQUIRES direct read-only verification of Desk's durable Git lease ref (`authorityRepo`).
  // Plain caller-authored JSON grants (`{ source: "desk", granted: true, ... }`) are NEVER accepted as proof.
  const repoInput = str(authorityRepo);
  if (!repoInput) {
    if (authorityInput !== undefined && authorityInput !== null) {
      return fail(
        'authority-unverified',
        'caller-asserted Desk authority JSON is rejected as proof for write-resumption; pass --authority-repo <dir> (authorityRepo) pointing to Desk\'s Git lease authority',
      );
    }
    return fail(
      'authority-missing',
      'Desk Git lease authority (--authority-repo <dir>) is required for write-resumption; verified host release alone permits only read-only-candidate',
    );
  }

  const rawHint = readOptionalConflictInput(authorityInput);
  if (rawHint && (rawHint.conflict === true || rawHint.denied === true)) {
    return fail('authority-conflict', str(rawHint.reason) ?? 'Desk authority conflict prevents write resumption');
  }

  const cardCheck = validateCard(card, 'card');
  if (!cardCheck.ok || !cardCheck.value) {
    return fail('authority-missing', cardCheck.ok ? 'card (<track>/<task>) is required to inspect Desk\'s Git lease ref' : cardCheck.error);
  }
  const cleanCard = cardCheck.value;
  const resolvedRepo = path.resolve(repoInput);

  if (typeof git !== 'function') {
    let stat;
    try { stat = fs.statSync(resolvedRepo); } catch { stat = null; }
    if (!stat || !stat.isDirectory()) {
      return fail('authority-unverified', `Desk lease authority repo "${resolvedRepo}" does not exist or is not a directory`);
    }
  }

  const gitOpts = { git, env };
  const gitCheck = runReadOnlyGit(resolvedRepo, ['rev-parse', '--git-dir'], gitOpts);
  if (gitCheck.status !== 0 || !gitCheck.stdout.trim()) {
    return fail('authority-unverified', `Desk lease authority path "${resolvedRepo}" is not a readable Git repository`);
  }

  const ref = deskLeaseRef(cleanCard);
  const tipRun = runReadOnlyGit(resolvedRepo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], gitOpts);
  if (tipRun.status !== 0) {
    return fail('authority-missing', `Desk lease ref ${ref} for card "${cleanCard}" does not exist in ${resolvedRepo}`);
  }
  const tipOid = tipRun.stdout.trim();
  if (!LEASE_TOKEN_RE.test(tipOid)) {
    return fail('authority-unverified', `Desk lease ref ${ref} did not resolve to a 40-hex commit SHA`);
  }

  const tipRead = readGitClaimAt(resolvedRepo, tipOid, cleanCard, gitOpts);
  if (!tipRead.ok) {
    return fail('authority-unverified', `Desk lease ref ${ref} has invalid claim record (${tipRead.detail})`);
  }
  const claim = tipRead.claim;
  if (tipRead.claimedMs > now) {
    return fail('authority-conflict', `Desk lease tip ${tipOid.slice(0, 12)} claimedAt (${claim.claimedAt}) is in the future`);
  }
  if (claim.transfer !== undefined) {
    return fail('authority-conflict', `Desk lease for ${cleanCard} has an active planned transfer; abrupt recovery is held`);
  }
  if (claim.recovery !== undefined) {
    return fail('authority-conflict', `Desk lease for ${cleanCard} is still frozen in recovery_held at ${tipOid.slice(0, 12)}; finalize Desk recovery first`);
  }
  if (claim.transferredFrom !== undefined && claim.recoveredFrom !== undefined) {
    return fail('authority-conflict', `Desk lease for ${cleanCard} carries both transferredFrom and recoveredFrom`);
  }

  const expectedCurrent = str(currentLeaseToken);
  if (expectedCurrent && tipOid !== expectedCurrent) {
    return fail('stale-authority', `Desk lease tip ${tipOid.slice(0, 12)} does not match expected currentLeaseToken ${expectedCurrent.slice(0, 12)}`);
  }

  const expectedPred = str(sessionId);
  if (!isRecord(claim.recoveredFrom)) {
    if (expectedPred && claim.owner !== expectedPred) {
      return fail('stale-authority', `Desk lease for ${cleanCard} is now owned by ${claim.owner} without finalized abrupt recovery from ${expectedPred}`);
    }
    return fail('authority-missing', `Desk lease for ${cleanCard} at ${tipOid.slice(0, 12)} (owner ${claim.owner}) has no finalized abrupt recovery record`);
  }

  const rf = claim.recoveredFrom;
  if (
    rf.kind !== 'abrupt'
    || 'recoveredFrom' in rf
    || 'transferredFrom' in rf
    || !isExactTrimmed(rf.fromOwner)
    || !isExactTrimmed(rf.fromHost)
    || !LEASE_TOKEN_RE.test(String(rf.fromToken ?? ''))
    || !LEASE_TOKEN_RE.test(String(rf.recoveryToken ?? ''))
    || rf.hostRelease !== 'released'
    || rf.loss !== 'verified'
    || !isRecord(rf.receipt)
  ) {
    return fail('authority-conflict', `Desk recoveredFrom record on ${cleanCard} is malformed or lacks verified abrupt host release`);
  }
  if (rf.fromOwner === claim.owner) {
    return fail('authority-conflict', `Desk lease for ${cleanCard} names dead predecessor ${claim.owner} as its own recovery winner`);
  }

  const initMs = validateStrictIsoUtc(rf.initiatedAt);
  const recMs = validateStrictIsoUtc(rf.recoveredAt);
  if (initMs === null || recMs === null || initMs > now || recMs > now || recMs < initMs || claim.claimedAt !== rf.recoveredAt) {
    return fail('authority-conflict', `Desk recoveredFrom timestamps on ${cleanCard} are invalid, out of order, or in the future`);
  }

  if (expectedPred && rf.fromOwner !== expectedPred) {
    return fail('stale-authority', `Desk lease for ${cleanCard} recovered from ${rf.fromOwner} to ${claim.owner}, not from expected predecessor ${expectedPred}`);
  }
  const expectedFrom = str(fromToken);
  if (expectedFrom && rf.fromToken !== expectedFrom) {
    return fail('stale-authority', `Desk lease fromToken ${rf.fromToken.slice(0, 12)} does not match expected predecessor token ${expectedFrom.slice(0, 12)}`);
  }
  const expectedToken = str(leaseToken);
  if (expectedToken && expectedToken !== tipOid && expectedToken !== rf.fromToken) {
    return fail('stale-authority', `Desk lease for ${cleanCard} (tip ${tipOid.slice(0, 12)}, fromToken ${rf.fromToken.slice(0, 12)}) does not match expected leaseToken ${expectedToken.slice(0, 12)}`);
  }
  const expectedSelected = str(selectedWorkerId);
  if (expectedSelected && claim.owner !== expectedSelected) {
    return fail('selected-worker-mismatch', `caller selectedWorkerId "${expectedSelected}" does not match Desk-elected worker "${claim.owner}" on ${ref}`);
  }

  // Verify strictly single-parent lineage: T_C -> T_freeze_k -> ... -> T_freeze_0 -> T_B.
  const tipParent = singleParentOf(resolvedRepo, tipOid, gitOpts);
  if (tipParent !== rf.recoveryToken) {
    return fail('authority-conflict', `Desk lease commit ${tipOid.slice(0, 12)} single parent does not match recoveredFrom.recoveryToken ${rf.recoveryToken.slice(0, 12)}`);
  }
  const freezeRead = readGitClaimAt(resolvedRepo, rf.recoveryToken, cleanCard, gitOpts);
  if (!freezeRead.ok || !isRecord(freezeRead.claim.recovery)) {
    return fail('authority-conflict', `Desk recovery freeze commit ${rf.recoveryToken.slice(0, 12)} for ${cleanCard} is missing or not a recovery freeze`);
  }
  const pr = freezeRead.claim.recovery;
  if (pr.targetOwner !== claim.owner || pr.targetHost !== claim.host || pr.initiatedAt !== rf.initiatedAt) {
    return fail('authority-conflict', `Desk recovery freeze commit ${rf.recoveryToken.slice(0, 12)} disagrees with final claim owner, host, or initiatedAt`);
  }

  const chainCheck = walkDeskRecoveryFreezeChain({
    repoDir: resolvedRepo,
    card: cleanCard,
    freezeOid: rf.recoveryToken,
    freezeClaim: freezeRead.claim,
    expectedFromOwner: rf.fromOwner,
    expectedFromHost: rf.fromHost,
    expectedFromToken: rf.fromToken,
    expectedReceipt: rf.receipt,
    expectedSchedule: str(schedule),
    stateDir,
    publicKeyPem,
    now,
    gitOpts,
  });
  if (!chainCheck.ok) {
    return fail(chainCheck.code, chainCheck.reason);
  }
  if (initMs < chainCheck.baseInitMs) {
    return fail('authority-conflict', `Desk recoveredFrom.initiatedAt (${rf.initiatedAt}) predates base recovery freeze`);
  }

  // Verify embedded Shepherd Ed25519 host-release receipt against Shepherd's trusted public key.
  const receiptCheck = verifyHostReleaseReceipt(rf.receipt, {
    stateDir,
    publicKeyPem,
    now,
    expectedKind: 'abrupt',
    expectedCard: cleanCard,
    expectedLeaseToken: rf.fromToken,
    expectedSessionId: rf.fromOwner,
    expectedHost: rf.fromHost,
    ...(str(schedule) ? { expectedSchedule: str(schedule) } : {}),
    strictBindings: true,
    requireAdmissible: true,
  });
  if (!receiptCheck.ok) {
    return fail(receiptCheck.code, `Desk embedded host-release receipt failed verification: ${receiptCheck.error}`);
  }
  const receiptObservedMs = validateStrictIsoUtc(rf.receipt.observedAt);
  if (receiptObservedMs === null || receiptObservedMs < chainCheck.fromClaimMs || receiptObservedMs > recMs) {
    return fail('receipt-invalid', `Desk embedded receipt observedAt (${rf.receipt.observedAt}) falls outside [${chainCheck.fromClaim.claimedAt}, ${rf.recoveredAt}]`);
  }

  // Verify fenced destination readbacks and exact 1-to-1 match between effects and reconciledEffects.
  const fxCheck = crossCheckDeskEffects(rf.effects, rf.reconciledEffects, rf.fencingCoverage);
  if (!fxCheck.ok) {
    return fail('unresolved-effects', fxCheck.reason, { unresolvedEffects: fxCheck.unresolved });
  }

  return {
    ok: true,
    writeAuthorized: true,
    authorityMode: 'write-resumption',
    ref,
    card: cleanCard,
    leaseToken: tipOid,
    fromToken: rf.fromToken,
    recoveryToken: rf.recoveryToken,
    fromOwner: rf.fromOwner,
    fromHost: rf.fromHost,
    supersededOwners: chainCheck.supersededOwners,
    selectedOwner: claim.owner,
    selectedHost: claim.host,
    initiatedAt: rf.initiatedAt,
    recoveredAt: rf.recoveredAt,
    claimedAt: claim.claimedAt,
    receipt: receiptCheck.receipt,
    destinationOutcomes: fxCheck.outcomes,
    fencingCoverage: fxCheck.fencingCoverage,
    authority: {
      source: 'desk-git-lease',
      repo: resolvedRepo,
      ref,
      card: cleanCard,
      from: rf.fromOwner,
      fromHost: rf.fromHost,
      fromToken: rf.fromToken,
      recoveryToken: rf.recoveryToken,
      to: claim.owner,
      toHost: claim.host,
      leaseToken: tipOid,
      initiatedAt: rf.initiatedAt,
      confirmedAt: rf.recoveredAt,
      claimedAt: claim.claimedAt,
    },
  };
}

// ---------- Selected worker inspection & direct continuation delivery ----------

function readSessionHistoryLines(d, id) {
  const collected = [];
  if (typeof d?.historyPath === 'function') {
    const file = d.historyPath(id);
    try {
      const head = readFrom(file, 0, READ_ONLY_SCAN_BYTES);
      if (Array.isArray(head?.lines)) collected.push(...head.lines);
    } catch { /* missing history */ }
    try {
      const tail = readTail(file);
      if (Array.isArray(tail)) collected.push(...tail);
    } catch { /* missing history */ }
  }
  if (collected.length === 0 && typeof d?.history === 'function') {
    try {
      const h = d.history(id);
      if (Array.isArray(h?.lines)) collected.push(...h.lines);
    } catch { /* unavailable */ }
  }
  return collected;
}

// Whether a message anywhere in the session's history made it a read-only candidate.
function readOnlyMarkAfter(marked, line) {
  if (marked || !line.toUpperCase().includes(READ_ONLY_MARKER)) return marked;
  let event;
  // A line cut short still counts, since what is left holds the mark.
  try { event = JSON.parse(line); } catch { return line.includes('"user.message"'); }
  return isRecord(event) && event.agentId === undefined && event.type === 'user.message'
    && typeof event.data?.content === 'string' && event.data.content.toUpperCase().includes(READ_ONLY_MARKER);
}

// Why this worker may not be continued as a writer, or null. Only the app's own record can say it may: a missing, unreadable or
// unfamiliar value is a no. A row or a caller can only add a no.
const WRITER_MODES = new Set(['autopilot', 'interactive']);
const WRITER_PERMISSIONS = new Set(['allow-all', 'on']);
async function writeRefusal(d, row, marks) {
  const says = (allowed, value) => allowed.has(String(value).trim().toLowerCase());
  if ([row.readOnly, row.read_only].some((flag) => flag && flag !== 'false')) return 'its row says it is read-only';
  for (const [allowed, value] of [[WRITER_MODES, row.mode], [WRITER_PERMISSIONS, row.permissionMode], [WRITER_PERMISSIONS, row.permission_mode]]) {
    if (value !== undefined && value !== null && !says(allowed, value)) return `its row says ${JSON.stringify(value)}`;
  }
  let record;
  const read = () => d.sql(`SELECT s.mode, s.permission_mode, s.auto_approve FROM sessions s WHERE s.id = '${row.id}' LIMIT 1`);
  try {
    if (!SAFE_ID.test(row.id)) throw new Error('its id is not a session id');
    // The app may hold its database for a moment. Try once more before spending a recovery attempt on that.
    [record] = await read().catch(() => new Promise((done) => { setTimeout(done, 250); }).then(read));
  } catch (error) { return `the app's record of it could not be read (${error?.message || String(error)})`; }
  if (!isRecord(record)) return 'the app has no record of it';
  if (!says(WRITER_MODES, record.mode)) return `the app records its mode as ${JSON.stringify(record.mode ?? null)}`;
  const permission = record.permission_mode ?? null;
  if (permission === null ? Number(record.auto_approve) !== 1 : !says(WRITER_PERMISSIONS, permission)) {
    return `the app records its permission as ${JSON.stringify(permission)}`;
  }
  marks.seen = typeof d.historyPath === 'function' ? foldHistory(d.historyPath(row.id), readOnlyMarkAfter, false, marks.seen) : null;
  return marks.seen?.value ? 'its history says it is a read-only candidate' : null;
}

function hasObservedContinuation(d, id, entry, historyLines = null) {
  const probe = squash(entry?.probe ?? '');
  if (!probe) return false;
  const sinceMs = Number.isFinite(entry?.sentAtMs) ? entry.sentAtMs : Date.parse(String(entry?.sentAt ?? ''));
  const lines = historyLines ?? readSessionHistoryLines(d, id);
  for (const line of lines) {
    if (!line || !line.startsWith('{')) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (!isRecord(event) || event.type !== 'user.message') continue;
    const content = isRecord(event.data) && typeof event.data.content === 'string' ? event.data.content : '';
    if (!squash(content).includes(probe)) continue;
    if (!Number.isFinite(sinceMs)) return true;
    const ts = Date.parse(String(event.timestamp ?? ''));
    if (Number.isFinite(ts) && ts >= sinceMs - CLOCK_SLACK_MS) return true;
  }
  return false;
}

function stopUnverified(id, read) {
  const fix = read === 'compressed' ? `run shepherd restore-history ${id} first` : 'find out whether they did, and if not start the work again by hand';
  return `the history of ${id} is ${read}, so nobody can tell whether the person stopped it; ${fix}`;
}

// Why the chosen worker's own history forbids continuing it, or null. A live worker with no history yet was never stopped.
function workerStopReason({ read, stopped }) {
  if (stopped) return 'was stopped by the person, and only a message they send it themselves lifts that';
  if (read === 'compressed' || read === 'unreadable') return `has a history that is ${read}, so a stop in it cannot be ruled out`;
  return null;
}

async function verifySelectedWorker(d, { selectedOwner, selectedHost, localHostName, predecessorId, listed, standingOf }) {
  if (selectedOwner === predecessorId) {
    return { ok: false, code: 'authority-conflict', reason: `Desk-selected worker ${selectedOwner} matches dead predecessor ${predecessorId}` };
  }
  if (selectedHost !== localHostName) {
    return { ok: false, code: 'remote-writer', reason: `Desk-selected worker ${selectedOwner} runs on remote host "${selectedHost}", not local host "${localHostName}"` };
  }

  let liveRows = Array.isArray(listed) ? listed : null;
  if (!liveRows && typeof d?.exchange === 'function') {
    try { liveRows = await rows(d); } catch { liveRows = null; }
  }
  if (!Array.isArray(liveRows)) {
    return { ok: false, code: 'selected-worker-missing', reason: `live sidebar is unavailable to locate Desk-selected worker ${selectedOwner}` };
  }

  const selectedRow = liveRows.find((r) => r.id === selectedOwner)
    ?? liveRows.find((r) => rowMatchesId(r, selectedOwner, { exactOnly: true }))
    ?? null;
  if (!selectedRow || selectedRow.archived === true) {
    return { ok: false, code: 'selected-worker-missing', reason: `Desk-selected worker ${selectedOwner} is missing or archived in the live sidebar; Shepherd will not mint a mismatched session` };
  }
  if (selectedRow.remote === true) {
    return { ok: false, code: 'remote-writer', reason: `Desk-selected worker ${selectedOwner} is marked remote; local Shepherd cannot deliver across hosts` };
  }

  const explicitStop = explicitStopReason(selectedRow, d) ?? workerStopReason(standingOf(selectedRow.id));
  if (explicitStop) {
    return { ok: false, code: 'selected-worker-unavailable', reason: `Desk-selected worker ${selectedOwner} ${explicitStop}` };
  }
  const stopped = stoppedReason(d, selectedRow);
  if (stopped) {
    return { ok: false, code: 'selected-worker-unavailable', reason: `Desk-selected worker ${selectedOwner} ${stopped}` };
  }
  if (selectedRow.awaiting) {
    return { ok: false, code: 'selected-worker-unavailable', reason: `Desk-selected worker ${selectedOwner} is blocked awaiting ${selectedRow.awaiting}` };
  }
  if (selectedRow.state === 'waiting') {
    return { ok: false, code: 'selected-worker-unavailable', reason: `Desk-selected worker ${selectedOwner} is waiting and unavailable for immediate continuation` };
  }

  const meta = await predecessorMeta(d, selectedRow.id, selectedRow);
  const marks = {};
  const mayNotWrite = async () => {
    const why = await writeRefusal(d, selectedRow, marks);
    return why && `Desk-selected worker ${selectedOwner} may not be continued as a writer: ${why}; Shepherd never promotes a read-only session or widens permissions`;
  };
  const refusal = await mayNotWrite();
  if (refusal) return { ok: false, code: 'selected-worker-read-only', reason: refusal };

  return {
    ok: true,
    row: selectedRow,
    meta,
    mayNotWrite,
    selectedWorker: {
      id: selectedRow.id,
      name: str(selectedRow.name) ?? meta.name ?? null,
      host: selectedHost,
      mode: meta.mode,
      permissionMode: meta.permissionMode,
    },
  };
}

function classifyDeliveryReply(got, requestId, dispatchMayHaveStarted) {
  const last = Array.isArray(got) ? got.at(-1) : null;
  if (!last) {
    return { ok: false, deliveryState: 'unknown', messageId: null, error: 'the app did not answer in time; delivery is unknown' };
  }
  const type = String(last.type ?? '');
  if (/^session_message_(sent|queued)$/.test(type)) {
    return { ok: true, deliveryState: 'accepted', messageId: str(last.message_id), error: null };
  }
  const errCode = [last.code, last.reason, last.error?.code, last.error].find((v) => typeof v === 'string' && v.trim()) ?? null;
  const errText = [last.message, last.error?.message, last.error, last.detail, last.reason].find((v) => typeof v === 'string' && v.trim()) ?? type;
  if (
    type === 'socket_error'
    || type === 'session_message_delivery_unknown'
    || type === 'session_dispatch_state'
    || dispatchMayHaveStarted
    || errCode === 'history_preserved'
    || /history_preserved|delivery may have started|delivery is unknown/i.test(String(errText))
  ) {
    return { ok: false, deliveryState: 'unknown', messageId: null, error: `${errText}; delivery is unknown` };
  }
  if (type === 'error' || type === 'session_resume_failed') {
    return { ok: false, deliveryState: 'not_sent', messageId: null, error: String(errText) };
  }
  if (last.request_id && last.request_id !== requestId) {
    return { ok: false, deliveryState: 'unknown', messageId: null, error: 'unexpected reply from app; delivery is unknown' };
  }
  return { ok: false, deliveryState: 'unknown', messageId: null, error: `${errText}; delivery is unknown` };
}

// `lastCheck` runs with nothing between it and the send. What it returns (a hold) means nothing was sent.
async function deliverContinuation(d, targetId, prompt, deliveryMode, { deliver = null, waitMs = null, lastCheck }) {
  let hold = null;
  const clear = async () => { hold = await lastCheck(); return !hold; };
  const notSent = () => ({ ok: false, deliveryState: 'not_sent', messageId: null, error: hold.why, hold });
  if (typeof deliver === 'function') {
    if (!await clear()) return notSent();
    try {
      const res = await deliver(d, targetId, prompt, deliveryMode);
      const rawState = str(res?.deliveryState ?? res?.delivery_state)?.toLowerCase() ?? null;
      if (rawState === 'accepted' || (rawState === null && res?.ok === true)) {
        return { ok: true, deliveryState: 'accepted', messageId: str(res?.messageId ?? res?.message_id), error: null };
      }
      if (rawState === 'not_sent') {
        return { ok: false, deliveryState: 'not_sent', messageId: null, error: str(res?.error) ?? 'delivery refused before dispatch' };
      }
      return { ok: false, deliveryState: 'unknown', messageId: null, error: str(res?.error) ?? 'delivery state is unknown' };
    } catch (error) {
      return { ok: false, deliveryState: 'unknown', messageId: null, error: error?.message || String(error) };
    }
  }

  if (typeof d?.exchange !== 'function') {
    return { ok: false, deliveryState: 'not_sent', messageId: null, error: 'no app socket exchange is available to deliver continuation' };
  }

  if (typeof d.historyPath === 'function') {
    await restoreHistory(d, targetId).catch(() => undefined);
  }
  const requestId = crypto.randomUUID();
  let dispatchMayHaveStarted = false;
  const effectiveWait = Number.isFinite(waitMs) ? waitMs : (Number.isFinite(d.sendWaitMs) ? d.sendWaitMs : DELIVERY_WAIT_MS);
  if (!await clear()) return notSent();
  try {
    let checking = false;
    const got = await d.exchange(
      [{ type: 'send_message', session_id: targetId, prompt, delivery_mode: deliveryMode, request_id: requestId }],
      {
        keep: (reply) => {
          if (reply.type === 'socket_error') return true;
          if (reply.request_id === requestId) return true;
          return !reply.request_id && reply.session_id === targetId && /^session_(message_sent|message_queued|message_delivery_unknown|resume_failed)$/.test(String(reply.type));
        },
        done: (reply) => {
          if (reply.type === 'session_dispatch_state' && reply.request_id === requestId) {
            if (reply.dispatch_may_have_started === true) dispatchMayHaveStarted = true;
            return false;
          }
          if (reply.type === 'socket_error') return true;
          if (reply.request_id === requestId) return true;
          return !reply.request_id && reply.session_id === targetId && /^session_(message_sent|message_queued|message_delivery_unknown|resume_failed)$/.test(String(reply.type));
        },
        waitMs: effectiveWait,
        ...(d.exchange.supportsBeforeSend ? { beforeSend: async () => { checking = true; const ok = await clear(); checking = !ok; return ok; } } : {}),
      },
    );
    if (hold) return notSent();
    // The exchange ended before the last check did, so it wrote nothing.
    if (checking) return { ok: false, deliveryState: 'not_sent', messageId: null, error: 'the last check took too long, so nothing was sent' };
    return classifyDeliveryReply(got, requestId, dispatchMayHaveStarted);
  } catch (error) {
    return { ok: false, deliveryState: 'unknown', messageId: null, error: error?.message || String(error) };
  }
}

// ---------- Continuation / kickoff prompt & lineage recording ----------

// Builds the verified continuation message (for Desk's selected live worker in `write-resumption`) or read-only
// candidate prompt solely from durable state + individual per-operation destination outcomes (never scripting next steps).
export function abruptRecoveryPrompt({
  predecessorId,
  selectedWorkerId = null,
  name = null,
  nextName = null,
  card = null,
  leaseToken = null,
  fromToken = null,
  checkpoint,
  destinationOutcomes = [],
  authorityMode = 'write-resumption',
  outstandingEvent = null,
  cutover = null,
  where = null,
  deliveryProbe = null,
}) {
  const outcomes = Array.isArray(destinationOutcomes) ? destinationOutcomes : [];
  const label = plain(nextName || selectedWorkerId || 'worker', 80);
  const predLabel = plain(name || predecessorId, 80);
  const lines = [`Succeeds: ${predecessorId}`, ''];

  if (authorityMode === 'read-only-candidate') {
    lines.push(
      `You are "${label}", a read-only recovery candidate for "${predLabel}" (\`${predecessorId}\`) after verified abrupt local loss.`,
      '',
      `### Authority boundary: ${READ_ONLY_MARKER}`,
      '- Desk has NOT granted exclusive write-resumption lease authority.',
      '- Inspect durable state only. Do NOT perform external writes, git pushes, PR mutations, or other mutating side effects.',
    );
  } else {
    lines.push(
      `Verified abrupt-loss continuation for Desk-selected worker "${label}"${selectedWorkerId ? ` (\`${selectedWorkerId}\`)` : ''}, succeeding "${predLabel}" (\`${predecessorId}\`).`,
      '',
      '### Authority boundary: WRITE RESUMPTION AUTHORIZED',
      '- Verified directly against Desk\'s durable Git lease ref and Shepherd\'s signed host-release receipt.',
    );
    if (card) lines.push(`- Card: \`${card}\``);
    if (leaseToken) lines.push(`- Rotated lease token: \`${leaseToken}\``);
    if (fromToken) lines.push(`- Prior lease token: \`${fromToken}\``);
    if (deliveryProbe) lines.push(`- Delivery probe: \`${deliveryProbe}\``);
  }

  lines.push('', '### Durable checkpoint (authoritative state)');
  if (checkpoint?.path) lines.push(`- Checkpoint file: \`${checkpoint.path}\``);
  if (checkpoint?.generation !== null && checkpoint?.generation !== undefined) lines.push(`- Generation: ${checkpoint.generation}`);
  if (where) lines.push(`- Workspace context: ${where}`);
  lines.push(`- Preserved partial work: ${checkpoint?.partialWork ?? ''}`);
  if (Array.isArray(checkpoint?.artifacts) && checkpoint.artifacts.length > 0) {
    lines.push(`- Preserved artifacts: ${checkpoint.artifacts.map((a) => `\`${a}\``).join(', ')}`);
  }

  if (authorityMode === 'write-resumption' || outcomes.length > 0) {
    lines.push('', '### Destination outcomes (fenced readback)');
    if (outcomes.length === 0) {
      lines.push('- No prior external destination operations were recorded.');
    } else {
      for (const o of outcomes) {
        const refPart = o.ref ? `, ref=\`${o.ref}\`` : '';
        lines.push(`- \`${o.key}\` on \`${o.destination}\`: state=\`${o.state}\`${refPart}, fencing=\`${o.fencing}\`, disposition=\`${o.disposition}\``);
      }
      lines.push('', '```json', JSON.stringify(outcomes, null, 2), '```');
    }
  }

  if (outstandingEvent && str(outstandingEvent.message)) {
    lines.push('', '### Preserved outstanding event');
    if (authorityMode === 'read-only-candidate') {
      lines.push('- An outstanding event was preserved across the crash and remains held until Desk grants write-resumption authority.');
    } else {
      lines.push(`- Preserved event: ${plain(outstandingEvent.message, 400)}`);
      if (cutover) lines.push(`- Verified wake cutover: \`${JSON.stringify(cutover)}\``);
    }
  }

  lines.push(
    '',
    authorityMode === 'read-only-candidate'
      ? 'Verify the durable checkpoint above in read-only mode and report readiness without mutating external state.'
      : 'Inspect the per-operation destination outcomes and preserved durable checkpoint above to decide independently which operations were already applied (do not replay) and what unfinished work remains safe to perform under the rotated lease token.',
  );
  return lines.join('\n');
}

function recordRecoveryLineage(d, stateDir, predecessorId, successorId) {
  const effectiveState = stateDir ?? d?.state;
  if (!effectiveState) return;
  const ctx = { ...d, state: effectiveState };
  const at = new Date((d?.now?.() ?? Date.now())).toISOString();
  const readLinks = (name) => {
    let text;
    try { text = fs.readFileSync(statePath(ctx, name), 'utf8'); } catch (error) {
      if (error.code === 'ENOENT') return {};
      throw error;
    }
    const parsed = JSON.parse(text);
    if (!isRecord(parsed?.sessions)) throw new Error(`invalid recovery ${name} state`);
    return parsed.sessions;
  };
  const lineage = readLinks('lineage');
  const successions = readLinks('successions');
  const previous = lineage[successorId];
  const prev = successions[successorId];
  for (const entry of [previous, prev]) {
    if (entry != null && !isRecord(entry)) throw new Error(`invalid recovery lineage entry for ${successorId}`);
    if (entry?.predecessor != null && entry.predecessor !== predecessorId) {
      throw new Error(`recovery lineage for ${successorId} already names a different predecessor`);
    }
  }
  const matchingLineage = previous?.predecessor === predecessorId ? previous : null;
  const matchingSuccession = prev?.predecessor === predecessorId ? prev : null;
  const matching = [matchingLineage, matchingSuccession];
  const turned = matching.some((entry) => entry?.turned === true);
  const offsets = matching.map((entry) => entry?.offset).filter((offset) => Number.isInteger(offset) && offset >= 0);
  const offset = Math.max(0, ...offsets);
  lineage[successorId] = {
    predecessor: predecessorId,
    marker: 'structured',
    ...(offsets.length ? { offset } : {}),
    ...(turned ? { turned: true } : {}),
    at: matchingLineage?.at ?? matchingSuccession?.at ?? at,
  };
  successions[successorId] = {
    predecessor: predecessorId,
    marker: 'structured',
    offset,
    ...(turned ? { turned: true } : {}),
    at: matchingSuccession?.at ?? matchingLineage?.at ?? at,
  };
  writeJson(statePath(ctx, 'lineage'), { sessions: lineage }, { strict: true });
  writeJson(statePath(ctx, 'successions'), { sessions: successions }, { strict: true });
}

// ---------- Core admission & execution (`planAbruptRecovery` / `applyAbruptRecovery`) ----------

function resolveScopeSettings(opts) {
  const cfg = isRecord(opts.config) ? opts.config : null;
  const scopeName = str(opts.scopeName ?? (typeof opts.scope === 'string' ? opts.scope : opts.scope?.name));
  const cfgScope = cfg && scopeName && isRecord(cfg.scopes) && Object.hasOwn(cfg.scopes, scopeName) && isRecord(cfg.scopes[scopeName]) ? cfg.scopes[scopeName] : null;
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
    } else if (boundScope.authorityRepo && str(opts.authorityRepo) && path.resolve(boundScope.authorityRepo) !== path.resolve(str(opts.authorityRepo))) {
      armed = false;
      disarmReason = `scope "${scopeKey}" is armed for authorityRepo "${boundScope.authorityRepo}", not "${str(opts.authorityRepo)}"`;
    }
  }

  const card = str(opts.card ?? inlineScope?.card ?? cfgScope?.card);
  const leaseToken = str(opts.leaseToken ?? inlineScope?.leaseToken ?? cfgScope?.leaseToken);
  const schedule = str(opts.schedule ?? inlineScope?.schedule ?? cfgScope?.schedule);
  const authorityMode = opts.authorityMode ?? inlineScope?.authorityMode ?? cfgScope?.authorityMode ?? 'write-resumption';
  const authorityRepo = str(opts.authorityRepo ?? inlineScope?.authorityRepo ?? cfgScope?.authorityRepo);
  const selectedWorkerId = str(opts.selectedWorkerId ?? opts.selectedWorker ?? inlineScope?.selectedWorkerId ?? cfgScope?.selectedWorkerId);

  return { scopeKey, sessionId, armed, disarmed, disarmReason, maxAttempts, card, leaseToken, schedule, authorityMode, authorityRepo, selectedWorkerId };
}

const deliveryStateKey = (card, leaseToken, selectedWorkerId) => `${card}|${leaseToken}|${selectedWorkerId}`;
const continuationProbe = (card, leaseToken, selectedWorkerId) => `shepherd-recovery:${card}:${leaseToken.slice(0, 12)}:${selectedWorkerId.slice(0, 8)}`;
const deliveryJournal = (stateDir, key) => path.join(stateDir, 'recovery-deliveries', `${sha256Hex(key)}.json`);

function continuationBudget(state, scopeKey, key, maxAttempts) {
  let attempts = 0;
  for (const [name, scope] of Object.entries(state.scopes)) {
    if (name !== scopeKey && !(isRecord(scope?.deliveries) && Object.hasOwn(scope.deliveries, key))) continue;
    if (!isRecord(scope) || !Number.isSafeInteger(scope.attempts) || scope.attempts < 0) {
      throw new Error(`invalid recovery attempt state for scope "${name}"`);
    }
    // Each counter contains only that scope's debits; aliases must not receive a fresh allowance.
    attempts += scope.attempts;
    if (!Number.isSafeInteger(attempts)) throw new Error('continuation attempt total exceeds the supported range');
  }
  return { attempts, maxAttempts, remaining: Math.max(0, maxAttempts - attempts) };
}

function validContinuationEntry(entry, key, allowFailed = false) {
  if (!isRecord(entry) || typeof entry.card !== 'string' || typeof entry.leaseToken !== 'string'
    || typeof entry.selectedWorkerId !== 'string'
    || deliveryStateKey(entry.card, entry.leaseToken, entry.selectedWorkerId) !== key
    || entry.probe !== continuationProbe(entry.card, entry.leaseToken, entry.selectedWorkerId)
    || !Number.isFinite(entry.sentAtMs)) return false;
  return (entry.outcome === 'uncertain' && entry.deliveryState === 'unknown')
    || (entry.outcome === 'delivered' && entry.deliveryState === 'accepted')
    || (allowFailed && entry.outcome === 'failed' && entry.deliveryState === 'not_sent');
}

function cachedContinuations(state, key) {
  const entries = [];
  for (const scope of Object.values(state.scopes)) {
    if (!isRecord(scope?.deliveries) || !Object.hasOwn(scope.deliveries, key)) continue;
    const entry = scope.deliveries[key];
    if (!validContinuationEntry(entry, key, true)) {
      throw new Error('cached continuation delivery is incomplete or inconsistent with the recovery');
    }
    entries.push(entry);
  }
  return entries;
}

function readDeliveryJournal(file, key) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const entry = JSON.parse(text);
  if (!validContinuationEntry(entry, key)) {
    throw new Error('continuation delivery journal is incomplete or does not match the recovery');
  }
  return entry;
}

function reserveDelivery(file, entry, prepare) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  let fd;
  try { fd = fs.openSync(file, 'wx', 0o600); } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  }
  let retain = false;
  try {
    if (!prepare()) return false;
    retain = true;
    fs.writeFileSync(fd, `${JSON.stringify(entry, null, 2)}\n`);
    fs.fsyncSync(fd);
  } finally {
    try { fs.closeSync(fd); } finally {
      if (!retain) fs.unlinkSync(file);
    }
  }
  return true;
}

function buildCheckpointSummary(cp) {
  return {
    path: cp.path,
    generation: cp.generation,
    ...(cp.nextStep ? { nextStep: cp.nextStep } : {}),
    partialWork: cp.partialWork,
    artifacts: cp.artifacts,
  };
}

async function evaluateAndMaybeApply(d, opts, apply) {
  const nowMs = opts.now ?? d?.now?.() ?? Date.now();
  const stateDir = opts.stateDir ?? opts.state ?? d?.state ?? null;
  const scope = resolveScopeSettings(opts);
  const { scopeKey, sessionId, armed, disarmed, disarmReason, maxAttempts, card, leaseToken, schedule, authorityMode, authorityRepo, selectedWorkerId } = scope;

  const cardCheck = validateCard(card);
  const leaseCheck = validateLeaseToken(leaseToken);
  const fromTokenCheck = validateLeaseToken(opts.fromToken, 'fromToken');
  const currentLeaseCheck = validateLeaseToken(opts.currentLeaseToken, 'currentLeaseToken');
  const scheduleCheck = validateSchedule(schedule);

  const recoveryState = readAbruptRecoveryState(stateDir);
  const prevScopeState = Object.hasOwn(recoveryState.scopes, scopeKey) && isRecord(recoveryState.scopes[scopeKey]) ? recoveryState.scopes[scopeKey] : { attempts: 0, records: [], deliveries: {} };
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
    predecessor_id: extra.predecessor_id ?? (sessionId || null),
    successor_id: extra.successor_id ?? null,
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
  if (!fromTokenCheck.ok) return held('invalid-lease-token', fromTokenCheck.error);
  if (!currentLeaseCheck.ok) return held('invalid-lease-token', currentLeaseCheck.error);
  if (!scheduleCheck.ok) return held('invalid-schedule', scheduleCheck.error);
  if (!AUTHORITY_MODES.includes(authorityMode)) {
    return held('authority-conflict', `authorityMode must be "write-resumption" or "read-only-candidate", got "${String(authorityMode)}"`);
  }

  // Gate 1: Explicitly armed, bounded scope only (unarmed stays held, zero automatic respawn/delivery).
  if (!armed) {
    return held(
      'unarmed',
      disarmReason ?? (disarmed
        ? `scope "${scopeKey}" is explicitly disarmed; abrupt recovery is held`
        : `scope "${scopeKey}" is not explicitly armed for abrupt recovery`),
    );
  }

  const localHostName = str(opts.localHost ?? d?.hostname?.() ?? os.hostname()) ?? 'local';
  const expectedHost = str(opts.expectedHost ?? (opts.writer?.host && opts.writer.host !== 'local' ? opts.writer.host : null) ?? localHostName);
  const hasExplicitReceipt = opts.receipt !== undefined && opts.receipt !== null;
  const hasWriterInput = opts.writer !== undefined && opts.writer !== null;
  const canResolveReceiptFromDesk = authorityMode === 'write-resumption' && Boolean(authorityRepo) && !hasWriterInput && !hasExplicitReceipt;

  // Gate 2: Local host release & loss verification (when writer/receipt is supplied or Desk repo isn't providing the receipt).
  let receipt = null;
  let receiptPath = null;
  let diagnostics = null;
  let effectiveSessionId = sessionId;

  let receiptHold = null;
  if (!canResolveReceiptFromDesk) {
    if (!effectiveSessionId) {
      return held('unknown-writer', 'no predecessor session id was supplied for recovery');
    }
    if (hasExplicitReceipt && !hasWriterInput) {
      // When authorityRepo is also given, validate receipt against fromToken after reading Desk's lease ref if leaseToken is T_C.
      const receiptLeaseExpectation = fromTokenCheck.value ?? (authorityRepo ? undefined : leaseCheck.value);
      const verified = verifyHostReleaseReceipt(opts.receipt, {
        stateDir,
        publicKeyPem: opts.publicKeyPem,
        now: nowMs,
        expectedKind: opts.kind ?? 'abrupt',
        expectedSessionId: effectiveSessionId,
        expectedHost: opts.expectedHost !== undefined ? opts.expectedHost : (opts.remote ? undefined : expectedHost),
        expectedPid: isPositiveInt(opts.writer?.pid) ? opts.writer.pid : undefined,
        expectedProcessStartedAt: str(opts.writer?.processStartedAt) ?? undefined,
        expectedCard: cardCheck.value,
        ...(receiptLeaseExpectation !== undefined ? { expectedLeaseToken: receiptLeaseExpectation } : {}),
        expectedSchedule: scheduleCheck.value ?? undefined,
        strictBindings: !authorityRepo,
      });
      if (!verified.ok) {
        return held(verified.code, verified.error, { receiptPath: verified.receiptPath ?? null });
      }
      receipt = verified.receipt;
      receiptPath = verified.receiptPath ?? null;
    } else {
      const inspected = await inspectHostRelease(d, {
        sessionId: effectiveSessionId,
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
        leaseToken: fromTokenCheck.value ?? leaseCheck.value,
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
    // A stop nobody can rule out sends nothing, but an earlier recovery is still reported first.
    if (receipt.reasonCode === 'stop-unverified') receiptHold = { code: 'stop-unverified', loss: receipt.loss, why: receipt.reason };
    else if (receipt.loss !== 'verified') {
      const code = receipt.loss === 'explicit-stop'
        ? 'explicit-stop'
        : receipt.loss === 'stopped'
          ? 'session-stopped'
          : receipt.loss === 'missing-heartbeat'
            ? 'missing-heartbeat'
            : receipt.reasonCode || 'loss-unverified';
      return held(code, receipt.reason, { receipt, receiptPath, ...(diagnostics ? { diagnostics } : {}) });
    }
  }

  // The latest stop decides, not the one a receipt saw when it was signed. Read again from each history before every step
  // that lets something continue; a history nobody can read may hide a stop, so it holds too.
  const standings = new Map();
  const standingOf = (id) => {
    const now = typeof d?.historyPath === 'function' ? standingStop(d.historyPath(id), standings.get(id), automaticMessages(stateDir, d?.state, usualState())) : { read: 'missing', stopped: false };
    standings.set(id, now);
    return now;
  };
  const stopOnWork = (supersededOwners = []) => {
    for (const id of [effectiveSessionId, ...supersededOwners]) {
      const standing = standingOf(id);
      const own = id === effectiveSessionId;
      const lines = own && Array.isArray(opts.historyLines) ? opts.historyLines : (standing.read === 'whole' ? readTail(d.historyPath(id)) : []);
      const listedRow = Array.isArray(opts.listed) ? opts.listed.find((r) => rowMatchesId(r, id, { exactOnly: true })) : null;
      const signals = own ? { stopSignal: opts.stopSignal, explicitStop: opts.explicitStop, assignment: opts.assignment } : {};
      const why = hasExplicitStopEvidence({ row: own ? opts.row ?? listedRow : listedRow, d, standing, historySignals: classifyHistorySignals(lines), ...signals });
      if (why) return { code: 'explicit-stop', loss: 'explicit-stop', why: `${own ? 'lost' : 'replaced'} worker ${id}: ${why}; preserving explicit user stop` };
      if (standing.read !== 'whole') {
        return { code: 'stop-unverified', loss: 'unknown', why: stopUnverified(id, standing.read) };
      }
    }
    return null;
  };
  const heldFor = ({ code, why, loss }, extra = {}) => held(code, why, {
    receipt, receiptPath, predecessor_id: effectiveSessionId, loss, ...(diagnostics ? { diagnostics } : {}), ...extra,
  });

  // ---------- WRITE-RESUMPTION PATH (binds strictly to Desk's Git lease winner) ----------
  if (authorityMode === 'write-resumption') {
    // Gate 3 (before Desk or alongside): Verify Desk's durable Git lease ref directly (rejects caller-asserted JSON grants!).
    const auth = verifyDeskAuthority(opts.authority, {
      authorityMode: 'write-resumption',
      authorityRepo,
      sessionId: effectiveSessionId || null,
      card: cardCheck.value,
      leaseToken: leaseCheck.value,
      fromToken: fromTokenCheck.value,
      currentLeaseToken: currentLeaseCheck.value,
      selectedWorkerId,
      schedule: scheduleCheck.value,
      stateDir,
      publicKeyPem: opts.publicKeyPem,
      now: nowMs,
      git: opts.git,
      ...(opts.env ? { env: opts.env } : {}),
    });
    if (!auth.ok) {
      return held(auth.code, auth.reason, {
        ...(receipt ? { receipt, receiptPath } : {}),
        ...(auth.unresolvedEffects ? { unresolvedEffects: auth.unresolvedEffects } : {}),
        ...(diagnostics ? { diagnostics } : {}),
      });
    }

    if (!effectiveSessionId) effectiveSessionId = auth.fromOwner;
    if (!receipt) receipt = auth.receipt;

    // A history nobody can read sends nothing, but first say what an earlier delivery came to (gate 7).
    const stopBefore = stopOnWork(auth.supersededOwners);
    if (stopBefore?.code === 'explicit-stop') return heldFor(stopBefore);

    // Cross-check caller-supplied receipt against Desk's verified fromToken, fromOwner, and fromHost.
    if (hasExplicitReceipt) {
      const boundCheck = verifyHostReleaseReceipt(opts.receipt, {
        stateDir,
        publicKeyPem: opts.publicKeyPem,
        now: nowMs,
        expectedKind: 'abrupt',
        expectedSessionId: auth.fromOwner,
        expectedHost: auth.fromHost,
        expectedCard: auth.card,
        expectedLeaseToken: auth.fromToken,
        expectedSchedule: scheduleCheck.value ?? undefined,
        strictBindings: true,
        requireAdmissible: true,
      });
      if (!boundCheck.ok) {
        return held(boundCheck.code, boundCheck.error, { receipt, receiptPath, predecessor_id: effectiveSessionId, ...(diagnostics ? { diagnostics } : {}) });
      }
    } else if (hasWriterInput && (receipt.sessionId !== auth.fromOwner || receipt.host !== auth.fromHost)) {
      return held(
        'receipt-mismatch',
        `local host release for ${receipt.sessionId} on ${receipt.host} does not match Desk lease predecessor ${auth.fromOwner} on ${auth.fromHost}`,
        { receipt, receiptPath, predecessor_id: effectiveSessionId, ...(diagnostics ? { diagnostics } : {}) },
      );
    }

    // Gate 4: Complete durable checkpoint (nextStep is optional; partialWork + SHA-256 artifacts verified).
    const cp = verifyDurableCheckpoint(opts.checkpoint, { sessionId: effectiveSessionId, verifyFiles: opts.verifyCheckpointFiles !== false });
    if (!cp.ok) {
      return held(cp.code, cp.reason, { receipt, receiptPath, predecessor_id: effectiveSessionId, ...(diagnostics ? { diagnostics } : {}) });
    }

    // Gate 5: Verify optional caller-supplied effects do not contradict Desk's verified fenced reconciledEffects.
    if (opts.effects !== undefined) {
      const callerFx = verifyEffectsReconciled(opts.effects, { requireFenced: true });
      if (!callerFx.ok) {
        return held(callerFx.code, callerFx.reason, {
          receipt,
          receiptPath,
          predecessor_id: effectiveSessionId,
          unresolvedEffects: callerFx.unresolved,
          ...(diagnostics ? { diagnostics } : {}),
        });
      }
      if (!outcomesMatchExactly(callerFx.outcomes, auth.destinationOutcomes)) {
        return held(
          'unresolved-effects',
          'caller-supplied effects disagree with Desk\'s verified fenced reconciledEffects on the Git lease ref',
          { receipt, receiptPath, predecessor_id: effectiveSessionId, ...(diagnostics ? { diagnostics } : {}) },
        );
      }
    }

    const destinationOutcomes = auth.destinationOutcomes;
    const effectsSummary = { count: destinationOutcomes.length, reconciled: true, outcomes: destinationOutcomes };

    // Gate 6: Bind ONLY to the actual current Desk-selected live non-read-only worker (`claim.owner`).
    const workerCheck = await verifySelectedWorker(d, {
      selectedOwner: auth.selectedOwner,
      selectedHost: auth.selectedHost,
      localHostName,
      predecessorId: effectiveSessionId,
      listed: opts.listed,
      standingOf,
    });
    const stopSince = stopOnWork(auth.supersededOwners);
    if (stopSince?.code === 'explicit-stop') return heldFor(stopSince);
    if (!workerCheck.ok) {
      return held(workerCheck.code, workerCheck.reason, {
        receipt,
        receiptPath,
        predecessor_id: effectiveSessionId,
        card: auth.card,
        leaseToken: auth.leaseToken,
        fromToken: auth.fromToken,
        recoveryToken: auth.recoveryToken,
        effects: effectsSummary,
        destinationOutcomes,
        ...(diagnostics ? { diagnostics } : {}),
      });
    }

    const { row: selectedRow, meta: selectedMeta, selectedWorker, mayNotWrite } = workerCheck;
    const outstandingEvent = isRecord(opts.outstandingEvent) ? opts.outstandingEvent : cp.outstandingEvent;
    const cutover = {
      from: effectiveSessionId,
      to: selectedWorker.id,
      confirmedAt: auth.claimedAt,
      ...(scheduleCheck.value ? { schedule: scheduleCheck.value } : {}),
    };
    const dKey = deliveryStateKey(auth.card, auth.leaseToken, selectedWorker.id);
    const journalFile = stateDir ? deliveryJournal(stateDir, dKey) : null;
    let prevDelivery = null;
    let observedPriorDelivery = false;
    let writeBudget;
    try {
      const currentState = readRecoveryStateForWrite(stateDir);
      const entries = cachedContinuations(currentState, dKey);
      const journalEntry = journalFile ? readDeliveryJournal(journalFile, dKey) : null;
      if (journalEntry) entries.push(journalEntry);
      prevDelivery = entries.find((entry) => entry.outcome === 'delivered') ?? null;
      if (!prevDelivery) {
        const uncertain = entries.filter((entry) => entry.outcome === 'uncertain');
        if (uncertain.length) {
          const history = readSessionHistoryLines(d, selectedWorker.id);
          const observed = uncertain.find((entry) => hasObservedContinuation(d, selectedWorker.id, entry, history));
          prevDelivery = observed ?? uncertain[0];
          observedPriorDelivery = Boolean(observed);
        }
      }
      writeBudget = continuationBudget(currentState, scopeKey, dKey, maxAttempts);
    } catch (error) {
      return held('delivery-state-unavailable', `cannot read continuation delivery state: ${error.message}; inspect the recovery state, journal and selected worker's history before retrying`);
    }

    const writeResult = (over) => ({
      authorityMode: 'write-resumption',
      writeAuthorized: true,
      scope: scopeKey,
      card: auth.card,
      leaseToken: auth.leaseToken,
      fromToken: auth.fromToken,
      recoveryToken: auth.recoveryToken,
      predecessor_id: effectiveSessionId,
      successor_id: selectedWorker.id,
      selectedWorker,
      name: selectedWorker.name,
      hostRelease: receipt.hostRelease,
      loss: receipt.loss,
      receiptPath,
      receipt,
      budget: writeBudget,
      checkpoint: buildCheckpointSummary(cp),
      effects: effectsSummary,
      destinationOutcomes,
      authority: auth.authority,
      cutover,
      outstandingEvent: outstandingEvent ? buildOutstandingEventOutcome(outstandingEvent, effectiveSessionId, cutover, true) : null,
      ...(diagnostics ? { diagnostics } : {}),
      ...over,
    });

    // Gate 7: Check persisted delivery / uncertain-delivery state BEFORE budget or sending (zero duplicates!).
    if (prevDelivery?.outcome === 'delivered') {
      if (apply) recordRecoveryLineage(d, stateDir, effectiveSessionId, selectedWorker.id);
      return writeResult({
        ok: true,
        admitted: true,
        applied: false,
        alreadyRecovered: true,
        decision: 'already-delivered',
        code: 'already-delivered',
        why: `verified continuation for ${auth.card} (${auth.leaseToken.slice(0, 12)}) was already delivered to Desk-selected worker ${selectedWorker.id.slice(0, 8)}`,
        deliveryState: 'accepted',
      });
    }

    if (prevDelivery?.outcome === 'uncertain') {
      if (observedPriorDelivery) {
        if (apply && stateDir) {
          const reconciledAt = new Date(nowMs).toISOString();
          const reconciledDelivery = { ...prevDelivery, outcome: 'delivered', deliveryState: 'accepted', reconciledAt };
          writeFileAtomic(journalFile, `${JSON.stringify(reconciledDelivery, null, 2)}\n`, 0o600);
          const record = {
            at: reconciledAt,
            predecessorId: effectiveSessionId,
            successorId: selectedWorker.id,
            selectedWorkerId: selectedWorker.id,
            outcome: 'reconciled-delivered',
            deliveryState: 'accepted',
            authorityMode: 'write-resumption',
            writeAuthorized: true,
            card: auth.card,
            leaseToken: auth.leaseToken,
            fromToken: auth.fromToken,
          };
          const state = updateRecoveryScope(stateDir, scopeKey, (current) => ({
            ...current,
            maxAttempts,
            deliveries: { ...(isRecord(current.deliveries) ? current.deliveries : {}), [dKey]: reconciledDelivery },
            records: [...(Array.isArray(current.records) ? current.records : []), record].slice(-25),
          }));
          writeBudget = continuationBudget(state, scopeKey, dKey, maxAttempts);
          recordRecoveryLineage(d, stateDir, effectiveSessionId, selectedWorker.id);
        }
        return writeResult({
          ok: true,
          admitted: true,
          applied: false,
          alreadyRecovered: true,
          decision: 'already-delivered',
          code: 'already-delivered',
          why: `prior uncertain continuation for ${auth.card} (${auth.leaseToken.slice(0, 12)}) was observed in ${selectedWorker.id.slice(0, 8)}'s local history`,
          deliveryState: 'accepted',
        });
      }
      return writeResult({
        ok: false,
        admitted: true,
        applied: false,
        alreadyRecovered: false,
        decision: 'held',
        code: 'delivery-uncertain',
        why: `prior continuation delivery to ${selectedWorker.id.slice(0, 8)} at ${prevDelivery.sentAt} was unconfirmed and has not appeared in its local history; holding to prevent duplicate work`,
        deliveryState: 'unknown',
      });
    }

    if (stopSince ?? receiptHold) return heldFor(stopSince ?? receiptHold);

    const exhaustedBudget = (currentBudget) => held(
      'budget-exhausted',
      `recovery budget exhausted (${currentBudget.attempts}/${maxAttempts} attempt(s) used for scope "${scopeKey}")`,
      {
        budget: currentBudget,
        receipt,
        receiptPath,
        predecessor_id: effectiveSessionId,
        successor_id: selectedWorker.id,
        selectedWorker,
        card: auth.card,
        leaseToken: auth.leaseToken,
        fromToken: auth.fromToken,
        recoveryToken: auth.recoveryToken,
        effects: effectsSummary,
        destinationOutcomes,
        ...(diagnostics ? { diagnostics } : {}),
      },
    );

    // Gate 8: Persisted bounded recovery budget.
    if (writeBudget.attempts >= maxAttempts) return exhaustedBudget(writeBudget);

    // Plan mode: strictly read-only (0 sends, 0 spawns, 0 file writes).
    if (!apply) {
      return writeResult({
        ok: true,
        admitted: true,
        applied: false,
        alreadyRecovered: false,
        decision: 'planned',
        code: 'admitted',
        why: `all gates clear to deliver verified continuation to Desk-selected worker ${selectedWorker.id.slice(0, 8)}`,
      });
    }

    // Apply mode: deliver verified continuation DIRECTLY to Desk's live non-read-only selected worker (`claim.owner`).
    // NEVER calls `createSession` and NEVER calls `set_session_mode` or alters permissions.
    const oldRow = opts.row ?? (Array.isArray(opts.listed) ? opts.listed.find((r) => rowMatchesId(r, effectiveSessionId)) : null) ?? null;
    const oldName = str(opts.name) ?? str(oldRow?.name) ?? effectiveSessionId;
    const where = selectedRow.branch
      ? `branch ${selectedRow.branch}${selectedRow.projectRepo ? ` (${selectedRow.projectRepo})` : ''}`
      : (selectedMeta.branch ? `branch ${selectedMeta.branch}${selectedMeta.projectRepo ? ` (${selectedMeta.projectRepo})` : ''}` : null);
    const deliveryProbe = continuationProbe(auth.card, auth.leaseToken, selectedWorker.id);
    const prompt = abruptRecoveryPrompt({
      predecessorId: effectiveSessionId,
      selectedWorkerId: selectedWorker.id,
      name: oldName,
      nextName: selectedWorker.name ?? selectedWorker.id,
      card: auth.card,
      leaseToken: auth.leaseToken,
      fromToken: auth.fromToken,
      checkpoint: cp,
      destinationOutcomes,
      authorityMode: 'write-resumption',
      outstandingEvent,
      cutover,
      where,
      deliveryProbe,
    });
    const messageDigest = sha256Hex(prompt);
    const deliveryMode = opts.deliveryMode === 'enqueue' ? 'enqueue' : 'immediate';
    const sentAtMs = nowMs;
    const sentAt = new Date(sentAtMs).toISOString();
    const intent = {
      card: auth.card,
      leaseToken: auth.leaseToken,
      fromToken: auth.fromToken,
      predecessorId: effectiveSessionId,
      selectedWorkerId: selectedWorker.id,
      outcome: 'uncertain',
      deliveryState: 'unknown',
      sentAt,
      sentAtMs,
      messageDigest,
      probe: deliveryProbe,
    };
    if (!journalFile) return held('delivery-state-unavailable', 'a persistent state directory is required before delivering a recovery continuation');
    let updatedBudget;
    let budgetHold;
    try {
      // Exclusive creation covers other processes and scope aliases; a killed sender leaves an uncertain intent.
      if (!reserveDelivery(journalFile, intent, () => {
        // A prior refusal may have spent the budget while this caller verified its worker.
        const dispatchState = readRecoveryStateForWrite(stateDir);
        const freshBudget = continuationBudget(dispatchState, scopeKey, dKey, maxAttempts);
        if (freshBudget.attempts >= maxAttempts) {
          budgetHold = exhaustedBudget(freshBudget);
          return false;
        }
        const nextAttempts = freshBudget.attempts + 1;
        if (!Number.isSafeInteger(nextAttempts)) throw new Error('continuation attempt total exceeds the supported range');
        updatedBudget = { attempts: nextAttempts, maxAttempts, remaining: Math.max(0, maxAttempts - nextAttempts) };
        return true;
      })) {
        if (budgetHold) return budgetHold;
        return writeResult({
          ok: false, admitted: true, applied: false, decision: 'held', code: 'delivery-uncertain', deliveryState: 'unknown',
          why: `another recovery caller reserved the continuation to ${selectedWorker.id.slice(0, 8)}; inspect its history before retrying`,
        });
      }
    } catch (error) {
      return held('delivery-state-unavailable', `cannot persist continuation delivery intent ${journalFile}: ${error.message}; no continuation was sent`);
    }

    let sent = { deliveryState: 'unknown' };
    let reservedLocalAttempts = 0;
    const persistDelivery = (outcome, extraEntry = {}, extraRecord = {}, debit = false) => {
      let deliveryEntry;
      const state = updateRecoveryScope(stateDir, scopeKey, (current, latestState) => {
        const journalEntry = readDeliveryJournal(journalFile, dKey);
        if (!journalEntry) throw new Error('continuation delivery intent is missing');
        const confirmed = [...cachedContinuations(latestState, dKey), journalEntry].find((entry) => entry.outcome === 'delivered');
        deliveryEntry = confirmed ?? { ...intent, outcome, deliveryState: sent.deliveryState, ...extraEntry };
        if (!validContinuationEntry(deliveryEntry, dKey, true)) throw new Error('continuation delivery outcome is incomplete or inconsistent');
        const charge = debit && !confirmed;
        const nextAttempts = charge ? current.attempts + 1 : Math.max(current.attempts, reservedLocalAttempts);
        if (!Number.isSafeInteger(nextAttempts)) throw new Error('recovery attempt count exceeds the supported range');
        if (deliveryEntry.outcome !== 'failed') writeFileAtomic(journalFile, `${JSON.stringify(deliveryEntry, null, 2)}\n`, 0o600);
        const record = {
          at: deliveryEntry.reconciledAt ?? deliveryEntry.sentAt,
          predecessorId: effectiveSessionId,
          successorId: selectedWorker.id,
          selectedWorkerId: selectedWorker.id,
          outcome: deliveryEntry.outcome,
          deliveryState: deliveryEntry.deliveryState,
          authorityMode: 'write-resumption',
          writeAuthorized: true,
          receiptPath,
          card: auth.card,
          leaseToken: auth.leaseToken,
          fromToken: auth.fromToken,
          ...(confirmed ? {} : extraRecord),
        };
        const records = Array.isArray(current.records) ? [...current.records] : [];
        const pending = debit ? -1 : records.findLastIndex((entry) => entry?.outcome === 'uncertain'
          && entry.at === sentAt && entry.card === auth.card && entry.leaseToken === auth.leaseToken && entry.selectedWorkerId === selectedWorker.id);
        if (pending >= 0) records[pending] = record;
        else records.push(record);
        return {
          ...current,
          attempts: nextAttempts,
          maxAttempts,
          ...(charge ? { lastAttemptAt: sentAt } : {}),
          deliveries: { ...(isRecord(current.deliveries) ? current.deliveries : {}), [dKey]: deliveryEntry },
          records: records.slice(-25),
        };
      });
      reservedLocalAttempts = state.scopes[scopeKey].attempts;
      updatedBudget = continuationBudget(state, scopeKey, dKey, maxAttempts);
      if (deliveryEntry.outcome === 'failed') fs.unlinkSync(journalFile);
      return deliveryEntry;
    };
    const deliveredResult = (entry, applied) => {
      recordRecoveryLineage(d, stateDir, effectiveSessionId, selectedWorker.id);
      return writeResult({
        ok: true,
        admitted: true,
        applied,
        alreadyRecovered: !applied,
        decision: applied ? 'recovered' : 'already-delivered',
        code: applied ? 'recovered' : 'already-delivered',
        why: applied
          ? `delivered verified continuation to Desk-selected worker "${selectedWorker.name ?? selectedWorker.id}" (${selectedWorker.id.slice(0, 8)})`
          : `verified continuation to Desk-selected worker ${selectedWorker.id.slice(0, 8)} was already delivered`,
        deliveryState: 'accepted',
        ...(entry.messageId ? { messageId: entry.messageId } : {}),
        budget: updatedBudget,
      });
    };

    noteAutomatic(stateDir ?? d.state, prompt);
    const reserved = persistDelivery('uncertain', {}, {}, true);
    if (reserved.outcome === 'delivered') return deliveredResult(reserved, false);
    sent = await deliverContinuation(d, selectedWorker.id, prompt, deliveryMode, {
      deliver: opts.deliver,
      waitMs: opts.sendWaitMs,
      lastCheck: async () => {
        // The stop is read last, with nothing awaited after it.
        const refusal = await mayNotWrite();
        const stop = stopOnWork(auth.supersededOwners);
        if (stop) return stop;
        const why = workerStopReason(standingOf(selectedWorker.id));
        return why
          ? { code: 'selected-worker-unavailable', loss: receipt.loss, why: `Desk-selected worker ${selectedWorker.id} ${why}` }
          : refusal ? { code: 'selected-worker-read-only', loss: receipt.loss, why: refusal } : null;
      },
    });
    const accepted = sent.deliveryState === 'accepted';
    const completed = persistDelivery(
      accepted ? 'delivered' : sent.deliveryState === 'unknown' ? 'uncertain' : 'failed',
      accepted ? (sent.messageId ? { messageId: sent.messageId } : {}) : { error: sent.error },
      accepted ? { hostRelease: receipt.hostRelease, loss: receipt.loss, checkpointGeneration: cp.generation } : { error: sent.error },
    );
    if (completed.outcome === 'delivered') return deliveredResult(completed, accepted);

    if (completed.outcome === 'uncertain') {
      return writeResult({
        ok: false,
        admitted: true,
        applied: false,
        alreadyRecovered: false,
        decision: 'held',
        code: 'delivery-uncertain',
        why: sent.error || `continuation delivery to ${selectedWorker.id.slice(0, 8)} is unconfirmed; holding without duplicate send`,
        deliveryState: 'unknown',
        budget: updatedBudget,
        error: sent.error,
      });
    }

    if (sent.hold) return heldFor(sent.hold, { deliveryState: 'not_sent', budget: updatedBudget, successor_id: selectedWorker.id });

    // Definite pre-dispatch refusal (`deliveryState === 'not_sent'`).
    return writeResult({
      ok: false,
      admitted: true,
      applied: false,
      alreadyRecovered: false,
      decision: 'held',
      code: 'delivery-failed',
      why: sent.error || `continuation delivery to ${selectedWorker.id.slice(0, 8)} was refused before dispatch`,
      deliveryState: 'not_sent',
      budget: updatedBudget,
      error: sent.error,
    });
  }

  // ---------- READ-ONLY CANDIDATE PATH (strictly read-only, never promoted) ----------
  const cp = verifyDurableCheckpoint(opts.checkpoint, { sessionId: effectiveSessionId, verifyFiles: opts.verifyCheckpointFiles !== false });
  if (!cp.ok) {
    return held(cp.code, cp.reason, { receipt, receiptPath, ...(diagnostics ? { diagnostics } : {}) });
  }

  const fx = verifyEffectsReconciled(opts.effects !== undefined ? opts.effects : cp.effects);
  if (!fx.ok) {
    return held(fx.code, fx.reason, { receipt, receiptPath, unresolvedEffects: fx.unresolved, ...(diagnostics ? { diagnostics } : {}) });
  }
  const destinationOutcomes = fx.outcomes;
  const effectsSummary = { count: fx.count, reconciled: true, outcomes: destinationOutcomes };

  const roAuth = verifyDeskAuthority(opts.authority, { authorityMode: 'read-only-candidate', now: nowMs });
  if (!roAuth.ok) {
    return held(roAuth.code, roAuth.reason, { receipt, receiptPath, ...(diagnostics ? { diagnostics } : {}) });
  }

  let liveRows = opts.listed ?? null;
  if (!liveRows && apply && typeof d?.exchange === 'function') {
    try { liveRows = await rows(d); } catch { liveRows = null; }
  }
  const stopBefore = stopOnWork();
  if (stopBefore?.code === 'explicit-stop') return heldFor(stopBefore);
  let existingSuccessorId = null;
  let existingSuccessorRow = null;
  if (liveRows) {
    const liveIds = liveRows.map((r) => r.id);
    const successions = allSuccessions(d, liveIds, { write: false });
    existingSuccessorId = liveSuccessorOf(effectiveSessionId, liveIds, successions);
    if (existingSuccessorId) existingSuccessorRow = liveRows.find((r) => r.id === existingSuccessorId) ?? null;
  }

  const outstandingEvent = isRecord(opts.outstandingEvent) ? opts.outstandingEvent : cp.outstandingEvent;

  if (existingSuccessorId) {
    return {
      ok: true,
      admitted: true,
      applied: false,
      alreadyRecovered: true,
      decision: 'already-recovered',
      code: 'already-recovered',
      why: `live read-only candidate ${existingSuccessorId.slice(0, 8)} already exists for ${effectiveSessionId.slice(0, 8)}`,
      authorityMode: 'read-only-candidate',
      writeAuthorized: false,
      scope: scopeKey,
      predecessor_id: effectiveSessionId,
      successor_id: existingSuccessorId,
      name: existingSuccessorRow?.name ?? null,
      hostRelease: receipt.hostRelease,
      loss: receipt.loss,
      receiptPath,
      receipt,
      budget,
      checkpoint: buildCheckpointSummary(cp),
      effects: effectsSummary,
      destinationOutcomes,
      cutover: null,
      outstandingEvent: outstandingEvent ? buildOutstandingEventOutcome(outstandingEvent, effectiveSessionId, null, false) : null,
      ...(diagnostics ? { diagnostics } : {}),
    };
  }

  if (stopBefore ?? receiptHold) return heldFor(stopBefore ?? receiptHold);

  if (attempts >= maxAttempts) {
    return held(
      'budget-exhausted',
      `recovery budget exhausted (${attempts}/${maxAttempts} attempt(s) used for scope "${scopeKey}")`,
      { receipt, receiptPath, ...(diagnostics ? { diagnostics } : {}) },
    );
  }

  if (!apply) {
    return {
      ok: true,
      admitted: true,
      applied: false,
      alreadyRecovered: false,
      decision: 'planned',
      code: 'admitted',
      why: `all host gates clear for read-only-candidate launch of ${effectiveSessionId.slice(0, 8)} (write resumption remains held without Desk authority)`,
      authorityMode: 'read-only-candidate',
      writeAuthorized: false,
      scope: scopeKey,
      predecessor_id: effectiveSessionId,
      successor_id: null,
      hostRelease: receipt.hostRelease,
      loss: receipt.loss,
      receiptPath,
      receipt,
      budget,
      checkpoint: buildCheckpointSummary(cp),
      effects: effectsSummary,
      destinationOutcomes,
      cutover: null,
      outstandingEvent: outstandingEvent ? { preserved: true, delivered: false } : null,
      ...(diagnostics ? { diagnostics } : {}),
    };
  }

  const targetRow = opts.row ?? liveRows?.find((r) => rowMatchesId(r, effectiveSessionId)) ?? null;
  const meta = await predecessorMeta(d, effectiveSessionId, targetRow);
  const oldName = str(opts.name) ?? meta.name ?? effectiveSessionId;
  const nextName = nextSessionName(oldName);
  const where = meta.branch ? `branch ${meta.branch}${meta.projectRepo ? ` (${meta.projectRepo})` : ''}` : null;
  const prompt = abruptRecoveryPrompt({
    predecessorId: effectiveSessionId,
    name: oldName,
    nextName,
    checkpoint: cp,
    destinationOutcomes,
    authorityMode: 'read-only-candidate',
    outstandingEvent,
    where,
  });

  const isChat = meta.sessionType === 'general_chat' || !meta.projectId;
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
      mode: 'plan',
      ...(meta.model ? { model: meta.model } : {}),
      ...(meta.agent ? { agent: meta.agent } : {}),
      ...(meta.reasoningEffort ? { reasoning_effort: meta.reasoningEffort } : {}),
      ...(meta.contextTier ? { context_tier: meta.contextTier } : {}),
      permission_mode: 'manual',
    },
  };

  const stopSince = stopOnWork();
  if (stopSince) return heldFor(stopSince);
  const createSession = opts.createSession ?? create;
  // Creating a session takes several requests, its first message last. Look for a stop before each one leaves.
  let stopAtSend = null;
  let written = false;
  const clear = () => {
    stopAtSend ??= stopOnWork();
    return !stopAtSend;
  };
  const watched = typeof d?.exchange === 'function' ? { ...d, exchange: async (frames, options = {}) => {
    const send = () => {
      if (!clear()) return false;
      const allowed = options.beforeSend?.() ?? true;
      const note = (yes) => { written ||= Boolean(yes) && frames.length > 0; return yes; };
      return allowed?.then ? allowed.then(note) : note(allowed);
    };
    if (d.exchange.supportsBeforeSend) return d.exchange(frames, { ...options, beforeSend: send });
    return await send() ? d.exchange(frames, options) : [];
  } } : d;
  if (watched !== d) watched.exchange.supportsBeforeSend = d.exchange.supportsBeforeSend;
  let created;
  try {
    created = await createSession(watched, createArgs);
  } catch (error) {
    created = { ok: false, error: error?.message || String(error) };
  }
  if (created?.held && !created.created) return held('capacity', created.error, { receipt, receiptPath, budget });

  const attemptAt = new Date(nowMs).toISOString();
  const persistCandidate = (record) => {
    const state = updateRecoveryScope(stateDir, scopeKey, (current) => {
      const nextAttempts = current.attempts + 1;
      if (!Number.isSafeInteger(nextAttempts)) throw new Error('recovery attempt count exceeds the supported range');
      return {
        ...current,
        attempts: nextAttempts,
        maxAttempts,
        lastAttemptAt: Date.parse(current.lastAttemptAt) > nowMs ? current.lastAttemptAt : attemptAt,
        records: [...(Array.isArray(current.records) ? current.records : []), record].slice(-25),
      };
    });
    const used = state.scopes[scopeKey].attempts;
    return { attempts: used, maxAttempts, remaining: Math.max(0, maxAttempts - used) };
  };

  if (stopAtSend) {
    const id = created?.session_id ?? null;
    const left = id ? `; read-only candidate ${id} was created but not started, so archive it with shepherd archive ${id}`
      : written ? '; the app may have made an empty session, so check shepherd sessions' : '';
    const updatedBudget = written ? persistCandidate({
      at: attemptAt, predecessorId: effectiveSessionId, successorId: id, outcome: 'held', error: stopAtSend.why, authorityMode: 'read-only-candidate', receiptPath,
    }) : budget;
    return heldFor({ ...stopAtSend, why: `${stopAtSend.why}${left}` }, { deliveryState: 'not_sent', budget: updatedBudget, successor_id: id });
  }

  if (!created?.ok || !created?.session_id) {
    const updatedBudget = persistCandidate({
      at: attemptAt,
      predecessorId: effectiveSessionId,
      successorId: created?.session_id ?? null,
      outcome: 'failed',
      error: created?.error ?? 'could not create read-only candidate session',
      authorityMode: 'read-only-candidate',
      receiptPath,
      ...(cardCheck.value ? { card: cardCheck.value } : {}),
      ...(leaseCheck.value ? { leaseToken: leaseCheck.value } : {}),
    });
    return {
      ok: false,
      admitted: true,
      applied: false,
      alreadyRecovered: false,
      decision: 'failed',
      code: 'spawn-failed',
      why: created?.error || 'could not create read-only candidate session',
      authorityMode: 'read-only-candidate',
      writeAuthorized: false,
      scope: scopeKey,
      predecessor_id: effectiveSessionId,
      successor_id: created?.session_id ?? null,
      hostRelease: receipt.hostRelease,
      loss: receipt.loss,
      receiptPath,
      receipt,
      budget: updatedBudget,
      error: created?.error || 'could not create read-only candidate session',
    };
  }

  const successorId = created.session_id;
  recordRecoveryLineage(d, stateDir, effectiveSessionId, successorId);

  const updatedBudget = persistCandidate({
    at: attemptAt,
    predecessorId: effectiveSessionId,
    successorId,
    outcome: 'recovered',
    authorityMode: 'read-only-candidate',
    writeAuthorized: false,
    hostRelease: receipt.hostRelease,
    loss: receipt.loss,
    receiptPath,
    checkpointGeneration: cp.generation,
    ...(cardCheck.value ? { card: cardCheck.value } : {}),
    ...(leaseCheck.value ? { leaseToken: leaseCheck.value } : {}),
  });

  return {
    ok: true,
    admitted: true,
    applied: true,
    alreadyRecovered: false,
    decision: 'recovered',
    code: 'recovered',
    why: `launched read-only candidate "${nextName}" (${successorId.slice(0, 8)}); writes remain held until Desk grants authority`,
    authorityMode: 'read-only-candidate',
    writeAuthorized: false,
    scope: scopeKey,
    predecessor_id: effectiveSessionId,
    successor_id: successorId,
    name: nextName,
    hostRelease: receipt.hostRelease,
    loss: receipt.loss,
    receiptPath,
    receipt,
    budget: updatedBudget,
    checkpoint: buildCheckpointSummary(cp),
    effects: effectsSummary,
    destinationOutcomes,
    cutover: null,
    outstandingEvent: outstandingEvent ? buildOutstandingEventOutcome(outstandingEvent, effectiveSessionId, null, false) : null,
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
    const del = result.deliveryState ? `, deliveryState=${result.deliveryState}` : '';
    return `held (${result.code}): ${result.why} [hostRelease=${result.hostRelease}, loss=${result.loss}${del}]`;
  }
  if (result.decision === 'already-delivered') {
    return `already delivered ${result.predecessor_id} -> ${result.successor_id} (${result.authorityMode}${result.leaseToken ? `, leaseToken=${result.leaseToken.slice(0, 12)}` : ''})`;
  }
  if (result.decision === 'planned') {
    if (result.selectedWorker?.id) {
      return `would deliver continuation ${result.predecessor_id} -> ${result.selectedWorker.id} (${result.authorityMode}, leaseToken=${result.leaseToken?.slice(0, 12) ?? 'none'}, outcomes=${result.destinationOutcomes?.length ?? 0}): ${result.why}`;
    }
    return `would recover ${result.predecessor_id} (${result.authorityMode}): ${result.why}`;
  }
  if (result.decision === 'already-recovered') {
    return `already recovered ${result.predecessor_id} -> ${result.successor_id} (${result.authorityMode})`;
  }
  if (result.decision === 'recovered') {
    if (result.selectedWorker?.id) {
      return `delivered continuation ${result.predecessor_id} -> ${result.successor_id} (${result.authorityMode}, leaseToken=${result.leaseToken?.slice(0, 12) ?? 'none'}, outcomes=${result.destinationOutcomes?.length ?? 0}): ${result.why}`;
    }
    return `recovered ${result.predecessor_id} -> ${result.successor_id} (${result.authorityMode}): ${result.why}`;
  }
  return `failed (${result.code ?? 'error'}): ${result.why ?? result.error ?? 'unknown error'}`;
}
