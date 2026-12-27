import childProcess from 'node:child_process';
import path from 'node:path';
import { MAX_CHECKS } from './delivery.mjs';
import { promptHash } from './history.mjs';

const clock = () => Number(process.hrtime.bigint()) / 1e6;
const id = (s) => typeof s === 'string' && /^[a-z0-9-]{1,128}$/i.test(s);
const identity = ({ session_id, request_id, stamp, history, previouslyReceived }) =>
  ({ session_id, request_id, stamp, history, ...(previouslyReceived ? { previouslyReceived: true } : {}) });

// Only the bounded identities cross the process boundary. Never accept an arbitrary list of replacement targets.
function previousSet(previous, seal) {
  if (previous?.scope !== 'retained-only' || !Array.isArray(previous.rows) || previous.rows.length > MAX_CHECKS
    || !['complete', 'partial', 'unavailable'].includes(previous.scan)) return null;
  const rows = [];
  for (const row of previous.rows) {
    if (!id(row?.session_id) || !id(row.request_id) || typeof row.stamp !== 'string' || !/^[a-f0-9]{64}$/.test(row.stamp)
      || !['received', 'not_observed', 'ambiguous', 'unavailable'].includes(row.history)
      || (row.previouslyReceived !== undefined && row.previouslyReceived !== true)) return null;
    rows.push(identity(row));
  }
  return previous.setStamp === seal(previous.scan, rows) ? rows : null;
}

export function inspectRetainedDeliveries(options) {
  return inspectWithReader(options, supervised);
}

export async function inspectWithReader({ copilotHome, state, timeoutMs = 2500, previous }, read) {
  const start = clock();
  if (![copilotHome, state].every((p) => typeof p === 'string' && p.length <= 4096 && path.isAbsolute(p))
    || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new TypeError('Supply absolute app and state directories and a positive timeout in milliseconds');
  const budget = Math.min(timeoutMs, 2500);
  // Split the reserve between reaping the reader and returning the bounded list of unchecked requests.
  const reserve = Math.min(50, budget / 10);
  const deadline = start + budget - reserve;
  const seal = (scan, rows) => promptHash(JSON.stringify([path.resolve(copilotHome), path.resolve(state), scan, rows.map(identity)]));
  const targets = previous === undefined ? undefined : previousSet(previous, seal);
  const report = ({ scan, reasons, rows, bytesRead }) => {
    for (const [i, row] of rows.entries()) {
      const prior = targets?.[i];
      if (prior?.history !== 'received' && !prior?.previouslyReceived) continue;
      row.previouslyReceived = true;
      if (row.history !== 'not_observed') continue;
      row.history = 'ambiguous';
      row.reason = 'prior-receipt-missing';
      if (!reasons.includes(row.reason)) reasons.push(row.reason);
      scan = 'partial';
    }
    return {
      scope: 'retained-only', complete: false, outstandingTotal: null, queue: 'unavailable',
      scan, reasons, rows, bytesRead, setStamp: seal(scan, rows), elapsedMs: clock() - start,
    };
  };
  const unavailable = (reason, ...extra) => report({ scan: 'unavailable', reasons: [reason, ...extra], bytesRead: null,
    rows: (targets ?? []).map((row) => ({ ...row, history: 'unavailable', reason })) });
  if (targets === null) return unavailable('invalid-previous');
  if (targets?.length === 0) return report({ scan: previous.scan, reasons: previous.scan === 'complete' ? [] : ['prior-gap'], rows: [], bytesRead: 0 });
  if (clock() >= deadline) return unavailable('deadline');
  const result = await read({ copilotHome, state, deadline, targets, priorGap: previous !== undefined && previous.scan !== 'complete' }, deadline + reserve / 2);
  if (result.failure) return unavailable(result.failure, ...(result.pending ? ['cleanup-pending'] : []));
  return clock() >= deadline ? unavailable('deadline') : report(result);
}

// A timer on the same thread as a blocked filesystem read cannot enforce a restart deadline.
let activeReader;
function supervised(options, end) {
  if (activeReader) return { failure: 'reader-busy' };
  return new Promise((resolve) => {
    const reader = childProcess.fork(new URL('./retained-reader.mjs', import.meta.url), [], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env: {}, execArgv: ['--max-old-space-size=128'],
    });
    activeReader = reader;
    let result, failure;
    const stop = (reason) => {
      if (failure || activeReader !== reader) return;
      failure = reason;
      reader.kill('SIGKILL');
    };
    const timer = setTimeout(() => stop('deadline'), Math.max(0, options.deadline - clock()));
    // The caller cannot wait on a delayed close. Keep the slot until the OS confirms teardown.
    const cutoff = setTimeout(() => {
      stop('deadline');
      reader.channel?.unref();
      reader.unref();
      resolve({ failure, pending: true });
    }, Math.max(0, end - clock()));
    reader.once('message', (message) => { if (!failure) result = message; });
    reader.once('error', () => stop('reader-error'));
    reader.once('close', (code) => {
      clearTimeout(timer);
      clearTimeout(cutoff);
      activeReader = undefined;
      if (clock() >= options.deadline) failure ??= 'deadline';
      resolve(failure || code !== 0 || !result ? { failure: failure ?? 'reader-error' } : result);
    });
    reader.send(options, (error) => { if (error) stop('reader-error'); });
  });
}
