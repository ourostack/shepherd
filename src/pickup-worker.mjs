import fs from 'node:fs';
import path from 'node:path';
import { dispatchIds } from './delivery.mjs';
import { promptHash } from './history.mjs';
import { kickoffLines, kickoffStamp } from './retire-inventory.mjs';

const decoder = new TextDecoder('utf-8', { fatal: true });
const id = (value) => typeof value === 'string' && /^[\w-]{1,128}$/.test(value);
const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
const refusal = /temporarily blocked from content creation|secondary rate limit|abuse detection/i;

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
    let boundary, ended = false, messages = 0, received = 0, offset = 0, latest = 0, postingRefusal, pendingSend = false;
    const tools = new Map();
    const agents = new Set();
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
          if (data.sessionId !== session || tools.size || agents.size) throw new Error('the worker lifecycle is ambiguous');
          boundary = promptHash(JSON.stringify([offset, event]));
          ended = false;
          messages = received = 0;
          postingRefusal = undefined;
        } else {
          ended = type === 'session.shutdown';
        }
      }
      if (type === 'user.message' && agentId === undefined) {
        messages++;
        if (check && offset >= check.cursor?.offset && at >= Date.parse(check.sent_at)
          && promptHash(data.content ?? '') === check.hash && dispatchIds(data, check) === 'matched') received++;
      }
      if (type === 'subagent.started') agents.add(agentId ?? data.toolCallId);
      if (type === 'subagent.completed' || type === 'subagent.failed') agents.delete(agentId ?? data.toolCallId);
      if (type === 'tool.execution_start') {
        if (!id(data.toolCallId) || tools.has(data.toolCallId)) throw new Error('the worker tool evidence is ambiguous');
        tools.set(data.toolCallId, { data, agentId });
      }
      if (type === 'tool.execution_complete') {
        const start = tools.get(data.toolCallId);
        if (!start || start.agentId !== agentId) throw new Error('the worker tool result has no exact start');
        tools.delete(data.toolCallId);
        const result = typeof data.result === 'string' ? data.result : data.result?.content;
        if (typeof result === 'string' && /<?shellId:\s*[\w-]+>?\s*$/.test(result)) pendingSend = true;
        if (typeof result === 'string' && refusal.test(result)) {
          const command = start.data.arguments?.command;
          const target = `${pickup.repo}#${pickup.number}`;
          const api = `repos/${pickup.repo}/issues/${pickup.number}/comments`;
          const marked = typeof command === 'string' && [pickup.claimMarker, pickup.answerMarker].some((marker) => command.includes(marker));
          const post = typeof command === 'string' && /^gh(?:\.ps1)?\s+(?:issue comment|api|ouro-pr claim)\s/.test(command)
            && (command.includes(target) || command.includes(api));
          if (data.success !== false || !post || !marked) throw new Error('the posting refusal has no verified claim or answer command');
          const retryAt = data.result?.retryAt;
          if (retryAt !== undefined && (!Number.isSafeInteger(retryAt) || retryAt <= at)) throw new Error('the posting refusal deadline is unreadable');
          postingRefusal = { refusedAt: at, ...(retryAt !== undefined ? { retryAt } : {}) };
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
      pending: tools.size > 0 || agents.size > 0 || pendingSend, ...(postingRefusal ? { postingRefusal } : {}) };
  } catch (error) {
    app.log?.(`could not verify the pickup worker (${error.code ?? error.message})`);
    return { problem: 'the complete exact worker lifecycle or posting evidence could not be verified' };
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}
