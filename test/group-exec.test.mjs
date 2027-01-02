// A runner's process group is its own, so stopping Shepherd must stop it too: one left running under launchd would run beside the
// one the next Shepherd starts.
import './setup.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';

const groupExec = new URL('../src/group-exec.mjs', import.meta.url).href;

const alive = (pid) => {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function gone(pid, ms = 5000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (!alive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return !alive(pid);
}

for (const [how, stop] of [
  ['is stopped by launchd', (shepherd) => shepherd.kill('SIGTERM')],
  ['exits', (shepherd) => shepherd.stdin.end('exit\n')],
]) {
  test(`a runner still running when Shepherd ${how} is stopped with it`, { skip: process.platform === 'win32' }, async () => {
    const shepherd = spawn(process.execPath, ['--input-type=module', '-e', `
      import { execFileGroup } from ${JSON.stringify(groupExec)};
      const child = execFileGroup(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
      process.stdout.write(child.pid + '\\n');
      process.stdin.on('data', () => process.exit(0));
    `], { stdio: ['pipe', 'pipe', 'inherit'] });
    const [line] = await once(shepherd.stdout, 'data');
    const runner = Number(String(line).trim());
    try {
      assert.equal(alive(runner), true);
      const ended = once(shepherd, 'exit');
      stop(shepherd);
      const [code, signal] = await ended;
      assert.ok(how === 'exits' ? code === 0 : signal === 'SIGTERM', `Shepherd ended as it would have without the handler (code ${code}, signal ${signal})`);
      assert.equal(await gone(runner), true, 'the runner group stopped with Shepherd');
    } finally {
      try { process.kill(-runner, 'SIGKILL'); } catch { /* already gone */ }
    }
  });
}
