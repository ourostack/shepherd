// Wakes for sessions that live on another Mac. `~/.config/shepherd/remote.json` (SHEPHERD_REMOTE_CONFIG) names which full
// session ids live on which SSH host:
//
//   { "sessions": { "<full session id>": { "host": "<ssh alias>" } }, "hosts"?: { "<ssh alias>": { "node"?, "shepherd"? } } }
//
// A wake for a mapped session is never sent from here. The runner asks the far Mac's own Shepherd, over
// `ssh -o BatchMode=yes`, to run `shepherd deliver-wake`, with every input on stdin so no remote shell parses the message.
// Each offer has its own wire occurrence, and its id is a UUIDv5 of that occurrence, the
// exact session and the payload digest. The id travels as the message's last line (`<!-- shepherd-wake: <id> -->`), because
// the app assigns its own message ids.
//
// Here, one file per stable occurrence protects every offer, including across runner changes. While the original is still
// offered, each poll asks its original destination to deliver it again, with the same id. A withdrawn offer is only checked.
//
// There, on the far Mac: `deliver-wake` reads the session's log first. If the id is there, it answers `present`. If a journal
// in `<state>/wake-deliveries/` says it was dispatched under RESEND_MS ago, or the app still has it queued, it answers `uncertain`.
// Otherwise it checks that the exact id is a live session (never following a hand-off), writes the journal, and sends. A second
// copy costs one turn and carries the same id; a lost wake leaves its schedule dead.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REMOTE_NODES, REMOTE_SHEPHERD } from './far.mjs';
import { sessionActivity } from './delivery.mjs';
import { execFileGroup } from './group-exec.mjs';
import { ShepherdError } from './error.mjs';
import { rows } from './rows.mjs';
import { OLD_SCHEDULE, legacyLanding, oldSchedule, scheduleId, scheduleReceipt } from './schedule-receipt.mjs';
import { sendOnce } from './socket.mjs';
import { SEND_WAIT_MS, ownedLock, readJson, writeJson } from './store.mjs';
import { stoppedReason } from './wakes.mjs';

export const REMOTE_CONTRACT = 1;
export const SSH_CONNECT_SECONDS = 10;
// The whole ssh call's deadline, around the far side's own wait for its app to take the message.
export const REMOTE_TIMEOUT_MS = SEND_WAIT_MS + 60000;
export const LAND_WAIT_MS = 5000;
export const RESEND_MS = 5 * 60000;
const QUEUE_WAIT_MS = 5000;
// The far Mac's Shepherd, as Housesitter deploys it, and the node it runs with (far.mjs keeps them for send --via too).
export { REMOTE_NODES, REMOTE_SHEPHERD };
export const WAKE_WHY = 'a wake runner on another Mac is delivering a scheduled wake to a session here';
const NAMESPACE = '6d1f3a52-58c1-4a8e-9a4e-3f0b9c7d2e11';
const FULL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HOST = /^[A-Za-z0-9_][A-Za-z0-9._@-]*$/;
const OCCURRENCE = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_LINE = 300;
const CHUNK = 4 << 20;

const isRecord = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const shQuote = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;
const short = (id) => String(id ?? '').slice(0, 8);
const firstLine = (text) => String(text ?? '').trim().split('\n')[0].slice(0, MAX_LINE);

export const remoteFile = (env = process.env, home = os.homedir()) => env.SHEPHERD_REMOTE_CONFIG || path.join(home, '.config', 'shepherd', 'remote.json');
export const remoteWakesDir = (stateDir) => path.join(stateDir, 'remote-wakes');
export const deliveriesDir = (stateDir) => path.join(stateDir, 'wake-deliveries');

// The remote sessions: { sessions: Map<id, { host }>, hosts: { alias: { node?, shepherd? } } }. No file: none. A bad file is an error.
export function remoteConfig(file = remoteFile()) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { sessions: new Map(), hosts: {} };
    throw new ShepherdError({ code: 'remote-config', problem: `${file} could not be read (${e.message})`, fix: 'check the file, or delete it to deliver every wake on this Mac' });
  }
  const bad = (what) => new ShepherdError({ code: 'remote-config', problem: `${file}: ${what}`, fix: 'regenerate the file from its source, or delete it to deliver every wake on this Mac' });
  let obj;
  try { obj = JSON.parse(text); } catch (e) { throw bad(`not valid JSON (${e.message})`); }
  if (!isRecord(obj) || !isRecord(obj.sessions)) throw bad('"sessions" must be an object of { "<full session id>": { "host": "<ssh alias>" } }');
  const hosts = {};
  if (obj.hosts !== undefined) {
    if (!isRecord(obj.hosts)) throw bad('"hosts" must be an object');
    for (const [alias, entry] of Object.entries(obj.hosts)) {
      if (!HOST.test(alias)) throw bad(`hosts key "${alias}" is not an ssh alias`);
      if (!isRecord(entry)) throw bad(`hosts.${alias} must be an object`);
      for (const key of ['node', 'shepherd']) {
        const v = entry[key];
        if (v !== undefined && (typeof v !== 'string' || !(v.startsWith('/') || v.startsWith('~/')))) throw bad(`hosts.${alias}.${key} must be an absolute path or start with ~/`);
      }
      hosts[alias] = { ...(entry.node ? { node: entry.node } : {}), ...(entry.shepherd ? { shepherd: entry.shepherd } : {}) };
    }
  }
  const sessions = new Map();
  for (const [id, entry] of Object.entries(obj.sessions)) {
    if (!FULL_ID.test(id)) throw bad(`sessions key "${id}" is not a full lower-case Copilot session id`);
    if (!isRecord(entry) || typeof entry.host !== 'string' || !HOST.test(entry.host)) throw bad(`sessions.${id}.host must be an ssh alias`);
    sessions.set(id, { host: entry.host });
  }
  return { sessions, hosts };
}

export const payloadDigest = (message) => createHash('sha256').update(String(message), 'utf8').digest('hex');

// RFC 4122 version 5: the wake's id from its occurrence, its exact session and its payload digest.
export function wakeId(occurrence, session, digest) {
  const ns = Buffer.from(NAMESPACE.replace(/-/g, ''), 'hex');
  const hash = createHash('sha1').update(Buffer.concat([ns, Buffer.from(JSON.stringify([occurrence, session, digest]), 'utf8')])).digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const h = hash.subarray(0, 16).toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export const markerLine = (id) => `<!-- shepherd-wake: ${id} -->`;
export const markedText = (message, id) => `${message}\n\n${markerLine(id)}`;

// What a session's own log says of a wake id: 'present' (a user message whose own content ends with the id's line and whose
// rest has the payload's digest), 'mismatch' (the id with another payload), or 'absent'. Only `data.content` counts: never
// `transformedContent`, and never an app message or request id.
export function findWake(file, id, digest) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch (e) {
    if (e.code === 'ENOENT') return 'absent';
    throw e;
  }
  const needle = Buffer.from(id);
  const hits = [];
  const take = (line) => { if (line.includes(needle)) hits.push(line.toString('utf8')); };
  try {
    const buf = Buffer.alloc(CHUNK);
    let rest = Buffer.alloc(0);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, CHUNK, null);
      const data = Buffer.concat([rest, buf.subarray(0, n)]);
      let start = 0;
      for (let nl = data.indexOf(10); nl !== -1; nl = data.indexOf(10, start)) {
        take(data.subarray(start, nl));
        start = nl + 1;
      }
      rest = data.subarray(start);
      if (!n) {
        if (rest.length) take(rest);
        break;
      }
    }
  } finally {
    fs.closeSync(fd);
  }
  const line = markerLine(id);
  let verdict = 'absent';
  for (const text of hits) {
    let event;
    try { event = JSON.parse(text); } catch { continue; }
    const content = isRecord(event) && event.type === 'user.message' && isRecord(event.data) && typeof event.data.content === 'string' ? event.data.content : null;
    if (content === null) continue;
    const trimmed = content.replace(/\s+$/, '');
    if (!trimmed.endsWith(line)) continue;
    const body = trimmed.slice(0, -line.length);
    if (payloadDigest(body.endsWith('\n\n') ? body.slice(0, -2) : body) === digest) return 'present';
    verdict = 'mismatch';
  }
  return verdict;
}

function reserveFile(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const staged = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}`;
  try {
    fs.writeFileSync(staged, JSON.stringify(data, null, 2), { flag: 'wx', mode: 0o600 });
    fs.linkSync(staged, file);
  } finally {
    fs.rmSync(staged, { force: true });
  }
}

const scheduleFile = (stateDir, id) => path.join(stateDir, 'schedule-occurrences', `${id}.json`);
export const scheduleBound = (stateDir, id) => stateDir && fs.existsSync(scheduleFile(stateDir, id));

// No-replace publication arbitrates concurrent polls, including a local offer with no remote pin.
// Keep this index separate from the offer files consumed by the Desk launcher.
export function bindScheduleOccurrence(stateDir, wake) {
  const id = scheduleId(wake);
  const { occurrence } = wake;
  if (!stateDir || !id || !occurrence) throw new Error('the schedule needs a state directory, an occurrence and a callback matching its receipt UUID');
  const file = scheduleFile(stateDir, id);
  if (!scheduleBound(stateDir, id)) {
    updateRecord(stateDir, occurrence, (slot) => {
      if (slot?.scheduleRetirement) throw new Error('this occurrence was set aside without a receipt');
      try { reserveFile(file, { id, occurrence }); } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    });
  }
  const matches = () => {
    try { if (!fs.lstatSync(file).isFile()) return false; } catch { return false; }
    const saved = readJson(file, null);
    return saved?.id === id && saved.occurrence === occurrence;
  };
  if (!matches()) throw new Error('the schedule receipt belongs to a different occurrence or its binding is unreadable');
  return matches;
}

// The far side of a remote wake: `shepherd deliver-wake`. input: { session_id, message, delivery_mode, occurrence, wake_id,
// payload_digest }. check: read only. Returns { contract, state, session_id, occurrence, wake_id, payload_digest, dispatched?, error? }
// with state present | absent (check, no evidence here) | uncertain | mismatch | refused (this call sent nothing).
export async function deliverWake(d, input, { check = false, landWaitMs = LAND_WAIT_MS } = {}) {
  const v = isRecord(input) ? input : {};
  const echo = {
    contract: REMOTE_CONTRACT,
    session_id: typeof v.session_id === 'string' ? v.session_id : null,
    occurrence: typeof v.occurrence === 'string' ? v.occurrence : null,
    wake_id: typeof v.wake_id === 'string' ? v.wake_id : null,
    payload_digest: typeof v.payload_digest === 'string' ? v.payload_digest : null,
  };
  const answer = (state, extra = {}) => ({ ...echo, state, ...extra });
  const refuse = (error) => answer('refused', { error });
  if (!FULL_ID.test(echo.session_id ?? '')) return refuse('session_id must be a full lower-case Copilot session id');
  if (typeof v.message !== 'string' || !v.message.trim()) return refuse('the message is empty');
  if (v.delivery_mode !== 'immediate' && v.delivery_mode !== 'enqueue') return refuse('delivery_mode must be immediate or enqueue');
  if (!OCCURRENCE.test(echo.occurrence ?? '')) return refuse('occurrence must be the schedule\'s occurrence id');
  if (echo.payload_digest !== payloadDigest(v.message)) return refuse('payload_digest is not the sha256 of the message');
  if (echo.wake_id !== wakeId(echo.occurrence, echo.session_id, echo.payload_digest)) return refuse('wake_id does not belong to this occurrence, session and payload');
  const id = echo.wake_id;
  const look = () => findWake(d.historyPath(echo.session_id), id, echo.payload_digest);
  const MISMATCH = 'the session\'s log has this wake id with a different payload';
  let seen;
  try { seen = look(); } catch (e) { return answer('uncertain', { error: `could not read the session's log (${e.code ?? e.message})` }); }
  if (seen === 'present') return answer('present');
  if (seen === 'mismatch') return answer('mismatch', { error: MISMATCH });
  const journal = path.join(deliveriesDir(d.state), `${id}.json`);
  // The journal stays through every answer from here, so a refusal now never denies the earlier send.
  const earlier = (why = 'it goes again 5 minutes after the last send') => answer('uncertain', { journal: readJson(journal, null), error: `it was dispatched before but is not in the session's log; ${why}` });
  const sentAt = fs.statSync(journal, { throwIfNoEntry: false })?.mtimeMs;
  if (sentAt !== undefined && (check || d.now() - sentAt < RESEND_MS)) return earlier();
  if (check) return answer('absent');
  const blocked = sentAt === undefined ? refuse : (why) => earlier(`not sent again: ${why}`);
  let listed;
  try { listed = await rows(d); } catch (e) { return blocked(`could not list the app's sessions (${e.problem ?? e.message})`); }
  const row = listed.find((r) => r.id === echo.session_id);
  if (!row) return blocked(`${echo.session_id} is not a live session in this app; a wake is never redirected`);
  const stopped = stoppedReason(d, row);
  if (stopped) return blocked(`session "${row.name}" (${short(row.id)}) ${stopped}`);
  if (sentAt !== undefined) {
    // A long turn can keep the first copy queued. An app that can't answer doesn't stop a second one.
    const { items } = await sessionActivity(d, echo.session_id, QUEUE_WAIT_MS);
    if (items?.some((item) => String(item.text ?? item.display_text).includes(markerLine(id)))) return earlier('the app still has it queued');
  }
  try {
    (sentAt === undefined ? reserveFile : writeJson)(journal, { at: new Date(d.now()).toISOString(), session_id: echo.session_id, occurrence: echo.occurrence, wake_id: id, payload_digest: echo.payload_digest, phase: 'dispatching' });
  } catch (e) {
    if (e.code === 'EEXIST') return earlier();
    return refuse(`could not write the delivery journal (${e.code ?? e.message})`);
  }
  const sent = await sendOnce(d, echo.session_id, markedText(v.message, id), SEND_WAIT_MS, v.delivery_mode).catch((e) => ({ ok: false, reply: 'no reply', error: e.message }));
  if (sent.reply === 'model_fallback_failed') {
    if (sentAt !== undefined) return earlier(`not sent again: ${sent.error}`);
    fs.rmSync(journal, { force: true });
    return refuse(sent.error);
  }
  writeJson(journal, { ...readJson(journal, {}), phase: 'answered', reply: sent.reply, ...(sent.error ? { error: sent.error } : {}), answeredAt: new Date(d.now()).toISOString() });
  for (const until = d.now() + landWaitMs; ;) {
    try { seen = look(); } catch { seen = 'absent'; }
    if (seen === 'present') return answer('present', { dispatched: true });
    if (seen === 'mismatch') return answer('mismatch', { dispatched: true, error: MISMATCH });
    if (d.now() >= until) break;
    await d.sleep(250);
  }
  const why = sent.ok ? `the app took it (${sent.reply}) but it is not in the session's log yet` : `the app did not confirm it (${sent.error ?? sent.reply})`;
  return answer('uncertain', { dispatched: true, error: `${why}; if it doesn't arrive, it goes again in 5 minutes` });
}

// The shell line ssh runs on the far Mac: its Shepherd with its node, and fixed arguments only (everything else is on stdin).
export function remoteCommand(host = {}, { check = false } = {}) {
  const fixed = ['deliver-wake', '--input', '-', '--json', '--why', WAKE_WHY, ...(check ? ['--check'] : [])].map(shQuote).join(' ');
  const at = (p) => (p.startsWith('~/') ? `"$HOME"/${shQuote(p.slice(2))}` : shQuote(p));
  const bin = host.shepherd ? at(host.shepherd) : `"$HOME"/${shQuote(REMOTE_SHEPHERD)}`;
  if (host.node) return `exec ${at(host.node)} ${bin} ${fixed}`;
  return `for n in ${REMOTE_NODES.map(shQuote).join(' ')} node; do if command -v "$n" >/dev/null 2>&1; then exec "$n" ${bin} ${fixed}; fi; done; echo 'shepherd: no node on this Mac' >&2; exit 127`;
}

export const sshArgs = (alias, host, opts) => ['-o', 'BatchMode=yes', '-o', `ConnectTimeout=${SSH_CONNECT_SECONDS}`, alias, remoteCommand(host, opts)];

// Contract 1 already binds this key to the marker, journal and reply. Older pins used the bare occurrence.
export function wireOccurrence(record) {
  if (!record.offerId) return record.occurrence;
  const { occurrence, runner, offerId, generation, manifest, session, host, delivery, done } = record;
  return `offer:${payloadDigest(JSON.stringify([occurrence, runner, offerId, generation, manifest, session, host, delivery, done]))}`;
}

// Runs the far side for a record. ssh is an argv prefix (['ssh'] by default; the tests give a stub).
export function callRemote(ssh, record, hosts, { check = false, timeoutMs = REMOTE_TIMEOUT_MS } = {}) {
  const input = JSON.stringify({ session_id: record.session, message: record.message, delivery_mode: record.delivery, occurrence: wireOccurrence(record), wake_id: record.wakeId, payload_digest: record.digest });
  const [program, ...pre] = ssh;
  return new Promise((resolve) => {
    execFileGroup(program, [...pre, ...sshArgs(record.host, hosts?.[record.host] ?? {}, { check })], { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 1 << 20, env: process.env, input }, (error, stdout, stderr) => {
      resolve({ code: error ? error.code ?? null : 0, killed: Boolean(error?.killed), signal: error?.signal ?? null, stdout: String(stdout), stderr: String(stderr), error: error ? error.message : null });
    });
  });
}

// Both success and refusal require this contract and an exact match on session, occurrence, id and digest.
export function judgeRemote(ran, record, { check = false } = {}) {
  const lastJson = String(ran.stdout).trim().split('\n').reverse().find((l) => l.trim().startsWith('{'));
  let r = null;
  try { r = lastJson ? JSON.parse(lastJson) : null; } catch { r = null; }
  const stderr = firstLine(ran.stderr);
  const transportError = () => {
    if (ran.code === 255) return { state: 'unreachable', reason: `ssh could not reach ${record.host}${stderr ? `: ${stderr}` : ''}` };
    if (ran.killed) return { state: 'uncertain', reason: `ssh to ${record.host} timed out; the far side may have sent it` };
    if (ran.signal) return { state: 'uncertain', reason: `ssh to ${record.host} was cut off (${ran.signal}); the far side may have sent it` };
    if (ran.code === 127) return { state: 'unreadable', reason: `${record.host} has no node or Shepherd where expected${stderr ? `: ${stderr}` : ''}` };
    return { state: 'unreadable', reason: `${record.host} did not answer with deliver-wake's JSON${stderr ? `: ${stderr}` : ''}` };
  };
  if (!isRecord(r) || ran.killed || ran.signal || ran.code === 255) return transportError();
  if (r.contract !== REMOTE_CONTRACT) return { state: 'unreadable', reason: `Shepherd on ${record.host} has no deliver-wake (contract ${REMOTE_CONTRACT})${r.error ? `: ${firstLine(r.error)}` : ''}; deploy this Shepherd there` };
  const mismatched = [['session_id', record.session], ['occurrence', wireOccurrence(record)], ['wake_id', record.wakeId], ['payload_digest', record.digest]].filter(([k, want]) => r[k] !== want).map(([k]) => k);
  if (mismatched.length) return { state: 'unreadable', reason: `${record.host} answered for a different wake (${mismatched.join(', ')} differ)` };
  // The far side includes journal only when the file exists, even if it could not read it (null).
  const dispatched = r.dispatched === true || Object.hasOwn(r, 'journal');
  const states = ['present', 'absent', 'uncertain', 'mismatch', 'refused'];
  if (!states.includes(r.state)) return { state: 'unreadable', dispatched, reason: `${record.host} answered an unknown state` };
  if (r.state === 'refused') {
    if (dispatched || (r.dispatched !== undefined && r.dispatched !== false)) {
      return { state: 'uncertain', dispatched, reason: `${record.host} reported a refusal but did not rule out dispatch` };
    }
    if (ran.code !== 0 && ran.code !== 1) return transportError();
  }
  // A failed command cannot prove arrival, but its matching reply can still contradict it.
  if (r.state === 'present' && (scheduleReceipt(record) || oldSchedule(record)) &&
      (r.error || r.ok === false || Object.hasOwn(r, 'journal') ||
       (r.dispatched !== undefined && r.dispatched !== false && (check || r.dispatched !== true)))) {
    return { state: 'uncertain', dispatched, conflicting: true, reason: `${record.host} gave conflicting evidence for the original schedule` };
  }
  if (r.state === 'present' && ran.code !== 0) return transportError();
  return { state: r.state, reason: r.error ? firstLine(r.error) : null, dispatched };
}

const recordFile = (stateDir, occurrence) => path.join(remoteWakesDir(stateDir), `${createHash('sha256').update(occurrence).digest('hex').slice(0, 32)}.json`);

// An old pin can prove arrival, but never which callback it originally carried.
export function readRecord(stateDir, occurrence) {
  const file = recordFile(stateDir, occurrence);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return null;
    return { unreadable: `could not read ${file} (${e.code})` };
  }
  try {
    const rec = JSON.parse(text);
    if (!isRecord(rec) || rec.occurrence !== occurrence) throw new Error('wrong occurrence');
    const slot = rec.version === 2 ? rec.scheduleGuard ?? rec : { version: 2, occurrence, owner: rec.runner, pin: rec, held: [] };
    if (!slot.owner || !Array.isArray(slot.held) || (!slot.pin && slot.pin !== null) ||
        (slot.highest !== undefined && !Number.isSafeInteger(slot.highest))) throw new Error('incomplete');
    if (rec.scheduleGuard !== undefined || slot.scheduleRetirement !== undefined) {
      if (rec.version !== 2 || Object.keys(rec).length !== 3 || slot !== rec.scheduleGuard || slot.occurrence !== occurrence ||
          !slot.scheduleRetirement || !legacyLanding(slot, slot.pin?.offerId)) throw new Error('invalid retirement');
    }
    for (const offer of [...(slot.pin ? [slot.pin] : []), ...slot.held, ...(slot.scheduleRetirement?.retired ?? [])]) {
      if (offer.occurrence !== occurrence || offer.runner !== slot.owner || typeof offer.message !== 'string' ||
          offer.digest !== payloadDigest(offer.message) || offer.wakeId !== wakeId(wireOccurrence(offer), offer.session, offer.digest) ||
          (offer === slot.pin && (!FULL_ID.test(offer.session) || (!(offer.offerId && offer.host === null) && !HOST.test(offer.host ?? '')))) ||
          (offer.offerId && (!isRecord(offer.manifest) || !Number.isSafeInteger(offer.generation) ||
            (offer.manifest.generation !== undefined && !(offer.generation <= slot.highest))))) throw new Error('invalid pin');
    }
    return slot;
  } catch {
    return { unreadable: `${file} is damaged; it pins what was sent for this occurrence, so the wake is held. Move it aside only after checking the far session` };
  }
}

// Older v2 inventory readers enumerate only pin and held. An envelope with neither and no owner gives
// those readers nothing to check, and their occurrence writer refuses it before changing any observation.
export const saveRecord = (stateDir, rec) => writeJson(recordFile(stateDir, rec.occurrence),
  rec.scheduleRetirement ? { version: 2, occurrence: rec.occurrence, scheduleGuard: rec } : rec, { strict: true });

// Only the read/modify/write is exclusive. Never wait for SSH or a wake callback under this lock.
export function updateRecord(stateDir, occurrence, change, { retiring = false, existing = false } = {}) {
  const file = recordFile(stateDir, occurrence);
  const lock = `${file}.lock`;
  if (!retiring && !existing) fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const marker = retiring && ownedLock(lock, 'retire');
  if (!retiring) fs.mkdirSync(lock, { mode: 0o700 });
  try {
    if ((retiring || existing) && !fs.lstatSync(file).isFile()) throw new Error('the original occurrence is not a regular file');
    const current = readRecord(stateDir, occurrence);
    if (current?.unreadable) throw new Error(current.unreadable);
    const next = change(current);
    if (next === null) fs.unlinkSync(file);
    else if (next) saveRecord(stateDir, next);
    return next;
  } finally {
    if (marker) fs.unlinkSync(marker);
    fs.rmdirSync(lock);
  }
}

// Status is read-only. An old acknowledgement still guards against a second send for the same occurrence.
export function readRecords(stateDir, _now, retirements = null) {
  const dir = remoteWakesDir(stateDir);
  let names;
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { return []; }
  const out = [];
  for (const name of names) {
    const rec = readJson(path.join(dir, name), null);
    if (!isRecord(rec) || !rec.occurrence) continue;
    if (rec.version !== 2) out.push(rec);
    else {
      if (rec.scheduleGuard !== undefined && typeof rec.occurrence === 'string') {
        const slot = readRecord(stateDir, rec.occurrence);
        if (slot?.scheduleRetirement && path.basename(recordFile(stateDir, rec.occurrence)) === name) {
          const { phase, offerId, reason, at, nextAt } = slot.scheduleRetirement;
          retirements?.push({ occurrence: rec.occurrence, offerId, name: slot.pin.name, phase, reason, landedAt: slot.pin.landedAt, at, nextAt,
            ...(phase === 'prepared' ? { retry: retirementRetry(slot.pin) } : {}) });
          continue;
        }
        retirements?.push({ occurrence: rec.occurrence, phase: 'unreadable' });
      }
      if (rec.pin) out.push(rec.pin);
      if (Array.isArray(rec.held)) out.push(...rec.held);
    }
  }
  return out.filter(isRecord).sort((a, b) => String(a.firstAt).localeCompare(String(b.firstAt)));
}

// Only validated schedule paths and identifiers belong in the retry command. Never print or run the callback.
function retirementRetry({ done, occurrence, offerId }) {
  const launcher = path.resolve(path.dirname(done[1]), '../../../../../../run.mjs');
  const opts = done.at(-1) === '--json' ? done.slice(0, -1) : done;
  return `node ${shQuote(launcher)} schedule retire --occurrence ${occurrence} --offer ${offerId}` +
    (opts[4] === '--config' ? ` --config ${shQuote(opts[5])}` : '') +
    (opts.at(-2) === '--state' ? ` --state ${shQuote(opts.at(-1))}` : '');
}

// Include the acknowledged original only while there is an unresolved copy to compare with it.
export function remoteStatus(records, details) {
  if (!details) return records.filter((r) => r.phase !== 'acked').map(({ manifest, ...record }) => record);
  const open = new Set(records.filter((r) => r.phase !== 'acked').map((r) => r.occurrence));
  return records.filter((r) => open.has(r.occurrence)).map((offer) =>
    offer.phase !== 'acked' && oldSchedule(offer) && !offer.conflictingLanding ? { ...offer, lastError: OLD_SCHEDULE } : offer);
}

const ago = (iso, now) => {
  const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 60000));
  return minutes < 1 ? 'just now' : minutes < 90 ? `${minutes}m ago` : `${Math.round(minutes / 60)}h ago`;
};

// One `shepherd wakes` line per unacknowledged offer.
export function remoteWakeLines(records, now) {
  return records.filter((r) => r.phase !== 'acked').map((r) => {
    const what = `remote wake ${r.name ?? '(unnamed)'} [${r.runner}] occurrence ${short(r.occurrence)} -> ${short(r.session)}${r.host ? ` on ${r.host}` : ''}`;
    if (oldSchedule(r)) {
      if (r.conflictingLanding) return `${what}: conflicting landing evidence; do not resend or retire it`;
      const phase = r.blocked ? 'held, not sent' : r.phase === 'landed' ? 'landed, receipt held' : 'receipt held';
      return `${what}: ${phase} (${OLD_SCHEDULE}); do not resend it`;
    }
    if (r.blocked) return `${what}: offer ${short(r.offerId)} held, not sent (${r.lastError}); check the original destination before retrying`;
    if (r.host === null) return `${what}: local replacement held${r.lastError ? ` (${r.lastError})` : ''}; check shepherd messages ${r.session}, but not finding it there does not make sending again safe`;
    const phase = r.phase === 'landed' ? 'landed, receipt held' : `held since ${ago(r.firstAt, now)}`;
    const next = r.phase === 'landed'
      ? 'compare the original offer and any held copies with shepherd wakes status --json'
      : `nothing is acked until ${r.host} shows it in that session's log; on ${r.host}, shepherd messages ${r.session} shows that session`;
    return `${what}: ${phase}${r.lastError ? ` (${r.lastError})` : ''}; ${next}`;
  });
}
