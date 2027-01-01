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
  const get = (row = worker, deps = d) => cloudHook(deps, 'postToolUse', { sessionId: 'coordinator', toolName: 'get_session', toolArgs: { project_session_id: 'project-session' } }, { list: async () => [row] });
  // The caller has already read the general line, so any line here is the worker's.
  await cloudHook(d, 'userPromptSubmitted', { sessionId: 'coordinator', prompt: 'Go' });
  const out = await get();
  assert.deepEqual(Object.keys(out), ['additionalContext']);
  assert.match(out.additionalContext, /closed until 2030-01-02 00:00 UTC.*isn't running.*bill.*test-branch.*local worker/i);
  // Every look says it, not only the first.
  assert.deepEqual(await get(), out);
  assert.deepEqual(await get({ ...worker, isRunning: true }), {});
  assert.deepEqual(await get({ ...worker, state: 'working' }), {});
  assert.deepEqual(await get(worker, { ...d, sql: async () => [{ id: 'session', env: 'ssh' }] }), {});
  assert.deepEqual(await get(worker, { ...d, sql: async () => [{ id: 'session', env: null }] }), {});
  assert.deepEqual(await get({ ...worker, projectRepo: 'other/project' }), {});
  // The app isn't asked when the database has no cloud worker, or shows that this one is local.
  const unlisted = (project_session_id, sessions) => cloudHook({ ...d, sql: async () => sessions }, 'postToolUse', { sessionId: 'coordinator', toolName: 'app-get_session', toolArgs: { project_session_id } }, { list: async () => assert.fail('listed') });
  const local = { id: 'session', workspaceId: 'workspace', env: null, host: 'local' };
  assert.deepEqual(await unlisted('project-session', [local]), {});
  assert.deepEqual(await unlisted('workspace', [local, { id: 'other', workspaceId: 'cloud', env: 'managed-sandbox' }]), {});
  assert.equal(log(), '');
  assert.deepEqual(await get({ ...worker, remote: true }, { ...d, sql: async () => [{ id: 'session', env: null, location: '{"kind":"remote"}' }] }), {});
  assert.match(log(), /location unavailable/);
  assert.deepEqual(await get(worker, { ...d, sql: async () => { throw new Error('database locked'); } }), {});
  assert.match(log(), /database locked/);
  block('{');
  assert.deepEqual(await get(), {});
  assert.match(log(), /not a list/);
});

test('any session is told of a spent block, and of its end only if it was told', async (t) => {
  const { d, block } = world(t, [{ reason: 'spent', until: NOW - 1 }, { reason: 'refused', until: NOW + 86400000 }]);
  let now = NOW;
  d.now = () => now;
  const line = async (sessionId, more) => (await cloudHook(d, 'userPromptSubmitted', { sessionId, prompt: 'Check get_session', ...more })).additionalContext;
  assert.equal(await line('one'), undefined);
  const refused = { repo: 'x/y', reason: 'refused', until: NOW + 1 };
  const both = [SPENT, { repo: 'other/project', reason: 'spent', until: SPENT.until }];
  block(both);
  assert.match(await line('one'), /example's repositories until .*; other\/project until .*local session/);
  assert.equal(await line('one'), undefined);
  // A helper runs under its own session id, and may be the one that would start the cloud session.
  assert.match(await line('helper', { agentId: 'helper' }), /cloud is closed/i);
  // Another kind of block, a new order or a list that can't be read changes nothing it was told.
  for (const same of [[refused, ...both].reverse(), '{']) { block(same); assert.equal(await line('one'), undefined); }
  block(both);
  now += 6 * 3600000;
  assert.match(await line('one'), /cloud is closed/i);
  now = SPENT.until;
  assert.match(await line('one'), /closure you were told about is over/i);
  assert.equal(await line('one'), undefined);
  assert.equal(await line('two'), undefined);
  assert.equal(await line('../escape'), undefined);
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
  const command = config.hooks.postToolUse[0].bash;
  // The hook a session loaded outlives the release that wrote it, so it names only the state folder.
  assert.doesNotMatch(command, /src\/cloud-hook/);
  const input = JSON.stringify({ toolName: 'get_session', toolArgs: { project_session_id: 'project-session' }, toolResult: { textResultForLlm: 'original answer' } });
  const stdout = await new Promise((resolve, reject) => {
    const child = execFile('bash', ['--norc', '--noprofile', '-c', command], { encoding: 'utf8' }, (error, output) => error ? reject(error) : resolve(output));
    child.stdin.end(input);
  });
  const out = JSON.parse(stdout);
  assert.deepEqual(Object.keys(out), ['additionalContext']);
  assert.match(out.additionalContext, /cloud is closed.*test-branch/i);
  assert.equal(app.received.filter((m) => m.type === 'send_message').length, 0);
});
