import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';

const [release, version] = process.argv.slice(2);
const load = file => import(pathToFileURL(path.join(release, file)));
const api = await load('src/index.mjs');
const resultsDir = path.join(process.env.RUNNER_TEMP, 'proof-results');
fs.mkdirSync(resultsDir, { recursive: true });
const results = [];
function record(result) {
  results.push(result);
  console.log(JSON.stringify(result));
  fs.writeFileSync(path.join(resultsDir, 'results.json'), JSON.stringify(results, null, 2));
}
function command(program, args, env, timeout = 90000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(program, args, { env, timeout });
    let stdout = '', stderr = '';
    child.stdout.on('data', b => { stdout += b; });
    child.stderr.on('data', b => { stderr += b; });
    child.on('error', reject);
    child.on('close', (status, signal) => resolve({ status, signal, stdout, stderr, ms: Date.now() - started }));
    child.stdin.end();
  });
}
async function setup(name) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `release-${version}-${name}-`));
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'), TMPDIR: home };
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  const binDir = path.join(home, 'bin');
  const appHome = path.join(home, 'app');
  fs.mkdirSync(appHome, { recursive: true });
  const install = await command(process.execPath, [path.join(release, 'bin', 'shepherd.mjs'),
    'install', '--cli', '--bin-dir', binDir, '--json'], env);
  assert.equal(install.status, 0, install.stderr + install.stdout);
  const bin = path.join(binDir, 'shepherd');
  const printed = await command(bin, ['--version'], env);
  assert.equal(printed.stdout.trim(), `0.22.${version}`);
  console.log(`Installed CLI: ${printed.stdout.trim()}; isolated home for ${name}`);
  const state = api.stateDir(home);
  fs.mkdirSync(state, { recursive: true });
  return { home, appHome, env, bin, state,
    cli: (args, extra = {}, timeout) => command(bin, [...args, '--copilot-home', appHome], { ...env, ...extra }, timeout) };
}
function json(file, value) { fs.writeFileSync(file, JSON.stringify(value)); }

async function billing() {
  const gh = path.join(process.env.RUNNER_TEMP, `synthetic-gh-${version}`);
  fs.writeFileSync(gh, `#!${process.execPath}
const fs = require('node:fs');
const fixture = JSON.parse(fs.readFileSync(process.env.PROOF_FIXTURE, 'utf8'));
const endpoint = process.argv[3];
const stage = endpoint.startsWith('organizations/') ? 'bill' : endpoint.includes('/audit-log') ? 'audit' : 'repos';
fs.appendFileSync(process.env.PROOF_CALLS, stage + '\\n');
const response = stage === 'bill' ? fixture.bill : stage === 'repos' ? fixture.repos : fixture.audit;
if (fixture.fail === stage) { process.stderr.write('synthetic denied access'); process.exit(1); }
const output = () => fs.writeSync(1, JSON.stringify(response));
if (fixture.partial === stage) output();
setTimeout(() => { if (fixture.partial !== stage) output(); }, fixture.delayStage === stage ? fixture.delayMs : 0);
`, { mode: 0o755 });
  const date = new Date().toISOString().slice(0, 10);
  const row = (product, grossAmount, repositoryName) => ({
    product, grossAmount, netAmount: 0, organizationName: 'example', date: `${date}T00:00:00Z`, repositoryName,
  });
  const simple = {
    bill: [{ usageItems: [row('sandbox', 200.73)] }],
    repos: [[]], audit: [[]],
  };
  async function run(name, fixture, block = null, repeat = 1) {
    const s = await setup(name);
    const fixtureFile = path.join(s.home, 'fixture.json'), calls = path.join(s.home, 'calls');
    json(fixtureFile, fixture);
    json(path.join(s.state, 'place.json'), { billing: { example: { includedCents: 30000, reserveCents: 3000, gh } } });
    if (block) json(path.join(s.state, 'cloud-blocks.json'), [block]);
    const answers = [];
    for (let i = 0; i < repeat; i++) {
      const response = await s.cli(['place', '--repo', 'example/project', '--json'],
        { PROOF_FIXTURE: fixtureFile, PROOF_CALLS: calls });
      const answer = JSON.parse(response.stdout);
      answers.push({ exit: response.status, ms: response.ms, answer });
      if (name === 'slow-bill') fs.rmSync(path.join(s.state, 'cloud-usage.json'), { force: true });
    }
    const read = file => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
    const result = { version, scenario: name, answers,
      calls: fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n') : [],
      blocks: read(path.join(s.state, 'cloud-blocks.json')),
      cache: read(path.join(s.state, 'cloud-usage.json')) };
    record(result);
    fs.rmSync(s.home, { recursive: true, force: true });
    return result;
  }
  await run('slow-bill', { ...simple, delayStage: 'bill', delayMs: 16000 }, null, 3);
  for (const stage of ['bill', 'repos', 'audit']) {
    const fixture = {
      bill: [{ usageItems: [row('sandbox', 200.73), row('actions', 158782.23, 'free'), row('actions', 28.19, 'paid')] }],
      repos: [[{ id: 1, name: 'free', visibility: 'public' }, { id: 2, name: 'paid', visibility: 'private' }]],
      audit: [[]], delayStage: stage, delayMs: stage === 'bill' ? 65000 : 20000,
    };
    await run(`timeout-${stage}`, fixture);
    await run(`partial-timeout-${stage}`, { ...fixture, partial: stage,
      bill: [{ usageItems: [row('sandbox', 500), row('actions', 1, 'free')] }] });
    await run(`denied-${stage}`, { ...fixture, fail: stage, delayMs: 0 });
  }
  for (const identity of ['newly-public', 'renamed', 'deleted', 'unknown']) {
    for (const atStop of [false, true]) {
      let repos = [[{ id: 1, name: 'free', visibility: 'public' }]], audit = [[]];
      if (identity === 'newly-public') audit = [[{ action: 'repo.access', repo: 'example/free', repo_id: 1,
        created_at: Date.parse(`${date}T12:00:00Z`), previous_visibility: 'private', visibility: 'public' }]];
      if (identity === 'renamed') {
        repos = [[{ id: 1, name: 'renamed', visibility: 'public' }]];
        audit = [[{ action: 'repo.rename', repo: 'example/renamed', old_name: 'free', repo_id: 1,
          created_at: Date.parse(`${date}T12:00:00Z`) }]];
      }
      if (identity === 'deleted') {
        repos = [[]];
        audit = [[{ action: 'repo.destroy', repo: 'example/free', repo_id: 1, created_at: Date.parse(`${date}T12:00:00Z`) }]];
      }
      if (identity === 'unknown') repos = [[{ id: 1, name: 'free' }]];
      await run(`${identity}-${atStop ? 'at-stop' : 'below'}`, {
        bill: [{ usageItems: [row('sandbox', atStop ? 269 : 268.99), row('actions', 1, 'free')] }], repos, audit,
      });
    }
  }
  await run('unreadable-history', {
    bill: [{ usageItems: [row('sandbox', 1), row('actions', 1, 'free')] }],
    repos: [[{ id: 1, name: 'free', visibility: 'public' }]], audit: [[]], fail: 'audit',
  });
  const now = Date.now();
  for (const reason of ['manual', 'refused']) {
    await run(`preserve-${reason}`, simple, { owner: 'example', repo: null, reason, at: now, until: now + 3600000 });
  }
  await run('lift-calculated', simple, { owner: 'example', repo: null, reason: 'spent', usage: true,
    at: now, until: now + 3600000 });
}

async function socket() {
  const s = await setup('saved-list');
  const { startFakeApp, writeHistory } = await load('test/fake-app.mjs');
  const { copilotReplies } = await load('test/fake-copilot.mjs');
  const lane = 'a1000000-0000-4000-8000-000000000001';
  const workspaces = [{ id: 'w1', name: 'Synthetic lane', workspaceType: 'worktree',
    session: { sessionId: lane, isRunning: false, updatedAt: new Date().toISOString(), executionLocation: 'local' } }];
  const db = new DatabaseSync(path.join(s.appHome, 'data.db'));
  db.exec(`CREATE TABLE sessions (id TEXT, title TEXT, mode TEXT, is_running INTEGER,
    was_interrupted INTEGER, execution_location TEXT, archived_at TEXT);
    CREATE TABLE workspaces (id TEXT, session_id TEXT, archived_at TEXT);
    INSERT INTO sessions VALUES ('${lane}', 'Synthetic lane', 'agent', 0, 0, 'local', NULL);
    INSERT INTO workspaces VALUES ('w1', '${lane}', NULL);`);
  db.close();
  writeHistory(s.appHome, lane, [['assistant.turn_end']]);
  const answered = new WeakSet();
  const fallback = copilotReplies({ workspaces });
  const app = await startFakeApp(s.appHome, { reply: (message, say) => {
    if (message.type === 'list_workspaces') {
      if (answered.has(say)) return [];
      answered.add(say);
    }
    return fallback(message);
  } });
  const server = await api.startReadServer(api.deps({ copilotHome: s.appHome, state: s.state }));
  try {
    const answers = [];
    for (let i = 0; i < 3; i++) {
      const response = await s.cli(['sessions', '--json'], {}, 45000);
      answers.push({ exit: response.status, ms: response.ms, answer: JSON.parse(response.stdout) });
    }
    const simultaneous = await Promise.all([1, 2].map(() => s.cli(['sessions', '--json'], {}, 45000)));
    record({ version, scenario: 'saved-list', answers, simultaneous: simultaneous.map(r => ({
      exit: r.status, ms: r.ms, answer: JSON.parse(r.stdout) })),
      connections: app.connections, requests: app.received.map(r => r.type) });
    const noTmpEnv = { ...s.env };
    delete noTmpEnv.TMPDIR;
    const response = await command(s.bin, ['sessions', '--json', '--copilot-home', s.appHome], noTmpEnv, 45000);
    record({ version, scenario: 'without-TMPDIR', exit: response.status, ms: response.ms,
      answer: JSON.parse(response.stdout), connections: app.connections, requests: app.received.map(r => r.type) });
  } finally {
    await server.close();
    await app.close();
    fs.rmSync(s.home, { recursive: true, force: true });
  }
}

if (version === '135') await socket();
else {
  await billing();
  if (version === '141') await socket();
}
