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
import { startFakeApp } from './fake-app.mjs';
import { copilotReplies } from './fake-copilot.mjs';
import { retirementDb } from './fake-retire.mjs';

const NOW = Date.parse('2030-01-01T00:00:00Z');
const SPENT = { owner: 'example', reason: 'spent', until: NOW + 86400000 };

function world(t, blocks = [SPENT]) {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-hook-'));
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const block = (value) => fs.writeFileSync(path.join(state, 'cloud-blocks.json'), typeof value === 'string' ? value : JSON.stringify(value));
  block(blocks);
  const d = { state, now: () => NOW, sql: async () => [{ id: 'session', workspaceId: 'workspace', env: 'managed-sandbox', repo: 'example/project' }] };
  const log = () => { try { return fs.readFileSync(path.join(state, 'cloud-hook.log'), 'utf8'); } catch { return ''; } };
  return { d, block, log };
}

test('get_session on a finished cloud worker names its branch, and no other session gets that line', async (t) => {
  const { d, block, log } = world(t);
  const worker = { id: 'session', projectSessionId: 'project-session', workspaceId: 'workspace', kind: 'workspace', isRunning: false, state: 'idle', projectRepo: 'example/project', branch: 'test-branch' };
  const get = (row = worker, deps = d) => cloudHook(deps, 'postToolUse', { toolName: 'get_session', toolArgs: { project_session_id: 'project-session' } }, { list: async () => [row] });
  const out = await get();
  assert.deepEqual(Object.keys(out), ['additionalContext']);
  assert.match(out.additionalContext, /closed until 2030-01-02 00:00 UTC.*finished.*bill.*test-branch.*local worker/i);
  // Every look says it, not only the first.
  assert.deepEqual(await get(), out);
  assert.deepEqual(await get({ ...worker, isRunning: true }), {});
  assert.deepEqual(await get({ ...worker, state: 'working' }), {});
  assert.deepEqual(await get(worker, { ...d, sql: async () => [{ id: 'session', env: 'ssh' }] }), {});
  assert.deepEqual(await get(worker, { ...d, sql: async () => [{ id: 'session', env: null }] }), {});
  assert.deepEqual(await get({ ...worker, projectRepo: 'other/project' }), {});
  assert.equal(log(), '');
  assert.deepEqual(await get({ ...worker, remote: true }, { ...d, sql: async () => [{ id: 'session', env: null }] }), {});
  assert.match(log(), /location unavailable/);
  assert.deepEqual(await get(worker, { ...d, sql: async () => { throw new Error('database locked'); } }), {});
  assert.match(log(), /database locked/);
  block('{');
  assert.deepEqual(await get(), {});
  assert.match(log(), /not a list/);
});

test('any session is told once of a spent block, and not of one that is over or was only refused', async (t) => {
  const { d, block } = world(t, [{ reason: 'spent', until: Date.now() - 1 }, { reason: 'refused', until: NOW + 86400000 }]);
  // The marker's time is the real clock's.
  d.now = () => Date.now();
  const later = { ...SPENT, until: Date.now() + 86400000 };
  const prompt = (sessionId, more) => cloudHook(d, 'userPromptSubmitted', { sessionId, prompt: 'Check get_session', ...more });
  assert.deepEqual(await prompt('one'), {});
  await new Promise((r) => setTimeout(r, 20));
  block([later, { repo: 'other/project', reason: 'spent', until: later.until }]);
  assert.deepEqual(await prompt('one', { agentId: 'helper' }), {});
  await new Promise((r) => setTimeout(r, 20));
  assert.match((await prompt('one')).additionalContext, /example's repositories until .*; other\/project until .*local session/);
  assert.deepEqual(await prompt('one'), {});
  assert.match((await prompt('two')).additionalContext, /cloud is closed/i);
  assert.deepEqual(await prompt('../escape'), {});
});

test('installed post-tool hook reads a fake app and its database', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-hook-app-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'app'), state = path.join(root, 'state');
  const id = 'a3000000-0000-4000-8000-000000000003';
  const workspaces = [{ id: 'workspace', projectSessionId: 'project-session', branch: 'test-branch',
    checkoutBindings: [{ repoFullName: 'example/project' }], session: { sessionId: id, isRunning: false, executionLocation: 'remote' } }];
  const app = await startFakeApp(home, { reply: copilotReplies({ workspaces }) });
  t.after(() => app.close());
  const db = retirementDb(t, path.join(home, 'data.db'));
  db.exec(`CREATE TABLE projects (id TEXT, github_owner TEXT, github_repo TEXT);
    CREATE TABLE remote_environments (id TEXT, kind_json TEXT);
    INSERT INTO projects VALUES ('p', 'example', 'project');
    INSERT INTO remote_environments VALUES ('cloud', '{"envKind":"managed-sandbox"}');
    INSERT INTO sessions (id, execution_location) VALUES ('${id}', '{"kind":"remote","host_id":"cloud"}');
    INSERT INTO workspaces (id, session_id, project_id, branch) VALUES ('workspace', '${id}', 'p', 'test-branch');`);
  const d = deps({ copilotHome: home, state });
  installCliHook(d, { node: process.execPath });
  fs.writeFileSync(path.join(state, 'cloud-blocks.json'), JSON.stringify([{ owner: 'example', reason: 'spent', until: Date.now() + 86400000 }]));
  const config = JSON.parse(fs.readFileSync(path.join(home, 'hooks', 'shepherd.json'), 'utf8'));
  const command = config.hooks.postToolUse[1].bash;
  // The hook a session loaded outlives the release that wrote it, so it names only the state folder.
  assert.doesNotMatch(command, /src\/cloud-hook/);
  const input = JSON.stringify({ toolName: 'get_session', toolArgs: { project_session_id: 'project-session' }, toolResult: { textResultForLlm: 'original answer' } });
  const stdout = await new Promise((resolve, reject) => {
    const child = execFile('/bin/sh', ['-c', command], { encoding: 'utf8' }, (error, output) => error ? reject(error) : resolve(output));
    child.stdin.end(input);
  });
  const out = JSON.parse(stdout);
  assert.deepEqual(Object.keys(out), ['additionalContext']);
  assert.match(out.additionalContext, /cloud is closed.*test-branch/i);
  assert.equal(app.received.filter((m) => m.type === 'send_message').length, 0);
});
