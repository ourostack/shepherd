// On Node 22 --test-timeout bounds the entire file. Name the individual test before that
// backstop, even if a child or an after hook would keep the worker alive indefinitely.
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
  const children = new Set();
  subscribe('child_process', ({ process: child }) => {
    child.once('spawn', () => children.add(child));
    child.once('close', () => children.delete(child));
  });

  beforeEach((t) => {
    const timer = setTimeout(() => {
      const pending = [...waits.values(), ...Array.from(children, childWait)];
      const active = [...new Set(process.getActiveResourcesInfo())];
      const rerun = process.argv[1] ? `node --test ${path.relative(process.cwd(), process.argv[1])}` : 'npm test';
      writeSync(2, `Test timed out after ${limit}ms: ${t.fullName}\n` +
        `Pending: ${pending.join(', ') || (t.passed ? 'test cleanup' : 'test body')}\n` +
        `Active: ${active.join(', ')}\nRun: ${rerun}\n`);
      for (const child of children) child.kill('SIGKILL');
      process.once('exit', cleanup);
      process.exit(1);
    }, limit).unref();
    t.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  });
}
