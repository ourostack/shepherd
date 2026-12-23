// shepherd install: the launch agent's plist runs a valid `shepherd watch --every 60 --quiet`, and a dry run writes nothing. launchctl
// is a fake here; nothing is loaded and no real ~/Library is touched (HOME is a temp folder).
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BIN, CLI_SHIM_MARKER, LABEL, agentPath, install, installCli, renderCliInstall } from '../src/install.mjs';

const args = (text) => [...text.match(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/)[1].matchAll(/<string>(.*?)<\/string>/g)].map((m) => m[1]);

test('the installed agent keeps a valid shepherd watch --every 60 running, with the PATH it needs, and loads under its label', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-install-'));
  let watch = null;
  // The watch runs in its own process group, and the whole group is killed however the test ends, so nothing it started outlives it.
  t.after(() => {
    if (watch?.pid) {
      try { process.kill(-watch.pid, 'SIGKILL'); } catch { /* already gone */ }
      watch.stdout.destroy();
      watch.stderr.destroy();
      watch.unref();
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  const calls = [];
  const r = await install({ home, node: process.execPath, bin: BIN, uid: 501, launchctl: async (a) => { calls.push(a); return { code: 0, stderr: '' }; } });
  assert.equal(r.ok, true);
  assert.deepEqual(calls.map((c) => c.slice(0, 2)), [['bootout', `gui/501/${LABEL}`], ['bootstrap', 'gui/501']]);
  const text = fs.readFileSync(agentPath(home), 'utf8');
  assert.deepEqual(args(text), [process.execPath, BIN, 'watch', '--every', '60', '--quiet']);
  assert.doesNotMatch(text, /StartInterval/);
  assert.match(text, /<key>KeepAlive<\/key><true\/>/);
  assert.match(text, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(text, /\/opt\/homebrew\/bin/);
  assert.match(text, new RegExp(`${path.join(home, '.ouro-cli', 'bin')}</string>`));
  assert.match(text, new RegExp(`<string>${path.join(home, 'Library', 'Logs', 'shepherd-watch.launchd.log')}</string>`));
  // The command the agent runs is a real shepherd command that stays resident: it starts, reports nothing with nothing to
  // follow but, once the size watch has run, its one line that it skipped (no app is serving), and is still running two seconds later.
  watch = spawn(args(text)[0], args(text).slice(1), { env: { ...process.env, HOME: home }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  watch.stdout.on('data', (b) => { stdout += b; });
  watch.stderr.on('data', (b) => { stderr += b; });
  await new Promise((resolve) => setTimeout(resolve, 2000));
  assert.equal(watch.exitCode, null, `the watch should still be running: ${stderr}`);
  assert.equal(watch.signalCode, null);
  assert.match(stderr, /^(shepherd: size watch: skipped: the app's socket did not answer, so over-cap sessions were not checked\n)?$/);
  assert.equal(stdout, '');
});

test('install --dry-run prints the plist and writes nothing', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-dry-'));
  try {
    const calls = [];
    const r = await install({ home, dry: true, launchctl: async (a) => { calls.push(a); return { code: 0, stderr: '' }; } });
    assert.equal(r.dry_run, true);
    assert.match(r.text, new RegExp(`<key>Label</key><string>${LABEL}</string>`));
    assert.deepEqual(calls, [], 'launchctl is not called');
    assert.deepEqual(fs.readdirSync(home), [], 'nothing is created in home');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('stableNode: a Homebrew Cellar node becomes the stable link, so an upgrade never breaks the job', async () => {
  const { stableNode } = await import('../src/install.mjs');
  const has = (p) => p === '/opt/homebrew/bin/node';
  assert.equal(stableNode('/opt/homebrew/Cellar/node@22/22.23.4_2/bin/node', has), '/opt/homebrew/bin/node');
  assert.equal(stableNode('/Users/a/.nvm/versions/node/v22.1.0/bin/node', has), '/Users/a/.nvm/versions/node/v22.1.0/bin/node');
  assert.equal(stableNode('/opt/homebrew/Cellar/node@22/22.23.4_2/bin/node', (p) => p === '/opt/homebrew/opt/node@22/bin/node'), '/opt/homebrew/opt/node@22/bin/node');
  assert.equal(stableNode('/home/linuxbrew/.linuxbrew/Cellar/node/22.18.0/bin/node', (p) => p === '/home/linuxbrew/.linuxbrew/bin/node'), '/home/linuxbrew/.linuxbrew/bin/node');
});

test('installCli creates an executable shim that works under minimal PATH, is idempotent, and handles spaces and apostrophes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-cli-install-'));
  try {
    const home = path.join(root, 'home');
    const binDir = path.join(root, "o'shepherd bin");
    const r = installCli({ home, binDir, node: process.execPath, bin: BIN, envPath: '/usr/bin:/bin' });
    assert.equal(r.ok, true);
    assert.equal(r.dry_run, false);
    assert.equal(r.on_path, false);
    assert.match(r.path_hint, /export PATH=/);
    assert.match(r.text, new RegExp(CLI_SHIM_MARKER));
    assert.ok((fs.statSync(r.path).mode & 0o111) !== 0, 'shim is executable');

    // Run the installed shim with a stripped PATH that does not include Node's directory.
    const help = spawnSync(r.path, ['--help'], { encoding: 'utf8', env: { HOME: home, SHEPHERD_HOME: home, PATH: '/usr/bin:/bin' } });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /shepherd/);

    const placed = spawnSync(r.path, ['place', '--repo', 'example/project', '--json'], { encoding: 'utf8', env: { HOME: home, SHEPHERD_HOME: home, PATH: '/usr/bin:/bin' } });
    assert.equal(placed.status, 0, placed.stderr);
    assert.equal(JSON.parse(placed.stdout).place, 'cloud');

    // Re-installing over our own shim succeeds idempotently, and recognizes binDir on PATH.
    const again = installCli({ home, binDir, node: process.execPath, bin: BIN, envPath: `${binDir}:/usr/bin:/bin` });
    assert.equal(again.ok, true);
    assert.equal(again.on_path, true);
    assert.equal(again.path_hint, null);
    assert.doesNotMatch(renderCliInstall(again), /not on PATH/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('installCli --dry-run writes nothing and refuses to clobber unrelated files, symlinks, or folders', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-cli-guard-'));
  try {
    const dryDir = path.join(root, 'dry');
    const dry = installCli({ home: root, binDir: dryDir, node: process.execPath, bin: BIN, dry: true, envPath: '/usr/bin:/bin' });
    assert.equal(dry.ok, true);
    assert.equal(dry.dry_run, true);
    assert.equal(fs.existsSync(dryDir), false, 'dry run creates nothing');
    assert.match(renderCliInstall(dry), /would install shepherd CLI/);

    // Unrelated regular file is never overwritten.
    const fileDir = path.join(root, 'file');
    fs.mkdirSync(fileDir, { recursive: true });
    const other = path.join(fileDir, 'shepherd');
    fs.writeFileSync(other, '#!/bin/sh\necho other\n', { mode: 0o755 });
    const refusedFile = installCli({ home: root, binDir: fileDir, node: process.execPath, bin: BIN });
    assert.equal(refusedFile.ok, false);
    assert.equal(refusedFile.code, 'exists');
    assert.equal(fs.readFileSync(other, 'utf8'), '#!/bin/sh\necho other\n');

    // Unrelated symlink is never overwritten.
    const symDir = path.join(root, 'bad-sym');
    fs.mkdirSync(symDir, { recursive: true });
    fs.symlinkSync('/usr/bin/true', path.join(symDir, 'shepherd'));
    assert.equal(installCli({ home: root, binDir: symDir, node: process.execPath, bin: BIN }).code, 'exists');

    // Existing symlink pointing to bin/shepherd.mjs is safely replaced without touching the target file.
    const fakeCheckout = path.join(root, 'checkout', 'bin');
    fs.mkdirSync(fakeCheckout, { recursive: true });
    const fakeBin = path.join(fakeCheckout, 'shepherd.mjs');
    fs.writeFileSync(fakeBin, '// fake bin\n');
    const okSymDir = path.join(root, 'ok-sym');
    fs.mkdirSync(okSymDir, { recursive: true });
    fs.symlinkSync(fakeBin, path.join(okSymDir, 'shepherd'));
    const replaced = installCli({ home: root, binDir: okSymDir, node: process.execPath, bin: fakeBin });
    assert.equal(replaced.ok, true);
    assert.equal(fs.lstatSync(replaced.path).isSymbolicLink(), false);
    assert.equal(fs.readFileSync(fakeBin, 'utf8'), '// fake bin\n', 'symlink target was not overwritten');

    // Directory at target path is refused.
    const dirCollision = path.join(root, 'dir-collision');
    fs.mkdirSync(path.join(dirCollision, 'shepherd'), { recursive: true });
    assert.equal(installCli({ home: root, binDir: dirCollision, node: process.execPath, bin: BIN }).code, 'exists');

    // Refuses a bin path inside node_modules.
    const nmBin = path.join(root, 'node_modules', '@ouro.bot', 'shepherd', 'bin', 'shepherd.mjs');
    fs.mkdirSync(path.dirname(nmBin), { recursive: true });
    fs.writeFileSync(nmBin, '// nm\n');
    assert.equal(installCli({ home: root, binDir: path.join(root, 'nm-out'), node: process.execPath, bin: nmBin }).code, 'node-modules');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
