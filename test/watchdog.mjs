// On Node 22 --test-timeout bounds the entire file, so it can kill a healthy file or
// beat the diagnostic for a late stall. Give each test its own clock instead.
import { subscribe } from 'node:diagnostics_channel';
import { writeSync } from 'node:fs';
import path from 'node:path';
import { beforeEach } from 'node:test';

const limit = 45_000;
const bin = path.resolve(import.meta.dirname, '../bin/shepherd.mjs');
const waits = new Map();

export async function waitingFor(operation, promise) {
  waits.set(promise, operation);
  try { return await promise; } finally { waits.delete(promise); }
}

function childWait(child) {
  // Never print the command line, stdin or environment.
  const [, script, verb] = child.spawnargs;
  const command = script === bin && verb && /^[a-z-]+$/.test(verb) ? `shepherd ${verb}` : path.basename(child.spawnfile);
  return `${command} child close`;
}

export function watchTests(cleanup) {
  let current, drain;
  const children = new Map();
  subscribe('child_process', ({ process: child }) => {
    const owner = current?.fullName;
    child.once('spawn', () => children.set(child, owner));
    child.once('close', () => children.delete(child));
  });
  process.once('exit', (code) => {
    for (const [child, owner] of children) {
      if (child.kill('SIGKILL') && !code) {
        writeSync(2, `Test worker exited with ${childWait(child)} pending from ${owner ?? 'setup'}\n`);
        process.exitCode = 1;
      }
    }
  });

  beforeEach((t) => {
    clearTimeout(drain);
    const parent = current;
    current = t;
    const timeout = () => {
      const pending = [...waits.values()];
      for (const [child, owner] of children) {
        pending.push(childWait(child) + (owner && owner !== t.fullName ? ` from ${owner}` : ''));
      }
      const active = [...new Set(process.getActiveResourcesInfo())];
      const rerun = process.argv[1] ? `node --test ${path.relative(process.cwd(), process.argv[1])}` : 'npm test';
      const reason = t.signal.aborted ? `Test worker still running ${limit}ms after` : `Test timed out after ${limit}ms:`;
      writeSync(2, `${reason} ${t.fullName}\n` +
        `Pending: ${pending.join(', ') || (t.passed ? 'test cleanup' : 'test body')}\n` +
        `Active: ${active.join(', ')}\nRun: ${rerun}\n`);
      process.once('exit', cleanup);
      process.exit(1);
    };
    const timer = setTimeout(timeout, limit).unref();
    t.signal.addEventListener('abort', () => {
      clearTimeout(timer);
      current = parent;
      // A passing last result doesn't mean the worker drained. Don't keep it alive ourselves.
      if (!parent) drain = setTimeout(timeout, limit).unref();
    }, { once: true });
  });
}
