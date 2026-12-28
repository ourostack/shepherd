// Resume the app's sessions after a restart or crash: one resume message each, through the socket, then a check that each
// took a turn. The caller takes the snapshot (after its grace wait and its skip list) and passes pickTargets' result in.
import fs from 'node:fs';
import path from 'node:path';
import { recentHistoryFacts } from './delivery.mjs';
import { scheduleWarning } from './desk-schedules.mjs';
import { deadWork, loopState, tookTurnSince } from './history.mjs';
import { parseLines } from './rows.mjs';
import { sendTo } from './socket.mjs';
import { stateDir } from './sessions.mjs';
import { SEND_WAIT_MS } from './store.mjs';

// grace: the wait the caller takes after the app is back, before its snapshot. The rest are used by resume().
export const RESUME_T = { grace: 25000, delivery: SEND_WAIT_MS, retry: 90000, tries: 3, concurrency: 4, backoff: [2000, 6000, 15000] };

export const hhmm = (ms) => new Date(ms).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false });
export const short = (id) => String(id).slice(0, 8);

const lanesNote = (l) => (l ? ` You had said ${l.lanes ?? 'some'} lane${l.lanes === 1 ? ' was' : 's were'} still running${l.minutes != null ? ` (about ${l.minutes} min from done)` : ''}: the restart went ahead without waiting longer, so those lanes were stopped; restart them from their pushed state.` : '');
const MAX_NAMED = 8;
const named = (list) => list.slice(0, MAX_NAMED).map((w) => (w.what && w.what !== w.name ? `${w.name} (${w.what})` : w.name)).join('; ') + (list.length > MAX_NAMED ? `; and ${list.length - MAX_NAMED} more` : '');
// What was running when the app stopped, by name, so the session restarts exactly those. dead: deadWork()'s answer.
export const deadNote = (dead) => {
  const parts = [];
  if (dead?.subagents?.length) parts.push(`background subagents: ${named(dead.subagents)}`);
  if (dead?.shells?.length) parts.push(`shell jobs: ${named(dead.shells)}`);
  return parts.length ? ` These were running when it stopped, and are dead: ${parts.join('. ')}. Restart each one that is not finished from its pushed state.` : '';
};
export const resumeText = ({ at, why, lanes = null, dead = null }) => `The app was restarted at ${hhmm(at)}${why ? ` for ${why}` : ''}; resume where you left off. Anything that was in flight when it stopped (a shell command, a subagent, a send or a push) was interrupted: re-check its real state before relying on it, and redo it if it did not finish. Your background subagents and shell jobs were stopped; restart any unfinished ones from their pushed state.${deadNote(dead)}${lanesNote(lanes)}`;

// Candidates for a resume message. before/after: [{ id, state: 'busy'|'idle', interrupted }]. A flag the app set before the
// restart (an old crash nobody resumed) is not this restart's doing and is left alone. Each target also says whether it is
// still a live session (known), and whether its history is over the resume cap (oversize: its bytes, sizeWhy: why).
export function pickTargets({ before, after, also = [] }) {
  const was = new Map(before.map((s) => [s.id, s]));
  const now = new Map(after.map((s) => [s.id, s]));
  const out = [];
  const add = (id, why) => { if (!out.some((t) => t.id === id)) out.push({ id, why }); };
  for (const s of before) if (s.state === 'busy' && !s.stale) add(s.id, `was working (${s.why})`);
  for (const s of after) if (s.interrupted && !s.stale && !was.get(s.id)?.interrupted) add(s.id, 'the app marked it interrupted by the restart');
  for (const id of also) add(id, 'named with --also');
  return out.map((t) => {
    const s = now.get(t.id);
    if (was.get(t.id)?.state === 'busy' && !also.includes(t.id)) t.checkFinished = true;
    return { ...t, known: now.has(t.id), title: (s || was.get(t.id))?.title || null, oversize: s?.oversize ?? null, sizeWhy: s?.oversize ? s.why : null };
  });
}

// fn over items, at most `limit` at a time; results in the order of items.
export async function pooled(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i]);
  }));
  return out;
}

// A queued prompt can precede the previous run's last turn. Use file order for
// events in the same millisecond and the interaction ID when the app supplies it.
function latestPrompt(events) {
  const i = events.findLastIndex((e) => e.agentId === undefined && e.type === 'user.message');
  if (i < 0) return null;
  const run = events[i].data?.interactionId;
  const started = events.slice(i + 1).some((e) => e.agentId === undefined && (!run || e.data?.interactionId === run)
    && (e.type === 'assistant.turn_start' || (run && e.type === 'assistant.message')));
  return { at: Date.parse(events[i].timestamp), started };
}

// The watch can infer a stop from ordinary output. Skipping recovery needs a
// terminal receipt for the same shell, not words printed by the command.
function shellsFinished(events) {
  const calls = new Map(), pending = new Set();
  const boundary = events.findLastIndex((e) => e.agentId === undefined && (e.type === 'session.start' || e.type === 'session.resume'));
  for (const { type, data, agentId } of events.slice(boundary + 1)) {
    if (agentId !== undefined) continue;
    if (type === 'system.notification' && data?.kind?.type === 'shell_completed' && data.kind.shellId != null) pending.delete(String(data.kind.shellId));
    if (type === 'tool.execution_start' && ((data?.toolName === 'bash' && data.arguments?.mode === 'async') || data?.toolName === 'read_bash' || data?.toolName === 'stop_bash')) {
      if (!data.toolCallId || calls.has(data.toolCallId)) return false;
      calls.set(data.toolCallId, data);
    }
    if (type !== 'tool.execution_complete') continue;
    const call = calls.get(data?.toolCallId);
    if (!call) continue;
    calls.delete(data.toolCallId);
    const output = typeof data.result === 'string' ? data.result : data.result?.content;
    if (call.toolName === 'stop_bash') {
      if (data.success === true && call.arguments?.shellId != null) pending.delete(String(call.arguments.shellId));
      continue;
    }
    if (typeof output !== 'string') return false;
    const exit = /(?:^|\n)<shellId: ([\w-]+) completed with exit code -?\d+>\s*$/.exec(output)?.[1];
    const shell = call.arguments?.shellId;
    if (call.toolName === 'bash') {
      const handle = /(?:^|\n)<?shellId:\s*([\w-]+)>?\s*$/.exec(output)?.[1];
      const id = String(shell ?? handle ?? exit ?? '');
      if (!id || (handle && handle !== id)) return false;
      if (exit !== id) pending.add(id);
    } else if (shell != null && exit === String(shell)) pending.delete(exit);
  }
  return !calls.size && !pending.size;
}

function finishedTurn(lines, events, id, size, dead) {
  if (!size || dead.subagents.length) return false;
  // Shutdown closes the runtime, not a turn. Only recovery looks immediately before it.
  const [last] = parseLines(lines.slice(-2, -1));
  if (last?.type === 'session.shutdown' && last.agentId === undefined) lines = lines.toSpliced(-2, 1);
  if (!recentHistoryFacts(lines, id, size)?.turnEnded) return false;
  return !loopState(lines).working && shellsFinished(events);
}

// Logs and skips finished turns. Sends the resume message to the remaining targets (not the held ones), then waits for a turn.
// { id, title, why, outcome, tries?, last?, successor_id? } where outcome is 'resumed', 'already continued', 'handed off',
// 'gone: ...' or 'NOT RESUMED ...'.
// A target over the cap is handed off when `handoff` (or `deps.handoff`) is provided; otherwise it is logged and handed to
// deps.heldBack, never sent. When anything resumed, the record goes to <state>/resume-last.json, which the health watch follows.
export async function resume(deps, { targets, startedAt, restartedAt, why = null, lanes = new Map(), t = {}, log = () => {}, handoff = null }) {
  const tt = { ...RESUME_T, ...t };
  const held = targets.filter((tg) => tg.oversize);
  const runHandoff = handoff ?? deps.handoff ?? null;
  const handoffResults = [];
  if (held.length && runHandoff) {
    for (const tg of held) {
      const rec = { id: tg.id, title: tg.title, why: tg.why };
      let r;
      try {
        const warning = await scheduleWarning(deps, tg);
        r = warning ? { ok: false, ...warning } : await runHandoff(tg);
      } catch (e) {
        r = { ok: false, error: e?.message || String(e) };
      }
      if (r?.ok && r.successor_id) {
        log(`${short(tg.id)}${tg.title ? ` "${tg.title}"` : ''}: over cap (${tg.sizeWhy}); handed off to ${short(r.successor_id)}${r.name ? ` "${r.name}"` : ''}`);
        if (r.note) log(r.note);
        handoffResults.push({ ...rec, outcome: 'handed off', successor_id: r.successor_id, ...(r.note ? { note: r.note } : {}) });
      } else {
        const err = r?.error || 'no successor created';
        log(`${short(tg.id)}${tg.title ? ` "${tg.title}"` : ''}: NOT resumed: ${tg.sizeWhy}; automatic hand-off failed (${err})`);
        deps.heldBack?.([{ id: tg.id, title: tg.title, bytes: tg.oversize }]);
        handoffResults.push({ ...rec, outcome: `NOT RESUMED (over cap; hand-off failed: ${err})` });
      }
    }
  } else {
    for (const tg of held) log(`${short(tg.id)}${tg.title ? ` "${tg.title}"` : ''}: NOT resumed: ${tg.sizeWhy}; it needs a hand-off to a fresh session`);
    if (held.length) deps.heldBack?.(held.map((tg) => ({ id: tg.id, title: tg.title, bytes: tg.oversize })));
  }
  const normalResults = await pooled(targets.filter((tg) => !tg.oversize), Math.max(1, tt.concurrency || 1), async (tg) => {
    const rec = { id: tg.id, title: tg.title, why: tg.why };
    if (!tg.known) return { ...rec, outcome: 'gone: the app has no such live session (archived or deleted)' };
    const { lines } = deps.history(tg.id);
    const dead = deadWork(lines);
    const events = parseLines(lines);
    let prompt = latestPrompt(events);
    if (prompt?.at > startedAt) {
      // Another resumer got there first: only its turn counts. If none starts, we send our own.
      const end = deps.now() + tt.retry;
      while (deps.now() < end && !prompt?.started) {
        await deps.sleep(3000);
        prompt = latestPrompt(parseLines(deps.history(tg.id).lines));
      }
      if (prompt?.started) return { ...rec, outcome: 'already continued' };
      log(`${short(tg.id)}: continued by someone else but no turn followed; sending our own`);
    } else if (tg.checkFinished && !lanes.has(tg.id) && (!prompt || prompt.started) && finishedTurn(lines, events, tg.id, deps.historySize(tg.id), dead)) {
      // A frozen app can leave the running flag set. Check here, after the safe-point wait and both snapshots.
      log(`${short(tg.id)}${tg.title ? ` "${tg.title}"` : ''}: left alone: its last turn finished and no new work followed`);
      return null;
    }
    const text = resumeText({ at: restartedAt, why, lanes: lanes.get(tg.id) || null, dead });
    for (let tries = 1; tries <= tt.tries; tries++) {
      const at = deps.now();
      const s = await sendTo(deps, tg.id, text, tt.delivery, 'immediate', { deliveryEvidence: true });
      log(`${short(tg.id)}: send ${tries}: ${s.ok ? s.reply : `${unconfirmed(s) ? 'not confirmed' : 'refused'} (${s.said || s.error || s.reply})`}`);
      if (!s.ok) {
        if (s.held) return { ...rec, outcome: `NOT RESUMED (${s.error})` };
        rec.last = s.said || s.error || s.reply;
        // Nobody can say whether a send the app did not confirm or refuse arrives, so it is not sent a second time: only its turn counts.
        if (unconfirmed(s)) {
          for (const end = deps.now() + tt.retry; deps.now() < end;) {
            if (tookTurnSince(deps.history(tg.id).lines, at)) return { ...rec, outcome: 'resumed', tries };
            await deps.sleep(3000);
          }
          return { ...rec, outcome: 'NOT RESUMED (the app did not confirm the message, so whether it arrived is unknown; not sent again)' };
        }
        if (/archived|not found|unknown session/i.test(rec.last)) return { ...rec, outcome: `gone: ${rec.last}` };
        if (tries < tt.tries) await deps.sleep((tt.backoff || [])[Math.min(tries - 1, (tt.backoff || []).length - 1)] ?? 0);
        continue;
      }
      for (const end = deps.now() + tt.retry; deps.now() < end;) {
        if (tookTurnSince(deps.history(tg.id).lines, at)) return { ...rec, outcome: 'resumed', tries };
        await deps.sleep(3000);
      }
      rec.last = 'delivered but no new turn';
    }
    return { ...rec, outcome: `NOT RESUMED after ${tt.tries} tries (${rec.last || 'no reply'})` };
  });
  const results = [...handoffResults, ...normalResults.filter((r) => r !== null)];
  const failed = results.filter((r) => !/^(resumed|already continued|handed off|gone)/.test(r.outcome));
  if (failed.length) log(`NOT RESUMED: ${failed.length} of ${results.length} session(s): ${failed.map((r) => `${short(r.id)}${r.title ? ` "${r.title}"` : ''}: ${r.outcome}`).join('; ')}`);
  const resumed = results.filter((r) => r.outcome === 'resumed' || r.outcome === 'already continued' || r.outcome === 'handed off').map((r) => r.successor_id ?? r.id);
  const state = deps.state ?? stateDir();
  // A test's made-up ids never go into the real state folder: the health watch would follow them as a roster.
  const fixture = path.resolve(state) === path.resolve(stateDir()) && [...resumed, ...results.map((r) => r.id)].some(isFixtureId);
  if (resumed.length && !fixture) recordResume(state, { at: new Date(deps.now()).toISOString(), why, since: new Date(restartedAt).toISOString(), resumed, results });
  return results;
}

// Everything but a message that was never written (notSent) or that the app clearly refused may have arrived.
const unconfirmed = (s) => !s.ok && !s.held && !s.notSent && s.reply !== 'error';

// A test fixture's session id: one hex digit eight times, then -0000-4000-8000-. No real session id looks like this.
const isFixtureId = (id) => /^([0-9a-f])\1{7}-0000-4000-8000-[0-9a-f]{12}$/i.test(String(id));

// A courtesy: the health watch reads it, and a failure to write it never fails a resume.
function recordResume(state, record) {
  try {
    fs.mkdirSync(state, { recursive: true });
    fs.writeFileSync(path.join(state, 'resume-last.json'), JSON.stringify(record, null, 2));
  } catch { /* the record is a courtesy */ }
}
