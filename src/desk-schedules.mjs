// Project only destinations. Desk's owner decides whether to transfer the work.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { allSuccessions, liveSuccessorOf, verifySuccessionChain } from './handoff.mjs';
import { rowMatchesId } from './rows.mjs';
import { drainsDir } from './store.mjs';
import { explicitStopReason, stoppedReason } from './wakes.mjs';

const quoted = value => JSON.stringify(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ');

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
  return { entries, problems: [...new Set(problems)] };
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
    `${jobs.map(s => quoted(s.name)).join(', ')} in ${quoted(file)}`).join('; ');
}

export function scheduleWarning(d, row, listed = [], { keepWorktree, config = deskSchedules() } = {}) {
  const current = listed.find(r => r.id === row.id);
  const schedules = config.entries.filter(s => rowMatchesId(row, s.session) || rowMatchesId(current, s.session));
  if (!schedules.length && !config.problems.length) return null;
  const details = { code: 'desk-schedules', desk_schedules: schedules };
  const names = schedules.length ? `Desk schedules: ${scheduleNames(schedules)}. ` : '';
  if (config.problems.length) {
    return { ...details, error: `${names}Could not verify Desk schedules in ${config.problems.map(quoted).join(', ')}. Fix: have the owner check the files with Desk's schedule status, then retry.` };
  }
  const uncertain = schedules.some(s => listed.filter(r => rowMatchesId(r, s.session)).length > 1);
  const successor = !uncertain && confirmedSuccessor(d, row, listed);
  const move = successor
    ? `To move them, have the owner approve the transfer in Desk and set session to ${successor}.`
    : 'No verified successor yet. Have the owner check or prepare one before changing session in Desk.';
  const preserve = schedules.some(s => s.unnamed) ? ' For unnamed schedules, set name to the old session value first.' : '';
  const effect = uncertain ? 'Check the ambiguous destination before archiving. Wakes here may stop.' : 'Archiving will stop their wakes to this session.';
  const warning = { ...details, ...(successor ? { successor_id: successor } : {}) };
  const problem = `${names}${effect} Fix: ${move}${preserve}`;
  // A duty can direct the owner to a preview. Only an explicit archive can leave schedules behind.
  if (keepWorktree === undefined) {
    return { ...warning, error: `${problem} Review the choice with shepherd archive ${row.id} --keep-worktree --dry-run.` };
  }
  const confirmation = createHash('sha256').update(JSON.stringify([row.id, schedules])).digest('hex').slice(0, 16);
  const retry = `shepherd archive ${row.id}${keepWorktree ? ' --keep-worktree' : ''} --leave-schedules ${confirmation} --why "<reason>"`;
  return { ...warning, leave_schedules: confirmation, error: `${problem} Retry after the move. To archive anyway with the owner's approval, run ${retry}.` };
}

export function scheduleHold(row, warning, apply) {
  return {
    what: 'hold', id: row.id, name: row.name, reason: warning.code, done: false, why: warning.error,
    desk_schedules: warning.desk_schedules, ...(warning.successor_id ? { successorId: warning.successor_id } : {}),
    ...(apply ? { error: warning.error } : {}),
  };
}
