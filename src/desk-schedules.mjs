// Project only destinations. Desk's owner decides whether to transfer the work.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { allSuccessions, liveSuccessorOf, verifySuccessionChain } from './handoff.mjs';
import { lookupSessionIds, rowMatchesId } from './rows.mjs';
import { drainsDir } from './store.mjs';
import { connectedCutovers, explicitStopReason, matchingRunnerCutovers, resolveWakeTarget, stoppedReason, wakesConfig } from './wakes.mjs';

const quoted = value => JSON.stringify(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ');

// Only the configured poll can select a collection; never inspect paths printed in a wake.
function pollSource(command, dir) {
  if (!command.some((arg, i) => arg === 'schedule' && command[i + 1] === 'poll')) return null;
  const index = command.findIndex(arg => arg === '--config' || arg.startsWith('--config='));
  if (index === -1) return '*';
  const file = command[index] === '--config' ? command[index + 1] : command[index].slice('--config='.length);
  if (!file) return null;
  const relative = path.relative(dir, file);
  if (relative === 'schedules.json') return '*';
  return path.dirname(relative) === 'schedules.d' ? relative : null;
}

// Desk polls the primary file and visible owner files together. A broken collection is not an empty one.
export function deskSchedules(dir = drainsDir()) {
  const entries = [];
  const names = new Set();
  const problems = [];
  const read = (source, optional = false) => {
    const file = path.join(dir, source);
    try {
      const stat = fs.lstatSync(file, { throwIfNoEntry: !optional });
      if (!stat) return;
      if (!stat.isFile()) throw new Error('not a regular file');
      const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
      const raw = fs.readFileSync(file, { encoding: 'utf8', flag: O_RDONLY | O_NOFOLLOW | O_NONBLOCK });
      const list = JSON.parse(raw)?.schedules;
      if (!Array.isArray(list)) throw new Error('missing schedules');
      for (const item of list) {
        const session = typeof item?.session === 'string' && item.session.trim();
        const name = item?.name === undefined ? session : typeof item.name === 'string' && item.name.trim();
        if (!session || !name || names.has(name)) problems.push(source);
        if (!session) continue;
        names.add(name);
        entries.push({ name: name || session, session, source, ...(item.name === undefined ? { unnamed: true } : {}) });
      }
    } catch {
      // JSON parse errors can quote the private prompt.
      problems.push(source);
    }
  };
  read('schedules.json', true);
  const folder = path.join(dir, 'schedules.d');
  try {
    const stat = fs.lstatSync(folder, { throwIfNoEntry: false });
    if (stat) {
      if (!stat.isDirectory()) throw new Error('not a directory');
      for (const file of fs.readdirSync(folder).sort()) {
        if (!file.startsWith('.') && file.endsWith('.json')) read(`schedules.d/${file}`);
      }
    }
  } catch {
    problems.push('schedules.d');
  }
  let runners = [];
  if (entries.length) {
    try {
      const config = wakesConfig();
      if (config.enabled) {
        for (const runner of config.runners) {
          const source = pollSource(runner.command, dir);
          if (source && runner.cutovers?.length) runners.push({ source, cutovers: runner.cutovers });
        }
      }
    } catch {
      problems.push('wakes.json');
    }
  }
  return { entries, runners, problems: [...new Set(problems)] };
}

function confirmedSuccessor(d, row, listed) {
  const live = listed.filter(r => !r.archived);
  if (!live.some(r => r.id === row.id)) return null;
  const liveIds = live.map(r => r.id);
  const claims = allSuccessions(d, liveIds, { write: false });
  const id = liveSuccessorOf(row.id, liveIds, claims);
  const target = live.find(r => r.id === id);
  if (!target || target.identityHold || stoppedReason(d, target)) return null;
  const verified = verifySuccessionChain(row.id, id, claims, { liveIds, deps: d });
  if (!verified.ok || verified.chain.slice(1).some(next => claims[next]?.marker !== 'structured')) return null;
  if (verified.chain.slice(0, -1).some(prev => explicitStopReason(live.find(r => r.id === prev), d))) return null;
  return id;
}

export function scheduleNames(entries) {
  return [...Map.groupBy(entries, s => s.source)].map(([file, jobs]) =>
    `${jobs.map(s => quoted(s.name) + (s.routing ? ` (${s.routing} to ${quoted(s.effective_session)})` : '')).join(', ')} in ${quoted(file)}`).join('; ');
}

// Use the same address precedence as delivery. Unlike a best-effort wake lookup, an unreadable
// alias table cannot certify that archiving an apparently unrelated session is safe.
async function destinations(d, row, listed, config) {
  const schedules = [];
  const addresses = new Map();
  const unresolved = [];
  let uncertain = false, failed = false;
  const lookup = async raw => {
    if (addresses.has(raw)) {
      failed ||= addresses.get(raw).failed;
      return addresses.get(raw);
    }
    const matches = listed.filter(r => rowMatchesId(r, raw));
    let ids = matches.map(r => r.id);
    let missed = false;
    if (!ids.length) {
      try {
        ids = (await lookupSessionIds(d, raw, { strict: true })).map(m => m.sessionId);
      } catch {
        failed = missed = true;
      }
    }
    const previous = rowMatchesId(row, raw);
    const address = {
      id: ids.length === 1 ? ids[0] : raw,
      ambiguous: ids.length > 1 || (previous && !ids.includes(row.id)),
      here: ids.includes(row.id) || previous,
      failed: missed,
    };
    addresses.set(raw, address);
    return address;
  };
  for (const entry of config.entries) {
    failed = false;
    const source = await lookup(entry.session);
    const routes = config.runners.filter(r => r.source === '*' || r.source === entry.source)
      .map(r => matchingRunnerCutovers(entry, r)).filter(cuts => cuts.length);
    const targets = new Set();
    let affected = source.here, ambiguous = source.ambiguous, routing;
    for (const cuts of routes.length ? routes : [[]]) {
      const cutovers = [];
      for (const cut of cuts) {
        const from = await lookup(cut.from);
        const to = await lookup(cut.to);
        cutovers.push({ ...cut, from: from.id, to: to.id, here: to.here, ambiguous: from.ambiguous || to.ambiguous });
      }
      const active = connectedCutovers(source.id, cutovers.filter(c => c.schedule), cutovers.filter(c => !c.schedule));
      ambiguous ||= active.some(c => c.ambiguous);
      const result = resolveWakeTarget(d, listed, { name: entry.name, session: source.id, cutovers: active }, { write: false });
      if (result.hold && (active.some(c => c.here) || source.here)) {
        affected = true;
        ambiguous = true;
      } else if (result.row) {
        targets.add(result.row.id);
        affected ||= result.row.id === row.id;
        if (result.cutover) routing = 'cutover';
        else if (result.row.id !== source.id) routing = 'handoff';
      }
    }
    if (failed) unresolved.push(entry);
    if (!affected) continue;
    uncertain ||= ambiguous || targets.size > 1;
    schedules.push({ ...entry, ...(routing && targets.size === 1 ? { routing, effective_session: [...targets][0] } : {}) });
  }
  return { schedules, uncertain, unresolved };
}

export const wakeConsequence = 'Wakes to this session will stop. They may follow a successor or fallback instead, or fail to reach anyone.';
export const schedulesChanged = (config) => !isDeepStrictEqual(config, deskSchedules());
export const changedScheduleWarning = (row) => ({
  code: 'desk-schedules', desk_schedules: [],
  error: `Desk schedule destinations changed. Fix: review them again with shepherd archive ${row.id} --dry-run.`,
});

export async function scheduleWarning(d, row, listed = [row], { keepWorktree, config = deskSchedules(), leaveSchedules } = {}) {
  if (leaveSchedules !== undefined && !listed.some(r => !r.archived && r.id === row.id)) return changedScheduleWarning(row);
  let schedules = [], uncertain = false, unresolved = [];
  if (config.entries.length) {
    ({ schedules, uncertain, unresolved } = await destinations(d, row, listed, config));
    // The database reads can outlast a concurrent owner edit.
    if (schedulesChanged(config)) return changedScheduleWarning(row);
  }
  if (!schedules.length && !config.problems.length && !unresolved.length) return leaveSchedules === undefined ? null : changedScheduleWarning(row);
  const details = { code: 'desk-schedules', desk_schedules: schedules };
  const names = schedules.length ? `Desk schedules: ${scheduleNames(schedules)}. ` : '';
  // A duty can direct the owner to a preview. Only an explicit archive can leave schedules behind, whether they are
  // known or could not be checked. The confirmation covers exactly what the owner was shown.
  const review = (warning, problem, shown, after) => {
    if (keepWorktree === undefined) return { ...warning, error: `${problem} Review the choice with shepherd archive ${row.id} --keep-worktree --dry-run.` };
    const confirmation = createHash('sha256').update(JSON.stringify([row.id, schedules, ...shown])).digest('hex').slice(0, 16);
    const retry = `shepherd archive ${row.id}${keepWorktree ? ' --keep-worktree' : ''} --leave-schedules ${confirmation} --why "<reason>"`;
    return { ...warning, leave_schedules: confirmation, error: `${problem} ${after} To archive anyway with the owner's approval, run ${retry}.` };
  };
  // Name everything that could not be checked, so a confirmation never covers a problem the owner was not shown.
  const unchecked = [
    ...(config.problems.length ? [`Could not verify Desk schedules in ${config.problems.map(quoted).join(', ')}. Fix: have the owner check the files with Desk's schedule status, then retry.`] : []),
    ...(unresolved.length ? [`Could not verify Desk schedule destinations: ${scheduleNames(unresolved)}. Fix: check the session database and retry the preview.`] : []),
    ...(uncertain ? ['The destination is ambiguous or the cutover is unverified. Fix: check shepherd sessions and the Desk runner, then retry with full IDs.'] : []),
  ];
  if (unchecked.length) {
    return review({ ...details, unchecked }, `${names}${unchecked.join(' ')}`, ['unchecked', ...unchecked],
      'Until then, a schedule nobody has named here could still wake this session.');
  }
  const successor = confirmedSuccessor(d, row, listed);
  const move = successor
    ? `To move them, have the owner approve the transfer in Desk and set session to ${successor}.`
    : 'No verified successor yet. Have the owner check or prepare one before changing session in Desk.';
  const preserve = schedules.some(s => s.unnamed) ? ' For unnamed schedules, set name to the old session value first.' : '';
  const route = schedules.some(s => s.routing === 'cutover') ? ' Check the scheduled wake cutover as well as the Desk destination.' : '';
  return review({ ...details, ...(successor ? { successor_id: successor } : {}) }, `${names}${wakeConsequence} Fix: ${move}${preserve}${route}`, [successor], 'Retry after the move.');
}

// The same schedules and problems give the same key, whoever they currently wake.
export const scheduleKey = ({ desk_schedules = [], unchecked = [] }) => createHash('sha256')
  .update(JSON.stringify([desk_schedules.map(({ name, session, source }) => [name, session, source]), unchecked])).digest('hex');

export function scheduleHold(row, warning, apply) {
  return {
    what: 'hold', id: row.id, name: row.name, reason: warning.code, done: false, why: warning.error,
    desk_schedules: warning.desk_schedules, ...(warning.unchecked ? { unchecked: warning.unchecked } : {}), ...(warning.successor_id ? { successorId: warning.successor_id } : {}),
    ...(apply ? { error: warning.error } : {}),
  };
}
