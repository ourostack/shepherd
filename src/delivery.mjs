import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { observeCliMail } from './cli-mail.mjs';
import { promptHash, readFrom, readTail, TAIL_BYTES } from './history.mjs';
import { parseLines, tailFacts } from './rows.mjs';
import { readPending } from './store.mjs';

const PROBE_MS = 250;
const MAX_CHECKS = 1024;
const ID = /^[a-z0-9-]+$/i;
const CHECK_FILE = /^\d+-[a-f0-9]{64}\.json$/;
const checkDir = (d) => path.join(d.state, 'send-checks');
const suffix = (d, id, ref) => `-${promptHash(JSON.stringify([path.resolve(d.copilotHome), id, ref]))}.json`;
const checkFiles = (dir) => fs.readdirSync(dir).filter((name) => CHECK_FILE.test(name));
export { CHECK_FILE, MAX_CHECKS, checkDir, suffix };

// Only these short-lived observations expire. The retry key's reservation
// lives separately and never becomes eligible to send again.
export function saveCheck(d, check) {
  const dir = checkDir(d);
  fs.mkdirSync(dir, { mode: 0o700, recursive: true });
  const name = `${Date.parse(check.sent_at)}${suffix(d, check.session_id, check.request_id)}`;
  fs.writeFileSync(path.join(dir, name), JSON.stringify(check), { flag: 'wx', mode: 0o600 });
  const files = checkFiles(dir);
  if (files.length > MAX_CHECKS) {
    for (const old of files.sort().slice(0, -MAX_CHECKS)) fs.rmSync(path.join(dir, old), { force: true });
  }
}

export async function checkDelivery(d, id, ref) {
  const missing = { ok: false, receipt_state: 'unavailable', error: 'No matching enqueue receipt. Use the full session and request IDs from the send on the destination machine. Do not resend on missing evidence.' };
  if (typeof id !== 'string' || !ID.test(id) || typeof ref !== 'string' || !ID.test(ref)) return missing;
  let check;
  try {
    const dir = checkDir(d);
    const end = suffix(d, id, ref);
    const name = checkFiles(dir).find((f) => f.endsWith(end));
    if (!name) return missing;
    check = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') d.log?.(`could not read the enqueue receipt (${error.code ?? 'invalid receipt'})`);
    return missing;
  }
  if (check?.session_id !== id || check.request_id !== ref || !Number.isFinite(Date.parse(check.sent_at))
    || !/^[a-f0-9]{64}$/.test(check.hash)) return missing;
  const { sent_at, message_id, delivery_state, status, effective_delivery_mode } = check;
  const observation = await observeDelivery(d, check);
  return { ok: !['unavailable', 'ambiguous'].includes(observation.receipt_state), session_id: id, request_id: ref, message_id,
    sent_at, status, delivery_state, effective_delivery_mode, ...observation };
}

// Ask on one connection. Only each request's own answer counts; an absent
// queue is different from a queue the app explicitly reported empty.
export async function sessionActivity(d, id, waitMs, checkRuntime = false) {
  const requests = ['get_session_queue'];
  if (checkRuntime) requests.push('probe_session_liveness');
  const frames = requests.map((type) => ({ type, session_id: id, request_id: randomUUID() }));
  const mine = (reply) => frames.some((f) => f.request_id === reply.request_id)
    && (reply.session_id === undefined || reply.session_id === id) && (reply.data?.session_id === undefined || reply.data.session_id === id);
  let replies;
  try {
    replies = await d.exchange(frames, {
      waitMs, keep: (r) => mine(r) || r.type === 'socket_error',
      done: (r, all) => r.type === 'socket_error' || frames.every((f) => all.some((x) => x.request_id === f.request_id)),
    });
  } catch (error) {
    d.log?.(`could not check the session queue (${error.code ?? 'socket unavailable'})`);
    return {};
  }
  const valid = (r) => !r.error && !r.error_code && r.ok !== false && r.success !== false && !r.partial && !r.truncated && !r.has_more && !r.next_cursor;
  const [queue, live] = frames.map((f) => replies.find((r) => mine(r) && r.request_id === f.request_id && valid(r) && (!r.data || valid(r.data))));
  const data = queue?.data;
  const steeringValid = (data?.in_flight_steering_count === undefined || (Number.isSafeInteger(data.in_flight_steering_count) && data.in_flight_steering_count >= 0))
    && (data?.steering_messages === undefined || Array.isArray(data.steering_messages));
  // Steering cannot prove an empty queue, but must not hide an already queued delivery.
  const items = ['session_queue', 'command_result'].includes(queue?.type)
    && steeringValid && Array.isArray(data?.items) && data.items.every((item) => typeof item?.kind === 'string')
    && (data.items.length > 0 || (!data.in_flight_steering_count && !data.steering_messages?.length)) ? data.items : undefined;
  const idle = live?.type === 'session_liveness_result' && live.status === 'responsive' && live.is_running === false;
  return { items, idle, live };
}

// A completed async tool call can leave a shell running after the last
// answer. Only the app can tell us whether the runtime still has work.
function recentFacts(file, id, size) {
  return recentHistoryFacts(readTail(file, TAIL_BYTES), id, size);
}

export function recentHistoryFacts(lines, id, size) {
  if (lines.at(-1) !== '') return null;
  const events = parseLines(lines);
  if (events.length !== lines.filter(Boolean).length || events.some((e) => typeof e.type !== 'string'
    || (e.agentId === undefined && ['session.start', 'session.resume'].includes(e.type) && e.data?.sessionId && e.data.sessionId !== id))) return null;
  // Work can outlive many turns. A clipped tail cannot rule out an earlier
  // permission, tool or background agent unless we saw this runtime start.
  let complete = size <= TAIL_BYTES;
  const pending = new Set();
  for (const { type, agentId, data } of events) {
    if (agentId === undefined && ['session.start', 'session.resume', 'session.shutdown'].includes(type)) {
      pending.clear();
      complete = type !== 'session.shutdown';
    }
    if (type === 'subagent.started') pending.add(agentId ?? data?.toolCallId);
    if (type === 'subagent.completed' || type === 'subagent.failed') pending.delete(agentId ?? data?.toolCallId);
    if (type === 'external_tool.requested') pending.add(data?.toolCallId);
    if (type === 'external_tool.completed') pending.delete(data?.toolCallId);
  }
  const facts = tailFacts(events);
  return { ...facts, turnEnded: complete && !pending.size && facts.turnEnded, turnActive: pending.size > 0 || facts.turnActive };
}

export function checkpoint(d, id) {
  try {
    const stat = fs.lstatSync(d.historyPath(id), { throwIfNoEntry: false });
    if (!stat) return { offset: 0, identity: null };
    if (stat.isFile()) return { offset: stat.size, identity: `${stat.dev}:${stat.ino}`, mtime: stat.mtimeMs };
  } catch (error) {
    d.log?.(`could not check the target history (${error.code ?? 'unavailable'})`);
  }
  return null;
}

export async function canSendNow(d, row, remaining, size) {
  if (row.remote || row.awaiting || remaining <= 1) return false;
  if (!recentFacts(d.historyPath(row.id), row.id, size)?.turnEnded) return false;
  const { idle, items } = await sessionActivity(d, row.id, Math.min(PROBE_MS, Math.floor(remaining / 2)), true);
  return idle && items?.length === 0;
}

export function stillIdle(d, id, before, current) {
  return before?.identity && current?.identity === before.identity && current.offset === before.offset
    && current.mtime === before.mtime && !readPending(d)[id];
}

export function dispatchIds(data, check) {
  const requests = [data.requestId, data.request_id].filter((id) => id != null);
  const messages = [data.messageId, data.message_id].filter((id) => id != null);
  if (requests.some((id) => id !== check.request_id) || (check.message_id && messages.some((id) => id !== check.message_id))) return 'conflict';
  return requests.length || (check.message_id && messages.length) ? 'matched' : 'unknown';
}

function match(check, data, text) {
  if (typeof text !== 'string' || promptHash(text) !== check.hash) return 'different';
  const ids = dispatchIds(data, check);
  if (ids === 'conflict') return 'different';
  // The source's tool-call ID establishes provenance, not a unique dispatch.
  return ids === 'matched' || check.marked ? 'matched' : 'ambiguous';
}

// The queue's item ID is not a socket message ID. Match the whole payload,
// including its unique send label, and reject any conflicting app IDs.
export function historyMatches(d, check) {
  const { session_id: id, cursor } = check;
  const before = checkpoint(d, id);
  if (!cursor || !before?.identity || (cursor.identity && before.identity !== cursor.identity)
    || !Number.isSafeInteger(cursor.offset) || cursor.offset < 0 || before.offset < cursor.offset) return {};
  const file = d.historyPath(id);
  const facts = recentFacts(file, id, before.offset);
  if (!facts) return {};
  const activity = facts.awaiting ? `waiting_for_${facts.awaiting}` : facts.turnEnded ? 'turn_ended' : facts.turnActive ? 'work_in_progress' : 'unknown';
  let hits = 0, offset = cursor.offset, skipped = false, ambiguous = false;
  try {
    while (offset < before.offset && offset - cursor.offset < 64 * 1024 * 1024) {
      const batch = readFrom(file, offset, Math.min(TAIL_BYTES, before.offset - offset), undefined, () => { skipped = true; }, true);
      if (skipped || batch.offset <= offset) return { activity };
      offset = batch.offset;
      const events = parseLines(batch.lines);
      if (events.length !== batch.lines.filter(Boolean).length) return { activity };
      for (const event of events) {
        if (event.agentId !== undefined) continue;
        if (event.type === 'session.start' && event.data?.sessionId && event.data.sessionId !== id) return {};
        if (event.type !== 'user.message' || !(Date.parse(event.timestamp) >= Date.parse(check.sent_at))) continue;
        const found = match(check, event.data, event.data?.content);
        if (found === 'matched') hits++;
        if (found === 'ambiguous') ambiguous = true;
      }
    }
  } catch (error) {
    d.log?.(`could not check receipt in the target history (${error.code ?? 'unavailable'})`);
    return { activity };
  }
  const after = checkpoint(d, id);
  if (after?.identity !== before.identity || after.offset < offset || offset < before.offset) return { activity };
  return { activity, hits, ambiguous };
}

export async function observeDelivery(d, check, remaining = PROBE_MS) {
  if (check.cli) return observeCliMail(d, check);
  const { activity, hits, ambiguous } = historyMatches(d, check);
  const { items } = !hits && remaining > 0 ? await sessionActivity(d, check.session_id, Math.min(PROBE_MS, remaining)) : {};
  const matches = items?.map((item) => item.kind === 'message' ? match(check, item, item.text ?? item.display_text) : 'different');
  const queued = matches?.flatMap((found, index) => found === 'matched' ? [index] : []);
  const checked = { checked_at: new Date(d.now()).toISOString(), history_activity: activity ?? 'unknown' };
  if (hits > 1 || queued?.length > 1) return { ...checked, receipt_state: 'ambiguous', receipt_note: 'More than one match. Do not resend.' };
  if (hits === 1) return { ...checked, receipt_state: 'received' };
  if (queued?.length === 1) return { ...checked, receipt_state: 'queued', ahead: queued[0] };
  if (ambiguous || matches?.includes('ambiguous')) return { ...checked, receipt_state: 'ambiguous', receipt_note: 'Matching text has no app ID tying it to this request. Do not resend.' };
  if (hits === undefined || !items) return { ...checked, receipt_state: 'unavailable', receipt_note: 'Shepherd could not check both the history and the queue for this request. Do not resend.' };
  return { ...checked, receipt_state: 'not_observed', receipt_note: 'Neither the history nor the queue showed an exact match for this request. Do not resend.' };
}
