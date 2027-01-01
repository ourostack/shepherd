import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';

const execute = promisify(execFile);
const started = new Date().toISOString();
const cases = [
  { name: 'eligible-own-finished', deny: true, repeat: true },
  { name: 'explicit-same-project', args: { project_id: 'p' }, deny: true },
  { name: 'different-project', args: { project_id: 'q' } },
  { name: 'different-coordinator', worker: { creator: 'peer' } },
  { name: 'peer-calling-own-worker', caller: 'peer', worker: { creator: 'peer' }, deny: true },
  { name: 'local-start', args: { execution_location: 'local' } },
  { name: 'chat-start', args: { session_kind: 'chat' } },
  { name: 'running-worker', worker: { is_running: 1 } },
  { name: 'interrupted-worker', worker: { was_interrupted: 1 } },
  { name: 'archived-worker', worker: { archived_at: new Date().toISOString() } },
  { name: 'stale-worker', worker: { minutes: 45 } },
  { name: 'never-started-worker', worker: { used: null } },
  { name: 'empty-context-worker', worker: { used: 0 } },
  { name: 'context-more-than-half-used', worker: { used: 600 } },
  { name: 'context-exactly-half-used', worker: { used: 500 }, deny: true },
  { name: 'ssh-worker', worker: { host: 'ssh' } },
  { name: 'worker-other-project', worker: { project: 'q' } },
  { name: 'unknown-caller', caller: 'stranger' },
  { name: 'spent-cloud-block', spent: true },
  { name: 'unreadable-database', corrupt: true },
  { name: 'unreadable-project-facts', missingProjects: true },
];
const results = [];
let failures = 0;
fs.mkdirSync('evidence', { recursive: true });
fs.writeFileSync('evidence/predeclared-cases.json', JSON.stringify(cases, null, 2));

for (const version of ['0.22.143', '0.22.144']) {
  const release = path.resolve('releases', `shepherd-${version}`);
  const { installCliHook } = await import(pathToFileURL(path.join(release, 'src', 'cli-mail.mjs')));
  for (const variant of cases) {
    const directory = path.resolve('evidence', version, variant.name);
    const home = path.join(directory, 'home');
    const app = path.join(home, 'app');
    const state = path.join(home, 'state');
    fs.mkdirSync(app, { recursive: true });
    fs.mkdirSync(state, { recursive: true });
    const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, 'config'),
      COPILOT_HOME: app, SHEPHERD_STATE_DIR: state, GH_TOKEN: '', GITHUB_TOKEN: '', GH_CONFIG_DIR: path.join(home, 'gh') };
    const printed = await execute(process.execPath, [path.join(release, 'bin', 'shepherd.mjs'), '--version'],
      { env, timeout: 15000 });
    assert.equal(printed.stdout.trim(), version);
    console.log(`${version} ${variant.name}: version=${printed.stdout.trim()}`);
    fs.writeFileSync(path.join(directory, 'version.txt'), printed.stdout);
    const db = new DatabaseSync(path.join(app, 'data.db'));
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, session_type TEXT DEFAULT 'general_chat',
        is_running INTEGER DEFAULT 0, was_interrupted INTEGER DEFAULT 0, execution_location TEXT DEFAULT 'local',
        parent_session_id TEXT, coordinating_creator_session_id TEXT, updated_at TEXT, archived_at TEXT,
        model TEXT, reasoning_effort TEXT, context_tier TEXT, context_current_tokens INTEGER, context_input_token_limit INTEGER);
      CREATE TABLE workspaces (id TEXT PRIMARY KEY, session_id TEXT, project_id TEXT, name TEXT,
        workspace_type TEXT DEFAULT 'worktree', branch TEXT, worktree_id TEXT, host_id TEXT DEFAULT 'local',
        creator_session_id TEXT, coordinating_creator_session_id TEXT, agent_merge_enabled INTEGER DEFAULT 0,
        updated_at TEXT, archived_at TEXT);
      CREATE TABLE worktrees (id TEXT PRIMARY KEY, path TEXT);
      CREATE TABLE workspace_session_aliases (workspace_id TEXT, session_id TEXT);
      CREATE TABLE workspace_repo_contexts (workspace_id TEXT, created_pull_request TEXT);
      CREATE TABLE projects (id TEXT, github_owner TEXT, github_repo TEXT);
      CREATE TABLE remote_environments (id TEXT, kind_json TEXT);
      INSERT INTO projects VALUES ('p', 'example', 'project'), ('q', 'example', 'other');
      INSERT INTO remote_environments VALUES ('cloud', '{"envKind":"managed-sandbox"}'), ('ssh', '{"envKind":"ssh"}');
      INSERT INTO sessions (id) VALUES ('boss'), ('peer');
      INSERT INTO workspaces (id, session_id, project_id) VALUES ('w-boss', 'boss', 'p'), ('w-peer', 'peer', 'p');
    `);
    const worker = { minutes: 20, used: 100, host: 'cloud', project: 'p', creator: 'boss',
      is_running: 0, was_interrupted: 0, archived_at: null, ...variant.worker };
    db.prepare(`INSERT INTO sessions (id, updated_at, context_current_tokens, context_input_token_limit,
      execution_location, is_running, was_interrupted, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run('worker', new Date(Date.now() - worker.minutes * 60000).toISOString(), worker.used, 1000,
        JSON.stringify({ kind: 'remote', host_id: worker.host }), worker.is_running, worker.was_interrupted, worker.archived_at);
    db.prepare(`INSERT INTO workspaces (id, session_id, project_id, name, branch, creator_session_id)
      VALUES (?, ?, ?, ?, ?, ?)`).run('w-worker', 'worker', worker.project, 'Fictional finished job', 'fictional-job', worker.creator);
    if (variant.missingProjects) db.exec('DROP TABLE projects');
    db.close();
    if (variant.corrupt) fs.writeFileSync(path.join(app, 'data.db'), 'fictional unreadable database');
    if (variant.spent) fs.writeFileSync(path.join(state, 'cloud-blocks.json'), JSON.stringify([
      { owner: 'example', reason: 'spent', until: Date.now() + 86400000 },
    ]));
    installCliHook({ copilotHome: app, state, now: Date.now }, { node: process.execPath });
    const config = JSON.parse(fs.readFileSync(path.join(app, 'hooks', 'shepherd.json')));
    const hook = config.hooks.preToolUse?.find(item => item.matcher?.includes('create_session'));
    const call = { sessionId: variant.caller ?? 'boss', toolName: 'create_session',
      toolArgs: { execution_location: 'cloud', name: 'Fictional next job',
        kickoff: { prompt: 'Complete the fictional next job.' }, ...variant.args } };
    fs.writeFileSync(path.join(directory, 'input.json'), JSON.stringify(call, null, 2));
    async function invoke(label) {
      let stdout = '{}', stderr = '', exit = 0;
      if (hook) {
        try {
          const child = execFile('/bin/sh', ['-c', hook.bash], { env, timeout: 20000 }, (error, out, err) => {
            stdout = out; stderr = err; exit = error?.code ?? 0;
          });
          console.log(`owned hook pid=${child.pid} deadline=${new Date(Date.now() + 20000).toISOString()}`);
          await new Promise(resolve => {
            child.once('close', resolve);
            child.stdin.end(JSON.stringify(call));
          });
        } catch (error) { throw new Error(`Hook execution failed: ${error.message}`); }
      }
      const outcome = { hookPresent: !!hook, exit, stdout, stderr, answer: JSON.parse(stdout) };
      fs.writeFileSync(path.join(directory, `${label}.json`), JSON.stringify(outcome, null, 2));
      assert.equal(exit, 0);
      return outcome.answer;
    }
    const first = await invoke('first');
    const expectedDeny = version === '0.22.144' && !!variant.deny;
    let pass = (first.permissionDecision === 'deny') === expectedDeny;
    if (expectedDeny) pass &&= /worker/.test(first.permissionDecisionReason ?? '');
    let repeat;
    if (variant.repeat) {
      repeat = await invoke('exact-repeat');
      pass &&= Object.keys(repeat).length === 0;
    }
    const logFile = path.join(state, 'cloud-hook.log');
    const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
    if (version === '0.22.144' && (variant.corrupt || variant.missingProjects)) pass &&= log.length > 0;
    const result = { version, case: variant.name, expected: expectedDeny ? 'deny once' : 'allow',
      observed: first.permissionDecision ?? 'allow', repeat: repeat ? (repeat.permissionDecision ?? 'allow') : null,
      hookPresent: !!hook, log, pass };
    results.push(result);
    if (!pass) failures++;
    console.log(JSON.stringify(result));
  }
}
fs.writeFileSync('evidence/results.json', JSON.stringify({ started, finished: new Date().toISOString(),
  node: process.version, cases, results, failures, limitations: [
    'Synthetic database and generated shell hook only; no real app or cloud operation.',
    'No proof of actual late correction, Git publication, billing savings or throughput.',
    'No screenshots: hosted noninteractive shell has no real visual capture surface; raw agent-facing hook JSON retained.',
  ] }, null, 2));
fs.writeFileSync('evidence/summary.md', `Independent installed release hook comparison\n\nStarted ${started}; finished ${new Date().toISOString()}; Node ${process.version}.\n\n` +
  '| Release | Case | Expected | Observed | Exact repeat | Result |\n|---|---|---|---|---|---|\n' +
  results.map(r => `| ${r.version} | ${r.case} | ${r.expected} | ${r.observed} | ${r.repeat ?? '-'} | ${r.pass ? 'PASS' : 'FAIL'} |`).join('\n') +
  '\n\nSynthetic facts only. Real completion, publication, throughput and billing remain untested.\n');
process.exitCode = failures ? 1 : 0;
