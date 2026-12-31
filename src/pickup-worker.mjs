import fs from 'node:fs';
import path from 'node:path';
import { dispatchIds } from './delivery.mjs';
import { promptHash } from './history.mjs';
import { kickoffLines, kickoffStamp } from './retire-inventory.mjs';

const decoder = new TextDecoder('utf-8', { fatal: true });
const id = (value) => typeof value === 'string' && /^[\w-]{1,128}$/.test(value);
const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
const refusal = /temporarily blocked from content creation|secondary rate limit|abuse detection/i;

function markedPost(command, pickup) {
  if (typeof command !== 'string') return false;
  const line = command.trim(), words = [];
  for (let n = 0; n < line.length;) {
    while (/[ \t]/.test(line[n] ?? '') && n < line.length) n++;
    if (n === line.length) break;
    let word = '';
    while (n < line.length && !/[ \t]/.test(line[n])) {
      const quote = line[n];
      if (quote === "'" || quote === '"') {
        const end = line.indexOf(quote, n + 1);
        if (end < 0) return false;
        const value = line.slice(n + 1, end);
        if (quote === '"' && /[$`\\]/.test(value)) return false;
        word += value;
        n = end + 1;
      } else {
        if (!/[a-z0-9_./:#@+=-]/i.test(quote) || (!word && quote === '#')) return false;
        word += quote;
        n++;
      }
    }
    words.push(word);
  }
  if (!['gh', 'gh.ps1'].includes(words[0])) return false;
  let body;
  if (words[1] === 'issue' && words[2] === 'comment') {
    let target, repo;
    for (let n = 3; n < words.length; n++) {
      const inline = /^(--[\w-]+)=(.*)$/s.exec(words[n]);
      const flag = inline?.[1] ?? words[n];
      if (['--repo', '-R'].includes(flag)) { if (repo !== undefined) return false; repo = inline?.[2] ?? words[++n]; }
      else if (['--body', '-b'].includes(flag)) { if (body !== undefined) return false; body = inline?.[2] ?? words[++n]; }
      else if (!flag.startsWith('-') && target === undefined) target = flag;
      else return false;
    }
    if (target !== `${pickup.repo}#${pickup.number}` && target !== `https://github.com/${pickup.repo}/issues/${pickup.number}`
      && !(target === String(pickup.number) && repo === pickup.repo)) return false;
  } else if (words[1] === 'api') {
    let endpoint, method;
    for (let n = 2; n < words.length; n++) {
      const part = words[n];
      const inline = /^(--[\w-]+)=(.*)$/s.exec(part);
      const flag = inline?.[1] ?? part;
      if (['-X', '--method'].includes(flag)) { if (method) return false; method = inline?.[2] ?? words[++n]; }
      else if (['-f', '--raw-field', '-F', '--field'].includes(flag)) {
        const field = inline?.[2] ?? words[++n];
        if (!field) return false;
        if (field.startsWith('body=')) { if (body !== undefined) return false; body = field.slice(5); }
      } else if (!part.startsWith('-') && endpoint === undefined) endpoint = part;
      else return false;
    }
    const wanted = `repos/${pickup.repo}/issues/${pickup.number}/comments`;
    if (![wanted, `/${wanted}`].includes(endpoint) || (method !== undefined && method !== 'POST')) return false;
  } else return false;
  return typeof body === 'string' && [pickup.claimMarker, pickup.answerMarker].some((marker) => body.includes(marker));
}

// Complete, pinned lifecycle evidence, not the sidebar's idle label or a clipped tail.
export function pickupWorker(app, session, pickup, check) {
  const file = app.historyPath(session);
  const dir = path.dirname(file);
  let fd;
  try {
    const folder = fs.lstatSync(dir);
    const before = fs.lstatSync(file);
    if (!folder.isDirectory() || !before.isFile() || before.nlink !== 1 || before.size > 64 * 1024 * 1024
      || fs.existsSync(`${file}.gz`)) throw new Error('the complete worker history is unavailable');
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    if (!same(before, fs.fstatSync(fd))) throw new Error('the worker history changed');
    let boundary, ended = false, messages = 0, received = 0, offset = 0, latest = 0, postingRefusal;
    const tools = new Map();
    const agents = new Set();
    const shells = new Map();
    const seenShells = new Set();
    for (const line of kickoffLines(fd, before.size)) {
      const event = JSON.parse(decoder.decode(line));
      const { type, timestamp, data = {}, agentId } = event;
      const at = Date.parse(timestamp);
      if (typeof type !== 'string' || !type || !Number.isFinite(at) || at > app.now()
        || (agentId !== undefined && !id(agentId))
        || [event.sessionId, event.session_id, data.sessionId, data.session_id].some((owner) => owner != null && owner !== session)) {
        throw new Error('the worker history has an unreadable or foreign event');
      }
      if (!offset && (type !== 'session.start' || agentId !== undefined || data.sessionId !== session)) {
        throw new Error('the worker history has no exact session start');
      }
      if (agentId === undefined) {
        if (at < latest) throw new Error('the worker lifecycle is out of order');
        latest = at;
        if (type === 'session.start' || type === 'session.resume') {
          if (data.sessionId !== session || tools.size || agents.size || shells.size) throw new Error('the worker lifecycle is ambiguous');
          boundary = promptHash(JSON.stringify([offset, event]));
          ended = false;
          messages = received = 0;
          postingRefusal = undefined;
        } else if (type === 'session.shutdown') ended = true;
        else if (!['system.notification', 'tool.execution_complete', 'subagent.completed', 'subagent.failed', 'external_tool.completed'].includes(type)) ended = false;
      }
      if (type === 'user.message' && agentId === undefined) {
        messages++;
        if (check && offset >= check.cursor?.offset && at >= Date.parse(check.sent_at)
          && promptHash(data.content ?? '') === check.hash && dispatchIds(data, check) === 'matched') received++;
      }
      if (type === 'subagent.started') agents.add(agentId ?? data.toolCallId);
      if (type === 'subagent.completed' || type === 'subagent.failed') agents.delete(agentId ?? data.toolCallId);
      if (type === 'external_tool.requested') {
        if (!id(data.toolCallId)) throw new Error('the external tool identity is unreadable');
        agents.add(`external:${data.toolCallId}`);
      }
      if (type === 'external_tool.completed') agents.delete(`external:${data.toolCallId}`);
      if (type === 'system.notification' && agentId === undefined && data.kind?.type === 'shell_completed') shells.delete(String(data.kind.shellId));
      if (type === 'tool.execution_start') {
        if (!id(data.toolCallId) || tools.has(data.toolCallId)) throw new Error('the worker tool evidence is ambiguous');
        tools.set(data.toolCallId, { data, agentId });
      }
      if (type === 'tool.execution_complete') {
        const start = tools.get(data.toolCallId);
        if (!start || start.agentId !== agentId) throw new Error('the worker tool result has no exact start');
        tools.delete(data.toolCallId);
        const result = typeof data.result === 'string' ? data.result : data.result?.content;
        const handle = typeof result === 'string' && (/(?:^|\n)\s*<?shellId:\s*([\w-]+)>?\s*$/.exec(result)
          ?? /<command with shellId:\s*([\w-]+)\b/.exec(result));
        const shellId = String(start.data.arguments?.shellId);
        const priorShell = shells.get(shellId);
        const reading = ['read_bash', 'read_powershell'].includes(start.data.toolName);
        const shellRead = reading && Boolean(priorShell) && priorShell.agentId === agentId;
        const completed = typeof result === 'string' && /<shellId:\s*([\w-]+) completed with exit code -?\d+>\s*$/.exec(result);
        if (reading && ((!id(start.data.arguments?.shellId) && !Number.isSafeInteger(start.data.arguments?.shellId))
          || (!completed && !handle) || (completed ? completed[1] !== shellId : handle[1] !== shellId))) {
          throw new Error('the background shell read has no exact result for its requested shell');
        }
        const stopped = ['stop_bash', 'stop_powershell'].includes(start.data.toolName) && Boolean(priorShell) && priorShell.agentId === agentId
          && data.success === true && typeof result === 'string' && /^(?:shell\s+)?(?:stopped|terminated)\b/i.test(result.trim());
        const terminal = Boolean(completed) && (shellRead ? completed[1] === shellId : completed[1] === handle?.[1]);
        if ((shellRead && terminal) || stopped) shells.delete(shellId);
        else if (handle && !terminal) {
          if (shellRead) {
            if (handle[1] !== shellId) throw new Error('the background shell result names a different shell');
          } else {
            if (seenShells.has(handle[1])) throw new Error('the background shell handle is ambiguous');
            seenShells.add(handle[1]);
            shells.set(handle[1], start);
          }
        }
        if (typeof result === 'string' && refusal.test(result)) {
          const command = (shellRead ? priorShell : start).data.arguments?.command;
          if (data.success !== false || (handle && !terminal) || !markedPost(command, pickup)) throw new Error('the posting refusal has no verified claim or answer command');
          const retryAt = data.result?.retryAt;
          if (retryAt !== undefined && (!Number.isSafeInteger(retryAt) || retryAt <= at)) throw new Error('the posting refusal deadline is unreadable');
          const deadline = Math.max(postingRefusal?.retryAt ?? 0, retryAt ?? 0);
          postingRefusal = { refusedAt: at, ...(deadline > at ? { retryAt: deadline } : {}) };
        }
      }
      offset += line.length + 1;
    }
    if (!boundary || kickoffStamp(before) !== kickoffStamp(fs.fstatSync(fd))
      || kickoffStamp(before) !== kickoffStamp(fs.lstatSync(file)) || !same(folder, fs.lstatSync(dir))) {
      throw new Error('the worker history changed while it was read');
    }
    const identity = `${before.dev}:${before.ino}`;
    const worker = `worker-${promptHash(JSON.stringify([fs.realpathSync.native(app.copilotHome), session, identity, boundary]))}`;
    return { worker, identity, boundary, stamp: kickoffStamp(before), ended, messages, received,
      pending: tools.size > 0 || agents.size > 0 || shells.size > 0, ...(postingRefusal ? { postingRefusal } : {}) };
  } catch (error) {
    app.log?.(`could not verify the pickup worker (${error.code ?? error.message})`);
    return { problem: 'the complete exact worker lifecycle or posting evidence could not be verified' };
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}
