// The app's sidebar rows, and what each session's own history says it is doing.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { classify, describePermission, lookupSessionIds, rowIds, rowMatchesId, rows, rowsWithArchivedMeta, tailFacts } from '../src/rows.mjs';
import { spawnSync } from 'node:child_process';
import { deps } from '../src/sessions.mjs';
import { fakeApp, sessionHistory, testDeps, NOW, writeHistory } from './fake-sidebar.mjs';

const WORKING = 'a0000000-0000-4000-8000-000000000001';
const WAITING = 'a0000000-0000-4000-8000-000000000002';
const IDLE = 'a0000000-0000-4000-8000-000000000003';
const CHAT = 'a0000000-0000-4000-8000-000000000004';

const workspace = (id, sessionId, over = {}) => ({
  id, name: `Lane ${id}`, branch: 'lane-branch', workspaceType: 'worktree', checkoutBindings: [{ repoFullName: 'example/project' }],
  session: { sessionId, isRunning: false, updatedAt: '2026-11-16T15:00:00Z', executionLocation: 'local' }, ...over,
});

test('the sidebar rows carry the coordinator, the open pull request and the automation, and skip archived ones', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rows-'));
  const app = fakeApp({
    workspaces: [
      workspace('w1', IDLE, { coordinatingCreatorSessionId: WORKING, repoContexts: [{ createdPullRequest: { htmlUrl: 'https://github.com/example/project/pull/7', state: 'open' } }], session: { sessionId: IDLE, isRunning: false, updatedAt: '2026-11-16T15:00:00Z', sessionAutomation: { id: 'x' } } }),
      workspace('w2', 'gone-not-listed', { archivedAt: '2026-11-16T10:00:00Z' }),
    ],
    chats: [{ id: CHAT, title: 'A chat', parentSessionId: WORKING, isRunning: false, updatedAt: '2026-11-16T15:00:00Z' }],
  });
  sessionHistory(home, IDLE, 'Carry on.', { turned: true });
  const listed = await rows(testDeps(home, { app }));
  assert.equal(listed.length, 2);
  const { lastActivity, ...lane } = listed.find((r) => r.id === IDLE);
  assert.equal(typeof lastActivity, 'string');
  assert.deepEqual(lane, {
    id: IDLE, name: 'Lane w1', kind: 'workspace', workspaceId: 'w1', workspaceType: 'worktree', project: null, projectId: null, projectRepo: 'example/project', branch: 'lane-branch',
    path: null, createdAt: null, creatorSessionId: null, parentSessionId: null, coordinatingCreatorSessionId: WORKING, wasInterrupted: false,
    state: 'idle', detail: 'its turn ended', isRunning: false, remote: false, updatedAt: '2026-11-16T15:00:00Z',
    openPullRequest: 'https://github.com/example/project/pull/7', automation: true,
  });
  const chat = listed.find((r) => r.id === CHAT);
  assert.equal(chat.parentSessionId, WORKING);
  assert.equal(chat.automation, undefined);
  fs.rmSync(home, { recursive: true, force: true });
});

test('a general chat session with sessionAutomation carries automation: true', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rows-chat-auto-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const app = fakeApp({
    chats: [
      { id: CHAT, title: 'Automated chat', isRunning: false, updatedAt: '2026-11-16T15:00:00Z', sessionAutomation: { id: 'auto-chat-1' } },
      { id: IDLE, title: 'Plain chat', isRunning: false, updatedAt: '2026-11-16T15:00:00Z' },
    ],
  });
  const listed = await rows(testDeps(home, { app }));
  assert.equal(listed.find((r) => r.id === CHAT).automation, true);
  assert.equal(listed.find((r) => r.id === IDLE).automation, undefined);
});

test('a session the app marks running is working, and one whose history waits on an answer is waiting', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rows-state-'));
  const app = fakeApp({
    workspaces: [
      workspace('w1', WORKING, { session: { sessionId: WORKING, isRunning: true, updatedAt: '2026-11-16T15:59:00Z', executionLocation: 'local' } }),
      workspace('w2', WAITING, { session: { sessionId: WAITING, isRunning: false, updatedAt: '2026-11-16T15:59:00Z', executionLocation: 'local' } }),
    ],
  });
  writeHistory(home, WAITING, [
    { type: 'user.message', data: { content: 'Ask me.' }, at: NOW - 60_000 },
    { type: 'assistant.message', data: { toolRequests: [{ name: 'ask_user' }] }, at: NOW - 50_000 },
    { type: 'tool.execution_start', data: { toolCallId: 'c1', toolName: 'ask_user' }, at: NOW - 40_000 },
  ]);
  const byId = Object.fromEntries((await rows(testDeps(home, { app }))).map((r) => [r.id, r]));
  assert.equal(byId[WORKING].state, 'working');
  assert.equal(byId[WORKING].detail, 'the app says it is running');
  assert.equal(byId[WAITING].state, 'waiting');
  assert.equal(byId[WAITING].awaiting, 'input');
});

test('a session frozen on a permission prompt is waiting, and its row carries the oldest open request in plain words', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rows-perm-'));
  const app = fakeApp({ workspaces: [workspace('w1', WAITING, { projectName: 'Project', projectId: 'p1', displayPath: '/work/lane', session: { sessionId: WAITING, isRunning: false, updatedAt: '2026-11-16T15:59:00Z', executionLocation: 'local' } })] });
  writeHistory(home, WAITING, [
    { type: 'permission.requested', data: { requestId: 'r1', permissionRequest: { kind: 'shell', intention: 'run tests', command: 'secret --token x' } }, at: NOW - 60_000 },
    { type: 'permission.requested', data: { requestId: 'r2', permissionRequest: { kind: 'write' } }, at: NOW - 30_000 },
  ]);
  const [lane] = await rows(testDeps(home, { app }));
  assert.equal(lane.awaiting, 'permission');
  assert.equal(lane.state, 'waiting');
  assert.deepEqual(lane.prompt, { requestId: 'r1', what: 'run a shell command (run tests)', at: new Date(NOW - 60_000).toISOString() });
  assert.equal(lane.project, 'Project');
  assert.equal(lane.projectId, 'p1');
  assert.equal(lane.path, '/work/lane');
  assert.equal(describePermission({ kind: 'extension-permission-access', extensionName: 'mail', capabilities: ['network', 'files'] }), 'let the extension mail network, files');
  fs.rmSync(home, { recursive: true, force: true });
});

test('a session that is not running but whose loop stopped mid-turn is stuck, not idle', () => {
  const at = NOW - 3 * 3600_000;
  const facts = tailFacts([{ type: 'user.message', timestamp: new Date(at).toISOString(), data: {} }, { type: 'assistant.turn_start', timestamp: new Date(at + 1000).toISOString(), data: {} }]);
  assert.equal(classify(false, facts, NOW).state, 'stuck');
  assert.equal(classify(false, facts, NOW).detail, 'not running, but its loop stopped mid-turn (last assistant.turn_start)');
  const done = tailFacts([{ type: 'user.message', data: {} }, { type: 'assistant.message', data: {} }, { type: 'assistant.turn_end', data: {} }]);
  assert.equal(classify(false, done, NOW).state, 'idle');
});

test('a running session whose history has not grown for half an hour is stuck', () => {
  const facts = tailFacts([]);
  assert.equal(classify(true, facts, NOW, NOW - 31 * 60_000).state, 'stuck');
  assert.equal(classify(true, facts, NOW, NOW - 60_000).state, 'working');
});

test('a turn is finished only after its own closing answer or task completion, with no tool still pending', () => {
  const start = { type: 'assistant.turn_start' };
  const end = { type: 'assistant.turn_end' };
  const answer = { type: 'assistant.message', data: { content: 'Done.' } };
  const tools = { type: 'assistant.message', data: { toolRequests: [{ name: 'bash' }] } };
  const open = { type: 'tool.execution_start', data: { toolCallId: 'tool', toolName: 'bash' } };
  const done = { type: 'tool.execution_complete', data: { toolCallId: 'tool' } };
  assert.equal(tailFacts([start, tools, open, done, end, start, answer, end]).turnEnded, true);
  assert.equal(tailFacts([start, { type: 'session.task_complete' }, end]).turnEnded, true);
  const joined = { type: 'user.message', data: { content: 'One more thing' } };
  assert.equal(tailFacts([start, joined, answer, end]).turnEnded, true);
  assert.equal(tailFacts([start, answer, joined, end]).turnEnded, false);
  assert.equal(tailFacts([start, tools, joined, answer, end]).turnEnded, false);
  for (const events of [[end], [start, tools, answer, end], [start, answer, open, end], [start, answer, end, start, end], [start, answer, end, { type: 'session.resume' }]]) {
    assert.equal(tailFacts(events).turnEnded, false, JSON.stringify(events));
  }
});

test('a sidebar the app does not answer for throws, with the reason', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rows-down-'));
  const d = testDeps(home, { app: { exchange: async () => [{ type: 'socket_error', message: 'no ws.port' }] } });
  await assert.rejects(rows(d), (e) => e.code === 'sidebar-unlisted' && /no ws\.port/.test(e.problem));
  fs.rmSync(home, { recursive: true, force: true });
});

test('a greeting or partial list proves the app answered, but silence alone proves nothing', async () => {
  const d = { now: () => NOW, exchange: async () => [] };
  await assert.rejects(rows(d), (e) => e.code === 'sidebar-unlisted' && !/running|held|hold|safe to retry/i.test(e.message));
  for (const frame of [{ type: 'server_hello' }, { type: 'workspace_list', workspaces: [] }, { type: 'general_chat_sessions_list', sessions: [] }]) {
    d.exchange = async () => [frame];
    await assert.rejects(rows(d), (e) => e.code === 'sidebar-unlisted' && /running.*in time/.test(e.problem) && /retry.*lookup/.test(e.fix));
  }
});

test('a partial listing followed by a disconnect or an explicit refusal is not a timeout', async () => {
  const partial = { type: 'workspace_list', workspaces: [] };
  const d = { now: () => NOW, exchange: async () => [partial, { type: 'socket_error' }] };
  await assert.rejects(rows(d), (e) => /lost|dropped|closed/i.test(e.problem) && !/running|held|retry/i.test(e.message));
  d.exchange = async () => [partial, { type: 'error', error: { message: 'app held for maintenance' } }];
  await assert.rejects(rows(d), (e) => /held for maintenance/.test(e.problem) && !/running|retry/i.test(e.message));
});

test('rows capture explicit projectSessionId and aliases, and rowsWithArchivedMeta returns archived metadata without reading archived logs', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rows-ids-'));
  const PS_WS = '11111111-0000-4000-8000-000000000011';
  const PS_EXPLICIT = '22222222-0000-4000-8000-000000000022';
  const ALIAS = '33333333-0000-4000-8000-000000000033';
  const ARCHIVED_SESS = '44444444-0000-4000-8000-000000000044';
  const ARCHIVED_PS = '55555555-0000-4000-8000-000000000055';
  const CHAT_PS = '66666666-0000-4000-8000-000000000066';
  try {
    const app = fakeApp({
      workspaces: [
        workspace(PS_WS, IDLE, {
          projectSessionId: PS_EXPLICIT,
          sessionAliases: [ALIAS],
          session: { sessionId: IDLE, isRunning: false, updatedAt: '2026-11-16T15:00:00Z', executionLocation: 'local' },
        }),
        workspace(ARCHIVED_PS, ARCHIVED_SESS, { name: 'Old lane', archivedAt: '2026-11-16T10:00:00Z' }),
      ],
      chats: [{ id: CHAT_PS, copilotSessionId: CHAT, title: 'Chat', isRunning: false, updatedAt: '2026-11-16T15:00:00Z' }],
    });
    const historyPaths = [];
    const base = testDeps(home, { app });
    const d = { ...base, historyPath: (id) => { historyPaths.push(id); return base.historyPath(id); } };
    const { live, archived } = await rowsWithArchivedMeta(d);
    assert.equal(live.length, 2);
    assert.equal(archived.length, 1);
    assert.equal(historyPaths.includes(ARCHIVED_SESS), false, 'archived session history is never read');
    const lane = live.find((r) => r.id === IDLE);
    assert.equal(lane.workspaceId, PS_WS);
    assert.equal(lane.projectSessionId, PS_EXPLICIT);
    assert.deepEqual(lane.aliases, [ALIAS]);
    assert.deepEqual(rowIds(lane), [IDLE, PS_EXPLICIT, PS_WS, ALIAS]);
    assert.equal(rowMatchesId(lane, PS_WS), true);
    assert.equal(rowMatchesId(lane, PS_EXPLICIT.slice(0, 8)), true);
    assert.equal(rowMatchesId(lane, ALIAS.toUpperCase().slice(0, 8)), true);
    assert.equal(rowMatchesId(lane, PS_WS.slice(0, 8), { exactOnly: true }), false);
    const chat = live.find((r) => r.id === CHAT);
    assert.equal(chat.projectSessionId, CHAT_PS);
    assert.equal(rowMatchesId(chat, CHAT_PS), true);
    assert.equal(archived[0].id, ARCHIVED_SESS);
    assert.equal(archived[0].workspaceId, ARCHIVED_PS);
    assert.equal(archived[0].name, 'Old lane');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

const haveSqlite = spawnSync('/usr/bin/sqlite3', ['-version']).status === 0;

test('lookupSessionIds resolves workspaces.id, workspace_session_aliases, and sessions.id from data.db (exact and 8+ char prefix)', { skip: !haveSqlite && 'needs /usr/bin/sqlite3' }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rows-db-'));
  const SESS = 'aa100000-0000-4000-8000-000000000001';
  const PS = 'bb200000-0000-4000-8000-000000000002';
  const ALIAS = 'cc300000-0000-4000-8000-000000000003';
  try {
    const sql = [
      'CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, archived_at TEXT);',
      'CREATE TABLE workspaces (id TEXT PRIMARY KEY, session_id TEXT, name TEXT, archived_at TEXT);',
      'CREATE TABLE workspace_session_aliases (session_id TEXT PRIMARY KEY, workspace_id TEXT);',
      `INSERT INTO sessions VALUES ('${SESS}', 'Widget issue drain 4', NULL);`,
      `INSERT INTO workspaces VALUES ('${PS}', '${SESS}', 'Widget issue drain 4', NULL);`,
      `INSERT INTO workspace_session_aliases VALUES ('${ALIAS}', '${PS}');`,
    ].join('\n');
    spawnSync('/usr/bin/sqlite3', [path.join(home, 'data.db')], { input: sql });
    const d = deps({ copilotHome: home, state: path.join(home, 'state') });
    const byPs = await lookupSessionIds(d, PS);
    assert.equal(byPs.length, 1);
    assert.equal(byPs[0].sessionId, SESS);
    assert.equal(byPs[0].matchedBy, 'project-session');
    assert.equal(byPs[0].name, 'Widget issue drain 4');
    assert.equal(byPs[0].archived, false);
    const byPrefix = await lookupSessionIds(d, PS.slice(0, 8));
    assert.equal(byPrefix.length, 1);
    assert.equal(byPrefix[0].sessionId, SESS);
    const byAlias = await lookupSessionIds(d, ALIAS.slice(0, 8));
    assert.equal(byAlias.length, 1);
    assert.equal(byAlias[0].sessionId, SESS);
    assert.equal(byAlias[0].matchedBy, 'alias');
    assert.deepEqual(await lookupSessionIds(d, PS.slice(0, 5)), [], 'short prefix is never matched');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
