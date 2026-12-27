import fs from 'node:fs';
import path from 'node:path';
import { CHECK_FILE, MAX_CHECKS, checkDir, dispatchIds, suffix } from './delivery.mjs';
import { MAX_LINE_BYTES, promptHash } from './history.mjs';
import { historyFile } from './sessions.mjs';

const decoder = new TextDecoder('utf-8', { fatal: true });
const id = (s) => typeof s === 'string' && /^[a-z0-9-]{1,128}$/i.test(s);
const limit = 64 * 1024 * 1024;
const stamp = (s) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
class Gap extends Error {}
function requireRead(ok, reason = 'read-error') {
  if (!ok) throw new Gap(reason);
}
const cause = (error) => error instanceof Gap ? error.message : 'read-error';

function regular(file, read) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    requireRead(stat.isFile() && stat.nlink === 1 && stamp(stat) === stamp(fs.lstatSync(file)));
    const value = read(fd, stat);
    requireRead(stamp(stat) === stamp(fs.fstatSync(fd)) && stamp(stat) === stamp(fs.lstatSync(file)), 'changed');
    return value;
  } finally { fs.closeSync(fd); }
}

function receipt(d, name, read) {
  const raw = regular(path.join(checkDir(d), name), (fd, stat) => {
    requireRead(stat.size <= 16 * 1024, 'record-limit');
    return decoder.decode(read(fd, 0, stat.size));
  });
  const check = JSON.parse(raw);
  const { session_id, request_id, message_id, sent_at, status, delivery_state, effective_delivery_mode, cursor } = check;
  requireRead(id(session_id) && id(request_id) && (message_id === undefined || id(message_id))
    && typeof sent_at === 'string' && sent_at.length === 24 && new Date(sent_at).toJSON() === sent_at
    && typeof check.marked === 'boolean' && typeof check.hash === 'string' && /^[a-f0-9]{64}$/.test(check.hash)
    && ['enqueue', 'immediate'].includes(effective_delivery_mode)
    && ((delivery_state === 'accepted' && ['accepted', 'queued'].includes(status)) || (delivery_state === 'unknown' && status === 'failed')), 'invalid-record');
  const key = suffix(d, session_id, request_id);
  requireRead(name === `${Date.parse(sent_at)}${key}`, 'foreign-or-conflicting');
  return { check, key, row: { session_id, request_id, stamp: promptHash(JSON.stringify([name, raw])), sent_at, status, delivery_state },
    offset: cursor?.offset, hits: 0, ambiguous: false };
}

function observe(entry, event, hash, timestamp, marker) {
  const { check } = entry;
  const { data } = event;
  const ids = [dispatchIds(data, check), dispatchIds(event, check)];
  const same = hash === check.hash;
  const linked = [event, data].some((v) => [v.requestId, v.request_id].includes(check.request_id)
    || (check.message_id && [v.messageId, v.message_id].includes(check.message_id)));
  const marked = marker === check.request_id;
  if (!same && !linked && !marked) return;
  if (!same || entry.sharedMessage || ids.includes('conflict') || timestamp < Date.parse(check.sent_at)
    || [event.sessionId, event.session_id, data.sessionId, data.session_id].some((s) => s != null && s !== check.session_id)
    || (check.marked ? !marked : !linked)) {
    entry.ambiguous = true;
    return false;
  }
  entry.hits++;
  return true;
}

// One pass per destination, starting at the earliest saved cursor. Never read past the shared byte allowance.
function history(d, entries, read) {
  const session = entries[0].row.session_id;
  const file = historyFile(d.copilotHome, session);
  for (const dir of [d.copilotHome, path.dirname(path.dirname(file)), path.dirname(file)]) requireRead(fs.lstatSync(dir).isDirectory());
  regular(file, (fd, stat) => {
    const boundaries = new Map([[0, true]]);
    const active = entries.filter(({ check, offset, row }) => {
      const identity = check.cursor?.identity;
      if (Number.isSafeInteger(offset) && offset >= 0 && offset <= stat.size
        && (identity === `${stat.dev}:${stat.ino}` || (identity === null && offset === 0))) {
        if (!boundaries.has(offset)) boundaries.set(offset, read(fd, offset - 1, 1)[0] === 10);
        if (boundaries.get(offset)) return true;
      }
      row.reason = 'invalid-cursor';
      return false;
    });
    if (!active.length) return;
    let start = Math.min(...active.map((e) => e.offset));
    let parts = [], bytes = 0, identified = false;
    for (let pos = start; pos < stat.size;) {
      const chunk = read(fd, pos, Math.min(16 * 1024, stat.size - pos, MAX_LINE_BYTES + 1 - bytes));
      for (let i = 0; i < chunk.length;) {
        const end = chunk.indexOf(10, i);
        const part = chunk.subarray(i, end < 0 ? chunk.length : end);
        bytes += part.length;
        requireRead(bytes <= MAX_LINE_BYTES, 'event-limit');
        if (end < 0) { parts.push(part); break; }
        const line = parts.length ? Buffer.concat([...parts, part], bytes) : part;
        bytes = 0;
        parts = [];
        if (line.length) {
          const event = JSON.parse(decoder.decode(line));
          const { type, data, agentId, timestamp } = event;
          requireRead(typeof type === 'string' && type && (agentId === undefined || id(agentId)), 'invalid-event');
          if (agentId === undefined && (type === 'session.start' || type === 'session.resume')) {
            requireRead(data?.sessionId === session, 'wrong-session');
            identified = true;
          }
          if (agentId === undefined && type === 'user.message') {
            requireRead(typeof data?.content === 'string' && data.content.isWellFormed() && typeof timestamp === 'string' && Number.isFinite(Date.parse(timestamp)), 'invalid-event');
            const hash = promptHash(data.content);
            const marker = /<!-- shepherd-request: ([a-z0-9-]{1,128}) -->$/i.exec(data.content.split('\n', 1)[0])?.[1];
            const matches = [];
            for (const entry of active) {
              if (entry.offset > start) continue;
              if (!entry.check.cursor.identity && !identified) entry.row.reason = 'wrong-session';
              if (observe(entry, event, hash, Date.parse(timestamp), marker)) matches.push(entry);
            }
            if (matches.length > 1) for (const entry of matches) entry.ambiguous = true;
          }
        }
        start = pos + end + 1;
        i = end + 1;
      }
      pos += chunk.length;
    }
    requireRead(!bytes, 'partial-line');
    for (const { row, check } of active) if (!check.cursor.identity && !identified) row.reason = 'wrong-session';
  });
}

export function readRetained(d) {
  let bytesRead = 0;
  const reasons = new Set(d.priorGap ? ['prior-gap'] : []);
  const entries = new Map();
  const messages = new Map();
  const expected = d.targets && new Map(d.targets.map((row) => [suffix(d, row.session_id, row.request_id), row]));
  const problems = new Map();
  const time = () => requireRead(Number(process.hrtime.bigint()) / 1e6 < d.deadline, 'deadline');
  const read = (fd, at, size) => {
    time();
    const count = Math.min(size, limit - bytesRead);
    requireRead(count > 0, 'byte-limit');
    const buf = Buffer.allocUnsafe(count);
    const n = fs.readSync(fd, buf, 0, count, at);
    bytesRead += n;
    requireRead(count === n);
    requireRead(count === size, 'byte-limit');
    return buf;
  };
  let incomplete = false;
  try {
    const dir = checkDir(d);
    requireRead(fs.lstatSync(d.state).isDirectory() && fs.lstatSync(dir).isDirectory());
    const initial = stamp(fs.lstatSync(dir));
    const listing = fs.opendirSync(dir, { bufferSize: 1 });
    try {
      const seen = new Set();
      for (let i = 0; ; i++) {
        time();
        const item = listing.readSync();
        if (!item) break;
        requireRead(i < MAX_CHECKS, 'record-limit');
        const { name } = item;
        if (!CHECK_FILE.test(name)) { reasons.add('invalid-record'); continue; }
        const key = name.slice(name.indexOf('-'));
        if (seen.has(key)) problems.set(key, 'conflicting');
        seen.add(key);
        try {
          const entry = receipt(d, name, read);
          // New checks can dispute the old message ID, but never expand the requested set or its histories.
          if (entry.check.message_id) {
            const message = JSON.stringify([entry.check.session_id, entry.check.message_id]);
            const other = messages.get(message);
            if (other) other.sharedMessage = entry.sharedMessage = true;
            else messages.set(message, entry);
          }
          if (expected?.has(key) && expected.get(key).stamp !== entry.row.stamp) problems.set(key, 'conflicting');
          if (!entries.has(key)) entries.set(key, entry);
        } catch (error) {
          reasons.add(cause(error));
          if (!problems.has(key)) problems.set(key, cause(error));
        }
      }
    } finally { listing.closeSync(); }
    requireRead(initial === stamp(fs.lstatSync(dir)), 'changed');
  } catch (error) {
    reasons.add(cause(error));
    incomplete = true;
    for (const key of (expected ?? entries).keys()) problems.set(key, 'incomplete-inventory');
  }
  const groups = new Map();
  const rows = [];
  for (const [key, original] of expected ?? entries) {
    const entry = entries.get(key);
    const problem = problems.get(key);
    if (problem || !entry) {
      const reason = problem ?? 'expired-or-missing';
      const ambiguous = ['conflicting', 'foreign-or-conflicting'].includes(reason);
      rows.push({ ...(expected ? original : entry.row), history: ambiguous ? 'ambiguous' : 'unavailable', reason });
      continue;
    }
    rows.push(entry.row);
    const session = entry.row.session_id;
    if (!groups.has(session)) groups.set(session, []);
    groups.get(session).push(entry);
  }
  for (const batch of groups.values()) {
    try { time(); history(d, batch, read); }
    catch (error) { for (const entry of batch) entry.row.reason = cause(error); }
    for (const { row, hits, ambiguous } of batch) {
      if (row.reason) row.history = 'unavailable';
      else if (ambiguous || hits > 1) { row.history = 'ambiguous'; row.reason = 'conflicting'; }
      else row.history = hits ? 'received' : 'not_observed';
    }
  }
  for (const row of rows) if (row.reason) reasons.add(row.reason);
  return { rows, scan: incomplete && !entries.size ? 'unavailable' : reasons.size ? 'partial' : 'complete', reasons: [...reasons], bytesRead };
}

if (process.argv[1] === import.meta.filename && process.send) {
  process.once('message', (options) => process.send(readRetained(options), () => process.disconnect()));
}
