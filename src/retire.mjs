// Retirement. The sidebar shows live jobs only. When `shepherd retire apply` runs, two kinds of session leave it, through
// the app's archive (reversible, worktree kept), logged in the state folder:
//
// - Handed off: a session whose job has a newer owner, a later session's first message says `Succeeds: <its id>` (handoff.mjs).
//   It goes once that successor is live, healthy and has finished its first turn, and the predecessor has been idle for
//   HANDOFF_QUIET_MS without an explicit person stop. A predecessor carrying an ongoing automation is held unless its
//   automation is cleared or explicitly superseded for that exact verified (predecessor, successor) pair.
// - Finished: an idle session whose coordinator is archived or gone, with no open pull request and no automation, and no turn
//   for FINISHED_IDLE_MS.
//
// None of these ever goes while it runs, waits on a person, or is stuck, or while a session it coordinates still works: the app
// archives a session without its children, which keep running but can no longer report to it, so a predecessor stays until
// its children are idle, and its successor is then told which children it had. Nothing here runs on its own, and nothing
// here archives or stops a session because the Mac is short of memory.
import { ShepherdError } from './error.mjs';
import { tellAgent } from './health-watch.mjs';
import { coordinatorOf } from './coordinator.mjs';
import { scheduleHold, scheduleWarning } from './desk-schedules.mjs';
import { liveRivalClaimants, liveSuccessorOf, mergeSuccessions, readLineage, refreshSuccessions, succeedsAny, successorOf, verifySuccessionChain } from './handoff.mjs';
import { plain } from './notice.mjs';
import { rowIds } from './rows.mjs';
import { guardedMessages, identityHold, retirementInventory, timerFingerprint } from './retire-inventory.mjs';
import { childReason, failedPlan, planReport, primaryClassifier, reportLines } from './retire-report.mjs';
import { SEND_WAIT_MS, archiveRow, drainTargets, drainsDir, isDrainProtected, isOversizeSession, readJson, statePath, writeJson } from './store.mjs';
import { deps } from './sessions.mjs';
import { sendOnce } from './socket.mjs';
import { landedGate } from './landed.mjs';
import { explicitStopReason, stoppedReason } from './wakes.mjs';

export { drainTargets, drainsDir };

import { noticeOversizedSessions, OVERSIZE_BYTES, queueArchiveNotice, readOversize, whereItLeftOff } from './size-watch.mjs';

export const HANDOFF_QUIET_MS = 5 * 60_000;
/** A day: an orphan quiet this long has had a full day for its coordinator's successor to pick it up. */
export const FINISHED_IDLE_MS = 24 * 3_600_000;

const quietSince = (row) => Math.max(Date.parse(row.lastActivity ?? '') || 0, Date.parse(row.updatedAt ?? '') || 0);
const settled = (row) => !row.isRunning && row.state === 'idle' && !row.awaiting && !row.remote;
// A cloud-hosted session has no working folder here and no local history to read, so its idle state rests on the app's own
// word (not running, nothing awaited) and its last update. That is weaker than a local session's, so it waits a full day.
const settledRemote = (row) => row.remote && !row.isRunning && row.state === 'idle' && !row.awaiting;
const recordedCoordinator = (row) => row.coordinatingCreatorSessionId ?? (row.inventory ? null : row.parentSessionId);
const short = (id) => id.slice(0, 8);

const SESSION_ID = /^[A-Za-z0-9-]+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isRecord = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const canonicalId = (value) => {
  const s = typeof value === 'string' ? value.trim() : '';
  if (!s || !SESSION_ID.test(s)) return null;
  return UUID.test(s) ? s.toLowerCase() : s;
};
const sameId = (a, b) => {
  const ca = canonicalId(a);
  const cb = canonicalId(b);
  return Boolean(ca && cb && ca.toLowerCase() === cb.toLowerCase());
};

function validSupersession(entry, expectedKey = null) {
  if (!isRecord(entry)) return null;
  const predecessor = canonicalId(entry.predecessor);
  const successor = canonicalId(entry.successor);
  const why = typeof entry.why === 'string' ? plain(entry.why, 240).trim() : '';
  if (!predecessor || !successor || sameId(predecessor, successor) || !why) return null;
  if (expectedKey !== null && !sameId(expectedKey, predecessor)) return null;
  const at = typeof entry.at === 'string' && entry.at.trim() ? entry.at.trim() : null;
  const fingerprint = typeof entry.timerFingerprint === 'string' && /^[a-f0-9]{64}$/.test(entry.timerFingerprint) ? entry.timerFingerprint : null;
  return { predecessor, successor, why, ...(at ? { at } : {}), ...(fingerprint ? { timerFingerprint: fingerprint } : {}) };
}

export const retireSupersessionsFile = (d) => statePath(d, 'retireSupersessions');

// Durable explicit automation supersessions persisted in <state>/retire-supersessions.json. Invalid or malformed entries are ignored (fail closed).
export function readAutomationSupersessions(d) {
  if (!d?.state) return {};
  const raw = readJson(statePath(d, 'retireSupersessions'), { sessions: {} })?.sessions;
  if (!isRecord(raw)) return {};
  const out = {};
  for (const [key, entry] of Object.entries(raw)) {
    const valid = validSupersession(entry, key);
    if (valid) out[valid.predecessor] = valid;
  }
  return out;
}

// Record an explicit automation supersession bound to one exact (predecessor, successor) pair with a non-empty reason.
function recordSupersession(d, { predecessor, successor, why } = {}, inventory = null) {
  if (!d?.state) {
    throw new ShepherdError({ code: 'retire-supersede', problem: 'no Shepherd state folder is configured', fix: 'pass deps with a state folder or run shepherd retire supersede' });
  }
  const pred = canonicalId(predecessor);
  if (!pred) {
    throw new ShepherdError({ code: 'retire-supersede', problem: `predecessor session id "${predecessor ?? ''}" is not valid`, fix: 'pass the full predecessor session id (letters, digits and hyphens only)' });
  }
  const succ = canonicalId(successor);
  if (!succ) {
    throw new ShepherdError({ code: 'retire-supersede', problem: `successor session id "${successor ?? ''}" is not valid`, fix: 'pass the full successor session id with --to <successor-id>' });
  }
  if (sameId(pred, succ)) {
    throw new ShepherdError({ code: 'retire-supersede', problem: `predecessor and successor must be different sessions (both are ${pred})`, fix: 'pass the live successor session id with --to <successor-id>' });
  }
  const cleanWhy = typeof why === 'string' ? plain(why, 240).trim() : '';
  if (!cleanWhy) {
    throw new ShepherdError({ code: 'retire-supersede', problem: 'a non-empty reason is required to supersede an ongoing automation', fix: `run shepherd retire supersede ${pred} --to ${succ} --why "<how the automation moved or retired>"` });
  }
  const at = new Date(typeof d.now === 'function' ? d.now() : Date.now()).toISOString();
  const record = { predecessor: pred, successor: succ, why: cleanWhy, at };
  if (inventory) {
    if (inventory.listed.some((r) => r.identityHold && rowIds(r).some((id) => sameId(pred, id) || sameId(succ, id)))) {
      throw new ShepherdError({ code: 'retire-supersede', problem: 'a hand-off session has an ambiguous identity', fix: 'check the conflicting links in shepherd retire plan' });
    }
    const row = inventory.listed.find((r) => r.id === pred);
    const fingerprint = timerFingerprint(row, record);
    if (!fingerprint) throw new ShepherdError({ code: 'retire-supersede', problem: 'could not verify the current automation', fix: 'check the predecessor and its schedule before running shepherd retire supersede again' });
    record.timerFingerprint = fingerprint;
  }
  const sessions = readAutomationSupersessions(d);
  for (const key of Object.keys(sessions)) {
    if (sameId(key, pred)) delete sessions[key];
  }
  sessions[pred] = record;
  try {
    writeJson(statePath(d, 'retireSupersessions'), { sessions }, { strict: true });
  } catch (error) {
    throw new ShepherdError({ code: 'retire-supersede', problem: `could not write ${statePath(d, 'retireSupersessions')} (${error.message})`, fix: 'check permissions on the Shepherd state folder and try again' });
  }
  return record;
}

// Keep the state-only library call synchronous. Its record cannot authorize a
// database-backed archive. Only explicit confirmation can bind a timer.
export function supersedeAutomation(d, options) {
  return recordSupersession(d, options);
}

export async function supersedeCurrentAutomation(d, options) {
  const { timerFingerprint: _fingerprint, ...receipt } = recordSupersession(d, options, await retirementInventory(d));
  return receipt;
}

// Remove a previously recorded automation supersession for `predecessor`.
export function clearAutomationSupersession(d, predecessor) {
  if (!d?.state) {
    throw new ShepherdError({ code: 'retire-supersede', problem: 'no Shepherd state folder is configured', fix: 'pass deps with a state folder or run shepherd retire clear-supersede' });
  }
  const pred = canonicalId(predecessor);
  if (!pred) {
    throw new ShepherdError({ code: 'retire-supersede', problem: `predecessor session id "${predecessor ?? ''}" is not valid`, fix: 'pass the full predecessor session id' });
  }
  const sessions = readAutomationSupersessions(d);
  let cleared = false;
  for (const key of Object.keys(sessions)) {
    if (sameId(key, pred)) {
      delete sessions[key];
      cleared = true;
    }
  }
  if (cleared) {
    try {
      writeJson(statePath(d, 'retireSupersessions'), { sessions }, { strict: true });
    } catch (error) {
      throw new ShepherdError({ code: 'retire-supersede', problem: `could not write ${statePath(d, 'retireSupersessions')} (${error.message})`, fix: 'check permissions on the Shepherd state folder and try again' });
    }
  }
  return { predecessor: pred, cleared };
}

function normalizeSuperseded(d, superseded) {
  if (superseded == null) return readAutomationSupersessions(d);
  const out = {};
  if (Array.isArray(superseded)) {
    for (const item of superseded) {
      const valid = validSupersession(item);
      if (valid) out[valid.predecessor] = valid;
    }
    return out;
  }
  if (isRecord(superseded)) {
    const source = isRecord(superseded.sessions) ? superseded.sessions : superseded;
    for (const [key, item] of Object.entries(source)) {
      const valid = validSupersession(item, key);
      if (valid) out[valid.predecessor] = valid;
    }
  }
  return out;
}

function findSupersession(map, predecessorId) {
  const want = canonicalId(predecessorId);
  if (!want) return null;
  if (map[want]) return map[want];
  for (const entry of Object.values(map)) {
    if (sameId(entry.predecessor, want)) return entry;
  }
  return null;
}

export function childrenNote(predecessor, children) {
  const list = children.map((child) => `"${plain(child.name, 60)}" (${child.id}${child.automation ? ', still has an active automation' : ''})`).join(', ');
  return `I archived "${plain(predecessor.name, 60)}" (${predecessor.id}), the session you succeed, now that you have taken over and it is idle. It coordinated ${list}. They are idle and can no longer report to it; message them by id if their work continues. The archive is reversible from the app.`;
}

// The retire duties' deps: Shepherd's app deps, and the agent's notices (the health watch's tell).
export function retireDeps({ copilotHome, base = deps({ copilotHome }) } = {}) {
  return { ...base, tell: tellAgent({ state: base.state }) };
}

const doSend = async (d, id, text) => (d.send ? d.send(id, text) : sendOnce(d, id, text, SEND_WAIT_MS, 'immediate'));
const stillAuthorized = (d, authorization) => !authorization ||
  JSON.stringify(findSupersession(readAutomationSupersessions(d), authorization.predecessor)) === JSON.stringify(authorization);

export function retirementTargets(d, listed) {
  const targets = new Set(d.drainTargets ? d.drainTargets() : drainTargets());
  for (const row of listed) if (rowIds(row).some((id) => targets.has(id))) targets.add(row.id);
  return targets;
}

// Archives the handed-off and the finished sessions among `listed`. Returns one entry per decision: { what: 'archive' |
// 'hold', id, name, reason, why, done }. apply: false decides the same and changes nothing.
export async function retireSessions(listed, d, { apply = false, superseded = null, verify = null, orphanBlocker, oversize = null, attempted = new Set(), plan = null, watched = null } = {}) {
  const now = d.now();
  if (plan) plan.now = now;
  const successions = refreshSuccessions(d, listed.map((row) => row.id), { write: apply });
  const supersessions = normalizeSuperseded(d, superseded);
  const byId = new Map(listed.map((row) => [row.id, row]));
  const childrenOf = (id) => listed.filter((row) => row.relatedParents?.has(id) || recordedCoordinator(row) === id);
  const busyChildren = (id, except) => childrenOf(id).filter((child) => child.id !== except && !(settled(child) || (!verify && settledRemote(child))));
  const entries = [];
  const gone = new Set();
  const gated = new Set(listed.filter((row) => row.identityHold).map((row) => row.id));
  const targets = retirementTargets(d, listed);
  const fullSuccessions = mergeSuccessions(d?.state ? readLineage(d) : {}, successions);
  const liveIds = new Set(listed.map((row) => row.id));
  const candidates = oversize ? listed.filter((row) => oversize.has(row.id) && !attempted.has(row.id)) : listed;
  const hold = (row, why) => {
    gated.add(row.id);
    entries.push({ what: 'hold', id: row.id, name: row.name, reason: 'unverified', done: false, why, ...(apply ? { error: why } : {}) });
  };
  const archiveIfSafe = async (row, reason, why, successor = null, authorization = null, chain = []) => {
    let gate, holdReason, schedules, authorized = false;
    const checkWork = async () => {
      gate = row.remote ? null : await landedGate(row, d);
      return !gate && (!verify || !await isDrainProtected(d, row.id, { reason, listed }));
    };
    // The socket may take time to open. On apply run the same checks as a plan
    // at the write boundary, then reread the exact authorization last.
    const check = async () => {
      // The socket handles its own review before calling this final check.
      if (!apply || d.archive) schedules = await scheduleWarning(d, row, listed);
      if (schedules) return false;
      const ok = verify ? await verify(row, { successor, chain, authorization, checkWork, children: childrenOf(row.id),
        orphan: !successor, quietBefore: now - (successor ? HANDOFF_QUIET_MS : FINISHED_IDLE_MS),
        explain: (message) => { holdReason = message; } }) : await checkWork();
      authorized = ok && (superseded != null || stillAuthorized(d, authorization));
      return authorized;
    };
    try {
      if (!apply) {
        if (await check()) return true;
      } else {
        attempted.add(row.id);
        if (d.archive ? await check() && await d.archive(row, reason, why) === true
          : await archiveRow(d, row, reason, why, listed, check, warning => { schedules = warning; })) return true;
      }
    } catch { /* Missing evidence or an unanswered archive keeps the session. */ }
    gated.add(row.id);
    if (row.identityHold || (!successor && row.coordinatorHold)) return false;
    if (schedules) entries.push(scheduleHold(row, schedules, apply));
    else if (gate) entries.push(gate);
    else if (holdReason) hold(row, holdReason);
    else if (verify || oversize) hold(row, authorized ? 'the app did not confirm the archive; check the session before retrying'
      : 'could not confirm that the session and its dependencies are safe to archive; retry shepherd retire plan');
    return false;
  };
  for (const row of candidates) {
    if (!settled(row) || !succeedsAny(row.id, targets, fullSuccessions)) continue;
    if (isOversizeSession(d, row.id) && liveSuccessorOf(row.id, liveIds, fullSuccessions)) continue;
    gated.add(row.id);
    entries.push({ what: 'hold', id: row.id, name: row.name, reason: 'drain-target', done: false, why: 'held: an issue drain sends its wakes to this session' });
  }

  for (const row of candidates) {
    if (gated.has(row.id) || !settled(row) || row.wasInterrupted || row.openPullRequest || now - quietSince(row) < HANDOFF_QUIET_MS) continue;
    const direct = Object.entries(successions).find(([, entry]) => entry.predecessor === row.id && entry.turned)?.[0];
    if (!direct) continue;
    const successor = successorOf(row.id, successions);
    if (!successor || !successions[successor]?.turned) continue;
    if (oversize && successor !== oversize.get(row.id)) continue;

    // Preserve intentional person stops: never archive a person-stopped session through hand-off retirement,
    // even if a successor turned or an explicit automation supersession exists.
    const predStop = explicitStopReason(row, d);
    if (predStop) {
      gated.add(row.id);
      entries.push({ what: 'hold', id: row.id, name: row.name, reason: 'stopped', done: false, why: `held: predecessor ${predStop}; intentional stops are never archived by hand-off` });
      continue;
    }

    const heir = byId.get(successor);
    const heirStop = stoppedReason(d, heir);
    if (heirStop) {
      gated.add(row.id);
      entries.push({ what: 'hold', id: row.id, name: row.name, reason: 'successor-stopped', done: false, why: `held: successor ${heir ? `"${plain(heir.name, 60)}" ` : ''}(${short(successor)}) ${heirStop}` });
      continue;
    }
    const chain = verify ? verifySuccessionChain(row.id, successor, fullSuccessions, { liveIds }) : null;
    if (chain && !chain.ok) {
      hold(row, 'could not verify a single hand-off to the successor');
      continue;
    }

    // Archiving a session irreversibly deletes its app-level automation. A successor turn (or even an unconfirmed
    // automation flag on the successor) does not prove trigger transfer: hold unless explicitly superseded for this
    // exact verified (predecessor, successor) pair.
    let matchedSupersession = null;
    if (row.automation) {
      const sup = findSupersession(supersessions, row.id);
      if (!sup) {
        gated.add(row.id);
        entries.push({ what: 'hold', id: row.id, name: row.name, reason: 'automation', done: false, why: `held: carries an ongoing automation and a successor turn does not prove transfer; clear its automation or run \`shepherd retire supersede ${row.id} --to ${successor} --why "<how the duty moved or retired>"\`` });
        continue;
      }
      if (!sameId(sup.successor, successor)) {
        gated.add(row.id);
        entries.push({ what: 'hold', id: row.id, name: row.name, reason: 'automation', done: false, why: `held: carries an ongoing automation; recorded supersession targets ${short(sup.successor)}, not live successor ${short(successor)}; update it with \`shepherd retire supersede ${row.id} --to ${successor} --why "<how the duty moved or retired>"\`` });
        continue;
      }
      const verified = verifySuccessionChain(row.id, successor, fullSuccessions, { liveIds, deps: d });
      if (!verified.ok) {
        gated.add(row.id);
        entries.push({ what: 'hold', id: row.id, name: row.name, reason: 'automation', done: false, why: `held: carries an ongoing automation; succession chain to ${short(successor)} is not verified (${verified.reason})` });
        continue;
      }
      // Caller-supplied pairs can model a hand-off, never authorize a write.
      const preview = !apply && !verify && superseded != null;
      if (!preview && (!verify || superseded != null || !sup.timerFingerprint || sup.timerFingerprint !== timerFingerprint(row, sup))) {
        gated.add(row.id);
        entries.push({ what: 'hold', id: row.id, name: row.name, reason: 'automation', done: false, why: `held: the recorded supersession does not confirm the current automation; check its schedule and prompt, then run \`shepherd retire supersede ${row.id} --to ${successor} --why "<how the duty moved or retired>"\` to confirm it` });
        continue;
      }
      matchedSupersession = sup;
    }

    const busy = busyChildren(row.id, direct);
    if (busy.length) {
      plan?.excluded.set(row.id, childReason(busy));
      gated.add(row.id);
      entries.push({ what: 'hold', id: row.id, name: row.name, reason: 'handed-off', done: false, why: `held while sessions it coordinates still work: ${busy.map((c) => short(c.id)).join(', ')}` });
      continue;
    }
    const why = matchedSupersession
      ? `succeeded by "${plain(heir.name, 60)}" (${short(successor)}); automation superseded (${plain(matchedSupersession.why, 160)}); ${whereItLeftOff(row, d)}`
      : `succeeded by "${plain(heir.name, 60)}" (${short(successor)}); ${whereItLeftOff(row, d)}`;
    const reason = oversize ? 'oversize-handoff' : 'handed-off';
    // The watch may still be handing off another session. Check size before compression, even without a saved flag.
    const notify = apply && (oversize || (watched && (watched[row.id]?.handedOffAt || d.historySize(row.id) > OVERSIZE_BYTES)));
    if (!await archiveIfSafe(row, reason, why, heir, matchedSupersession, chain?.chain)) continue;
    if (notify) queueArchiveNotice(d, row, successor, entries);
    if (apply && matchedSupersession && d?.state && stillAuthorized(d, matchedSupersession)) {
      try { clearAutomationSupersession(d, row.id); } catch { /* best effort cleanup */ }
    }
    gone.add(row.id);
    entries.push({ what: 'archive', id: row.id, name: row.name, successorId: successor, reason, done: apply, why });
    const orphans = childrenOf(row.id).filter((child) => child.id !== direct && child.id !== successor);
    if (apply && orphans.length && heir) {
      const checked = verify ? guardedMessages(d, async () => {
        const current = (await retirementInventory(d)).listed.find((item) => item.id === successor);
        return current && !current.identityHold && current.workspaceId === heir.workspaceId && !current.remote;
      }) : d;
      await doSend(checked, successor, childrenNote(row, orphans)).catch(() => undefined);
    }
  }

  if (oversize) return entries;
  const classify = plan && primaryClassifier(fullSuccessions);
  const liveKeys = new Set([...liveIds].map((id) => id.toLowerCase()));
  for (const row of listed) {
    if (gone.has(row.id) || gated.has(row.id)) continue;
    if (plan && !plan.excluded.has(row.id)) {
      const reason = classify(row);
      if (reason) plan.excluded.set(row.id, reason);
    }
    if (!(settled(row) || (!verify && settledRemote(row))) || row.wasInterrupted || row.openPullRequest || row.automation) continue;
    if (verify && (fullSuccessions[row.id]?.predecessor || Object.values(fullSuccessions).some((entry) => entry.predecessor === row.id))) continue;
    const coordinator = recordedCoordinator(row);
    // A coordinator archived in this pass may have a live successor. Resolve
    // newly orphaned children against the next inventory, never a half-updated one.
    const present = coordinator && liveKeys.has(coordinator.toLowerCase());
    if (!coordinator || present || now - quietSince(row) < FINISHED_IDLE_MS) {
      if (coordinator) plan?.excluded.set(row.id, present ? 'live-coordinator' : 'recent-activity');
      continue;
    }
    if (liveRivalClaimants(coordinator, '', liveIds, fullSuccessions).length) {
      plan?.excluded.set(row.id, 'live-coordinator');
      if (verify) hold(row, 'a live replacement coordinator still owns this session');
      continue;
    }
    const blocker = orphanBlocker?.();
    if (blocker) { hold(row, blocker); continue; }
    // The recorded coordinator may have handed off: a lane that a live successor or the session it reports to still
    // coordinates is not finished.
    const live = coordinatorOf(row, listed, { d, successorOf: (id) => successorOf(id, fullSuccessions) });
    if (live && 'id' in live) {
      plan?.excluded.set(row.id, 'live-coordinator');
      if (byId.get(live.id)?.identityHold) row.coordinatorHold = byId.get(live.id).identityHold;
      else if (verify) hold(row, `this session still reports to ${short(live.id)}`);
      continue;
    }
    const busy = busyChildren(row.id, null);
    if (busy.length) { plan?.excluded.set(row.id, childReason(busy)); continue; }
    if (explicitStopReason(row, d)) { plan?.excluded.set(row.id, 'stopped'); continue; }
    const why = `${row.detail || 'idle'}; ${whereItLeftOff(row, d)}`;
    if (!await archiveIfSafe(row, 'finished', why)) continue;
    gone.add(row.id);
    entries.push({ what: 'archive', id: row.id, name: row.name, reason: 'finished', done: apply, why });
  }
  return entries;
}

// Both duties use the same read-only inventory. Neither needs a sidebar exchange.
export async function watchRetire(d, { apply = false, retire = false, autoHandoff = false } = {}) {
  const out = { retire: [], size: [], errors: [] };
  const plan = retire && !apply ? { excluded: new Map() } : null;
  let inventory;
  try {
    inventory = await retirementInventory(d, plan);
  } catch (e) {
    out.errors.push(`could not read the retirement inventory: ${e.message}. Check data.db and retry shepherd retire plan`);
    if (plan) {
      try { out.report = await failedPlan(d, plan); } catch { /* No trustworthy workspace inventory to count. */ }
    }
    return out;
  }
  const { listed, verify, orphanBlocker } = inventory;
  const attempted = new Set();
  // Compression can clear the size flag on a concurrent watch pass before retirement returns.
  const watched = retire && apply ? readOversize(d) : null;
  if (retire) {
    try { out.retire = await retireSessions(listed, d, { apply, verify, orphanBlocker, attempted, plan, watched }); } catch (e) { out.errors.push(`retire: ${e.message}`); }
  }
  const removed = new Set(out.retire.filter((e) => e.what === 'archive').map((e) => e.id));
  const retired = out.retire.filter((e) => e.what === 'archive' && e.done && e.reason === 'handed-off');
  // Keep confirmed actions even if a later step, such as sending the owner notice, fails.
  try { await noticeOversizedSessions(listed.filter((r) => !removed.has(r.id)), d, { apply, autoHandoff, verify, attempted, retired, actions: out.size }); } catch (e) { out.errors.push(`size watch: ${e.message}`); }
  // A later probe can dispute a session already held by either duty. Keep
  // one decision with all reasons, without copying titles or work details.
  const disputed = new Map();
  for (const row of listed) {
    const conflict = row.identityHold ?? (!row.isRunning && row.coordinatorHold);
    if (conflict) disputed.set(row.id, identityHold(row.id, conflict));
  }
  if (disputed.size) {
    for (const action of [...out.retire, ...out.size]) if (action.what === 'archive') disputed.delete(action.id);
    for (const duty of ['retire', 'size']) out[duty] = out[duty].filter((action) => {
      const hold = disputed.get(action.id);
      if (!hold || action.what !== 'hold') return true;
      const reasons = hold.alsoHeldFor ??= [];
      if (!reasons.includes(action.reason)) reasons.push(action.reason);
      return false;
    });
    for (const entry of disputed.values()) {
      entry.why += otherReasons(entry);
      if (apply) entry.error = entry.why;
      (retire ? out.retire : out.size).push(entry);
    }
  }
  if (plan) out.report = planReport(plan, out.retire);
  return out;
}

function otherReasons(entry) {
  if (!entry.alsoHeldFor) return '';
  const reasons = entry.alsoHeldFor.map((reason) => reason === 'drain-target' ? 'an issue drain sends wakes here' : reason);
  return `. Also held because: ${reasons.join('; ')}`;
}

// One line per action, for the CLI and the watch's log. A plan says what would happen; an applied one says what did.
export function actionLine(e) {
  const verb = e.done ? 'done' : 'plan';
  const reason = e.reason ? ` (${e.reason})` : '';
  if (e.reason === 'ambiguous-identity') return `[${verb}] hold ${e.id}${reason}: ${e.why}`;
  return `[${verb}] ${e.what} ${short(e.id)} "${plain(e.name ?? short(e.id), 60)}"${reason}: ${e.why}`;
}

export function renderRetire(r) {
  // The legacy action shape calls every workspace-less row a chat. Plans
  // can use the actual session type without rewriting those records.
  const chats = new Set(r.report?.chats?.map((chat) => chat.sessionId));
  const planLine = (entry) => {
    if (entry.identity) return actionLine({ ...entry, why: identityHold(entry.id, entry.identity, chats).why + otherReasons(entry) });
    if (entry.what === 'hold' && entry.reason === 'handed-off') {
      return actionLine({ ...entry, why: 'held: not all child sessions are confirmed idle' });
    }
    return actionLine(entry);
  };
  const lines = r.report ? reportLines(r.report, r.retire, r.size, planLine) : [...r.retire, ...r.size].map(actionLine);
  for (const err of r.errors) lines.push(`error: ${err}`);
  return lines.length ? lines.join('\n') : 'nothing to archive, flag or ask';
}
