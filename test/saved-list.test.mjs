// The watch's own reading of the app's saved sidebar list: the same rows the app would give, and never where a fresh answer matters.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listedForDrain, rows, rowsForWakes } from '../src/rows.mjs';
import { savedList } from '../src/saved-list.mjs';
import { sessions } from '../src/operate.mjs';
import { stoppedReason, wakeSender } from '../src/wakes.mjs';
import { deps } from '../src/sessions.mjs';
import { watchDuties } from '../src/resident.mjs';
import { heldExchange, readViaWatch } from '../src/serve.mjs';
import { appReady } from '../src/socket.mjs';
import { startFakeApp, writeHistory } from './fake-app.mjs';

const id = (n) => `${String(n).repeat(8)}-0000-4000-8000-000000000000`;
const AT = '2026-12-01T10:00:00.000Z';
const have = spawnSync('/usr/bin/sqlite3', ['-version']).status === 0;
const SCHEMA = `
CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, session_type TEXT, is_running INTEGER, was_interrupted INTEGER, created_at TEXT, updated_at TEXT, archived_at TEXT, execution_location TEXT);
CREATE TABLE projects (id TEXT PRIMARY KEY, main_repo_path TEXT);
CREATE TABLE worktrees (id TEXT PRIMARY KEY, path TEXT);
CREATE TABLE workspaces (id TEXT PRIMARY KEY, project_id TEXT, worktree_id TEXT, session_id TEXT, name TEXT, branch TEXT, workspace_type TEXT, host_id TEXT, source_path TEXT, created_at TEXT, updated_at TEXT, archived_at TEXT, agent_merge_enabled INTEGER, creator_session_id TEXT, coordinating_creator_session_id TEXT);
CREATE TABLE workspace_session_aliases (session_id TEXT, workspace_id TEXT);
CREATE TABLE workspace_checkout_bindings (workspace_id TEXT, repo_full_name TEXT, checkout_path TEXT);
CREATE TABLE workspace_repo_contexts (workspace_id TEXT, created_pr_number INTEGER, created_pr_html_url TEXT, created_pr_state TEXT);
CREATE TABLE session_automations (id TEXT, session_id TEXT);
CREATE TABLE chat_parent_links (session_id TEXT, parent_session_id TEXT, coordinating_creator_session_id TEXT);`;
const DATA = `
INSERT INTO projects VALUES ('p', '/repo');
INSERT INTO worktrees VALUES ('t', '/trees/one');
INSERT INTO sessions VALUES ('${id(1)}', 'one', 'project', 1, 0, '${AT}', '${AT}', NULL, 'local');
INSERT INTO sessions VALUES ('${id(2)}', 'two', 'project', 0, 1, '${AT}', '${AT}', NULL, '{"kind":"remote","host_id":"far"}');
INSERT INTO sessions VALUES ('${id(3)}', 'chat', 'general_chat', 0, 0, '${AT}', '${AT}', NULL, 'local');
INSERT INTO sessions VALUES ('${id(4)}', 'gone', 'general_chat', 0, 0, '${AT}', '${AT}', '${AT}', 'local');
INSERT INTO sessions VALUES ('${id(5)}', 'old', 'project', 0, 0, '${AT}', '${AT}', '${AT}', 'local');
INSERT INTO workspaces VALUES ('w1', 'p', 't', '${id(1)}', 'one', 'b1', 'worktree', 'local', NULL, '${AT}', '${AT}', NULL, 1, '${id(8)}', '${id(8)}');
INSERT INTO workspaces VALUES ('w2', 'p', NULL, '${id(2)}', 'two', 'b2', 'branch', 'far', NULL, '${AT}', '${AT}', NULL, 0, NULL, NULL);
INSERT INTO workspaces VALUES ('w3', 'p', NULL, NULL, 'empty', 'b3', 'branch', 'local', NULL, '${AT}', '${AT}', NULL, 0, NULL, NULL);
INSERT INTO workspaces VALUES ('w5', 'p', NULL, '${id(5)}', 'old', 'b5', 'branch', 'local', NULL, '${AT}', '${AT}', '${AT}', 0, NULL, NULL);
INSERT INTO workspace_session_aliases VALUES ('${id(9)}', 'w1');
INSERT INTO workspace_checkout_bindings VALUES ('w1', 'acme/widget', '/trees/one');
INSERT INTO workspace_repo_contexts VALUES ('w1', 7, 'https://example.test/7', 'open'), ('w2', NULL, NULL, NULL);
INSERT INTO session_automations VALUES ('a', '${id(3)}');
INSERT INTO chat_parent_links VALUES ('${id(3)}', '${id(1)}', '${id(1)}');`;

// What the app itself sends for that data.
const base = { createdAt: AT, updatedAt: AT, archivedAt: null };
const APP = [
  { type: 'workspace_list', persisted_only: true, workspaces: [
    { ...base, id: 'w1', name: 'one', branch: 'b1', workspaceType: 'worktree', hostId: 'local', displayPath: '/trees/one', agentMergeEnabled: true, creatorSessionId: id(8), coordinatingCreatorSessionId: id(8), sessionAliases: [id(9)],
      checkoutBindings: [{ repoFullName: 'acme/widget' }], repoContexts: [{ createdPullRequest: { number: 7, htmlUrl: 'https://example.test/7', state: 'open' } }], session: { sessionId: id(1), title: 'one', isRunning: true, wasInterrupted: false, updatedAt: AT, executionLocation: 'local' } },
    { ...base, id: 'w2', name: 'two', branch: 'b2', workspaceType: 'branch', hostId: 'far', displayPath: null, agentMergeEnabled: false, session: { sessionId: id(2), title: 'two', isRunning: false, wasInterrupted: true, updatedAt: AT, executionLocation: { remote: { host_id: 'far' } } } },
    { ...base, id: 'w3', name: 'empty', branch: 'b3', workspaceType: 'branch', hostId: 'local', displayPath: '/repo', agentMergeEnabled: false, session: null },
  ] },
  { type: 'general_chat_sessions_list', sessions: [{ ...base, id: id(3), title: 'chat', isRunning: false, wasInterrupted: false, executionLocation: 'local', sessionAutomation: {}, parentSessionId: id(1), coordinatingCreatorSessionId: id(1) }] },
];

function world(t, { schema = SCHEMA + DATA, greeted = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'saved-list-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  assert.equal(spawnSync('/usr/bin/sqlite3', [path.join(home, 'data.db')], { input: schema }).status, 0);
  const asked = [];
  const exchange = async (messages) => { asked.push(messages.map((m) => m.type)); return APP; };
  exchange.greeted = () => greeted;
  return { d: { ...deps({ copilotHome: home, state: path.join(home, 'state') }), exchange }, asked };
}
const skip = !have && 'needs /usr/bin/sqlite3';

test('the saved list gives the rows the app would, without asking it', { skip }, async (t) => {
  const { d, asked } = world(t);
  const now = Date.parse(AT) + 1000;
  const saved = await rows(d, now, { saved: true });
  assert.deepEqual(asked, []);
  assert.deepEqual(saved, await rows(d, now));
  assert.equal(asked.length, 1);
  assert.deepEqual(saved.map((r) => r.id), [id(1), id(2), id(3)]);
  assert.deepEqual(saved.map((r) => r.remote), [false, true, false]);
  assert.equal((await sessions(d)).summary.total, 3);
  assert.equal(asked.length, 1, 'the sessions verb reads it too');
});

test('the app is asked when the watch has no live connection, when the database has another shape, and for archived rows', { skip }, async (t) => {
  const down = world(t, { greeted: false });
  await rows(down.d, 0, { saved: true });
  assert.equal(down.asked.length, 1, 'saved rows outlive the app');

  const other = world(t, { schema: 'CREATE TABLE sessions (id TEXT);' });
  assert.equal(await savedList(other.d), null);
  await rows(other.d, 0, { saved: true });
  assert.equal(other.asked.length, 1);

  const odd = world(t, { schema: `${SCHEMA}${DATA}UPDATE sessions SET execution_location = '{"kind":"elsewhere"}' WHERE id = '${id(1)}';` });
  assert.equal(await savedList(odd.d), null, 'a place it does not know is never called local');

  const up = world(t);
  await rows(up.d, 0);
  await rows(up.d, 0, { archived: true, saved: true });
  await rowsForWakes(up.d, 0, { saved: false });
  assert.equal(up.asked.length, 3, 'archiving asks for the app\'s own list');

  await rowsForWakes(down.d, 0);
  await rowsForWakes(other.d, 0, { drain: true });
  assert.deepEqual([down.asked.length, other.asked.length], [2, 2], 'and so do wakes');
});

// The real app answers list_workspaces once on each connection, and says nothing to the next one there.
async function watched(t, { frames = APP } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'saved-watch-'));
  fs.rmSync(path.join(process.env.HOME, 'Library', 'Caches', 'shepherd', 'stuck-resume.json'), { force: true }); // no resume from the last world
  assert.equal(spawnSync('/usr/bin/sqlite3', [path.join(home, 'data.db')], { input: SCHEMA + DATA }).status, 0);
  process.env.SHEPHERD_STUCK_RESUME_CONFIG = path.join(home, 'stuck-resume.json');
  fs.writeFileSync(process.env.SHEPHERD_STUCK_RESUME_CONFIG, '{"enabled":true}');
  const answered = new Set();
  const app = await startFakeApp(home, { reply(m) {
    if (m.type === 'list_general_chat_sessions') return [frames[1]];
    if (m.type !== 'list_workspaces') return null;
    if (answered.has(app.connections)) return [];
    answered.add(app.connections);
    return [frames[0]];
  } });
  const duties = watchDuties({ copilotHome: home });
  t.after(async () => { await duties.close(); await app.close(); delete process.env.SHEPHERD_STUCK_RESUME_CONFIG; fs.rmSync(home, { recursive: true, force: true }); });
  return { home, app, run: (name) => duties.find((d) => d.name === name).run() };
}
const lists = (app) => app.received.filter((m) => m.type === 'list_workspaces').length;

test('passes and reads need one connection and one list from an app that answers one list for each connection', { skip, timeout: 20000 }, async (t) => {
  const { home, app, run } = await watched(t);
  await run('read server');
  for (let i = 0; i < 9; i++) await run('stuck resume');
  for (let i = 0; i < 3; i++) assert.equal((await readViaWatch(home, 'sessions', {})).sessions.length, 3);
  assert.equal(app.connections, 1);
  assert.equal(lists(app), 1);
});

test('a session that looks stopped in the saved list is resumed only when the app agrees, asked on a new connection', { skip, timeout: 40000 }, async (t) => {
  const running = structuredClone(APP);
  running[1].sessions[0].isRunning = true;
  for (const [frames, sends] of [[running, 0], [APP, 1]]) {
    const { home, app, run } = await watched(t, { frames });
    await run('stuck resume');
    assert.equal(lists(app), 1, 'the first look has no connection yet, so it asks');
    const at = Date.now() - 600000;
    writeHistory(home, id(3), [['user.message', { content: 'go' }, at], ['assistant.turn_start', {}, at]]);
    await run('stuck resume');
    assert.equal(lists(app), 2, 'the saved list found one, so the app was asked, and answered');
    const sent = () => app.received.filter((m) => m.type === 'send_message').length;
    if (sends) await t.waitFor(() => assert.equal(sent(), sends), { timeout: 10000 });
    else await new Promise((r) => setTimeout(r, 500));
    assert.equal(sent(), sends);
  }
});

test('a first look that had to ask the app is not asked again', { skip, timeout: 40000 }, async (t) => {
  const { home, app, run } = await watched(t);
  const at = Date.now() - 600000;
  writeHistory(home, id(3), [['user.message', { content: 'go' }, at], ['assistant.turn_start', {}, at]]);
  await run('stuck resume');
  await t.waitFor(() => assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1), { timeout: 10000 });
  assert.equal(lists(app), 1);
});

test('wakes read the same rows and drain facts from the saved list as from the app', { skip }, async (t) => {
  const { d, asked } = world(t);
  const now = Date.parse(AT) + 1000;
  const saved = await rowsForWakes(d, now, { drain: true });
  assert.deepEqual(asked, []);
  d.exchange.greeted = () => false;
  const app = await rowsForWakes(d, now, { drain: true });
  assert.equal(asked.length, 1);
  assert.deepEqual(saved, app);
  assert.deepEqual(listedForDrain(saved), listedForDrain(app));
});

test('one wake after another needs no new list, and a session cut off mid-turn is still held', { skip, timeout: 40000 }, async (t) => {
  const { home, app } = await watched(t);
  const exchange = heldExchange(home);
  t.after(() => exchange.close());
  const d = { ...deps({ copilotHome: home, state: path.join(home, 'state') }), exchange };
  assert.equal(await appReady(d), true);
  const send = wakeSender(d);
  for (let i = 0; i < 4; i++) assert.equal((await send(id(3), `wake ${i}`, 'immediate')).ok, true);
  assert.equal(app.received.filter((m) => m.type === 'send_message').length, 4);
  assert.equal(lists(app), 0);
  assert.equal(app.connections, 2, 'one to read, one to send');

  const at = Date.now() - 600000;
  writeHistory(home, id(3), [['user.message', { content: 'go' }, at], ['assistant.turn_start', {}, at]]);
  const row = (await rowsForWakes(d, d.now())).find((r) => r.id === id(3));
  assert.match(stoppedReason(d, row), /its loop stopped/);
  assert.equal(lists(app), 0);
});
