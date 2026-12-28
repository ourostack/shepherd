// Wake runners: a command the watch runs on a cadence, whose wakes are delivered to the GitHub Copilot app's sessions. The
// command watches whatever it likes and prints one JSON value:
//
//   {
//     "wakes": [{ "id"?, "name"?, "occurrence"?, "generation"?, "receipt"?, "session"?, "role"?, "fallback"?, "fallbackRole"?, "cutover"?: { "from", "to", "confirmedAt", "schedule"? }, "repo"?, "seenAt"?, "message", "done"?, "replaces"? }],
//     "decisions": [{ "repo"?, "decision", "target"?, "role"?, "session"?, "seenAt"?, "sentAt"?, "at"?, "reason"? }],
//     "status": ["…"]
//   }
//
// Each wake targets a session by id (`session`) or by stable role name (`role`, resolved to the live session at send time,
// following hand-off chains; optional when the runner names a default). Scheduled wakes that carry a confirmed `cutover`
// (on the wake, or scoped in the runner's `cutovers` list) route across live non-oversize predecessors without requiring
// archiving once Shepherd verifies the `Succeeds:` + completed-turn chain, live target health, explicit-stop preservation,
// and unambiguous ownership; unverified, stale, ambiguous, cyclic, or stopped cutovers fail closed (`held`). When a non-cutover
// wake's target is stopped, archived, or missing and a `fallback` (session id, role name, or `{ session?, role? }`) or `fallbackRole`
// is set on the wake or runner, delivery falls through immediately with a notice explaining why. `done` is an argv that reports
// the wake's delivery: it runs after a successful send (including fallback delivery), and with `--error <reason>` added after a
// failed one, so the command can keep the wake pending until it lands. `status` lines show under `shepherd wakes`, and every wake
// and runner-reported decision is recorded in `<state>/wake-decisions.jsonl` (bounded) with `seenAt`, `sentAt`, `delaySeconds` and `reason`.
//
// A wake is delivered "immediate" by default: the app admits it at the session's next turn boundary. A session that works for
// hours in one run never goes idle, so a runner can ask for "enqueue" when a wake should never interrupt.
//
// The app holds an accepted message in its own queue until the session reaches a turn boundary, and it cannot be taken back.
// So a session gets one wake at a time: while the last wake sent to it has not shown up in its log, the next wake is held and
// reported undelivered, and the command, which re-derives its state every run, offers it again. A wake still missing after
// WAKE_HOLD_MS is taken as lost.
//
// A wake may name `replaces`, a message prefix. Before it is sent, the messages the session still holds in the app's queue
// that start with it (and come from the user side, never another session's or an agent's) are taken back, so a newer wake
// replaces older undelivered ones instead of queueing behind them.
//
// A remote wake's occurrence guards against a second send. Only its current, exact offer can report a matching
// log entry or a confirmed refusal before dispatch (remote-wakes.mjs).
//
// A runner with `pickups` set delivers Desk's shared pickups instead, each to a new session of its own (pickups.mjs).
//
// Nothing runs unless ~/.config/shepherd/wakes.json (or SHEPHERD_WAKES_CONFIG) says "enabled": true. Each runner's command
// runs at most every everySeconds (300 by default), and the watch's 60-second pass checks which ones are due. Its state is
// <state>/wake-runners.json. A Desk issue poll gets extra time under measured host overload.
//
// Each runner's state also keeps when, in the last UNANSWERED_KEEP_MS, a wake failed because the app did not answer in time
// (`unanswered`). unansweredWakes() counts them across runners: an app whose socket still opens but takes no messages shows
// there first, and Housesitter's restart reads it.
import { execFileGroup as execFile } from './group-exec.mjs';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { ShepherdError } from './error.mjs';
import { allSuccessions, successorOf, verifySuccessionChain } from './handoff.mjs';
import { loopState, promptHash, readTail } from './history.mjs';
import { sendOnce, sendTo } from './socket.mjs';
import { isIssuePoll, issueWakeCheck, reserveIssueBatch } from './issue-wake.mjs';
import { deliverPickups, pickupLines, pickupSource, savePickups } from './pickups.mjs';
import { hostOverload } from './place.mjs';
import { followSession, resolveListed, resolveRoleSession } from './operate.mjs';
import { DrainListError, listedForDrain, lookupSessionIds, rowMatchesId, rowsForWakes, rowsWithArchivedMeta } from './rows.mjs';
import { stateDir } from './sessions.mjs';
import { SEND_WAIT_MS, drainsDir, isOversizeSession, readJson, writeJson } from './store.mjs';
import { bindScheduleOccurrence, callRemote, judgeRemote, payloadDigest, readRecord, readRecords, remoteConfig, scheduleBound, updateRecord, wakeId, wireOccurrence } from './remote-wakes.mjs';
import { OLD_SCHEDULE, conflictingSchedules, missingScheduleProof, oldSchedule, sameScheduleSend, scheduleHold, scheduleReceipt, unreportedFinding } from './schedule-receipt.mjs';
import { verifyExclusiveSchedule } from './schedule-retirement.mjs';

export const WAKE_DEFAULT_SECONDS = 300;
export const WAKE_TIMEOUT_MS = 2 * 60000;
const BUSY_ISSUE_POLL_MS = 4 * 60000;
export const WAKE_HOLD_MS = 30 * 60000;
export const WAKE_SEND_MS = SEND_WAIT_MS;
// Reading or changing a queue loads no session, so it never gets a send's long wait.
const QUEUE_WAIT_MS = 120000;
export const MAX_WAKE_DECISIONS = 500;
export const WAKE_DECISIONS = ['counted', 'infra', 'below_threshold', 'delivered', 'acknowledged', 'fallback', 'held', 'undeliverable'];
const DECISION_ALIASES = { 'below threshold': 'below_threshold', 'below-threshold': 'below_threshold' };
const MAX_STATUS_LINES = 20;
const MAX_OUTPUT_DECISIONS = 200;
const MAX_LINE = 300;
const MAX_OUTPUT = 10 * 1024 * 1024;
const PROBE_CHARS = 160;
const CLOCK_SLACK_MS = 60000;
const MINUTE = 60000;
const SESSION_ID_LIKE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?$/i;
export const UNANSWERED = 'the app did not answer in time';
export const UNANSWERED_KEEP_MS = 60 * MINUTE;

const UNPOLLED = 'cannot deliver shared pickups, so it did not poll';

const isRecord = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const squash = (text) => text.replace(/\s+/g, ' ').trim();
const cleanLine = (line) => line.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim().slice(0, MAX_LINE);
const shortId = (id) => (typeof id === 'string' && id.length > 8 ? id.slice(0, 8) : String(id ?? ''));

export const wakesFile = (env = process.env, home = os.homedir()) => env.SHEPHERD_WAKES_CONFIG || path.join(home, '.config', 'shepherd', 'wakes.json');
export const wakeStateFile = (stateDir) => path.join(stateDir, 'wake-runners.json');
export const wakeDecisionsFile = (stateDir) => path.join(stateDir, 'wake-decisions.jsonl');

function validateFallback(raw, label, makeError) {
  if (raw === undefined) return undefined;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) throw makeError(`${label}.fallback must be a non-empty session id, role name, or { session, role }`);
    return trimmed;
  }
  if (isRecord(raw)) {
    const out = {};
    if (raw.session !== undefined) {
      if (typeof raw.session !== 'string' || !raw.session.trim()) throw makeError(`${label}.fallback.session must be a non-empty session id`);
      out.session = raw.session.trim();
    }
    if (raw.role !== undefined) {
      if (typeof raw.role !== 'string' || !raw.role.trim()) throw makeError(`${label}.fallback.role must be a non-empty role name`);
      out.role = raw.role.trim();
    }
    if (!out.session && !out.role) throw makeError(`${label}.fallback must specify session or role`);
    return out;
  }
  throw makeError(`${label}.fallback must be a non-empty session id, role name, or { session, role }`);
}

function validateTimestamp(raw, label, makeError) {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !raw.trim() || Number.isNaN(Date.parse(raw))) {
    throw makeError(`${label} is not a valid ISO timestamp`);
  }
  return raw.trim();
}

function validateCutover(raw, label, makeError) {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) throw makeError(`${label} must be an object with { from, to, confirmedAt }`);
  if (typeof raw.from !== 'string' || !raw.from.trim()) throw makeError(`${label}.from must be a non-empty session id`);
  if (typeof raw.to !== 'string' || !raw.to.trim()) throw makeError(`${label}.to must be a non-empty session id`);
  const from = raw.from.trim();
  const to = raw.to.trim();
  if (from.toLowerCase() === to.toLowerCase()) throw makeError(`${label}.to must differ from ${label}.from`);
  const confirmedAt = validateTimestamp(raw.confirmedAt, `${label}.confirmedAt`, makeError);
  if (!confirmedAt) throw makeError(`${label}.confirmedAt is required and must be a valid ISO timestamp`);
  if (raw.schedule !== undefined && (typeof raw.schedule !== 'string' || !raw.schedule.trim())) {
    throw makeError(`${label}.schedule must be a non-empty schedule name`);
  }
  return {
    from,
    to,
    confirmedAt,
    ...(raw.schedule !== undefined ? { schedule: raw.schedule.trim() } : {}),
  };
}

function validateCutovers(raw, label, makeError) {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw makeError(`${label}.cutovers must be an array`);
  return raw.map((entry, i) => validateCutover(entry, `${label}.cutovers[${i}]`, makeError));
}

function normalizeDecisionName(raw, label, makeError) {
  if (typeof raw !== 'string' || !raw.trim()) throw makeError(`${label}.decision must be a non-empty decision name`);
  const key = raw.trim().toLowerCase().replace(/\s+/g, ' ');
  const normalized = DECISION_ALIASES[key] ?? key;
  if (!WAKE_DECISIONS.includes(normalized)) {
    throw makeError(`${label}.decision must be one of: ${WAKE_DECISIONS.join(', ')}`);
  }
  return normalized;
}

function computeDelaySeconds(seenAt, sentAt) {
  if (!seenAt || !sentAt) return undefined;
  const seenMs = Date.parse(seenAt);
  const sentMs = Date.parse(sentAt);
  if (Number.isNaN(seenMs) || Number.isNaN(sentMs)) return undefined;
  return Math.max(0, Math.round((sentMs - seenMs) / 1000));
}

// The wake runners from wakes.json: { enabled, runners }, each runner { name, command, everySeconds, delivery, session?, role?, fallback?, fallbackRole? }.
// No file: off, with no runners. A file that is not valid is an error.
export function wakesConfig(file = wakesFile()) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { enabled: false, runners: [] };
    throw new ShepherdError({ code: 'wakes-config', problem: `${file} could not be read (${e.message})`, fix: 'check the file, or delete it to turn wakes off' });
  }
  let obj;
  try {
    obj = JSON.parse(text);
  } catch (e) {
    throw new ShepherdError({ code: 'wakes-config', problem: `${file} is not valid JSON (${e.message})`, fix: 'fix the file, or delete it to turn wakes off' });
  }
  return { enabled: obj?.enabled === true, runners: runnersOf(obj?.runners, file) };
}

function runnersOf(list, file) {
  const bad = (what) => new ShepherdError({ code: 'wakes-config', problem: `${file}: ${what}`, fix: 'fix the runners in the file, or delete it to turn wakes off' });
  if (list === undefined) return [];
  if (!Array.isArray(list)) throw bad('runners must be an array');
  const names = new Set();
  return list.map((entry, i) => {
    const r = isRecord(entry) ? entry : {};
    if (typeof r.name !== 'string' || !r.name.trim()) throw bad(`runners[${i}].name must be a non-empty name`);
    if (!Array.isArray(r.command) || r.command.length === 0 || r.command.some((part) => typeof part !== 'string' || !part)) throw bad(`runners[${i}].command must be a non-empty array of strings`);
    if (r.everySeconds !== undefined && (!Number.isInteger(r.everySeconds) || r.everySeconds < 10)) throw bad(`runners[${i}].everySeconds must be a whole number of seconds, 10 or more`);
    if (r.session !== undefined && (typeof r.session !== 'string' || !r.session.trim())) throw bad(`runners[${i}].session must be a Copilot app session id`);
    if (r.role !== undefined && (typeof r.role !== 'string' || !r.role.trim())) throw bad(`runners[${i}].role must be a non-empty role name`);
    const fallback = validateFallback(r.fallback, `runners[${i}]`, bad);
    if (r.fallbackRole !== undefined && (typeof r.fallbackRole !== 'string' || !r.fallbackRole.trim())) throw bad(`runners[${i}].fallbackRole must be a non-empty role name`);
    const cutovers = validateCutovers(r.cutovers, `runners[${i}]`, bad);
    if (r.delivery !== undefined && r.delivery !== 'immediate' && r.delivery !== 'enqueue') throw bad(`runners[${i}].delivery must be "immediate" or "enqueue"`);
    if (r.pickups !== undefined && r.pickups !== true && r.pickups !== false
      && !(isRecord(r.pickups) && Object.keys(r.pickups).every((key) => key === 'model') && typeof r.pickups.model === 'string' && r.pickups.model.trim())) {
      throw bad(`runners[${i}].pickups must be true or { "model": "<model id>" }`);
    }
    const name = r.name.trim();
    if (names.has(name)) throw bad(`runners[${i}].name ${name} is listed twice`);
    names.add(name);
    return {
      name,
      command: r.command,
      everySeconds: r.everySeconds ?? WAKE_DEFAULT_SECONDS,
      delivery: r.delivery ?? 'immediate',
      ...(r.session !== undefined ? { session: r.session.trim() } : {}),
      ...(r.role !== undefined ? { role: r.role.trim() } : {}),
      ...(fallback !== undefined ? { fallback } : {}),
      ...(r.fallbackRole !== undefined ? { fallbackRole: r.fallbackRole.trim() } : {}),
      ...(cutovers?.length ? { cutovers } : {}),
      ...(r.pickups ? { pickups: r.pickups === true ? {} : { model: r.pickups.model.trim() } } : {}),
    };
  });
}

// Desk offers shared work once, separately from wakes. A manual recovery returns one offer in
// `resumed` alongside any new pickups. `pickupState` alone says nothing about delivery here.
function sharedPickupProblem(record) {
  const { pickups = [], resumed } = record;
  const recovered = resumed !== undefined && (record.pickups !== undefined || resumed?.code === 'drains_pickup_unconfirmed');
  let reason = 'invalid Desk pickups: expected an array';
  if (Array.isArray(pickups)) {
    const count = pickups.length + (recovered ? 1 : 0);
    if (!count) return;
    const { repo, number } = (pickups.length ? pickups[0] : resumed) ?? {};
    const identifiable = typeof repo === 'string' && repo.length <= 140 && /^[\w-]+\/[\w-][\w.-]*$/.test(repo)
      && Number.isSafeInteger(number) && number > 0;
    const detail = identifiable ? `: ${repo}#${number}${count > 1 ? ` and ${count - 1} more` : ''}` : '';
    reason = `Shepherd cannot deliver ${count} shared pickup${count === 1 ? '' : 's'}${detail}`;
  }
  reason += '. Run drains status on this machine with the same --config and --state';
  return { reason, error: `${reason}. Check the issue and confirm nobody is working on it before recovery` };
}

// The command's output as wakes, status lines, and optional runner decisions, or the reason it is not one.
export function parseWakeOutput(stdout, { preview = false, pickups = false } = {}) {
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error('the command did not print JSON');
  }
  const err = (msg) => new Error(msg);
  const record = isRecord(parsed) ? parsed : {};
  if (!Array.isArray(record.wakes)) throw new Error('the command printed no "wakes" array');
  let deliveryError;
  const wakes = record.wakes.map((entry, index) => {
    const wake = isRecord(entry) ? entry : {};
    if (typeof wake.message !== 'string' || !wake.message.trim()) throw new Error(`wakes[${index}] has no message`);
    if (wake.name !== undefined && (typeof wake.name !== 'string' || !wake.name.trim())) throw new Error(`wakes[${index}].name is not a schedule name`);
    if (wake.session !== undefined && (typeof wake.session !== 'string' || !wake.session.trim())) throw new Error(`wakes[${index}].session is not a session id`);
    if (wake.role !== undefined && (typeof wake.role !== 'string' || !wake.role.trim())) throw new Error(`wakes[${index}].role is not a role name`);
    const fallback = validateFallback(wake.fallback, `wakes[${index}]`, err);
    if (wake.fallbackRole !== undefined && (typeof wake.fallbackRole !== 'string' || !wake.fallbackRole.trim())) throw new Error(`wakes[${index}].fallbackRole is not a role name`);
    const cutover = validateCutover(wake.cutover, `wakes[${index}].cutover`, err);
    const previewingClaims = preview && Array.isArray(wake.events) && wake.events.some((event) => event?.carryOn !== undefined);
    if (wake.repo !== undefined && (typeof wake.repo !== 'string' || !wake.repo.trim())) {
      const problem = `wakes[${index}].repo is not a repository name`;
      if (!previewingClaims) throw new Error(problem);
      // Keep the rest of the preview, but report the first error that would stop the whole runner.
      deliveryError ??= problem;
    }
    const repo = previewingClaims ? previewRepo(wake.repo) : wake.repo;
    const seenAt = validateTimestamp(wake.seenAt, `wakes[${index}].seenAt`, err);
    if (wake.done !== undefined && (!Array.isArray(wake.done) || wake.done.length === 0 || wake.done.some((part) => typeof part !== 'string'))) throw new Error(`wakes[${index}].done is not an argv`);
    if (wake.replaces !== undefined && (typeof wake.replaces !== 'string' || !wake.replaces.trim())) throw new Error(`wakes[${index}].replaces is not a message prefix`);
    if (wake.occurrence !== undefined && (typeof wake.occurrence !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(wake.occurrence))) throw new Error(`wakes[${index}].occurrence is not an occurrence id`);
    // Keep the exact producer payload, including fields that local routing does not consume.
    const { done, ...manifest } = wake;
    return {
      message: wake.message,
      ...(wake.id !== undefined ? { id: wake.id } : {}),
      ...(Array.isArray(wake.events) ? { events: wake.events } : {}),
      ...(wake.name !== undefined ? { name: wake.name.trim() } : {}),
      ...(wake.session !== undefined ? { session: wake.session } : {}),
      ...(wake.role !== undefined ? { role: wake.role.trim() } : {}),
      ...(fallback !== undefined ? { fallback } : {}),
      ...(wake.fallbackRole !== undefined ? { fallbackRole: wake.fallbackRole.trim() } : {}),
      ...(cutover !== undefined ? { cutover } : {}),
      ...(repo !== undefined ? { repo: cleanLine(repo) } : {}),
      ...(seenAt !== undefined ? { seenAt } : {}),
      ...(done !== undefined ? { done } : {}),
      ...(wake.replaces !== undefined ? { replaces: wake.replaces } : {}),
      ...(wake.occurrence !== undefined ? { occurrence: wake.occurrence } : {}),
      ...(wake.occurrence !== undefined || scheduleReceipt({ manifest }) ? { manifest } : {}),
    };
  });
  let decisions = [];
  if (record.decisions !== undefined) {
    if (!Array.isArray(record.decisions)) throw new Error('the command printed a non-array "decisions" field');
    decisions = record.decisions.slice(0, MAX_OUTPUT_DECISIONS).map((entry, index) => {
      const item = isRecord(entry) ? entry : {};
      const decision = normalizeDecisionName(item.decision, `decisions[${index}]`, err);
      if (item.repo !== undefined && (typeof item.repo !== 'string' || !item.repo.trim())) throw new Error(`decisions[${index}].repo is not a repository name`);
      if (item.target !== undefined && (typeof item.target !== 'string' || !item.target.trim())) throw new Error(`decisions[${index}].target is not a string`);
      if (item.role !== undefined && (typeof item.role !== 'string' || !item.role.trim())) throw new Error(`decisions[${index}].role is not a role name`);
      if (item.session !== undefined && (typeof item.session !== 'string' || !item.session.trim())) throw new Error(`decisions[${index}].session is not a session id`);
      if (item.reason !== undefined && typeof item.reason !== 'string') throw new Error(`decisions[${index}].reason is not a string`);
      const seenAt = validateTimestamp(item.seenAt, `decisions[${index}].seenAt`, err);
      const sentAt = validateTimestamp(item.sentAt, `decisions[${index}].sentAt`, err);
      const at = validateTimestamp(item.at, `decisions[${index}].at`, err);
      const target = item.target !== undefined ? cleanLine(item.target) : item.role !== undefined ? item.role.trim() : item.session !== undefined ? item.session.trim() : undefined;
      const targetKind = item.role !== undefined ? 'role' : item.session !== undefined ? 'session' : undefined;
      const reason = item.reason !== undefined ? cleanLine(item.reason) : undefined;
      return {
        decision,
        ...(item.repo !== undefined ? { repo: cleanLine(item.repo) } : {}),
        ...(target ? { target } : {}),
        ...(targetKind ? { targetKind } : {}),
        ...(seenAt !== undefined ? { seenAt } : {}),
        ...(sentAt !== undefined ? { sentAt } : {}),
        ...(at !== undefined ? { at } : {}),
        ...(reason ? { reason } : {}),
      };
    });
  }
  const status = Array.isArray(record.status)
    ? record.status.filter((line) => typeof line === 'string').map(cleanLine).filter(Boolean).slice(0, MAX_STATUS_LINES)
    : [];
  // A runner set up for pickups delivers them. A recovered `resumed` offer never comes from its own poll.
  const deliverable = pickups && record.resumed === undefined && (record.pickups === undefined || Array.isArray(record.pickups));
  const pickupProblem = deliverable ? null : sharedPickupProblem(record);
  return { wakes, status, decisions, ...(deliverable && { pickups: record.pickups ?? [], pickupState: isRecord(record.pickupState) ? record.pickupState : {}, pickupsComplete: Array.isArray(record.errors) && !record.errors.length }), ...(pickupProblem && { pickupProblem }), ...(deliveryError && { deliveryError }) };
}

// Runs an argv with no shell, returning what it printed. A non-zero exit, a timeout or a missing program is a failure with its reason.
export const runCommand = (argv, timeoutMs, execute = execFile) => new Promise((resolve) => {
  const [program, ...args] = argv;
  execute(program, args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: MAX_OUTPUT, env: process.env }, (error, stdout, stderr) => {
    if (!error) return resolve({ ok: true, stdout, error: null });
    if (error.killed === true && error.code === null) {
      return resolve({ ok: false, stdout, timedOut: true, error: `${path.basename(program)} timed out after ${timeoutMs}ms` });
    }
    const reason = String(stderr).trim().split('\n')[0] || error.message;
    resolve({ ok: false, stdout, code: error.code, signal: error.signal, error: `${path.basename(program)} failed: ${reason}`.slice(0, MAX_LINE) });
  });
});

// Stderr can contain private data from an earlier step of the poll. Report only process evidence.
function issuePollFailure({ code, signal }) {
  if (code === 'ENOENT') return 'executable not found (ENOENT)';
  if (code === 'EACCES' || code === 'EPERM') return `permission denied (${code})`;
  if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'command output exceeded the size limit';
  if (Number.isSafeInteger(code) && code !== 0) return `command exited with code ${code}`;
  if (typeof signal === 'string' && Object.hasOwn(os.constants.signals, signal)) return `command terminated by ${signal}`;
  return 'the issue poll command failed';
}

// One request on the app's socket and the reply to it (the last frame, which is the request's own or a socket error).
async function request(d, frame) {
  const requestId = randomUUID();
  const got = await d.exchange([{ ...frame, request_id: requestId }], {
    keep: (j) => j.request_id === requestId || j.type === 'socket_error',
    done: (j) => j.request_id === requestId || j.type === 'socket_error',
    waitMs: QUEUE_WAIT_MS,
  });
  return { requestId, last: got.at(-1) };
}

// Takes back the user-side messages a session still holds in its queue that start with prefix. Another session's or an agent's
// messages stay. Returns how many it removed.
export async function withdrawQueued(d, id, prefix) {
  const { last } = await request(d, { type: 'get_session_queue', session_id: id });
  const items = Array.isArray(last?.data?.items) ? last.data.items : [];
  const mine = items.filter((item) => isRecord(item) && item.kind === 'message' && typeof item.id === 'string' && item.source === 'user' && typeof item.display_text === 'string' && item.display_text.startsWith(prefix));
  let removed = 0;
  for (const item of mine) {
    const reply = await request(d, { type: 'remove_session_queue_item', session_id: id, id: item.id });
    if (reply.last?.request_id === reply.requestId && !reply.last.error) removed += 1;
  }
  return removed;
}

function logHasMessage(d, id, probe, sinceMs) {
  return d.history(id).lines.some((line) => {
    let event;
    try {
      event = line.startsWith('{') ? JSON.parse(line) : null;
    } catch {
      return false;
    }
    if (!isRecord(event)) return false;
    const content = isRecord(event.data) && typeof event.data.content === 'string' ? event.data.content : '';
    return event.type === 'user.message' && Date.parse(event.timestamp) >= sinceMs - CLOCK_SLACK_MS && squash(content).includes(probe);
  });
}

// Whether a message sent at sinceMs has reached the session (or its hand-off successor): the log holds a user message that
// starts with the same text. A message the app still holds in its own queue is not in the log yet.
export function wakeDelivered(d, id, text, sinceMs) {
  const probe = squash(text).slice(0, PROBE_CHARS);
  const end = d?.state ? successorOf(id, allSuccessions(d)) : null;
  if (end && end !== id && logHasMessage(d, end, probe, sinceMs)) return true;
  return logHasMessage(d, id, probe, sinceMs);
}

const PERSON_STOP_DETAIL = /\b(?:stopped by (?:the )?(?:person|user|operator|human)|user[-_ ]?initiated\s+(?:abort|stop)|explicit(?:ly)?\s+stop(?:ped)?|user\s+stop(?:ped)?|manual(?:ly)?\s+stop(?:ped)?|person\s+stop(?:ped)?)\b/i;
const CRASH_STOP_DETAIL = /\b(?:kill(?:ed)?|sigkill|sigterm|sigsegv|sigabrt|crash(?:ed)?|exited|terminated|died|abrupt|lost|oom|out of memory|interrupted)\b/i;

export const isCrashStopDetail = (detail) => typeof detail === 'string' && !PERSON_STOP_DETAIL.test(detail) && CRASH_STOP_DETAIL.test(detail);

function historyLinesOf(d, id) {
  if (!d || !id) return null;
  if (typeof d.history === 'function') {
    try {
      const h = d.history(id);
      if (Array.isArray(h?.lines)) return h.lines;
    } catch { /* fall through to historyPath */ }
  }
  if (typeof d.historyPath === 'function') {
    try { return readTail(d.historyPath(id)); } catch { /* unreadable history */ }
  }
  return null;
}

// Why a sidebar session was explicitly stopped by a person (or is in an ambiguous stopped state), or null.
// Crashes (such as state "stopped" with detail "killed" and no stop requested by a person in history)
// return null so verified abrupt-loss cutovers can route past an unarchived crashed predecessor while still holding
// closed on every explicit person stop and on every stopped target (via stoppedReason).
export function explicitStopReason(row, d = null) {
  if (!row) return null;
  const lines = historyLinesOf(d, row.id);
  if (lines && lines.length > 0 && loopState(lines).why === 'stopped by the person') {
    return 'was stopped by the person';
  }
  const detail = typeof row.detail === 'string' ? row.detail.trim() : '';
  if (detail && PERSON_STOP_DETAIL.test(detail)) {
    return detail === 'stopped by the person' ? 'was stopped by the person' : detail;
  }
  if (row.state === 'stopped') {
    if (detail && CRASH_STOP_DETAIL.test(detail)) return null;
    return detail && /stop/i.test(detail) ? detail : 'is stopped';
  }
  return null;
}

const INTERRUPTED = 'was interrupted and has not resumed';

// Why a sidebar session cannot receive a wake right now (stopped, archived, loop stopped, interrupted, or oversize while idle),
// or null when the session is healthy (working, waiting, or idle after a normal turn).
export function stoppedReason(d, row) {
  if (!row) return 'is archived or missing';
  if (row.archived === true) return 'is archived';
  const explicit = explicitStopReason(row, d);
  if (explicit) return explicit;
  if (row.state === 'stopped') return row.detail ? `is stopped (${row.detail})` : 'is stopped';
  if (row.state === 'stuck') return row.detail || 'loop stopped';
  if (row.state === 'idle' && row.wasInterrupted === true) return INTERRUPTED;
  if (!row.isRunning && d && isOversizeSession(d, row.id)) return 'history is over the 500 MB resume cap';
  return null;
}

function normalizeFallbackSpec(fallback, fallbackRole) {
  const spec = {};
  if (fallbackRole) spec.role = fallbackRole;
  if (typeof fallback === 'string') {
    if (SESSION_ID_LIKE.test(fallback)) spec.session = fallback;
    else spec.stringTarget = fallback;
  } else if (isRecord(fallback)) {
    if (fallback.role) spec.role = fallback.role;
    if (fallback.session) spec.session = fallback.session;
  }
  return spec.role || spec.session || spec.stringTarget ? spec : null;
}

export function matchingRunnerCutovers(wake, runner) {
  if (!Array.isArray(runner?.cutovers) || runner.cutovers.length === 0) return [];
  return runner.cutovers.filter((entry) => (entry.schedule !== undefined ? entry.schedule === wake.name : true));
}

function targetSpecOf(wake, runner) {
  const base = (wake.role !== undefined || wake.session !== undefined)
    ? { ...(wake.role ? { role: wake.role } : {}), ...(wake.session ? { session: wake.session } : {}) }
    : (runner.role !== undefined || runner.session !== undefined)
      ? { ...(runner.role ? { role: runner.role } : {}), ...(runner.session ? { session: runner.session } : {}) }
      : null;
  if (!base) return null;
  const runnerCutovers = matchingRunnerCutovers(wake, runner);
  return {
    ...base,
    ...(wake.name ? { name: wake.name } : {}),
    ...(wake.cutover ? { cutover: wake.cutover } : {}),
    ...(runnerCutovers.length ? { cutovers: runnerCutovers } : {}),
  };
}

function fallbackSpecOf(wake, runner) {
  if (wake.fallback !== undefined || wake.fallbackRole !== undefined) {
    return normalizeFallbackSpec(wake.fallback, wake.fallbackRole);
  }
  return normalizeFallbackSpec(runner.fallback, runner.fallbackRole);
}

function hasCutoverSpec(spec) {
  return Boolean(spec?.cutover || (Array.isArray(spec?.cutovers) && spec.cutovers.length > 0));
}

function canonicalizeCutoverId(all, raw) {
  const wanted = typeof raw === 'string' ? raw.trim() : '';
  if (!wanted) return { ok: false, code: 'cutover-unverified', reason: 'cutover names an empty session id' };
  const exact = all.find((r) => rowMatchesId(r, wanted, { exactOnly: true }));
  if (exact) return { ok: true, id: exact.id, row: exact };
  if (wanted.length >= 8) {
    const matches = all.filter((r) => rowMatchesId(r, wanted, { prefixMin: 8 }));
    if (matches.length === 1) return { ok: true, id: matches[0].id, row: matches[0] };
    if (matches.length > 1) {
      return { ok: false, code: 'cutover-ambiguous', reason: `session id '${wanted}' matches ${matches.length} sessions` };
    }
  }
  return { ok: true, id: wanted.toLowerCase(), row: null };
}

const normalizeRoleKey = (value) => String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

function matchesRoleTitle(rowName, role) {
  const name = normalizeRoleKey(rowName);
  const wanted = normalizeRoleKey(role);
  if (!wanted) return false;
  if (name === wanted) return true;
  if (!name.startsWith(wanted)) return false;
  const rest = name.slice(wanted.length);
  return /^(?:\s*\(\d+\)|\s+#?\d+|\s+v\d+|\s*[-—–:]\s+.+)$/.test(rest);
}

// Only unscoped hops connected to this address or its explicit cutover can affect it.
export function connectedCutovers(startId, explicit, unscoped) {
  const connected = new Set([startId, ...explicit.flatMap(e => [e.from, e.to])]);
  let size;
  do {
    size = connected.size;
    for (const { from, to } of unscoped) {
      if (connected.has(from) || connected.has(to)) connected.add(from).add(to);
    }
  } while (connected.size !== size);
  return [...explicit, ...unscoped.filter(e => connected.has(e.from))];
}

function resolveCutoverTarget(d, all, live, spec, { write = false, now = d?.now?.() ?? Date.now() } = {}) {
  const target = spec.session ?? spec.role ?? spec.stringTarget ?? '';
  const targetKind = spec.session ? 'session' : 'role';
  const hold = (code, reason, extra = {}) => ({ ok: false, hold: true, code, target, targetKind, reason, ...extra });

  const parseSafe = (raw, label) => {
    try {
      return { ok: true, value: validateCutover(raw, label, (msg) => new Error(msg)) };
    } catch (error) {
      return { ok: false, reason: error.message };
    }
  };

  let wakeCutover = null;
  if (spec.cutover !== undefined) {
    const checked = parseSafe(spec.cutover, 'cutover');
    if (!checked.ok) return hold('cutover-unverified', checked.reason);
    wakeCutover = checked.value;
    if (wakeCutover.schedule !== undefined && wakeCutover.schedule !== spec.name) {
      return hold('cutover-stale', `cutover is scoped to schedule "${wakeCutover.schedule}", not "${spec.name ?? 'unnamed wake'}"`);
    }
  }

  const scopedRunnerCutovers = [];
  const unscopedRunnerCutovers = [];
  if (Array.isArray(spec.cutovers)) {
    for (let i = 0; i < spec.cutovers.length; i += 1) {
      const checked = parseSafe(spec.cutovers[i], `cutovers[${i}]`);
      if (!checked.ok) return hold('cutover-unverified', checked.reason);
      if (checked.value.schedule !== undefined) {
        if (checked.value.schedule === spec.name) scopedRunnerCutovers.push(checked.value);
      } else {
        unscopedRunnerCutovers.push(checked.value);
      }
    }
  }

  const canonicalizeEntry = (entry, source) => {
    const fromRes = canonicalizeCutoverId(all, entry.from);
    if (!fromRes.ok) return fromRes;
    const toRes = canonicalizeCutoverId(all, entry.to);
    if (!toRes.ok) return toRes;
    if (fromRes.id === toRes.id) {
      return { ok: false, code: 'cutover-stale', reason: `cutover predecessor and successor both resolve to ${shortId(fromRes.id)}` };
    }
    const confirmedMs = Date.parse(entry.confirmedAt);
    if (Number.isNaN(confirmedMs) || confirmedMs > now + CLOCK_SLACK_MS) {
      return { ok: false, code: 'cutover-unverified', reason: `cutover confirmedAt (${entry.confirmedAt}) is invalid or in the future` };
    }
    return { ok: true, value: { from: fromRes.id, to: toRes.id, confirmedAt: entry.confirmedAt, confirmedMs, source, raw: entry } };
  };

  const canonicalWake = wakeCutover ? canonicalizeEntry(wakeCutover, 'wake') : null;
  if (canonicalWake && !canonicalWake.ok) return hold(canonicalWake.code, canonicalWake.reason);

  const canonicalScoped = [];
  for (const entry of scopedRunnerCutovers) {
    const c = canonicalizeEntry(entry, 'runner');
    if (!c.ok) return hold(c.code, c.reason);
    canonicalScoped.push(c.value);
  }
  const canonicalUnscoped = [];
  for (const entry of unscopedRunnerCutovers) {
    const c = canonicalizeEntry(entry, 'runner');
    if (!c.ok) return hold(c.code, c.reason);
    canonicalUnscoped.push(c.value);
  }

  let startId;
  if (spec.session) {
    const startRes = canonicalizeCutoverId(all, spec.session);
    if (!startRes.ok) return hold(startRes.code, startRes.reason);
    startId = startRes.id;
  } else if (spec.role) {
    const candidates = all.filter((r) => matchesRoleTitle(r.name, spec.role));
    const allKnown = [...(canonicalWake ? [canonicalWake.value] : []), ...canonicalScoped, ...canonicalUnscoped];
    const cutoverIds = new Set(allKnown.flatMap((e) => [e.from, e.to]));
    const matched = candidates.filter((r) => cutoverIds.has(r.id));
    const fromMatched = matched.filter((r) => allKnown.some((e) => e.from === r.id));
    const picked = fromMatched.length ? fromMatched : matched;
    if (picked.length === 1) {
      startId = picked[0].id;
    } else if (picked.length > 1) {
      const names = picked.map((r) => `"${r.name}" (${shortId(r.id)})`).join(', ');
      return hold('cutover-ambiguous', `role "${spec.role}" matches multiple cutover sessions (${names})`);
    } else if (canonicalWake || canonicalScoped.length > 0) {
      return hold('cutover-stale', `role "${spec.role}" does not match any session in the declared cutover`);
    } else {
      return null;
    }
  } else {
    return hold('no-target', 'the wake names no session or role');
  }

  const explicitEntries = [...canonicalScoped, ...(canonicalWake ? [canonicalWake.value] : [])];
  const activeEntries = connectedCutovers(startId, explicitEntries, canonicalUnscoped);
  if (!activeEntries.length) return null;

  const outgoing = new Map();
  const incoming = new Map();
  const nodes = new Set();
  for (const entry of activeEntries) {
    nodes.add(entry.from);
    nodes.add(entry.to);
    const outMap = outgoing.get(entry.from) ?? new Map();
    const existing = outMap.get(entry.to);
    if (!existing || entry.confirmedMs >= existing.confirmedMs) outMap.set(entry.to, entry);
    outgoing.set(entry.from, outMap);
    const inMap = incoming.get(entry.to) ?? new Map();
    if (!inMap.has(entry.from) || entry.confirmedMs >= inMap.get(entry.from).confirmedMs) inMap.set(entry.from, entry);
    incoming.set(entry.to, inMap);
  }

  for (const [fromId, targets] of outgoing) {
    if (targets.size > 1) {
      const list = [...targets.keys()].map(shortId).join(', ');
      return hold('cutover-ambiguous', `conflicting cutover targets for ${shortId(fromId)} (${list})`);
    }
  }
  for (const [toId, sources] of incoming) {
    if (sources.size > 1) {
      const list = [...sources.keys()].map(shortId).join(', ');
      return hold('cutover-ambiguous', `conflicting cutover predecessors for ${shortId(toId)} (${list})`);
    }
  }

  const roots = [...outgoing.keys()].filter((id) => !incoming.has(id));
  if (roots.length === 0) {
    return hold('cutover-cycle', `cutover entries for ${shortId(startId)} contain a cycle`);
  }
  if (roots.length > 1) {
    return hold('cutover-stale', `cutover entries are disconnected (${roots.map(shortId).join(', ')})`);
  }

  const root = roots[0];
  const hopList = [];
  const nodeList = [root];
  const seenNodes = new Set([root]);
  let cur = root;
  let prevConfirmedMs = -Infinity;
  while (outgoing.has(cur)) {
    const [hop] = outgoing.get(cur).values();
    if (seenNodes.has(hop.to)) {
      return hold('cutover-cycle', `cutover chain from ${shortId(root)} contains a cycle at ${shortId(hop.to)}`);
    }
    if (hop.confirmedMs < prevConfirmedMs) {
      return hold('cutover-stale', `cutover hop ${shortId(hop.from)} -> ${shortId(hop.to)} has confirmedAt (${hop.confirmedAt}) earlier than prior hop`);
    }
    prevConfirmedMs = hop.confirmedMs;
    seenNodes.add(hop.to);
    hopList.push(hop);
    nodeList.push(hop.to);
    cur = hop.to;
  }

  const uniqueEdgeCount = [...outgoing.values()].reduce((n, m) => n + m.size, 0);
  if (hopList.length !== uniqueEdgeCount) {
    return hold('cutover-cycle', `cutover entries contain a disconnected cycle`);
  }

  const tip = nodeList.at(-1);
  const startIdx = nodeList.indexOf(startId);
  if (startIdx === -1) {
    return hold('cutover-stale', `cutover names ${shortId(root)} -> ${shortId(tip)}, which does not match target ${shortId(startId)}`);
  }
  if (canonicalWake && canonicalWake.value.to !== tip) {
    return hold('cutover-stale', `wake cutover targets superseded session ${shortId(canonicalWake.value.to)}; active cutover target is ${shortId(tip)}`);
  }

  const liveById = new Map(live.map((r) => [r.id, r]));
  const archivedById = new Map(all.filter((r) => r.archived).map((r) => [r.id, r]));
  const targetRow = liveById.get(tip);
  if (!targetRow) {
    const arch = archivedById.get(tip);
    if (arch) {
      return hold('cutover-stopped', `cutover target "${arch.name}" (${shortId(tip)}) is archived`, { session: tip, name: arch.name });
    }
    return hold('cutover-unverified', `cutover target ${shortId(tip)} is not live in the sidebar`, { session: tip });
  }
  const targetStopped = stoppedReason(d, targetRow);
  if (targetStopped) {
    return hold('cutover-stopped', `cutover target "${targetRow.name}" (${shortId(tip)}) ${targetStopped}`, { row: targetRow, session: tip, name: targetRow.name });
  }

  const liveIds = live.map((r) => r.id);
  const successions = d ? allSuccessions(d, liveIds, { write }) : {};
  const fullChain = [root];
  const redirectChain = [startId];
  for (let i = 0; i < hopList.length; i += 1) {
    const hop = hopList[i];
    const verified = verifySuccessionChain(hop.from, hop.to, successions, { liveIds, deps: d });
    if (!verified.ok) {
      return hold(verified.code, verified.reason, { session: tip, name: targetRow.name });
    }
    fullChain.push(...verified.chain.slice(1));
    if (i >= startIdx) redirectChain.push(...verified.chain.slice(1));
  }
  if (new Set(fullChain).size !== fullChain.length) {
    return hold('cutover-cycle', `verified succession chain between ${shortId(root)} and ${shortId(tip)} contains a cycle`);
  }

  const alreadyAtTarget = startId === tip;
  if (!alreadyAtTarget) {
    for (const hopId of redirectChain.slice(0, -1)) {
      const hopRow = liveById.get(hopId);
      const stopWhy = explicitStopReason(hopRow, d);
      if (stopWhy) {
        return hold('cutover-stopped', `predecessor "${hopRow.name}" (${shortId(hopId)}) ${stopWhy}; preserving explicit stop`, { row: hopRow, session: hopId, name: hopRow.name });
      }
    }
  }

  const withdrawFrom = alreadyAtTarget ? [] : redirectChain.slice(0, -1);
  const hopText = fullChain.map(shortId).join(' -> ');
  const note = alreadyAtTarget
    ? `confirmed cutover target ${targetRow.name} (${shortId(tip)}) verified (${hopText})`
    : `confirmed cutover ${hopText}: delivered to ${targetRow.name} (${shortId(tip)})`;
  return {
    ok: true,
    row: targetRow,
    session: targetRow.id,
    name: targetRow.name,
    target,
    targetKind,
    cutover: true,
    hops: fullChain,
    ...(alreadyAtTarget ? {} : { from: startId, withdrawFrom }),
    note,
  };
}

// Resolves a wake target spec ({ role?, session?, stringTarget?, name?, cutover?, cutovers? }) against the sidebar rows,
// verifying confirmed scoped cutovers when declared, otherwise following hand-off chains for archived/oversize/drain targets
// and flagging archived or stopped sessions so non-cutover wakes can fall through immediately to an owner fallback.
export function resolveWakeTarget(d, listed, spec, options) {
  return resolveListedWake(d, listed, spec, options);
}

const SHARED_DRAIN_ID = 'issue-identity-shared: another entry shares a drain ID';
const UNVERIFIED_DRAIN = 'issue-list-incomplete: the plain list did not confirm the exact local, unarchived drain';
const CLAIM_CHANGED = 'issue-claim-changed: the saved issue claim changed or became unavailable before dispatch';
const CONFIRMATION_MISSING = 'issue-confirmation-missing: the app did not confirm the drain identity, local host and unarchived state';
const drainListing = (listed) => listedForDrain(listed) ?? { reason: 'issue-list-incomplete: the app did not provide a complete, consistent session list' };
function successorProblem(facts, session, successor) {
  if (!successor) return null;
  if (!facts.uninterrupted?.has(session)) return 'issue-stopped: the app did not confirm an uninterrupted successor';
  const prior = [successor.from, successor.predecessor, successor.unconfirmed].filter(Boolean).map((id) => id.toLowerCase());
  return facts.folders.get(session).some((id) => prior.includes(id.toLowerCase())) ? SHARED_DRAIN_ID : null;
}
function drainIdentityProblem(facts, session, requireProof = facts.plain) {
  const ids = facts.folders.get(session);
  if (!ids) return 'issue-identity-missing: the listed drain has no matching session entry';
  if (requireProof && !facts.confirmed?.has(session)) return facts.unfinished
    ? 'issue-list-unidentified: the app listed an unfinished workspace and did not confirm the drain' : CONFIRMATION_MISSING;
  return ids.some((id) => facts.shared.has(id.toLowerCase())) ? SHARED_DRAIN_ID : null;
}

function resolveListedWake(d, listed, spec, { write = false, now = d?.now?.() ?? Date.now() } = {}, issue = null) {
  const all = Array.isArray(listed) ? listed : [];
  const live = all.filter((r) => !r.archived);

  if (hasCutoverSpec(spec)) {
    const cutoverResult = resolveCutoverTarget(d, all, live, spec, { write, now });
    if (cutoverResult !== null) return cutoverResult;
  }

  // A shared alias must not let row order choose an ordinary delivery or a fallback.
  const facts = issue?.check && drainListing(listed);
  const hold = (reason) => ({ ok: false, hold: true, target: spec.session, targetKind: 'session', reason });
  if (facts?.reason) return hold(facts.reason);
  if (facts?.shared.has(spec.session.toLowerCase())) return hold(SHARED_DRAIN_ID);

  const checkLiveRow = (row, target, targetKind, extra = {}) => {
    const conflict = facts && drainIdentityProblem(facts, row.id);
    if (conflict) return hold(conflict);
    const strict = facts && (facts.plain || issue.requiresProof?.());
    if (strict) {
      if (extra.from || !rowMatchesId(row, spec.session, { exactOnly: true })) return hold(UNVERIFIED_DRAIN);
      const changed = issue.current(row);
      if (changed) return { ...hold(changed), session: row.id };
      if (!facts.confirmed?.has(row.id)) return hold(CONFIRMATION_MISSING);
      const unsafe = successorProblem(facts, row.id, issue.successor);
      if (unsafe) return hold(unsafe);
    }
    const check = targetKind === 'session' && !extra.from ? issue?.check : null;
    const blocked = issue?.check && extra.from
      ? 'issue-handoff: the drain was handed off to a successor'
      : issue?.reason ?? check?.(row);
    const directDrain = check && !issue.successor && blocked === null;
    const why = stoppedReason(d, directDrain ? { ...row, wasInterrupted: false } : row);
    if (why) {
      const prefix = targetKind === 'role' ? `role "${target}" -> ` : '';
      const reason = blocked && why === INTERRUPTED ? `${blocked}; the session is interrupted` : `${prefix}session "${row.name}" (${shortId(row.id)}) ${why}`;
      if (strict) return hold('issue-stopped: the drain cannot receive this wake');
      return { ok: false, code: 'stopped', row, session: row.id, name: row.name, target, targetKind, reason };
    }
    const stillCurrent = (current) => {
      if (current && current.workspaceId !== row.workspaceId) return 'issue-workspace-changed: the drain moved to another workspace';
      if (current && current.projectSessionId !== row.projectSessionId) return 'issue-project-changed: the drain changed project sessions';
      return check(current);
    };
    return { ok: true, row, session: row.id, name: row.name, target, targetKind, ...extra, ...(directDrain ? { issue: stillCurrent } : {}) };
  };

  if (spec.role) {
    const found = resolveRoleSession(d, all, spec.role, { write });
    if (found.ok) return checkLiveRow(found.row, spec.role, 'role', found.from ? { from: found.from, note: found.note } : {});
    if (!(found.code === 'no-role' && spec.session)) {
      return { ok: false, code: found.code, target: spec.role, targetKind: 'role', reason: found.reason };
    }
  }

  if (spec.session) {
    const archivedRows = all.filter((r) => r.archived);
    try {
      const found = followSession(d, live, spec.session, { archived: archivedRows, write });
      return checkLiveRow(found.row, spec.session, 'session', found.from ? { from: found.from, note: found.note } : {});
    } catch (error) {
      if (facts && (facts.plain || issue.requiresProof?.())) return hold(UNVERIFIED_DRAIN);
      const archived = archivedRows.find((r) => rowMatchesId(r, spec.session));
      const trimmed = spec.session.trim().toLowerCase();
      const isCopilotMatch = Boolean(archived) && (archived.id.toLowerCase() === trimmed || (trimmed.length >= 8 && archived.id.toLowerCase().startsWith(trimmed)));
      const reason = archived
        ? (!isCopilotMatch
          ? `session "${archived.name}" (${shortId(archived.id)}, project-session ${shortId(spec.session)}) is archived`
          : `session "${archived.name}" (${shortId(archived.id)}) is archived`)
        : error?.code === 'no-session'
          ? `session ${shortId(spec.session)} is archived or missing`
          : error?.problem ?? error?.message ?? `session ${shortId(spec.session)} is unavailable`;
      // The issue fallback binds the archived primary's workspace and host as well as its own.
      const row = facts && archived && { ...archived, remote: facts.archivedRemote.has(archived.id) };
      return { ok: false, code: archived ? 'archived' : error?.code ?? 'no-session', session: archived?.id ?? spec.session, name: archived?.name, target: spec.session, targetKind: 'session', reason, ...(row && { row }) };
    }
  }

  if (spec.stringTarget) {
    const exact = all.find((r) => rowMatchesId(r, spec.stringTarget, { exactOnly: true }));
    if (exact) {
      if (!exact.archived) return checkLiveRow(exact, spec.stringTarget, 'session');
      try {
        const found = followSession(d, live, exact.id, { archived: all.filter((r) => r.archived) });
        return checkLiveRow(found.row, spec.stringTarget, 'session', found.from ? { from: found.from, note: found.note } : {});
      } catch {
        const reason = exact.id.toLowerCase() !== spec.stringTarget.trim().toLowerCase()
          ? `session "${exact.name}" (${shortId(exact.id)}, project-session ${shortId(spec.stringTarget)}) is archived`
          : `session "${exact.name}" (${shortId(exact.id)}) is archived`;
        return { ok: false, code: 'archived', session: exact.id, name: exact.name, target: spec.stringTarget, targetKind: 'session', reason };
      }
    }
    const byRole = resolveRoleSession(d, all, spec.stringTarget, { write });
    if (byRole.ok) return checkLiveRow(byRole.row, spec.stringTarget, 'role', byRole.from ? { from: byRole.from, note: byRole.note } : {});
    return { ok: false, code: byRole.code, target: spec.stringTarget, targetKind: 'role', reason: byRole.reason };
  }

  return { ok: false, code: 'no-target', reason: 'the wake names no session or role' };
}

export function formatFallbackMessage(primaryReason, message) {
  return `Fallback (${primaryReason}):\n${message}`;
}

function isDefiniteSendRefusal(sent) {
  if (!sent || sent.ok || sent.held) return false;
  if (sent.reply === 'no reply' || sent.reply === 'session_message_delivery_unknown' || sent.reply === 'socket_error') return false;
  const err = String(sent.error ?? '');
  if (err === UNANSWERED || /history_preserved|delivery may have started|delivery is unknown/i.test(err)) return false;
  return sent.reply === 'error' || sent.refused === true || /\b(archived|not found|no session|stopped|missing|does not exist|closed|inactive)\b/i.test(err);
}

// Sends one wake. A wake that names what it replaces takes the older queued ones back first, and still goes out when that fails.
export const wakeSender = (d) => async (session, message, delivery, replaces, opts = null) => {
  const issue = opts?.issue;
  const guardIssue = opts?.issueBatch || issue;
  const drain = Boolean(issue || opts?.issueBatch?.direct || opts?.issueBatch?.requireProof);
  // Resolves Copilot session ids, project-session ids, aliases and hand-off chains to the live Copilot session id;
  // falls back to sending as named when the sidebar has no match (for example in unit tests with an empty fake sidebar).
  const lookup = async () => {
    let listing;
    try {
      listing = await rowsWithArchivedMeta(d, d.now(), { drain });
      return await resolveListed(d, session, listing, opts?.resolved !== true);
    } catch (error) {
      return { listed: listing?.live, error };
    }
  };
  const found = await lookup();
  const target = found.row?.id ?? session;
  // Every issue batch needs a unique destination. Only a verified idle drain may bypass interruption.
  const checkDrain = ({ listed, row, from, error }) => {
    // The display row omits some host and archive fields. Require a complete listing checked at both levels.
    if (!listed) return error instanceof DrainListError ? error.message : 'issue-list-unavailable: the drain lookup failed';
    const facts = drainListing(listed);
    if (facts.reason) return facts.reason;
    if (!row) return error?.code === 'no-session' ? 'issue-session-missing: the drain session is no longer listed' : 'issue-list-unavailable: the drain lookup failed';
    if (drain && from) return 'issue-redirected: the app resolved the drain to a successor';
    if (row.id !== session) return 'issue-session-changed: the drain ID now resolves to another session';
    const conflict = drainIdentityProblem(facts, row.id);
    if (conflict) return conflict;
    if (drain && facts.remote.has(session)) return 'issue-host-remote: the app marked the drain host as remote';
    const problem = opts?.issueBatch?.dispatchProblem(row, facts);
    if (problem) return problem;
    if (!issue) return stoppedReason(d, row);
    return issue(row) ?? stoppedReason(d, { ...row, wasInterrupted: false });
  };
  let blocked = guardIssue && checkDrain(found);
  const held = () => ({ ok: false, held: true, notSent: true, error: `held: ${blocked}` });
  if (blocked) return held();
  if (found.error instanceof ShepherdError && found.error.code === 'no-session' && /project-session id of|is archived/.test(found.error.problem)) {
    return { ok: false, error: found.error.problem, refused: true };
  }
  // Looking up a queue and opening the socket both wait. Recheck at each write, even after a session redirect.
  const guarded = !guardIssue && !opts?.beforeSend ? d : { ...d, exchange: async (messages, options) => {
    if (!messages.some((m) => m.type === 'send_message' || m.type === 'remove_session_queue_item' || (guardIssue && m.type === 'set_session_model'))) return d.exchange(messages, options);
    // A socket can close while its check is pending. Only a denial known when this exchange ends counts.
    let denied;
    const beforeSend = guardIssue ? async () => {
      denied = blocked ?? checkDrain(await lookup());
      if (!denied && opts?.issueBatch?.beforeRetry && !await opts.issueBatch.beforeRetry()) {
        denied = 'issue-delivery-unknown: the earlier request or its route changed before retry';
      }
      return !denied;
    } : opts.beforeSend;
    try {
      if (d.exchange.supportsBeforeSend) return await d.exchange(messages, { ...options, beforeSend });
      const allowed = beforeSend();
      return (allowed?.then ? await allowed : allowed) ? d.exchange(messages, options) : [];
    } finally {
      if (denied) blocked = denied;
    }
  } };
  // A retry to the same session must never withdraw its own first request.
  if (replaces && opts?.issueBatch?.retrySession !== target) {
    const withdrawIds = new Set([target, ...(Array.isArray(opts?.withdrawFrom) ? opts.withdrawFrom : [])]);
    for (const wid of withdrawIds) await withdrawQueued(guarded, wid, replaces).catch(() => 0);
    if (blocked) return held();
  }
  // A verified drain already names one Copilot session. A not-found reply cannot authorize an alias retry.
  const sent = opts?.issueBatch
    ? await sendOnce(guarded, target, message, WAKE_SEND_MS, delivery, { deliveryEvidence: true, requestId: opts.issueBatch.requestId })
    : await sendTo(guarded, target, message, WAKE_SEND_MS, delivery);
  if (blocked) return held();
  if (sent.ok) return { ok: true, error: null, ...(sent.message_id && { message_id: sent.message_id }), ...(found?.from ? { note: found.note } : {}) };
  return {
    ok: false,
    reply: sent.reply,
    ...(sent.message_id && { message_id: sent.message_id }),
    ...(sent.notSent ? { notSent: true } : {}),
    error: sent.error ?? (sent.reply === 'no reply' ? UNANSWERED : `the app answered ${sent.reply}, not that it took the message`),
    ...(sent.reply === 'error' ? { refused: true } : {}),
  };
};

async function enrichIdFromDb(d, listed, raw) {
  if (typeof raw !== 'string' || !raw.trim()) return raw;
  const trimmed = raw.trim();
  if (Array.isArray(listed) && listed.some((r) => rowMatchesId(r, trimmed, { prefixMin: 8 }))) return raw;
  const dbMatches = await lookupSessionIds(d, trimmed);
  return dbMatches.length === 1 ? dbMatches[0].sessionId : raw;
}

// Resolves a wake target with a data.db fallback for aliases or project-session ids not present in the sidebar.
async function resolveWakeTargetWithDb(d, listed, spec, { write = false, now = d?.now?.() ?? Date.now(), issue } = {}) {
  if (hasCutoverSpec(spec)) {
    const enriched = { ...spec };
    if (spec.session) enriched.session = await enrichIdFromDb(d, listed, spec.session);
    if (spec.cutover) {
      enriched.cutover = {
        ...spec.cutover,
        from: await enrichIdFromDb(d, listed, spec.cutover.from),
        to: await enrichIdFromDb(d, listed, spec.cutover.to),
      };
    }
    if (Array.isArray(spec.cutovers)) {
      enriched.cutovers = await Promise.all(spec.cutovers.map(async (entry) => ({
        ...entry,
        from: await enrichIdFromDb(d, listed, entry.from),
        to: await enrichIdFromDb(d, listed, entry.to),
      })));
    }
    const res = resolveWakeTarget(d, listed, enriched, { write, now });
    return spec.session ? { ...res, target: spec.session } : res;
  }
  const first = resolveListedWake(d, listed, spec, { write, now }, issue);
  if (first.ok || (first.code !== 'no-session' && first.code !== 'no-role')) return first;
  const rawId = spec.session ?? (!spec.role ? spec.stringTarget : null);
  if (!rawId) return first;
  const dbMatches = await lookupSessionIds(d, rawId);
  if (dbMatches.length !== 1) return first;
  const match = dbMatches[0];
  const retry = resolveListedWake(d, listed, { session: match.sessionId }, { write, now }, issue);
  if (retry.ok || retry.hold || retry.code === 'stopped' || retry.code === 'archived') return { ...retry, target: rawId };
  const label = match.name ? `"${match.name}" (${match.sessionId})` : match.sessionId;
  const reason = match.matchedBy !== 'session'
    ? (match.archived
      ? `session ${label} (project-session ${shortId(rawId)}) is archived`
      : `session ${label} (project-session ${shortId(rawId)}) is not live in the sidebar`)
    : (match.archived ? `session ${label} is archived` : first.reason);
  return { ok: false, code: match.archived ? 'archived' : 'no-session', session: match.sessionId, name: match.name ?? undefined, target: rawId, targetKind: 'session', reason };
}

// The deps a runner uses, over the app: the command runner, the sender, the delivery check, the sidebar resolver, the clock, and
// the remote sessions (remote.json, the records in the state folder, and the ssh to reach them).
// A remote.json that cannot be read never stops a runner: its error holds the wakes that carry an occurrence (any of them may be
// for another Mac, and must not fall through to a local fallback), and the others go on as before.
const remoteConfigOrError = () => {
  try { return { config: remoteConfig() }; } catch (error) { return { config: { sessions: new Map(), hosts: {} }, configError: error.problem ?? error.message }; }
};
export const runnerDeps = (d, now, run = runCommand, { remote, ssh = ['ssh'], remoteTimeoutMs } = {}) => ({
  run,
  clock: d.now,
  issueApp: d,
  remote: { ...(remote ? { config: remote } : { ...remoteConfigOrError(), refresh: remoteConfigOrError }), state: d.state, ssh, ...(remoteTimeoutMs ? { timeoutMs: remoteTimeoutMs } : {}) },
  send: wakeSender(d),
  delivered: (session, message, sinceMs) => wakeDelivered(d, session, message, sinceMs),
  listSessions: (options) => rowsForWakes(d, now, options),
  resolveTarget: (listed, spec, issue) => resolveWakeTargetWithDb(d, listed, spec, { write: true, now, issue }),
  now,
});

const ageLabel = (ms) => `${Math.max(1, Math.round(ms / MINUTE))} min`;
const ago = (iso, now) => {
  const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / MINUTE));
  return minutes < 1 ? 'just now' : minutes < 90 ? `${minutes}m ago` : `${Math.round(minutes / 60)}h ago`;
};

function delayLabel(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  if (seconds < 90) return `${seconds}s`;
  const mins = Math.round(seconds / 60);
  if (mins < 90) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem ? `${hours}h${rem}m` : `${hours}h`;
}

// Persists wake decisions to `<state>/wake-decisions.jsonl`, bounded to the newest `max` records via atomic write in stateDir.
export function recordWakeDecisions(stateDir, entries, max = MAX_WAKE_DECISIONS) {
  if (!stateDir || !Array.isArray(entries) || entries.length === 0) return;
  const file = wakeDecisionsFile(stateDir);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let existing = [];
    try {
      existing = fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim());
    } catch { /* no file yet */ }
    const combined = [...existing, ...entries.map((entry) => JSON.stringify(entry))];
    const bounded = combined.length > max ? combined.slice(-max) : combined;
    const tmpFile = path.join(path.dirname(file), `.wake-decisions.${process.pid}.${randomUUID().slice(0, 8)}.tmp`);
    try {
      fs.writeFileSync(tmpFile, `${bounded.join('\n')}\n`);
      fs.renameSync(tmpFile, file);
    } catch {
      try { fs.unlinkSync(tmpFile); } catch { /* ignore cleanup error */ }
    }
  } catch { /* decision log is best effort */ }
}

// Reads recent wake decisions from `<state>/wake-decisions.jsonl`, oldest to newest.
export function readWakeDecisions(stateDir, { runner = null, repo = null, limit = null } = {}) {
  let text;
  try {
    text = fs.readFileSync(wakeDecisionsFile(stateDir), 'utf8');
  } catch {
    return [];
  }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (!isRecord(parsed)) continue;
      if (runner && parsed.runner !== runner) continue;
      if (repo && parsed.repo !== repo) continue;
      out.push(parsed);
    } catch { /* skip malformed line */ }
  }
  if (Number.isInteger(limit) && limit >= 0) return limit === 0 ? [] : out.slice(-limit);
  return out;
}

// Formats one decision entry into a single plain-language line showing repo, target, seenAt, sentAt, delay, and reason.
export function formatWakeDecision(entry) {
  const resolvedLabel = entry.resolvedName
    ? `"${entry.resolvedName}"${entry.resolvedSession ? ` (${shortId(entry.resolvedSession)})` : ''}`
    : entry.resolvedSession ? shortId(entry.resolvedSession) : null;
  const targetLabel = entry.decision === 'fallback' && entry.fallbackFrom
    ? `${entry.fallbackFrom} -> ${resolvedLabel ?? entry.target ?? '?'}`
    : resolvedLabel
      ? `${entry.target && entry.target !== entry.resolvedName ? `${entry.target} -> ` : ''}${resolvedLabel}`
      : entry.target ?? null;
  const delay = entry.delaySeconds !== undefined ? delayLabel(entry.delaySeconds) : null;
  return [
    `decision [${entry.runner ?? '?'}] ${entry.decision}`,
    entry.repo ?? null,
    targetLabel,
    entry.seenAt ? `seen ${entry.seenAt}` : null,
    entry.sentAt ? `sent ${entry.sentAt}` : null,
    delay ? `delay ${delay}` : null,
    entry.reason ? `(${entry.reason})` : null,
  ].filter(Boolean).join('  ');
}

function makeDecision(base) {
  const delaySeconds = computeDelaySeconds(base.seenAt, base.sentAt);
  return Object.fromEntries(Object.entries({ ...base, ...(delaySeconds !== undefined ? { delaySeconds } : {}) }).filter(([, v]) => v !== undefined && v !== null && v !== ''));
}

// The wakes sent earlier that are still in the app's queue, by session: the ones the session's log does not show and that are
// younger than the hold.
function openWakes(previous, deps) {
  return Object.fromEntries(Object.entries(previous.open ?? {}).filter(([session, wake]) => {
    const sentAt = Date.parse(wake.at);
    return deps.now - sentAt < WAKE_HOLD_MS && !deps.delivered(session, wake.message, sentAt);
  }));
}

function fail(state, reason) {
  state.lastError = reason;
  return state;
}

async function reportWake(deps, problems, done, reason = null) {
  if (!done) return { ok: true };
  const reported = await deps.run(reason === null ? done : [...done, '--error', reason], WAKE_TIMEOUT_MS);
  if (!reported.ok) problems.push(`could not report a wake's delivery: ${reported.error ?? 'the command failed'}`);
  return reported;
}

// Runs one runner's command, delivers its wakes (resolving roles and falling through to fallback when stopped or archived)
// and reports each one back. Returns the runner's new state.
export async function runWakeRunner(runner, deps, previous = {}) {
  const nowIso = new Date(deps.now).toISOString();
  const state = { lastRunAt: nowIso };
  const unanswered = (Array.isArray(previous.unanswered) ? previous.unanswered : []).filter((at) => deps.now - Date.parse(at) < UNANSWERED_KEEP_MS);
  if (unanswered.length) state.unanswered = unanswered;
  const open = openWakes(previous, deps);
  if (Object.keys(open).length) state.open = open;
  const decisions = [];
  const problems = [];
  const remote = remoteWakes(runner, deps, state, nowIso, decisions, problems);
  const issuePoll = isIssuePoll(runner.command);
  const hostState = deps.state ?? deps.issueApp?.state;
  const busyAtStart = issuePoll && hostOverload(hostState, deps.now).overloaded;
  const timeoutMs = busyAtStart ? BUSY_ISSUE_POLL_MS : WAKE_TIMEOUT_MS;
  const failed = async (reason, timedOut = false, polled = true) => {
    if (issuePoll && polled) {
      const finished = deps.clock?.() ?? deps.now;
      state.lastErrorAt = new Date(finished).toISOString();
      state.lastErrorCode = timedOut ? 'poll-timeout' : 'poll-failed';
      if (timedOut) {
        // A four-minute poll can outlive the reading that set its budget.
        const { overloaded, stale } = hostOverload(hostState, finished);
        reason = `${overloaded ? 'host overloaded, ' : ''}${timeoutMs / 1000}s limit reached`;
        if (stale && busyAtStart) reason += '; host was overloaded at poll start, reading now stale';
      }
      reason = `${state.lastErrorCode}: ${reason}`;
    }
    remote.prepare([]);
    await remote.settle();
    if (decisions.length && typeof deps.onDecisions === 'function') deps.onDecisions(decisions);
    return fail(state, reason);
  };
  const pickupStore = runner.pickups && (deps.state ?? deps.issueApp?.state);
  const source = runner.pickups && (pickupStore && deps.issueApp ? pickupSource(runner) : { problem: 'Shepherd has no app or state folder to deliver them with' });
  // Set up wrongly, it would win work it cannot deliver. Desk keeps every pickup it is not asked for.
  if (source?.problem) return failed(`${UNPOLLED}: ${source.problem}`, false, false);
  const ran = await deps.run(runner.command, timeoutMs);
  if (!ran.ok) return failed(issuePoll ? issuePollFailure(ran) : ran.error ?? 'the command failed', ran.timedOut === true);
  let output;
  try {
    output = parseWakeOutput(ran.stdout, { pickups: Boolean(source) });
  } catch (error) {
    return failed(error.message);
  }
  state.status = output.status;
  state.lastWakes = output.wakes.length;
  state.lastDelivered = 0;
  if (output.pickups) problems.push(...savePickups(runner, source, output, pickupStore, nowIso));
  if (output.pickupProblem) {
    // Keep the observation across quiet polls, even if an unrelated wake stalls. This is not a delivery receipt.
    recordWakeDecisions(deps.state, [{ at: nowIso, runner: runner.name, decision: 'undeliverable', seenAt: nowIso, reason: output.pickupProblem.reason }]);
  }

  decisions.push(...output.decisions.map((item) => makeDecision({
    at: item.at ?? nowIso,
    runner: runner.name,
    decision: item.decision,
    repo: item.repo,
    target: item.target,
    targetKind: item.targetKind,
    seenAt: item.seenAt,
    sentAt: item.sentAt,
    reason: item.reason,
  })));

  remote.prepare(output.wakes);
  // Keep listing between reservation and dispatch, with separate snapshots for mixed polls.
  const targets = output.wakes.map((wake) => {
    const spec = targetSpecOf(wake, runner);
    const issue = spec && !hasCutoverSpec(spec) ? issueWakeCheck(runner, wake, deps.remote) : null;
    return { wake, spec, issue };
  });
  const listings = new Map();
  if (typeof deps.listSessions === 'function') {
    for (const { issue } of targets) {
      const drain = Boolean(issue?.check);
      if (listings.has(drain)) continue;
      try { listings.set(drain, { listed: await deps.listSessions({ drain }) }); }
      catch (error) { listings.set(drain, { error }); }
    }
  }
  const resolveTarget = (spec, issue = null, drain = Boolean(issue?.check)) => {
    const cutoverRequired = hasCutoverSpec(spec);
    if (typeof deps.listSessions === 'function') {
      const snapshot = listings.get(drain);
      if ('error' in snapshot) {
        const { error } = snapshot;
        if (issue?.check) return { ok: false, hold: true, target: spec.session, targetKind: 'session', reason: error instanceof DrainListError ? error.message : 'issue-list-failed: the app could not list the drain sessions' };
        const listError = error instanceof Error ? error.message : String(error);
        if (cutoverRequired) {
          return { ok: false, hold: true, code: 'cutover-unverified', target: spec.session ?? spec.role ?? spec.stringTarget, targetKind: spec.session ? 'session' : 'role', reason: `cannot verify cutover because session listing failed: ${listError}` };
        }
        if (!spec.role && spec.session) return { ok: true, session: spec.session, target: spec.session, targetKind: 'session' };
        return { ok: false, code: 'sidebar-unlisted', target: spec.role ?? spec.stringTarget ?? spec.session, targetKind: spec.role ? 'role' : 'session', reason: `could not list sessions: ${listError}` };
      }
      return typeof deps.resolveTarget === 'function' ? deps.resolveTarget(snapshot.listed, spec, issue) : resolveWakeTarget(null, snapshot.listed, spec, { now: deps.now });
    }
    if (cutoverRequired) {
      return { ok: false, hold: true, code: 'cutover-unverified', target: spec.session ?? spec.role ?? spec.stringTarget, targetKind: spec.session ? 'session' : 'role', reason: 'cannot verify cutover: session listing is unavailable' };
    }
    if (spec.role) {
      return { ok: false, code: 'no-sidebar', target: spec.role, targetKind: 'role', reason: `cannot resolve role "${spec.role}": session listing is unavailable` };
    }
    const rawSession = spec.session ?? spec.stringTarget;
    return { ok: true, session: rawSession, target: rawSession, targetKind: 'session' };
  };

  const finishWake = async (wake, reason) => {
    if (!remote.authorized(wake)) return;
    if (reason === UNANSWERED) (state.unanswered ??= []).push(nowIso);
    if (reason) problems.push(`could not deliver a wake: ${reason}`);
    await reportWake(deps, problems, wake.done, reason);
  };

  const deliverLocal = async (wake, primarySpec, issue, batch) => {
    const fallbackSpec = issue?.successor ? null : fallbackSpecOf(wake, runner);
    const primary = primarySpec && await resolveTarget(primarySpec, issue);
    const drain = Boolean(issue?.check);
    const listed = listings.get(drain)?.listed;
    const resolveFallback = () => resolveTarget(fallbackSpec, null, drain);
    // Once a lookup needed explicit proof, keep requiring it through dispatch and acknowledgement.
    let requireProof = listedForDrain(listed)?.plain || issue?.requiresProof?.();
    const holdIssue = async (report = false, problem = null) => {
      const age = deps.now - batch?.since;
      const elapsed = age >= WAKE_HOLD_MS ? ` ${ageLabel(age)} ago` : '';
      const stopped = primary?.reason?.includes('interrupted') ? '; the session is interrupted' : '';
      const reason = problem ? `held: ${problem}` : `held: issue-delivery-unknown: this issue batch was already claimed${elapsed}${stopped}. Leave it pending while Shepherd checks for a receipt`;
      decisions.push(makeDecision({ at: nowIso, runner: runner.name, decision: 'held', repo: wake.repo, target: wake.session,
        resolvedSession: batch?.prior?.check.session_id, seenAt: wake.seenAt, reason }));
      if (report) await finishWake(wake, reason);
      else problems.push(`could not deliver a wake: ${reason}`);
    };
    if (batch?.held) return holdIssue();
    // A malformed issue offer must not fall through to an ordinary send, prefix match or owner callback.
    if (primary?.ok || fallbackSpec) {
      if (issue?.reason) return holdIssue(false, issue.reason);
      if (issue && !issue.original && !issue.hasSavedMessage()) return holdIssue(true, 'issue-message: the saved offer does not confirm this message');
    }
    if (!primarySpec) {
      const reason = 'the wake names no session and the runner has none';
      decisions.push(makeDecision({ at: nowIso, runner: runner.name, decision: 'undeliverable', repo: wake.repo, seenAt: wake.seenAt, reason }));
      await finishWake(wake, reason);
      return;
    }

    const matches = (listing, target, route) => {
      const facts = drainListing(listing);
      requireProof ||= facts.plain || issue.requiresProof();
      return !facts.reason && !route.hold && !facts.remote.has(route.session) && !facts.remote.has(target.session)
        && !drainIdentityProblem(facts, target.session, requireProof) && !batch.mismatch(target, batch.fallback && route);
    };
    const freshTarget = async () => {
      try {
        const fresh = await deps.listSessions({ drain: requireProof || (!batch.fallback && !primary.from) });
        const route = await deps.resolveTarget(fresh, primarySpec, issue);
        const target = batch.fallback ? await deps.resolveTarget(fresh, fallbackSpec) : route;
        if (matches(fresh, target, route) && batch.current() && remote.authorized(wake)) return target;
      } catch { /* A failed lookup cannot authorize a write. */ }
      return null;
    };
    const acknowledge = async () => {
      if (!batch.current() || !remote.authorized(wake)) return false;
      const reported = await reportWake(deps, problems, wake.done).catch(() => {
        problems.push('could not report the issue wake to Desk');
        return { ok: false };
      });
      if (!reported.ok) return false;
      let receipt;
      try { receipt = JSON.parse(reported.stdout); } catch { /* No confirmation. */ }
      if (receipt?.changed !== true || receipt.ok !== true || receipt.error || reported.error || reported.signal || reported.killed || reported.code) {
        problems.push('Desk did not confirm clearing this issue batch');
        return false;
      }
      if (!batch.ack()) {
        problems.push('could not save the issue acknowledgement');
        return false;
      }
      return true;
    };
    const prior = batch?.prior;
    if (prior) {
      const target = prior.fallback && fallbackSpec ? await resolveFallback() : primary;
      if (!matches(listed, target, primary)) return holdIssue();
      let observed;
      try { observed = await batch.observe(); } catch { return holdIssue(); }
      // The queue lookup can overlap a handoff, a changed pending list or a different claim.
      const current = await freshTarget();
      if (!current) return holdIssue();
      if (observed === 'received') {
        const ok = await acknowledge();
        decisions.push(makeDecision({ at: nowIso, runner: runner.name, decision: ok ? 'acknowledged' : 'held', repo: wake.repo,
          target: current.target, targetKind: current.targetKind, resolvedSession: current.session, seenAt: wake.seenAt,
          reason: ok ? 'The destination received the earlier issue wake. Desk cleared the batch.' : 'issue-ack-unconfirmed: Desk did not confirm clearing the batch' }));
        return;
      }
      if (observed !== 'retry') return holdIssue(true);
    }

    // A thrown transport error can say "closed" without proving the app refused this batch.
    const refused = (sent) => (!issue?.check || sent?.reply === 'error' || sent?.refused === true) && isDefiniteSendRefusal(sent);
    // Keep holds on the original run clock. Date delivery at confirmation, before any recheck or callback.
    let sentAt = nowIso;
    const confirmed = (sent) => {
      if (issuePoll && sent?.ok) sentAt = new Date(deps.clock?.() ?? deps.now).toISOString();
      return sent;
    };
    const sendLocal = async (target, message, options, fallback = false) => {
      if (!batch) return confirmed(await remote.sendLocal(wake, target.session, message, options));
      const from = fallback && primary;
      if (prior && (batch.mismatch(target, from) || prior.check.hash !== promptHash(message))) return holdIssue();
      if (fallback && requireProof && !listedForDrain(listed)?.confirmed?.has(target.session)) return holdIssue(false, CONFIRMATION_MISSING);
      const requestId = batch.begin(target, message, from);
      if (!requestId) return holdIssue();
      const dispatchProblem = (row, facts) => {
        if (!batch.current()) return CLAIM_CHANGED;
        requireProof ||= facts.plain || issue.requiresProof();
        if (requireProof && !facts.confirmed?.has(row.id)) return CONFIRMATION_MISSING;
        const unsafe = successorProblem(facts, row.id, issue.successor);
        if (unsafe) return unsafe;
        // Idle drains have their own stillCurrent check. A running drain must also recheck the offer before writing.
        if (batch.retry || fallback || requireProof || (issue.original && !target.from && !options?.issue)) {
          return batch.mismatch({ ...target, row }, from);
        }
        return null;
      };
      // Read history again after the queue and route lookups: either can outlive the first send.
      const beforeRetry = (batch.retry || fallback) && (async () => {
        if (batch.retry && !await batch.retryClear()) return false;
        const destination = await freshTarget();
        return destination && (!batch.retry || batch.historyClear()) && batch.current() && !batch.mismatch({ ...target, row: destination.row }, from);
      });
      const issueBatch = { requestId, dispatchProblem, beforeRetry, requireProof, direct: !fallback && !target.from, retrySession: batch.retry?.session_id };
      const sent = confirmed(await remote.sendLocal(wake, target.session, message, { ...options, issueBatch }));
      if (!batch.finish(sent, refused(sent))) {
        const lostClaim = sent?.held && sent.notSent && !batch.current();
        return holdIssue(false, lostClaim ? CLAIM_CHANGED : null);
      }
      if (sent?.held && issueBatch.beforeRetry) return holdIssue();
      // A normal handoff warning can be sent and acknowledged, but never authorizes recovery.
      if (sent?.ok && (batch.trusted || batch.retry) && !await freshTarget()) return holdIssue();
      return sent;
    };
    let fallbackReason = null;
    let primaryFailedId = null;
    let supersededIds = null;

    if (primary.ok) {
      // A wake that replaces older ones takes them back from the app's queue and goes out; only a wake that cannot is held behind the last one.
      const holding = !wake.replaces ? state.open?.[primary.session] : undefined;
      if (holding) {
        const reason = `held: the wake sent ${ageLabel(deps.now - Date.parse(holding.at))} ago has not reached the session yet`;
        decisions.push(makeDecision({
          at: nowIso, runner: runner.name, decision: 'held', repo: wake.repo,
          target: primary.target, targetKind: primary.targetKind, resolvedSession: primary.session, resolvedName: primary.name,
          seenAt: wake.seenAt, reason,
        }));
        await finishWake(wake, reason);
        return;
      }

      const sendOpts = primary.cutover
        ? { resolved: true, ...(primary.withdrawFrom?.length ? { withdrawFrom: primary.withdrawFrom } : {}) }
        : primary.issue ? { issue: primary.issue } : null;
      const sent = await sendLocal(primary, wake.message, sendOpts);
      if (!sent) return;
      if (sent.ok) {
        if (primary.withdrawFrom?.length && state.open) {
          for (const oldId of primary.withdrawFrom) {
            const oldOpen = state.open[oldId];
            if (oldOpen && (oldOpen.message === wake.message || (wake.replaces && oldOpen.message.startsWith(wake.replaces)))) {
              delete state.open[oldId];
            }
          }
        }
        (state.open ??= {})[primary.session] = { at: nowIso, message: wake.message };
        state.lastDelivered += 1;
        decisions.push(makeDecision({
          at: sentAt, runner: runner.name, decision: 'delivered', repo: wake.repo,
          target: primary.target, targetKind: primary.targetKind, resolvedSession: primary.session, resolvedName: primary.name,
          seenAt: wake.seenAt, sentAt, reason: primary.note ?? sent.note,
        }));
        if (batch) await acknowledge();
        else await finishWake(wake, null);
        return;
      }

      const sendErr = sent.error ?? 'the app refused the message';
      if (!prior && fallbackSpec && refused(sent)) {
        const label = primary.name ? `session "${primary.name}" (${shortId(primary.session)})` : `session ${shortId(primary.session)}`;
        fallbackReason = `${primary.targetKind === 'role' ? `role "${primary.target}" -> ` : ''}${label} refused the wake: ${sendErr}`;
        primaryFailedId = primary.session;
        if (primary.cutover && primary.withdrawFrom?.length) supersededIds = new Set(primary.withdrawFrom);
      } else {
        decisions.push(makeDecision({
          at: nowIso, runner: runner.name, decision: sent.held ? 'held' : 'undeliverable', repo: wake.repo,
          target: primary.target, targetKind: primary.targetKind, resolvedSession: primary.session, resolvedName: primary.name,
          seenAt: wake.seenAt, reason: sendErr,
        }));
        await finishWake(wake, sendErr);
        return;
      }
    } else if (primary.hold) {
      const reason = primary.reason?.startsWith('held:') ? primary.reason : `held: ${primary.reason}`;
      decisions.push(makeDecision({
        at: nowIso, runner: runner.name, decision: 'held', repo: wake.repo,
        target: primary.target, targetKind: primary.targetKind, resolvedSession: primary.session, resolvedName: primary.name,
        seenAt: wake.seenAt, reason,
      }));
      await finishWake(wake, reason);
      return;
    } else {
      fallbackReason = primary.reason;
      primaryFailedId = primary.session ?? null;
    }

    if (!fallbackSpec) {
      decisions.push(makeDecision({
        at: nowIso, runner: runner.name, decision: 'undeliverable', repo: wake.repo,
        target: primary.target, targetKind: primary.targetKind, resolvedSession: primary.session, resolvedName: primary.name,
        seenAt: wake.seenAt, reason: fallbackReason,
      }));
      await finishWake(wake, fallbackReason);
      return;
    }

    const fb = await resolveFallback();
    if (!fb.ok) {
      const reason = `${fallbackReason}; fallback unavailable (${fb.reason})`;
      decisions.push(makeDecision({
        at: nowIso, runner: runner.name, decision: 'undeliverable', repo: wake.repo,
        target: primary.target, targetKind: primary.targetKind, fallbackFrom: primary.target, seenAt: wake.seenAt, reason,
      }));
      await finishWake(wake, reason);
      return;
    }

    if ((primaryFailedId && fb.session === primaryFailedId) || supersededIds?.has(fb.session)) {
      const reason = supersededIds?.has(fb.session)
        ? `${fallbackReason}; fallback resolved to superseded predecessor (${shortId(fb.session)})`
        : `${fallbackReason}; fallback resolved to the same session (${shortId(fb.session)})`;
      decisions.push(makeDecision({
        at: nowIso, runner: runner.name, decision: 'undeliverable', repo: wake.repo,
        target: primary.target, targetKind: primary.targetKind, resolvedSession: fb.session, resolvedName: fb.name, fallbackFrom: primary.target, seenAt: wake.seenAt, reason,
      }));
      await finishWake(wake, reason);
      return;
    }

    const fbHolding = !wake.replaces ? state.open?.[fb.session] : undefined;
    if (fbHolding) {
      const reason = `held: fallback wake sent ${ageLabel(deps.now - Date.parse(fbHolding.at))} ago has not reached ${fb.name ? `"${fb.name}"` : shortId(fb.session)} yet (${fallbackReason})`;
      decisions.push(makeDecision({
        at: nowIso, runner: runner.name, decision: 'held', repo: wake.repo,
        target: fb.target, targetKind: fb.targetKind, resolvedSession: fb.session, resolvedName: fb.name, fallbackFrom: primary.target, seenAt: wake.seenAt, reason,
      }));
      await finishWake(wake, reason);
      return;
    }

    const fallbackMessage = formatFallbackMessage(fallbackReason, wake.message);
    const sentFb = await sendLocal(fb, fallbackMessage, null, true);
    if (!sentFb) return;
    if (sentFb.ok) {
      (state.open ??= {})[fb.session] = { at: nowIso, message: fallbackMessage };
      state.lastDelivered += 1;
      decisions.push(makeDecision({
        at: sentAt, runner: runner.name, decision: 'fallback', repo: wake.repo,
        target: fb.target, targetKind: fb.targetKind, resolvedSession: fb.session, resolvedName: fb.name,
        fallbackFrom: primary.target, seenAt: wake.seenAt, sentAt, reason: fallbackReason,
      }));
      if (batch) await acknowledge();
      else await finishWake(wake, null);
    } else {
      const fbErr = sentFb.error ?? 'the app refused the message';
      const reason = `${fallbackReason}; fallback failed: ${fbErr}`;
      if (fbErr === UNANSWERED) (state.unanswered ??= []).push(nowIso);
      decisions.push(makeDecision({
        at: nowIso, runner: runner.name, decision: sentFb.held ? 'held' : 'undeliverable', repo: wake.repo,
        target: fb.target, targetKind: fb.targetKind, resolvedSession: fb.session, resolvedName: fb.name,
        fallbackFrom: primary.target, seenAt: wake.seenAt, reason,
      }));
      await finishWake(wake, reason);
    }
  };

  for (const { wake, spec, issue } of targets) {
    if (await remote.deliver(wake, resolveTarget)) continue;
    const batch = (issue || wake.events) && reserveIssueBatch(deps.state ?? deps.remote?.state, runner, wake, issue, deps.issueApp, deps.now);
    try { await deliverLocal(wake, spec, issue, batch); }
    finally { batch?.close?.(); }
  }

  if (output.pickups) {
    const work = await deliverPickups(runner, source, output, deps, pickupStore);
    state.lastPickupsDelivered = work.delivered;
    problems.push(...work.problems);
    decisions.push(...work.decisions.map((entry) => makeDecision({ runner: runner.name, ...entry })));
  }
  await remote.settle();
  if (decisions.length && typeof deps.onDecisions === 'function') deps.onDecisions(decisions);
  if (output.pickupProblem || problems.length) state.lastError = [output.pickupProblem?.error, problems[0]].filter(Boolean).join('; ');
  return state;
}

// Older records kept only the first line of the far side's answer. Recover its dispatch evidence before a check replaces it.
function legacyDispatch(reason) {
  return typeof reason === 'string' && (
    reason.startsWith('the app took it (session_message_') ||
    reason.startsWith('the app did not confirm it (') ||
    reason.startsWith("it was dispatched before but is not in the session's log; held, never sent twice")
  );
}

function offerFor(wake, runner, session, host, generation, nowIso) {
  const offer = {
    occurrence: wake.occurrence, runner: runner.name, ...(wake.name ? { name: wake.name } : {}),
    offerId: randomUUID(), generation, manifest: wake.manifest, session, host, delivery: runner.delivery ?? 'immediate',
    message: wake.message, digest: payloadDigest(wake.message), ...(wake.done ? { done: wake.done } : {}),
    firstAt: nowIso, phase: 'pending', attempts: 0,
  };
  offer.wakeId = wakeId(wireOccurrence(offer), session, offer.digest);
  return offer;
}

function sameOffer(record, wake, session, delivery) {
  return record.session === session && record.delivery === delivery &&
    isDeepStrictEqual(record.manifest, wake.manifest) && isDeepStrictEqual(record.done, wake.done);
}

const samePollCopy = (wake, other) => isDeepStrictEqual(other.manifest, wake.manifest) &&
  (!other.done || isDeepStrictEqual(other.done, wake.done));

// One callback may be supplied by an otherwise identical copy in *this* poll, before reserving anything.
function offeredWake(offers) {
  const wake = offers.reduce((a, b) => (b.manifest.generation ?? -1) > (a.manifest.generation ?? -1) ? b : a);
  const copies = offers.filter((other) => isDeepStrictEqual(other.manifest, wake.manifest));
  const generation = wake.manifest.generation;
  if (generation !== undefined && offers.some((other) => other.manifest.generation === generation && !copies.includes(other))) {
    return { ...wake, error: 'conflicting offers for the same generation' };
  }
  const done = copies.find((other) => other.done)?.done;
  if (copies.some((other) => other.done && !isDeepStrictEqual(other.done, done))) return { ...wake, done, error: 'conflicting callbacks for the same offer' };
  return { ...wake, done };
}

const STALE_OFFER = 'stale offer generation; the receipt was not accepted';
const NO_OFFER = 'no current offer authorizes this receipt';
const REJECTED_RECEIPT = 'the runner rejected the receipt; check its current offer';
const CONFLICTING_SCHEDULE = 'the same schedule receipt ID was offered for different or missing occurrences';

// A generation comes from the producer. For older producers the sequence only orders changes we actually saw.
function observeOffer(slot, wake, runner, session, host, nowIso, local) {
  if (!wake) return NO_OFFER;
  const { pin, held, highest } = slot;
  const generation = wake.manifest.generation;
  const versioned = generation !== undefined;
  if (versioned && (!Number.isSafeInteger(generation) || generation < 0)) return 'generation must be a nonnegative safe integer';
  if (highest !== undefined && (!versioned || generation < highest)) return STALE_OFFER;
  if (versioned) slot.highest = generation;
  if (wake.error && versioned) {
    slot.conflict = generation;
    return wake.error;
  }
  if (versioned && (typeof wake.id !== 'string' || !wake.id.trim() || (wake.done && !wake.done.slice(1).includes(wake.id)))) {
    slot.conflict = generation;
    return 'the callback must identify this generation with its unique offer token';
  }
  if (versioned && (slot.conflict === generation || slot.retired?.includes(wake.id))) return STALE_OFFER;
  if (!versioned && wake.done && slot.declined?.includes(payloadDigest(JSON.stringify(wake.done)))) return REJECTED_RECEIPT;
  if (pin && !pin.offerId) return 'legacy pin has no verified callback; checking only';
  const same = (r) => sameOffer(r, wake, session, runner.delivery ?? 'immediate');
  if (pin && same(pin)) {
    if (held.length || pin.rejected) return STALE_OFFER;
    return null;
  }
  if (pin?.done && !wake.done && isDeepStrictEqual(pin.manifest, wake.manifest)) return 'the current offer is missing its required callback';

  const waiting = held.find(same);
  if (!pin && !versioned && held.length && (!waiting || slot.conflict === 'unversioned')) return STALE_OFFER;
  const offer = waiting ?? offerFor(wake, runner, session, host ?? null, generation ?? (pin?.generation ?? 0) + held.length + 1, nowIso);
  if (versioned && !waiting && (highest === generation || pin?.manifest.id === wake.id || held.some((r) => r.manifest.id === wake.id))) {
    slot.conflict = generation;
  }
  const conflict = versioned && slot.conflict === generation;
  if (pin || conflict || (!host && !local) || (waiting && (waiting !== held.at(-1) || waiting.host !== (host ?? null)))) {
    const reason = conflict ? 'conflicting offer token or generation' : pin
      ? 'another offer for this occurrence may already have arrived; checking the original only'
      : 'the original destination is no longer mapped; nothing was sent';
    if (!waiting) held.push({ ...offer, blocked: true, lastError: reason });
    return reason;
  }
  slot.pin = offer;
  slot.claimed = false;
  delete slot.releasedSession;
  delete offer.blocked;
  delete offer.lastError;
  slot.held = [];
  return null;
}

function receiptError(reported, rec, refused) {
  let receipt;
  try { receipt = JSON.parse(reported.stdout); } catch { /* Legacy callbacks need only exit successfully. */ }
  if (scheduleReceipt(rec)) {
    if (reported.ok !== true || reported.error || reported.killed || reported.signal ||
        (reported.code !== undefined && reported.code !== 0) || receipt?.ok !== true ||
        receipt.changed !== true || (!refused && (receipt.id !== rec.manifest.id || typeof receipt.reason !== 'string')) || receipt.error) {
      return 'the runner did not confirm the exact schedule receipt; it will not be retried';
    }
    return null;
  }
  if (receipt?.changed === false || receipt?.ok === false) return REJECTED_RECEIPT;
  if (!reported.ok) return reported.error ?? 'the command failed';
  if (rec.manifest.generation !== undefined && (receipt?.changed !== true || receipt?.ok !== true)) return 'the runner did not confirm the receipt for this generation';
  return null;
}

function confirmationOrigin(slot) {
  const { pin } = slot;
  const config = wakesConfig();
  const runner = config.runners.find((r) => r.name === slot.owner);
  const remote = remoteConfig();
  const host = remote.sessions.get(pin.session)?.host;
  if (!config.enabled || !runner || scheduleHold(slot, [], runner, host)) throw new Error(STALE_OFFER);
  const [node, script, ...args] = runner.command;
  const dir = drainsDir();
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: { config: { type: 'string' }, state: { type: 'string' }, json: { type: 'boolean' } },
  });
  const done = [process.execPath, pin.done[1], 'schedule', 'ack', ...(values.config ? ['--config', path.resolve(values.config)] : []),
    '--name', pin.name, '--wake', pin.manifest.id, ...(values.state ? ['--state', path.resolve(values.state)] : [])];
  if (pin.done.at(-1) === '--json') done.push('--json');
  if (!isDeepStrictEqual(positionals, ['schedule', 'poll']) || !isDeepStrictEqual(done, pin.done) ||
      (node !== 'node' && fs.realpathSync(node) !== fs.realpathSync(process.execPath)) ||
      script !== path.join(dir, 'run.mjs') || !pin.done[1].startsWith(path.join(dir, 'releases') + path.sep)) throw new Error(STALE_OFFER);
  const callback = fs.lstatSync(pin.done[1], { bigint: true });
  if (!callback.isFile() || fs.realpathSync(pin.done[1]) !== path.join(fs.realpathSync(dir), path.relative(dir, pin.done[1]))) {
    throw new Error(STALE_OFFER);
  }
  return { runner, endpoint: remote.hosts[host], callback: [callback.dev, callback.ino, callback.ctimeNs, callback.size] };
}

// This path must never enter poll/reserve: losing a pin or binding is not permission to create another.
export async function confirmScheduleReceipt({ occurrence, offerId, authorize }) {
  if (typeof occurrence !== 'string' || !/^[0-9a-f]{16}$/.test(occurrence) || typeof offerId !== 'string' ||
      typeof authorize !== 'function') throw new Error('the original occurrence, offer ID and Desk authorization are required');
  const state = stateDir();
  const original = readRecord(state, occurrence);
  if (!unreportedFinding(original, offerId) || original.pin.lastError !== NO_OFFER) throw new Error(STALE_OFFER);
  const { pin } = original;
  const { id } = pin.manifest;
  const origin = confirmationOrigin(original);
  const verify = (slot, expected) => {
    if (!isDeepStrictEqual(slot, expected) || !isDeepStrictEqual(confirmationOrigin(slot), origin)) throw new Error(STALE_OFFER);
    verifyExclusiveSchedule(state, slot);
  };
  const update = (change) => updateRecord(state, occurrence, change, { existing: true });
  const authorized = (slot, expected) => {
    verify(slot, expected);
    if (authorize(structuredClone(pin)) !== true) throw new Error(NO_OFFER);
    verify(readRecord(state, occurrence), expected);
  };
  // A later observation supersedes this one even if its check never confirms the landing.
  const observed = update((slot) => {
    authorized(slot, original);
    slot.observation = randomUUID();
    return slot;
  });
  const ran = await callRemote(['ssh'], pin, { [pin.host]: origin.endpoint }, { check: true });
  let answer;
  try { answer = JSON.parse(ran.stdout); } catch { throw new Error('expected one check-only answer; the receipt stays held'); }
  const verdict = judgeRemote({ ...ran, stdout: JSON.stringify(answer) }, pin, { check: true });
  if (verdict.state !== 'present') throw new Error('the original landing was not confirmed; the receipt stays held');

  const claimed = update((slot) => {
    authorized(slot, observed);
    slot.reporting = randomUUID();
    slot.confirming = slot.reporting;
    slot.scheduleReport = payloadDigest(JSON.stringify(pin.done));
    slot.pin.lastError = 'the original schedule receipt was requested but has not been confirmed';
    return slot;
  });
  const result = await runCommand(pin.done, WAKE_TIMEOUT_MS);
  const error = receiptError(result, pin, false);
  update((slot) => {
    verify(slot, claimed);
    delete slot.reporting;
    delete slot.confirming;
    if (error) {
      slot.pin.rejected = true;
      slot.pin.lastError = error;
    } else {
      slot.scheduleSettlement = { id, retired: [] };
      slot.pin.phase = 'acked';
      slot.pin.ackedAt = new Date().toISOString();
      delete slot.pin.lastError;
    }
    return slot;
  });
  if (error) throw new Error(error);
  return { ok: true, changed: true, id, offerId, occurrence };
}

// A stable occurrence guards one possible effect. A different offer can be recorded behind it, never substituted for it.
function remoteWakes(runner, deps, state, nowIso, decisions, problems) {
  const remote = deps.remote;
  const stateDir = remote?.state ?? deps.state;
  const jobs = new Map();
  const bindings = new Map();
  const unroutable = new Set();
  const checks = [];
  const decide = (rec, decision, reason, wake) => decisions.push(makeDecision({
    at: nowIso, runner: runner.name, decision, repo: wake?.repo, target: rec.session, targetKind: 'session', resolvedSession: rec.session,
    seenAt: wake?.seenAt, reason,
  }));
  const hold = (where, reason, wake, rec) => {
    problems.push(`a wake for ${where} is held: ${reason}`);
    decide(rec ?? wake ?? {}, 'held', `held: ${reason}`, wake);
  };

  const sessionOf = (wake) => (wake.session ?? (wake.role ? undefined : runner.session))?.trim().toLowerCase() ?? null;
  const hostOf = (session) => remote.config?.sessions?.get(session)?.host;
  const release = (slot, current = false) => {
    if (current) slot.held = [];
    if (!slot.held.length && slot.highest === undefined && !slot.declined) return null;
    if (slot.pin.manifest?.generation !== undefined) (slot.retired ??= []).push(slot.pin.manifest.id);
    slot.releasedSession = slot.pin.session;
    slot.pin = null;
    delete slot.claimed;
    delete slot.sendOwner;
    delete slot.reporting;
    return slot;
  };

  const reserve = (occurrence, batch, existing, collision = false) => {
    const token = randomUUID();
    const wake = batch && offeredWake(batch);
    let rejection;
    let scheduleReport;
    let revoked = false;
    const where = `occurrence ${shortId(occurrence)}`;
    const revoke = (slot, reason) => {
      revoked = true;
      rejection = reason;
      slot.conflict = 'unversioned';
      slot.observation = token;
      delete slot.sendOwner;
      if (slot.pin && slot.pin.phase !== 'acked') slot.pin.lastError = reason;
      return slot;
    };
    try {
      const reserved = updateRecord(remote.state, occurrence, (prior) => {
        if (!prior && existing) throw new Error('the earlier reservation is missing');
        if (prior?.scheduleRetirement) return;
        if (prior?.pin?.conflictingLanding) throw new Error('conflicting landing evidence prevents checking or retiring this schedule');
        const slot = prior ?? { version: 2, occurrence, owner: runner.name, held: [], pin: null };
        if (slot.owner !== runner.name) {
          if (scheduleReceipt(slot.pin)) return revoke(slot, 'another runner offered this schedule; its original receipt is held');
          throw new Error('another runner owns this occurrence');
        }
        if (collision && prior) return revoke(slot, CONFLICTING_SCHEDULE);
        // An omitted finding cannot withdraw Desk's separate, already claimed authorization.
        if (!batch && slot.reporting && slot.confirming === slot.reporting) return;
        const hadPin = !!slot.pin;
        const session = wake && sessionOf(wake);
        const host = remote.configError ? undefined : hostOf(session);
        // Keep the acknowledged pin as the occurrence guard. A replay of a retired release is not a new hold.
        if (slot.scheduleReport && slot.pin?.phase === 'acked' && !slot.held.length && batch &&
            !scheduleHold(slot, batch, runner, host)) return;
        const local = !remote.configError && !!slot.releasedSession && slot.releasedSession !== session &&
          wake?.session && !wake.role && session.length === 36 && SESSION_ID_LIKE.test(session);
        rejection = observeOffer(slot, wake, runner, session, hostOf(session), nowIso, local);
        if (wake && wake.manifest.generation === undefined && slot.highest === undefined) {
          for (const other of batch) {
            if (samePollCopy(wake, other)) continue;
            const target = sessionOf(other);
            const held = observeOffer(slot, other, runner, target, hostOf(target), nowIso, false);
            if (hadPin) rejection ??= held;
          }
          if (wake.error) {
            slot.conflict = 'unversioned';
            rejection = wake.error;
          }
        }
        if (collision) return revoke(slot, CONFLICTING_SCHEDULE);
        // An older runner may have recorded a failed callback only in the landing's diagnostic.
        if ((scheduleReceipt(slot.pin) || oldSchedule(slot.pin)) && String(slot.pin.lastError).startsWith('could not report this offer:')) slot.pin.rejected = true;
        if (batch && scheduleReceipt(slot.pin)) {
          rejection = scheduleHold(slot, batch, runner, host);
          if (slot.held.some((other) => legacyDispatch(other.lastError))) rejection = 'a held schedule has dispatch evidence';
          if (!rejection) {
            scheduleReport = payloadDigest(JSON.stringify(wake.done));
            if (slot.scheduleReport !== undefined && (!slot.reporting || slot.scheduleReport !== scheduleReport)) {
              rejection = 'the original schedule receipt was already attempted; it will not be retried';
            }
          }
        } else if ((hadPin || slot.pin?.manifest?.receipt !== undefined) && oldSchedule(slot.pin)) {
          rejection = OLD_SCHEDULE;
        }
        if (slot.reporting && !rejection) throw new Error('a receipt for this offer is already in progress');
        if (rejection && slot.claimed === false && slot.pin) slot.pin.lastError = rejection;
        // An identical check need not cancel the send owner's answer. Any loss of authority does, permanently.
        if (rejection || (scheduleReport && slot.held.length)) delete slot.sendOwner;
        slot.observation = token;
        // A newer offer arrived before anyone claimed the send. Retire this reservation under the same lock;
        // the next poll must still confirm the replacement before it can go out.
        if (hadPin && !scheduleReceipt(slot.pin) && !oldSchedule(slot.pin) && slot.claimed === false && slot.held.length && slot.conflict === undefined &&
            batch?.every((other) => samePollCopy(wake, other)) && sameOffer(slot.held.at(-1), wake, session, runner.delivery ?? 'immediate')) {
          rejection = 'the earlier offer was not dispatched; waiting for the next poll';
          return release(slot);
        }
        return slot;
      });
      if (!reserved) return;
      if (revoked || !reserved.pin || reserved.reporting || (scheduleReceipt(reserved.pin) && reserved.pin.phase === 'acked')) {
        return hold(where, rejection ?? NO_OFFER, wake, reserved.pin);
      }
      return { occurrence, wake, rec: reserved.pin, token, highest: reserved.highest, rejection, scheduleReport, reserved };
    } catch (error) {
      hold(where, error.message, wake);
    }
  };

  const settleOne = async ({ occurrence, wake, rec, token, highest, rejection, scheduleReport, reserved }, resolveTarget) => {
    const where = rec.host ? `${shortId(rec.session)} on ${rec.host}` : shortId(rec.session);
    let legacySend = false;
    const currentOffer = (slot) => !slot?.scheduleRetirement && slot?.observation === token && slot.highest === highest && slot.pin?.wakeId === rec.wakeId;
    const scheduleChanged = (slot, before, ownerAnswer = false) => scheduleReport && (!bindings.get(occurrence)?.() ||
      remote.configError || hostOf(rec.session) !== rec.host ||
      runner.name !== rec.runner || (runner.delivery ?? 'immediate') !== rec.delivery ||
      (!isDeepStrictEqual(slot, before) && !(ownerAnswer && sameScheduleSend(slot, before))));
    try {
      if (rec.host === null && !rejection && rec.phase === 'pending') {
        const primary = await resolveTarget(targetSpecOf(wake, runner));
        if (!primary.ok || primary.session !== rec.session) return hold(where, primary.reason ?? 'the local destination changed', wake, rec);
        if (!wake.replaces && state.open?.[rec.session]) return hold(where, 'the previous local wake is still open', wake, rec);
      }
      // Listing may overlap a second poll. Only the current observer may turn a reservation into a possible send.
      // A missing claim field is an older pin: never infer non-dispatch from it.
      let check = true;
      const claimed = updateRecord(remote.state, occurrence, (slot) => {
        if (!currentOffer(slot)) throw new Error(STALE_OFFER);
        if (scheduleChanged(slot, reserved)) throw new Error(STALE_OFFER);
        if (slot.claimed !== false || !rec.offerId || rec.phase !== 'pending' || rec.attempts || rec.dispatched) {
          // Once a try has answered, ask for the same offer again. The far Mac reads its log, journal and queue before it sends.
          if (!rejection && rec.host !== null && rec.phase === 'pending' && rec.attempts) check = false;
          return;
        }
        if (rejection) throw new Error(rejection);
        slot.claimed = true;
        slot.sendOwner = token;
        // A later check can see the landing and revoke sendOwner before the sender returns.
        if (oldSchedule(rec)) slot.legacySending = token;
        check = false;
        return slot;
      });
      legacySend = claimed?.legacySending === token;
      let verdict;
      if (rec.host !== null) {
        const ran = await (remote.call ?? callRemote)(remote.ssh, rec, remote.config?.hosts, { check, ...(remote.timeoutMs ? { timeoutMs: remote.timeoutMs } : {}) });
        verdict = judgeRemote(ran, rec, { check });
      } else if (check) {
        if (rec.phase === 'pending') return hold(where, rejection ?? 'the local send is unconfirmed; check the session, but not finding it there does not make sending again safe', wake, rec);
        verdict = { state: 'present' };
      } else {
        const sent = await deps.send(rec.session, rec.message, rec.delivery, wake.replaces, { resolved: true });
        if (sent.ok) {
          (state.open ??= {})[rec.session] = { at: nowIso, message: rec.message };
          verdict = { state: 'present' };
        } else {
          verdict = { state: isDefiniteSendRefusal(sent) ? 'refused' : 'uncertain', reason: sent.error ?? 'the local send was not confirmed' };
        }
      }
      const refused = !check && verdict.state === 'refused';
      const reason = refused ? `${rec.host ?? 'the local session'} refused it, nothing was sent: ${verdict.reason}` : null;
      let report = false;
      const observed = updateRecord(remote.state, occurrence, (slot) => {
        const pin = slot?.pin;
        if (!pin || pin.wakeId !== rec.wakeId || pin.offerId !== rec.offerId || slot.reporting || slot.scheduleRetirement) throw new Error(STALE_OFFER);
        if (pin.conflictingLanding) throw new Error(STALE_OFFER);
        if (verdict.conflicting && oldSchedule(pin)) {
          // A contradictory answer about this pin survives later observations, including a concurrent clean check.
          pin.conflictingLanding = true;
          pin.lastError = rejection = verdict.reason;
          if (verdict.dispatched) pin.dispatched = true;
          pin.attempts++;
          pin.lastTriedAt = nowIso;
          return slot;
        }
        const ownerAnswer = slot.sendOwner === token && (refused || verdict.state === 'present');
        if (scheduleChanged(slot, claimed ?? reserved, ownerAnswer)) throw new Error(STALE_OFFER);
        if (refused && (pin.dispatched || pin.phase !== 'pending')) throw new Error('the refusal conflicts with earlier dispatch evidence');
        if (ownerAnswer && slot.highest === highest && pin.phase === 'pending') {
          slot.observation = token;
        }
        if (!currentOffer(slot)) {
          if (!refused) throw new Error(STALE_OFFER);
          rejection = STALE_OFFER;
          return release(slot);
        }
        pin.attempts = (pin.attempts ?? 0) + 1;
        pin.lastTriedAt = nowIso;
        if (verdict.dispatched || legacyDispatch(pin.lastError)) pin.dispatched = true;
        if (!refused && verdict.state !== 'present') {
          pin.lastError = verdict.state === 'absent'
            ? 'the far Mac has no record of the earlier dispatch; checking only'
            : verdict.reason ?? verdict.state;
          rejection = rejection && rejection !== NO_OFFER ? `${rejection}; ${pin.lastError}` : pin.lastError;
          return slot;
        }
        if (pin.phase === 'acked') return slot;
        if (!refused) {
          pin.phase = 'landed';
          pin.landedAt ??= nowIso;
          delete pin.lastError;
          if (slot.held.length && !scheduleReport) rejection ??= STALE_OFFER;
        }
        if (rejection === NO_OFFER && !pin.done && pin.offerId && !scheduleReceipt(pin)) rejection = null;
        if (rejection) {
          pin.lastError = rejection;
          return refused ? release(slot) : slot;
        }
        if (pin.done) {
          report = true;
          slot.reporting = token;
          // Write before invoking the original argv. A lost answer is not permission to run it again.
          if (scheduleReport) {
            slot.scheduleReport = scheduleReport;
            pin.lastError = 'the original schedule receipt was requested but has not been confirmed';
          }
        } else if (refused) return release(slot, true);
        else {
          pin.phase = 'acked';
          pin.ackedAt = nowIso;
        }
        return slot;
      });
      if (report) {
        const result = await reportWake(deps, problems, rec.done, reason);
        const error = receiptError(result, rec, refused);
        updateRecord(remote.state, occurrence, (slot) => {
          if (slot?.reporting !== token || slot.pin?.wakeId !== rec.wakeId) throw new Error(STALE_OFFER);
          const stale = !currentOffer(slot) || scheduleChanged(slot, observed);
          delete slot.reporting;
          if (stale) rejection = scheduleReport ? 'the schedule or its landing changed before the receipt was confirmed' : STALE_OFFER;
          else if (error) rejection = `could not report this offer: ${error}`;
          if (refused && !(scheduleReport && rejection)) {
            if (error === REJECTED_RECEIPT && rec.manifest.generation === undefined) {
              (slot.declined ??= []).push(payloadDigest(JSON.stringify(rec.done)));
            }
            return release(slot, !stale);
          }
          if (error === REJECTED_RECEIPT || (scheduleReport && error) || stale) slot.pin.rejected = true;
          if (rejection) slot.pin.lastError = rejection;
          else {
            if (scheduleReport) {
              slot.scheduleSettlement = { id: rec.manifest.id, retired: slot.held };
              slot.held = [];
              delete slot.pin.lastError;
            }
            slot.pin.phase = 'acked';
            slot.pin.ackedAt = nowIso;
          }
          return slot;
        });
      }
      if (refused) {
        if (!rejection) problems.push(`could not deliver a wake: ${reason}`);
        decide(rec, 'undeliverable', reason, wake);
      }
      if (rejection) return hold(where, rejection, wake, rec);
      if (!refused && rec.phase !== 'acked' && observed?.pin) {
        if (wake) state.lastDelivered += 1;
        decide(rec, 'delivered', `landed in ${where} (wake ${shortId(rec.wakeId)})`, wake);
      }
    } catch (error) {
      hold(where, error.message, wake);
    } finally {
      if (legacySend) {
        try {
          updateRecord(remote.state, occurrence, (slot) => {
            if (slot?.legacySending !== token) return;
            delete slot.legacySending;
            return slot;
          });
        } catch (error) { hold(where, error.message, wake, rec); }
      }
    }
  };

  // Observe the whole poll before awaiting a session list or any other delivery. Those waits must not extend
  // the authority of an earlier poll whose SSH or callback is still in flight.
  const prepare = (wakes) => {
    const batches = Map.groupBy(wakes, (wake) => wake.occurrence);
    const records = stateDir ? readRecords(stateDir) : [];
    for (const offer of conflictingSchedules(wakes, records, (id) => scheduleBound(stateDir, id))) {
      const { occurrence } = offer;
      const missing = missingScheduleProof(offer);
      if (!remote?.state || !occurrence || (missing && !readRecord(stateDir, occurrence))) {
        unroutable.add(offer);
        if (occurrence) jobs.set(occurrence, null);
        hold('a schedule', missing ? 'the Desk schedule callback uses a UUID without its required receipt protocol' : CONFLICTING_SCHEDULE, offer);
      } else if (!jobs.has(occurrence)) {
        reserve(occurrence, batches.get(occurrence), !batches.has(occurrence), true);
        jobs.set(occurrence, null);
      }
    }
    for (const [occurrence, batch] of batches) {
      if (!occurrence || jobs.has(occurrence)) continue;
      const prior = stateDir && readRecord(stateDir, occurrence);
      if (prior?.scheduleRetirement) {
        jobs.set(occurrence, null);
        continue;
      }
      const schedules = batch.filter(scheduleReceipt);
      if (schedules.length) {
        try {
          if (prior && !remote?.state) throw new Error('the original remote record cannot be checked by this runner');
          const claims = schedules.map((wake) => bindScheduleOccurrence(stateDir, wake));
          bindings.set(occurrence, () => claims.every((matches) => matches()));
        } catch (error) {
          hold(`occurrence ${shortId(occurrence)}`, `cannot verify the schedule receipt: ${error.message}`, schedules[0]);
          if (prior && remote?.state) reserve(occurrence, batch, true, true);
          jobs.set(occurrence, null);
          continue;
        }
      }
      if (!remote?.state) continue;
      if (!prior && remote.configError) {
        hold(`occurrence ${shortId(occurrence)}`, `${remote.configError}; fix remote.json, and the next pass delivers it`, batch[0]);
        jobs.set(occurrence, null);
      } else if (prior || batch.some((wake) => hostOf(sessionOf(wake)))) {
        jobs.set(occurrence, reserve(occurrence, batch, !!prior));
      }
    }
    if (!remote?.state) return;
    for (const rec of records) {
      if (rec.runner !== runner.name || rec.phase === 'acked' || rec.blocked || jobs.has(rec.occurrence)) continue;
      const job = reserve(rec.occurrence, null, true);
      if (job) checks.push(job);
    }
  };

  const authorized = (wake) => {
    const matches = bindings.get(wake.occurrence);
    if (!matches || matches()) return true;
    hold('a schedule', 'the schedule receipt lost its occurrence binding; delivery cannot be confirmed', wake);
    return false;
  };

  const sendLocal = async (wake, session, message, options) => {
    if (!authorized(wake)) return null;
    const beforeSend = bindings.get(wake.occurrence);
    if (beforeSend) options = { ...options, beforeSend };
    const sent = await deps.send(session, message, runner.delivery ?? 'immediate', wake.replaces, ...(options ? [options] : []))
      .catch((error) => ({ ok: false, error: error.message }));
    return authorized(wake) ? sent : null;
  };

  const deliver = async (wake, resolveTarget) => {
    if (unroutable.has(wake) || jobs.get(wake.occurrence) === null || !authorized(wake)) return true;
    if (!remote?.state) return false;
    if (!wake.occurrence) {
      const session = sessionOf(wake);
      const host = hostOf(session);
      if (!host) return false;
      hold(`${shortId(session)} on ${host}`, 'a wake for a session on another Mac needs its schedule\'s occurrence id (wake.occurrence); nothing was sent', wake);
      return true;
    }
    if (!jobs.has(wake.occurrence)) {
      if (!readRecord(remote.state, wake.occurrence)) return false;
      hold(`occurrence ${shortId(wake.occurrence)}`, 'another pass reserved this wake', wake);
      return true;
    }
    const job = jobs.get(wake.occurrence);
    jobs.set(wake.occurrence, null);
    if (job) await settleOne(job, resolveTarget);
    return true;
  };
  const settle = async () => { for (const job of checks) await settleOne(job); };
  return { prepare, deliver, settle, authorized, sendLocal };
}

// Runs the runners named in `only` (all by default) at the same time, so a slow one never holds up the rest, and writes their states.
// Each state goes into the file as it is when the runner ends, so runners that finish at different times keep each other's states.
// A runner dropped from the config loses its state.
export async function runWakeRunners(stateDir, runners, deps, only) {
  const file = wakeStateFile(stateDir);
  const before = readJson(file, {});
  const chosen = runners.filter((runner) => !only || only.has(runner.name));
  const ended = new Map();
  if (!chosen.length) writeJson(file, Object.fromEntries(runners.map((r) => [r.name, before[r.name] ?? {}])));
  await Promise.all(chosen.map(async (runner) => {
    let recorded = [];
    const runnerSpecificDeps = {
      state: stateDir,
      ...deps,
      onDecisions: (entries) => {
        recorded = entries;
        if (typeof deps.onDecisions === 'function') deps.onDecisions(entries);
      },
    };
    const state = await runWakeRunner(runner, runnerSpecificDeps, before[runner.name]);
    ended.set(runner.name, state);
    const stored = readJson(file, {});
    writeJson(file, Object.fromEntries(runners.map((r) => [r.name, ended.get(r.name) ?? stored[r.name] ?? {}])));
    if (recorded.length) recordWakeDecisions(stateDir, recorded);
  }));
  return Object.fromEntries(runners.map((runner) => [runner.name, ended.get(runner.name) ?? before[runner.name] ?? {}]));
}

export const WAKE_PASS_WAIT_MS = 20000;
const inflight = new WeakMap();

// The watch's pass: starts the runners that are due, each at its own everySeconds, at the same time, and returns the states of those
// that finished within WAKE_PASS_WAIT_MS. A runner still going then carries on in the background and is not started again until it ends,
// so a runner that takes minutes (a wake to a session that loads slowly) never delays the others' next poll.
// `due` remembers each runner's next run between passes.
export async function runDueWakes(d, runners, due, now = d.now(), waitMs = WAKE_PASS_WAIT_MS, run = runCommand) {
  const busy = inflight.get(due) ?? inflight.set(due, new Set()).get(due);
  const ready = new Set(runners.filter((runner) => (due.get(runner.name) ?? 0) <= now && !busy.has(runner.name)).map((runner) => runner.name));
  const ran = {};
  const runs = [...ready].map((name) => {
    busy.add(name);
    return runWakeRunners(d.state, runners, runnerDeps(d, now, run), new Set([name]))
      .then((states) => { ran[name] = states[name]; })
      .catch(() => {})
      .finally(() => busy.delete(name));
  });
  let timer;
  if (runs.length) await Promise.race([Promise.all(runs), new Promise((resolve) => { timer = setTimeout(resolve, waitMs); })]);
  clearTimeout(timer);
  for (const runner of runners) if (ready.has(runner.name)) due.set(runner.name, now + runner.everySeconds * 1000);
  for (const name of [...due.keys()]) if (!runners.some((runner) => runner.name === name)) due.delete(name);
  return ran;
}

// Validate link components before cleanLine can turn a malformed repository into a plausible one.
function previewRepo(repo) {
  const match = typeof repo === 'string' && /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/([\w.-]{1,100})$/i.exec(repo);
  if (match && !/^\.{1,2}$|\.git$/i.test(match[1])) return repo;
}

function claimTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return NaN;
  const ms = Date.parse(value);
  // Date.parse normalizes dates such as February 30.
  const day = value.slice(0, 10);
  return Number.isFinite(ms) && new Date(day).toISOString().startsWith(day) ? ms : NaN;
}

function previewClaims({ repo, events = [] }) {
  const claims = [];
  let invalidClaims = 0;
  for (const event of events) {
    if (event?.carryOn === undefined) continue;
    const { number, seenAt, carryOn } = event;
    const { id, at, commit, handoff } = carryOn ?? {};
    const quietMs = claimTime(seenAt) - claimTime(at);
    if (!repo || !Number.isSafeInteger(number) || number <= 0 || !Number.isSafeInteger(id) || id <= 0
      || !Number.isFinite(quietMs) || quietMs < 0
      || (commit !== undefined && (typeof commit !== 'string' || !/^[a-f0-9]{40}$/.test(commit)))
      || (handoff !== undefined && (typeof handoff !== 'string' || !/^[a-f0-9]{64}$/.test(handoff)))) {
      invalidClaims++;
      continue;
    }
    const link = commit ? `commit/${commit}` : `issues/${number}#issuecomment-${id}`;
    claims.push({ number, seenAt, quietSeconds: Math.floor(quietMs / 1000), hasHandoff: handoff !== undefined, url: `https://github.com/${repo}/${link}` });
  }
  return { ...(claims.length ? { claims } : {}), ...(invalidClaims ? { invalidClaims } : {}) };
}

export function previewClaimLines({ repo, claims = [], invalidClaims }) {
  const lines = claims.map(({ number, seenAt, quietSeconds, hasHandoff, url }) =>
    `    ${repo}#${number}: ${hasHandoff ? 'handoff ready for review' : 'check claim'}; status quiet ${delayLabel(quietSeconds)} at ${seenAt}  ${url}`);
  if (invalidClaims) lines.push(`    Skipped ${invalidClaims} invalid claim${invalidClaims === 1 ? '' : 's'}. Check the runner's issue events.`);
  return lines;
}

// What each runner would deliver now, with nothing sent or reported: `shepherd wakes poll` when wakes.json is off.
export async function planWakes(runners, run = runCommand) {
  const plans = [];
  for (const runner of runners) {
    const setup = runner.pickups && pickupSource(runner).problem;
    if (setup) {
      plans.push({ name: runner.name, error: `${UNPOLLED}: ${setup}`, wakes: [], status: [] });
      continue;
    }
    const ran = await run(runner.command, WAKE_TIMEOUT_MS);
    if (!ran.ok) {
      plans.push({ name: runner.name, error: ran.error ?? 'the command failed', wakes: [], status: [] });
      continue;
    }
    try {
      const out = parseWakeOutput(ran.stdout, { preview: true, pickups: Boolean(runner.pickups) });
      plans.push({
        name: runner.name,
        error: [out.deliveryError, out.pickupProblem?.error].filter(Boolean).join('. ') || null,
        ...(out.deliveryError && { deliveryBlocked: true }),
        status: out.status,
        ...(out.decisions.length ? { decisions: out.decisions } : {}),
        ...(out.pickups?.length ? { pickups: out.pickups.map((offer) => ({ repo: previewRepo(offer?.repo) ?? null, number: Number.isSafeInteger(offer?.number) ? offer.number : null })) } : {}),
        wakes: out.wakes.map((wake) => {
          const role = wake.role ?? (wake.session ? undefined : runner.role);
          const session = wake.session ?? (wake.role ? null : runner.session ?? null);
          const fallback = wake.fallback ?? (wake.fallbackRole ? undefined : runner.fallback);
          const fallbackRole = wake.fallbackRole ?? (wake.fallback ? undefined : runner.fallbackRole);
          const runnerCutovers = matchingRunnerCutovers(wake, runner);
          return {
            session,
            ...(wake.name !== undefined ? { name: wake.name } : {}),
            ...(role !== undefined ? { role } : {}),
            ...(fallback !== undefined ? { fallback } : {}),
            ...(fallbackRole !== undefined ? { fallbackRole } : {}),
            ...(wake.cutover !== undefined ? { cutover: wake.cutover } : {}),
            ...(runnerCutovers.length ? { cutovers: runnerCutovers } : {}),
            ...(wake.repo !== undefined ? { repo: wake.repo } : {}),
            ...(wake.seenAt !== undefined ? { seenAt: wake.seenAt } : {}),
            ...previewClaims(wake),
            message: wake.message,
            replaces: wake.replaces ?? null,
          };
        }),
      });
    } catch (error) {
      plans.push({ name: runner.name, error: error.message, wakes: [], status: [] });
    }
  }
  return plans;
}

// One `shepherd wakes` line per runner (last run, wakes delivered, open wakes, last error), then the lines its command reported,
// the open shared pickups, and optionally the recent wake decisions.
export function wakeStatusLines(runners, states, now, decisions = [], pickups = []) {
  const runnerLines = runners.flatMap((runner) => {
    const state = states[runner.name];
    if (!state?.lastRunAt) return [`wake runner ${runner.name}: not run yet`];
    const delivered = state.lastWakes === undefined ? '' : `, ${state.lastDelivered}/${state.lastWakes} wake${state.lastWakes === 1 ? '' : 's'} delivered`;
    const open = Object.keys(state.open ?? {}).length;
    const openLabel = open ? `, ${open} open` : '';
    const age = Number.isFinite(Date.parse(state.lastErrorAt)) ? ` (${ago(state.lastErrorAt, now)})` : '';
    return [`wake runner ${runner.name}: ran ${ago(state.lastRunAt, now)}${delivered}${openLabel}${state.lastError ? `, last error: ${state.lastError}${age}` : ''}`, ...(state.status ?? [])];
  });
  const decisionLines = Array.isArray(decisions) ? decisions.map(formatWakeDecision) : [];
  return [...runnerLines, ...pickupLines(pickups), ...decisionLines];
}

export const readWakeStates = (stateDir) => readJson(wakeStateFile(stateDir), {});

// How many wakes, across every runner, failed in the last windowMs because the app did not answer in time.
export function unansweredWakes(states, now, windowMs = 30 * MINUTE) {
  return Object.values(isRecord(states) ? states : {}).reduce((n, state) => n + (Array.isArray(state?.unanswered)
    ? state.unanswered.filter((at) => { const ms = now - Date.parse(at); return ms >= 0 && ms < windowMs; }).length
    : 0), 0);
}
