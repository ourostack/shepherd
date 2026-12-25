// The suite is hermetic: every test file runs in a fresh temporary home, and a write under the real home is refused and
// fails the run. These guard that, so a test can never again write fixture sessions into a real Mac's Shepherd state.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stateDir } from '../src/index.mjs';
import { realHomes, realWrites, sandbox, underRealHome } from './setup.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const inside = (p, dir) => p === dir || p.startsWith(dir + path.sep);

test('every test file imports the shared setup before anything else', () => {
  const files = fs.readdirSync(here).filter((f) => f.endsWith('.test.mjs'));
  assert.ok(files.length > 30);
  const missing = files.filter((f) => !/^import '\.\/setup\.mjs';$/m.test(fs.readFileSync(path.join(here, f), 'utf8').split('\n').find((l) => l.startsWith('import ')) ?? ''));
  assert.deepEqual(missing, [], 'their first import must be ./setup.mjs');
});

for (const phase of ['cleanup', 'worker']) test(`a stalled ${phase} names the late test and leaves no child behind`, async (t) => {
  const probe = path.join(os.tmpdir(), 'stall.mjs');
  const marker = path.join(os.tmpdir(), 'child.pid');
  fs.writeFileSync(probe, `
    import ${JSON.stringify(new URL('./setup.mjs', import.meta.url))};
    import { test, mock } from 'node:test';
    import { spawn } from 'node:child_process';
    import { once } from 'node:events';
    import { writeFileSync } from 'node:fs';

    mock.timers.enable({ apis: ['setTimeout'] });
    for (let i = 1; i <= 5; i++) test('healthy ' + i, () => mock.timers.tick(30_000));
    test('late case', async (t) => {
      const child = spawn(process.execPath, ['-e',
        'process.on("SIGTERM", () => {}); console.log("ready"); setTimeout(() => {}, 5000)', 'private-argument']);
      await once(child.stdout, 'data');
      writeFileSync(${JSON.stringify(marker)}, String(child.pid));
      const expire = () => mock.timers.tick(60_000);
      if (process.env.PHASE === 'cleanup') t.after(async () => { expire(); await once(child, 'close'); });
      else setImmediate(expire);
    });
  `);
  const run = spawnSync(process.execPath, ['--test', '--test-reporter=tap', probe], {
    encoding: 'utf8', timeout: 8000, killSignal: 'SIGKILL', env: { HOME: os.homedir(), TMPDIR: os.tmpdir(), PHASE: phase },
  });
  assert.ifError(run.error);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /ok 5 - healthy 5/);
  if (phase === 'cleanup') assert.match(run.stdout, /Test timed out after \d+ms: late case/);
  else {
    assert.match(run.stdout, /ok 6 - late case/);
    assert.match(run.stdout, /Test worker still running \d+ms after late case/);
  }
  assert.match(run.stdout, /Pending: node child close/);
  assert.doesNotMatch(run.stdout + run.stderr, /private-argument/);
  const pid = Number(fs.readFileSync(marker, 'utf8'));
  await t.waitFor(() => assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }));
});

test('home, temp folder, XDG folders and the Shepherd state folder all sit in a fresh sandbox; no SHEPHERD_ setting leaks in', () => {
  for (const p of [os.homedir(), os.tmpdir(), stateDir(), process.env.XDG_CONFIG_HOME, process.env.XDG_STATE_HOME, process.env.XDG_CACHE_HOME]) {
    assert.ok(inside(p, sandbox), `${p} is in the sandbox`);
  }
  assert.ok(!realHomes.some((h) => inside(h, sandbox)), 'the sandbox is not the real home');
  assert.deepEqual(Object.keys(process.env).filter((k) => k.startsWith('SHEPHERD_')), []);
});

test('a write under the real Shepherd state folder is refused, even when the caller swallows the error, and is recorded', async () => {
  const realState = path.join(realHomes[0], 'Library', 'Caches', 'shepherd');
  const file = path.join(realState, 'hermetic-guard.json');
  assert.ok(underRealHome(file));
  const before = realWrites.length;
  assert.throws(() => fs.mkdirSync(realState, { recursive: true }), /real home/);
  assert.throws(() => fs.writeFileSync(file, '{}'), /real home/);
  await assert.rejects(fs.promises.writeFile(file, '{}'), /real home/);
  assert.equal(fs.existsSync(file), false);
  assert.equal(realWrites.length, before + 3);
  realWrites.splice(before);
});
