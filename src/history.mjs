// Reads one session's history (its events.jsonl lines) and says what the session's agent loop was doing. Pure, except readTail.
import fs from 'node:fs';
import { createHash } from 'node:crypto';

export const TAIL_BYTES = 4 * 1024 * 1024;
export const READY = 'READY-TO-RESTART';
export const DEFER = 'DEFER';

const LOOP = new Set(['user.message', 'assistant.turn_start', 'assistant.message', 'assistant.turn_end', 'abort', 'session.task_complete',
  'tool.execution_start', 'tool.execution_complete', 'subagent.started', 'subagent.completed', 'external_tool.requested', 'external_tool.completed']);
const textOf = (r) => (typeof r === 'string' ? r : r?.content != null ? String(r.content) : JSON.stringify(r ?? ''));
const parse = (l) => { try { return JSON.parse(l); } catch { return null; } };

// The last `bytes` of a file as lines, without a partial first line (keepPartial keeps it, for a scan of plain text that
// a cut line cannot break). Missing file: no lines.
export function readTail(f, bytes = TAIL_BYTES, { keepPartial = false } = {}) {
  let fd;
  try {
    fd = fs.openSync(f, 'r');
    return readTailFrom(fd, fs.fstatSync(fd).size, bytes, { keepPartial });
  } catch { return []; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

// Keep every window of a fallback read on the same open file and at the same end offset.
export function readTailFrom(fd, size, bytes, { keepPartial = false, strict = false } = {}) {
  const len = Math.min(size, bytes);
  const buf = Buffer.alloc(len);
  const read = fs.readSync(fd, buf, 0, len, size - len);
  if (strict && read !== len) throw new Error('the history changed during the read');
  const lines = buf.toString('utf8').split('\n');
  return len < size && !keepPartial ? lines.slice(1) : lines;
}

// What `derive` reads off (kept per `kind`) a session's history, computed again only when the file changed or `valid(value, now)`
// stops holding. The resident watch asks about every session each pass, and reading and parsing megabytes of an idle one every
// minute burned a core. `d.historyStamp(id)` is { key, mtime } (a file's mtime and size); without it, or when the file is newer
// than `now`, nothing is kept or reused. The stamp is taken before the read, so a write in between only makes the next pass read again.
const derived = new WeakMap();
const cacheSlot = (d, id, kind) => `${kind}\0${d.copilotHome ?? ''}\0${d.historyPath?.(id) ?? ''}\0${id}`;
export function derivedFromHistory(d, id, now, kind, derive, valid = null) {
  const stamp = d.historyStamp?.(id);
  let cache = derived.get(d);
  if (!cache) derived.set(d, (cache = new Map()));
  const slot = cacheSlot(d, id, kind);
  const stampable = Boolean(stamp && stamp.key != null && typeof stamp.mtime === 'number' && stamp.mtime <= now);
  const hit = stampable ? cache.get(slot) : null;
  if (hit && hit.key === stamp.key && (!valid || valid(hit.value, now))) return hit.value;
  const value = derive(d.history(id));
  if (stampable && (!valid || valid(value, now))) cache.set(slot, { key: stamp.key, value });
  else cache.delete(slot);
  return value;
}

export const MAX_LINE_BYTES = 8 * 1024 * 1024;

// The complete lines of a file from byte `from` on, about `maxBytes` of them at most (the line that crosses it is read
// whole), and the byte offset they end at. A line over MAX_LINE_BYTES invokes onSkip and is cut short. Missing file:
// no lines, offset 0.
export function readFrom(f, from, maxBytes, chunkBytes = 256 * 1024, onSkip = () => {}, strict = false) {
  let fd;
  try { fd = fs.openSync(f, 'r'); } catch (error) {
    if (strict) throw error;
    return { lines: [], offset: 0 };
  }
  try {
    const size = fs.fstatSync(fd).size;
    const lines = [];
    let offset = Math.min(from, size);
    let pos = offset;
    let carry = Buffer.alloc(0);
    while (pos < size && offset - from < maxBytes) {
      const buf = Buffer.alloc(Math.min(chunkBytes, size - pos));
      fs.readSync(fd, buf, 0, buf.length, pos);
      pos += buf.length;
      const data = Buffer.concat([carry, buf]);
      const base = pos - data.length;
      let start = 0;
      let nl;
      while ((nl = data.indexOf(10, start)) >= 0) {
        lines.push(data.subarray(start, nl).toString('utf8'));
        start = nl + 1;
        offset = base + start;
        if (offset - from >= maxBytes) return { lines, offset };
      }
      carry = data.subarray(start);
      if (carry.length > MAX_LINE_BYTES) { onSkip(); carry = Buffer.alloc(0); offset = pos; }
    }
    return { lines, offset };
  } finally { fs.closeSync(fd); }
}

// Fold `step(value, line)` over every line of a history, however long. `read` is 'whole', or why nobody can tell: 'missing',
// 'compressed' or 'unreadable'. Pass the last answer as `seen` to read only what was added since.
const SCAN_BYTES = 16 * 1024 * 1024;
export function foldHistory(file, step, initial, seen = null) {
  try {
    const st = fs.statSync(file, { throwIfNoEntry: false });
    if (!st) return { read: fs.existsSync(`${file}.gz`) ? 'compressed' : 'missing', value: initial };
    if (!st.isFile()) return { read: 'unreadable', value: initial };
    const same = seen?.read === 'whole' && seen.ino === st.ino && seen.offset <= st.size;
    let offset = same ? seen.offset : 0;
    let settled = same ? seen.settled : initial;
    for (;;) {
      const batch = readFrom(file, offset, SCAN_BYTES, undefined, undefined, true);
      settled = batch.lines.reduce((value, line) => step(value, line), settled);
      if (batch.offset <= offset) break;
      offset = batch.offset;
    }
    // The last line may have no newline yet. It counts now, and is read again next time.
    const rest = readTail(file, Math.max(0, fs.statSync(file).size - offset), { keepPartial: true });
    return { read: 'whole', value: rest.reduce((value, line) => step(value, line), settled), settled, offset, ino: st.ino };
  } catch { return { read: 'unreadable', value: initial }; }
}

// Whether a person's stop still stands at the end of a whole history, however far back it is. Only a later message from a
// person lifts it: an app relaunch, the turn's own last events, autopilot's next prompt or another agent's message don't.
// `isAutomatic(text)` says whether Shepherd sent a message itself.
export function standingStop(file, seen = null, isAutomatic = () => false) {
  const now = foldHistory(file, (stopped, line) => stopAfter(stopped, line, isAutomatic), false, seen);
  return { ...now, stopped: now.value };
}

function stopAfter(stopped, line, isAutomatic) {
  if (!line.includes('"ab') && !line.includes('"user.message"')) return stopped;
  const e = parse(line);
  if (!e) return stopped || tornStop(line);
  if (e.agentId !== undefined) return stopped;
  if (e.type === 'user.message') return stopped && !fromPerson(e.data, isAutomatic);
  return stopped || (e.type === 'abort' && (!e.data?.reason || PERSON_ABORTS.has(e.data.reason)));
}

// The app's reasons for an abort somebody asked for, at the keyboard, from another device or through a tool. It uses others
// for its own, such as autopilot's credit limit.
const PERSON_ABORTS = new Set(['user_initiated', 'remote_command', 'user_abort']);

// How Shepherd's own automatic messages start, for those sent before it kept a note of each.
const AUTOMATIC_MESSAGE = new RegExp(`^(?:${[
  '\\[Relayed (?:at|by) ', '\\[(?:From|Forwarded, unverified) [^\\n]*, not the owner\\.', '\\[quota-balance\\] ',
  'The app was restarted at \\d', 'The app stopped while you were working ', 'Your loop stopped: ',
  'The session "[^\\n]*" has (?:a|reached a) ', 'These sessions have histories over ', 'I archived "', 'Morning sign-ins: ', 'Fallback \\(',
].join('|')})`);

// The app marks what autopilot, a skill or another agent sent.
export function fromPerson(data, isAutomatic) {
  if (data?.isAutopilotContinuation || data?.agentAuthored || (data?.source && data.source !== 'user')) return false;
  const text = typeof data?.content === 'string' ? data.content : '';
  return !AUTOMATIC_MESSAGE.test(text) && !text.includes('<!-- shepherd-wake: ') && !isAutomatic(text);
}

// A crash can cut a line short, and the next event can land on the same line. A stop anywhere on it is still a stop unless
// it names another reason in full.
function tornStop(line) {
  return line.split(/"type"\s*:\s*(?="ab)/).slice(1).some((rest) => {
    const reason = /^"abort"\s*,\s*"data"\s*:\s*\{\s*"reason"\s*:\s*"([a-z_]+)"/.exec(rest)?.[1];
    return !reason || PERSON_ABORTS.has(reason);
  });
}

// When the session's agent loop last did something (the time of its last loop event in these lines), or null.
export function lastTurnAt(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (!l) continue;
    const e = parse(l);
    if (e && LOOP.has(e.type) && Date.parse(e.timestamp || '') > 0) return Date.parse(e.timestamp);
  }
  return null;
}

// Older histories can record a person's stop without a reason.
export const isPersonAbort = (reason) => !reason || PERSON_ABORTS.has(reason);

// Was this session's agent loop working when its history ended? Mid-turn, between turns that asked for tools, with a
// subagent running, or waiting on an async shell or background agent that never reported back. A person's stop, a
// finished task and a plain finished turn are not work.
export function loopState(lines) {
  const { working, why } = loopDetails(lines);
  return { working, why };
}

// A sync wait can end because time ran out or a new message arrived.
const RUNNING_SHELL = /(?:^|\n)<command with shellId:\s*([^\s>"\\]+) (?:moved to background for a new user message\. It )?is still running\b/g;

// Keep shell commands local to the watch, out of public loop summaries.
export function loopDetails(lines) {
  let last = null, lastMsg = null, running = 0, finished = false;
  let shells = new Map(), agents = new Map();
  let overruns = new Set();
  const starts = new Map();
  for (const l of lines) {
    if (!l) continue;
    const e = parse(l);
    if (!e) continue;
    const d = e.data || {};
    if (e.type === 'session.start' || e.type === 'session.resume') { shells = new Map(); agents = new Map(); overruns = new Set(); starts.clear(); running = 0; }
    if (e.type === 'tool.execution_start') starts.set(d.toolCallId, d);
    if (e.type === 'tool.execution_complete') {
      const s = starts.get(d.toolCallId);
      starts.delete(d.toolCallId);
      const out = textOf(d.result);
      const terminal = /(?:^|\n)<shellId: ([^\s>"\\]+) completed with exit code -?\d+>\s*$/.exec(out)?.[1];
      // A terminal receipt wins over similar text printed by the command.
      const overrun = !terminal && s?.toolName === 'bash' && (s.arguments?.mode == null || s.arguments.mode === 'sync')
        ? [...out.matchAll(RUNNING_SHELL)].at(-1)?.[1] : null;
      if (s?.toolName === 'bash' && (s.arguments?.mode === 'async' || overrun)) {
        const id = overrun || (out.match(/shellId:\s*([^\s>"\\]+)/) || [])[1] || s.arguments?.shellId;
        if (id && (overrun || !/completed with exit code|has completed/i.test(out))) shells.set(String(id), {
          name: `shell "${s.arguments?.description || 'shell'}"`, command: s.arguments?.command,
        });
        if (overrun) overruns.add(String(id));
      }
      if (s && (s.toolName === 'read_bash' || s.toolName === 'stop_bash') && s.arguments?.shellId != null) {
        const id = String(s.arguments.shellId);
        const ended = overruns.has(id)
          ? (s.toolName === 'stop_bash' && d.success === true) || terminal === id
          : s.toolName === 'stop_bash' || /completed with exit code|has completed|no (such )?shell|not found|stopped/i.test(out);
        if (ended) { shells.delete(id); overruns.delete(id); }
      }
    }
    if (e.type === 'system.notification') {
      const k = d.kind || {};
      if (k.shellId != null && (!overruns.has(String(k.shellId)) || k.type === 'shell_completed')) {
        shells.delete(String(k.shellId)); overruns.delete(String(k.shellId));
      }
      if (k.agentId) agents.delete(k.agentId);
    }
    if (e.type === 'subagent.started' && d.executionMode === 'background') { agents.set(e.agentId || d.toolCallId, d.agentDisplayName || d.agentName || 'agent'); continue; }
    if ((e.type === 'subagent.completed' || e.type === 'subagent.failed') && agents.has(e.agentId || d.toolCallId)) { agents.delete(e.agentId || d.toolCallId); continue; }
    if (!LOOP.has(e.type)) continue;
    if (e.type === 'abort' && !isPersonAbort(d.reason)) continue;
    if (e.type === 'subagent.started') running++;
    if (e.type === 'subagent.completed') running = Math.max(0, running - 1);
    if (e.type === 'assistant.message') { lastMsg = e; finished = false; }
    if (e.type === 'session.task_complete') finished = true;
    if (e.type === 'user.message') { lastMsg = null; running = 0; finished = false; }
    last = e.type;
  }
  if (last === 'abort') return { working: false, why: 'stopped by the person' };
  const openShells = shells.size ? { owed: [...shells.values()] } : {};
  if (last === 'session.task_complete' || (last === 'assistant.turn_end' && finished)) return {
    working: false, why: 'task complete', ...openShells,
  };
  if (last === 'assistant.turn_end') {
    const asked = (lastMsg?.data?.toolRequests || []).length > 0;
    if (asked) return { working: true, why: 'between turns (its last turn called tools and no next turn started)', ...openShells };
    if (running > 0) return { working: true, why: `${running} subagent(s) still running`, ...openShells };
    if (shells.size || agents.size) {
      const owed = [...shells.values(), ...[...agents.values()].map((x) => ({ name: `background agent ${x}` }))];
      return { working: true, why: `waiting on ${owed.slice(0, 3).map((x) => x.name).join(', ')}`, owed };
    }
    return { working: false, why: 'its turn had ended' };
  }
  return last ? { working: true, why: `mid-turn (last ${last})`, ...openShells } : { working: false, why: 'no agent activity' };
}

// Did the last message to the session get no answer at all? An app that quits just after a message lands closes the turn it
// opened, so the turn looks finished although nothing was said in it.
export function unanswered(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    const e = lines[i] ? parse(lines[i]) : null;
    if (!e || e.agentId !== undefined) continue;
    if (e.type === 'user.message') return true;
    if (e.type === 'assistant.message' || e.type === 'session.task_complete' || (e.type === 'abort' && isPersonAbort(e.data?.reason))) return false;
  }
  return false;
}

// The background work a session had running when its history stops: sub-agents started and not completed, and async shell
// jobs started and not completed or stopped, counting only since its last start or resume (what an earlier run left is long
// dead). Each is { name, what } so a resume message can name it.
export function deadWork(lines) {
  let subagents = new Map(), shells = new Map();
  for (const l of lines) {
    if (!l || !/"type":"(subagent\.|tool\.execution_start|system\.notification|session\.(start|resume))/.test(l.slice(0, 60))) continue;
    const e = parse(l);
    const d = e?.data;
    if (!d) continue;
    if (e.type === 'session.start' || e.type === 'session.resume') { subagents = new Map(); shells = new Map(); }
    else if (e.type === 'subagent.started' && d.executionMode === 'background') subagents.set(d.toolCallId, { name: d.agentDisplayName || d.agentName || 'a subagent', what: d.agentDescription || null });
    else if (e.type === 'subagent.completed' || e.type === 'subagent.failed') subagents.delete(d.toolCallId);
    else if (e.type === 'tool.execution_start' && d.toolName === 'bash' && d.arguments?.mode === 'async') shells.set(d.arguments.shellId || d.toolCallId, { name: d.arguments.shellId || 'a shell job', what: d.arguments.description || null });
    else if (e.type === 'tool.execution_start' && d.toolName === 'stop_bash') shells.delete(d.arguments?.shellId);
    else if (e.type === 'system.notification' && d.kind?.type === 'shell_completed') shells.delete(d.kind.shellId);
  }
  return { subagents: [...subagents.values()], shells: [...shells.values()] };
}

// Did anything (a person, a resumer, a queue) send the session a message after `since`?
export function continuedSince(lines, since) {
  for (const l of lines) {
    if (!l || !/"type":"user\.message"/.test(l.slice(0, 80))) continue;
    const e = parse(l);
    if (e && Date.parse(e.timestamp || '') > since) return true;
  }
  return false;
}

// Did the session start a new agent turn after `since`?
export function tookTurnSince(lines, since) {
  for (const l of lines) {
    if (!l || !/"type":"assistant\.turn_start"/.test(l.slice(0, 80))) continue;
    const e = parse(l);
    if (e && Date.parse(e.timestamp || '') > since) return true;
  }
  return false;
}

// The history as it stood at `at` (ms): the lines stamped at or before it, and the [from, until) window of `at` values
// that keep that exact subset. A line with no timestamp is left out.
export function linesUntilWindow(lines, at) {
  const kept = [];
  let from = -Infinity;
  let until = Infinity;
  for (const l of lines) {
    const e = parse(l);
    if (!e) continue;
    const ts = Date.parse(e.timestamp || '');
    if (!Number.isFinite(ts)) continue;
    if (ts <= at) {
      kept.push(l);
      if (ts > from) from = ts;
    } else if (ts < until) {
      until = ts;
    }
  }
  return { lines: kept, from, until };
}

// The history as it stood at `at` (ms): the lines stamped at or before it. A line with no timestamp is left out.
export function linesUntil(lines, at) {
  return linesUntilWindow(lines, at).lines;
}

// What the session last answered after `since`: { kind: 'ready', at } or { kind: 'defer', at, lanes, minutes }, or null.
// An answer is a line of its own: READY-TO-RESTART, or DEFER: <n> lanes running, optionally with about <m> min.
export function lastReply(lines, since) {
  let out = null;
  for (const l of lines) {
    if (!l || !l.includes('assistant.message')) continue;
    const e = parse(l);
    const at = Date.parse(e?.timestamp || '');
    if (e?.type !== 'assistant.message' || !(at > since)) continue;
    for (const raw of String(e.data?.content ?? '').split('\n')) {
      const line = raw.replace(/[`*_]/g, '').trim();
      if (line.replace(/[\s.]/g, '') === READY) out = { kind: 'ready', at };
      const d = line.match(new RegExp(`^${DEFER}\\s*:\\s*(\\d+)\\s+lanes?\\s+running(?:\\s*,?\\s*about\\s+(\\d+)\\s*min)?`, 'i'));
      if (d) out = { kind: 'defer', at, lanes: Number(d[1]), minutes: d[2] == null ? null : Number(d[2]) };
    }
  }
  return out;
}

export const MESSAGE_MAX_CHARS = 4000;
export const promptHash = (text) => createHash('sha256').update(text).digest('hex');

// The top-level user and assistant messages among these parsed events, oldest first. A session that ends its work with a
// task_complete summary said it there and often nowhere else, so that counts as the assistant's. Text past MESSAGE_MAX_CHARS is cut and marked.
export function messagesIn(events, { maxChars = MESSAGE_MAX_CHARS } = {}) {
  const messages = [];
  for (const event of events) {
    if (!event || event.agentId !== undefined) continue;
    const data = event.data && typeof event.data === 'object' ? event.data : {};
    const done = event.type === 'session.task_complete';
    const said = done ? data.summary : data.content;
    const text = typeof said === 'string' ? said : '';
    if ((done || event.type === 'user.message' || event.type === 'assistant.message') && text.trim()) {
      const message = { at: typeof event.timestamp === 'string' ? event.timestamp : null, role: event.type === 'user.message' ? 'user' : 'assistant', text: text.slice(0, maxChars), ...(text.length > maxChars ? { truncated: true } : {}) };
      // A copied label gets the same comparison aid, never a sender identity.
      if (message.role === 'user' && /^\[(?:From|Forwarded, unverified) session /.test(text)) {
        const request = data.requestId ?? data.request_id;
        const id = data.messageId ?? data.message_id;
        if (typeof request === 'string' && request) message.request_id = request;
        if (typeof id === 'string' && id) message.message_id = id;
        message.prompt_sha256 = promptHash(text);
      }
      messages.push(message);
    }
  }
  return messages;
}
