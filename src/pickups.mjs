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
import { checkpoint, observeDelivery, sessionActivity } from './delivery.mjs';
import { promptHash } from './history.mjs';
import { pickupPoll } from './issue-wake.mjs';
import { create, createdSession, createEvidence } from './operate.mjs';
import { pickupWorker } from './pickup-worker.mjs';
import { listedForDrain, rowsForWakes } from './rows.mjs';
import { ownedLock, readJson } from './store.mjs';

const COMMAND_MS = 2 * 60000;
const MINUTE = 60000;
// Longer than making a session and sending its first message can take.
const STUCK_LOCK_MS = 40 * MINUTE;
const RETRY_MINUTES = 5;
const MAX_RETRY_MINUTES = 60;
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
export function savePickups(runner, source, output, stateDir, nowIso, successorOf) {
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
          ...(successorOf ? { successorOf } : {}),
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

// Whether Desk still offers exactly this pickup to this machine. Any other answer means wait, not that the work is over.
async function targeted(deps, pickup, operation) {
  const [node, script] = pickup.ack;
  return runJson(deps, [node, script, 'poll', '--pickup-receipts', '--resume', label(pickup), ...pickup.ack.slice(-4),
    ...(operation ? ['--pickup-operation', JSON.stringify(operation)] : [])]);
}

function deskProblem(value, error) {
  if (error) return `Desk could not check it again (${error})`;
  if (!Array.isArray(value?.errors) || value.errors.length) {
    const refusal = value?.errors?.[0];
    const why = [refusal?.error, refusal?.code].filter(text).map(oneLine).join('; ');
    return `Desk could not check it again${why ? ` (${why})` : ''}`;
  }
  return null;
}

async function stillOffered(deps, { pickup, successorOf, offeredAt }) {
  const { value, error } = await targeted(deps, pickup);
  const problem = deskProblem(value, error);
  if (problem) return { problem };
  const dispatch = value.pickupDispatch;
  if (!isDeepStrictEqual(successorOf ? dispatch?.offer : value.resumed, pickup)) return { problem: 'Desk no longer offers exactly this pickup here' };
  const entry = stateEntry(value.pickupState, pickup);
  if (entry?.runnerSave !== 'saved' || entry.updatedAt !== pickup.updatedAt || entry.status !== 'unconfirmed') return { problem: 'Desk does not show this pickup as saved and unconfirmed' };
  if (offeredAt && entry.offeredAt !== offeredAt) return { problem: 'Desk shows a different exact offer generation' };
  if (successorOf && !text(dispatch.message)) return { problem: 'Desk gave no checked dispatch message' };
  return { message: successorOf ? dispatch.message : pickup.message, offeredAt: entry.offeredAt };
}

// Why the session cannot take the first message now. The app must say it runs here: a missing location can be another machine.
function workerProblem(listed, id) {
  const facts = listedForDrain(listed);
  if (!facts || facts.reason) return `the app gave no complete session list${facts?.reason ? ` (${facts.reason})` : ''}`;
  if (facts.remote.has(id)) return `the app runs session ${id} on another machine`;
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
  // Qualification injection only. No CLI, config, environment or production dependency enables recovery.
  const recovery = app.pickupRecovery === true;
  const key = () => record.attempt === 1 ? pickup.pickupId : `${pickup.pickupId}:${record.attempt}`;
  const operation = async (request) => {
    const { value, error } = await targeted(deps, pickup, request);
    return { result: value?.pickupOperation, problem: deskProblem(value, error) };
  };
  const settledOperation = (result) => ['claimed', 'answered'].includes(result?.status) && Number.isSafeInteger(result.commentId) && result.commentId > 0;
  const settled = (result) => save({ phase: 'settled', status: result.status, note: undefined, awaiting: undefined });

  const recover = async () => {
    if (!record.worker) return ['sent', 'delivered'].includes(record.phase)
      ? hold('this legacy pickup has no exact bound worker; keep its reservation and check shepherd wakes status') : null;
    const worker = pickupWorker(app, record.session_id, pickup, record.check);
    if (worker.problem || worker.worker !== record.worker) return hold(worker.problem ?? 'the exact bound worker incarnation changed; keep its reservation and check shepherd wakes status');
    if (!record.bound) {
      const request = { action: 'bind', pickupId: pickup.pickupId, worker: record.worker };
      if (!isDeepStrictEqual(record.bindOperation, request)) return hold('this pickup has no saved exact binding operation; keep its reservation');
      let evidence;
      try { evidence = createEvidence(app, record.args, key()); }
      catch (error) { return hold(`the exact create evidence could not be read (${reasonOf(error)}); do not start another worker`); }
      if (!evidence.request || evidence.session?.session_id !== record.session_id || evidence.session.workspace_id !== record.workspace_id) {
        return hold('the exact create evidence does not name this worker; do not start another worker');
      }
      const { result, problem } = await operation(request);
      if (problem) return hold(problem);
      if (settledOperation(result)) return settled(result);
      if (result?.status !== 'worker-bound') return hold('Desk has not confirmed the saved exact binding operation; keep its reservation');
      save({ bound: true });
    }
    if (worker.postingRefusal) {
      const report = { action: 'posting-refused', pickupId: pickup.pickupId, worker: record.worker, ...worker.postingRefusal };
      if (!isDeepStrictEqual(record.postingOperation, report) || !record.postingRecorded) {
        save({ postingOperation: report, postingRecorded: false });
        const { result, problem } = await operation(report);
        if (problem || result?.status !== 'posting-paused' || !(Date.parse(result.retryAt) >= Math.max(report.refusedAt + 15 * MINUTE, report.retryAt ?? 0))) return hold(problem ?? 'Desk has not recorded the posting refusal; keep the saved report and check shepherd wakes status');
        save({ postingRecorded: true, postingRetryAt: result.retryAt });
      }
    }
    if (Date.parse(record.postingRetryAt) > clock()) return hold(`GitHub posts are paused until ${record.postingRetryAt}; check shepherd wakes status after then`);
    if (!worker.ended || worker.pending) {
      hold('the exact worker is live, sleeping or has unfinished work; keep its reservation and check shepherd wakes status');
      return null;
    }
    let evidence;
    try { evidence = createEvidence(app, record.args, key()); }
    catch (error) { return hold(`the durable create/send evidence could not be read (${reasonOf(error)}); do not start another worker`); }
    const { session, request, delivery } = evidence;
    if (!request || session?.session_id !== record.session_id || session.workspace_id !== record.workspace_id
      || delivery?.session_id !== record.session_id || delivery.workspace_id !== record.workspace_id || delivery.created !== true) {
      return hold('the durable create/send evidence does not name this exact worker; do not start another worker');
    }
    let outcome;
    const completedSend = delivery.delivery_state === 'accepted' || (evidence.transportEnded
      && isDeepStrictEqual(delivery.dispatch.cursor, record.check?.cursor));
    if (completedSend && record.check && worker.received === 1) outcome = 'ended-after-delivery';
    if (delivery.delivery_state === 'not_sent' && !record.check && worker.messages === 0) outcome = 'closed-before-delivery';
    if (!outcome) return hold('the first create or send is still uncertain or could land; keep its reservation and check shepherd wakes status');
    const fresh = await rowsForWakes(app, app.now(), { saved: false, drain: true });
    const problem = workerProblem(fresh, record.session_id);
    const row = fresh.find((item) => item.id === record.session_id);
    const facts = listedForDrain(fresh);
    if (problem || !facts?.confirmed?.has(record.session_id) || row.workspaceId !== record.workspace_id || row.isRunning || row.awaiting || row.wasInterrupted) {
      return hold(problem ?? 'the app does not confirm the exact worker has finished; keep its reservation and check shepherd wakes status');
    }
    const activity = await sessionActivity(app, record.session_id, 30000, true);
    const final = pickupWorker(app, record.session_id, pickup, record.check);
    if (!activity.idle || activity.items?.length !== 0 || final.problem || final.stamp !== worker.stamp || final.worker !== record.worker) {
      return hold('the exact worker or its transport is still live or unknown; keep its reservation and check shepherd wakes status');
    }
    const requestOperation = { action: 'successor', pickupId: pickup.pickupId, worker: record.worker, outcome };
    if (record.successorOperation && !isDeepStrictEqual(record.successorOperation, requestOperation)) return hold('the saved successor evidence conflicts; do not start another worker');
    save({ successorOperation: requestOperation });
    const { result, problem: refused } = await operation(requestOperation);
    if (refused) return hold(refused);
    if (settledOperation(result)) return settled(result);
    if (result?.status === 'no-work-remains') return save({ phase: 'dropped', note: 'Desk confirms no work remains' });
    if (result?.status === 'successor-already-offered') {
      const saved = recordFiles(app.state).map(readRecord).filter((child) => child.successorOf === pickup.pickupId
        && label(child.pickup) === label(pickup) && child.pickup.ack.at(-3) === pickup.ack.at(-3) && child.pickup.ack.at(-1) === pickup.ack.at(-1));
      if (saved.length !== 1) return hold('Desk already offered the successor, but its exact saved offer is missing or ambiguous; keep the original operation');
      return save({ phase: 'replaced', successorId: saved[0].pickup.pickupId, note: 'Desk confirms the successor already has a saved offer', awaiting: undefined });
    }
    if (result?.status !== 'successor-authorized' || result.offer?.pickupId === pickup.pickupId
      || result.offer?.repo !== pickup.repo || result.offer?.number !== pickup.number) return hold('Desk has not authorized a new saved offer; keep the original operation and check shepherd wakes status');
    const problems = savePickups(runner, { launcher: pickup.ack[1], config: pickup.ack.at(-3), state: pickup.ack.at(-1) },
      { pickups: [result.offer], pickupState: {} }, app.state, new Date(clock()).toISOString(), pickup.pickupId);
    if (problems.length) return hold(problems.join('; '));
    const savedOffer = readRecord(path.join(pickupsDir(app.state), `${result.offer.pickupId}.json`));
    if (!isDeepStrictEqual(savedOffer.pickup, result.offer) || savedOffer.successorOf !== pickup.pickupId) return hold('the exact successor offer was not saved; keep the original operation');
    return save({ phase: 'replaced', successorId: result.offer.pickupId, note: 'Desk authorized one successor; its offer is saved for the next poll', awaiting: undefined });
  };

  // Only Desk's reading of the worker's marked comment ends a pickup.
  const entry = stateEntry(output.pickupState, pickup);
  if (entry && record.offeredAt && entry.updatedAt === pickup.updatedAt && entry.offeredAt === record.offeredAt && ['claimed', 'answered'].includes(entry.status)) {
    return save({ phase: 'settled', status: entry.status, note: undefined, awaiting: undefined });
  }
  if (entry && record.offeredAt && !record.successorOperation && Date.parse(entry.offeredAt) > Date.parse(record.offeredAt)) {
    return save({ phase: 'replaced', note: 'Desk has made a newer offer for this issue', awaiting: undefined });
  }
  // Desk drops an issue that has been closed for a month, and a review nobody asks for any more. An empty list can also mean
  // that Desk lost its own state, so it ends nothing.
  if (!entry && record.offeredAt && output.pickupsComplete && output.pickupState?.[pickup.repo]?.length) {
    return save({ phase: 'dropped', note: 'Desk no longer lists this pickup', awaiting: undefined });
  }

  if (!recovery && (record.successorOf || (record.worker && record.phase === 'acked'))) {
    return hold('this fenced pickup requires the qualified runner; recovery is held. Check shepherd wakes status; do not start another worker');
  }

  if (record.phase === 'saved') {
    const { value, error } = await runJson(deps, pickup.ack);
    const saved = value?.ok === true && !value.error && ((value.changed === true && value.reason === 'saved') || (value.changed === false && value.reason === 'already_saved'));
    if (!saved && value?.reason === 'stale_or_wrong_observer') return hold('Desk refused the save: the pickup is stale or belongs to another observer. Desk offers the issue again if it still needs a worker', { phase: 'refused' });
    if (!saved) return hold(`Desk has not confirmed the save (${error ?? oneLine(value.reason ?? 'unexpected answer')})`);
    save({ phase: 'acked', note: undefined });
  }

  if (recovery && record.session_id) {
    const recovered = await recover();
    if (recovered) return recovered;
  }

  if (record.phase === 'sent' || record.phase === 'delivered') {
    let row;
    try { row = (await list()).find((item) => item.id === record.session_id); } catch { /* The receipt can still be read. */ }
    const awaiting = row?.awaiting;
    if (record.phase === 'delivered') return awaiting === record.awaiting ? record : save({ awaiting });
    const { receipt_state } = await observeDelivery(app, { ...record.check, marked: false }).catch(() => ({ receipt_state: 'unavailable' }));
    if (receipt_state === 'received') return save({ phase: 'delivered', deliveredAt: new Date(clock()).toISOString(), note: undefined, awaiting });
    if (awaiting !== record.awaiting) save({ awaiting });
    return record;
  }

  // An earlier pass stopped while it was sending. `create` knows whether that message may have gone, so ask it before anything
  // else can hold the pickup: beforeSend still makes both checks if it was never sent.
  const interrupted = Boolean(record.check);
  // Without its receipts, create would take this for new work and make a second session.
  if (interrupted && !createdSession(app, key())) return hold('the record of its create is missing', { phase: 'sent' });
  if (!interrupted && record.retryAt && Date.parse(record.retryAt) > deps.now) return record;
  const later = (note, change = {}, most = MAX_RETRY_MINUTES) => hold(note, { ...change, tries: (record.tries ?? 0) + 1, retryAt: retryAt(clock(), record.tries ?? 0, most) });

  const checked = interrupted ? {} : await stillOffered(deps, record);
  if (checked.problem) return later(checked.problem);
  if (!record.offeredAt && text(checked.offeredAt)) save({ offeredAt: checked.offeredAt });
  if (record.session_id && !interrupted) {
    let problem;
    try { problem = workerProblem(await list(), record.session_id); } catch (error) { problem = `the app could not list its sessions (${reasonOf(error)})`; }
    if (problem) return later(`${problem}, so its first message was not sent`);
  }

  // The app binds a create to its inputs, so a retry repeats the ones first used.
  if (!record.args) save({ args: { project_id: pickup.repo, name: label(pickup), kickoff: { prompt: firstMessage({ ...pickup, message: checked.message ?? pickup.message }), ...(runner.pickups.model ? { model: runner.pickups.model } : {}) } } });
  const requestId = randomUUID();
  const first = {
    request_id: requestId,
    ...(recovery ? { async beforeCreate() { return (await stillOffered(deps, record)).problem ?? null; } } : {}),
    ...(recovery ? { async afterCreate(id, workspace) {
      save({ session_id: id, workspace_id: workspace });
      const evidence = createEvidence(app, record.args, key());
      if (!evidence.request || evidence.session?.session_id !== id || evidence.session.workspace_id !== workspace) return 'the exact create evidence is missing; do not start another worker';
      const worker = pickupWorker(app, id, pickup, record.check);
      if (worker.problem) return worker.problem;
      if (worker.ended || (record.worker && record.worker !== worker.worker)) return 'the exact worker has ended or changed; its first message was not sent';
      const problem = workerProblem(await rowsForWakes(app, app.now(), { saved: false, fresh: true }), id);
      if (problem) return problem;
      if (!record.worker) save({ worker: worker.worker });
      const request = { action: 'bind', pickupId: pickup.pickupId, worker: record.worker };
      save({ bindOperation: request });
      const { result, problem: refused } = await operation(request);
      if (refused) return refused;
      if (settledOperation(result)) { settled(result); return 'Desk confirms a marked claim or answer; no message was sent'; }
      if (result?.status !== 'worker-bound') return 'Desk has not bound the exact worker; its first message was not sent';
      save({ bound: true });
      return null;
    } } : {}),
    async beforeSend(id, prompt) {
      if (record.session_id !== id) save({ session_id: id });
      const problem = workerProblem(await rowsForWakes(app, app.now(), recovery ? { saved: false } : undefined), id);
      if (problem) return problem;
      const moved = await stillOffered(deps, record);
      if (moved.problem) return moved.problem;
      if (recovery) {
        const worker = pickupWorker(app, id, pickup, record.check);
        if (!record.bound || worker.problem || worker.worker !== record.worker || worker.ended) return 'the bound worker is unavailable, changed or ended; its first message was not sent';
      }
      const message = record.successorOf ? firstMessage({ ...pickup, message: moved.message }) : prompt;
      // Saved before the write, so a lost reply is looked up by this exact request and never sent again.
      save({ check: { session_id: id, request_id: requestId, hash: promptHash(message), cursor: checkpoint(app, id), sent_at: new Date(app.now()).toISOString() } });
      return record.successorOf ? { prompt: message } : null;
    },
  };
  let made;
  try { made = await create(app, { ...record.args, idempotency_key: key() }, first); }
  catch (error) { return later(reasonOf(error), error?.code === 'missing-model' ? { args: undefined } : {}); }
  const session = made.session_id ? { session_id: made.session_id } : {};
  if (record.phase === 'settled') return record;
  const completed = { ...session, tries: undefined, retryAt: undefined };
  if (made.delivery_state === 'accepted') return save({ ...completed, phase: 'delivered', deliveredAt: new Date(clock()).toISOString(), note: undefined });
  if (made.delivery_state === 'unknown') return hold(withoutAdvice(made.error), { ...completed, phase: 'sent' });
  // Everything below is proof that no first message went out.
  if (made.created === false) return later(withoutAdvice(made.error), { attempt: record.attempt + 1, args: undefined, check: undefined }, MAX_REFUSED_MINUTES);
  return later(withoutAdvice(made.error), { ...session, check: undefined });
}

const waitingText = (awaiting) => ({ permission: 'a permission prompt', input: 'an answer to its question', plan: 'approval of its plan' })[awaiting] ?? awaiting;

function describe(record) {
  const { phase, session_id: id, note, awaiting, retryAt: next } = record;
  const waiting = awaiting ? ` Session ${id} is waiting for ${waitingText(awaiting)}. Open it in the Copilot app` : '';
  if (phase === 'saved') return `saved here, no worker yet. ${note ?? 'Desk has not confirmed the save yet'}. Shepherd tries again on the next poll`;
  if (phase === 'acked' && record.check) return `session ${id} may have it: its first message was being sent. Shepherd checks on the next poll. Do not start another worker for it`;
  if (phase === 'acked') return `no worker has it yet. ${(note ?? 'A session is being started').replace(/\.$/, '')}. ${next ? `Shepherd tries again after ${next}` : 'Shepherd tries again on the next poll'}`;
  if (phase === 'sent') return `session ${id} may have it, but Shepherd has no receipt. It is held for that session and will not be sent again.${waiting || ` Run shepherd messages ${id} to look`}`;
  if (phase === 'delivered') return `delivered to session ${id}, not claimed yet: Desk confirms that from the issue.${waiting}${note ? ` ${note}.` : ''}`;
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
    } else if (after.phase !== before.phase && ['replaced', 'dropped'].includes(after.phase)) {
      decisions.push({ ...base, decision: after.check ? 'acknowledged' : 'undeliverable', reason: `shared pickup ${label(after.pickup)}: ${after.note}` });
    } else if (held && (after.phase !== before.phase || after.note !== before.note)) {
      decisions.push({ ...base, decision: after.phase === 'sent' ? 'held' : 'undeliverable', reason: `shared pickup ${label(after.pickup)}: ${after.note ?? describe(after)}` });
    }
  }
  return { decisions, problems, delivered };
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
