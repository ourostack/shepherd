import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
const step = ci.split('      - name: Install the login shells the tests use\n')[1].split('\n      - ')[0];
const script = step.split('        run: ')[1].replace(/^\|\n/, '');

test('CI names and bounds each login shell prerequisite before it can stall the test job', { skip: process.platform !== 'linux' }, () => {
  // Only the fake apt-get is on PATH. Keep the runner's real timeout, but shorten its clock.
  writeFileSync(`${tmpdir()}/apt-get`, `#!/bin/bash
echo "called $*"
if [[ " $* " == *" $operation "* ]]; then
  if [[ $failure == stall ]]; then exec /bin/sleep 2; fi
  exit 100
fi
`, { mode: 0o755 });
  function run(operation = 'none', failure = '') {
    const result = spawnSync('/bin/bash', ['-e', '-c', `
      sudo() { "$@"; }
      timeout() { /usr/bin/timeout "\${@/50s/0.25s}"; }
      ${script}
    `], { encoding: 'utf8', timeout: 4000, env: { PATH: tmpdir(), operation, failure } });
    assert.ifError(result.error);
    const calls = result.stdout.split('\n').filter((line) => line.startsWith('called '));
    return { ...result, calls };
  }

  for (const operation of ['update', 'install']) {
    for (const failure of ['stall', 'error']) {
      const { status, stdout, stderr, calls } = run(operation, failure);
      assert.equal(status, failure === 'stall' ? 124 : 100, stdout + stderr);
      assert.match(stdout, new RegExp(`Running apt-get ${operation}.*\\ncalled .*${operation}`));
      assert.match(stdout, new RegExp(`::error::apt-get ${operation} ${failure === 'stall' ? 'timed out' : 'failed'}`));
      assert.equal(calls.length, operation === 'update' ? 1 : 2, stdout);
    }
  }
  const success = run();
  assert.equal(success.status, 0, success.stderr);
  assert.equal(success.calls.length, 2);
  assert.match(success.calls[0], /\bupdate\b/);
  assert.match(success.calls[1], /\binstall .*zsh ksh csh tcsh\b/);
});
