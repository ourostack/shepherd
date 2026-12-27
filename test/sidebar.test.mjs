// The sidebar tidy: a project shows when it is a home or holds an unarchived session (local or cloud), and only the changes are sent.
import './setup.mjs';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deps } from '../src/sessions.mjs';
import { watchDuties } from '../src/resident.mjs';
import { renderWatch, watchStatus } from '../src/health-watch.mjs';
import { renderSidebar, sidebarConfig, sidebarPlan, sidebarTidy } from '../src/index.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-sidebar-'));
const missing = path.join(dir, 'no-sidebar.json');

test('a home with no sessions shows; a project with only a cloud session shows; an empty project hides; a hidden empty one does not change', () => {
  const projects = [
    { id: 'home', name: 'home', main_repo_path: '/Users/me/home', show_in_sidebar: 0 },
    { id: 'cloud', name: 'cloud', main_repo_path: '/Users/me/cloud', show_in_sidebar: 0 },
    { id: 'empty', name: 'empty', main_repo_path: '/Users/me/empty', show_in_sidebar: 1 },
    { id: 'gone', name: 'gone', main_repo_path: '/Users/me/gone', show_in_sidebar: 0 },
  ];
  const sessions = [{ id: 's1', project_id: 'cloud' }, { id: 's1', project_id: 'cloud' }, { id: 's2', project_id: null }];
  const plan = sidebarPlan(projects, sessions, { homes: ['/Users/me/home/'] });
  const by = Object.fromEntries(plan.map((p) => [p.id, p]));
  assert.deepEqual([by.home.show, by.home.why, by.home.changes], [true, 'a home', true]);
  assert.deepEqual([by.cloud.show, by.cloud.sessions, by.cloud.changes], [true, 1, true], 'a session seen twice counts once');
  assert.deepEqual([by.empty.show, by.empty.changes], [false, true]);
  assert.deepEqual([by.gone.show, by.gone.changes], [false, false], 'an already-hidden empty project is not re-sent');
});

test('apply sends only the changes, leaves other projects alone, and reports a refused request instead of throwing', async () => {
  const sent = [];
  const d = {
    sql: async (q) => (q.startsWith('SELECT id, name, main_repo_path') ? [
      { id: 'home', name: 'home', main_repo_path: '/h', show_in_sidebar: 0 },
      { id: 'empty', name: 'empty', main_repo_path: '/e', show_in_sidebar: 1 },
      { id: 'quiet', name: 'quiet', main_repo_path: '/q', show_in_sidebar: 0 },
    ] : [{ id: 'a', project_id: 'home' }]),
    exchange: async (messages) => {
      sent.push(messages[0]);
      if (messages[0].project_id === 'empty') return [{ type: 'error', message: 'project is busy' }];
      return [{ type: 'project_updated', project: { id: messages[0].project_id, showInSidebar: messages[0].show_in_sidebar } }];
    },
  };
  const r = await sidebarTidy(d, { homes: ['/h'], apply: true });
  assert.deepEqual(sent.map((m) => [m.type, m.project_id, m.show_in_sidebar]), [
    ['set_project_sidebar_visibility', 'home', true],
    ['set_project_sidebar_visibility', 'empty', false],
  ]);
  assert.equal(r.ok, false);
  assert.deepEqual(r.done.map((x) => [x.id, x.ok, x.error]), [['home', true, null], ['empty', false, 'project is busy']]);
  assert.match(renderSidebar(r), /refused: project is busy/);
});

test('an unconfirmed sidebar change calls for checking the plan before another change', async () => {
  const d = {
    sql: async (q) => q.startsWith('SELECT id, name, main_repo_path') ? [{ id: 'home', main_repo_path: '/h', show_in_sidebar: 0 }] : [],
    exchange: async () => [],
  };
  const result = await sidebarTidy(d, { homes: ['/h'], apply: true });
  assert.equal(result.ok, false);
  assert.match(result.done[0].error, /did not confirm.*shepherd sidebar/);
  assert.doesNotMatch(renderSidebar(result), /held down|refused|sidebar apply|retry/i);
  d.exchange = async () => [{ type: 'socket_error', message: 'the app closed the socket' }];
  const disconnected = await sidebarTidy(d, { homes: ['/h'], apply: true });
  assert.match(disconnected.done[0].error, /closed the socket.*shepherd sidebar/);
  assert.doesNotMatch(renderSidebar(disconnected), /refused|sidebar apply|retry/i);
});

// The app's reply when its protocol has no sidebar visibility request (seen from a real app, abridged).
const UNKNOWN = 'Invalid message format: unknown variant `set_project_sidebar_visibility`, expected one of `acknowledge_session_history_frame`, `cancel_materialize_tool_output`, `materialize_tool_output`';
const PROJECTS3 = [
  { id: 'a', name: 'a', main_repo_path: '/a', show_in_sidebar: 0 },
  { id: 'b', name: 'b', main_repo_path: '/b', show_in_sidebar: 1 },
  { id: 'c', name: 'c', main_repo_path: '/c', show_in_sidebar: 1 },
];
function fakeApp({ state, clock, accepts }) {
  const sent = [];
  return {
    sent,
    d: {
      state,
      now: () => clock.t,
      sql: async (q) => (q.startsWith('SELECT id, name, main_repo_path') ? PROJECTS3 : [{ id: 's', project_id: 'a' }]),
      exchange: async (messages) => {
        sent.push(messages[0].project_id);
        if (!accepts()) return [{ type: 'error', message: UNKNOWN }];
        return [{ type: 'project_updated', project: { id: messages[0].project_id } }];
      },
    },
  };
}

test('an app without the sidebar request: the pass stops at the first refusal, remembers it, and shows one line instead of one per project', async () => {
  const state = fs.mkdtempSync(path.join(dir, 'state-'));
  const clock = { t: Date.parse('2026-12-24T03:00:00Z') };
  const app = fakeApp({ state, clock, accepts: () => false });
  const r = await sidebarTidy(app.d, { homes: [], apply: true });
  assert.deepEqual(app.sent, ['a'], 'nothing more is sent once the app says it has no such request');
  assert.deepEqual(r.done, [], 'the refusal is not a per-project error');
  assert.equal(r.ok, true);
  assert.equal(r.unsupported.recheckAt, '2026-12-25T03:00:00.000Z');
  const saved = JSON.parse(fs.readFileSync(path.join(state, 'sidebar-unsupported.json'), 'utf8'));
  assert.equal(saved.recheckAt, '2026-12-25T03:00:00.000Z');
  const text = renderSidebar(r, { now: clock.t });
  assert.equal(text.split('\n').filter((l) => /no project sidebar visibility control/.test(l)).length, 1);
  assert.match(text, /^sidebar tidy: this app version has no project sidebar visibility control; skipped \(rechecks after 2026-12-25 03:00 UTC\)$/m);
  assert.doesNotMatch(text, /refused/);

  // The next pass, a fresh process even, sends nothing until the recheck is due; plan shows the same line.
  clock.t += 23 * 3600000;
  const again = await sidebarTidy(app.d, { homes: [], apply: true });
  assert.deepEqual(app.sent, ['a'], 'no retry before the recheck');
  assert.equal(again.unsupported.fresh, undefined, 'already known, so the watch logs nothing new');
  assert.match(renderSidebar(await sidebarTidy(app.d, { homes: [] }), { now: clock.t }), /no project sidebar visibility control; skipped/);

  // watch --status carries the same one line.
  const st = watchStatus(state, { now: clock.t, signinCfg: { enabled: false } });
  assert.equal(st.sidebar.unsupported.recheckAt, '2026-12-25T03:00:00.000Z');
  assert.match(renderWatch(st, clock.t), /^sidebar tidy: this app version has no project sidebar visibility control; skipped \(rechecks after 2026-12-25 03:00 UTC\)$/m);
});

test('after the recheck window the tidy asks again: a still-old app pushes the recheck out a day; a newer app is tidied and forgotten', async () => {
  const state = fs.mkdtempSync(path.join(dir, 'state-'));
  const clock = { t: Date.parse('2026-12-24T03:00:00Z') };
  let accepts = false;
  const app = fakeApp({ state, clock, accepts: () => accepts });
  await sidebarTidy(app.d, { homes: [], apply: true });
  clock.t += 24 * 3600000;
  assert.match(renderSidebar(await sidebarTidy(app.d, { homes: [] }), { now: clock.t }), /rechecks on the next tidy/);
  const still = await sidebarTidy(app.d, { homes: [], apply: true });
  assert.deepEqual(app.sent, ['a', 'a']);
  assert.deepEqual([still.unsupported.since, still.unsupported.recheckAt], ['2026-12-24T03:00:00.000Z', '2026-12-26T03:00:00.000Z']);

  clock.t += 24 * 3600000;
  accepts = true;
  const fixed = await sidebarTidy(app.d, { homes: [], apply: true });
  assert.deepEqual(app.sent.slice(2), ['a', 'b', 'c']);
  assert.deepEqual(fixed.done.map((x) => x.ok), [true, true, true]);
  assert.equal(fixed.unsupported, undefined);
  assert.equal(fs.existsSync(path.join(state, 'sidebar-unsupported.json')), false);
  assert.equal(watchStatus(state, { now: clock.t, signinCfg: { enabled: false } }).sidebar, undefined);
});

test('the watch logs the unsupported app once, with no per-project lines; any other refusal still logs per project and is not remembered', async () => {
  const saved = process.env.SHEPHERD_SIDEBAR_CONFIG;
  const file = path.join(dir, 'on.json');
  fs.writeFileSync(file, JSON.stringify({ enabled: true, homes: [], everyMinutes: 1 }));
  process.env.SHEPHERD_SIDEBAR_CONFIG = file;
  try {
    const clock = { t: Date.parse('2026-12-24T03:00:00Z') };
    const state = fs.mkdtempSync(path.join(dir, 'state-'));
    const app = fakeApp({ state, clock, accepts: () => false });
    const logs = [];
    const duty = watchDuties({ copilotHome: dir, makeDeps: () => app.d, log: (l) => logs.push(l), now: () => clock.t }).find((x) => x.name === 'sidebar tidy');
    for (let i = 0; i < 3; i += 1) { await duty.run(); clock.t += 60000; }
    assert.deepEqual(logs, ['shepherd: sidebar tidy: this app version has no project sidebar visibility control; skipped (rechecks after 2026-12-25 03:00 UTC)']);
    assert.deepEqual(app.sent, ['a']);

    const other = fs.mkdtempSync(path.join(dir, 'state-'));
    const busy = { ...fakeApp({ state: other, clock, accepts: () => true }).d, exchange: async () => [{ type: 'error', message: 'project is busy' }] };
    const busyLogs = [];
    await watchDuties({ copilotHome: dir, makeDeps: () => busy, log: (l) => busyLogs.push(l), now: () => clock.t }).find((x) => x.name === 'sidebar tidy').run();
    assert.deepEqual(busyLogs, ['a', 'b', 'c'].map((n) => `shepherd: sidebar tidy: ${n} was not changed: project is busy`));
    assert.equal(fs.existsSync(path.join(other, 'sidebar-unsupported.json')), false);
  } finally {
    if (saved === undefined) delete process.env.SHEPHERD_SIDEBAR_CONFIG;
    else process.env.SHEPHERD_SIDEBAR_CONFIG = saved;
  }
});

test('the sidebar query runs on the app schema: a cloud session counts, an archived one does not', { skip: spawnSync('/usr/bin/sqlite3', ['-version']).status !== 0 && 'needs /usr/bin/sqlite3' }, async () => {
  const home = fs.mkdtempSync(path.join(dir, 'home-'));
  const sql = [
    'CREATE TABLE projects (id TEXT, name TEXT, main_repo_path TEXT, show_in_sidebar INTEGER);',
    'CREATE TABLE sessions (id TEXT, title TEXT, archived_at TEXT, execution_location TEXT, is_running INTEGER, was_interrupted INTEGER, mode TEXT);',
    'CREATE TABLE workspaces (id TEXT, session_id TEXT, project_id TEXT, archived_at TEXT);',
    'CREATE TABLE workspace_side_chats (session_id TEXT, workspace_id TEXT);',
    'CREATE TABLE session_account_projects (session_id TEXT, project_id TEXT);',
    "INSERT INTO projects VALUES ('cloud', 'cloud', '/c', 0), ('old', 'old', '/o', 1);",
    "INSERT INTO sessions VALUES ('s-cloud', 'x', NULL, 'cloud', 0, 0, NULL), ('s-old', 'y', '2026-11-01', 'local', 0, 0, NULL);",
    "INSERT INTO workspaces VALUES ('w1', 's-cloud', 'cloud', NULL), ('w2', 's-old', 'old', NULL);",
  ].join('\n');
  const dbFile = path.join(home, 'data.db');
  spawnSync('/usr/bin/sqlite3', [dbFile], { input: sql });
  const d = deps({ copilotHome: home, state: home });
  const sent = [];
  d.exchange = async (messages) => { sent.push(messages[0]); return [{ type: 'project_updated', project: { id: messages[0].project_id } }]; };
  const r = await sidebarTidy(d, { homes: [], apply: true });
  assert.deepEqual(sent.map((m) => [m.project_id, m.show_in_sidebar]), [['cloud', true], ['old', false]], 'the cloud session shows its project; the archived one hides its project');
  fs.rmSync(home, { recursive: true, force: true });
  assert.equal(r.ok, true);
});


test('with no sidebar.json the config is off and the duty does nothing; enabled must be exactly true', async () => {
  const saved = process.env.SHEPHERD_SIDEBAR_CONFIG;
  process.env.SHEPHERD_SIDEBAR_CONFIG = missing;
  try {
    assert.deepEqual(sidebarConfig(), { enabled: false, homes: [], everyMinutes: 30 });
    const file = path.join(dir, 'truthy.json');
    fs.writeFileSync(file, JSON.stringify({ enabled: 'yes', homes: ['/h'] }));
    assert.equal(sidebarConfig(file).enabled, false);
    // The duty would throw (no app database under this folder) if it read anything, so resolving proves it did nothing.
    const duty = watchDuties({ copilotHome: dir }).find((x) => x.name === 'sidebar tidy');
    await duty.run();
  } finally {
    if (saved === undefined) delete process.env.SHEPHERD_SIDEBAR_CONFIG;
    else process.env.SHEPHERD_SIDEBAR_CONFIG = saved;
  }
});

after(() => fs.rmSync(dir, { recursive: true, force: true }));
