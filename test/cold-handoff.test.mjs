// Cold hand-off, proactive soft rotation, the size watch on its own, and automatic oversize hand-off during resume().
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MAX_HISTORY_BYTES, SOFT_ROTATE_BYTES, coldHandoff, coldHandoffPrompt, deps, latestCheckpoint, nextSessionName, noticeOversizedSessions, pickTargets, resume, tailSummary, watchRetire } from '../src/index.mjs';
import { readLineage, readSuccessions } from '../src/handoff.mjs';
import { readOversize } from '../src/size-watch.mjs';
import { archiveRow, drainTargets, statePath, writeJson } from '../src/store.mjs';
import { fakeApp, NOW, row, sessionHistory, sparseHistory, testDeps, working } from './fake-sidebar.mjs';
import { startFakeApp } from './fake-app.mjs';
import { CHAT_SESSION, copilotReplies, WORKSPACE_SESSION } from './fake-copilot.mjs';
import { activityReply, retirementDb } from './fake-retire.mjs';

const MB = 1024 ** 2;
const GB = 1024 ** 3;
const CALM = { swapUsedBytes: 0, freeBytes: 16 * GB };
const OLD = '55555555-0000-4000-8000-000000000001';
const NEXT = '66666666-0000-4000-8000-000000000002';
const SOFT = '77777777-0000-4000-8000-000000000003';
const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), name));

test('nextSessionName increments trailing numbers and appends (2) otherwise', () => {
  assert.equal(nextSessionName('Coordinator (4)'), 'Coordinator (5)');
  assert.equal(nextSessionName('Coordinator (12)'), 'Coordinator (13)');
  assert.equal(nextSessionName('Coordinator'), 'Coordinator (2)');
});

test('latestCheckpoint picks newest markdown checkpoint ignoring index.md, and tailSummary reads recent turns', () => {
  const home = tmp('cold-cp-');
  const cpDir = path.join(home, 'session-state', OLD, 'checkpoints');
  fs.mkdirSync(cpDir, { recursive: true });
  const a = path.join(cpDir, '001-early.md');
  const b = path.join(cpDir, '002-latest.md');
  const idx = path.join(cpDir, 'index.md');
  fs.writeFileSync(a, '# early');
  fs.writeFileSync(b, '# latest');
  fs.writeFileSync(idx, '# index');
  fs.utimesSync(a, new Date(NOW - 60_000), new Date(NOW - 60_000));
  fs.utimesSync(b, new Date(NOW - 10_000), new Date(NOW - 10_000));
  fs.utimesSync(idx, new Date(NOW), new Date(NOW));
  assert.equal(latestCheckpoint(home, OLD), b);

  const hist = path.join(home, 'session-state', OLD, 'events.jsonl');
  fs.writeFileSync(hist, [
    JSON.stringify({ type: 'user.message', timestamp: '2026-12-10T01:00:00Z', data: { content: 'Check the build.' } }),
    JSON.stringify({ type: 'assistant.message', timestamp: '2026-12-10T01:00:10Z', data: { content: 'Build is green.' } }),
    JSON.stringify({ type: 'assistant.message', agentId: 'sub-1', timestamp: '2026-12-10T01:00:12Z', data: { content: 'Ignored subagent.' } }),
  ].join('\n') + '\n');
  const tail = tailSummary(hist, 4);
  assert.equal(tail.length, 2);
  assert.equal(tail[0].role, 'user');
  assert.equal(tail[1].text, 'Build is green.');
  fs.rmSync(home, { recursive: true, force: true });
});

test('coldHandoff creates a Succeeds successor with checkpoint + automations, records lineage, and archives predecessor', async () => {
  const home = tmp('cold-run-');
  const cpDir = path.join(home, 'session-state', OLD, 'checkpoints');
  fs.mkdirSync(cpDir, { recursive: true });
  const cp = path.join(cpDir, '010-current.md');
  fs.writeFileSync(cp, '# current state');
  sparseHistory(home, OLD, 520 * MB, `${JSON.stringify({ type: 'assistant.message', timestamp: '2026-12-10T01:00:00Z', data: { content: 'Finished sweeping PRs.' } })}\n`);

  const createdCalls = [];
  const archivedCalls = [];
  const d = {
    ...testDeps(home, { app: fakeApp({ workspaces: [sidebarLane(OLD, 'Ops coordinator (4)')] }) }),
    sql: async (q) => {
      if (q.includes('FROM sessions s')) {
        return [{
          id: OLD, title: 'Ops coordinator (4)', session_type: 'project', mode: 'autopilot',
          model: 'test-model', reasoning_effort: 'high', context_tier: 'long_context', agent: 'ops:ops',
          permission_mode: 'allow-all', auto_approve: 1,
          workspace_id: 'w-old', project_id: 'proj-1', workspace_type: 'branch', branch: 'main', workspace_name: 'Ops coordinator (4)',
        }];
      }
      if (q.includes('FROM session_automations')) {
        return [{ id: 'auto-1', name: '15m loop', prompt: 'Run the 15-minute loop.', interval: 'minutes', every_minutes: 15, cron_expression: null }];
      }
      return [];
    },
  };

  const res = await coldHandoff(d, OLD, {
    why: 'app freeze recovery',
    listed: [row(OLD, { name: 'Ops coordinator (4)', state: 'idle', isRunning: false, branch: 'main' })],
    createSession: async (_d, args) => { createdCalls.push(args); return { ok: true, created: true, session_id: NEXT }; },
    archivePredecessor: async (_d, r, reason, note) => { archivedCalls.push({ id: r.id, reason, note }); return true; },
  });

  assert.equal(res.ok, true);
  assert.equal(res.successor_id, NEXT);
  assert.equal(res.name, 'Ops coordinator (5)');
  assert.equal(res.archived, true);
  assert.equal(createdCalls.length, 1);
  assert.equal(createdCalls[0].project_id, 'proj-1');
  assert.equal(createdCalls[0].workspace_type, 'branch');
  assert.equal(createdCalls[0].branch_name, 'main');
  assert.equal(createdCalls[0].as_user, true);
  assert.equal(createdCalls[0].kickoff.model, 'test-model');
  assert.equal(createdCalls[0].kickoff.agent, 'ops:ops');
  assert.match(createdCalls[0].kickoff.prompt, new RegExp(`^Succeeds: ${OLD}`));
  assert.match(createdCalls[0].kickoff.prompt, /010-current\.md/);
  assert.match(createdCalls[0].kickoff.prompt, /Run the 15-minute loop\./);
  assert.equal(archivedCalls.length, 1);
  assert.equal(archivedCalls[0].reason, 'oversize-handoff');
  assert.equal(readLineage(d)[NEXT]?.predecessor, OLD);
  assert.equal(readSuccessions(d)[NEXT]?.predecessor, OLD);
  fs.rmSync(home, { recursive: true, force: true });
});

async function handoffFromSidebar(t, { permission, autoApprove, workspace = {}, session = {}, row, listed, listing, mode = 'autopilot', address = OLD }) {
  const home = tmp('cold-manual-');
  const db = retirementDb(t);
  db.exec(`
    ALTER TABLE sessions ADD COLUMN mode TEXT;
    ALTER TABLE sessions ADD COLUMN agent TEXT;
    ALTER TABLE sessions ADD COLUMN permission_mode TEXT;
    ALTER TABLE sessions ADD COLUMN auto_approve INTEGER;
    INSERT INTO workspaces (id, session_id, project_id, workspace_type, branch) VALUES ('w-old', '${OLD}', 'proj-1', 'branch', 'main');
  `);
  db.prepare("INSERT INTO sessions (id, session_type, mode, permission_mode, auto_approve) VALUES (?, 'project', ?, ?, ?)").run(OLD, mode, permission, autoApprove);
  const reply = copilotReplies({
    projects: [{ id: 'proj-1', name: 'Project' }],
    workspaces: [{ id: 'w-old', projectId: 'proj-1', ...workspace, session: { sessionId: OLD, ...session } }],
  });
  const app = await startFakeApp(home, { reply: (m) => listing && m.type === 'list_workspaces' ? [{ type: 'workspace_list', ...listing }] : reply(m) });
  t.after(async () => { await app.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const d = { ...deps({ copilotHome: home, state: path.join(home, 'state') }), sql: async (q) => db.prepare(q).all() };

  const archived = [];
  const result = await coldHandoff(d, address, { row, listed, archivePredecessor: async (_d, old) => { archived.push(old.id); return true; } });
  return { result, frames: app.received, archived, d };
}

test('coldHandoff keeps asking for approval when a manual session still has auto-approve set', async (t) => {
  for (const fixture of [
    { permission: 'manual', autoApprove: 1 },
    { permission: null, autoApprove: 1, session: { permissionMode: 'manual' } },
    { permission: null, autoApprove: 1, session: { permissionMode: 'manual' }, row: row(OLD), listed: [row(OLD)] },
    { permission: 'allow-all', autoApprove: 1, address: NEXT, workspace: { sessionAliases: [NEXT] }, row: row(OLD), listed: [row(OLD, { permissionMode: 'manual' })] },
    { permission: 'allow-all', autoApprove: 1, workspace: { permission_mode: 'manual' }, session: { permissionMode: 'allow-all' }, row: row(OLD) },
  ]) {
    const { result, frames } = await handoffFromSidebar(t, fixture);
    assert.equal(result.ok, true, result.error);
    assert.equal(result.successor_id, WORKSPACE_SESSION);
    const workspace = frames.find((m) => m.type === 'create_branch_workspace');
    const session = frames.find((m) => m.type === 'create_session');
    assert.deepEqual([workspace.kickoff_permission_mode, session.permission_mode], ['manual', 'manual'], JSON.stringify(fixture));
    assert.ok(frames.some((m) => m.type === 'list_workspaces'));
  }
});

test('coldHandoff stops before creating a workspace or session if it cannot preserve a restriction', async (t) => {
  for (const fixture of [
    { permission: 'read-only', autoApprove: 0 },
    { permission: 'read-only', autoApprove: 1, session: { permissionMode: 'manual' } },
    { permission: 'allow-all', autoApprove: 1, session: { readOnly: true } },
    { permission: 'allow-all', autoApprove: 1, session: { readOnly: true }, listed: [row(OLD)] },
    { permission: 'allow-all', autoApprove: 1, address: NEXT, workspace: { sessionAliases: [NEXT] }, row: row(OLD), listed: [row(OLD, { readOnly: true })] },
    { permission: 'manual', autoApprove: 0, workspace: { read_only: 1 } },
    { permission: 'allow-all', autoApprove: 1, session: { permission_mode: 'read-only' }, row: row(OLD) },
    { permission: 'manual', autoApprove: 0, mode: 'plan' },
    { permission: 'manual', autoApprove: 0, mode: 'read-only' },
    { permission: 'manual', autoApprove: 0, session: { mode: 'plan' } },
    { permission: 'unknown', autoApprove: 1 },
  ]) {
    const { result, frames, archived, d } = await handoffFromSidebar(t, fixture);
    assert.deepEqual(frames.filter((m) => /^(create_|send_message|archive_)/.test(m.type)).map((m) => m.type), [], JSON.stringify(fixture));
    assert.equal(result.ok, false);
    assert.match(result.error, /cannot preserve/i);
    assert.deepEqual(readLineage(d), {});
    assert.deepEqual(archived, []);
  }
});

test('coldHandoff needs one unambiguous predecessor in a complete live sidebar', async (t) => {
  const lane = { id: 'w-old', session: { sessionId: OLD } };
  for (const listing of [
    { workspaces: [lane, { id: 'w-other', session: { sessionId: OLD, readOnly: true } }] },
    { workspaces: [lane, { id: 'w-other', session: { sessionId: NEXT, aliases: [OLD] } }] },
    { workspaces: [lane], partial: true },
    { workspaces: [] },
  ]) {
    const { result, frames, archived } = await handoffFromSidebar(t, { permission: 'allow-all', autoApprove: 1, listing });
    assert.deepEqual(frames.filter((m) => m.type.startsWith('create_')).map((m) => m.type), []);
    assert.equal(result.ok, false);
    assert.match(result.error, /sidebar/i);
    assert.deepEqual(archived, []);
  }
  const listed = [row(OLD), row(OLD, { readOnly: true })];
  const { result, frames } = await handoffFromSidebar(t, { permission: 'allow-all', autoApprove: 1, listed });
  assert.equal(result.ok, false);
  assert.equal(frames.some((m) => m.type.startsWith('create_')), false);
});

test('coldHandoff does not read permissions from another current session as if it were an alias', async (t) => {
  const fixture = { permission: 'allow-all', autoApprove: 1, address: NEXT, session: { copilotSessionId: OLD } };
  const conflicting = await handoffFromSidebar(t, { ...fixture, workspace: { activeSessionId: NEXT } });
  assert.equal(conflicting.result.ok, false);
  assert.match(conflicting.result.error, /sidebar/i);
  assert.equal(conflicting.frames.some((m) => m.type.startsWith('create_')), false);
  const alias = await handoffFromSidebar(t, { ...fixture, workspace: { activeSessionId: NEXT, sessionAliases: [NEXT] } });
  assert.equal(alias.result.ok, true, alias.result.error);
  assert.equal(alias.result.predecessor_id, OLD);
});

test('coldHandoff grants automatic approval only when the predecessor records it', async (t) => {
  const home = tmp('cold-permissions-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const [record, expected, sidebar] of [
    [{ permission_mode: 'allow-all', auto_approve: 0 }, 'allow-all'],
    [{ permission_mode: 'on' }, 'allow-all'],
    [{ permission_mode: 'off', auto_approve: 1 }, null],
    [{ permission_mode: 'read-only', auto_approve: 1 }, null],
    [{ permission_mode: 'unknown', auto_approve: 1 }, null],
    [{ permission_mode: null, auto_approve: 1 }, 'allow-all'],
    [{ auto_approve: 0 }, 'manual'],
    [{ auto_approve: '0' }, 'manual'],
    [{ auto_approve: 1 }, 'manual', { permissionMode: 'manual' }],
    [{ permission_mode: 'allow-all' }, 'manual', { permission_mode: 'manual' }],
    [{ permission_mode: 'allow-all' }, null, { readOnly: true }],
    [{ auto_approve: 1 }, null, { session: { read_only: 1 } }],
    [{ permission_mode: 'manual' }, null, { permissionMode: 'manual', permission_mode: 'read-only' }],
    [{ permission_mode: 'manual' }, 'manual', { permissionMode: 'allow-all' }],
    [{}, null],
    [null, null],
    [null, null, { permissionMode: 'allow-all' }],
  ]) {
    const frames = [];
    const reply = copilotReplies({ chats: [{ id: OLD, ...sidebar }] });
    const d = {
      ...testDeps(home),
      sql: async (q) => record && q.includes('FROM sessions s') ? [record] : [],
      exchange: async (messages) => { frames.push(...messages); return messages.flatMap((m) => reply(m) ?? []); },
    };
    const result = await coldHandoff(d, OLD, { archive: false });
    assert.ok(frames.some((m) => m.type === 'list_general_chat_sessions'));
    if (!expected) {
      assert.equal(result.ok, false, JSON.stringify({ record, sidebar }));
      assert.match(result.error, /cannot preserve/i);
      assert.equal(frames.some((m) => m.type.startsWith('create_')), false);
      continue;
    }
    assert.equal(result.ok, true, result.error);
    assert.equal(frames.find((m) => m.type === 'create_session').permission_mode, expected, JSON.stringify({ record, sidebar }));
  }
});

test('coldHandoff keeps the predecessor model even when ordinary new sessions would rewrite it', async (t) => {
  const home = tmp('cold-model-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const createConfigFile = path.join(home, 'create.json');
  fs.writeFileSync(createConfigFile, JSON.stringify({ model: 'other-model', blocked_models: ['old-*'], reasoning_effort: 'low' }));
  const reply = copilotReplies({ chats: [{ id: OLD }] });
  for (const model of ['old-model', 'auto', 'claude-sonnet-5.5']) {
    const requests = [];
    const d = {
      ...testDeps(home), createConfigFile,
      sql: async (q) => q.includes('FROM sessions s') ? [{ id: OLD, session_type: 'general_chat', permission_mode: 'manual', model, reasoning_effort: 'high' }] : [],
      exchange: async (frames) => { requests.push(...frames); return frames.flatMap((m) => reply(m) ?? []); },
    };
    await coldHandoff(d, OLD, { listed: [], archive: false });
    const request = requests.find((m) => m.type === 'create_session');
    assert.equal(request.model, model);
    assert.equal(request.reasoning_effort, 'high');
  }
});

test('coldHandoff is idempotent when a live successor already exists, and does not archive if creation fails', async () => {
  const home = tmp('cold-idem-');
  sessionHistory(home, NEXT, `Succeeds: ${OLD}\n\nCarry on.`, { turned: true });
  const other = '88888888-0000-4000-8000-000000000008';
  const d = { ...testDeps(home, { app: fakeApp({ chats: [{ id: OLD }, { id: other }] }) }), sql: async (q) => q.includes('FROM sessions s') ? [{ permission_mode: 'manual' }] : [] };
  let createCalled = false;
  const skip = await coldHandoff(d, OLD, {
    listed: [row(OLD, { state: 'idle' }), row(NEXT, { name: 'Ops coordinator (5)', ...working })],
    createSession: async () => { createCalled = true; return { ok: true, session_id: 'other' }; },
  });
  assert.equal(skip.ok, true);
  assert.equal(skip.alreadyHandedOff, true);
  assert.equal(skip.successor_id, NEXT);
  assert.equal(createCalled, false);

  let archived = false;
  const fail = await coldHandoff(d, other, {
    listed: [row(other, { state: 'idle' })],
    createSession: async () => ({ ok: false, error: 'socket closed' }),
    archivePredecessor: async () => { archived = true; return true; },
  });
  assert.equal(fail.ok, false);
  assert.equal(fail.error, 'socket closed');
  assert.equal(archived, false);
  fs.rmSync(home, { recursive: true, force: true });
});

test('cold hand-off rechecks schedules on socket open before creation and before kickoff', async t => {
  t.after(() => { delete process.env.DESK_DRAINS_DIR; });
  for (const boundary of ['create_session', 'send_message']) {
    const home = tmp('cold-late-');
    process.env.DESK_DRAINS_DIR = home;
    const reply = copilotReplies({ chats: [{ id: OLD, permissionMode: 'manual' }] });
    const sent = [];
    const d = testDeps(home);
    d.sql = async q => q.includes('FROM sessions s') ? [{ id: OLD, session_type: 'general_chat', permission_mode: 'manual', auto_approve: 1 }] : [];
    d.exchange = async (frames, options) => {
      const [frame] = frames;
      if (frame.type === boundary) writeJson(path.join(home, 'schedules.json'), {
        schedules: [{ name: 'Just added', session: OLD, everyMinutes: 30, prompt: 'Check' }],
      });
      if (options.beforeSend && !await options.beforeSend()) return [];
      sent.push(...frames);
      return frames.flatMap(m => reply(m) ?? []);
    };
    d.exchange.supportsBeforeSend = true;
    const result = await coldHandoff(d, OLD, { listed: [row(OLD, { kind: 'chat' })] });
    assert.equal(sent.some(m => m.type === boundary), false, boundary);
    assert.equal(result.ok, false);
    assert.match(result.error, /Just added/);
    if (boundary === 'send_message') {
      assert.equal(sent.find(m => m.type === 'create_session').permission_mode, 'manual');
      assert.match(result.error, new RegExp(CHAT_SESSION));
    }
    assert.deepEqual(readLineage(d), {});
    assert.equal(sent.some(m => m.type.startsWith('archive_')), false);
  }
});

test('a schedule added as the archive socket opens is reported even after a successful kickoff', async t => {
  const home = tmp('cold-late-archive-');
  process.env.DESK_DRAINS_DIR = home;
  t.after(() => { delete process.env.DESK_DRAINS_DIR; });
  const app = fakeApp({ workspaces: [sidebarLane(OLD, 'Builds')] });
  const d = testDeps(home);
  d.sql = async q => q.includes('FROM sessions s') ? [{ id: OLD, permission_mode: 'manual', project_id: 'project' }] : [];
  d.exchange = async (frames, options) => {
    if (frames[0].type === 'archive_workspace') writeJson(path.join(home, 'schedules.json'), {
      schedules: [{ name: 'At archive', session: OLD, everyMinutes: 30, prompt: 'Check' }],
    });
    return await options.beforeSend() ? app.exchange(frames) : [];
  };
  d.exchange.supportsBeforeSend = true;
  const result = await coldHandoff(d, OLD, { listed: [row(OLD)], createSession: async () => ({ ok: true, session_id: NEXT }) });
  assert.equal(result.successor_id, NEXT);
  assert.equal(result.archived, false);
  assert.match(result.note, /At archive/);
  assert.deepEqual(app.archived, []);
});

test('a remote stop with unverified activity sends only one successful schedule notice', async t => {
  const home = tmp('cold-owner-stop-');
  process.env.DESK_DRAINS_DIR = home;
  t.after(() => { delete process.env.DESK_DRAINS_DIR; });
  const db = retirementDb(t);
  db.prepare('INSERT INTO sessions (id, updated_at) VALUES (?, ?)').run(OLD, new Date(NOW).toISOString());
  const tail = ['user.message', 'assistant.turn_start', 'abort'].map(type => JSON.stringify({
    type, data: type === 'abort' ? { reason: 'remote_command' } : {}, timestamp: new Date(NOW - 1000).toISOString(),
  }));
  sparseHistory(home, OLD, MAX_HISTORY_BYTES + 1, `\n${tail.join('\n')}\n`);
  writeJson(path.join(home, 'schedules.json'), { schedules: [{ name: 'Builds', session: OLD, everyMinutes: 30, prompt: 'Check' }] });
  const notices = [];
  const app = fakeApp();
  const d = {
    ...testDeps(home, { app }), sql: async q => db.prepare(q).all(),
    tell: async text => { notices.push(text); return { ok: notices.length > 1 }; },
    handoff: t.mock.fn(),
  };
  for (let pass = 0; pass < 3; pass++) {
    const result = await watchRetire(d, { apply: true, autoHandoff: true });
    assert.deepEqual(result.errors, []);
    assert.ok(result.size.some(a => a.reason === 'desk-schedules'));
  }
  assert.equal(notices.length, 2, 'retry the failed notice but not the successful one');
  assert.match(notices[1], /check its activity.*\nBefore handing off: .*Builds/);
  assert.equal(d.handoff.mock.callCount(), 0);
  assert.deepEqual([app.sent, app.archived], [[], []]);
});

test('a scheduled stopped giant tells the owner once and retries failed notices', async t => {
  const home = tmp('cold-owner-');
  process.env.DESK_DRAINS_DIR = home;
  t.after(() => { delete process.env.DESK_DRAINS_DIR; });
  sparseHistory(home, OLD, MAX_HISTORY_BYTES + 1);
  writeJson(path.join(home, 'schedules.json'), { schedules: [{ name: 'Builds', session: OLD, everyMinutes: 30, prompt: 'Check' }] });
  const notices = [];
  const d = { ...testDeps(home), tell: async text => { notices.push(text); return { ok: notices.length > 1 }; } };
  const handoff = t.mock.fn();
  const watch = () => noticeOversizedSessions([row(OLD)], d, { autoHandoff: true, handoff });
  await noticeOversizedSessions([row(OLD, working)], d);
  await watch();
  await watch();
  await watch();
  assert.equal(notices.length, 2);
  assert.match(notices[1], /Builds.*--dry-run/);
  assert.equal(handoff.mock.callCount(), 0);
  writeJson(path.join(home, 'schedules.json'), { schedules: [] });
  await watch();
  assert.equal(handoff.mock.callCount(), 1, 'owner notification does not permanently block a hand-off after repair');
});

test('Desk schedules are named before cold creation, size-watch hand-off or an over-cap resume callback', async (t) => {
  const home = tmp('cold-schedules-');
  process.env.DESK_DRAINS_DIR = home;
  t.after(() => { delete process.env.DESK_DRAINS_DIR; });
  const scheduled = { name: 'Builds', session: OLD, prompt: 'Private text', everyMinutes: 30 };
  writeJson(path.join(home, 'schedules.d', 'builds.json'), { schedules: [scheduled] });
  sparseHistory(home, OLD, MAX_HISTORY_BYTES + 1);
  const app = fakeApp({ workspaces: [sidebarLane(OLD, 'Builds')] });
  const d = testDeps(home, { app });
  const listed = [row(OLD)];
  const create = t.mock.fn();
  const result = await coldHandoff(d, OLD, { listed, archive: false, createSession: create });
  assert.equal(result.ok, false);
  assert.match(result.error, /Builds.*schedules\.d\/builds\.json/);
  assert.equal(result.successor_id, undefined);
  const watch = await noticeOversizedSessions(listed, d, { autoHandoff: true, handoff: create });
  assert.match(watch.actions.find(a => a.reason === 'desk-schedules').why, /Builds/);
  const [resumed] = await resume(d, { targets: [{ id: OLD, known: true, oversize: MAX_HISTORY_BYTES + 1 }], startedAt: NOW, restartedAt: NOW, handoff: create });
  assert.match(resumed.outcome, /NOT RESUMED.*Builds/);
  assert.equal(create.mock.callCount(), 0);
  assert.deepEqual([app.archived, app.sent], [[], []]);
  assert.deepEqual(readLineage(d), {});
  const ask = await noticeOversizedSessions([row(OLD, working)], d);
  assert.equal(ask.nudged, 1, 'a running session still gets its checkpoint reminder');
  assert.match(app.sent[0].text, /checkpoint.*\nBefore handing off: .*Builds/);
  assert.doesNotMatch(app.sent[0].text, /Private text|--leave-schedules/);
});

test('size-watch proactively nudges running sessions past 300 MB once, and autoHandoff hands off stopped giants without idle-archiving when archive=false', async () => {
  const home = tmp('size-soft-');
  sparseHistory(home, SOFT, SOFT_ROTATE_BYTES + 20 * MB);
  sparseHistory(home, OLD, 520 * MB);
  const sent = [];
  const archived = [];
  const handed = [];
  const d = {
    ...testDeps(home, { app: fakeApp() }),
    memory: () => CALM,
    tell: async () => ({ ok: true, error: null }),
    send: async (id, text) => { sent.push({ id, text }); return { ok: true, error: null }; },
    archive: async (r, reason) => { archived.push({ id: r.id, reason }); return true; },
  };
  const rows = [
    row(SOFT, { name: 'Growing runner', ...working }),
    row(OLD, { name: 'Stopped giant', state: 'idle', isRunning: false }),
  ];

  const first = await noticeOversizedSessions(rows, d, {
    apply: true,
    archive: false,
    autoHandoff: true,
    handoff: async (r, bytes) => { handed.push({ id: r.id, bytes }); return { ok: true, successor_id: NEXT, name: 'Stopped giant (2)', archived: true }; },
  });
  assert.equal(first.nudged, 1);
  assert.equal(first.handedOff, 1);
  assert.equal(first.archived, 0);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, SOFT);
  assert.match(sent[0].text, /approaching the 500 MB resume cap/);
  assert.deepEqual(handed, [{ id: OLD, bytes: 520 * MB }]);
  assert.deepEqual(archived, []);
  assert.equal(readOversize(d)[OLD].successorId, NEXT);

  // Second pass: neither the soft-nudged session nor the already-handed-off giant is triggered again.
  const second = await noticeOversizedSessions(rows, d, {
    apply: true,
    archive: false,
    autoHandoff: true,
    handoff: async (r) => { handed.push({ id: r.id }); return { ok: true, successor_id: 'dup' }; },
  });
  assert.equal(second.nudged, 0);
  assert.equal(second.handedOff, 0);
  assert.equal(sent.length, 1);
  assert.equal(handed.length, 1);
  fs.rmSync(home, { recursive: true, force: true });
});

test('watchRetire without retire runs the size watch alone without a session list', async (t) => {
  const home = tmp('retire-size-only-');
  sparseHistory(home, SOFT, SOFT_ROTATE_BYTES + 10 * MB);
  const sent = [];
  const db = retirementDb(t);
  db.prepare('INSERT INTO sessions (id, is_running, updated_at) VALUES (?, 1, ?)').run(SOFT, new Date(NOW).toISOString());
  const frames = [];
  const d = {
    ...testDeps(home),
    sql: async (q) => db.prepare(q).all(),
    exchange: async (messages) => { frames.push(...messages); return messages.flatMap((m) => activityReply(m, { is_running: true })); },
    send: async (id, text) => { sent.push({ id, text }); return { ok: true }; },
  };
  const r = await watchRetire(d, { apply: true, autoHandoff: true });
  assert.deepEqual(r.retire, []);
  assert.deepEqual(Object.keys(r).sort(), ['errors', 'retire', 'size']);
  assert.ok(r.size.some((a) => a.what === 'soft-ask' && a.id === SOFT && a.done === true));
  assert.deepEqual(sent.map((m) => m.id), [SOFT]);
  assert.deepEqual(frames.filter((m) => m.type.startsWith('list_')), []);
  fs.rmSync(home, { recursive: true, force: true });
});

test('resume() hands off over-cap targets when handoff callback is supplied, and records failure when it fails', async () => {
  const home = tmp('resume-ho-');
  const state = path.join(home, 'state');
  const app = await startFakeApp(home, { turns: true });
  try {
    const held = [];
    const d = {
      ...testDeps(home),
      state,
      sleep: async () => {},
      heldBack: (list) => held.push(...list),
    };
    const targets = pickTargets({
      before: [{ id: OLD, state: 'busy', why: 'mid-turn' }],
      after: [{ id: OLD, title: 'Giant (4)', state: 'idle', oversize: MAX_HISTORY_BYTES + 4 * MB, why: 'its history is 504 MB, over the 500 MB resume cap' }],
    });
    const log = [];
    const okRes = await resume(d, {
      targets,
      startedAt: NOW - 1000,
      restartedAt: NOW,
      why: 'freeze',
      log: (l) => log.push(l),
      handoff: async (tg) => ({ ok: true, successor_id: NEXT, name: 'Giant (5)' }),
    });
    assert.equal(okRes.length, 1);
    assert.equal(okRes[0].outcome, 'handed off');
    assert.equal(okRes[0].successor_id, NEXT);
    assert.deepEqual(held, []);
    assert.ok(log.some((l) => /handed off to 66666666 "Giant \(5\)"/.test(l)));

    const failLog = [];
    const failRes = await resume(d, {
      targets,
      startedAt: NOW - 1000,
      restartedAt: NOW,
      why: 'freeze',
      log: (l) => failLog.push(l),
      handoff: async () => ({ ok: false, error: 'create failed' }),
    });
    assert.equal(failRes.length, 1);
    assert.match(failRes[0].outcome, /^NOT RESUMED \(over cap; hand-off failed: create failed\)$/);
    assert.equal(held.length, 1);
    assert.equal(held[0].id, OLD);
  } finally {
    await app.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('coldHandoffPrompt formats Succeeds line, checkpoint, tail, and automations', () => {
  const text = coldHandoffPrompt({
    id: OLD,
    name: 'Worker (1)',
    nextName: 'Worker (2)',
    bytes: 512 * MB,
    where: 'branch main',
    checkpointPath: '/tmp/cp.md',
    recent: [{ at: '2026-12-10T00:00:00Z', role: 'assistant', text: 'Done.' }],
    automations: [{ name: 'Loop', prompt: 'Sweep open tasks.', interval: 'minutes', everyMinutes: 15, cronExpression: null }],
    why: 'freeze',
  });
  assert.match(text, new RegExp(`^Succeeds: ${OLD}\n`));
  assert.match(text, /\/tmp\/cp\.md/);
  assert.match(text, /every 15 minutes/);
  assert.match(text, /Sweep open tasks\./);
});

const THIRD = '99999999-0000-4000-8000-000000000009';
const sidebarLane = (sessionId, name) => ({
  id: `w-${sessionId.slice(0, 4)}`, name, branch: 'main', workspaceType: 'worktree', checkoutBindings: [{ repoFullName: 'example/project' }],
  session: { sessionId, isRunning: false, updatedAt: new Date(NOW - 60_000).toISOString(), executionLocation: 'local' },
});

test('archiveRow still refuses an oversize drain target when no verified live successor exists', async () => {
  const home = tmp('drain-nosucc-');
  const drainsDir = tmp('drains-cfg-');
  fs.writeFileSync(path.join(drainsDir, 'config.json'), JSON.stringify({ drains: [{ repo: 'example/project', session: OLD }] }));
  sparseHistory(home, OLD, 540 * MB);
  const workspaces = [sidebarLane(OLD, 'Drain (1)')];
  const app = fakeApp({ workspaces });
  const d = { ...testDeps(home, { app }), drainTargets: () => drainTargets(drainsDir) };

  // No successor at all: refused for both oversize-idle and oversize-handoff.
  assert.equal(await archiveRow(d, row(OLD, { name: 'Drain (1)' }), 'oversize-idle', 'big'), false);
  assert.equal(await archiveRow(d, row(OLD, { name: 'Drain (1)' }), 'oversize-handoff', 'big'), false);
  assert.deepEqual(app.archived, []);

  // Recorded successor in lineage/successions, but NOT listed in the sidebar (archived/gone): still refused.
  writeJson(statePath(d, 'lineage'), { sessions: { [NEXT]: { predecessor: OLD, at: new Date(NOW).toISOString() } } });
  writeJson(statePath(d, 'successions'), { sessions: { [NEXT]: { predecessor: OLD, marker: 'structured', offset: 0, at: new Date(NOW).toISOString() } } });
  assert.equal(await archiveRow(d, row(OLD, { name: 'Drain (1)' }), 'oversize-handoff', 'big'), false);
  assert.deepEqual(app.archived, []);
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(drainsDir, { recursive: true, force: true });
});

test('coldHandoff with real archiveRow archives an oversize drain target once its live successor exists, while protecting the successor', async () => {
  const home = tmp('drain-cold-');
  const drainsDir = tmp('drains-cfg-');
  fs.writeFileSync(path.join(drainsDir, 'config.json'), JSON.stringify({ drains: [{ repo: 'example/project', session: OLD }] }));
  sparseHistory(home, OLD, 540 * MB);
  const workspaces = [sidebarLane(OLD, 'Drain (1)')];
  const app = fakeApp({ workspaces });
  const d = {
    ...testDeps(home, { app }), drainTargets: () => drainTargets(drainsDir),
    sql: async (q) => q.includes('FROM sessions s') ? [{ permission_mode: 'manual' }] : [],
  };

  const res = await coldHandoff(d, OLD, {
    row: row(OLD, { name: 'Drain (1)' }),
    why: 'the size watch',
    listed: [row(OLD, { name: 'Drain (1)' })],
    createSession: async () => {
      workspaces.push(sidebarLane(NEXT, 'Drain (2)'));
      return { ok: true, created: true, session_id: NEXT };
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.successor_id, NEXT);
  assert.equal(res.archived, true, 'predecessor drain target is archived once successor is live');
  assert.deepEqual(app.archived, ['w-5555']);

  // The new live successor is now the active end of the drain chain and must be protected from archiving.
  workspaces.splice(0, 1);
  sparseHistory(home, NEXT, 540 * MB);
  assert.equal(await archiveRow(d, row(NEXT, { name: 'Drain (2)' }), 'oversize-idle', 'big'), false);
  assert.deepEqual(app.archived, ['w-5555']);
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(drainsDir, { recursive: true, force: true });
});

test('noticeOversizedSessions with autoHandoff finishes retiring an already-handed-off oversize drain target once its successor has taken its first turn', async () => {
  const home = tmp('drain-heal-');
  const drainsDir = tmp('drains-cfg-');
  fs.writeFileSync(path.join(drainsDir, 'config.json'), JSON.stringify({ drains: [{ repo: 'example/project', session: OLD }] }));
  sparseHistory(home, OLD, 600 * MB);
  const workspaces = [sidebarLane(OLD, 'Drain (1)'), sidebarLane(NEXT, 'Drain (2)')];
  const app = fakeApp({ workspaces });
  const d = { ...testDeps(home, { app }), memory: () => CALM, drainTargets: () => drainTargets(drainsDir) };
  writeJson(statePath(d, 'oversize'), { sessions: { [OLD]: { bytes: 600 * MB, name: 'Drain (1)', handedOffAt: new Date(NOW - 3600_000).toISOString(), successorId: NEXT, to: 'handoff' } } });
  writeJson(statePath(d, 'lineage'), { sessions: { [NEXT]: { predecessor: OLD, at: new Date(NOW - 3600_000).toISOString() } } });
  writeJson(statePath(d, 'successions'), { sessions: { [NEXT]: { predecessor: OLD, marker: 'structured', offset: 0, at: new Date(NOW - 3600_000).toISOString() } } });

  const listed = [row(OLD, { name: 'Drain (1)' }), row(NEXT, { name: 'Drain (2)' })];
  sessionHistory(home, NEXT, `Succeeds: ${OLD}\n\nCarry on.`);
  assert.equal((await noticeOversizedSessions(listed, d, { apply: true, autoHandoff: true })).archived, 0, 'listed, but no turn yet');
  assert.deepEqual(app.archived, []);
  sessionHistory(home, NEXT, `Succeeds: ${OLD}\n\nCarry on.`, { turned: true });
  const out = await noticeOversizedSessions(listed, d, { apply: true, autoHandoff: true });
  assert.equal(out.archived, 1);
  assert.deepEqual(app.archived, ['w-5555']);
  assert.ok(readOversize(d)[OLD].archivedAt);
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(drainsDir, { recursive: true, force: true });
});

test('multi-hop drain chain (A -> B -> C): archiveRow retires oversize A and B while protecting active end C', async () => {
  const home = tmp('drain-chain-');
  const drainsDir = tmp('drains-cfg-');
  fs.writeFileSync(path.join(drainsDir, 'config.json'), JSON.stringify({ drains: [{ repo: 'example/project', session: OLD }] }));
  sparseHistory(home, OLD, 520 * MB);
  sparseHistory(home, NEXT, 530 * MB);
  sparseHistory(home, THIRD, 540 * MB);
  const workspaces = [sidebarLane(OLD, 'Drain (1)'), sidebarLane(NEXT, 'Drain (2)'), sidebarLane(THIRD, 'Drain (3)')];
  const app = fakeApp({ workspaces });
  const d = { ...testDeps(home, { app }), drainTargets: () => drainTargets(drainsDir) };
  writeJson(statePath(d, 'lineage'), {
    sessions: {
      [NEXT]: { predecessor: OLD, at: new Date(NOW - 7200_000).toISOString() },
      [THIRD]: { predecessor: NEXT, at: new Date(NOW - 3600_000).toISOString() },
    },
  });
  writeJson(statePath(d, 'successions'), {
    sessions: {
      [NEXT]: { predecessor: OLD, marker: 'structured', offset: 0, at: new Date(NOW - 7200_000).toISOString() },
      [THIRD]: { predecessor: NEXT, marker: 'structured', offset: 0, at: new Date(NOW - 3600_000).toISOString() },
    },
  });

  assert.equal(await archiveRow(d, row(OLD, { name: 'Drain (1)' }), 'oversize-handoff', 'to C'), true);
  assert.equal(await archiveRow(d, row(NEXT, { name: 'Drain (2)' }), 'oversize-handoff', 'to C'), true);
  assert.equal(await archiveRow(d, row(THIRD, { name: 'Drain (3)' }), 'oversize-idle', 'active end'), false);
  assert.deepEqual(app.archived, ['w-5555', 'w-6666']);
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(drainsDir, { recursive: true, force: true });
});
