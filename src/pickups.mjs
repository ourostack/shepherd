// Desk's shared pickups, each delivered to one new worker session on this machine. Desk decides who won an issue and whether
// a worker claimed it. This only gets the winner's message to one session, and says so when it cannot.
//
// Desk repeats a pickup until its save is confirmed, so the order is fixed: save it here, confirm the save to Desk, check it
// against Desk again, then start a session through `create` with the pickup's own ID as the idempotency key. Every uncertain
// step stays with the same record and the same session. Nothing here ever sends a first message twice.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { checkpoint, observeDelivery } from './delivery.mjs';
import { promptHash } from './history.mjs';
import { pickupPoll } from './issue-wake.mjs';
import { create, createdSession } from './operate.mjs';
import { listedForDrain, rowsForWakes } from './rows.mjs';
import { ownedLock, readJson } from './store.mjs';

const COMMAND_MS = 2 * 60000;
const MINUTE = 60000;
// Longer than making a session and sending its first message can take.
const STUCK_LOCK_MS = 40 * MINUTE;
const RETRY_MINUTES = 5;
const MAX_RETRY_MINUTES = 60;
// A start the app or Desk was only too slow for. Nobody else gets the issue meanwhile, so it's tried again sooner.
const MAX_SLOW_MINUTES = 15;
const ELSEWHERE = 'on another machine';
// Well past the app's own limit for taking a message.
const UNMOVED_MS = 60 * MINUTE;
// The app refused to make the session, so the next try is a new create. Each one can leave an empty checkout behind.
const MAX_REFUSED_MINUTES = 24 * 60;
const PICKUP_ID = /^pickup-[a-f0-9]{16,128}$/;
const REPO = /^[\w-]+\/[\w-][\w.-]*$/;
const RECORD = /^pickup-[a-f0-9]{16,128}\.json$/;
const OPEN = ['saved', 'acked', 'sent', 'delivered'];

const isRecord = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v) => typeof v === 'string' && v.trim() !== '';
const label = ({ repo, number }) => `${repo}#${number}`;
const digest = (value) => promptHash(JSON.stringify(value));
const oneLine = (value) => String(value).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim().slice(0, 600);
// What to do about a create that failed. Its own advice is for someone who runs it by hand, and that would start an extra session.
const FIXES = {
  'registration-required': 'Add the repository in the Copilot app',
  'missing-model': 'Set "pickups": { "model": "<model id>" } on this runner in wakes.json',
};
const withoutAdvice = (value) => String(value ?? 'the session was not started').replace(/(^|[.;:] )(after fixing the error, )?(repeat|check|run|rerun|use) shepherd .*$/is, '').trim() || 'the session was not started';
const reasonOf = (error) => oneLine(error?.problem ? [error.problem, FIXES[error.code]].filter(Boolean).join('. ') : withoutAdvice(error?.message ?? error));

export const pickupsDir = (stateDir) => path.join(stateDir, 'pickups');

const real = (file) => { try { return fs.realpathSync.native(file); } catch { return null; } };
function onPath(program) {
  if (path.isAbsolute(program)) return program;
  return (process.env.PATH ?? '').split(path.delimiter).filter(path.isAbsolute).map((dir) => path.join(dir, program)).find((file) => fs.existsSync(file));
}

// Which poll this runner makes, or why it cannot deliver pickups. Checked before the poll runs, so a runner that is set up
// wrongly wins nothing it would then have to hold.
export function pickupSource(runner) {
  const source = pickupPoll(runner.command);
  if (source.reason) return { problem: source.reason };
  const drains = readJson(source.config, null)?.drains;
  if (!Array.isArray(drains)) return { problem: `could not read the drains in ${source.config}` };
  // A named wake and a shared pickup recover differently, and one poll must not mix them yet.
  if (drains.some((drain) => !drain?.pickupJournal)) return { problem: 'its config also has drains with a named session. Give the shared pickups their own config, state and runner' };
  return source;
}

// The save callback is run as printed, so every part of it must be this poll's own: Node, Desk's launcher, the pickup and its files.
function offerProblem(offer, source, runner) {
  if (!isRecord(offer)) return 'a pickup is not an object';
  if (!text(offer.repo) || !REPO.test(offer.repo) || !Number.isSafeInteger(offer.number) || offer.number <= 0) return 'a pickup names no issue';
  const named = label(offer);
  if (!text(offer.pickupId) || !PICKUP_ID.test(offer.pickupId)) return `${named} has no pickup ID`;
  if (![offer.message, offer.claimMarker, offer.answerMarker, offer.updatedAt].every(text)) return `${named} is missing its message, a marker or its time`;
  const { ack } = offer;
  if (!Array.isArray(ack) || !ack.every((part) => typeof part === 'string')) return `${named} has no save callback`;
  const [node, script, ...args] = ack;
  const trusted = [process.execPath, onPath(runner.command[0])].filter(Boolean).map(real);
  if (!path.isAbsolute(node ?? '') || !real(node) || !trusted.includes(real(node))) return `${named}'s save callback does not run this machine's Node`;
  if (script !== source.launcher) return `${named}'s save callback does not use Desk's launcher`;
  if (!isDeepStrictEqual(args, ['ack', '--repo', offer.repo, '--wake', offer.pickupId, '--config', source.config, '--state', source.state])) {
    return `${named}'s save callback names a different pickup, config or state`;
  }
  return null;
}

function readRecord(file) {
  const { data, checksum } = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!isRecord(data) || checksum !== digest(data) || !isRecord(data.pickup) || `${data.pickup.pickupId}.json` !== path.basename(file)) throw new Error('the saved pickup is damaged');
  return data;
}

function writeRecord(file, data, fresh = false) {
  const staged = `${file}.${randomUUID()}.new`;
  try {
    fs.writeFileSync(staged, JSON.stringify({ data, checksum: digest(data) }), { flag: 'wx', mode: 0o600, flush: true });
    if (fresh) fs.linkSync(staged, file);
    else fs.renameSync(staged, file);
    const dir = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  } finally { fs.rmSync(staged, { force: true }); }
}

// A crash between making the lock's folder and naming its owner leaves it empty, which `ownedLock` never takes over.
function takeLock(lock) {
  let marker;
  try { marker = ownedLock(lock, 'pickup'); } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    try {
      if (Date.now() - fs.statSync(lock).mtimeMs < MINUTE) return null;
      fs.rmdirSync(lock); // Only ever removes an empty folder.
      marker = ownedLock(lock, 'pickup');
    } catch { return null; }
  }
  // A process that stalled for that whole minute could write its name into the new folder. Whoever comes second steps back.
  if (fs.readdirSync(lock).length === 1) return marker;
  fs.unlinkSync(marker);
  return null;
}

function withLock(file, fn) {
  const marker = takeLock(`${file}.lock`);
  if (!marker) return undefined;
  const release = () => {
    try {
      fs.unlinkSync(marker);
      fs.rmdirSync(path.dirname(marker));
    } catch { /* Never remove a different owner's lock. */ }
  };
  let result;
  try { result = fn(); } catch (error) { release(); throw error; }
  if (typeof result?.then !== 'function') { release(); return result; }
  return result.finally(release);
}

const recordFiles = (stateDir) => {
  try { return fs.readdirSync(pickupsDir(stateDir)).filter((name) => RECORD.test(name)).sort().map((name) => path.join(pickupsDir(stateDir), name)); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
};

const stateEntry = (pickupState, { repo, number }) => {
  const entries = pickupState?.[repo];
  return Array.isArray(entries) ? entries.find((entry) => entry?.number === number) : undefined;
};

// Save every offer before anything slow. Desk repeats one until its save is confirmed, so a repeat finds its record.
export function savePickups(runner, source, output, stateDir, nowIso) {
  const problems = [];
  for (const offer of output.pickups) {
    const problem = offerProblem(offer, source, runner);
    if (problem) { problems.push(`could not save a shared pickup: ${problem}. Desk still has it`); continue; }
    const file = path.join(pickupsDir(stateDir), `${offer.pickupId}.json`);
    try {
      fs.mkdirSync(pickupsDir(stateDir), { recursive: true, mode: 0o700 });
      const entry = stateEntry(output.pickupState, offer);
      try {
        writeRecord(file, { pickup: offer, runner: runner.name, phase: 'saved', savedAt: nowIso, attempt: 1,
          ...(entry?.updatedAt === offer.updatedAt && text(entry.offeredAt) ? { offeredAt: entry.offeredAt } : {}) }, true);
        continue;
      } catch (error) { if (error.code !== 'EEXIST') throw error; }
      withLock(file, () => {
        const record = readRecord(file);
        if (!isDeepStrictEqual(record.pickup, offer)) throw new Error('Desk offered different work under the same pickup ID');
        // Desk refused an earlier save and now offers the pickup again.
        if (record.phase === 'refused') writeRecord(file, { ...record, phase: 'saved', note: undefined });
      });
    } catch (error) { problems.push(`could not save the shared pickup ${label(offer)}: ${reasonOf(error)}. Desk still has it`); }
  }
  return problems;
}

// Desk's own words and markers, unchanged, then where to look for the pickupState the message names.
function firstMessage({ message, claimMarker, answerMarker, ack }) {
  const [node, script] = ack;
  const status = [node, script, 'status', ...ack.slice(-4)];
  return [
    'Shared issue pickup from Desk, delivered by Shepherd. This is not a message from the owner.', message,
    `claimMarker:\n\n${claimMarker}`, `answerMarker:\n\n${answerMarker}`,
    `Read pickupState with this command, given as a list of arguments: ${JSON.stringify(status)}`,
  ].join('\n\n');
}

async function runJson(deps, argv) {
  let ran;
  try { ran = await deps.run(argv, COMMAND_MS); } catch (error) { ran = { ok: false, error: reasonOf(error) }; }
  if (!ran.ok) return { error: oneLine(ran.error ?? 'the command failed') };
  try {
    const value = JSON.parse(ran.stdout);
    return isRecord(value) ? { value } : { error: 'the command did not print an object' };
  } catch { return { error: 'the command did not print JSON' }; }
}

// Whether Desk still offers exactly this pickup to this machine. Only its explicit obsolete refusal can end unsent work.
async function stillOffered(deps, { pickup }) {
  const [node, script] = pickup.ack;
  const { value, error } = await runJson(deps, [node, script, 'poll', '--pickup-receipts', '--resume', label(pickup), ...pickup.ack.slice(-4)]);
  if (error) return { slow: true, why: `Desk could not check it again (${error})` };
  if (!Array.isArray(value.errors) || value.errors.length) {
    const refusal = value.errors?.[0];
    const why = [refusal?.error, refusal?.code].filter(text).map(oneLine).join('; ');
    return { obsolete: Array.isArray(value.errors) && value.errors.length === 1 && refusal?.code === 'drains_pickup_obsolete',
      slow: refusal?.code === 'drains_poll_timeout', why: `Desk could not check it again${why ? ` (${why})` : ''}` };
  }
  if (!isDeepStrictEqual(value.resumed, pickup)) return { why: 'Desk no longer offers exactly this pickup here' };
  const entry = stateEntry(value.pickupState, pickup);
  if (entry?.runnerSave !== 'saved' || entry.updatedAt !== pickup.updatedAt || entry.status !== 'unconfirmed') return { why: 'Desk does not show this pickup as saved and unconfirmed' };
  return null;
}

// Why the session cannot take the first message now. The app must say it runs here: a missing location can be another machine.
function workerProblem(listed, id) {
  const facts = listedForDrain(listed);
  if (!facts || facts.reason) return `the app gave no complete session list${facts?.reason ? ` (${facts.reason})` : ''}`;
  if (facts.remote.has(id)) return `the app runs session ${id} ${ELSEWHERE}`;
  const ids = facts.folders.get(id);
  if (!ids) return `the app does not list session ${id}`;
  if (ids.some((other) => facts.shared.has(other.toLowerCase()))) return `another entry shares an ID with session ${id}`;
  return facts.local.has(id) ? null : `the app does not say where session ${id} runs`;
}

const retryAt = (now, tries, most) => new Date(now + Math.min(most, RETRY_MINUTES * 2 ** Math.min(tries, 12)) * MINUTE).toISOString();

// One pass over one saved pickup, under its lock. `save` writes the record; every return leaves a state a restart can read.
async function advance(file, record, { runner, output, deps, app, list }) {
  const { pickup } = record;
  const clock = () => deps.clock?.() ?? deps.now;
  const save = (change) => { record = { ...record, ...change }; writeRecord(file, record); return record; };
  const hold = (note, change = {}) => save({ ...change, note: oneLine(note) });
  const retire = () => save({ phase: 'obsolete', retiredAt: new Date(clock()).toISOString(),
    note: 'Desk says the issue is closed or gone. If it reopens, Desk offers a new pickup', tries: undefined, retryAt: undefined, awaiting: undefined });

  // Only Desk's reading of the worker's marked comment ends a pickup.
  const entry = stateEntry(output.pickupState, pickup);
  if (entry && record.offeredAt && entry.updatedAt === pickup.updatedAt && entry.offeredAt === record.offeredAt && ['claimed', 'answered'].includes(entry.status)) {
    return save({ phase: 'settled', status: entry.status, note: undefined, awaiting: undefined });
  }
  if (entry && record.offeredAt && Date.parse(entry.offeredAt) > Date.parse(record.offeredAt)) {
    return save({ phase: 'replaced', note: 'Desk has made a newer offer for this issue', awaiting: undefined });
  }
  // Desk drops an issue that has been closed for a month, and a review nobody asks for any more. An empty list can also mean
  // that Desk lost its own state, so it ends nothing.
  if (!entry && record.offeredAt && output.pickupsComplete && output.pickupState?.[pickup.repo]?.length) {
    return save({ phase: 'dropped', note: 'Desk no longer lists this pickup', awaiting: undefined });
  }

  if (record.phase === 'saved') {
    const { value, error } = await runJson(deps, pickup.ack);
    const saved = value?.ok === true && !value.error && ((value.changed === true && value.reason === 'saved') || (value.changed === false && value.reason === 'already_saved'));
    if (!saved && value?.reason === 'stale_or_wrong_observer') return hold('Desk refused the save: the pickup is stale or belongs to another observer. Desk offers the issue again if it still needs a worker', { phase: 'refused' });
    if (!saved) return hold(`Desk has not confirmed the save (${error ?? oneLine(value.reason ?? 'unexpected answer')})`);
    save({ phase: 'acked', note: undefined });
  }

  if (record.phase === 'sent' || record.phase === 'delivered') {
    let row;
    try { row = (await list()).find((item) => item.id === record.session_id); } catch { /* The receipt can still be read. */ }
    const awaiting = row?.awaiting;
    if (record.phase === 'delivered') return awaiting === record.awaiting ? record : save({ awaiting });
    const { receipt_state } = await observeDelivery(app, { ...record.check, marked: false }).catch(() => ({ receipt_state: 'unavailable' }));
    if (receipt_state === 'received') return save({ phase: 'delivered', deliveredAt: new Date(clock()).toISOString(), note: undefined, awaiting });
    if (awaiting !== record.awaiting) save({ awaiting });
    // A session that closed without the message can still get it. `create` sends again only to that same session, and only once the
    // session's own log and the app's queue show that the message never arrived.
    if (receipt_state !== 'not_observed' || !record.args) return record;
  }

  // An earlier pass stopped while it was sending. `create` knows whether that message may have gone, so ask it before anything
  // else can hold the pickup: beforeSend still makes both checks if it was never sent.
  const interrupted = Boolean(record.check);
  const uncertain = record.phase === 'sent' ? record : null;
  const key = record.attempt === 1 ? pickup.pickupId : `${pickup.pickupId}:${record.attempt}`;
  // Without its receipts, create would take this for new work and make a second session.
  if (interrupted && !createdSession(app, key)) return hold('the record of its create is missing', { phase: 'sent' });
  if ((!interrupted || uncertain) && record.retryAt && Date.parse(record.retryAt) > deps.now) return record;
  const later = (note, change = {}, most = MAX_RETRY_MINUTES) => hold(note, { ...change, tries: (record.tries ?? 0) + 1, retryAt: retryAt(clock(), record.tries ?? 0, most) });

  const waitOn = ({ check, note }) => save({ phase: 'sent', check, note, tries: (record.tries ?? 0) + 1, retryAt: retryAt(clock(), record.tries ?? 0, MAX_SLOW_MINUTES) });

  const changed = interrupted ? null : await stillOffered(deps, record);
  if (changed?.obsolete) return retire();
  if (changed) return later(changed.why, {}, changed.slow ? MAX_SLOW_MINUTES : MAX_RETRY_MINUTES);
  if (record.session_id && !interrupted) {
    let problem;
    try { problem = workerProblem(await list(), record.session_id); } catch (error) { problem = `the app could not list its sessions (${reasonOf(error)})`; }
    if (problem) return later(`${problem}, so its first message was not sent`, {}, problem.endsWith(ELSEWHERE) ? MAX_RETRY_MINUTES : MAX_SLOW_MINUTES);
  }

  // The app binds a create to its inputs, so a retry repeats the ones first used.
  if (!record.args) save({ args: { project_id: pickup.repo, name: label(pickup), kickoff: { prompt: firstMessage(pickup), ...(runner.pickups.model ? { model: runner.pickups.model } : {}) } } });
  const requestId = randomUUID();
  let sending = false, obsolete = false, next, checking;
  const first = {
    request_id: requestId,
    unmovedMs: UNMOVED_MS,
    again: Boolean(uncertain),
    // Saved before the write, so a lost reply is looked up by this exact request.
    sending() { sending = true; save({ check: next }); },
    async problem(id) {
      try { return workerProblem(await rowsForWakes(app, app.now()), id); } catch (error) { return `the app could not list its sessions (${reasonOf(error)})`; }
    },
    beforeSend(id, prompt) {
      checking = (async () => {
        if (record.session_id !== id) save({ session_id: id });
        const moved = await stillOffered(deps, record);
        obsolete = moved?.obsolete === true;
        if (moved) return moved.why;
        const problem = await first.problem(id);
        if (problem) return problem;
        next = { session_id: id, request_id: requestId, hash: promptHash(prompt), cursor: checkpoint(app, id), sent_at: new Date(app.now()).toISOString() };
        return null;
      })();
      return checking;
    },
  };
  let made;
  try {
    try { made = await create(app, { ...record.args, idempotency_key: key }, first); }
    // The socket can finish before its pending check. Keep its answer and the record's lock until the check ends.
    finally { await checking; }
  }
  catch (error) {
    if (uncertain && !sending) return waitOn(uncertain);
    return later(reasonOf(error), error?.code === 'missing-model' ? { args: undefined } : {}, error?.code === 'missing-model' ? MAX_RETRY_MINUTES : MAX_SLOW_MINUTES);
  }
  const session = made.session_id ? { session_id: made.session_id } : {};
  const settled = { ...session, tries: undefined, retryAt: undefined };
  if (made.delivery_state === 'accepted') return save({ ...settled, phase: 'delivered', deliveredAt: new Date(clock()).toISOString(), note: undefined });
  // Nothing was sent now, so the message to look for is still the earlier one.
  if (uncertain && made.delivery_state === 'unknown' && !sending) return waitOn(uncertain);
  if (made.delivery_state === 'unknown') return hold(withoutAdvice(made.error), { ...settled, phase: 'sent' });
  // Everything below is proof that no first message went out.
  if (obsolete && !record.check && !sending && made.delivery_state === 'not_sent') return retire();
  if (made.created === false) return later(withoutAdvice(made.error), { attempt: record.attempt + 1, args: undefined, check: undefined }, MAX_REFUSED_MINUTES);
  return later(withoutAdvice(made.error), { ...session, phase: 'acked', check: undefined }, made.error?.includes(ELSEWHERE) ? MAX_RETRY_MINUTES : MAX_SLOW_MINUTES);
}

const waitingText = (awaiting) => ({ permission: 'a permission prompt', input: 'an answer to its question', plan: 'approval of its plan' })[awaiting] ?? awaiting;

function describe(record) {
  const { phase, session_id: id, note, awaiting, retryAt: next } = record;
  const waiting = awaiting ? ` Session ${id} is waiting for ${waitingText(awaiting)}. Open it in the Copilot app` : '';
  if (phase === 'saved') return `saved here, no worker yet. ${note ?? 'Desk has not confirmed the save yet'}. Shepherd tries again on the next poll`;
  if (phase === 'acked' && record.check) return `session ${id} may have it: its first message was being sent. Shepherd checks on the next poll. Do not start another worker for it`;
  if (phase === 'acked') return `no worker has it yet. ${(note ?? 'A session is being started').replace(/\.$/, '')}. ${next ? `Shepherd tries again after ${next}` : 'Shepherd tries again on the next poll'}`;
  if (phase === 'sent') return `session ${id} may have it, but Shepherd has no receipt. It is held for that session and will not be sent again unless that session closed without it.${waiting || ` Run shepherd messages ${id} to look`}`;
  if (phase === 'delivered') return `delivered to session ${id}, not claimed yet: Desk confirms that from the issue.${waiting}`;
  return note ?? phase;
}

// Works on every open pickup from this runner's poll, the ones just saved and the ones an earlier pass left.
export async function deliverPickups(runner, source, output, deps, stateDir) {
  const app = deps.issueApp;
  const decisions = [];
  const problems = [];
  let delivered = 0;
  let listing;
  const list = () => (listing ??= rowsForWakes(app, app.now()));
  for (const file of recordFiles(stateDir)) {
    let before;
    try { before = readRecord(file); } catch { problems.push(`could not read a saved pickup (${path.basename(file)}); no worker was started for it`); continue; }
    const mine = before.pickup.ack.at(-3) === source.config && before.pickup.ack.at(-1) === source.state;
    if (!mine || !OPEN.includes(before.phase)) continue;
    const { repo, updatedAt } = before.pickup;
    let after;
    const lock = `${file}.lock`;
    try {
      // Another pass that holds the lock is already working on it.
      after = await withLock(file, () => {
        before = readRecord(file);
        return OPEN.includes(before.phase) ? advance(file, before, { runner, output, deps, app, list }) : before;
      });
    } catch (error) {
      problems.push(`shared pickup ${label(before.pickup)}: ${reasonOf(error)}`);
      continue;
    }
    if (!after) {
      let since;
      try { since = fs.statSync(lock).mtimeMs; } catch { continue; }
      if (Date.now() - since > STUCK_LOCK_MS) problems.push(`shared pickup ${label(before.pickup)}: another process has held ${lock} since ${new Date(since).toISOString()}, so this pass left it alone`);
      continue;
    }
    const held = ['saved', 'acked', 'sent', 'refused'].includes(after.phase);
    if (held) problems.push(`shared pickup ${label(after.pickup)}: ${describe(after)}`);
    const base = { at: new Date(deps.clock?.() ?? deps.now).toISOString(), repo, resolvedSession: after.session_id, targetKind: 'session', seenAt: before.savedAt };
    if (after.phase !== before.phase && after.phase === 'delivered') {
      delivered += 1;
      decisions.push({ ...base, decision: 'delivered', sentAt: after.deliveredAt, reason: `shared pickup ${label(after.pickup)}, updated ${updatedAt}` });
    } else if (after.phase !== before.phase && after.phase === 'settled') {
      decisions.push({ ...base, decision: 'acknowledged', reason: `Desk reads shared pickup ${label(after.pickup)} as ${after.status}` });
    } else if (after.phase !== before.phase && after.phase === 'obsolete') {
      decisions.push(obsoleteDecision(after));
    } else if (after.phase !== before.phase && ['replaced', 'dropped'].includes(after.phase)) {
      decisions.push({ ...base, decision: after.check ? 'acknowledged' : 'undeliverable', reason: `shared pickup ${label(after.pickup)}: ${after.note}` });
    } else if (held && (after.phase !== before.phase || after.note !== before.note)) {
      decisions.push({ ...base, decision: after.phase === 'sent' ? 'held' : 'undeliverable', reason: `shared pickup ${label(after.pickup)}: ${after.note ?? describe(after)}` });
    }
  }
  return { decisions, problems, delivered };
}

const obsoleteDecision = (record) => ({
  runner: record.runner, at: record.retiredAt, repo: record.pickup.repo,
  ...(record.session_id ? { resolvedSession: record.session_id } : {}),
  targetKind: 'session', seenAt: record.savedAt, decision: 'undeliverable', reason: `shared pickup ${label(record.pickup)}: ${record.note}`,
});

// Retirement and its decision share one durable record, even if the runner dies before writing its best-effort log.
export function readPickupDecisions(stateDir) {
  return recordFiles(stateDir).flatMap((file) => {
    let record;
    try { record = readRecord(file); } catch { return []; } // Damaged records are reported by readPickups.
    return record.phase === 'obsolete' ? [obsoleteDecision(record)] : [];
  });
}

// The pickups that still need something, oldest first, without Desk's message or markers.
export function readPickups(stateDir) {
  let files;
  try { files = recordFiles(stateDir); } catch (error) { return [{ state: 'unreadable', detail: `could not read the saved pickups (${error.code ?? 'unavailable'})` }]; }
  const out = [];
  const earlier = new Map();
  for (const file of files) {
    let record;
    try { record = readRecord(file); } catch {
      out.push({ pickup_id: path.basename(file, '.json'), state: 'unreadable', detail: 'the saved pickup is damaged, so no worker is started for it' });
      continue;
    }
    // `check` is set only while a first message went out or may have.
    if (record.phase === 'replaced' && record.check && !(earlier.get(label(record.pickup))?.savedAt > record.savedAt)) earlier.set(label(record.pickup), record);
    if (!OPEN.includes(record.phase)) continue;
    const { pickup, phase, savedAt, session_id, awaiting, retryAt: retry } = record;
    out.push({ repo: pickup.repo, number: pickup.number, pickup_id: pickup.pickupId, state: phase, saved_at: savedAt,
      ...(session_id ? { session_id } : {}), ...(awaiting ? { awaiting } : {}), ...(phase === 'acked' && retry ? { retry_at: retry } : {}), detail: describe(record) });
  }
  for (const item of out) {
    const other = item.repo && earlier.get(label(item));
    if (other) Object.assign(item, { earlier_session_id: other.session_id, detail: `${item.detail.replace(/\.$/, '')}. Session ${other.session_id} was given an earlier version of this issue` });
  }
  return out.sort((a, b) => String(a.saved_at ?? '').localeCompare(String(b.saved_at ?? '')));
}

export const pickupLines = (pickups) => pickups.map((item) => `shared pickup ${item.repo ? label(item) : item.pickup_id ?? ''}: ${item.detail}`);
