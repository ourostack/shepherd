import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { cloudHook } from '../src/cloud-hook.mjs';
import { installCliHook } from '../src/cli-mail.mjs';
import { deps } from '../src/sessions.mjs';
import { retirementDb } from './fake-retire.mjs';

const ago = (minutes) => new Date(Date.now() - minutes * 60000).toISOString();

function world(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-reuse-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'app'), state = path.join(root, 'state');
  for (const dir of [home, state]) fs.mkdirSync(dir);
  const db = retirementDb(t, path.join(home, 'data.db'));
  db.exec(`ALTER TABLE sessions ADD COLUMN context_current_tokens INTEGER; ALTER TABLE sessions ADD COLUMN context_input_token_limit INTEGER;
    CREATE TABLE projects (id TEXT, github_owner TEXT, github_repo TEXT);
    CREATE TABLE remote_environments (id TEXT, kind_json TEXT);
    INSERT INTO projects VALUES ('p', 'example', 'project'), ('q', 'example', 'other');
    INSERT INTO remote_environments VALUES ('cloud', '{"envKind":"managed-sandbox"}'), ('ssh', '{"envKind":"ssh"}');
    INSERT INTO sessions (id) VALUES ('boss'), ('peer');
    INSERT INTO workspaces (id, session_id, project_id) VALUES ('w-boss', 'boss', 'p'), ('w-peer', 'peer', 'p');`);
  const worker = (id, minutes, { host = 'cloud', project = 'p', by = 'boss', used = 100, ...session } = {}) => {
    const fields = { id, updated_at: ago(minutes), context_current_tokens: used, context_input_token_limit: 1000, execution_location: `{"kind":"remote","host_id":"${host}"}`, ...session };
    db.prepare(`INSERT INTO sessions (${Object.keys(fields)}) VALUES (${Object.keys(fields).map(() => '?')})`).run(...Object.values(fields));
    db.prepare('INSERT INTO workspaces (id, session_id, project_id, name, branch, creator_session_id) VALUES (?, ?, ?, ?, ?, ?)').run(`w-${id}`, id, project, `Job ${id}`, `branch-${id}`, by);
  };
  const d = deps({ copilotHome: home, state });
  const start = (name, more = {}, sessionId = 'boss') => cloudHook(d, 'preToolUse', { sessionId, toolName: 'create_session', toolArgs: { execution_location: 'cloud', name, kickoff: { prompt: name }, ...more } });
  return { home, state, db, d, worker, start };
}

test('a cloud start pauses once for the coordinator’s own finished worker, and goes ahead when asked again', async (t) => {
  const { worker, start, state } = world(t);
  worker('a', 20);
  const out = await start('next');
  assert.deepEqual(Object.keys(out), ['permissionDecision', 'permissionDecisionReason']);
  assert.equal(out.permissionDecision, 'deny');
  assert.match(out.permissionDecisionReason, /no box was started.*"Job a" \(a\) in example\/project with send_session_message.*20 minutes ago.*commit anything uncommitted.*own pull request.*report to you with send_session_message.*call create_session again/is);
  assert.deepEqual(await start('next'), {});
  // That worker isn't named again until it has finished something else, so nobody is held up twice over it.
  assert.deepEqual(await start('another'), {});
  assert.equal(fs.existsSync(path.join(state, 'cloud-hook.log')), false);
});

test('starts asked for together are each given another worker, and a worker takes three jobs at most', async (t) => {
  const { worker, start, db } = world(t);
  worker('a', 20);
  worker('b', 10);
  const named = (await Promise.all(['one', 'two', 'three'].map((n) => start(n)))).map((o) => o.permissionDecisionReason?.match(/"Job (.)"/)[1] ?? '');
  assert.deepEqual(named.sort(), ['', 'a', 'b']);
  const finishedAgain = (minutes) => db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(ago(minutes), 'a');
  finishedAgain(5);
  assert.match((await start('third job')).permissionDecisionReason, /Job a/);
  finishedAgain(3);
  assert.deepEqual(await start('fourth job'), {});
});

test('only a worker that could take the job is named', async (t) => {
  const { worker, start, state, d } = world(t);
  worker('running', 20, { is_running: 1 });
  worker('interrupted', 20, { was_interrupted: 1 });
  worker('archived', 20, { archived_at: ago(1) });
  worker('box-gone', 45);
  worker('full', 20, { used: 600 });
  worker('never-started', 0, { used: null });
  worker('ssh', 20, { host: 'ssh' });
  worker('elsewhere', 20, { project: 'q' });
  worker('theirs', 20, { by: 'peer' });
  assert.deepEqual(await start('next'), {});
  assert.match((await start('other project', { project_id: 'q' })).permissionDecisionReason, /Job elsewhere/);
  worker('ready', 20);
  // A chat, a local start and a session that isn't the coordinator are left alone.
  assert.deepEqual(await start('x', { session_kind: 'chat' }), {});
  assert.deepEqual(await start('x', { execution_location: 'local' }), {});
  assert.deepEqual(await start('x', {}, 'stranger'), {});
  const blocks = path.join(state, 'cloud-blocks.json');
  fs.writeFileSync(blocks, JSON.stringify([{ owner: 'example', reason: 'spent', until: Date.now() + 86400000 }]));
  assert.deepEqual(await start('x'), {});
  fs.rmSync(blocks);
  assert.match((await start('x')).permissionDecisionReason, /Job ready/);
  // What it can't read never stands in the way.
  assert.deepEqual(await cloudHook({ ...d, sql: async () => { throw new Error('database locked'); } }, 'preToolUse', { sessionId: 'boss', toolName: 'create_session', toolArgs: { execution_location: 'cloud', name: 'y' } }), {});
  assert.match(fs.readFileSync(path.join(state, 'cloud-hook.log'), 'utf8'), /database locked/);
});

test('the installed hook pauses a start, and lets every call through when it breaks', async (t) => {
  const { home, state, d, worker } = world(t);
  worker('a', 20);
  installCliHook(d, { node: process.execPath });
  const [hook] = JSON.parse(fs.readFileSync(path.join(home, 'hooks', 'shepherd.json'), 'utf8')).hooks.preToolUse;
  const matches = (tool) => new RegExp(`^(?:${hook.matcher})$`).test(tool);
  assert.deepEqual(['create_session', 'app-create_session', 'send_session_message', 'bash'].map(matches), [true, true, false, false]);
  const run = (name) => new Promise((resolve, reject) => {
    const child = execFile('bash', ['--norc', '--noprofile', '-c', hook.bash], { encoding: 'utf8' }, (error, out) => (error ? reject(error) : resolve(JSON.parse(out))));
    child.stdin.end(JSON.stringify({ sessionId: 'boss', toolName: 'create_session', toolArgs: { execution_location: 'cloud', name } }));
  });
  assert.equal((await run("the owner's next")).permissionDecision, 'deny');
  assert.deepEqual(await run("the owner's next"), {});
  // Copilot refuses a call whose hook fails, so a release folder that is gone must not.
  fs.writeFileSync(path.join(state, 'cli-mail', 'cloud-hook.mjs'), "await import('./gone.mjs');\n");
  assert.deepEqual(await run('later'), {});
});
