// A job can be waiting even while its loop is busy. Read what the job already saw;
// never poll a dependency, send to a session or change its ownership here.
import fs from 'node:fs';
import path from 'node:path';
import { automaticMessages } from './automatic-messages.mjs';
import { allSuccessions, liveSuccessorOf } from './handoff.mjs';
import { derivedFromHistory, fromPerson, isPersonAbort, promptHash, readFrom, TAIL_BYTES } from './history.mjs';
import { warm } from './quota.mjs';
import { readReadings } from './responsiveness.mjs';
import { parseLines, tailFacts } from './rows.mjs';
import { STALE_MS } from './sessions.mjs';
import { ownedLock, sessionsRoot, writeJson } from './store.mjs';
import { TELL_WAIT_MS } from './stuck-resume.mjs';

const fileOf = (state) => path.join(state, 'job-watch.json');
const REVIEW_MS = 5 * 60000;
const SHELL_EXIT = /(?:^|\n)<shellId: ([\w-]+) completed with exit code (-?\d+)>\s*$/;
const THREAD = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(issues|pull|actions\/runs)\/([1-9]\d*)(?:#issuecomment-(\d+))?\b/;
const utc = (s) => typeof s === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?Z$/.test(s) && Number.isFinite(Date.parse(s));
const targetOf = (ref) => `${ref[1]}${ref[2] === 'actions/runs' ? ' run ' : '#'}${ref[3]}`;

function declaredWait(text, saved = null) {
  if (typeof text !== 'string') return null;
  const visible = text.replace(/```[\s\S]*?(?:```|$)|<!--[\s\S]*?(?:-->|$)/g, '');
  const line = /^(?:I'm |I am )?(?:waiting (?:for|on)|blocked:)[ \t]+(.+)$/im.exec(visible)?.[1];
  if (!line) return null;
  const date = /^Look again by: (\S+)\s*$/m.exec(visible)?.[1];
  const ref = THREAD.exec(line);
  const short = /\b([\w.-]+\/[\w.-]+)#([1-9]\d*)\b/.exec(line);
  const shell = /^shell ["']?([\w-]+)["']?\.?$/i.exec(line);
  const agent = /^background agent ([\w-]+)\.?$/i.exec(line);
  let target = ref ? targetOf(ref) : short?.[0] ?? shell?.[1] ?? agent?.[1] ?? null;
  const subject = (ref || short ? line.replace((ref ?? short)[0], 'item') : line).replace(/\.$/, '');
  let kind = 'other dependency';
  if (shell) kind = 'shell';
  else if (agent) kind = 'agent';
  else if (/^(?:a |the )?successful session listing$/i.test(subject)) kind = 'session listing';
  else if (/^(?:a |the )?release\b/i.test(subject)) kind = 'release';
  else if (/^(?:verification|measurement|recheck|test results?)$/i.test(subject)) kind = 'verification';
  else if (/^(?:item to (?:merge|be merged)|(?:the )?merge of item)$/i.test(subject)) kind = 'merge';
  else if (/^(?:item to (?:close|be closed)|(?:the )?closure of item)$/i.test(subject)) kind = 'closure';
  else if (ref?.[2] === 'actions/runs' && /^item(?: to finish)?$/i.test(subject)) kind = 'run';
  else if (/\b(?:answer|reply|response|agreement)\b/i.test(subject)) kind = 'answer';
  const held = /^Hold:|^Blocked:|\b(?:hold|permission|approval)\b/im.test(visible) || /\b(?:and|until|unless)\b/i.test(line)
    || (visible.match(/^waiting (?:for|on) /gim)?.length ?? 0) > 1;
  if (kind === 'answer' && saved) target ??= targetOf(saved);
  return { kind, target, questionId: ref?.[4], held,
    ...(utc(date) ? { lookAgainBy: date } : {}) };
}

// Only complete, single-command receipts. A partial read, a poll, or a
// successful shell wrapper around a failed command proves nothing.
function shellResult(command, output) {
  if (typeof command !== 'string' || typeof output !== 'string' || /[\n;&|`$<>]/.test(command)) return null;
  const exit = SHELL_EXIT.exec(output);
  return exit && { command: command.trim(), code: Number(exit[2]), text: output.slice(0, exit.index).trim() };
}

function observedThread({ command, text }) {
  const patch = /^gh api /.test(command) && / (?:-X|--method) PATCH(?: |$)/.test(command);
  if ((!patch && !/^gh (?:issue|pr|run) view .+ --json\b/.test(command)) || /(?:--jq|--template| -[qt] )/.test(command)) return null;
  let value;
  try { value = JSON.parse(text); } catch { return null; }
  const url = patch ? value?.html_url : value?.url;
  const ref = typeof url === 'string' && THREAD.exec(url);
  if (!ref || ref[0] !== url) return null;
  if (patch) {
    if (!ref[4] || !command.split(' ').includes(`repos/${ref[1]}/issues/comments/${ref[4]}`)
      || typeof value.body !== 'string' || !value.body.includes('<!-- ouro-drain-status -->')) return null;
    return { saved: declaredWait(value.body, ref), target: targetOf(ref) };
  }
  if (ref[4]) return null;
  const { state, status, comments } = value;
  const replies = Array.isArray(comments) ? comments.filter((c) => typeof c?.url === 'string' && c.url.startsWith(url)
    && /^#issuecomment-\d+$/.test(c.url.slice(url.length)) && typeof c.body === 'string' && c.body.trim() && !c.isMinimized
    && !c.body.includes('<!-- ouro-drain-status -->'))
    .map(({ url, createdAt, updatedAt, viewerDidAuthor }) => ({ url, createdAt, updatedAt, viewerDidAuthor })) : [];
  return { target: targetOf(ref), url, value: { state, status, comments: replies } };
}

function invalidateRead(threads, command) {
  const request = /^gh (issue|pr|run) view (\S+)/.exec(command);
  if (!request) return;
  const url = THREAD.exec(request[2]);
  if (url) return threads.delete(targetOf(url));
  const repo = / (?:-R|--repo) ([\w.-]+\/[\w.-]+)(?: |$)/.exec(command)?.[1];
  const separator = request[1] === 'run' ? ' run ' : '#';
  const suffix = `${separator}${request[2]}`;
  for (const key of threads.keys()) {
    if (repo && !key.startsWith(`${repo}${separator}`)) continue;
    if (/^\d+$/.test(request[2]) ? key.endsWith(suffix) : key.includes(separator)) threads.delete(key);
  }
}

function answerTo(wait, observation) {
  if (!observation) return null;
  const { value, url, at } = observation;
  if (wait.kind === 'merge' && value.state === 'MERGED' && url.includes('/pull/')) return { answer: 'merged', at, firstSeen: observation.since };
  if (wait.kind === 'closure' && value.state === 'CLOSED') return { answer: 'closed', at, firstSeen: observation.since };
  if (wait.kind === 'run' && value.status === 'completed') return { answer: 'run finished', at, firstSeen: observation.since };
  if ((wait.kind === 'merge' || wait.kind === 'closure') && value.state === 'OPEN') return { answer: 'pending', at };
  if (wait.kind === 'run' && ['queued', 'in_progress'].includes(value.status)) return { answer: 'pending', at };
  if (wait.kind === 'answer') {
    let latest = null;
    for (const c of value.comments) {
      const revision = c.updatedAt ?? c.createdAt;
      if (!utc(c.createdAt) || !utc(revision) || Date.parse(c.createdAt) > Date.parse(revision) || Date.parse(revision) > Date.parse(at)) continue;
      // A citation can link the question itself. Only a separate comment
      // after the original ask is new evidence, never proof of permission.
      if (c.url === `${url}#issuecomment-${wait.questionId}` || c.viewerDidAuthor !== false || Date.parse(c.createdAt) <= Date.parse(wait.since)) continue;
      if (!latest || Date.parse(revision) > Date.parse(latest.revision[1])) {
        latest = { answer: 'reply to review', at: c.seen, revision: [c.url, revision] };
      }
    }
    return latest;
  }
  return null;
}

function observe(threads, observed, at) {
  const prior = threads.get(observed.target);
  const { value } = observed;
  const previous = new Map(prior?.value.comments.map((c) => [c.url, c]));
  for (const c of value.comments) {
    const before = previous.get(c.url);
    c.seen = before && before.createdAt === c.createdAt && before.updatedAt === c.updatedAt ? before.seen : at;
  }
  const same = prior && prior.value.state === value.state && prior.value.status === value.status;
  threads.set(observed.target, { ...observed, at, since: same ? prior.since : at });
}

function scanState() {
  return { calls: new Map(), threads: new Map(), checks: new Map(), shells: new Map(), agents: new Map(),
    declared: new Map(), permissions: new Set(), lastProgress: null, fault: null, stopped: false, completed: false, last: 0 };
}

// The saved claim and a restatement in chat describe the same dependency.
// Keep the first ask and every hold under the claim that can later clear it.
function declare(waits, next, at, job = 'current') {
  const matches = (w) => w?.kind === next.kind && w.target === next.target;
  const merge = (prior) => matches(prior)
    ? { ...prior, ...next, questionId: prior.questionId, held: prior.held || next.held }
    : { ...next, since: at };
  if (next.target && job === 'current') {
    let saved = false;
    for (const [key, wait] of waits) {
      if (key === 'current' || !matches(wait)) continue;
      waits.set(key, merge(wait));
      saved = true;
    }
    if (saved) return;
  }
  if (next.target && job !== 'current' && matches(waits.get('current'))) {
    if (!matches(waits.get(job))) waits.set(job, waits.get('current'));
    waits.delete('current');
  }
  waits.set(job, merge(waits.get(job)));
}

function evidence(lines, id, now, isAutomatic, scan = scanState()) {
  const events = parseLines(lines);
  if (!events.length || lines.at(-1) !== '' || events.length !== lines.filter(Boolean).length) return null;
  const { calls, threads, checks, shells, agents, declared, permissions } = scan;
  let { lastProgress, edit, fault, stopped, shutdown, completed, woken, question, last } = scan;
  const progress = (what, at) => { lastProgress = { what, at }; declared.delete('current'); };
  const retireJob = () => {
    declared.clear();
    calls.clear();
    shells.clear();
    agents.clear();
    threads.clear();
    checks.clear();
    lastProgress = edit = fault = question = null;
  };
  for (const { type, timestamp: at, data, agentId } of events) {
    if (typeof type !== 'string') return null;
    if (agentId !== undefined && !type.startsWith('subagent.')) continue;
    if (!utc(at) || Date.parse(at) > now || Date.parse(at) < last) return null;
    last = Date.parse(at);
    if (type === 'subagent.started' && data?.executionMode === 'background') {
      const key = agentId ?? data.toolCallId;
      if (typeof key === 'string' && /^[\w-]{1,128}$/.test(key)) agents.set(key, { answer: 'pending', since: at });
    }
    if (type === 'subagent.completed' || type === 'subagent.failed') {
      const agent = agents.get(agentId ?? data?.toolCallId);
      if (agent && !agent.at) Object.assign(agent, { answer: type === 'subagent.failed' ? 'agent failed' : 'agent finished', at });
    }
    if (type === 'session.start' || type === 'session.resume') {
      if (data?.sessionId && data.sessionId !== id) return null;
      shutdown = false;
      calls.clear();
      permissions.clear();
      shells.clear();
      agents.clear();
    }
    if (type === 'permission.requested' && data?.requestId && !data.resolvedByHook) permissions.add(data.requestId);
    if (type === 'permission.completed') permissions.delete(data?.requestId);
    if (type === 'session.shutdown') shutdown = true;
    if (type === 'abort' && isPersonAbort(data?.reason)) stopped = true;
    if (type === 'session.task_complete') {
      retireJob();
      completed = true;
      woken = false;
    }
    if (type === 'user.message' && typeof data?.content === 'string' && data.content.trim()) {
      if (fromPerson(data, isAutomatic)) {
        retireJob();
        stopped = shutdown = completed = false;
      } else if (completed) woken = true;
    }
    if (completed) {
      if (!woken || !['assistant.turn_start', 'assistant.message', 'tool.execution_start'].includes(type)) continue;
      completed = false;
    }
    if (type === 'assistant.message') {
      const next = declaredWait(data?.content);
      if (next) declare(declared, next, at);
    }
    if (type === 'system.notification' && data?.kind?.type === 'shell_completed') {
      const shell = shells.get(String(data.kind.shellId));
      if (shell && !shell.at) Object.assign(shell, { answer: 'shell finished', at });
    }
    if (type === 'system.notification' && ['agent_completed', 'agent_failed'].includes(data?.kind?.type)) {
      const agent = agents.get(data.kind.agentId);
      if (agent && !agent.at) Object.assign(agent, { answer: data.kind.type === 'agent_failed' ? 'agent failed' : 'agent finished', at });
    }
    if (type === 'tool.execution_start' && typeof data?.toolCallId === 'string' && data.toolCallId) {
      if (calls.has(data.toolCallId)) return null;
      const { toolName, toolCallId } = data;
      const { command, mode, shellId } = data.arguments ?? {};
      calls.set(toolCallId, { toolName, toolCallId, since: at, mode, shellId,
        command: typeof command === 'string' && command.length <= 4096 ? command : null });
    }
    if (type !== 'tool.execution_complete') continue;
    const start = calls.get(data?.toolCallId);
    calls.delete(data?.toolCallId);
    if (!start) continue;
    const name = start.toolName;
    const output = typeof data.result === 'string' ? data.result : data.result?.content;
    const commandText = start.command;
    const result = name === 'bash' && shellResult(commandText, output);
    if (name === 'bash' && /^gh (?:issue|pr|run) view /.test(commandText)
      && (!result || result.code || data.error || data.success !== true)) invalidateRead(threads, commandText);
    if (data.error) continue;
    if (name === 'read_bash' || name === 'stop_bash') {
      const key = String(start.shellId);
      const shell = shells.get(key);
      if (name === 'stop_bash' && data.success === true) shells.delete(key);
      else if (shell && !shell.at && typeof output === 'string' && SHELL_EXIT.exec(output)?.[1] === key) {
        Object.assign(shell, { answer: 'shell finished', at });
      }
      continue;
    }
    if (['ask_user', 'ask_followup_question', 'request_user_input'].includes(name) && data.success === true && typeof output === 'string' && output.trim()) {
      question = { answer: 'question returned', at, since: start.since };
    }
    if (data.success === true && ['edit', 'create', 'apply_patch'].includes(name)) {
      progress('changed a file', at);
      edit = at;
      fault = null;
    }
    if (data.success === true && name === 'create_pull_request' && typeof output === 'string' && /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/.test(output)) progress('opened a pull request', at);
    if (name !== 'bash') continue;
    if (start.mode === 'async' && data.success === true && typeof output === 'string') {
      const handle = /(?:^|\n)<?shellId:\s*([\w-]+)>?\s*$/.exec(output)?.[1];
      if (handle && String(start.shellId ?? handle) === handle) shells.set(handle, { answer: 'pending', since: start.since });
    }
    if (!result) continue;
    const { command, code, text } = result;
    if (data.success === true && !code) {
      const observed = observedThread(result);
      if (observed && Object.hasOwn(observed, 'saved')) {
        if (observed.saved) declare(declared, observed.saved, at, observed.target);
        else declared.delete(observed.target);
      } else if (observed) observe(threads, observed, at);
      else if (/^gh (?:issue|pr|run) view .+ --json\b/.test(command)) invalidateRead(threads, command);
      if (/^git commit(?: |$)/.test(command) && /^\[[^\n]+\b[0-9a-f]{7,64}\]/m.test(text)) progress('committed a change', at);
      if (/^git push(?: |$)/.test(command) && /(?:[0-9a-f]{7,}\.\.[0-9a-f]{7,}|\[new branch\])\s+.+ -> /m.test(text)) progress('pushed a change', at);
    }
    if (!/^(?:node --test|npm test)(?: |$)/.test(command)) continue;
    for (const [, failed, test] of text.matchAll(/^(not )?ok \d+ - (.+)$/gm)) {
      const key = promptHash(`${command}\n${test}`);
      const prior = checks.get(key);
      if (failed && code) {
        if (!prior) checks.set(key, { first: at });
        else if (Date.parse(prior.first) < Date.parse(edit)) {
          if (prior.edit !== edit || prior.passed) Object.assign(prior, { edit, since: at, passed: false });
          fault = { state: 'failed again', at, since: prior.since, key };
        } else if (fault?.key === key) fault = null;
      } else if (!failed && !code && data.success === true && prior && !prior.passed) {
        prior.passed = true;
        fault = { state: 'passed on recheck', at, key };
        progress('verified a previously failing test', at);
      }
    }
  }
  Object.assign(scan, { lastProgress, edit, fault, stopped, shutdown, completed, woken, question, last });
  if (stopped || shutdown || completed) return { stopped: true };
  const { awaiting } = tailFacts([...calls.values()].map((data) => ({ type: 'tool.execution_start', data })));
  const waits = [];
  for (const [job, wait] of declared) {
    const { held, questionId, ...info } = wait;
    let reply = answerTo(wait, threads.get(wait.target));
    if (wait.kind === 'shell') reply = shells.get(wait.target);
    if (wait.kind === 'agent') reply = agents.get(wait.target);
    if (job === 'current' && wait.kind === 'answer' && !wait.target && Date.parse(question?.since) >= Date.parse(wait.since)) reply = question;
    const result = { ...info, answer: reply?.answer ?? 'unknown', ...(reply?.at ? { observedAt: reply.at } : {}), ...(held ? { held } : {}) };
    // A write somewhere in a drain's checkout cannot be attributed to a specific issue.
    if (job !== 'current') Object.assign(result, { job, lastProgress: null });
    if (reply?.at && reply.answer !== 'pending') {
      result.signal = { reason: reply.answer, at: reply.firstSeen ?? reply.at, key: [wait.target, reply.answer, reply.revision ?? reply.since] };
    }
    if (job === 'current' && wait.kind === 'verification' && fault?.state === 'failed again') result.signal = { reason: fault.state, at: fault.since, key: [fault.key, fault.since] };
    waits.push(result);
  }
  for (const [kind, pending] of [['shell', shells], ['agent', agents]]) {
    for (const [target, job] of pending) {
      if (waits.some((w) => w.kind === kind && w.target === target)) continue;
      if (!job.at) waits.push({ kind, target, ...job, native: true });
      else if (!(Date.parse(lastProgress?.at) >= Date.parse(job.at))) {
        waits.push({ kind, target, since: job.since, answer: job.answer, observedAt: job.at, native: true,
          signal: { reason: job.answer, at: job.at, key: [kind, target, job.since] } });
      }
    }
  }
  if (awaiting) waits.push({ kind: awaiting, answer: 'pending' });
  if (permissions.size) waits.push({ kind: 'permission', answer: 'pending' });
  return { waits, lastProgress, fault: fault && { state: fault.state, at: fault.at }, held: !!awaiting || permissions.size > 0 };
}

function readJobs(state) {
  try {
    const record = JSON.parse(fs.readFileSync(fileOf(state), 'utf8'));
    if (!utc(record?.checked) || !Array.isArray(record.sessions) || !record.told || typeof record.told !== 'object'
      || Array.isArray(record.told)) throw new Error('invalid job watch record');
    return record;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export function jobStatus(state, now) {
  try {
    const jobs = readJobs(state);
    if (!jobs) return null;
    const { checked, sessions, told, problem } = jobs;
    const age = now - Date.parse(checked);
    if (age < 0 || age >= 3600000) return { checked, sessions: [], problem: 'no recent pass; check the resident watch' };
    return { checked, ...(problem ? { problem } : {}), sessions: sessions.map((s) => ({
      ...s, waits: s.waits.map(({ noticeKey, ...w }) => noticeKey ? { ...w, notice: told[noticeKey]?.delivery } : w),
    })) };
  } catch {
    return { checked: null, sessions: [], problem: 'cannot read job-watch.json; check the resident watch log' };
  }
}

const INVENTORY = `SELECT s.id, s.was_interrupted AS interrupted,
  (s.archived_at IS NOT NULL OR w.archived_at IS NOT NULL OR COALESCE(s.execution_location,'local') != 'local'
   OR COALESCE(w.host_id,'local') != 'local') AS excluded
  FROM sessions s LEFT JOIN workspaces w ON w.session_id = s.id
  UNION ALL SELECT a.session_id, 0, 1 FROM workspace_session_aliases a
    WHERE NOT EXISTS (SELECT 1 FROM sessions s WHERE s.id = a.session_id)`;

// A quiet session's evidence can change on another watch duty's next sample.
function withListing(facts, readings, now) {
  const wait = facts?.waits?.find((w) => !w.job && w.kind === 'session listing');
  if (!wait) return facts;
  const samples = readings.filter((r) => r.list && Number.isSafeInteger(r.at) && r.at <= now);
  const latest = samples.at(-1);
  if (!latest || latest.at <= Date.parse(wait.since)) return facts;
  const failed = latest.list === 'timed_out';
  if (failed) {
    const change = Date.parse(facts.lastProgress?.at);
    if (!samples.some((r) => r.at < change && r.list === 'timed_out')) return facts;
  } else if (latest.list !== 'completed' || !Number.isFinite(latest.listMs) || latest.listMs < 0) return facts;
  const at = new Date(latest.at).toISOString();
  const reason = failed ? 'listing timed out' : 'listing completed';
  const boundary = samples.findLastIndex((r) => r.at <= Date.parse(wait.since) || r.list !== latest.list
    || (!failed && (!Number.isFinite(r.listMs) || r.listMs < 0)));
  const since = new Date(samples[boundary + 1].at).toISOString();
  const signal = { reason, at: since, key: [reason, wait.since] };
  const waits = facts.waits.map((w) => w === wait ? { ...w, answer: failed ? 'pending' : reason, observedAt: at, signal } : w);
  return { ...facts, waits, fault: failed ? { state: reason, at } : null };
}

// Large histories advance one bounded batch per pass. Until the prefix has
// been accounted for, a late result cannot rule out an earlier stop or hold.
const scans = new WeakMap();
function historyFacts(d, id, stat, now, isAutomatic, cache) {
  if (!stat?.isFile() || stat.nlink !== 1 || stat.mtimeMs > now) return null;
  if (stat.size <= TAIL_BYTES) {
    cache.delete(id);
    const result = derivedFromHistory(d, id, now, 'job', ({ lines }) => ({
      facts: evidence(lines, id, now, isAutomatic), changed: stat.ctimeMs,
    }), (v) => !!v.facts && v.changed === stat.ctimeMs);
    return result.facts;
  }
  let cursor = cache.get(id);
  if (!cursor || cursor.ino !== stat.ino || stat.size < cursor.size || (stat.size === cursor.size && stat.ctimeMs !== cursor.changed)) {
    cursor = { ino: stat.ino, offset: 0, scan: scanState() };
    cache.set(id, cursor);
  }
  cursor.size = stat.size;
  cursor.changed = stat.ctimeMs;
  if (cursor.invalid) return null;
  if (cursor.offset === stat.size) return cursor.facts;
  const batch = readFrom(d.historyPath(id), cursor.offset, TAIL_BYTES, undefined, () => { cursor.invalid = true; }, true);
  if (!batch.lines.length || batch.offset > stat.size || cursor.invalid) return null;
  cursor.offset = batch.offset;
  cursor.facts = evidence([...batch.lines, ''], id, now, isAutomatic, cursor.scan);
  if (!cursor.facts) cache.delete(id);
  return cursor.offset === stat.size ? cursor.facts : null;
}

async function jobs(d, now, busy, previous) {
  const app = new Map();
  let incomplete = false;
  if (fs.existsSync(path.join(d.copilotHome, 'data.db'))) {
    try {
      for (const row of await d.sql(INVENTORY)) {
        if (typeof row.id !== 'string' || !/^[\w-]{1,128}$/.test(row.id)) { incomplete = true; continue; }
        app.set(row.id, app.has(row.id) ? { excluded: true } : row);
      }
    } catch { incomplete = true; }
  }
  const root = sessionsRoot(d);
  const live = new Set([...app.values()].filter((row) => !row.excluded).map((row) => row.id));
  const histories = new Map();
  if (fs.existsSync(root)) {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      const id = entry.name;
      if (!entry.isDirectory() || !/^[\w-]{1,128}$/.test(id) || app.get(id)?.excluded) continue;
      let stat;
      try { stat = fs.lstatSync(d.historyPath(id), { throwIfNoEntry: false }); }
      catch (error) {
        if (!error.code) throw error;
        // The job remains unknown. Another session's history can still be read.
      }
      if (stat && stat.mtimeMs < now - STALE_MS) { histories.set(id, null); continue; }
      if (!app.has(id) && !warm(d, id)) continue;
      live.add(id);
      histories.set(id, stat);
    }
  }
  const successions = allSuccessions(d);
  const readings = readReadings(d, now);
  const observed = Object.fromEntries(Object.entries(previous?.observed ?? {}).filter(([, at]) => now - at <= STALE_MS));
  const isAutomatic = automaticMessages(d.state);
  const cache = scans.get(d) ?? new Map();
  scans.set(d, cache);
  for (const id of cache.keys()) if (!live.has(id) || !histories.get(id)) cache.delete(id);
  const sessions = [];
  for (const id of live) {
    const stat = histories.get(id);
    if (stat === null) continue;
    if (liveSuccessorOf(id, live, successions)) continue;
    const row = app.get(id);
    const source = row ? 'app' : incomplete ? 'unknown' : 'cli';
    let facts;
    try {
      facts = withListing(historyFacts(d, id, stat, now, isAutomatic, cache), readings, now);
      if (facts) {
        const after = fs.lstatSync(d.historyPath(id));
        if (stat.ino !== after.ino || stat.size !== after.size || stat.ctimeMs !== after.ctimeMs) facts = null;
      }
    } catch (error) {
      if (!error.code) throw error;
      cache.delete(id);
      facts = null;
    }
    if (facts?.stopped) continue;
    const { waits = [], lastProgress = null, fault = null, held } = facts ?? {};
    const moved = Date.parse(lastProgress?.at ?? '') || 0;
    const item = { id, source, waits: [], lastProgress, fault, state: moved ? 'progress observed' : 'unknown' };
    if (!facts) item.problem = 'history incomplete';
    for (const { signal, native, ...wait } of waits) {
      // A normal command starting and finishing between looks isn't a wait.
      if (native) {
        const key = promptHash(JSON.stringify([id, wait.kind, wait.target, wait.since]));
        if (wait.answer === 'pending') observed[key] = now;
        else if (waits.some((w) => w.held) || !Object.hasOwn(observed, key)) continue;
      }
      if (item.state !== 'needs review') item.state = 'waiting';
      if (signal && !wait.held && !held && !incomplete && !row?.interrupted && !busy.has(id) && (wait.job || moved < Date.parse(signal.at))
        && now - Math.max(Date.parse(signal.at), Date.parse(wait.since)) >= REVIEW_MS && now - Date.parse(signal.at) <= STALE_MS) {
        item.state = 'needs review';
        wait.reason = signal.reason;
        wait.noticeKey = promptHash(JSON.stringify([id, wait.job ?? wait.target, ...signal.key]));
      }
      item.waits.push(wait);
    }
    sessions.push(item);
  }
  return { checked: new Date(now).toISOString(), sessions, observed, ...(incomplete ? { problem: 'app inventory unavailable' } : {}) };
}

function waitLine(w) {
  const job = w.job && w.job !== w.target ? `${w.job}: ` : '';
  const answer = `${w.answer}${w.observedAt ? ` at ${w.observedAt}` : ''}`;
  const look = w.lookAgainBy ? `; look again by ${w.lookAgainBy}` : '';
  const notice = w.notice ? `; notice ${w.notice}` : '';
  return `${job}${w.kind}${w.target ? ` on ${w.target}` : ''}: ${answer}${look}${w.held ? '; held' : ''}${notice}`;
}

function jobLine(job) {
  const wait = job.waits.map(waitLine).join('; ');
  const last = job.waits.some((w) => w.job) ? null : job.lastProgress;
  return `${job.source} ${job.id}: ${job.state}; ${wait || 'dependency unknown'}; last progress: ${last ? `${last.what} at ${last.at}` : 'unknown'}; fault: ${job.fault ? `${job.fault.state} at ${job.fault.at}` : 'unknown'}${job.problem ? `; ${job.problem}` : ''}`;
}

export function renderJobs({ sessions, checked, problem }) {
  const review = sessions.filter((s) => s.state === 'needs review');
  const waits = sessions.filter((s) => s.state === 'waiting');
  const unknown = sessions.filter((s) => s.state === 'unknown').length;
  const lines = [`job watch: ${review.length} for review, ${waits.length} waiting, ${sessions.length - review.length - waits.length - unknown} with observed progress, ${unknown} unknown${checked ? ` as of ${checked}` : ''}${problem ? `; ${problem}` : ''}`];
  for (const job of [...review, ...waits]) lines.push(`  ${jobLine(job)}`);
  if (review.length) lines.push('  Check the evidence with the current owner. Keep all holds; a reply is not permission.');
  if (review.some((s) => s.waits.some((w) => w.notice === 'unconfirmed'))) lines.push('  Check told.log before contacting the owner. Shepherd will send the notice again after the backoff.');
  if (review.some((s) => s.waits.some((w) => w.notice === 'not sent'))) lines.push('  Check told.log and the sender. Shepherd will retry after the backoff.');
  if (unknown) lines.push('  See shepherd watch --status --json for individual jobs and gaps in their histories.');
  return lines.join('\n');
}

export async function watchJobs(d, tell, busy) {
  const file = fileOf(d.state);
  fs.mkdirSync(d.state, { recursive: true });
  const lock = `${file}.lock`;
  const marker = ownedLock(lock, 'jobs');
  try {
    const now = d.now();
    const previous = readJobs(d.state);
    const result = await jobs(d, now, busy, previous);
    const told = Object.fromEntries(Object.entries(previous?.told ?? {}).filter(([, entry]) => now - entry.at <= STALE_MS));
    const fresh = [];
    for (const session of result.sessions) {
      const waits = [];
      for (const w of session.waits) {
        if (!w.noticeKey) continue;
        const prior = told[w.noticeKey];
        if (prior && (prior.delivery === 'sent' || now - prior.at < TELL_WAIT_MS)) continue;
        told[w.noticeKey] = { at: now, delivery: 'unconfirmed' };
        waits.push(w);
      }
      if (waits.length) fresh.push({ ...session, waits });
    }
    const save = () => writeJson(file, { ...result, told }, { strict: true });
    // Persist before dispatch, so an interrupted or unconfirmed notice waits TELL_WAIT_MS before it goes again.
    save();
    if (!fresh.length) return;
    const response = await tell(`Check these results with the current owner. If the wait has ended or the fault persists, ask the owner to continue authorized work or arrange a handoff. Keep all holds. A reply is not permission to take over or start another writer.\n${fresh.map(jobLine).join('\n')}`,
      'Shepherd saw new evidence about a waiting job');
    // A reply that timed out still means the agent has the notice, so it counts as sent.
    if (response?.ok === true || response?.notSent === true) {
      for (const s of fresh) for (const w of s.waits) told[w.noticeKey].delivery = response.ok ? 'sent' : 'not sent';
      save();
    }
  } finally {
    fs.unlinkSync(marker);
    fs.rmdirSync(lock);
  }
}
