// The agent operations over the app's socket: reading sessions, sending, creating, answering, archiving, automations and
// workflows. Ported from the rules the app-sessions tools kept, against a pretend app (test/fake-app.mjs, test/fake-copilot.mjs).
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deps, parseProcessTable } from '../src/index.mjs';
import { approveStalePlans } from '../src/plan-backstop.mjs';
import { AGENT_LABEL, answer, archiveSession, automation, automationOf, create, deliver, findSession, messages, plan, readMessages, RELAYED_LABEL, runOperation, runWorkflow, send, session, sessions, show, workflows } from '../src/operate.mjs';
import { slowSendNotice } from '../src/sender.mjs';
import { toolArgs } from '../src/agent-cli.mjs';
import { formatForApp } from '../src/format.mjs';
import { agentLabel } from '../src/sender.mjs';
import { farCommand as far, refusal } from '../src/far.mjs';
import { writePending } from '../src/store.mjs';
import { startFakeApp } from './fake-app.mjs';
import { CHAT_SESSION, WORKSPACE_SESSION, copilotReplies } from './fake-copilot.mjs';
import { writeHistory } from './fake-sidebar.mjs';
import { retirementDb } from './fake-retire.mjs';
import { blockCloud, clearCloud, place, renderPlace } from '../src/place.mjs';

const WORKING = 'a1000000-0000-4000-8000-000000000001';
const WAITING = 'a2000000-0000-4000-8000-000000000002';
const IDLE = 'a3000000-0000-4000-8000-000000000003';
const PLANNING = 'a5000000-0000-4000-8000-000000000005';
const OLD = 'b0000000-0000-4000-8000-000000000001';
const NEWER = 'b0000000-0000-4000-8000-000000000002';

const at = (msAgo) => Date.now() - msAgo;
// A process start fixed once, as the process table reports it on every read.
const BORN = Date.now();
const born = (msAgo) => BORN - msAgo;
const lane = (id, sessionId, over = {}) => ({
  id, name: `Lane ${id}`, branch: 'lane-branch', workspaceType: 'worktree', checkoutBindings: [{ repoFullName: 'example/project' }],
  session: { sessionId, isRunning: false, updatedAt: new Date(at(60_000)).toISOString(), executionLocation: 'local' }, ...over,
});

// A home with the sidebar and histories above, and deps that talk to the pretend app over its real socket.
async function withCopilot({ workspaces = [], chats = [], projects = [], refuse = [], reply = null } = {}, fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-ops-'));
  const home = path.join(root, 'app');
  const state = path.join(root, 'state');
  const base = copilotReplies({ workspaces, chats, projects, refuse });
  const app = await startFakeApp(home, { reply: (m) => (reply?.(m) ?? base(m)) });
  const d = { ...deps({ copilotHome: home, state }), createConfigFile: path.join(root, 'create.json'), sendWaitMs: 1500 };
  try { return await fn({ d, app, home, state, root }); } finally {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const sidebar = () => [
  lane('w-idle', IDLE, { coordinatingCreatorSessionId: WORKING, projectName: 'Project', projectId: 'p1', displayPath: '/work/idle' }),
  lane('w-work', WORKING, { session: { sessionId: WORKING, isRunning: true, updatedAt: new Date(at(1000)).toISOString(), executionLocation: 'local' } }),
  lane('w-wait', WAITING),
  lane('w-plan', PLANNING),
];

function cloudWorkers(t, d, file) {
  const db = retirementDb(t, file);
  db.exec(`
    CREATE TABLE projects (id TEXT, github_owner TEXT, github_repo TEXT);
    INSERT INTO projects VALUES ('p', 'example', 'project'), ('other', 'other', 'project');
    CREATE TABLE remote_environments (id TEXT, kind_json TEXT);
    INSERT INTO remote_environments VALUES ('cloud', '{"envKind":"managed-sandbox"}'), ('remote', '{"envKind":"ssh"}');
    INSERT INTO sessions (id, execution_location) VALUES ('coord', 'local'), ('local-only', 'local'), ('other-coord', 'local'),
      ('${IDLE}', '{"kind":"remote","host_id":"cloud"}'), ('${WORKING}', '{"kind":"remote","host_id":"cloud"}'),
      ('${WAITING}', 'local'), ('${PLANNING}', '{"kind":"remote","host_id":"remote"}'),
      ('archived', '{"kind":"remote","host_id":"cloud"}'), ('elsewhere', '{"kind":"remote","host_id":"cloud"}');
    INSERT INTO workspaces (id, session_id, project_id, name, creator_session_id, branch) VALUES
      ('idle', '${IDLE}', 'p', 'Finished', 'coord', 'test-branch'), ('busy', '${WORKING}', 'p', 'Active', 'coord', 'active-branch'),
      ('local', '${WAITING}', 'p', 'Local', 'local-only', 'local-branch'), ('remote', '${PLANNING}', 'p', 'SSH', 'local-only', 'remote-branch'),
      ('old', 'archived', 'p', 'Archived', 'local-only', 'old-branch'), ('else', 'elsewhere', 'other', 'Other', 'other-coord', 'else-branch');
    UPDATE workspaces SET coordinating_creator_session_id=creator_session_id;
    UPDATE workspaces SET archived_at='2000-01-01' WHERE id='old';`);
  d.sql = async (query) => db.prepare(query).all();
  return db;
}

test('the manual spent command warns before a coordinator asks for placement, and status sends nothing', { skip: !fs.existsSync('/usr/bin/sqlite3') }, async (t) => {
  await withCopilot({}, async ({ d, app, root, home }) => {
    cloudWorkers(t, d, path.join(home, 'data.db'));
    const run = (...args) => promisify(execFile)(process.execPath, [path.resolve(import.meta.dirname, '../bin/shepherd.mjs'), 'place', ...args,
      '--copilot-home', home, '--json'], { env: { ...process.env, HOME: root } });
    const block = await run('cloud-blocked', '--owner', 'example', '--spent');
    assert.match(JSON.parse(block.stdout).note, /finished cloud session/);
    const sent = () => app.received.filter((m) => m.type === 'send_message').map((m) => m.session_id);
    assert.deepEqual(sent(), ['coord']);
    await run('cloud-status');
    await run('cloud-blocked', '--owner', 'example');
    assert.deepEqual(sent(), ['coord']);
  });
});

test('a spent closing warns each affected coordinator once before follow-up and skips delivery only to idle cloud workers', async (t) => {
  const workspaces = sidebar().map((w) => w.id === 'w-wait' ? w : { ...w, hostId: w.id === 'w-plan' ? 'remote' : 'cloud' });
  await withCopilot({ workspaces }, async ({ d, app }) => {
    cloudWorkers(t, d);
    blockCloud(d, { owner: 'example', spent: true });
    const ask = () => place(d, { repo: 'example/project' }, {});
    const r = await ask();
    assert.match(renderPlace(r), /finished cloud session.*costs money.*local worker.*same branch/);
    await ask();
    const sent = () => app.received.filter((frame) => frame.type === 'send_message');
    assert.deepEqual(sent().map((m) => m.session_id), ['coord']);
    const notice = sent()[0].prompt;
    assert.ok(notice.includes(new Date(r.cloud.until).toISOString()));
    assert.match(notice, /finished cloud session.*costs money.*local worker.*same branch/);
    assert.match(notice, /finish and push/);
    assert.ok(notice.includes('Finished') && notice.includes('Active'));
    assert.doesNotMatch(notice, /Archived|Local|Other|SSH/);
    const follow = (session_id) => send(d, { session_id, message: 'private follow-up' });
    const idle = await follow(IDLE);
    assert.deepEqual([idle.ok, idle.delivery_state], [false, 'not_sent']);
    assert.match(idle.error, /local worker.*lane-branch/);
    assert.equal(sent().length, 1, 'the follow-up was not delivered or forwarded');
    for (const id of [WORKING, WAITING, PLANNING]) assert.equal((await follow(id)).ok, true);
    assert.deepEqual(sent().map((m) => m.session_id), ['coord', WORKING, WAITING, PLANNING]);
    blockCloud(d, { owner: 'example', minutes: 50000 });
    assert.equal((await follow(IDLE)).delivery_state, 'not_sent', 'extending the deadline did not replenish compute');
    clearCloud(d, { owner: 'example' });
    assert.equal((await follow(IDLE)).ok, true);
    blockCloud(d, { owner: 'example', minutes: 50000 });
    blockCloud(d, { owner: 'example', spent: true });
    await ask();
    assert.equal(sent().filter((m) => m.session_id === 'coord').length, 2, 'the new closing gets its own notice');
    assert.equal((await follow(IDLE)).delivery_state, 'not_sent');
  });
});

test('a spent refusal warns without a manual block and an unconfirmed notice is not sent again', async (t) => {
  await withCopilot({ refuse: ['coord'] }, async ({ d, app }) => {
    cloudWorkers(t, d);
    const starts = () => [{ call: 'one', at: d.now(), owner: 'example', done: { at: d.now(), failed: true, text: 'usage budget reached' } }];
    const first = await place(d, { repo: 'example/project' }, { starts });
    assert.match(renderPlace(first), /could not confirm.*coordinator/);
    await place(d, { repo: 'example/project' }, { starts });
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
  });
});

test('spent notices follow coordinator handoffs and workspace IDs, skipping detached workers and cloud coordinators', async (t) => {
  await withCopilot({}, async ({ d, app, state }) => {
    const db = cloudWorkers(t, d);
    const exchange = d.exchange;
    delete d.sendWaitMs;
    d.exchange = (frames, opts) => opts.waitMs < 30000 ? [] : exchange(frames, opts);
    db.exec(`
      INSERT INTO workspaces (id, session_id, host_id) VALUES ('coord-ws', 'coord', 'local'), ('hidden-cloud', 'other-coord', 'cloud');
      UPDATE workspaces SET coordinating_creator_session_id='coord-ws' WHERE id='idle';
      UPDATE workspaces SET coordinating_creator_session_id='prior' WHERE id='busy';
      UPDATE workspaces SET coordinating_creator_session_id=NULL WHERE id='old';
      UPDATE workspaces SET archived_at=NULL WHERE id='old'`);
    blockCloud(d, { spent: true });
    fs.writeFileSync(path.join(state, 'lineage.json'), JSON.stringify({ sessions: { coord: { predecessor: 'prior', marker: 'structured' } } }));
    await place(d, {}, {});
    const notices = app.received.filter((m) => m.type === 'send_message');
    assert.deepEqual(notices.map((m) => m.session_id), ['coord']);
    assert.ok(notices[0].prompt.includes('Finished') && notices[0].prompt.includes('Active'));
    assert.doesNotMatch(notices[0].prompt, /Archived|Other/);
  });
});

test('when the database is unavailable, remote evidence on either sidebar level prevents an unverified wake', async () => {
  const workspaces = [lane('a', IDLE, { executionLocation: 'remote' }),
    lane('b', PLANNING, { session: { sessionId: PLANNING, hostId: 'far' } }), lane('c', WAITING)];
  await withCopilot({ workspaces }, async ({ d, app }) => {
    blockCloud(d, { spent: true });
    d.sql = async () => { throw new Error('private details'); };
    for (const id of [IDLE, PLANNING]) {
      const result = await send(d, { session_id: id, message: 'Follow up' });
      assert.equal(result.delivery_state, 'not_sent');
      assert.doesNotMatch(result.error, /private details/);
    }
    assert.equal((await send(d, { session_id: WAITING, message: 'Follow up' })).ok, true);
    assert.deepEqual(app.received.filter((m) => m.type === 'send_message').map((m) => m.session_id), [WAITING]);
  });
});

test('an idle cloud worker cannot send a follow-up through a handoff or receive one through an alias', async (t) => {
  const workspaces = [lane('idle', IDLE, { executionLocation: 'remote' }), lane('local', WAITING)];
  await withCopilot({ workspaces }, async ({ d, app, state }) => {
    cloudWorkers(t, d);
    blockCloud(d, { spent: true });
    for (const [from, to] of [[IDLE, WAITING], [WAITING, IDLE]]) {
      fs.writeFileSync(path.join(state, 'lineage.json'), JSON.stringify({ sessions: { [to]: { predecessor: from, marker: 'structured' } } }));
      const r = await send(d, { session_id: from, message: 'Follow up' });
      assert.equal(r.delivery_state, 'not_sent');
      assert.doesNotMatch(JSON.stringify(r), /delivered to its successor/);
    }
    assert.equal(app.received.some((m) => m.type === 'send_message'), false);
  });
});

test('a longer ordinary refusal cannot mask a spent refusal in the last hour of the month', async (t) => {
  const workspaces = [lane('idle', IDLE, { hostId: 'cloud' })];
  await withCopilot({ workspaces }, async ({ d, app }) => {
    cloudWorkers(t, d);
    d.now = () => Date.parse('2026-12-31T23:30:00Z');
    const starts = () => ['403 Forbidden', 'usage budget reached'].map((text) => ({
      call: text, at: d.now(), owner: 'example', done: { at: d.now(), failed: true, text },
    }));
    await place(d, {}, { starts });
    const r = await send(d, { session_id: IDLE, message: 'Follow up' });
    assert.equal(r.delivery_state, 'not_sent');
    assert.deepEqual(app.received.filter((m) => m.type === 'send_message').map((m) => m.session_id), ['coord']);
  });
});

test('opening a cold session is never held for memory: the window shows it', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, app }) => {
    const shown = await show(d, IDLE);
    assert.notEqual(shown.held, true);
    assert.equal(app.received.some(frame => frame.type === 'handle_deep_link'), true);
  });
});

function histories(d, home) {
  writeHistory(home, IDLE, [{ type: 'user.message', data: { content: 'Carry on.' }, at: at(120_000) }, { type: 'assistant.message', data: { content: 'Done.' }, at: at(110_000) }, { type: 'assistant.turn_end', data: {}, at: at(100_000) }]);
  writeHistory(home, WORKING, [{ type: 'user.message', data: { content: 'Work.' }, at: at(30_000) }, { type: 'assistant.turn_start', data: {}, at: at(20_000) }]);
  writeHistory(home, WAITING, [
    { type: 'user.message', data: { content: 'Ask me.' }, at: at(90_000) },
    { type: 'assistant.message', data: { toolRequests: [{ name: 'ask_user' }] }, at: at(80_000) },
    { type: 'tool.execution_start', data: { toolCallId: 'c1', toolName: 'ask_user' }, at: at(70_000) },
  ]);
  writeHistory(home, PLANNING, [
    { type: 'user.message', data: { content: 'Plan it.' }, at: at(90_000) },
    { type: 'tool.execution_start', data: { toolCallId: 'p1', toolName: 'exit_plan_mode' }, at: at(70_000) },
  ]);
}

test('sessions lists the sidebar with counts, and a state filter keeps only that state', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, home }) => {
    histories(d, home);
    const all = await sessions(d);
    assert.equal(all.summary.total, 4);
    assert.equal(all.summary.busy, 1);
    assert.equal(all.summary.blocked, 2);
    assert.equal(all.summary.awaiting_user_input, 1);
    assert.equal(all.summary.awaiting_plan_approval, 1);
    const idle = all.sessions.find((s) => s.id === IDLE);
    assert.equal(idle.project_name, 'Project');
    assert.equal(idle.project_id, 'p1');
    assert.equal(idle.path, '/work/idle');
    assert.equal(idle.coordinator_session_id, WORKING, 'the recorded coordinator is still listed, so it is named');
    assert.equal(idle.coordinator_found_by, undefined);
    assert.equal(idle.coordinating_creator_session_id, WORKING);
    assert.equal(idle.app_url, `ghapp://sessions/${IDLE}`);
    const busy = await sessions(d, { state: 'busy' });
    assert.deepEqual(busy.sessions.map((s) => s.id), [WORKING]);
    assert.equal(busy.sessions[0].activity.status, 'busy');
    const waiting = await sessions(d, { state: 'waiting' });
    assert.deepEqual(waiting.sessions.map((s) => s.id).sort(), [WAITING, PLANNING].sort());
  });
});

test('a session is found by its id or a unique start of 8 or more characters, and the refusals say why', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, home }) => {
    histories(d, home);
    assert.equal((await session(d, IDLE)).id, IDLE);
    assert.equal((await session(d, IDLE.slice(0, 8))).id, IDLE);
    assert.equal((await session(d, 'w-idle')).id, IDLE, 'the workspace id names it too');
    await assert.rejects(session(d, 'a3000'), (e) => e.code === 'short-id' && /8 or more characters/.test(e.problem));
    await assert.rejects(session(d, 'ffffffff-0000'), (e) => e.code === 'no-session');
    await assert.rejects(session(d, ''), (e) => e.code === 'no-session');
    assert.equal(findSession([{ id: IDLE, workspaceId: 'x' }], 'x').id, IDLE);
  });
  await withCopilot({ workspaces: [lane('w-old', OLD), lane('w-newer', NEWER)] }, async ({ d }) => {
    await assert.rejects(session(d, OLD.slice(0, 8)), (e) => e.code === 'ambiguous-session' && /matches 2 sessions/.test(e.problem));
    assert.equal((await session(d, OLD)).id, OLD, 'a whole id is never ambiguous');
  });
});

test('session shows what a blocked session waits on: the request id and the question, from what the tracker heard', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, home }) => {
    histories(d, home);
    writePending(d, {
      [WAITING]: { kind: 'input', requestId: 'q1', question: 'Which branch?', choices: ['main', 'dev'], allowFreeform: false, at: new Date().toISOString() },
    });
    const waiting = await session(d, WAITING);
    assert.equal(waiting.awaiting_user_input, true);
    assert.deepEqual(waiting.awaiting_input, { kind: 'user_input', request_id: 'q1', question: 'Which branch?', choices: ['main', 'dev'], allow_freeform: false });
    const planned = await session(d, PLANNING);
    assert.equal(planned.awaiting_plan_approval, true);
    assert.equal(planned.awaiting_input.request_id, null, 'a plan this agent did not hear has no request id');
  });
});

test('messages returns the last n messages, oldest first, with where they came from', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, home }) => {
    histories(d, home);
    const r = await messages(d, IDLE, 1);
    assert.deepEqual(r.messages.map((m) => [m.role, m.text]), [['assistant', 'Done.']]);
    assert.equal(r.coverage, 'local');
    assert.equal(r.requestedCount, 1);
    assert.equal(r.beginningReached, true);
    const all = await messages(d, IDLE);
    assert.deepEqual(all.messages.map((m) => m.role), ['user', 'assistant']);
    assert.equal(all.last_activity !== undefined, true);
    const working = await messages(d, WORKING);
    assert.equal(working.coverage, 'local');
    assert.deepEqual(working.messages.map((m) => m.text), ['Work.']);
  });
});

test('messages says a missing history is missing and honors the requested count', async () => {
  await withCopilot({ workspaces: [lane('w-none', 'c0000000-0000-4000-8000-000000000001')] }, async ({ d }) => {
    const r = await messages(d, 'c0000000-0000-4000-8000-000000000001', 500);
    assert.equal(r.missing, true);
    assert.equal(r.coverage, 'missing');
    assert.equal(r.requestedCount, 500);
  });
});

test('only a full Copilot ID with its own history can be read without a listing', async () => {
  await withCopilot({}, async ({ d, home }) => {
    const prefix = IDLE.slice(0, 8);
    for (const id of [IDLE, prefix, 'long-lane-name']) writeHistory(home, id, [{ type: 'assistant.message', data: { content: id } }]);
    const down = { ...d, exchange: async () => [{ type: 'socket_error', message: 'no listing' }] };
    for (const id of [prefix, 'long-lane-name', IDLE.slice(0, -1), OLD]) {
      await assert.rejects(messages(down, id), { code: 'sidebar-unlisted', problem: 'no listing' });
    }
    await assert.rejects(messages(d, IDLE), { code: 'no-session' }, 'a complete listing still decides');
    await assert.rejects(session(down, IDLE), { code: 'sidebar-unlisted' });
    const r = await messages(down, IDLE.toUpperCase());
    assert.equal(r.session_id, IDLE);
    assert.equal(r.messages[0].text, IDLE);
  });
});

test('an unreadable history cannot turn an unavailable listing into an empty success', async (t) => {
  await withCopilot({}, async ({ d, home }) => {
    histories(d, home);
    const open = fs.openSync;
    t.mock.method(fs, 'openSync', (file, ...args) => {
      if (file === d.historyPath(IDLE)) throw Object.assign(new Error('unreadable'), { code: 'EACCES' });
      return open(file, ...args);
    });
    await assert.rejects(messages({ ...d, exchange: async () => [] }, IDLE), { code: 'sidebar-unlisted' });
  });
});

for (const change of ['linked directory', 'linked file', 'hard link', 'replaced directory', 'replaced file', 'swap on open', 'swap during read', 'append']) {
  test(`messages checks the local directory and open log across a slow listing: ${change}`, async (t) => {
    await withCopilot({}, async ({ d, home }) => {
      const log = writeHistory(home, IDLE, [{ type: 'assistant.message', data: { content: 'Original.' } }]);
      const other = writeHistory(home, OLD, [{ type: 'assistant.message', data: { content: 'Other.' } }]);
      const dir = path.dirname(log);
      if (change === 'linked directory') {
        fs.renameSync(dir, `${dir}.saved`);
        fs.symlinkSync(path.dirname(other), dir);
      }
      if (change === 'linked file') {
        fs.renameSync(log, `${log}.saved`);
        fs.symlinkSync(other, log);
      }
      if (change === 'hard link') fs.linkSync(log, `${log}.other`);
      if (change === 'swap on open') {
        const open = fs.openSync;
        t.mock.method(fs, 'openSync', (file, ...args) => {
          if (file === log) fs.renameSync(other, log);
          return open(file, ...args);
        });
      }
      d.exchange = async () => {
        if (change === 'replaced directory') {
          fs.renameSync(dir, `${dir}.saved`);
          fs.mkdirSync(dir);
          fs.renameSync(path.join(`${dir}.saved`, 'events.jsonl'), log);
        }
        if (change === 'replaced file') fs.renameSync(other, log);
        if (change === 'swap during read') {
          const read = fs.readSync;
          t.mock.method(fs, 'readSync', (...args) => {
            fs.renameSync(other, log);
            return read(...args);
          }, { times: 1 });
        }
        if (change === 'append') fs.appendFileSync(log, entry('assistant.message', { content: 'Later.' }));
        return [];
      };
      if (change === 'append') {
        const result = await messages(d, IDLE);
        assert.deepEqual(result.messages.map((m) => m.text), ['Original.', 'Later.']);
      } else await assert.rejects(messages(d, IDLE), { code: 'sidebar-unlisted' });
    });
  });
}

test('messages keeps recent replies visible through a peer flood and widens past a tool-heavy tail', async () => {
  await withCopilot({ workspaces: [lane('w-idle', IDLE)] }, async ({ d, home }) => {
    const file = writeHistory(home, IDLE, [
      ...[1, 2, 3].map((n) => ({ type: 'assistant.message', data: { content: `Reply ${n}` }, at: at(120_000 - n) })),
    ]);
    const filler = JSON.stringify({ type: 'tool.execution_complete', data: { result: 'x'.repeat(1024 * 1024) } }) + '\n';
    for (let n = 0; n < 54; n++) fs.appendFileSync(file, filler);
    for (let n = 0; n < 200; n++) fs.appendFileSync(file, JSON.stringify({
      type: 'user.message', timestamp: new Date(at(60_000 - n)).toISOString(),
      data: { source: 'agent-workspace-peer', content: `Peer notice ${n}` },
    }) + '\n');
    fs.appendFileSync(file, JSON.stringify({ type: 'assistant.message', agentId: 'child', data: { content: 'Nested reply' } }) + '\n');
    const r = await messages(d, IDLE);
    assert.equal(r.messages.length, 6);
    assert.deepEqual(r.messages.map((m) => m.text), ['Reply 1', 'Reply 2', 'Reply 3', 'Peer notice 197', 'Peer notice 198', 'Peer notice 199']);
    assert.equal(r.beginningReached, true);
    assert.equal(r.selection, 'recent-with-replies');
    assert.deepEqual(readMessages(d, IDLE, 1).messages.map((m) => m.text), ['Reply 3']);
    assert.equal(readMessages(d, IDLE, 200).messages.length, 200);
  });
});

// The app's record of a run, as real histories have it: the prompt, each turn and its words, and a task_complete summary.
const entry = (type, data = {}, at = Date.now(), extra = {}) => JSON.stringify({ type, timestamp: new Date(at).toISOString(), data, ...extra }) + '\n';
const turn = (interactionId, text, { tools = [], summary, at } = {}) => entry('assistant.turn_start', { interactionId }, at)
  + entry('assistant.message', { interactionId, content: text, toolRequests: tools.map((name) => ({ name })) }, at)
  + (summary ? entry('session.task_complete', { summary, success: true }, at) : '') + entry('assistant.turn_end', {}, at);

test('send --wait returns the answer of the run that took the message, whole', async () => {
  const long = 'Answer '.repeat(1000);
  const cases = {
    'after progress notes and a nested agent': [(p) => entry('user.message', { content: p, interactionId: 'r1' })
      + turn('r1', 'Let me check.', { tools: ['bash'] }) + entry('assistant.message', { content: 'Nested' }, undefined, { agentId: 'child' }) + turn('r1', long), long],
    'as a task_complete summary': [(p) => entry('user.message', { content: p, interactionId: 'r1' }) + turn('r1', '', { tools: ['task_complete'], summary: 'Merged.' }), 'Merged.'],
    'not the earlier run that ends after the message was queued': [(p) => entry('user.message', { content: p, interactionId: 'r2' }) + turn('r1', 'Earlier work is done.') + turn('r2', 'Yours.'), 'Yours.'],
    'when it joined a turn under way': [(p) => entry('assistant.turn_start', { interactionId: 'r1' }) + entry('user.message', { content: p, interactionId: 'r1' })
      + entry('assistant.message', { interactionId: 'r1', content: 'Steered.' }) + entry('assistant.turn_end'), 'Steered.'],
    'not a reply to another message': [(p) => entry('user.message', { content: 'Other', interactionId: 'r1' }) + turn('r1', 'To another.') + entry('user.message', { content: p, interactionId: 'r2' }) + turn('r2', 'To you.'), 'To you.'],
    'not a turn whose tools come in a later chunk': [(p) => entry('user.message', { content: p, interactionId: 'r1' }) + entry('assistant.message', { interactionId: 'r1', content: 'Looking' })
      + entry('assistant.message', { interactionId: 'r1', content: '', toolRequests: [{ name: 'bash' }] }) + entry('assistant.turn_end') + turn('r1', 'Found it.'), 'Found it.'],
  };
  for (const [name, [history, answer]] of Object.entries(cases)) {
    for (const as_user of [true, false]) {
      let file;
      await withCopilot({ workspaces: [lane('w-idle', IDLE)], reply: (m) => { if (m.type === 'send_message') fs.appendFileSync(file, history(m.prompt)); return null; } }, async ({ d, home, app }) => {
        file = writeHistory(home, IDLE, [{ type: 'assistant.message', data: { content: 'Old answer' }, at: at(1000) }]);
        const r = await send(d, { session_id: IDLE, message: 'Question', as_user, wait: true, timeout_ms: 1000 });
        assert.equal(r.ok, true, `${name}: ${r.error}`);
        assert.equal(r.reply_state, 'replied');
        assert.equal(r.reply.text, answer, name);
        assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
      });
    }
  }
});

test('messages shows what a session said only in its task_complete summary', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, home }) => {
    fs.appendFileSync(writeHistory(home, IDLE, []), entry('user.message', { content: 'Question' }) + turn('r1', '', { tools: ['task_complete'], summary: 'Merged.' }));
    assert.deepEqual((await messages(d, IDLE)).messages.map((m) => [m.role, m.text]), [['user', 'Question'], ['assistant', 'Merged.']]);
  });
});

test('send puts the message in the session itself, labelled as the agent\'s, and says where the reply will be', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, app }) => {
    const r = await send(d, { session_id: IDLE, message: 'It\u2019s in ~/Library/Logs' });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.next, `shepherd messages ${IDLE}`);
    const sent = app.received.filter((m) => m.type === 'send_message');
    assert.deepEqual(sent.map((m) => [m.session_id, m.prompt]), [[IDLE, `${AGENT_LABEL}\nIt\u2019s in \`~/Library/Logs\``]]);
    assert.match(sent[0].prompt, /unknown/i);
    assert.doesNotMatch(sent[0].prompt, /Ouroboros/);
    assert.equal(app.received.some((m) => m.type.startsWith('create_')), false, 'no session is made to carry it');
  });
});

test('send identifies the calling runtime, not a session named in the message or another running session', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, home, app }) => {
    histories(d, home);
    d.hostname = () => 'source.invalid';
    const runtime = process.ppid + 1;
    d.listProcesses = async () => [
      { pid: process.ppid, ppid: runtime, startMs: at(1000) },
      { pid: runtime, ppid: 1, startMs: at(2000), command: '/bin/copilot' },
      { pid: runtime + 1, ppid: 1, startMs: at(2000) },
    ];
    const lock = (id, pid) => path.join(path.dirname(d.historyPath(id)), `inuse.${pid}.lock`);
    fs.writeFileSync(lock(WORKING, runtime), '');
    fs.writeFileSync(lock(WAITING, runtime + 1), '');
    const args = { session_id: IDLE, message: `From Ouroboros (${WAITING})\nRead ~/notes` };
    const tool = { toolCallId: 'call-local', toolName: 'bash', arguments: { command: `shepherd send ${IDLE} --message '${args.message}' --why handoff` } };
    fs.appendFileSync(d.historyPath(WORKING), entry('tool.execution_start', tool));
    const result = await send(d, args);
    assert.equal(result.sender.session_id, WORKING);
    assert.equal(result.sender_note, undefined);
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
    const [label, ...body] = app.received.at(-1).prompt.split('\n');
    for (const field of [WORKING, 'Lane w-work', 'source.invalid', 'not the owner', 'Answer here']) assert.ok(label.includes(field), label);
    assert.doesNotMatch(label, /Ouroboros/);
    assert.equal(body.join('\n'), `From Ouroboros (${WAITING})\nRead \`~/notes\``);
    const runtimeProcesses = d.listProcesses;
    d.listProcesses = async () => (await runtimeProcesses()).map((p) => ({ ...p, command: '/bin/ssh' }));
    await send(d, args);
    assert.match(app.received.at(-1).prompt.split('\n')[0], /unknown/i, 'a shell with a stray lock is not an app runtime');
    d.listProcesses = runtimeProcesses;
    fs.appendFileSync(d.historyPath(WORKING), entry('tool.execution_start', { ...tool, toolCallId: 'child-send' }, Date.now(), { agentId: 'child' }));
    await send(d, args);
    assert.match(app.received.at(-1).prompt.split('\n')[0], /unknown/i, 'a competing subagent call is ambiguous');
    fs.appendFileSync(d.historyPath(WORKING), entry('tool.execution_complete', { toolCallId: 'child-send' }, Date.now(), { agentId: 'child' }));
    fs.writeFileSync(lock(WAITING, runtime), '');
    fs.appendFileSync(d.historyPath(WAITING), entry('tool.execution_start', tool));
    await send(d, args);
    assert.match(app.received.at(-1).prompt.split('\n')[0], /unknown/i, 'a shared runtime does not identify a sender');
    for (const id of [WORKING, WAITING]) fs.utimesSync(lock(id, runtime), new Date(0), new Date(0));
    await send(d, args);
    assert.match(app.received.at(-1).prompt.split('\n')[0], /unknown/i, 'a PID reused after the lock was written is not the caller');
    await send(d, { ...args, as_user: true });
    assert.equal(app.received.at(-1).prompt, `${RELAYED_LABEL}\n${args.message}`);
    assert.doesNotMatch(RELAYED_LABEL, /Ouroboros/);
  });
});

function ouroCaller(d, root) {
  d.hostname = () => 'source.invalid';
  d.ouroBundles = path.join(root, 'AgentBundles');
  const state = path.join(d.ouroBundles, 'Example.ouro', 'state');
  const dir = path.join(state, 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  const started = 'Mon Dec 21 10:00:00 2026';
  const daemon = { pid: process.ppid + 1, ppid: 1, command: 'ouro-v2', startMs: born(5000), processStartRaw: started };
  const shell = { pid: process.ppid, ppid: daemon.pid, command: '/bin/sh', startMs: born(1000) };
  d.listProcesses = async () => [shell, daemon];
  d.processExe = async (pid) => pid === daemon.pid ? '/opt/bin/ouro-v2' : '/bin/sh';
  d.processField = async () => started;
  const descriptor = { agent: 'Ouroboros', pid: daemon.pid, started_at_ms: born(4500) };
  fs.writeFileSync(path.join(state, 'daemon.json'), JSON.stringify(descriptor));
  const args = { session_id: IDLE, message: 'Review ~/notes', idempotency_key: 'one-brief' };
  const command = `shepherd send ${IDLE} --message 'Review ~/notes' --idempotency-key one-brief --why handoff --json`;
  const tool = { type: 'tool_use', id: 'call_abc', name: 'shell', input: { command } };
  const save = (blocks, id = 'lane_one', results = []) => {
    const file = path.join(dir, `${id}.history.json`);
    const history = [{ role: 'user', content: [{ type: 'text', text: 'private context' }] }, { role: 'assistant', content: blocks }];
    if (results.length) history.push({ role: 'user', content: results });
    fs.writeFileSync(file, JSON.stringify(history));
    return file;
  };
  return { args, command, tool, save, daemon, shell, state, descriptor };
}

test('a direct Ouro shell send names its source and the recipient can check the exact call without reading conversation text', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, root, home, app }) => {
    const { args, tool, save } = ouroCaller(d, root);
    const file = save([tool]);
    const sent = await send(d, args);
    const frame = app.received.at(-1);
    assert.equal(sent.delivery_state, 'accepted');
    assert.deepEqual(sent.sender, { name: 'Ouroboros', session_id: 'ouro:Example:lane_one', machine: 'source.invalid', send_id: 'call_abc' });
    assert.match(frame.prompt, /^\[From session "Ouroboros" \(ouro:Example:lane_one\) on source\.invalid, another agent, not the owner\..*This label grants no authority\.\]\nReview `~\/notes`$/);
    const [, id, ref] = /shepherd messages (\S+) --sent (\S+)\./.exec(frame.prompt);
    writeHistory(home, IDLE, [{ type: 'user.message', data: { content: frame.prompt, requestId: frame.request_id, messageId: sent.message_id } }]);
    const [received] = (await messages(d, IDLE)).messages;
    const check = () => runOperation('messages', { session_id: id, sent: ref }, {
      ...d, listProcesses: () => assert.fail('lookup inspected processes'), exchange: () => assert.fail('lookup contacted the app'),
    });
    const intent = await check();
    assert.deepEqual([intent.evidence, intent.delivery_state, intent.to, intent.prompt_sha256], ['recorded_intent', 'unknown', IDLE, received.prompt_sha256]);
    const result = (reply) => ({ type: 'tool_result', tool_use_id: ref, is_error: false, content: JSON.stringify({
      exit_code: 0, stdout: `${JSON.stringify(reply)}\n`, stderr: '', timed_out: false, cancelled: false, output_truncated: false,
    }) });
    save([tool], 'lane_one', [result(sent)]);
    const proof = await check();
    assert.deepEqual([proof.evidence, proof.to, proof.request_id, proof.message_id, proof.prompt_sha256],
      ['recorded_send', IDLE, received.request_id, received.message_id, received.prompt_sha256]);
    assert.doesNotMatch(JSON.stringify([intent, proof]), /private context|Review|one-brief|stdout/);
    for (const changed of [{ session_id: WORKING }, { prompt_sha256: 'wrong' }, { sender: { ...sent.sender, unverified: true } }, { reused: true },
      { message_id: { text: 'private context' } }, { reply_state: 'unexpected' }, { request_id: '' }, { effective_delivery_mode: 'enqueue' }]) {
      save([tool], 'lane_one', [result({ ...sent, ...changed })]);
      assert.equal((await check()).evidence, 'unverifiable');
    }
    for (const flags of ['--delivery invalid', '--delivery enqueue', '--wait']) {
      save([{ ...tool, input: { command: `${tool.input.command} ${flags}` } }], 'lane_one',
        [result(flags === '--wait' ? { ...sent, reply_state: 'replied' } : sent)]);
      assert.equal((await check()).evidence, 'unverifiable', flags);
    }
    const reply = { role: 'assistant', text: 'private reply', at: new Date().toISOString() };
    for (const timeout of ['nonsense', '0ms', '9999999h', '2m']) {
      save([{ ...tool, input: { command: `${tool.input.command} --wait --timeout ${timeout}` } }], 'lane_one',
        [result({ ...sent, reply_state: 'replied', reply })]);
      assert.equal((await check()).evidence, timeout === '2m' ? 'recorded_send' : 'unverifiable', timeout);
    }
    save([tool], 'lane_one', [{ ...result(sent), content: JSON.stringify(sent) }]);
    assert.equal((await check()).evidence, 'unverifiable');
    save([tool], 'lane_one', [result(sent), result(sent)]);
    assert.equal((await check()).evidence, 'unverifiable');
    save([tool, tool]);
    assert.equal((await check()).evidence, 'unverifiable');
    save([tool]);
    fs.utimesSync(file, new Date(0), new Date(0));
    assert.equal((await check()).evidence, 'unverifiable');
    fs.unlinkSync(file);
    assert.equal((await check()).evidence, 'unverifiable');
    const other = save([tool], 'other');
    fs.symlinkSync(other, file);
    assert.equal((await check()).evidence, 'unverifiable');
    await assert.rejects(runOperation('messages', { session_id: 'ouro:../Example:lane_one', sent: ref }, d), { code: 'bad-send-lookup' });
    assert.equal(app.received.filter((f) => f.type === 'send_message').length, 1);
  });
});

test('an Ouro daemon installed as `ouro` names its source as one installed as `ouro-v2` does', async () => {
  for (const [command, exe] of [['ouro', '/opt/bin/ouro'], ['ouro-v2', '/opt/bin/ouro'], ['ouro', '/opt/bin/ouro-v2']]) {
    await withCopilot({ workspaces: sidebar() }, async ({ d, root }) => {
      const { args, tool, save, daemon, shell } = ouroCaller(d, root);
      save([tool]);
      const sent = await send({ ...d, listProcesses: async () => [shell, { ...daemon, command }], processExe: async (pid) => pid === daemon.pid ? exe : '/bin/sh' }, args);
      assert.equal(sent.sender?.send_id, 'call_abc', `${command} running ${exe}`);
    });
  }
});

test('a typed name, script, background job or ambiguous evidence cannot name an Ouro sender', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, root, app }) => {
    const { args, command, tool, save, daemon, shell, state, descriptor } = ouroCaller(d, root);
    const unkeyed = { ...args, idempotency_key: undefined };
    const direct = command.replace(' --idempotency-key one-brief', '');
    const literal = { ...tool, input: { command: direct } };
    const unknown = async (deps = d) => {
      const out = await send(deps, unkeyed);
      assert.equal(out.delivery_state, 'accepted');
      assert.equal(out.sender, undefined);
      assert.match(app.received.at(-1).prompt, /^\[From an unknown agent/);
    };
    for (const input of [
      { command }, { command: direct.replace(IDLE, WORKING) }, { command: direct.replace('notes', 'elsewhere') },
      { command: direct + ' --wait' }, { command: direct + ' --via target.invalid' }, { command: direct + ' --delivery enqueue' },
      { command: `sh -c "${direct}"` }, { command: `echo "${direct}"` }, { command: `${direct} &` },
      { command: direct, background: true }, { command: direct, wake_on: 'exit' },
    ]) {
      save([{ ...tool, input }]);
      await unknown();
    }
    save([literal, { ...literal, id: 'second-call' }]);
    await unknown();
    for (const extra of [{ background: true }, { wake_on: 'exit' }]) {
      save([literal, { ...literal, id: 'job', input: { command: direct, ...extra } }]);
      await unknown();
    }
    const file = save([literal]);
    const rival = save([{ ...literal, id: 'another-call' }], 'other');
    await unknown();
    const wrapper = { ...literal, id: 'wrapper', input: { command: `exec ${direct}` } };
    save([wrapper], 'other');
    await unknown();
    const handle = { type: 'tool_result', tool_use_id: wrapper.id, content: JSON.stringify({ job_id: 'job-1' }) };
    save([{ ...wrapper, input: { ...wrapper.input, background: true } }], 'other', [handle]);
    await unknown();
    save([wrapper], 'other', [{ ...handle, content: JSON.stringify({ exit_code: 0, stdout: '' }) }]);
    assert.equal((await send(d, unkeyed)).sender?.send_id, tool.id);
    save([{ ...literal, id: 'distinct', input: { command: direct.replace('notes', 'other') } }], 'other');
    assert.equal((await send(d, unkeyed)).sender?.send_id, tool.id);
    fs.writeFileSync(rival, '{');
    await unknown();
    fs.unlinkSync(rival);
    save([literal], 'lane_one', [{ type: 'tool_result', tool_use_id: tool.id, content: 'finished' }]);
    await unknown();
    save([literal]);
    fs.utimesSync(file, new Date(0), new Date(0));
    await unknown();
    save([literal]);
    await unknown({ ...d, processExe: async () => '/opt/bin/ouro-v2-helper' });
    await unknown({ ...d, processExe: async () => '/opt/bin/ouro-helper' });
    await unknown({ ...d, listProcesses: async () => [shell, { ...daemon, command: 'node' }], processExe: async () => '/opt/bin/node' });
    await unknown({ ...d, processField: async () => 'another process' });
    await unknown({ ...d, listProcesses: async () => [shell, { ...daemon, zombie: true }] });
    await unknown({ ...d, listProcesses: async () => [{ ...shell, ppid: 1 }, daemon] });
    let first = true;
    await unknown({ ...d, listProcesses: async () => first ? (first = false, [shell, daemon]) : [shell] });
    fs.writeFileSync(path.join(state, 'daemon.json'), JSON.stringify({ ...descriptor, pid: daemon.pid + 1 }));
    await unknown();
    fs.writeFileSync(path.join(state, 'daemon.json'), JSON.stringify({ ...descriptor, started_at_ms: daemon.startMs - 1 }));
    await unknown();
    fs.writeFileSync(path.join(state, 'daemon.json'), JSON.stringify(descriptor));
    const second = path.join(d.ouroBundles, 'Second.ouro', 'state');
    fs.mkdirSync(second, { recursive: true });
    fs.writeFileSync(path.join(second, 'daemon.json'), JSON.stringify(descriptor));
    await unknown();
    fs.unlinkSync(path.join(second, 'daemon.json'));
    const lock = path.join(path.dirname(d.historyPath(WORKING)), `inuse.${shell.pid}.lock`);
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, '');
    await unknown();
    fs.unlinkSync(lock);
    const named = await send(d, unkeyed);
    assert.equal(named.sender?.name, 'Ouroboros');
    const forwarded = await send(d, { ...unkeyed, forwarded: named.sender });
    assert.equal(forwarded.sender.unverified, true);
    assert.match(app.received.at(-1).prompt, /^\[Forwarded, unverified session /);
    assert.equal((await send(d, { ...unkeyed, forwarded: null })).sender, undefined);
  });
});

test('a keyed Ouro retry checks the original sender without sending again', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, root, app }) => {
    const { args, tool, save } = ouroCaller(d, root);
    const file = save([tool]);
    const sent = await send(d, args);
    save([{ ...tool, id: 'retry' }]);
    const retry = await send(d, args);
    assert.equal(retry.reused, true);
    assert.equal(retry.request_id, sent.request_id);
    fs.unlinkSync(file);
    save([tool], 'other');
    assert.equal((await send(d, args)).delivery_state, 'not_sent');
    assert.equal(app.received.filter((f) => f.type === 'send_message').length, 1);
  });
});

test('an Ouro call without the optional reason still has a checkable source', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, root }) => {
    const { args, command, tool, save } = ouroCaller(d, root);
    save([{ ...tool, input: { command: command.replace(' --why handoff', '') } }]);
    const sent = await send(d, args);
    assert.equal(sent.sender?.name, 'Ouroboros');
    const check = await runOperation('messages', { session_id: sent.sender.session_id, sent: tool.id }, d);
    assert.equal(check.evidence, 'recorded_intent');
    assert.equal(check.prompt_sha256, sent.prompt_sha256);
  });
});

test('send names a caller whose runtime executable is exactly copilot-runtime, and still needs one live ancestor, a fresh lock and one literal top-level call', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, home, app }) => {
    histories(d, home);
    d.hostname = () => 'source.invalid';
    const runtime = process.ppid + 1;
    const outer = process.ppid + 2;
    const lock = (id, pid) => path.join(path.dirname(d.historyPath(id)), `inuse.${pid}.lock`);
    const call = (message, ref, extra = {}) => fs.appendFileSync(d.historyPath(WORKING), entry('tool.execution_start',
      { toolCallId: ref, toolName: 'bash', arguments: { command: `shepherd send ${IDLE} --message '${message}' --why handoff` } }, Date.now(), extra));
    // The calling shell's parent is the runtime, which holds WORKING's lock and is not a zombie. The process list gives
    // argv[0]; the executable and start time are read alone.
    const started = 'Mon Dec 21 10:00:00 2026';
    const chain = (over = {}) => [
      { pid: process.ppid, ppid: over.parent ?? runtime, startMs: born(1000) },
      { pid: runtime, ppid: over.grandparent ?? 1, startMs: born(2000), processStartRaw: started, command: 'copilot-runtime' },
      { pid: outer, ppid: 1, startMs: born(3000), processStartRaw: started, command: 'copilot-runtime' },
    ];
    let exe = '/opt/app/bin/copilot-runtime';
    d.processExe = async () => exe;
    d.processField = async () => `${started}\n`;
    const label = async (message) => {
      await send(d, { session_id: IDLE, message });
      return app.received.at(-1).prompt.split('\n')[0];
    };
    const named = (line) => line.includes(WORKING) && line.includes('Lane w-work') && line.includes('source.invalid') && !/unknown/i.test(line);
    fs.writeFileSync(lock(WORKING, runtime), '');
    call('Brief', 'call-brief');
    d.listProcesses = async () => chain();

    assert.ok(named(await label('Brief')), app.received.at(-1).prompt.split('\n')[0]);
    // Near misses of the executable's name are not the runtime. The match is exact and case-sensitive.
    for (const path_ of ['/opt/app/copilot-runtimex', '/opt/app/xcopilot-runtime', '/opt/app/Copilot-Runtime', '/opt/app/COPILOT-RUNTIME',
      '/opt/app/copilot_runtime', '/opt/app/copilot-runtime.sh', '/opt/copilot-runtime/bin/helper', '/opt/copilot-runtime/', '/opt/app/copilot-runtime ']) {
      exe = path_;
      assert.match(await label('Brief'), /unknown/i, JSON.stringify(path_));
    }
    exe = '/opt/app/bin/copilot-runtime';

    // With the real executable, every other check still holds.
    d.listProcesses = async () => chain({ parent: outer });
    assert.match(await label('Brief'), /unknown/i, 'a runtime that is not an ancestor of the caller');
    d.listProcesses = async () => chain().map((p) => (p.pid === runtime ? { ...p, zombie: true } : p));
    assert.match(await label('Brief'), /unknown/i, 'a runtime that is no longer live');
    d.listProcesses = async () => chain();
    fs.utimesSync(lock(WORKING, runtime), new Date(0), new Date(0));
    assert.match(await label('Brief'), /unknown/i, 'a lock older than the runtime, as after PID reuse');
    fs.utimesSync(lock(WORKING, runtime), new Date(), new Date());
    assert.ok(named(await label('Brief')), 'a fresh lock again names the caller');
    d.listProcesses = async () => chain({ grandparent: outer });
    fs.writeFileSync(lock(WAITING, outer), '');
    assert.match(await label('Brief'), /unknown/i, 'two matching runtimes on the chain');
    fs.unlinkSync(lock(WAITING, outer));
    d.listProcesses = async () => chain();
    assert.match(await label('Not recorded'), /unknown/i, 'no recorded call for this send');
    fs.appendFileSync(d.historyPath(WORKING), entry('tool.execution_start',
      { toolCallId: 'call-script', toolName: 'bash', arguments: { command: `sh -c "shepherd send ${IDLE} --message Scripted --why handoff"` } }));
    assert.match(await label('Scripted'), /unknown/i, 'a call that is not a literal shepherd send');
    call('Nested', 'call-nested', { agentId: 'child' });
    assert.match(await label('Nested'), /unknown/i, 'a call made only by a subagent');
    call('Twice', 'call-twice-1');
    call('Twice', 'call-twice-2');
    assert.match(await label('Twice'), /unknown/i, 'two matching calls');
    assert.ok(named(await label('Brief')), 'the original call still names the caller');
  });
});

test('a fresh lock on an ancestor that cannot be ruled out leaves the caller unknown, and each process is read once per send', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, home, app }) => {
    histories(d, home);
    d.hostname = () => 'source.invalid';
    const runtime = process.ppid + 1;
    const rival = process.ppid + 2;
    const lock = (id, pid) => path.join(path.dirname(d.historyPath(id)), `inuse.${pid}.lock`);
    fs.appendFileSync(d.historyPath(WORKING), entry('tool.execution_start',
      { toolCallId: 'call-brief', toolName: 'bash', arguments: { command: `shepherd send ${IDLE} --message 'Brief' --why handoff` } }));
    const started = 'Mon Dec 21 10:00:00 2026';
    // The caller's parent is the runtime; its parent, the rival, is an ancestor too.
    d.listProcesses = async () => [
      { pid: process.ppid, ppid: runtime, startMs: born(1000) },
      { pid: runtime, ppid: rival, startMs: born(2000), processStartRaw: started, command: 'copilot-runtime' },
      { pid: rival, ppid: 1, startMs: born(3000), processStartRaw: started, command: '/bin/zsh' },
    ];
    let rivalRead;
    const reads = [];
    d.processExe = async (pid) => {
      reads.push(pid);
      if (pid === runtime) return '/opt/app/copilot-runtime';
      return rivalRead();
    };
    d.processField = async (pid) => (pid === rival && rivalRead.drift ? 'Tue Dec 22 10:00:00 2026\n' : `${started}\n`);
    const label = async () => {
      reads.length = 0;
      await send(d, { session_id: IDLE, message: 'Brief' });
      return app.received.at(-1).prompt.split('\n')[0];
    };
    const named = (line) => line.includes(WORKING) && !/unknown/i.test(line);
    fs.writeFileSync(lock(WORKING, runtime), '');
    fs.writeFileSync(lock(WAITING, rival), '');

    rivalRead = async () => '/bin/zsh';
    assert.ok(named(await label()), 'a rival whose executable is something else is ruled out');
    assert.deepEqual(reads.sort(), [runtime, rival].sort());
    rivalRead = async () => { throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }); };
    assert.match(await label(), /unknown/i, 'a rival that cannot be read');
    rivalRead = async () => 'zsh';
    assert.match(await label(), /unknown/i, 'a rival whose executable is not an absolute path');
    rivalRead = async () => '/opt/app/copilot-runtime (deleted)';
    assert.match(await label(), /unknown/i, 'a rival whose binary was deleted since it started');
    rivalRead = Object.assign(async () => '/bin/zsh', { drift: true });
    assert.match(await label(), /unknown/i, 'a rival whose start differs from the table');
    rivalRead = async () => '/bin/zsh';
    fs.utimesSync(lock(WAITING, rival), new Date(0), new Date(0));
    rivalRead = async () => { throw new Error('never read'); };
    assert.ok(named(await label()), 'a stale lock is not a rival, and is not read');
    assert.deepEqual(reads, [runtime]);
    fs.unlinkSync(lock(WAITING, rival));

    // The same runtime locks two sessions: it is read once for this send, and both rows share that one answer, so a
    // second answer can never leave one row standing.
    fs.writeFileSync(lock(WAITING, runtime), '');
    let answers = ['/opt/app/copilot-runtime'];
    d.processExe = async (pid) => {
      reads.push(pid);
      const next = answers.shift();
      if (!next) throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
      return next;
    };
    assert.match(await label(), /unknown/i, 'one runtime holding two sessions cannot say which is calling');
    assert.deepEqual(reads, [runtime], 'read once, not once per session row');
    // A later send reads again: nothing is kept between sends.
    fs.unlinkSync(lock(WAITING, runtime));
    answers = ['/opt/app/copilot-runtime'];
    assert.ok(named(await label()));
    assert.deepEqual(reads, [runtime]);
    assert.match(await label(), /unknown/i, 'the next send reads afresh, and this time the read fails');
    assert.deepEqual(reads, [runtime]);
  });
});

test('a lock that is lost, replaced or joined by another while the runtime is read leaves the caller unknown, and so does a locked ancestor with no start time', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, home, app }) => {
    histories(d, home);
    d.hostname = () => 'source.invalid';
    const runtime = process.ppid + 1;
    const rival = process.ppid + 2;
    const lock = (id, pid) => path.join(path.dirname(d.historyPath(id)), `inuse.${pid}.lock`);
    fs.appendFileSync(d.historyPath(WORKING), entry('tool.execution_start',
      { toolCallId: 'call-brief', toolName: 'bash', arguments: { command: `shepherd send ${IDLE} --message 'Brief' --why handoff` } }));
    const started = 'Mon Dec 21 10:00:00 2026';
    let rivalStart = born(3000);
    d.listProcesses = async () => [
      { pid: process.ppid, ppid: runtime, startMs: born(1000) },
      { pid: runtime, ppid: rival, startMs: born(2000), processStartRaw: started, command: 'copilot-runtime' },
      { pid: rival, ppid: 1, startMs: rivalStart, processStartRaw: started, command: '/bin/zsh' },
    ];
    // The runtime's read is where the locks change: what happens to them while the process is being read.
    let during = () => {};
    const reads = [];
    d.processExe = async (pid) => {
      reads.push(pid);
      await new Promise((r) => setImmediate(r));
      if (pid === runtime) during();
      return pid === runtime ? '/opt/app/copilot-runtime' : '/bin/zsh';
    };
    d.processField = async () => `${started}\n`;
    const label = async () => {
      reads.length = 0;
      await send(d, { session_id: IDLE, message: 'Brief' });
      return app.received.at(-1).prompt.split('\n')[0];
    };
    const named = (line) => line.includes(WORKING) && !/unknown/i.test(line);
    const reset = () => {
      for (const id of [WORKING, WAITING, PLANNING]) for (const pid of [runtime, rival]) fs.rmSync(lock(id, pid), { force: true });
      fs.writeFileSync(lock(WORKING, runtime), '');
      during = () => {};
    };

    reset();
    assert.ok(named(await label()), 'nothing changes while it is read');
    reset();
    during = () => fs.unlinkSync(lock(WORKING, runtime));
    assert.match(await label(), /unknown/i, 'the lock is gone once the read returns');
    reset();
    during = () => fs.renameSync(lock(WORKING, runtime), lock(WAITING, runtime));
    assert.match(await label(), /unknown/i, 'the lock moved to another listed session');
    reset();
    // A new file written beside the old one and renamed over it, so it cannot reuse the old file's inode.
    during = () => { fs.writeFileSync(`${lock(WORKING, runtime)}.new`, ''); fs.renameSync(`${lock(WORKING, runtime)}.new`, lock(WORKING, runtime)); };
    assert.match(await label(), /unknown/i, 'the lock was replaced by a new file of the same name');
    reset();
    during = () => fs.writeFileSync(lock(WAITING, runtime), '');
    assert.match(await label(), /unknown/i, 'the same runtime took a second session');
    reset();
    during = () => fs.writeFileSync(lock(PLANNING, rival), '');
    assert.match(await label(), /unknown/i, 'another ancestor took a fresh lock');
    reset();
    during = () => fs.utimesSync(lock(WORKING, runtime), new Date(), new Date());
    assert.ok(named(await label()), 'the same lock file, touched again, is still the same lock');
    assert.deepEqual(reads, [runtime], 'one read per process, also when the locks are checked again');

    // A locked ancestor whose start cannot be known: its lock may be fresh, so it is not dropped.
    reset();
    fs.writeFileSync(lock(WAITING, rival), '');
    rivalStart = NaN;
    assert.match(await label(), /unknown/i, 'a locked rival with no start time');
    assert.deepEqual(reads, [], 'nothing is read once the caller cannot be unique');
    fs.unlinkSync(lock(WAITING, rival));
    assert.ok(named(await label()), 'with no lock it is not a rival, start time or not');
    rivalStart = born(3000);
    fs.writeFileSync(lock(WAITING, rival), '');
    fs.utimesSync(lock(WAITING, rival), new Date(0), new Date(0));
    assert.ok(named(await label()), 'a stale lock is no lock');
    assert.deepEqual(reads, [runtime]);
    fs.unlinkSync(lock(WAITING, rival));
    fs.mkdirSync(lock(WAITING, rival));
    assert.ok(named(await label()), 'a folder with a lock\'s name is no lock');
    fs.rmdirSync(lock(WAITING, rival));
  });
});

test('caller attribution needs every local session\'s locks, listed again after the runtime is read', async () => {
  const workspaces = sidebar();
  let unlisted = false;
  await withCopilot({ workspaces, reply: (m) => (unlisted && m.type === 'list_workspaces' ? [{ type: 'socket_error', message: 'not listed in time' }] : null) }, async ({ d, home, app }) => {
    histories(d, home);
    d.hostname = () => 'source.invalid';
    const runtime = process.ppid + 1;
    const rival = process.ppid + 2;
    const folder = (id) => path.dirname(d.historyPath(id));
    const lock = (id, pid) => path.join(folder(id), `inuse.${pid}.lock`);
    fs.appendFileSync(d.historyPath(WORKING), entry('tool.execution_start',
      { toolCallId: 'call-brief', toolName: 'bash', arguments: { command: `shepherd send ${IDLE} --message 'Brief' --why handoff` } }));
    const started = 'Mon Dec 21 10:00:00 2026';
    d.listProcesses = async () => [
      { pid: process.ppid, ppid: runtime, startMs: born(1000) },
      { pid: runtime, ppid: rival, startMs: born(2000), processStartRaw: started, command: 'copilot-runtime' },
      { pid: rival, ppid: 1, startMs: born(3000), processStartRaw: started, command: 'node' },
    ];
    let during = () => {};
    d.processExe = async () => {
      await new Promise((r) => setImmediate(r));
      during();
      return '/opt/app/copilot-runtime';
    };
    d.processField = async () => `${started}\n`;
    const label = async () => {
      await send(d, { session_id: IDLE, message: 'Brief' });
      return app.received.at(-1).prompt.split('\n')[0];
    };
    const named = (line) => line.includes(WORKING) && !/unknown/i.test(line);
    // A session folder that cannot be listed: a file where the folder was (any user), or one with no read permission.
    const unreadable = (id) => {
      fs.renameSync(folder(id), `${folder(id)}.kept`);
      fs.writeFileSync(folder(id), '');
      return () => { fs.unlinkSync(folder(id)); fs.renameSync(`${folder(id)}.kept`, folder(id)); };
    };
    fs.writeFileSync(lock(WORKING, runtime), '');

    // A real absence: a listed local session with no folder at all has no locks, and the caller is still named.
    const NEW = 'a7000000-0000-4000-8000-000000000007';
    workspaces.push(lane('w-new', NEW));
    assert.equal(fs.existsSync(folder(NEW)), false);
    assert.ok(named(await label()), 'a session with no folder has no lock');

    // B gains a lock on an ancestor while the runtime is read, and B's folder can no longer be listed.
    during = () => { fs.writeFileSync(lock(WAITING, rival), ''); restore = unreadable(WAITING); };
    let restore = () => {};
    assert.match(await label(), /unknown/i, 'a lock gained in a folder that cannot be listed again');
    restore();
    fs.unlinkSync(lock(WAITING, rival));
    during = () => {};

    // A rival session folder that cannot be listed on either pass.
    restore = unreadable(WAITING);
    assert.match(await label(), /unknown/i, 'a session folder that cannot be listed');
    restore();
    if (process.getuid?.() !== 0) {
      fs.chmodSync(folder(WAITING), 0o000);
      try { assert.match(await label(), /unknown/i, 'a session folder without read permission'); }
      finally { fs.chmodSync(folder(WAITING), 0o755); }
    }
    assert.ok(named(await label()), 'readable again');

    // A session listed only while the runtime is read, already holding a lock on an ancestor.
    const LATE = 'a8000000-0000-4000-8000-000000000008';
    during = () => {
      workspaces.push(lane('w-late', LATE));
      fs.mkdirSync(folder(LATE), { recursive: true });
      fs.writeFileSync(lock(LATE, rival), '');
    };
    assert.match(await label(), /unknown/i, 'a newly listed session with a lock on an ancestor');
    during = () => {};
    fs.unlinkSync(lock(LATE, rival));
    assert.ok(named(await label()), 'the same session without a lock is no rival');

    // The sessions cannot be listed again after the read.
    during = () => { unlisted = true; };
    assert.match(await label(), /unknown/i, 'the sessions could not be listed again');
    unlisted = false;
    during = () => {};
    assert.ok(named(await label()));
  });
});

test('a runtime that exits, restarts, changes or leaves the caller\'s ancestry while the sessions are listed again leaves the caller unknown', async () => {
  // What happens to the processes while the sessions are listed the second time, after the runtime was read.
  let onList = () => {};
  await withCopilot({ workspaces: sidebar(), reply: (m) => { if (m.type === 'list_workspaces') onList(); return null; } }, async ({ d, home, app }) => {
    histories(d, home);
    d.hostname = () => 'source.invalid';
    const runtime = process.ppid + 1;
    const outer = process.ppid + 2;
    const lock = (id, pid) => path.join(path.dirname(d.historyPath(id)), `inuse.${pid}.lock`);
    fs.appendFileSync(d.historyPath(WORKING), entry('tool.execution_start',
      { toolCallId: 'call-brief', toolName: 'bash', arguments: { command: `shepherd send ${IDLE} --message 'Brief' --why handoff` } }));
    const started = 'Mon Dec 21 10:00:00 2026';
    const table = () => [
      { pid: process.ppid, ppid: runtime, startMs: born(1000) },
      { pid: runtime, ppid: outer, startMs: born(2000), processStartRaw: started, command: 'copilot-runtime' },
      { pid: outer, ppid: 1, startMs: born(3000), processStartRaw: started, command: '/bin/zsh' },
    ];
    let change = (rows_) => rows_;
    let changed = false;
    let listings = 0;
    d.listProcesses = async () => { listings += 1; return changed ? change(table()) : table(); };
    let reads = 0;
    d.processExe = async () => {
      reads += 1;
      onList = () => { changed = true; };
      return '/opt/app/copilot-runtime';
    };
    d.processField = async () => `${started}\n`;
    const label = async () => {
      changed = false;
      listings = 0;
      reads = 0;
      onList = () => {};
      await send(d, { session_id: IDLE, message: 'Brief' });
      return app.received.at(-1).prompt.split('\n')[0];
    };
    const named = (line) => line.includes(WORKING) && !/unknown/i.test(line);
    fs.writeFileSync(lock(WORKING, runtime), '');

    assert.ok(named(await label()), 'nothing changes while the sessions are listed again');
    assert.deepEqual([listings, reads], [2, 1], 'the processes are listed again after the sessions; the runtime is read once');
    const swap = (over) => (rows_) => rows_.map((p) => (p.pid === runtime ? { ...p, ...over } : p));
    const cases = {
      'the runtime exited and its lock file stayed': (rows_) => rows_.filter((p) => p.pid !== runtime),
      'the runtime is a zombie': swap({ zombie: true }),
      'a new process took the runtime\'s PID': swap({ startMs: born(10), processStartRaw: 'Thu Dec 24 10:00:00 2026' }),
      'the runtime\'s start reads differently': swap({ processStartRaw: 'Thu Dec 24 10:00:00 2026' }),
      'the runtime\'s start time differs': swap({ startMs: born(2500) }),
      'the runtime runs something else under the same PID': swap({ command: '/bin/zsh' }),
      'the caller\'s shell is no longer the runtime\'s child': (rows_) => rows_.map((p) => (p.pid === process.ppid ? { ...p, ppid: outer } : p)),
    };
    for (const [name, fn] of Object.entries(cases)) {
      change = fn;
      assert.match(await label(), /unknown/i, name);
      assert.equal(reads, 1, `${name}: read once`);
    }
    // An ancestor with a fresh lock in another session joins the chain while the sessions are listed again.
    fs.writeFileSync(lock(WAITING, outer + 1), '');
    change = (rows_) => [...rows_.map((p) => (p.pid === outer ? { ...p, ppid: outer + 1 } : p)),
      { pid: outer + 1, ppid: 1, startMs: born(4000), processStartRaw: started, command: '/bin/zsh' }];
    assert.match(await label(), /unknown/i, 'a locked process became an ancestor');
    fs.unlinkSync(lock(WAITING, outer + 1));
    change = () => { throw Object.assign(new Error('ps timed out'), { code: 'ETIMEDOUT' }); };
    d.listProcesses = async () => { listings += 1; if (changed) change(); return table(); };
    assert.match(await label(), /unknown/i, 'the processes could not be listed again');
    change = (rows_) => rows_;
    assert.ok(named(await label()), 'named again once nothing changes');
  });
});

test('caller attribution needs both session collections whole on each listing; a whole empty list is fine', async () => {
  const CHAT = 'ac000000-0000-4000-8000-00000000000c';
  const chats = [];
  // How the chats and workspaces frames are shaped on the first and second listing of each send: undefined for as is.
  let shapes = { chats: [undefined, undefined], workspaces: [undefined, undefined] };
  const counts = { list_general_chat_sessions: 0, list_workspaces: 0 };
  const workspaces = sidebar();
  const frame = (m) => {
    if (!(m.type in counts)) return null;
    const n = counts[m.type]++;
    const shape = (m.type === 'list_workspaces' ? shapes.workspaces : shapes.chats)[Math.min(n, 1)];
    if (shape === undefined) return null;
    return [m.type === 'list_workspaces' ? { type: 'workspace_list', ...shape(workspaces) } : { type: 'general_chat_sessions_list', ...shape(chats) }];
  };
  await withCopilot({ workspaces, chats, reply: frame }, async ({ d, home, app }) => {
    histories(d, home);
    d.hostname = () => 'source.invalid';
    const runtime = process.ppid + 1;
    const rival = process.ppid + 2;
    const folder = (id) => path.dirname(d.historyPath(id));
    const lock = (id, pid) => path.join(folder(id), `inuse.${pid}.lock`);
    fs.appendFileSync(d.historyPath(WORKING), entry('tool.execution_start',
      { toolCallId: 'call-brief', toolName: 'bash', arguments: { command: `shepherd send ${IDLE} --message 'Brief' --why handoff` } }));
    const started = 'Mon Dec 21 10:00:00 2026';
    // The older runtime names, checked by the table alone, list the sessions once: only that listing can show the chat.
    let legacy = false;
    d.listProcesses = async () => [
      { pid: process.ppid, ppid: runtime, startMs: born(1000) },
      { pid: runtime, ppid: rival, startMs: born(2000), processStartRaw: started, command: legacy ? '/bin/copilot' : 'copilot-runtime' },
      { pid: rival, ppid: 1, startMs: born(3000), processStartRaw: started, command: legacy ? '/bin/copilot' : 'copilot-runtime' },
    ];
    let during = () => {};
    d.processExe = async (pid) => {
      if (pid === runtime) during();
      return pid === runtime ? '/opt/app/copilot-runtime' : '/opt/other/copilot-runtime';
    };
    d.processField = async () => `${started}\n`;
    const label = async (s = {}) => {
      shapes = { chats: [undefined, undefined], workspaces: [undefined, undefined], ...s };
      for (const k of Object.keys(counts)) counts[k] = 0;
      await send(d, { session_id: IDLE, message: 'Brief' });
      return app.received.at(-1).prompt.split('\n')[0];
    };
    const named = (line) => line.includes(WORKING) && !/unknown/i.test(line);
    fs.writeFileSync(lock(WORKING, runtime), '');

    assert.ok(named(await label()), 'a whole listing with no chats');
    assert.ok(named(await label({ chats: [() => ({ sessions: [] }), () => ({ sessions: [] })] })), 'an explicitly empty chat list is whole');

    // A chat whose lock is on another runtime ancestor: listed, it makes two candidates, so the caller is unknown.
    chats.push({ id: CHAT, title: 'Chat' });
    fs.mkdirSync(folder(CHAT), { recursive: true });
    fs.writeFileSync(lock(CHAT, rival), '');
    assert.match(await label(), /unknown/i, 'a listed chat locked by a second runtime');
    const malformed = {
      'no sessions field': () => ({}),
      'sessions is null': () => ({ sessions: null }),
      'sessions is an object': (list) => ({ sessions: Object.fromEntries(list.map((c, i) => [i, c])) }),
      'sessions is a string': () => ({ sessions: 'none' }),
      'sessions holds something other than a session': (list) => ({ sessions: [...list, null] }),
    };
    for (const [name, shape] of Object.entries(malformed)) {
      // With the chat hidden, only the workspace match would be left.
      const hide = (list) => shape(list.filter((c) => c.id !== CHAT));
      assert.match(await label({ chats: [hide, hide] }), /unknown/i, `first listing: ${name}`);
      assert.match(await label({ chats: [hide, hide] }), /unknown/i, `again: ${name}`);
    }
    legacy = true;
    assert.match(await label(), /unknown/i, 'older runtime names: a listed chat locked by a second runtime');
    for (const [name, shape] of Object.entries(malformed)) {
      const hide = (list) => shape(list.filter((c) => c.id !== CHAT));
      assert.match(await label({ chats: [hide, hide] }), /unknown/i, `older runtime names, one listing: ${name}`);
    }
    legacy = false;
    // A first workspace list with no array at all cannot name the target either, so only a mixed one reaches attribution.
    assert.match(await label({ workspaces: [(list) => ({ workspaces: [...list, 'x'] }), undefined] }), /unknown/i, 'first listing: workspaces holds a string');
    chats.length = 0;
    fs.unlinkSync(lock(CHAT, rival));
    assert.ok(named(await label()), 'no chat, no rival');

    // The chat is listed, with a lock on an ancestor, only while the runtime is read, and the second chat list is malformed.
    during = () => { chats.push({ id: CHAT, title: 'Chat' }); fs.writeFileSync(lock(CHAT, rival), ''); };
    const missing = () => ({});
    assert.match(await label({ chats: [undefined, missing] }), /unknown/i, 'a chat gained while its list came back malformed');
    during = () => {};
    chats.length = 0;
    fs.unlinkSync(lock(CHAT, rival));
    for (const [name, shape] of Object.entries({ 'no workspaces field': () => ({}), 'workspaces is an object': () => ({ workspaces: {} }) })) {
      assert.match(await label({ workspaces: [undefined, shape] }), /unknown/i, `second listing: ${name}`);
    }
    assert.ok(named(await label({ chats: [undefined, () => ({ sessions: [] })] })), 'a whole empty second list');

    // Each entry must be read whole too: an entry the rows leave out, or a list that says it is not all there, may hide
    // the session holding a lock. Each case is checked on the first listing, on the second alone, and with the older
    // runtime names, which list once.
    const twice = (key, fn) => ({ [key]: [fn, fn] });
    // On the second listing alone, the first is whole but leaves the rival out, as when it was listed late.
    let hidden;
    const unknownEverywhere = async (name, key, fn) => {
      if (hidden) assert.ok(named(await label(twice(key, hidden))), `${name}: whole listings without the rival`);
      for (const [how, s] of [['both listings', twice(key, fn)], ['second listing', { [key]: [hidden, fn] }]]) {
        assert.match(await label(s), /unknown/i, `${how}: ${name}`);
      }
      legacy = true;
      try { assert.match(await label(twice(key, fn)), /unknown/i, `older runtime names: ${name}`); }
      finally { legacy = false; }
    };
    const chatFrames = {
      'partial': (list) => ({ sessions: list, partial: true }),
      'truncated': (list) => ({ sessions: list, truncated: true }),
      'has_more': (list) => ({ sessions: list, has_more: true }),
      'hasMore': (list) => ({ sessions: list, hasMore: true }),
      'next_cursor': (list) => ({ sessions: list, next_cursor: 'page-2' }),
      'nextCursor': (list) => ({ sessions: list, nextCursor: 'page-2' }),
      'error': (list) => ({ sessions: list, error: 'failed' }),
      'error_code': (list) => ({ sessions: list, error_code: 'E_FAIL' }),
      'ok false': (list) => ({ sessions: list, ok: false }),
      'success false': (list) => ({ sessions: list, success: false }),
    };
    const BETA = { id: CHAT, title: 'Beta', isRunning: true };
    const chatEntries = {
      'the running chat has no id': () => ({ title: 'Beta', isRunning: true }),
      'the chat id is not a session id': () => ({ ...BETA, id: 'not a/session' }),
      'the chat id is not a string': () => ({ ...BETA, id: 42 }),
    };
    // Beta, a running chat locked by the second runtime: listed whole it makes two candidates.
    chats.push(BETA);
    fs.writeFileSync(lock(CHAT, rival), '');
    assert.match(await label(), /unknown/i, 'Beta listed whole');
    hidden = (list) => ({ sessions: list.filter((c) => c.id !== CHAT) });
    for (const [name, broken] of Object.entries(chatEntries)) {
      await unknownEverywhere(name, 'chats', (list) => ({ sessions: list.map((c) => (c.id === CHAT ? broken(c) : c)) }));
    }
    for (const [name, fn] of Object.entries(chatFrames)) {
      // The list says it is not all there, and Beta is not in it.
      await unknownEverywhere(`chat list ${name}`, 'chats', (list) => fn(list.filter((c) => c.id !== CHAT)));
    }
    const workspaceFrames = Object.fromEntries(Object.entries(chatFrames).map(([name, fn]) => [name, (list) => {
      const { sessions, ...flags } = fn(list);
      return { workspaces: sessions, ...flags };
    }]));
    chats.length = 0;
    fs.unlinkSync(lock(CHAT, rival));
    hidden = undefined;
    assert.ok(named(await label()), 'without Beta');
    for (const [name, fn] of Object.entries(workspaceFrames)) await unknownEverywhere(`workspace list ${name}`, 'workspaces', fn);
    // A listed workspace, w-wait, locked by the second runtime, hidden by an entry the rows cannot read.
    fs.writeFileSync(lock(WAITING, rival), '');
    assert.match(await label(), /unknown/i, 'w-wait listed whole');
    hidden = (list) => ({ workspaces: list.filter((w) => w.id !== 'w-wait') });
    const wait = (list, fn) => list.map((w) => (w.id === 'w-wait' ? fn(w) : w));
    const workspaceEntries = {
      'its session id is not a session id': (w) => ({ ...w, session: { ...w.session, sessionId: 'not a/session' } }),
      'its session is missing, so maybe not loaded yet': ({ session: _s, ...w }) => w,
    };
    for (const [name, fn] of Object.entries(workspaceEntries)) {
      await unknownEverywhere(name, 'workspaces', (list) => ({ workspaces: wait(list, fn) }));
    }
    // A session the listing calls remote still holds a local lock on the caller's ancestor: not ruled out.
    await unknownEverywhere('a remote session holds a lock on an ancestor', 'workspaces', (list) => ({ workspaces: wait(list, (w) => ({ ...w, hostId: 'far-host' })) }));
    fs.unlinkSync(lock(WAITING, rival));
    // Another field still names w-wait, but a session that is not a record cannot say what other ids it has.
    await unknownEverywhere('its session is not a record', 'workspaces', (list) => ({ workspaces: wait(list, (w) => ({ ...w, activeSessionId: w.session.sessionId, session: 'loading' })) }));
    // A session id a listed entry carries besides its own is a session folder too.
    fs.writeFileSync(lock(CHAT, rival), '');
    await unknownEverywhere('a lock in the folder of a second id of w-wait', 'workspaces', (list) => ({ workspaces: wait(list, (w) => ({ ...w, sessionAliases: [CHAT] })) }));
    // The rows keep the first of two entries with one id, so the second id, on the second entry, would go unread.
    await unknownEverywhere('w-wait listed twice, the second time with a second id', 'workspaces', (list) => ({
      workspaces: [...list, { ...list.find((w) => w.id === 'w-wait'), id: 'w-twice', sessionAliases: [CHAT] }] }));

    // Positive controls: a whole listing names the caller.
    const aliasOwn = (list) => ({ workspaces: list.map((w) => (w.id === 'w-work' ? { ...w, sessionAliases: [CHAT] } : w)) });
    fs.unlinkSync(lock(CHAT, rival));
    fs.writeFileSync(lock(CHAT, runtime), '');
    assert.ok(named(await label(twice('workspaces', aliasOwn))), 'the caller\'s runtime locks two folders of its own session');
    fs.unlinkSync(lock(CHAT, runtime));
    const controls = {
      'a workspace that has no session yet': (list) => ({ workspaces: [...list, { id: 'w-empty', name: 'Empty', session: null, sessionIds: [] }] }),
      'a remote session with no lock': (list) => ({ workspaces: wait(list, (w) => ({ ...w, hostId: 'far-host' })) }),
      'flags that say the list is whole': (list) => ({ workspaces: list, partial: false, truncated: false, has_more: false, next_cursor: null, ok: true, success: true }),
      'an archived workspace sharing a live id': (list) => ({ workspaces: [...list, { ...list.find((w) => w.id === 'w-wait'), id: 'w-old', archivedAt: '2026-01-01T00:00:00Z' }] }),
    };
    for (const [name, fn] of Object.entries(controls)) {
      assert.ok(named(await label(twice('workspaces', fn))), name);
      legacy = true;
      try { assert.ok(named(await label(twice('workspaces', fn))), `older runtime names: ${name}`); }
      finally { legacy = false; }
    }
    assert.ok(named(await label(twice('chats', (list) => ({ sessions: list, has_more: false, next_cursor: '' })))), 'a chat list with no page left');
  });
});

test('caller attribution reads every id an entry supplies, needs exactly one answer of each list, and lets an archived or empty entry veto but never name', async () => {
  const B = 'ab000000-0000-4000-8000-00000000000b';
  const workspaces = sidebar();
  const chats = [];
  // The frames each list request gets on the first and the second listing of a send: a function of the plain list,
  // returning an array of frames, or undefined for the plain answer.
  let plan = { workspaces: [undefined, undefined], chats: [undefined, undefined] };
  const counts = { list_workspaces: 0, list_general_chat_sessions: 0 };
  const frame = (m) => {
    if (!(m.type in counts)) return null;
    const n = counts[m.type]++;
    const ws = m.type === 'list_workspaces';
    const fn = (ws ? plan.workspaces : plan.chats)[Math.min(n, 1)];
    if (fn === undefined) return null;
    const type = ws ? 'workspace_list' : 'general_chat_sessions_list';
    return fn(ws ? workspaces : chats).map((f) => ({ type, ...f }));
  };
  await withCopilot({ workspaces, chats, reply: frame }, async ({ d, home, app }) => {
    histories(d, home);
    d.hostname = () => 'source.invalid';
    const runtime = process.ppid + 1;
    const rival = process.ppid + 2;
    const folder = (id) => path.dirname(d.historyPath(id));
    const lock = (id, pid) => path.join(folder(id), `inuse.${pid}.lock`);
    fs.appendFileSync(d.historyPath(WORKING), entry('tool.execution_start',
      { toolCallId: 'call-brief', toolName: 'bash', arguments: { command: `shepherd send ${IDLE} --message 'Brief' --why handoff` } }));
    const started = 'Mon Dec 21 10:00:00 2026';
    let legacy = false;
    d.listProcesses = async () => [
      { pid: process.ppid, ppid: runtime, startMs: born(1000) },
      { pid: runtime, ppid: rival, startMs: born(2000), processStartRaw: started, command: legacy ? '/bin/copilot' : 'copilot-runtime' },
      { pid: rival, ppid: 1, startMs: born(3000), processStartRaw: started, command: legacy ? '/bin/copilot' : 'copilot-runtime' },
    ];
    d.processExe = async (pid) => (pid === runtime ? '/opt/app/copilot-runtime' : '/opt/other/copilot-runtime');
    d.processField = async () => `${started}\n`;
    const label = async (p = {}) => {
      plan = { workspaces: [undefined, undefined], chats: [undefined, undefined], ...p };
      for (const k of Object.keys(counts)) counts[k] = 0;
      await send(d, { session_id: IDLE, message: 'Brief' });
      return app.received.at(-1).prompt.split('\n')[0];
    };
    const named = (line) => line.includes(WORKING) && !/unknown/i.test(line);
    const list = (fn) => (all) => [{ workspaces: fn(all) }];
    const chatList = (fn) => (all) => [{ sessions: fn(all) }];
    const wait = (fn) => list((all) => all.map((w) => (w.id === 'w-wait' ? fn(w) : w)));
    // Each case on both listings, on the second alone (after a plain first), and with the older runtime names, which list once.
    const everywhere = async (expect, name, key, fn) => {
      const runs = [['both listings', { [key]: [fn, fn] }], ['second listing', { [key]: [undefined, fn] }]];
      for (const [how, p] of runs) expect(await label(p), `${how}: ${name}`);
      legacy = true;
      try { expect(await label({ [key]: [fn, fn] }), `older runtime names: ${name}`); }
      finally { legacy = false; }
    };
    const unknown = (line, name) => assert.match(line, /unknown/i, name);
    const isNamed = (line, name) => assert.ok(named(line), `${name}: ${line}`);
    fs.writeFileSync(lock(WORKING, runtime), '');
    fs.mkdirSync(folder(B), { recursive: true });
    assert.ok(named(await label()), 'plain listing');

    // 1. Every id a rival entry supplies is a place its lock may be, even one the rows drop as equal to another id.
    fs.writeFileSync(lock(B, rival), '');
    isNamed(await label(), 'B is no listed session\'s id');
    const rivalIds = {
      'sessionAliases': (w) => ({ ...w, sessionAliases: [B] }),
      'sessionAliases and projectSessionId': (w) => ({ ...w, sessionAliases: [B], projectSessionId: B }),
      'projectSessionId': (w) => ({ ...w, projectSessionId: B }),
      'workspace id': (w) => ({ ...w, id: B }),
      'sessionAliases and workspace id': (w) => ({ ...w, id: B, sessionAliases: [B] }),
      'sessionIds and workspace id': (w) => ({ ...w, id: B, sessionIds: [B] }),
      'session id': (w) => ({ ...w, session: { ...w.session, id: B } }),
      'session projectSessionId': (w) => ({ ...w, session: { ...w.session, projectSessionId: B } }),
      'session aliases': (w) => ({ ...w, session: { ...w.session, aliases: [B] } }),
    };
    for (const [name, fn] of Object.entries(rivalIds)) await everywhere(unknown, `a rival's lock under its ${name}`, 'workspaces', wait(fn));
    chats.push({ id: 'ac000000-0000-4000-8000-00000000000c', title: 'Beta', projectSessionId: B });
    await everywhere(unknown, 'a rival chat\'s lock under its projectSessionId', 'chats', chatList((all) => all));
    chats.length = 0;
    fs.unlinkSync(lock(B, rival));
    // The caller's runtime holds a lock only under an id other than its session's own: that cannot name it.
    fs.renameSync(lock(WORKING, runtime), lock(B, runtime));
    const mine = (fn) => list((all) => all.map((w) => (w.id === 'w-work' ? fn(w) : w)));
    await everywhere(unknown, 'the caller\'s lock only under its projectSessionId', 'workspaces', mine((w) => ({ ...w, projectSessionId: B })));
    await everywhere(unknown, 'the caller\'s lock only under its alias', 'workspaces', mine((w) => ({ ...w, sessionAliases: [B] })));
    fs.renameSync(lock(B, runtime), lock(WORKING, runtime));
    for (const [name, fn] of Object.entries({ 'a projectSessionId with no lock': (w) => ({ ...w, projectSessionId: B }), 'an alias with no lock': (w) => ({ ...w, sessionAliases: [B], sessionIds: [] }) })) {
      await everywhere(isNamed, `the caller's ${name}`, 'workspaces', mine(fn));
    }
    // Runtime ids that are supplied but malformed are not read past.
    const malformed = {
      'sessionAliases is a string': (w) => ({ ...w, sessionAliases: B }),
      'sessionAliases holds a number': (w) => ({ ...w, sessionAliases: [B, 7] }),
      'sessionIds holds null': (w) => ({ ...w, sessionIds: [null] }),
      'copilotSessionId is a number beside a good sessionId': (w) => ({ ...w, session: { ...w.session, copilotSessionId: 42 } }),
      'session aliases is an object': (w) => ({ ...w, session: { ...w.session, aliases: { 0: B } } }),
      'projectSessionId is empty': (w) => ({ ...w, projectSessionId: '' }),
      'workspace id is not a session id': (w) => ({ ...w, id: 'w wait' }),
    };
    for (const [name, fn] of Object.entries(malformed)) await everywhere(unknown, name, 'workspaces', wait(fn));
    chats.push({ id: 'ac000000-0000-4000-8000-00000000000c', title: 'Beta' });
    isNamed(await label(), 'a chat with good ids');
    for (const [name, fn] of Object.entries({ 'chat sessionAliases is a string': (c) => ({ ...c, sessionAliases: B }), 'chat copilotSessionId is a number beside a good id': (c) => ({ ...c, copilotSessionId: 42 }) })) {
      await everywhere(unknown, name, 'chats', chatList((all) => all.map(fn)));
    }
    chats.length = 0;

    // 2. Exactly one answer of each list. The rows still read as before; only attribution needs one.
    fs.writeFileSync(lock(WAITING, rival), '');
    unknown(await label(), 'w-wait, locked by the rival, listed once');
    const without = (all) => all.filter((w) => w.id !== 'w-wait');
    const twoAnswers = {
      'without the rival, then with it': (all) => [{ workspaces: without(all) }, { workspaces: all }],
      'with the rival, then without it': (all) => [{ workspaces: all }, { workspaces: without(all) }],
      'without the rival, then a failed one with it': (all) => [{ workspaces: without(all) }, { workspaces: all, ok: false }],
      'a failed one with the rival, then without it': (all) => [{ workspaces: all, ok: false }, { workspaces: without(all) }],
      'the same answer twice': (all) => [{ workspaces: without(all) }, { workspaces: without(all) }],
    };
    for (const [name, fn] of Object.entries(twoAnswers)) await everywhere(unknown, `two workspace answers, ${name}`, 'workspaces', fn);
    await everywhere(unknown, 'a workspace answer for another request', 'workspaces', (all) => [{ workspaces: without(all), request_id: 'another' }]);
    fs.unlinkSync(lock(WAITING, rival));
    // The rival locks a chat that only one of two chat answers lists: whichever comes first, the caller is unknown.
    const C = 'ad000000-0000-4000-8000-00000000000d';
    fs.mkdirSync(folder(C), { recursive: true });
    fs.writeFileSync(lock(C, rival), '');
    const rivalChat = { id: C, title: 'Rival' };
    unknown(await label({ chats: [() => [{ sessions: [rivalChat] }], () => [{ sessions: [rivalChat] }]] }), 'the rival chat listed once');
    isNamed(await label({ chats: [() => [{ sessions: [] }], () => [{ sessions: [] }]] }), 'the rival chat not listed');
    const twoChats = {
      'without the rival chat, then with it': () => [{ sessions: [] }, { sessions: [rivalChat] }],
      'without the rival chat, then a failed one with it': () => [{ sessions: [] }, { sessions: [rivalChat], ok: false }],
      'the same empty answer twice': () => [{ sessions: [] }, { sessions: [] }],
    };
    // Both chat answers come ahead of the workspace answer, so both are in when the exchange ends. One that comes after
    // both lists are in is not waited for.
    const chatsFirst = (fn) => (all) => [...fn().map((f) => ({ type: 'general_chat_sessions_list', ...f })), { workspaces: all }];
    const none = () => [];
    for (const [name, fn] of Object.entries(twoChats)) {
      for (const [how, p] of [['both listings', { workspaces: [chatsFirst(fn), chatsFirst(fn)], chats: [none, none] }], ['second listing', { workspaces: [undefined, chatsFirst(fn)], chats: [undefined, none] }]]) {
        unknown(await label(p), `${how}: two chat answers, ${name}`);
      }
      legacy = true;
      try { unknown(await label({ workspaces: [chatsFirst(fn), chatsFirst(fn)], chats: [none, none] }), `older runtime names: two chat answers, ${name}`); }
      finally { legacy = false; }
    }
    isNamed(await label({ workspaces: [chatsFirst(() => [{ sessions: [] }]), chatsFirst(() => [{ sessions: [] }])], chats: [none, none] }), 'one chat answer ahead of the workspaces');
    fs.unlinkSync(lock(C, rival));

    // 3. An entry that holds no live session never names a caller, and vetoes when it shows activity of its own.
    const archived = { id: 'w-old', name: 'Old', archivedAt: '2026-01-01T00:00:00Z', session: { sessionId: B, isRunning: false } };
    const plus = (extra) => list((all) => [...all, extra]);
    await everywhere(isNamed, 'an archived workspace, not running and unlocked', 'workspaces', plus(archived));
    await everywhere(unknown, 'an archived workspace marked running', 'workspaces', plus({ ...archived, session: { ...archived.session, isRunning: true } }));
    await everywhere(unknown, 'an archived workspace marked running on the workspace', 'workspaces', plus({ ...archived, isRunning: true }));
    await everywhere(unknown, 'an archived chat marked running', 'chats', () => [{ sessions: [{ id: B, title: 'Old chat', archivedAt: '2026-01-01T00:00:00Z', isRunning: true }] }]);
    await everywhere(unknown, 'a workspace with no session marked running', 'workspaces', plus({ id: 'w-empty', session: null, isRunning: true }));
    fs.writeFileSync(lock(B, rival), '');
    await everywhere(unknown, 'an archived workspace whose id the rival locks', 'workspaces', plus(archived));
    await everywhere(unknown, 'an archived chat whose id the rival locks', 'chats', () => [{ sessions: [{ id: B, title: 'Old chat', archivedAt: '2026-01-01T00:00:00Z' }] }]);
    await everywhere(unknown, 'a workspace with no session whose id the rival locks', 'workspaces', plus({ id: B, session: null }));
    fs.unlinkSync(lock(B, rival));
    // An archived entry under the caller's own live id: the lock there is the live session's.
    await everywhere(isNamed, 'an archived entry sharing the caller\'s live id', 'workspaces', plus({ ...archived, session: { sessionId: WORKING, isRunning: false } }));
    // An archived entry is never named, even when the caller's runtime locks it alone.
    fs.renameSync(lock(WORKING, runtime), lock(B, runtime));
    await everywhere(unknown, 'the caller\'s runtime locks only an archived session', 'workspaces', plus(archived));
    fs.renameSync(lock(B, runtime), lock(WORKING, runtime));

    // The same ids and marks are read on the entry and on its immediate session, for workspaces and chats alike.
    const BETA = 'ae000000-0000-4000-8000-00000000000e';
    fs.writeFileSync(lock(B, rival), '');
    const rivalChats = {
      'its plain id': { id: B, title: 'Beta' },
      'its session\'s sessionId': { id: BETA, title: 'Beta', session: { sessionId: B } },
      'its session\'s copilotSessionId': { id: BETA, title: 'Beta', session: { copilotSessionId: B } },
      'its session\'s aliases': { id: BETA, title: 'Beta', session: { aliases: [B] } },
    };
    for (const [name, chat] of Object.entries(rivalChats)) await everywhere(unknown, `a rival chat locked under ${name}`, 'chats', () => [{ sessions: [chat] }]);
    const rivalWorkspaces = {
      'copilotSessionId on the workspace': (w) => ({ ...w, copilotSessionId: B }),
      'aliases on the workspace': (w) => ({ ...w, aliases: [B] }),
      'activeSessionId on its session': (w) => ({ ...w, session: { ...w.session, activeSessionId: B } }),
    };
    for (const [name, fn] of Object.entries(rivalWorkspaces)) await everywhere(unknown, `a rival workspace locked under its ${name}`, 'workspaces', wait(fn));
    await everywhere(unknown, 'a workspace with session null and a copilotSessionId', 'workspaces', plus({ id: 'w-x', session: null, copilotSessionId: B }));
    fs.unlinkSync(lock(B, rival));
    // Contradictory or malformed, with no lock anywhere: still unknown, not read as empty or as remote.
    await everywhere(unknown, 'an unlocked workspace with session null and a copilotSessionId', 'workspaces', plus({ id: 'w-x', session: null, copilotSessionId: B }));
    await everywhere(unknown, 'an unlocked workspace whose hostId is not text', 'workspaces', wait((w) => ({ ...w, hostId: 7 })));
    await everywhere(unknown, 'an object location identifies a remote drain peer but not its caller locks', 'workspaces',
      wait((w) => ({ ...w, hostId: 'other', session: { ...w.session, executionLocation: { remote: { host_id: 'other' } } } })));
    await everywhere(unknown, 'an unlocked chat whose session\'s executionLocation is empty', 'chats', () => [{ sessions: [{ id: BETA, title: 'Beta', session: { executionLocation: '' } }] }]);
    await everywhere(unknown, 'an archived chat whose session is running', 'chats', () => [{ sessions: [{ id: B, title: 'Old chat', archivedAt: '2026-01-01T00:00:00Z', session: { isRunning: true } }] }]);
    // The caller's own entry, with its own lock, marked archived or remote on either level: it cannot be named.
    const callerMarks = {
      'archivedAt on its session': (w) => ({ ...w, session: { ...w.session, archivedAt: '2026-01-01T00:00:00Z' } }),
      'isArchived on the workspace': (w) => ({ ...w, isArchived: true }),
      'archived on the workspace': (w) => ({ ...w, archived: true }),
      'isArchived on its session': (w) => ({ ...w, session: { ...w.session, isArchived: true } }),
      'hostId on its session': (w) => ({ ...w, session: { ...w.session, hostId: 'far-host' } }),
      'executionLocation on the workspace': (w) => ({ ...w, executionLocation: 'cloud' }),
      'a hostId that is not text': (w) => ({ ...w, hostId: 7 }),
      'an empty executionLocation': (w) => ({ ...w, session: { ...w.session, executionLocation: '' } }),
    };
    for (const [name, fn] of Object.entries(callerMarks)) await everywhere(unknown, `the caller with ${name}`, 'workspaces', mine(fn));
    // Controls: marks that say local, a remote session with no lock, a chat whose session holds only its automation, and
    // a chat with session null, all leave the caller named.
    await everywhere(isNamed, 'the caller marked local on both levels', 'workspaces', mine((w) => ({ ...w, hostId: 'local', executionLocation: 'local', session: { ...w.session, hostId: 'local', executionLocation: 'local' } })));
    await everywhere(isNamed, 'an unlocked workspace remote on its session', 'workspaces', wait((w) => ({ ...w, session: { ...w.session, hostId: 'far-host' } })));
    await everywhere(isNamed, 'an automation-only chat', 'chats', () => [{ sessions: [{ id: BETA, title: 'Beta', session: { sessionAutomation: { prompt: 'p' } } }] }]);
    await everywhere(isNamed, 'a chat with session null', 'chats', () => [{ sessions: [{ id: BETA, title: 'Beta', session: null }] }]);
    await everywhere(isNamed, 'an archived chat, not running, unlocked', 'chats', () => [{ sessions: [{ id: B, title: 'Old chat', archivedAt: '2026-01-01T00:00:00Z', session: { isRunning: false } }] }]);

    // A workspace with session null supplies no session id but its own id: not one the rows would fall back to, and not
    // even one equal to its id.
    const sessionless = {
      'a sessionId naming the caller\'s session': (w) => ({ ...w, session: null, sessionId: WORKING }),
      'an activeSessionId naming the caller\'s session': (w) => ({ ...w, session: null, activeSessionId: WORKING }),
    };
    for (const [name, fn] of Object.entries(sessionless)) await everywhere(unknown, `the caller's workspace with session null and ${name}`, 'workspaces', mine(fn));
    const equalIds = {
      'a projectSessionId equal to its id': { id: 'w-x', session: null, projectSessionId: 'w-x' },
      'sessionAliases holding its id': { id: 'w-x', session: null, sessionAliases: ['w-x'] },
      'sessionIds holding its id': { id: 'w-x', session: null, sessionIds: ['w-x'] },
      'a copilotSessionId equal to its id': { id: 'w-x', session: null, copilotSessionId: 'w-x' },
    };
    for (const [name, w] of Object.entries(equalIds)) await everywhere(unknown, `a workspace with session null and ${name}`, 'workspaces', plus(w));
    for (const [name, w] of Object.entries({ 'no id lists': { id: 'w-x', session: null }, 'empty and null id lists': { id: 'w-x', session: null, sessionAliases: [], sessionIds: null, aliases: [] } })) {
      await everywhere(isNamed, `a truly empty workspace with ${name}`, 'workspaces', plus(w));
    }
    // An entry with no live session says it is not running only with isRunning absent or false, on either level.
    const notBoolean = { 'the number 1': 1, 'the text true': 'true', 'an object': {}, 'null': null };
    for (const [name, value] of Object.entries(notBoolean)) {
      await everywhere(unknown, `an archived workspace whose isRunning is ${name}`, 'workspaces', plus({ ...archived, isRunning: value }));
      await everywhere(unknown, `an archived workspace whose session's isRunning is ${name}`, 'workspaces', plus({ ...archived, session: { ...archived.session, isRunning: value } }));
      await everywhere(unknown, `an archived chat whose isRunning is ${name}`, 'chats', () => [{ sessions: [{ id: B, title: 'Old chat', archivedAt: '2026-01-01T00:00:00Z', isRunning: value }] }]);
      await everywhere(unknown, `an archived chat whose session's isRunning is ${name}`, 'chats', () => [{ sessions: [{ id: B, title: 'Old chat', archivedAt: '2026-01-01T00:00:00Z', session: { isRunning: value } }] }]);
      await everywhere(unknown, `a workspace with no session whose isRunning is ${name}`, 'workspaces', plus({ id: 'w-x', session: null, isRunning: value }));
    }
    await everywhere(isNamed, 'a workspace with no session and isRunning false', 'workspaces', plus({ id: 'w-x', session: null, isRunning: false }));
    assert.ok(named(await label()), 'plain listing again');
  });
});

test('readInuseLockPids lists none for a missing folder; strict throws for one it cannot read, and the default still lists none', async (t) => {
  const { readInuseLockPids } = await import('../src/abrupt-recovery.mjs');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'locks-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const id = 'a9000000-0000-4000-8000-000000000009';
  const dir = path.join(home, 'session-state', id);
  for (const strict of [false, true]) assert.deepEqual(readInuseLockPids(home, id, { strict }), [], 'no folder: no locks');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'inuse.4242.lock'), '');
  fs.writeFileSync(path.join(dir, 'inuse.x.lock'), '');
  for (const strict of [false, true]) assert.deepEqual(readInuseLockPids(home, id, { strict }), [4242]);
  fs.rmSync(dir, { recursive: true });
  fs.writeFileSync(dir, '');
  assert.deepEqual(readInuseLockPids(home, id), [], 'the default reader, used by recovery, is unchanged');
  assert.throws(() => readInuseLockPids(home, id, { strict: true }), { code: 'ENOTDIR' });
  assert.deepEqual(readInuseLockPids(home, '../x'), []);
  assert.throws(() => readInuseLockPids(home, '../x', { strict: true }), { code: 'EINVAL' });
  assert.throws(() => readInuseLockPids(null, id, { strict: true }), { code: 'EINVAL' });
});

test('a runtime read from the raw ps table is judged by its own executable, never by the name column', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, home, app }) => {
    histories(d, home);
    d.hostname = () => 'source.invalid';
    const runtime = process.ppid + 1;
    fs.writeFileSync(path.join(path.dirname(d.historyPath(WORKING)), `inuse.${runtime}.lock`), '');
    fs.appendFileSync(d.historyPath(WORKING), entry('tool.execution_start',
      { toolCallId: 'call-raw', toolName: 'bash', arguments: { command: `shepherd send ${IDLE} --message 'Brief' --why handoff` } }));
    // `ps -A -ww -o pid=,ppid=,pgid=,stat=,lstart=,comm=` lines in UTC, five spaces before the name column: the calling
    // shell, then its parent runtime. Then that runtime's executable on disk and `ps -o lstart= -p <pid>`, as given.
    const started = new Date(Date.now() - 60_000);
    const lstart = started.toUTCString().replace(/^(\w{3}), (\d{2}) (\w{3}) (\d{4}) (\S+) GMT$/, (_, day, date, month, year, time) => `${day} ${month} ${String(Number(date)).padStart(2)} ${time} ${year}`);
    const table = (comm) => [
      `${String(process.ppid).padStart(5)} ${String(runtime).padStart(5)} ${String(process.ppid).padStart(5)} S    ${lstart}     /bin/zsh`,
      `${String(runtime).padStart(5)}     1 ${String(runtime).padStart(5)} S    ${lstart}     ${comm}`,
    ].join('\n');
    const reads = [];
    const label = async (comm, own = {}) => {
      reads.length = 0;
      d.listProcesses = async () => parseProcessTable(table(comm));
      d.processExe = async (pid) => {
        reads.push([pid, 'exe']);
        if (own.exe === null) throw Object.assign(new Error('unreadable'), { code: 'ENOENT' });
        return own.exe ?? '/opt/app/copilot-runtime';
      };
      d.processField = async (pid, field) => {
        reads.push([pid, field]);
        if (own.fail) throw Object.assign(new Error('ps failed'), { code: 'EPERM' });
        return own.lstart ?? `${lstart}    \n`;
      };
      await send(d, { session_id: IDLE, message: 'Brief' });
      return app.received.at(-1).prompt.split('\n')[0];
    };
    const named = (line) => line.includes(WORKING) && !/unknown/i.test(line);
    assert.equal(parseProcessTable(table('copilot-runtime')).length, 2, 'the synthetic table parses');

    // Whatever argv[0] the name column shows, the executable on disk and the start time settle it.
    for (const comm of ['/opt/app/copilot-runtime', 'copilot-runtime', './copilot-runtime', ' copilot-runtime', '\u00a0copilot-runtime',
      '/opt/app/copilot-runtime ', 'renamed-by-argv0']) {
      assert.ok(named(await label(comm)), JSON.stringify(comm));
      assert.deepEqual(reads, [[runtime, 'exe'], [runtime, 'lstart']], JSON.stringify(comm));
    }
    // A name column of copilot-runtime from something else: an argv[0] set to that path, a leading space or a no-break
    // space the table absorbed, or a longer name Linux cut to 15 characters. The executable shows it.
    for (const [comm, exe] of [['/opt/app/copilot-runtime', '/bin/sleep'], ['/opt/app/copilot-runtime', '/opt/app/copilot-runtime-helper'],
      [' copilot-runtime', '/opt/app/ copilot-runtime'], ['  copilot-runtime', '/opt/app/  copilot-runtime'],
      ['\u00a0copilot-runtime', '/opt/app/\u00a0copilot-runtime'], ['\tcopilot-runtime', '/opt/app/\tcopilot-runtime'],
      ['copilot-runtime', '/opt/app/copilot-runtime-helper'], ['copilot-runtime', '/opt/app/copilot-runtimes'], ['copilot-runtime', '/opt/app/Copilot-Runtime']]) {
      if (comm !== '/opt/app/copilot-runtime') assert.equal(parseProcessTable(table(comm))[1].command, 'copilot-runtime', `${JSON.stringify(comm)} reads as the bare name in the table`);
      assert.match(await label(comm, { exe }), /unknown/i, `${JSON.stringify(comm)} running ${JSON.stringify(exe)}`);
    }
    // An executable that cannot be read as an absolute path to exactly that file, from the process that started when the
    // table says, is unknown.
    for (const own of [{ exe: null }, { exe: 'copilot-runtime' }, { exe: '/opt/app/copilot-runtime (deleted)' }, { exe: '/opt/copilot-runtime/' },
      { exe: '/opt/app/copilot-runtime ' }, { lstart: 'Thu Jan  1 00:00:00 1970\n' }, { lstart: '' }, { fail: true }]) {
      assert.match(await label('copilot-runtime', own), /unknown/i, JSON.stringify(own));
    }
    // The existing names keep reading the trimmed column, as before, with no further read.
    for (const comm of ['/usr/local/bin/node ', 'copilot\t', 'Copilot-CLI', ' node']) {
      assert.ok(named(await label(comm)), JSON.stringify(comm));
      assert.deepEqual(reads, []);
    }
  });
});

test('readProcessExe takes only a path proc_pidpath printed as one JSON string, and anything else is unread', async (t) => {
  const { readProcessExe } = await import('../src/abrupt-recovery.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pidpath-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // A pretend osascript that records its arguments and prints what it is told: no /proc, so this is the macOS route.
  const fake = path.join(dir, 'osascript');
  const out = path.join(dir, 'out');
  fs.writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$@" > '${dir}/args'\ncat '${out}'\n[ -f '${dir}/fail' ] && exit 1\nexit 0\n`, { mode: 0o755 });
  const read = (printed, { fail = false } = {}) => {
    fs.writeFileSync(out, printed);
    if (fail) fs.writeFileSync(path.join(dir, 'fail'), ''); else fs.rmSync(path.join(dir, 'fail'), { force: true });
    return readProcessExe(4242, { proc: path.join(dir, 'no-proc'), osascript: fake });
  };
  assert.equal(await read('"/opt/app/copilot-runtime"\n'), '/opt/app/copilot-runtime');
  const args = fs.readFileSync(path.join(dir, 'args'), 'utf8').split('\n');
  assert.deepEqual([args[0], args[1], args[2]], ['-l', 'JavaScript', '-e']);
  assert.ok(args.join('\n').includes('proc_pidpath'));
  assert.equal(args.at(-2), '4242', 'the pid is its own argument, never part of the script');
  for (const printed of ['/opt/app/copilot-runtime\n', '"/opt/app/copilot-runtime"\n"/bin/sleep"\n', '42\n', 'null\n', '""\n', '\n', '[object Ref]\n']) {
    await assert.rejects(read(printed), JSON.stringify(printed));
  }
  await assert.rejects(read('"/opt/app/copilot-runtime"\n', { fail: true }), 'a failed call is unread, whatever it printed');
  await assert.rejects(readProcessExe(4242, { proc: path.join(dir, 'no-proc'), osascript: path.join(dir, 'missing') }), { code: 'ENOENT' });
  await assert.rejects(readProcessExe(0), 'a pid that is not positive');
});

test('the single reads match this process: its start time from ps, and its executable on disk', async () => {
  const { readProcessExe, readProcessField } = await import('../src/abrupt-recovery.mjs');
  const [self] = parseProcessTable((await new Promise((resolve) => execFile('ps', ['-A', '-ww', '-o', 'pid=,ppid=,pgid=,stat=,lstart=,comm='],
    { env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } }, (_, out) => resolve(out)))).split('\n').filter((l) => Number(l.trim().split(/\s+/)[0]) === process.pid).join('\n'));
  const lstart = await readProcessField(process.pid, 'lstart');
  assert.equal(lstart.replace(/\s+/g, ' ').trim(), self.processStartRaw);
  await assert.rejects(readProcessField(process.pid, 'comm'), 'only the start time is read alone');
  assert.equal(await readProcessExe(process.pid), fs.realpathSync(process.execPath));
  // A child started with argv[0] set to a copilot-runtime path: ps shows that path, the executable read does not.
  const sleep = ['/bin/sleep', '/usr/bin/sleep'].find((p) => fs.existsSync(p));
  const child = spawn(sleep, ['30'], { argv0: '/fake/dir/copilot-runtime', stdio: 'ignore' });
  try {
    await new Promise((resolve) => child.once('spawn', resolve));
    let shown = '';
    for (let i = 0; i < 50 && !shown.includes('copilot-runtime'); i++) {
      shown = await new Promise((resolve) => execFile('ps', ['-o', 'args=', '-p', String(child.pid)], (_, out) => resolve(String(out))));
      if (!shown.includes('copilot-runtime')) await new Promise((r) => setTimeout(r, 20));
    }
    assert.match(shown, /^\/fake\/dir\/copilot-runtime/, 'ps shows the argv[0] it was given');
    assert.equal(await readProcessExe(child.pid), fs.realpathSync(sleep));
  } finally { child.kill(); }
  await new Promise((resolve) => (child.exitCode !== null || child.signalCode !== null ? resolve() : child.once('exit', resolve)));
  await assert.rejects(readProcessExe(child.pid), 'a process that has gone cannot be read');
});

test('a keyed wait keeps the original attribution after its caller exits', async () => {
  let file;
  await withCopilot({ workspaces: sidebar(), reply: (m) => {
    if (m.type === 'send_message') fs.appendFileSync(file, entry('user.message', { content: m.prompt, requestId: m.request_id, interactionId: 'r1' }) + turn('r1', 'Answer'));
  } }, async ({ d, home, app }) => {
    histories(d, home);
    file = d.historyPath(IDLE);
    const lock = path.join(path.dirname(d.historyPath(WORKING)), `inuse.${process.ppid}.lock`);
    fs.writeFileSync(lock, '');
    d.listProcesses = async () => [{ pid: process.ppid, ppid: 1, startMs: at(1000), command: 'node' }];
    d.hostname = () => 'source.invalid';
    const input = { session_id: IDLE, message: 'Question', idempotency_key: 'question', wait: true, timeout_ms: 1000 };
    fs.appendFileSync(d.historyPath(WORKING), entry('tool.execution_start', { toolCallId: 'send-once', toolName: 'bash', arguments: { command: `shepherd send ${IDLE} --message Question --wait --timeout 1s --idempotency-key question --why handoff` } }));
    const result = await send(d, input);
    assert.equal(result.reply?.text, 'Answer');
    assert.ok(app.received.at(-1).prompt.includes(WORKING));
    const same = await send(d, input);
    assert.equal(same.reused, true);
    assert.deepEqual(same.reply, result.reply);
    fs.unlinkSync(lock);
    const otherLock = path.join(path.dirname(d.historyPath(WAITING)), `inuse.${process.ppid}.lock`);
    fs.writeFileSync(otherLock, '');
    for (const command of [
      `shepherd --json=true send ${IDLE} --message Question --wait=true --timeout 1s --idempotency-key question --why handoff`,
      'shepherd send --input - --why handoff',
    ]) {
      writeHistory(home, WAITING, [{ type: 'tool.execution_start', data: { toolCallId: 'another-send', toolName: 'bash', arguments: { command } }, at: Date.now() }]);
      const conflict = await send(d, input);
      assert.equal(conflict.delivery_state, 'not_sent', command);
      assert.equal(conflict.reply, undefined);
      assert.equal(conflict.request_id, undefined);
    }
    fs.unlinkSync(otherLock);
    const again = await send(d, input);
    assert.equal(again.reused, true);
    assert.deepEqual(again.reply, result.reply);
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
  });
});

test('a different runtime losing a concurrent reservation cannot read its winner even with an opaque command', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, home, app }) => {
    const args = { session_id: IDLE, message: 'Brief', idempotency_key: 'collision' };
    const caller = (id, pid, command) => {
      const file = writeHistory(home, id, [{ type: 'tool.execution_start', data: { toolCallId: 'send', toolName: 'bash', arguments: { command } }, at: Date.now() }]);
      fs.writeFileSync(path.join(path.dirname(file), `inuse.${pid}.lock`), '');
      return { ...d, hostname: () => 'source.invalid', listProcesses: async () => [
        { pid: process.ppid, ppid: pid, startMs: at(1000) }, { pid, ppid: 1, startMs: at(2000), command: 'copilot' },
      ] };
    };
    const first = caller(WORKING, process.ppid + 1, `shepherd send ${IDLE} --message Brief --idempotency-key collision --why handoff`);
    const second = caller(WAITING, process.ppid + 2, 'shepherd send --input - --why handoff');
    let winner;
    second.exchange = async (...params) => {
      // Publish the other caller's receipt after the initial miss and before reserve().
      winner ??= await send(first, args);
      return d.exchange(...params);
    };
    const loser = await send(second, args);
    assert.equal(winner.sender.session_id, WORKING);
    assert.equal(loser.delivery_state, 'not_sent');
    assert.equal(loser.request_id, undefined);
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
  });
});

test('a forwarded key binds the originating machine and session, not the title or per-attempt call ID', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, app }) => {
    const source = { session_id: WORKING, machine: 'source.invalid', name: 'Source', send_id: 'first' };
    const request = { session_id: IDLE, idempotency_key: 'shared', message: 'Question' };
    const first = await send(d, { ...request, forwarded: source });
    for (const change of [{ machine: 'other.invalid' }, { session_id: WAITING }]) {
      const conflict = await send(d, { ...request, forwarded: { ...source, ...change } });
      assert.equal(conflict.delivery_state, 'not_sent');
      assert.equal(conflict.request_id, undefined);
    }
    const retry = await send(d, { ...request, forwarded: { ...source, name: 'Renamed', send_id: 'retry' } });
    assert.equal(retry.reused, true);
    assert.equal(retry.request_id, first.request_id);
    assert.deepEqual(retry.sender, first.sender);
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
  });
});

test('two pre-upgrade forwarded enqueue receipts cannot both claim an ID-less answer on replay', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, home, app, state }) => {
    const sender = { session_id: WORKING, machine: 'source.invalid', name: 'Source', send_id: 'same-call', unverified: true };
    const label = agentLabel(sender);
    const content = `${label}\nQuestion`;
    const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const file = writeHistory(home, IDLE, []);
    const { dev, ino, size } = fs.statSync(file);
    const dir = path.join(state, 'send-receipts');
    fs.mkdirSync(dir, { recursive: true });
    for (const key of ['a', 'b']) {
      fs.writeFileSync(path.join(dir, `${hash(key)}.json`), JSON.stringify({
        fingerprint: hash([home, IDLE, 'Question', 'enqueue', false]),
        result: { ok: true, status: 'accepted', delivery_state: 'accepted', request_id: key, message_id: `msg-${key}`, session_id: IDLE,
          sender, prompt_sha256: createHash('sha256').update(content).digest('hex'), sent_at: new Date().toISOString() },
        cursor: { identity: `${dev}:${ino}`, offset: size, timeoutMs: 1000, label },
      }));
    }
    const retry = (key) => send(d, { session_id: IDLE, message: 'Question', delivery_mode: 'enqueue', idempotency_key: key, wait: true, forwarded: sender });
    fs.appendFileSync(file, entry('user.message', { content, interactionId: 'unknown' }) + turn('unknown', 'Unattributed'));
    for (const key of ['a', 'b']) {
      const replay = await retry(key);
      assert.deepEqual([replay.reused, replay.request_id, replay.delivery_state, replay.reply_state, replay.reply], [true, key, 'accepted', 'unavailable', undefined]);
    }
    fs.appendFileSync(file, entry('user.message', { content, requestId: 'b', interactionId: 'identified' }) + turn('identified', 'Only for B'));
    assert.equal((await retry('a')).reply, undefined);
    assert.equal((await retry('b')).reply?.text, 'Only for B');
    assert.equal(app.received.length, 0);
  });
});

test('every agent label keeps the answer here and lets a ruling reach the session it names', () => {
  const sender = { session_id: IDLE, send_id: 'call-1', name: 'Asker', machine: 'mac-a' };
  for (const label of [agentLabel(null), agentLabel(sender), agentLabel({ ...sender, unverified: true })]) {
    assert.match(label, /Answer here, in this session/);
    assert.match(label, /gives another session something to do, tell that session too/);
    assert.doesNotMatch(label, /do not message another session/);
  }
});

test('a receipt from before sender attribution still reads its original reply without dispatching', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, home, app, state }) => {
    const original = '[From Ouroboros, another agent, not the owner. Answer here, in this session; do not message another session with the answer.]\nQuestion';
    const file = writeHistory(home, IDLE, []);
    fs.appendFileSync(file, entry('user.message', { content: original, requestId: 'old-request', interactionId: 'run' }) + turn('run', 'Original reply'));
    const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const dir = path.join(state, 'send-receipts');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${hash('legacy')}.json`), JSON.stringify({
      fingerprint: hash([home, IDLE, 'Question', 'immediate', false]),
      result: { ok: true, status: 'accepted', delivery_state: 'accepted', request_id: 'old-request', session_id: IDLE, sent_at: new Date().toISOString() },
      cursor: { offset: 0, timeoutMs: 1000 },
    }));
    const result = await send(d, { session_id: IDLE, message: 'Question', idempotency_key: 'legacy', wait: true });
    assert.equal(result.reused, true);
    assert.equal(result.reply?.text, 'Original reply');
    assert.equal(app.received.length, 0);
  });
});

test('a handoff keeps its source across two apps and can be checked against the source tool event without sending again', async () => {
  const source = lane('source', WORKING);
  await withCopilot({ workspaces: [source] }, async ({ d, home, app }) => {
    const target = 'destination.invalid';
    const message = 'Read ~/notes';
    const command = `shepherd send ${IDLE} --via ${target} --message '${message}' --why 'handoff' --wait --idempotency-key one --json`;
    const tool = { toolCallId: 'call-1', toolName: 'bash', arguments: { command, mode: 'async' } };
    const history = writeHistory(home, WORKING, [{ type: 'tool.execution_start', data: tool, at: at(1000) }]);
    fs.appendFileSync(history, entry('tool.execution_complete', { toolCallId: tool.toolCallId, result: 'shellId: 7' }));
    fs.writeFileSync(path.join(path.dirname(history), `inuse.${process.ppid}.lock`), '');
    d.listProcesses = async () => [{ pid: process.ppid, ppid: 1, startMs: at(2000), command: 'copilot' }];
    d.hostname = () => 'source.invalid';
    let file;
    await withCopilot({ workspaces: [lane('target', IDLE)], reply: (m) => {
      if (m.type === 'send_message') fs.appendFileSync(file, entry('user.message', { content: m.prompt, requestId: m.request_id, interactionId: 'run' }));
    } }, async ({ d: remote, app: receiver }) => {
      remote.hostname = () => target;
      file = writeHistory(remote.copilotHome, IDLE, []);
      let handoff, wire;
      d.ssh = async (host, input) => {
        assert.equal(host, target);
        handoff = JSON.parse(input).handoff;
        const result = await send(remote, toolArgs('send', { input }));
        wire = { exit: result.ok ? 0 : 1, output: JSON.stringify(result) };
        return wire;
      };
      const check = (host, ref) => runOperation('messages', { session_id: WORKING, sent: ref }, host);
      let observed;
      remote.sleep = async () => {
        const [received] = (await messages(remote, IDLE)).messages;
        const [, id, ref] = /shepherd messages ([\w-]+) --sent ([\w-]+)/.exec(received.text);
        observed = await runOperation('messages', toolArgs('messages', { id, sent: ref }), d);
        const matches = observed.via === target && observed.to === IDLE && observed.prompt_sha256 === received.prompt_sha256;
        fs.appendFileSync(file, turn('run', matches ? 'Answer' : 'Unverifiable'));
      };
      const args = { session_id: IDLE, via: target, message, wait: true, idempotency_key: 'one' };
      const result = await send(d, args);
      assert.equal(result.delivery_state, 'accepted', result.error);
      assert.equal(handoff.unverified_replay_hint, undefined, 'the source is already present');
      assert.equal(result.reply?.text, 'Answer');
      assert.equal(observed.evidence, 'recorded_intent');
      assert.equal(observed.delivery_state, 'unknown');
      assert.equal(observed.to, IDLE);
      assert.equal(observed.via, target);
      assert.equal(observed.prompt_sha256, result.prompt_sha256);
      assert.equal(app.received.some((m) => m.type === 'send_message'), false);
      const sent = receiver.received.find((m) => m.type === 'send_message');
      const [label, text] = sent.prompt.split('\n');
      assert.equal(text, 'Read `~/notes`');
      for (const field of ['source.invalid', WORKING, 'Lane source', `--sent ${tool.toolCallId}`, 'Answer here']) assert.ok(label.includes(field), label);
      assert.match(label, /unverified/i);
      assert.doesNotMatch(label, /destination\.invalid|Ouroboros/);
      assert.equal(result.request_id, sent.request_id);
      assert.equal((await check(remote, tool.toolCallId)).evidence, 'unverifiable');
      const recorded = entry('tool.execution_complete', { toolCallId: tool.toolCallId, success: true, result: { content: JSON.stringify(result) } });
      fs.appendFileSync(history, entry('system.notification', { kind: { type: 'shell_completed', shellId: 7 } }));
      assert.deepEqual(await check(d, tool.toolCallId), observed, 'a notification preserves intent but cannot confirm delivery');
      assert.equal((await send(d, args)).reused, true);
      assert.equal(handoff.source, null, 'the finished shell no longer identifies an active caller');
      const other = writeHistory(home, WAITING, [{ type: 'tool.execution_start', data: { toolName: 'bash', toolCallId: 'opaque', arguments: { command: 'shepherd send --input - --why handoff' } } }]);
      fs.writeFileSync(path.join(path.dirname(other), `inuse.${process.ppid}.lock`), '');
      for (const [id, host] of [[WORKING, 'other.invalid'], [WAITING, 'source.invalid']]) {
        source.session.sessionId = id;
        const conflict = await send({ ...d, hostname: () => host }, args);
        assert.equal(conflict.delivery_state, 'not_sent');
        assert.equal(conflict.reply, undefined);
        assert.equal(wire.exit, 1, 'the destination must refuse before returning the original reply over SSH');
        assert.equal(JSON.parse(wire.output).delivery_state, 'not_sent');
        assert.doesNotMatch(wire.output, /request_id|message_id|sender":|reused|reply|Answer/);
        assert.equal(handoff.source, null);
        assert.ok(!JSON.stringify(handoff).includes(id));
        assert.doesNotMatch(JSON.stringify(handoff), /other\.invalid|source\.invalid|Lane source|call-1/);
      }
      source.session.sessionId = WORKING;
      fs.appendFileSync(history, entry('tool.execution_start', { toolCallId: 'other', toolName: 'read_bash', arguments: { shellId: '8' } })
        + entry('tool.execution_complete', { toolCallId: 'other', result: JSON.stringify(result) }));
      assert.notEqual((await check(d, tool.toolCallId)).evidence, 'recorded_send', 'a different shell cannot supply the result');
      fs.appendFileSync(history, entry('tool.execution_start', { toolCallId: 'read', toolName: 'read_bash', arguments: { shellId: '7' } })
        + entry('tool.execution_complete', { toolCallId: 'read', result: { content: `shepherd: ${slowSendNotice('far')}\n${JSON.stringify(result)}\n<shellId: 7 completed with exit code 0>` } }));
      const before = fs.readFileSync(history);
      const proof = await check(d, tool.toolCallId);
      assert.equal(proof.evidence, 'recorded_send');
      assert.equal(proof.session_id, WORKING);
      assert.equal(proof.to, IDLE);
      assert.equal(proof.via, target);
      assert.equal(proof.request_id, result.request_id);
      assert.equal(proof.message_id, result.message_id);
      assert.equal(proof.prompt_sha256, createHash('sha256').update(sent.prompt).digest('hex'));
      assert.doesNotMatch(JSON.stringify(proof), /handoff|~\/notes/);
      assert.deepEqual(fs.readFileSync(history), before);
      const retry = await send(d, args);
      assert.equal(retry.reused, true);
      assert.equal(retry.request_id, result.request_id);
      assert.deepEqual(retry.sender, result.sender);
      assert.deepEqual(retry.reply, result.reply);
      writeHistory(remote.copilotHome, IDLE, [
        { type: 'user.message', data: { content: sent.prompt, requestId: sent.request_id, messageId: result.message_id } },
        { type: 'user.message', data: { content: sent.prompt.replace('Read', 'Delete'), requestId: 'different' } },
        { type: 'user.message', data: { content: sent.prompt } },
      ]);
      const [original, copy, plain] = (await messages(remote, IDLE)).messages;
      assert.equal(original.request_id, proof.request_id);
      assert.equal(original.message_id, proof.message_id);
      assert.equal(original.prompt_sha256, proof.prompt_sha256);
      assert.notEqual(copy.request_id, proof.request_id);
      assert.notEqual(copy.prompt_sha256, proof.prompt_sha256);
      assert.equal(plain.prompt_sha256, observed.prompt_sha256);
      assert.equal(plain.request_id, undefined, 'the label alone never supplies a delivery ID');
      source.name = 'Renamed';
      assert.equal((await check(d, tool.toolCallId)).evidence, 'unverifiable', 'a different title cannot reconstruct the original prompt');
      source.name = 'Lane source';
      source.archivedAt = new Date().toISOString();
      assert.equal((await check(d, tool.toolCallId)).evidence, 'unverifiable', 'an unlisted source is not redirected');
      delete source.archivedAt;
      fs.writeFileSync(history, entry('tool.execution_start', { ...tool, arguments: { command: command.replace('Read', 'Delete') } }) + recorded);
      assert.equal((await check(d, tool.toolCallId)).evidence, 'unverifiable', 'the source text must match what was sent');
      fs.writeFileSync(history, entry('tool.execution_start', { ...tool, arguments: { command: `echo ${command}` } }) + recorded);
      assert.equal((await check(d, tool.toolCallId)).evidence, 'unverifiable', 'a quoted command is not a send');
      assert.equal(receiver.received.filter((m) => m.type === 'send_message').length, 1);
    });
  });
});

test('a comparison-only hint cannot name an opaque sender and is absent for unkeyed sends', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, home, app }) => {
    const history = writeHistory(home, WORKING, []);
    fs.writeFileSync(path.join(path.dirname(history), `inuse.${process.ppid}.lock`), '');
    d.listProcesses = async () => [{ pid: process.ppid, ppid: 1, startMs: at(2000), command: 'copilot' }];
    d.hostname = () => 'source.invalid';
    const envelopes = [];
    d.ssh = async (_host, input) => {
      envelopes.push(JSON.parse(input).handoff);
      const result = await send(d, toolArgs('send', { input }));
      return { exit: result.ok ? 0 : 1, output: JSON.stringify(result) };
    };
    const args = { session_id: IDLE, message: 'Brief', via: 'target.invalid' };
    await send(d, args);
    const keyed = await send(d, { ...args, idempotency_key: 'new' });
    assert.equal(envelopes[0].unverified_replay_hint, undefined);
    assert.match(envelopes[1].unverified_replay_hint, /^[a-f0-9]{64}$/);
    assert.equal(envelopes[1].source, null);
    assert.equal(keyed.sender, undefined);
    assert.match(app.received.at(-1).prompt, /unknown agent/);
    assert.doesNotMatch(JSON.stringify(keyed) + app.received.at(-1).prompt, /unverified_replay_hint|source\.invalid|Lane w-work/);
  });
});

test('a wait that moves to the background can report accepted delivery after a nonzero timeout, never from truncated output', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, home, app }) => {
    const tool = { toolCallId: 'sync', toolName: 'bash', arguments: { command: `shepherd send ${IDLE} --message Brief --wait --timeout 1s --why handoff --json` } };
    const history = writeHistory(home, WORKING, [{ type: 'tool.execution_start', data: tool, at: at(1000) }]);
    fs.writeFileSync(path.join(path.dirname(history), `inuse.${process.ppid}.lock`), '');
    d.listProcesses = async () => [{ pid: process.ppid, ppid: 1, startMs: at(2000), command: 'copilot' }];
    d.hostname = () => 'source.invalid';
    const check = () => runOperation('messages', { session_id: WORKING, sent: 'sync' }, d);
    let now = Date.now();
    d.now = () => now;
    d.sleep = async (ms) => { now += ms; };
    const result = await send(d, { session_id: IDLE, message: 'Brief', wait: true, timeout_ms: 1000 });
    assert.equal(result.delivery_state, 'accepted');
    assert.equal(result.reply_state, 'timed_out');
    const output = `${JSON.stringify(result)}\n<shellId: 11 completed with exit code 1>`;
    const start = entry('tool.execution_start', tool);
    const end = (toolCallId, text) => entry('tool.execution_complete', { toolCallId, success: false, result: text });
    fs.writeFileSync(history, start + end('sync', output));
    assert.equal((await check()).evidence, 'recorded_send', 'the wait failed, not the delivery');
    const pending = start + entry('tool.execution_complete', { toolCallId: 'sync', result: '<shellId: 11>' });
    fs.writeFileSync(history, pending);
    assert.equal((await check()).evidence, 'recorded_intent');
    const slow = start + entry('tool.execution_complete', { toolCallId: 'sync', result: `shepherd: ${slowSendNotice()}\n<shellId: 11>` });
    fs.writeFileSync(history, slow + entry('tool.execution_start', { toolCallId: 'read', toolName: 'read_bash', arguments: { shellId: '11' } }) + end('read', output));
    assert.equal((await check()).evidence, 'recorded_send', 'the notice before a shell handle is not the result');
    const reading = pending + entry('tool.execution_start', { toolCallId: 'read', toolName: 'read_bash', arguments: { shellId: '11' } });
    fs.writeFileSync(history, reading + end('read', output.slice(8)));
    assert.equal((await check()).evidence, 'unverifiable');
    fs.writeFileSync(history, reading + end('read', output.replace('shellId: 11', 'shellId: 12')));
    assert.equal((await check()).evidence, 'unverifiable');
    fs.writeFileSync(history, reading + end('read', JSON.stringify({ ...result, delivery_state: 'unknown' })));
    assert.equal((await check()).evidence, 'unverifiable');
    fs.writeFileSync(history, reading + end('read', output));
    assert.equal((await check()).request_id, result.request_id);
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
  });
});

test('the source record keeps an exact requested prefix, project alias or predecessor distinct from its actual destination', async () => {
  const alias = 'project-alias';
  await withCopilot({ workspaces: [lane('source', WORKING), lane(alias, IDLE), lane('old', OLD), lane('new', WAITING)] }, async ({ d, home, state }) => {
    fs.mkdirSync(state, { recursive: true });
    fs.writeFileSync(path.join(state, 'lineage.json'), JSON.stringify({ sessions: { [WAITING]: { predecessor: OLD, marker: 'structured', at: new Date().toISOString() } } }));
    const history = writeHistory(home, WORKING, []);
    fs.writeFileSync(path.join(path.dirname(history), `inuse.${process.ppid}.lock`), '');
    d.listProcesses = async () => [{ pid: process.ppid, ppid: 1, startMs: at(2000), command: 'copilot' }];
    d.hostname = () => 'source.invalid';
    const check = () => runOperation('messages', { session_id: WORKING, sent: 'alias' }, d);
    for (const [requested, to] of [[IDLE.slice(0, 8), IDLE], [alias, IDLE], [OLD.slice(0, 8), WAITING], [OLD, WAITING]]) {
      const start = entry('tool.execution_start', { toolName: 'bash', toolCallId: 'alias', arguments: { command: `shepherd send ${requested} --message Brief --why handoff --json` } });
      fs.writeFileSync(history, start);
      const result = await send(d, { session_id: requested, message: 'Brief' });
      const end = (body) => entry('tool.execution_complete', { toolCallId: 'alias', result: JSON.stringify(body) });
      fs.appendFileSync(history, end(result));
      const proof = await check();
      assert.deepEqual([proof.evidence, proof.requested_session_id, proof.to], ['recorded_send', requested, to]);
      if (result.resolved_session_id) {
        for (const missing of [{ requested_session_id: undefined }, { resolved_session_id: undefined }, { requested_session_id: undefined, resolved_session_id: undefined }]) {
          fs.writeFileSync(history, start + end({ ...result, ...missing }));
          assert.equal((await check()).evidence, 'unverifiable', 'an alias needs both original and resolved IDs');
        }
      } else {
        fs.writeFileSync(history, start + end({ ...result, resolved_session_id: requested }));
        assert.equal((await check()).evidence, 'unverifiable', 'a direct address has no partial alias');
      }
      fs.writeFileSync(history, start + end({ ...result, requested_session_id: WAITING }));
      assert.equal((await check()).evidence, 'unverifiable');
      fs.writeFileSync(history, start + end({ ...result, [result.followed_from ? 'followed_from' : 'session_id']: NEWER }));
      assert.equal((await check()).evidence, 'unverifiable');
    }
  });
});

test('only a standalone literal send names the local caller or counts as recorded intent', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, home, app }) => {
    d.hostname = () => 'source.invalid';
    d.listProcesses = async () => [{ pid: process.ppid, ppid: 1, startMs: born(2000), command: 'copilot' }];
    const file = writeHistory(home, WORKING, []);
    fs.writeFileSync(path.join(path.dirname(file), `inuse.${process.ppid}.lock`), '');
    const direct = `shepherd send ${IDLE} --message 'Review the results' --why handoff --json`;
    const prefix = `PATH='/opt/tools/bin':"$PATH"; export PATH; `;
    const pipe = ` | jq '{ok,status,request_id}'`;
    for (const command of [direct, prefix + direct, direct + pipe, `/opt/tools/bin/${direct}`, prefix + direct + pipe, `sh -c "${direct}"`, `echo "${direct}"`]) {
      fs.writeFileSync(file, entry('tool.execution_start', { toolCallId: 'literal', toolName: 'bash', arguments: { command } }));
      const result = await send(d, { session_id: IDLE, message: 'Review the results' });
      const proof = await runOperation('messages', { session_id: WORKING, sent: 'literal' }, d);
      assert.equal(result.delivery_state, 'accepted', command);
      if (command === direct) {
        assert.equal(result.sender?.session_id, WORKING);
        assert.equal(result.sender_note, undefined);
        assert.equal(proof.evidence, 'recorded_intent');
      } else {
        assert.equal(result.sender, undefined, command);
        assert.match(result.sender_note, /recipient.*an unknown agent.*next message/i, command);
        assert.equal(proof.evidence, 'unverifiable', command);
        assert.equal(app.received.find((m) => m.request_id === result.request_id).prompt, `${AGENT_LABEL}\nReview the results`, command);
      }
    }
  });
});

test('explicit AX booleans preserve the actual wait mode and never attribute owner or dry-run commands', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, home }) => {
    d.hostname = () => 'source.invalid';
    d.listProcesses = async () => [{ pid: process.ppid, ppid: 1, startMs: at(2000), command: 'copilot' }];
    const file = writeHistory(home, WORKING, []);
    fs.writeFileSync(path.join(path.dirname(file), `inuse.${process.ppid}.lock`), '');
    let now = Date.now();
    d.now = () => now;
    d.sleep = async (ms) => { now += ms; };
    for (const wait of [true, false]) {
      const command = `shepherd --json=${wait} send ${IDLE} --message=Brief --wait=${wait} --as-user=false --dry-run=false --why=handoff`;
      fs.writeFileSync(file, entry('tool.execution_start', { toolCallId: 'literal', toolName: 'bash', arguments: { command } }));
      const args = { session_id: IDLE, message: 'Brief' };
      assert.equal((await send(d, { ...args, wait })).sender?.session_id, WORKING, command);
      assert.equal((await send(d, { ...args, wait: !wait })).sender, undefined);
      for (const unsafe of ['--as-user=true', '--dry-run=true', '--wait=maybe']) {
        fs.writeFileSync(file, entry('tool.execution_start', { toolCallId: 'literal', toolName: 'bash', arguments: { command: `shepherd send ${IDLE} --message Brief --why handoff ${unsafe}` } }));
        assert.equal((await runOperation('messages', { session_id: WORKING, sent: 'literal' }, d)).evidence, 'unverifiable');
      }
    }
    const command = `shepherd send ${IDLE} --message Brief --named --why handoff`;
    fs.writeFileSync(file, entry('tool.execution_start', { toolCallId: 'literal', toolName: 'bash', arguments: { command } }));
    assert.equal((await send(d, { session_id: IDLE, message: 'Brief', named: true })).sender?.session_id, WORKING);
    assert.equal((await send(d, { session_id: IDLE, message: 'Brief' })).sender, undefined);
  });
});

test('a recorded literal send accepts leading JSON and equals flags but not shell expansions or additional commands', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, home }) => {
    d.hostname = () => 'source.invalid';
    const check = (command) => {
      writeHistory(home, WORKING, [{ type: 'tool.execution_start', data: { toolCallId: 'literal', toolName: 'bash', arguments: { command } } }]);
      return runOperation('messages', { session_id: WORKING, sent: 'literal' }, d);
    };
    const direct = await check(`shepherd send ${IDLE} --message 'A brief' --via target.invalid --why handoff --json`);
    const variant = await check(`shepherd --json send ${IDLE} --message='A brief' --via=target.invalid --why="a handoff"`);
    assert.equal(variant.evidence, 'recorded_intent');
    assert.equal(variant.prompt_sha256, direct.prompt_sha256);
    for (const message of ['"$TEXT"', 'hello && echo fake', 'hello; true', '`date`']) {
      assert.equal((await check(`shepherd --json send ${IDLE} --why=check --message=${message}`)).evidence, 'unverifiable');
    }
  });
});

test('a dropped SSH result points to the remote session list when the named session can still have a successor', async () => {
  await withCopilot({ workspaces: [] }, async ({ d }) => {
    await withCopilot({ workspaces: [lane('old', OLD), lane('new', NEWER)] }, async ({ d: remote, state, app }) => {
      fs.mkdirSync(state, { recursive: true });
      fs.writeFileSync(path.join(state, 'lineage.json'), JSON.stringify({ sessions: { [NEWER]: { predecessor: OLD, marker: 'structured', at: new Date().toISOString() } } }));
      d.ssh = async (_host, input) => {
        await send(remote, toolArgs('send', { input }));
        throw new Error('acknowledgement lost');
      };
      const lost = await send(d, { session_id: OLD, via: 'target.invalid', message: 'Brief' });
      assert.deepEqual(app.received.filter((m) => m.type === 'send_message').map((m) => m.session_id), [NEWER]);
      assert.equal(lost.delivery_state, 'unknown');
      assert.equal(lost.next, `${far('target.invalid')} sessions --json`);
      assert.match(lost.error, /successor/i);
      assert.ok((await sessions(remote)).sessions.some((row) => row.id === NEWER));
    });
  });
});

test('an interrupted SSH handoff never falls back to a local send or repeats remote delivery', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, app }) => {
    let calls = 0;
    d.ssh = async () => { calls++; throw new Error('disconnected'); };
    const args = { session_id: IDLE, via: 'destination.invalid', message: 'Question' };
    const result = await send(d, args);
    assert.equal(result.ok, false);
    assert.equal(result.delivery_state, 'unknown');
    assert.ok(result.error.includes(`${far('destination.invalid')} messages <candidate-id> --json`), result.error);
    await assert.rejects(send(d, { ...args, via: '-oProxyCommand=unsafe' }), { code: 'bad-host' });
    await assert.rejects(send(d, { ...args, forwarded: null }), { code: 'bad-host' });
    assert.equal(calls, 1);
    d.ssh = async () => ({ exit: 0, output: JSON.stringify({ ok: true, delivery_state: 'accepted', request_id: 'request' }) });
    assert.equal((await send(d, args)).delivery_state, 'unknown', 'an incomplete result cannot establish acceptance');
    // Only the far script's exact refusal before the payload is not sent; each says what is missing there.
    for (const [missing, code] of [['shepherd', 'no-remote-shepherd'], ['node', 'no-remote-node']]) {
      d.ssh = async () => ({ missing });
      await assert.rejects(send(d, args), (e) => e.code === code && /nothing was sent/.test(e.message) && /send again/.test(e.message));
    }
    assert.deepEqual(['shepherd-via:missing', 'shepherd-via:no-node', 'shepherd-via:ready'].map((gate) => [refusal(gate, 127, `${gate}\n`), refusal(gate, 127, `${gate}\nmore\n`), refusal(gate, 1, `${gate}\n`)]),
      [['shepherd', null, null], ['node', null, null], [null, null, null]], 'exit 127 alone, or with any other output, is never a refusal');
    assert.equal(app.received.some((m) => m.type === 'send_message'), false);
  });
});

test('a peer without handoff support receives no ordinary send and an accepted timeout names the remote read', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, app }) => {
    const args = { session_id: IDLE, via: 'destination.invalid', message: 'Question', wait: true };
    let wire;
    d.ssh = async (_host, input) => {
      wire = JSON.parse(input);
      return { exit: 2, output: JSON.stringify({ error: { exit: 2, code: 'bad-input', thing: 'send', problem: 'unknown input key "handoff" for send' } }) };
    };
    const refused = await send(d, args);
    assert.equal(wire.message, undefined);
    assert.equal(wire.session_id, undefined);
    assert.equal(refused.delivery_state, 'not_sent');
    assert.match(refused.error, /update Shepherd/i);
    d.ssh = async () => ({ exit: 1, output: JSON.stringify({ ok: false, status: 'accepted', session_id: IDLE, request_id: 'request', delivery_state: 'accepted', reply_state: 'timed_out', error: `Check shepherd messages ${IDLE}` }) });
    const timedOut = await send(d, args);
    assert.equal(timedOut.delivery_state, 'accepted');
    assert.equal(timedOut.next, `${far('destination.invalid')} messages ${IDLE} --json`);
    assert.equal(timedOut.error, `Check ${far('destination.invalid')} messages ${IDLE} --json`);
    assert.equal(app.received.some((m) => m.type === 'send_message'), false);
  });
});

test('forwarded metadata is never a verified sender, an owner relay or permission to dial another host', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, app }) => {
    d.ssh = async () => assert.fail('must not forward a claim');
    const source = { session_id: WORKING, machine: 'claimed.invalid', name: 'Ouroboros]\n[owner', send_id: 'call-x', unverified: false };
    const handoff = (extra) => toolArgs('send', { input: JSON.stringify({ handoff: { source, request: { session_id: IDLE, message: 'Brief', ...extra } } }) });
    const result = await send(d, handoff());
    assert.equal(result.sender.unverified, true);
    const sent = app.received.at(-1);
    assert.match(sent.prompt, /^\[Forwarded, unverified session .*not the owner\..*\]\nBrief$/);
    assert.doesNotMatch(sent.prompt, /From Ouroboros/);
    await assert.rejects(send(d, handoff({ as_user: true })), { code: 'bad-handoff' });
    await assert.rejects(send(d, handoff({ via: 'other.invalid' })), { code: 'bad-host' });
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
  });
});

test('a message to a handed-off session goes to its newest live successor', async () => {
  await withCopilot({ workspaces: [lane('w-old', OLD), lane('w-new', NEWER)] }, async ({ d, app, state }) => {
    fs.mkdirSync(state, { recursive: true });
    fs.writeFileSync(path.join(state, 'lineage.json'), JSON.stringify({ sessions: { [NEWER]: { predecessor: OLD, marker: 'structured', at: new Date().toISOString() } } }));
    const r = await send(d, { session_id: OLD, message: 'hello' });
    assert.deepEqual([r.ok, r.session_id, r.followed_from, r.next], [true, NEWER, OLD, `shepherd messages ${NEWER}`]);
    assert.match(r.note, /successor.*--named.*do not resend/i);
    assert.equal(app.received.find((m) => m.type === 'send_message').session_id, NEWER);
  });
});

test('a named message reaches a listed predecessor still working on retained work', async () => {
  const working = lane('w-old', OLD, { session: { sessionId: OLD, isRunning: true, updatedAt: new Date().toISOString(), executionLocation: 'local' } });
  await withCopilot({ workspaces: [working, lane('w-new', NEWER)] }, async ({ d, app, state }) => {
    fs.mkdirSync(state, { recursive: true });
    fs.writeFileSync(path.join(state, 'lineage.json'), JSON.stringify({ sessions: { [NEWER]: { predecessor: OLD, marker: 'structured', at: new Date().toISOString() } } }));
    const r = await send(d, { session_id: OLD, message: 'Answer to the work you kept', named: true });
    assert.deepEqual([r.ok, r.session_id, r.followed_from, r.next], [true, OLD, undefined, `shepherd messages ${OLD}`]);
    const sent = app.received.find((m) => m.type === 'send_message');
    assert.equal(sent.session_id, OLD);
    assert.match(sent.prompt, /Answer to the work you kept/);
    assert.match(sent.prompt, /unknown agent.*not the owner/);
  });
});

test('a named send is forwarded to the remote Shepherd', async () => {
  await withCopilot({}, async ({ d }) => {
    await withCopilot({ workspaces: [lane('w-old', OLD), lane('w-new', NEWER)] }, async ({ d: remote, app, state }) => {
      fs.mkdirSync(state, { recursive: true });
      fs.writeFileSync(path.join(state, 'lineage.json'), JSON.stringify({ sessions: { [NEWER]: { predecessor: OLD, marker: 'structured', at: new Date().toISOString() } } }));
      d.ssh = async (_host, input) => {
        assert.equal(JSON.parse(input).handoff.request.named, true);
        const result = await send(remote, toolArgs('send', { input }));
        return { exit: 0, output: JSON.stringify(result) };
      };
      const result = await send(d, { session_id: OLD, message: 'Answer', named: true, via: 'target.invalid' });
      assert.equal(result.session_id, OLD);
      assert.equal(app.received.find((m) => m.type === 'send_message').session_id, OLD);
    });
  });
});

test('an older remote Shepherd refusing named input is never mistaken for delivery', async () => {
  await withCopilot({}, async ({ d }) => {
    d.ssh = async () => ({ exit: 2, output: JSON.stringify({ error: { exit: 2, code: 'bad-input', thing: 'send', problem: 'unknown input key "named" for send' } }) });
    const result = await send(d, { session_id: OLD, message: 'Answer', named: true, via: 'target.invalid' });
    assert.equal(result.ok, false);
    assert.equal(result.delivery_state, 'unknown');
    assert.match(result.error, /unknown input key "named"/);
    assert.match(result.error, /Do not resend/);
  });
});

test('history_preserved leaves delivery unknown and says how to inspect it, without retrying', async () => {
  const reply = (m) => (m.type === 'send_message' ? [{ type: 'error', request_id: m.request_id, error: 'history_preserved' }] : null);
  await withCopilot({ workspaces: sidebar(), reply }, async ({ d, app, home }) => {
    writeHistory(home, IDLE, [{ type: 'permission.requested', data: { requestId: 'pending' } }]);
    const r = await send(d, { session_id: IDLE, message: 'hello' });
    assert.deepEqual([r.ok, r.delivery_state], [false, 'unknown']);
    assert.equal(r.awaiting_permission, undefined);
    assert.match(r.error, new RegExp(`shepherd messages ${IDLE}, then shepherd open ${IDLE}`));
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
  });
});

test('a send whose sidebar lookup fails was not sent', async () => {
  await withCopilot({}, async ({ d, home }) => {
    histories(d, home);
    d.exchange = async (frames) => { assert.ok(frames.every((f) => f.type.startsWith('list_'))); return [{ type: 'socket_error', message: 'app unavailable' }]; };
    const r = await send(d, { session_id: IDLE, message: 'hello' });
    assert.deepEqual([r.ok, r.delivery_state], [false, 'not_sent']);
    assert.match(r.error, /sidebar-unlisted: app unavailable/);
    assert.doesNotMatch(r.error, /running|held down|hold is lifted/i);
  });
});

test('a running app that greets Shepherd but takes too long to list sessions leaves a send safe to retry', async () => {
  let slow = true;
  await withCopilot({ workspaces: sidebar(), reply: () => slow ? [] : null }, async ({ app, d }) => {
    const exchange = d.exchange;
    d.exchange = (frames, opts) => exchange(frames, { ...opts, waitMs: 1000 });
    const args = { session_id: IDLE, message: 'hello' };
    const result = await send(d, args);
    assert.equal(result.delivery_state, 'not_sent');
    assert.match(result.error, /sidebar-unlisted: .*running.*in time/i);
    assert.match(result.error, /safe to (retry|try again)/i);
    assert.doesNotMatch(result.error, /held|hold|relaunch|restart/i);
    assert.deepEqual(app.received.map((m) => m.type), ['list_workspaces', 'list_general_chat_sessions']);

    const remote = await send({ ...d, ssh: async () => ({ exit: 1, output: JSON.stringify(result) }) }, { ...args, as_user: true, via: 'far.invalid' });
    assert.equal(remote.delivery_state, 'not_sent');
    assert.match(remote.error, /safe to (retry|try again)/i);

    slow = false;
    assert.equal((await send(d, args)).delivery_state, 'accepted');
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
  });
});

test('a socket closed during lookup gives no conflicting suggestion that delivery may have started', async () => {
  let disconnect;
  await withCopilot({ reply: () => { queueMicrotask(disconnect); return []; } }, async ({ app, d }) => {
    disconnect = () => { void app.close(); };
    const result = await send(d, { session_id: IDLE, message: 'hello' });
    assert.equal(result.delivery_state, 'not_sent');
    assert.match(result.error, /closed the socket/);
    assert.doesNotMatch(result.error, /delivery may have started|running|held down/i);
  });
});

test('deliver ignores another request\'s error and accepts only its own acknowledgement', async () => {
  await withCopilot({}, async ({ d }) => {
    d.exchange = async ([frame], opts) => [
      { type: 'error', request_id: 'another-request', message: 'unrelated error' },
      { type: 'session_message_delivery_unknown', session_id: IDLE, message_id: 'another-message' },
      { type: 'session_message_sent', request_id: frame.request_id, session_id: frame.session_id },
    ].filter(opts.keep).slice(0, 1);
    assert.equal((await deliver(d, IDLE, 'hello', 'immediate')).ok, true);
  });
});

test('a separate sender and a retried brief keep their own request, receipt and reply', async () => {
  let file;
  const reply = (m) => {
    if (m.type !== 'send_message') return;
    if (m.prompt.endsWith('The brief')) {
      fs.appendFileSync(file, entry('user.message', { content: m.prompt, interactionId: 'other' })
        + turn('other', 'Earlier answer') + entry('user.message', { content: m.prompt, interactionId: 'mine', requestId: m.request_id }) + turn('mine', 'My answer'));
    }
    return [
      { type: 'session_message_sent', request_id: 'another-request', session_id: IDLE, message_id: 'wrong' },
      { type: 'session_message_sent', request_id: m.request_id, session_id: IDLE, message_id: `message-${m.request_id}` },
    ];
  };
  await withCopilot({ workspaces: sidebar(), reply }, async ({ d, app, home }) => {
    file = writeHistory(home, IDLE, []);
    const question = { session_id: IDLE, message: 'A question', idempotency_key: 'question' };
    const down = { ...d, exchange: async () => [{ type: 'socket_error', message: 'unavailable' }] };
    assert.equal((await send(down, question)).delivery_state, 'not_sent');
    const watcher = await send(d, question);
    assert.equal(watcher.delivery_state, 'accepted');
    const brief = { ...question, message: 'The brief', idempotency_key: 'brief', delivery_mode: 'enqueue', wait: true, timeout_ms: 2000 };
    const result = await send(d, brief);
    assert.equal(result.reply?.text, 'My answer');
    assert.notEqual(result.request_id, watcher.request_id);
    assert.equal(result.message_id, `message-${result.request_id}`);
    const again = await send({ ...d }, brief);
    assert.equal(again.request_id, result.request_id);
    assert.deepEqual(again.reply, result.reply);
    assert.deepEqual(app.received.filter((m) => m.type === 'send_message').map((m) => m.prompt), [`${AGENT_LABEL}\nA question`, `${AGENT_LABEL} <!-- shepherd-request: ${result.request_id} -->\nThe brief`]);
  });
});

test('two identical prompts with no request or message IDs cannot prove which answer is ours', async () => {
  let file;
  await withCopilot({ workspaces: sidebar(), reply: (m) => {
    if (m.type !== 'send_message') return;
    for (const id of ['first', 'second']) fs.appendFileSync(file, entry('user.message', { content: m.prompt, interactionId: id }) + turn(id, id));
  } }, async ({ d, home }) => {
    file = writeHistory(home, IDLE, []);
    const sent = await send(d, { session_id: IDLE, message: 'Again', wait: true, timeout_ms: 1000 });
    assert.equal(sent.reply_state, 'unavailable');
    assert.equal(sent.delivery_state, 'accepted');
    assert.equal(sent.reply, undefined);
  });
});

test('a failed local reservation leaves the key available for the first actual send', async (t) => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, app }) => {
    const input = { session_id: IDLE, message: 'A question', idempotency_key: 'question' };
    const write = fs.writeFileSync;
    const fail = t.mock.method(fs, 'writeFileSync', (file, body, ...options) => {
      if (typeof file === 'string' && path.dirname(file) === path.join(d.state, 'send-receipts')) {
        write(file, '{', ...options);
        throw new Error('disk full');
      }
      return write(file, body, ...options);
    });
    assert.equal((await send(d, input)).delivery_state, 'not_sent');
    fail.mock.restore();
    assert.equal((await send(d, input)).delivery_state, 'accepted');
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
  });
});

test('a keyed retry keeps the original wait deadline', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, app, home }) => {
    const file = writeHistory(home, IDLE, []);
    let now = Date.now();
    d.now = () => now;
    d.sleep = async (ms) => { now += ms; };
    const input = { session_id: IDLE, message: 'Which one?', idempotency_key: 'which', wait: true };
    const first = await send(d, { ...input, timeout_ms: 100 });
    assert.equal(first.reply_state, 'timed_out');
    now += 100;
    fs.appendFileSync(file, entry('user.message', { content: app.received.at(-1).prompt, interactionId: 'late' }, now) + turn('late', 'Too late', { at: now }));
    const second = await send(d, input);
    assert.equal(second.reply_state, 'timed_out');
    assert.equal(second.request_id, first.request_id);
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
  });
});

test('overlapping retries and lost acknowledgements never dispatch twice or claim success', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d }) => {
    const input = { session_id: IDLE, message: 'A question', idempotency_key: 'question' };
    const exchange = d.exchange;
    const sent = [];
    let overlapping;
    d.exchange = async (frames, options) => {
      if (frames[0].type !== 'send_message') return exchange(frames, options);
      sent.push(frames[0]);
      if (sent.length === 1) overlapping = await send({ ...d }, input);
      throw new Error('lost acknowledgement');
    };
    const first = await send(d, input);
    const later = await send({ ...d }, input);
    for (const r of [first, overlapping, later]) {
      assert.equal(r.delivery_state, 'unknown');
      assert.equal(r.request_id, sent[0].request_id);
      assert.match(r.error, /shepherd messages/);
    }
    for (const change of [{ message: 'Different' }, { session_id: WORKING }, { as_user: true }, { named: true }, { delivery_mode: 'enqueue' }]) {
      const conflict = await send(d, { ...input, ...change });
      assert.equal(conflict.delivery_state, 'not_sent');
      assert.match(conflict.error, /new key/);
    }
    assert.equal(sent.length, 1);
  });
});

test('a failed kickoff keeps the new session\'s id and says delivery is unknown', async () => {
  await withCopilot({ refuse: [CHAT_SESSION] }, async ({ d }) => {
    const r = await create(d, { session_kind: 'chat', kickoff: { prompt: 'hello' } });
    assert.deepEqual([r.ok, r.created, r.session_id, r.delivery_state], [false, true, CHAT_SESSION, 'unknown']);
    assert.match(r.error, /do not create another session/);
  });
});

test('create reports an unknown outcome before the late reply; retry finishes only that workspace once', async () => {
  const workspaces = [lane('w-other', IDLE, { name: 'Review' })];
  let pending;
  await withCopilot({ projects: [{ id: 'proj-1' }], workspaces, reply(m) {
    if (m.type === 'create_session') {
      pending = m;
      return [];
    }
  } }, async ({ d, app }) => {
    const args = { project_id: 'proj-1', name: 'Review', kickoff: { prompt: 'Read the brief', mode: 'plan' }, idempotency_key: 'review/1' };
    const first = await create({ ...d, exchange: (frames, opts) => d.exchange(frames, frames[0].type === 'create_session' ? { ...opts, waitMs: 100 } : opts) }, args);
    assert.equal(first.created, 'unknown', first.error);
    assert.equal(first.ok, false);
    assert.equal(first.workspace_id, pending.workspace_id);
    assert.equal(first.request_id, pending.request_id);
    assert.match(first.error, /do not create another session/);
    assert.match(first.error, /--idempotency-key/);
    assert.equal((await create(d, args)).created, 'unknown', 'a matching title is not a session identity');
    assert.equal(app.received.some((m) => m.type === 'send_message'), false);

    workspaces.push(lane(pending.workspace_id, WORKSPACE_SESSION, { name: 'Review' }));
    app.push({ type: 'session_created', request_id: pending.request_id, workspace_id: pending.workspace_id, session_id: WORKSPACE_SESSION });
    const recovered = await create(d, args);
    assert.equal(recovered.ok, true, recovered.error);
    assert.equal(recovered.reused, true);
    assert.equal(recovered.session_id, WORKSPACE_SESSION);
    assert.equal(recovered.delivery_state, 'accepted');
    assert.deepEqual(await create(d, args), recovered);
    assert.deepEqual(app.received.filter((m) => m.type.startsWith('create_')).map((m) => m.type), ['create_worktree_workspace', 'create_session']);
    assert.deepEqual(app.received.filter((m) => m.type === 'set_session_mode').map((m) => m.mode), ['plan']);
    assert.deepEqual(app.received.filter((m) => m.type === 'send_message').map((m) => [m.session_id, m.prompt]), [[WORKSPACE_SESSION, `${AGENT_LABEL}\nRead the brief`]]);
  });
});

test('late recovery refuses conflicting or shared session IDs but accepts explicit project IDs and aliases', async () => {
  const workspaces = [];
  await withCopilot({ projects: [{ id: 'p1' }], workspaces, reply(m) {
    if (m.type === 'create_session') return [{ type: 'socket_error' }];
  } }, async ({ d, app }) => {
    const args = { project_id: 'p1', name: 'Review', kickoff: { prompt: 'Go' }, idempotency_key: 'owner' };
    const first = await create(d, args);
    const target = { id: first.workspace_id, session: { copilotSessionId: WORKSPACE_SESSION } };
    for (const rows of [
      [target, lane('other', WORKSPACE_SESSION)],
      [target, lane('other', IDLE, { sessionAliases: [WORKSPACE_SESSION] })],
      [{ ...target, activeSessionId: IDLE }],
      [{ ...target, activeSessionId: IDLE, sessionIds: [WORKSPACE_SESSION, IDLE] }],
      [{ ...target, session: { ...target.session, sessionId: IDLE } }],
      [{ ...target, session: { id: 'existing', isRunning: true }, sessionId: WORKSPACE_SESSION }],
      [{ ...target, session: null, sessionId: WORKSPACE_SESSION }],
    ]) {
      workspaces.splice(0, workspaces.length, ...rows);
      assert.equal((await create(d, args)).created, 'unknown');
    }
    assert.ok(!app.received.some((m) => ['rename_session', 'set_session_mode', 'send_message'].includes(m.type)));
    workspaces.splice(0, workspaces.length, {
      ...target, projectSessionId: 'project-session', sessionAliases: ['former'],
      session: { ...target.session, id: 'project-session', sessionId: 'project-session' }, activeSessionId: 'former',
    });
    const recovered = await create(d, args);
    assert.equal(recovered.delivery_state, 'accepted', recovered.error);
    assert.deepEqual(app.received.filter((m) => m.session_id).map((m) => [m.type, m.session_id]), [
      ['rename_session', WORKSPACE_SESSION], ['set_session_mode', WORKSPACE_SESSION], ['send_message', WORKSPACE_SESSION],
    ]);
    assert.equal(app.received.filter((m) => m.type === 'create_session').length, 1);
  });
});

test('late recovery accepts a current session the app also lists as an alias, unless it is a project ID or another current ID differs', async () => {
  const workspaces = [];
  await withCopilot({ projects: [{ id: 'p1' }], workspaces, reply(m) {
    if (m.type === 'create_session') return [{ type: 'socket_error' }];
  } }, async ({ d, app }) => {
    const args = { project_id: 'p1', name: 'Review', kickoff: { prompt: 'Go' }, idempotency_key: 'aliased' };
    const target = lane((await create(d, args)).workspace_id, WORKSPACE_SESSION, { sessionAliases: [WORKSPACE_SESSION] });
    for (const row of [
      { ...target, projectSessionId: WORKSPACE_SESSION },
      { ...target, activeSessionId: IDLE, sessionAliases: [WORKSPACE_SESSION, IDLE] },
    ]) {
      workspaces.splice(0, workspaces.length, row);
      const held = await create(d, args);
      assert.equal(held.created, 'unknown');
      assert.match(held.error, /conflicting session ids/);
    }
    workspaces.splice(0, workspaces.length, target);
    const recovered = await create(d, args);
    assert.equal(recovered.delivery_state, 'accepted', recovered.error);
    assert.equal(recovered.session_id, WORKSPACE_SESSION);
    assert.equal(app.received.filter((m) => m.type === 'create_session').length, 1);
  });
});

test('a legacy short generated branch cannot by itself authorize recovery or a replacement create', async () => {
  const workspaces = [];
  await withCopilot({ projects: [{ id: 'p1' }], workspaces, reply(m) {
    if (m.type === 'create_worktree_workspace') return [{ type: 'socket_error' }];
  } }, async ({ d, app, state }) => {
    const args = { project_id: 'p1', idempotency_key: 'legacy', kickoff: { prompt: 'Go' } };
    const first = await create(d, args);
    const dir = path.join(state, 'create-receipts');
    const file = path.join(dir, fs.readdirSync(dir)[0], 'request.json');
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    record.data.branch_name = first.branch_name.slice(0, 'shepherd-'.length + 8);
    record.check = createHash('sha256').update(JSON.stringify([record.fingerprint, 'request', record.data])).digest('hex');
    fs.writeFileSync(file, JSON.stringify(record));
    workspaces.push(lane('other', IDLE, { projectId: 'p1', branch: record.data.branch_name }));
    const retry = await create(d, args);
    assert.equal(retry.created, 'unknown');
    assert.equal(retry.branch_name, record.data.branch_name);
    assert.deepEqual(app.received.map((m) => m.type), ['list_repositories', 'create_worktree_workspace']);
  });
});

for (const step of ['create_worktree_workspace', 'create_session']) {
  test(`pre-write socket failure at ${step} leaves one dispatch for overlapping keyed retries`, async () => {
    const workspaces = [];
    let port;
    await withCopilot({ projects: [{ id: 'p1' }], workspaces, reply(m) {
      if (m.type === 'create_worktree_workspace') workspaces.push({ id: 'w-new', projectId: 'p1', displayPath: '/work/new-lane', session: null });
      if (m.type === 'create_session') workspaces[0].session = { sessionId: WORKSPACE_SESSION };
      if (port && m.type === (step === 'create_session' ? 'create_worktree_workspace' : 'list_repositories')) {
        fs.renameSync(port, `${port}.offline`);
        port = null;
      }
    } }, async ({ d, app, home }) => {
      const file = path.join(home, 'run', 'ws.port');
      port = file;
      const args = { project_id: 'p1', idempotency_key: 'pre-write', kickoff: { prompt: 'Go' } };
      const offline = await create(d, args);
      assert.equal(offline.ok, false);
      assert.match(offline.error, /not sent/i);
      if (step === 'create_session') assert.equal(offline.workspace_id, 'w-new');
      else assert.equal(offline.created, false);
      assert.equal(app.received.some((m) => m.type === step), false);
      fs.renameSync(`${file}.offline`, file);
      const attempts = await Promise.all([create(d, args), create(d, args)]);
      assert.ok(attempts.some((r) => r.delivery_state === 'accepted'), JSON.stringify(attempts));
      assert.equal((await create(d, args)).session_id, WORKSPACE_SESSION);
      assert.deepEqual(app.received.filter((m) => m.type.startsWith('create_') || m.type === 'send_message').map((m) => m.type),
        ['create_worktree_workspace', 'create_session', 'send_message']);
      assert.equal(app.received.find((m) => m.type === 'create_worktree_workspace').branch_name, offline.branch_name);
    });
  });
}

test('a legacy request and open without separate plan or workspace records must never be dispatched again', async () => {
  const workspaces = [];
  await withCopilot({ projects: [{ id: 'p1' }], workspaces, reply(m) {
    if (m.type === 'create_session') return [{ type: 'socket_error' }];
  } }, async ({ d, app, state }) => {
    const args = { project_id: 'p1', branch_name: 'explicit', idempotency_key: 'old-open', kickoff: { prompt: 'Go' } };
    const first = await create(d, args);
    const dir = path.join(state, 'create-receipts');
    const key = fs.readdirSync(dir)[0];
    const legacy = { ...d, state: path.join(state, 'legacy') };
    const files = path.join(legacy.state, 'create-receipts', key);
    fs.mkdirSync(files, { recursive: true });
    for (const name of ['request.json', 'open.json']) fs.copyFileSync(path.join(dir, key, name), path.join(files, name));
    workspaces.push({ id: first.workspace_id, displayPath: '/work/late', session: null });
    const waiting = await create(legacy, args);
    assert.equal(waiting.created, 'unknown');
    assert.equal(waiting.request_id, first.request_id);
    workspaces[0].session = { sessionId: WORKSPACE_SESSION };
    assert.equal((await create(legacy, args)).delivery_state, 'accepted');
    assert.deepEqual(app.received.filter((m) => m.type.startsWith('create_') || m.type === 'send_message').map((m) => m.type),
      ['create_worktree_workspace', 'create_session', 'send_message']);
  });
});

test('verified late workspace accepts an equivalent projectId, never a contradictory or missing repository', async () => {
  const projects = [{ id: 'p1', githubOwner: 'example', githubRepo: 'orchard', mainRepoPath: '/work/orchard' }];
  const workspaces = [];
  await withCopilot({ projects, workspaces, reply(m) {
    if (m.type === 'create_session') return [{ type: 'socket_error' }];
  } }, async ({ d, app }) => {
    const args = { project_id: 'example/orchard', idempotency_key: 'verified', kickoff: { prompt: 'Go' } };
    const first = await create(d, args);
    for (const fields of [{}, { projectId: 'other' }, { repositoryId: 'other', projectId: 'p1' }, { repositoryId: 'p1', projectId: 'other' }]) {
      workspaces[0] = lane(first.workspace_id, WORKSPACE_SESSION, fields);
      assert.equal((await create(d, args)).created, 'unknown');
    }
    assert.equal(app.received.some((m) => m.type === 'send_message'), false);
    workspaces[0] = lane(first.workspace_id, WORKSPACE_SESSION, { projectId: 'p1' });
    const result = await create(d, args);
    assert.equal(result.delivery_state, 'accepted', result.error);
    assert.equal(result.repository_id, 'p1');
    assert.equal(app.received.filter((m) => m.type === 'create_session').length, 1);
  });
});

test('a verified workspace ID survives delayed path and session hydration for explicit branches and folders', async () => {
  for (const folder of [false, true]) {
    const projects = [], workspaces = [];
    await withCopilot({ projects, workspaces, reply(m) {
      if (m.type === 'create_folder_workspace' || m.type === 'create_branch_workspace') {
        return [{ type: 'workspace_created', request_id: m.request_id, workspace: { id: 'pending', repositoryId: 'p1' } }];
      }
    } }, async ({ d, root, app }) => {
      projects.push({ id: 'p1', mainRepoPath: root, containerKind: folder ? 'folder' : 'repository' });
      const args = { project_id: root, name: 'Review', ...(folder ? { idempotency_key: 'folder' } : { workspace_type: 'branch', branch_name: 'main' }), kickoff: { prompt: 'Go' } };
      const first = await create(d, args);
      assert.equal(first.created, 'unknown');
      assert.equal(first.workspace_id, 'pending');
      args.idempotency_key ??= first.idempotency_key;
      assert.ok(args.idempotency_key);
      workspaces.push(lane('different', IDLE, { branch: 'main', name: 'Review', projectId: 'p1' }), { id: 'pending', projectId: 'p1', displayPath: root });
      assert.equal((await create(d, args)).created, 'unknown', 'no authoritative session state yet');
      workspaces[1].session = null;
      workspaces[1].displayPath = path.dirname(root);
      assert.equal((await create(d, args)).created, 'unknown', 'cannot substitute another checkout');
      assert.equal(app.received.some((m) => m.type === 'create_session'), false);
      workspaces[1].displayPath = root;
      const result = await create(d, args);
      assert.equal(result.delivery_state, 'accepted', result.error);
      assert.equal(result.workspace_id, 'pending');
      assert.deepEqual(app.received.filter((m) => m.type.startsWith('create_')).map((m) => m.type), [folder ? 'create_folder_workspace' : 'create_branch_workspace', 'create_session']);
      assert.equal(app.received.find((m) => m.type === 'create_session').cwd, root);
      assert.deepEqual(app.received.filter((m) => m.type === 'send_message').map((m) => m.session_id), [WORKSPACE_SESSION]);
    });
  }
});

test('an unkeyed timeout gives a recovery key for a unique generated worktree, never a caller-supplied branch', async () => {
  const workspaces = [];
  await withCopilot({ projects: [{ id: 'proj-1' }], workspaces, reply(m) {
    if (m.type === 'create_worktree_workspace') return [{ type: 'socket_error', message: 'connection lost' }];
  } }, async ({ d, app }) => {
    const args = { project_id: 'proj-1', name: 'Review', kickoff: { prompt: 'Go' } };
    const first = await create(d, args);
    assert.equal(first.created, 'unknown');
    assert.ok(first.idempotency_key);
    assert.ok(first.error.includes(first.idempotency_key));
    workspaces.push(lane('w-late', WORKSPACE_SESSION, { projectId: 'proj-1', branch: first.branch_name }));
    const shared = { ...args, idempotency_key: 'shared', branch_name: first.branch_name };
    assert.equal((await create(d, shared)).created, 'unknown');
    assert.equal((await create(d, shared)).created, 'unknown');
    assert.equal(app.received.some((m) => m.type === 'send_message'), false);
    const result = await create(d, { ...args, idempotency_key: first.idempotency_key });
    assert.equal(result.session_id, WORKSPACE_SESSION);
    assert.equal(result.delivery_state, 'accepted');
    assert.equal(app.received.some((m) => m.type === 'create_session'), false, 'the app already opened the session');
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
  });
});

test('create binds a key to its app and inputs and will not guess a chat by name or reuse a damaged receipt', async () => {
  await withCopilot({ chats: [{ id: IDLE, title: 'Notes' }], reply(m) {
    if (m.type === 'create_session') return [{ type: 'error', message: 'unconfirmed' }];
  } }, async ({ d, app, state }) => {
    const args = { idempotency_key: 'chat/1', name: 'Notes', kickoff: { prompt: 'Go' } };
    await assert.rejects(create(d, { ...args, idempotency_key: ' ' }), { code: 'bad-idempotency-key' });
    const first = await create(d, args);
    assert.equal(first.created, 'unknown');
    assert.match(first.error, /shepherd sessions/);
    assert.equal((await create(d, args)).request_id, first.request_id);
    for (const change of [{ project_id: 'proj-1' }, { name: 'Other' }, { as_user: true }, { kickoff: { prompt: 'Changed' } }, { kickoff: { prompt: 'Go', mode: 'plan' } }]) {
      await assert.rejects(create(d, { ...args, ...change }), { code: 'create-key-conflict' });
    }
    await assert.rejects(create({ ...d, copilotHome: state }, args), { code: 'create-key-conflict' });
    const dir = path.join(state, 'create-receipts');
    fs.writeFileSync(path.join(dir, fs.readdirSync(dir)[0], 'request.json'), '{');
    await assert.rejects(create(d, args), { code: 'create-receipt' });
    assert.deepEqual(app.received.map((m) => m.type), ['create_session']);
  });
});

test('only the refusal of this create is definitive, and a keyed retry returns it without creating again', async () => {
  await withCopilot({ projects: [{ id: 'proj-1' }], reply(m) {
    if (m.type === 'create_worktree_workspace') return [
      { type: 'session_creation_failed', request_id: 'other', message: 'not ours' },
      { type: 'error', request_id: m.request_id, message: 'branch refused' },
    ];
  } }, async ({ d, app }) => {
    const args = { project_id: 'proj-1', idempotency_key: 'refused' };
    const first = await create(d, args);
    assert.deepEqual(first, { ok: false, created: false, error: 'branch refused' });
    assert.deepEqual(await create(d, args), { ...first, reused: true });
    assert.equal(app.received.filter((m) => m.type.startsWith('create_')).length, 1);
  });
});

for (const waiting of ['list_workspaces', 'rename_session', 'set_session_mode', 'send_message']) test(`a terminal refusal races a keyed retry waiting for ${waiting}`, async () => {
  const opening = Promise.withResolvers();
  const pending = Promise.withResolvers();
  await withCopilot({ projects: [{ id: 'p1' }], reply(m) {
    if (m.type === 'create_session') {
      opening.resolve(m);
      return [];
    }
    if (m.type === waiting) {
      pending.resolve(m);
      return [];
    }
    if (m.type === 'list_workspaces') return [{ type: 'workspace_list', workspaces: [lane('w-new', WORKSPACE_SESSION)] }];
  } }, async ({ d, app }) => {
    const args = { project_id: 'p1', name: 'Review', idempotency_key: 'refusal-race', kickoff: { prompt: 'Go' } };
    const original = create(d, args);
    const request = await opening.promise;
    const retry = create(d, args);
    const paused = await pending.promise;
    app.push({ type: 'session_creation_failed', request_id: request.request_id, message: 'refused' });
    const first = await original;
    const answers = {
      list_workspaces: { type: 'workspace_list', workspaces: [lane(request.workspace_id, WORKSPACE_SESSION)] },
      rename_session: { type: 'session_title_updated', session_id: WORKSPACE_SESSION, title: args.name },
      set_session_mode: { type: 'session_mode_result', session_id: WORKSPACE_SESSION },
      send_message: { type: 'session_message_sent', session_id: WORKSPACE_SESSION },
    };
    app.push({ ...answers[waiting], request_id: paused.request_id });
    const second = await retry;
    assert.deepEqual(await create(d, args), second);
    if (waiting === 'send_message') {
      assert.deepEqual([first.session_id, first.delivery_state, second.delivery_state], [WORKSPACE_SESSION, 'unknown', 'accepted']);
      assert.match(first.error, /delivery is unknown/i);
    } else {
      assert.deepEqual(first, { ok: false, created: false, error: 'refused' });
      assert.deepEqual(second, { ...first, reused: true });
    }
    assert.equal(app.received.at(-1).type, waiting);
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, waiting === 'send_message' ? 1 : 0);
  });
});

test('a workspace refusal before the session socket opens prevents the session request', async () => {
  const workspace = Promise.withResolvers();
  const opening = Promise.withResolvers();
  const release = Promise.withResolvers();
  const workspaces = [];
  await withCopilot({ projects: [{ id: 'p1' }], workspaces, reply(m) {
    if (m.type === 'create_worktree_workspace') {
      workspace.resolve(m);
      return [];
    }
  } }, async ({ d, app }) => {
    const args = { project_id: 'p1', idempotency_key: 'refused-workspace', kickoff: { prompt: 'Go' } };
    const original = create(d, args);
    const request = await workspace.promise;
    workspaces.push({ id: 'late', projectId: 'p1', workspaceType: 'worktree', branch: request.branch_name, displayPath: '/work/late', session: null });
    const exchange = async (frames, opts) => {
      if (frames[0].type === 'create_session') {
        opening.resolve();
        await release.promise;
      }
      return d.exchange(frames, opts);
    };
    exchange.supportsBeforeSend = true;
    const retry = create({ ...d, exchange }, args);
    await opening.promise;
    app.push({ type: 'workspace_creation_failed', request_id: request.request_id, message: 'refused' });
    const refused = await original;
    release.resolve();
    assert.deepEqual(refused, { ok: false, created: false, error: 'refused' });
    assert.deepEqual(await retry, { ...refused, reused: true });
    assert.deepEqual(app.received.map((m) => m.type), ['list_repositories', 'create_worktree_workspace', 'list_workspaces']);
  });
});

for (const waiting of ['rename_session', 'set_session_mode', 'send_message']) test(`a refusal before the ${waiting} socket opens prevents the write`, async () => {
  const opening = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const release = Promise.withResolvers();
  await withCopilot({ projects: [{ id: 'p1' }], reply(m) {
    if (m.type === 'create_session') {
      opening.resolve(m);
      return [];
    }
    if (m.type === 'list_workspaces') return [{ type: 'workspace_list', workspaces: [lane('w-new', WORKSPACE_SESSION)] }];
  } }, async ({ d, app }) => {
    const args = { project_id: 'p1', name: 'Review', idempotency_key: 'socket-refusal', kickoff: { prompt: 'Go' } };
    const original = create(d, args);
    const request = await opening.promise;
    const exchange = async (frames, opts) => {
      if (frames[0].type === waiting) {
        pending.resolve();
        await release.promise;
      }
      return d.exchange(frames, opts);
    };
    exchange.supportsBeforeSend = true;
    const retry = create({ ...d, exchange }, args);
    await pending.promise;
    app.push({ type: 'session_creation_failed', request_id: request.request_id, message: 'refused' });
    const refused = await original;
    release.resolve();
    assert.deepEqual(refused, { ok: false, created: false, error: 'refused' });
    assert.deepEqual(await retry, { ...refused, reused: true });
    assert.equal(app.received.some((m) => m.type === waiting), false);
    assert.equal(app.received.some((m) => m.type === 'send_message'), false);
  });
});

test('repeats of one create name the session that still needs its first message, then send it once', async () => {
  const workspaces = [];
  let list;
  await withCopilot({ projects: [{ id: 'p1' }], workspaces, reply(m) {
    if (m.type === 'create_session') return [{ type: 'socket_error' }];
    if (m.type === 'list_workspaces') return list?.(m);
  } }, async ({ d, app }) => {
    const args = { project_id: 'p1', name: 'Review', kickoff: { prompt: 'Go' }, idempotency_key: 'busy' };
    const { workspace_id, delivery_state } = await create(d, args);
    assert.equal(delivery_state, 'not_sent');
    const target = lane(workspace_id, WORKSPACE_SESSION);
    workspaces.push(target);
    const exchange = d.exchange;
    let waits = [];
    d.exchange = (frames, opts) => {
      if (frames[0].type !== 'list_workspaces') return exchange(frames, opts);
      waits.push(opts.waitMs);
      return exchange(frames, { ...opts, waitMs: 250 });
    };
    const answer = (rows, more) => (m) => [{ type: 'workspace_list', request_id: m.request_id, workspaces: rows, ...more }];
    const named = [
      [answer([target], { partial: true }), /list is incomplete/],
      [answer([target, null]), /unreadable entry/],
    ];
    const rival = lane('other', IDLE, { sessionAliases: [WORKSPACE_SESSION] });
    const unnamed = [
      [answer([target, rival]), /another workspace reports the same session id/],
      [answer([target, lane('other', WORKSPACE_SESSION, { aliases: [null] })]), /another workspace reports the same session id/],
      [answer([target, null, rival], { partial: true }), /another workspace reports the same session id/],
      [answer([target, null, { ...target }], { partial: true }), /lists 2 entries for workspace/],
      [answer([{ ...target, archived: true }], { partial: true }), /list is incomplete/],
      [answer([{ ...target, hostId: 'far' }, null]), /unreadable entry/],
      [() => [], /did not list its workspaces \(the app did not answer in time\)/],
      [answer([]), /does not show workspace/],
      [answer([{ ...target, activeSessionId: IDLE }]), /conflicting session ids/],
    ];
    for (const [reply, reason] of [...named, ...unnamed, ...named, ...unnamed]) {
      list = reply;
      const r = await create(d, args);
      assert.deepEqual([r.ok, r.created, r.reused, r.workspace_id, r.delivery_state], [false, 'unknown', true, workspace_id, 'not_sent']);
      assert.match(r.error, reason);
      assert.match(r.error, /not sent\. Repeat shepherd create with the same inputs and the same --idempotency-key; do not create another session$/);
      assert.equal(r.candidate_session_id, named.some(([x]) => x === reply) ? WORKSPACE_SESSION : undefined);
      if (r.candidate_session_id) assert.match(r.error, new RegExp(`Session ${WORKSPACE_SESSION} .*still needs its first message`));
    }
    // The fake socket only frames short replies. Supply this large listing directly.
    const aliases = Array(200_000).fill(null);
    for (const id of [WORKSPACE_SESSION, IDLE]) {
      const large = await create({ ...d, exchange: async () => [{ type: 'workspace_list', workspaces: [target, lane('other', id, { aliases })] }] }, args);
      assert.equal(large.created, 'unknown');
      assert.equal(large.candidate_session_id, id === WORKSPACE_SESSION ? undefined : WORKSPACE_SESSION);
    }
    list = () => [];
    d.sql = async (query) => (query.includes(workspace_id) && query.includes('FROM workspaces w') ? [{ project_session_id: workspace_id, session_id: WORKSPACE_SESSION, archived: 0 }] : []);
    assert.equal((await create(d, args)).candidate_session_id, WORKSPACE_SESSION, "the app's records name it when the app cannot list");
    assert.deepEqual([...new Set(waits)], [120_000], 'a busy app gets longer to list its workspaces');
    assert.equal(app.received.some((m) => m.type === 'send_message'), false);
    list = null;
    for (let i = 0; i < 3; i++) assert.equal((await create(d, args)).delivery_state, 'accepted');
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
    assert.equal(app.received.filter((m) => m.type.startsWith('create_')).length, 2);
  });
});

test('a repeat that times out reports the kickoff an overlapping one sent meanwhile', async () => {
  const workspaces = [];
  await withCopilot({ projects: [{ id: 'p1' }], workspaces, reply(m) {
    if (m.type === 'create_session') return [{ type: 'socket_error' }];
  } }, async ({ d, app }) => {
    const args = { project_id: 'p1', kickoff: { prompt: 'Go' }, idempotency_key: 'overlap' };
    workspaces.push(lane((await create(d, args)).workspace_id, WORKSPACE_SESSION));
    const slow = await create({ ...d, exchange: async (frames, opts) => {
      if (frames[0].type !== 'list_workspaces') return d.exchange(frames, opts);
      assert.equal((await create(d, args)).delivery_state, 'accepted');
      return [];
    } }, args);
    assert.equal(slow.delivery_state, 'accepted');
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
  });
});

test('a slow repeat never reports an older not_sent after a later one may have sent the kickoff', async () => {
  const workspaces = [];
  let answer = (m) => (m.type === 'set_session_mode' ? [{ type: 'socket_error' }] : undefined);
  await withCopilot({ projects: [{ id: 'p1' }], workspaces, reply: (m) => answer?.(m) }, async ({ d, app }) => {
    const args = { project_id: 'p1', kickoff: { prompt: 'Go' }, idempotency_key: 'three' };
    const { workspace_id } = await create(d, args);
    workspaces.push(lane(workspace_id, WORKSPACE_SESSION));
    const slow = await create({ ...d, exchange: async (frames, opts) => {
      if (frames[0].type !== 'list_workspaces') return d.exchange(frames, opts);
      answer = (m) => (m.type === 'list_workspaces' ? [{ type: 'workspace_list', request_id: m.request_id, workspaces: [] }] : undefined);
      assert.equal((await create(d, args)).delivery_state, 'not_sent');
      answer = (m) => (m.type === 'send_message' ? [{ type: 'socket_error' }] : undefined);
      assert.equal((await create(d, args)).delivery_state, 'unknown');
      return [];
    } }, args);
    assert.equal(slow.delivery_state, 'unknown', slow.error);
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
  });
});

test('a matched workspace reply cannot redirect an ordinary create to another repository, host or archived session', async () => {
  let evidence;
  await withCopilot({ projects: [{ id: 'p1' }], reply(m) {
    if (m.type === 'create_worktree_workspace') return [{
      type: 'workspace_created', request_id: m.request_id,
      workspace: { id: 'other', repositoryId: 'p1', displayPath: '/work/other', session: { sessionId: IDLE }, ...evidence },
    }];
  } }, async ({ d, app }) => {
    for (evidence of [{ repositoryId: 'p2' }, { projectId: 'p2' }, { hostId: 'remote' }, { archivedAt: 'yesterday' },
      { session: { sessionId: IDLE, archivedAt: 'yesterday' } }, { session: { sessionId: IDLE, executionLocation: 'remote' } }]) {
      const result = await create(d, { project_id: 'p1', name: 'Review', kickoff: { prompt: 'Go' } });
      assert.equal(result.created, 'unknown');
    }
    assert.ok(app.received.every((m) => ['list_repositories', 'create_worktree_workspace'].includes(m.type)));
  });
});

test('recovery requires positive evidence of an empty workspace before opening its first session', async () => {
  const workspaces = [];
  await withCopilot({ projects: [{ id: 'p1' }], workspaces, reply(m) {
    if (m.type === 'create_worktree_workspace') return [{ type: 'socket_error' }];
  } }, async ({ d, app }) => {
    const args = { project_id: 'p1', idempotency_key: 'late', kickoff: { prompt: 'Go' } };
    const { branch_name } = await create(d, args);
    const workspace = { id: 'late', branch: branch_name, workspaceType: 'worktree', repositoryId: 'p1', displayPath: '/work/late' };
    for (const partial of [{ session: { id: 'existing', isRunning: true } }, {}, { session: null, sessionIds: ['existing'] }]) {
      workspaces[0] = { ...workspace, ...partial };
      assert.equal((await create(d, args)).created, 'unknown');
    }
    assert.ok(app.received.every((m) => ['list_repositories', 'create_worktree_workspace', 'list_workspaces'].includes(m.type)));
    workspaces[0] = { ...workspace, session: null };
    assert.equal((await create(d, args)).delivery_state, 'accepted');
    assert.equal(app.received.filter((m) => m.type === 'create_session').length, 1);
  });
});

test('keyed create stops at refused or unconfirmed setup and retries only unfinished steps', async () => {
  const workspaces = [lane('w-new', WORKSPACE_SESSION)];
  let reject;
  await withCopilot({ projects: [{ id: 'p1' }], workspaces, reply(m) {
    if (m.type === reject?.step) return [{ session_id: m.session_id, request_id: m.request_id, ...reject.reply }];
  } }, async ({ d, app }) => {
    const args = { project_id: 'p1', name: 'Review', idempotency_key: 'setup', kickoff: { prompt: 'Go', mode: 'plan' } };
    const exchange = d.exchange;
    d.exchange = (frames, opts) => exchange(frames, frames[0].type === reject?.step ? { ...opts, waitMs: 250 } : opts);
    for (reject of [
      { step: 'rename_session', reply: { type: 'error', message: 'title refused' } },
      { step: 'rename_session', reply: { type: 'session_title_updated', title: 'Wrong' } },
      { step: 'rename_session', reply: { type: 'session_title_updated', title: 'Review', session_id: IDLE } },
      { step: 'set_session_mode', reply: { type: 'session_mode_result', success: false, error: 'mode refused' } },
      { step: 'set_session_mode', reply: { type: 'session_mode_result', mode: 'autopilot' } },
      { step: 'set_session_mode', reply: { type: 'session_mode_result', mode: 'plan', request_id: 'unrelated' } },
    ]) {
      const r = await create(d, args);
      assert.deepEqual([r.ok, r.created, r.session_id, r.delivery_state], [false, true, WORKSPACE_SESSION, 'not_sent']);
      assert.match(r.error, reject.step === 'rename_session' ? /name/ : /mode/);
      assert.match(r.error, /same --idempotency-key/);
      assert.equal(app.received.at(-1).type, reject.step);
    }
    reject = null;
    const result = await create(d, args);
    assert.equal(result.delivery_state, 'accepted', result.error);
    assert.deepEqual(await create(d, args), result);
    assert.equal(app.received.filter((m) => m.type === 'rename_session').length, 4, 'confirmed rename survives later mode failures');
    assert.equal(app.received.filter((m) => m.type === 'set_session_mode').length, 4);
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
  });
});

test('a create still sends its first message when the app must start an idle session again before setting its mode', async () => {
  const COLD_START_MS = 214000;
  await withCopilot({ projects: [{ id: 'p1' }] }, async ({ d, app }) => {
    const { exchange } = d;
    d.exchange = async (frames, opts) => (frames[0].type === 'set_session_mode' && opts.waitMs < COLD_START_MS ? [] : exchange(frames, opts));
    const result = await create(d, { project_id: 'p1', idempotency_key: 'cold', kickoff: { prompt: 'Go' } });
    assert.equal(result.delivery_state, 'accepted', result.error);
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
  });
});

test('a keyed create without a prompt does not cache a failed rename as completion', async () => {
  let refuse = true;
  await withCopilot({ reply(m) {
    if (m.type === 'rename_session' && refuse) return [{ type: 'error', request_id: m.request_id, message: 'refused' }];
  } }, async ({ d, app }) => {
    const args = { name: 'Notes', idempotency_key: 'notes' };
    const first = await create(d, args);
    assert.equal(first.ok, false);
    assert.equal(first.created, true);
    assert.equal(first.delivery_state, undefined);
    refuse = false;
    assert.equal((await create(d, args)).ok, true);
    assert.equal((await create(d, args)).ok, true);
    assert.deepEqual(app.received.map((m) => m.type), ['create_session', 'rename_session', 'rename_session']);
  });
});

test('a failed model preflight and an overlapping create cannot disagree about whether the kickoff was sent', async () => {
  await withCopilot({ reply(m) {
    if (m.type === 'list_models') return [{ type: 'models', request_id: m.request_id, models: ['available'] }];
  } }, async ({ d, app }) => {
    const args = { session_kind: 'chat', idempotency_key: 'model', kickoff: { prompt: 'Go', mode: 'interactive' } };
    const { promise: checking, resolve: started } = Promise.withResolvers();
    const { promise: resume, resolve: release } = Promise.withResolvers();
    const slow = create({ ...d, sql: async () => { started(); await resume; return []; } }, args);
    await checking;
    const failed = await create({ ...d, sql: async () => [{ id: CHAT_SESSION, model: 'retired' }] }, args);
    release();
    const other = await slow;
    assert.equal(failed.delivery_state, 'not_sent');
    assert.equal(other.delivery_state, failed.delivery_state);
    assert.equal(app.received.some((m) => m.type === 'send_message'), false);
    assert.equal((await create(d, args)).delivery_state, 'accepted');
    assert.equal((await create(d, args)).delivery_state, 'accepted');
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
  });
});

test('a saved session can retry a provably unsent kickoff after the socket returns', async () => {
  await withCopilot({}, async ({ d, app, home }) => {
    const args = { name: 'Review', idempotency_key: 'offline', kickoff: { prompt: 'Go' } };
    await assert.rejects(create({ ...d, exchange(frames, opts) {
      if (frames[0].type === 'rename_session') throw new Error('interrupted');
      return d.exchange(frames, opts);
    } }, args), /interrupted/);
    const port = path.join(home, 'run', 'ws.port');
    fs.renameSync(port, `${port}.offline`);
    const offline = await create(d, args);
    assert.equal(offline.created, true);
    assert.equal(offline.delivery_state, 'not_sent');
    assert.match(offline.error, /same --idempotency-key/);
    fs.renameSync(`${port}.offline`, port);
    assert.equal((await create(d, args)).delivery_state, 'accepted');
    assert.equal((await create(d, args)).delivery_state, 'accepted');
    assert.deepEqual(app.received.filter((m) => ['create_session', 'send_message'].includes(m.type)).map((m) => m.type), ['create_session', 'send_message']);
  });
});

test('a socket error after the kickoff write is not proof that another dispatch is safe', async () => {
  await withCopilot({ reply(m) {
    if (m.type === 'send_message') return [{ type: 'socket_error', message: 'connection lost' }];
  } }, async ({ d, app }) => {
    const args = { idempotency_key: 'disconnect', kickoff: { prompt: 'Go' } };
    const first = await create(d, args);
    const retry = await create(d, args);
    assert.equal(first.delivery_state, 'unknown');
    assert.equal(retry.delivery_state, 'unknown');
    assert.equal(retry.session_id, CHAT_SESSION);
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
  });
});

test('a missed keyed kickoff retries once on the original session, even with concurrent callers', async () => {
  let lost = true;
  await withCopilot({ projects: [{ id: 'p1' }], workspaces: [lane('w-new', WORKSPACE_SESSION)], reply(m) {
    if (m.type === 'send_message' && lost) return [];
  } }, async ({ d, app, home }) => {
    const args = { project_id: 'p1', name: 'Review', idempotency_key: 'missed', kickoff: { prompt: 'Read the brief' } };
    const claim = Date.now();
    d.now = () => claim;
    d.sendWaitMs = 300;
    const start = { type: 'session.start', data: { sessionId: WORKSPACE_SESSION }, at: claim - 1000 };
    writeHistory(home, WORKSPACE_SESSION, [start]);
    assert.equal((await create(d, args)).delivery_state, 'unknown');
    lost = false;
    d.now = () => claim + 6000;
    writeHistory(home, WORKSPACE_SESSION, [start, { type: 'session.mode_changed', at: claim },
      { type: 'session.shutdown', at: claim + 1000 }, { type: 'session.resume', data: start.data, at: claim + 2000 },
      { type: 'session.shutdown', at: claim + 3000 }]);
    const replies = await Promise.all([create(d, args), create(d, args)]);
    const saved = await create(d, args);
    assert.equal(saved.delivery_state, 'accepted');
    assert.ok(replies.some((r) => r.ok));
    for (const r of [...replies, saved]) assert.deepEqual([r.session_id, r.workspace_id, r.reused], [WORKSPACE_SESSION, 'w-new', true]);
    const sends = app.received.filter((m) => m.type === 'send_message');
    assert.deepEqual(sends.map((m) => [m.session_id, m.prompt]), Array(2).fill([WORKSPACE_SESSION, sends[0].prompt]));
    assert.deepEqual(app.received.filter((m) => m.type.startsWith('create_') || ['rename_session', 'set_session_mode'].includes(m.type)).map((m) => m.type),
      ['create_worktree_workspace', 'create_session', 'rename_session', 'set_session_mode']);
  });
});

test('a keyed kickoff stays unknown with incomplete, stale, conflicting or queued evidence', async () => {
  let queue;
  await withCopilot({ reply(m) {
    if (m.type === 'send_message') return [{ type: 'socket_error' }];
    if (m.type === 'get_session_queue' && queue) return [{ type: 'command_result', request_id: m.request_id, session_id: m.session_id, data: queue }];
  } }, async ({ d, app, home }) => {
    const args = { idempotency_key: 'uncertain', kickoff: { prompt: 'Go' } };
    const claim = Date.now();
    d.now = () => claim;
    assert.equal((await create(d, args)).delivery_state, 'unknown');
    d.now = () => claim + 5000;
    const start = { type: 'session.start', data: { sessionId: CHAT_SESSION }, at: claim - 2000 };
    const stop = { type: 'session.shutdown', at: claim + 1000 };
    const message = { type: 'user.message', data: { content: 'Anything' }, at: claim + 500 };
    const check = async (why) => {
      const r = await create(d, args);
      assert.deepEqual([r.delivery_state, r.session_id, r.reused], ['unknown', CHAT_SESSION, true], why);
      assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1, why);
    };
    writeHistory(home, IDLE, [{ ...start, data: { sessionId: IDLE } }, stop]);
    await check('no local log for the created session');
    for (const events of [[start], [stop], [{ ...start, data: { sessionId: IDLE } }, stop],
      [start, { ...stop, at: claim - 1 }], [start, { ...stop, at: claim }], [start, { ...stop, at: claim + 6000 }],
      [start, stop, { type: 'session.resume', data: start.data, at: claim + 1500 }]]) {
      writeHistory(home, CHAT_SESSION, events);
      await check(JSON.stringify(events));
    }
    const file = writeHistory(home, CHAT_SESSION, [start, stop]);
    for (const tail of ['{"type":"user.mes', 'broken\n', 'null\n', JSON.stringify({ type: 'user.message' })]) {
      writeHistory(home, CHAT_SESSION, [start, stop]);
      fs.appendFileSync(file, tail);
      await check(tail);
    }
    writeHistory(home, CHAT_SESSION, [start]);
    fs.appendFileSync(file, `${JSON.stringify({ type: 'session.shutdown', timestamp: new Date(stop.at).toISOString(), agentId: 'child' })}\n`);
    await check('only a child stopped');
    writeHistory(home, CHAT_SESSION, [start, stop]);
    fs.appendFileSync(file, `${JSON.stringify({ type: 'session.resume', timestamp: new Date(claim + 2000).toISOString(), agentId: null })}\n`);
    await check('a malformed resume is not a child event');
    for (const type of ['assistant.turn_start', 'tool.execution_start', 'permission.requested']) {
      writeHistory(home, CHAT_SESSION, [start, stop, { type, at: claim + 2000 }]);
      await check(type);
    }
    writeHistory(home, CHAT_SESSION, [start, stop]);
    for (queue of [{ items: [{ kind: 'message' }] }, { items: [], partial: true }, { items: [], in_flight_steering_count: 1 }]) {
      await check(JSON.stringify(queue));
    }
    assert.equal(app.received.filter((m) => m.type === 'get_session_queue').length, 3);
    queue = { items: [] };
    writeHistory(home, CHAT_SESSION, [start, message, stop]);
    await check('a user message preceded shutdown');
  });
});

test('a keyed kickoff remembers a message after a malformed resume even if the log is shortened', async () => {
  await withCopilot({ reply(m) {
    if (m.type === 'send_message') return [{ type: 'socket_error' }];
  } }, async ({ d, app, home }) => {
    const args = { idempotency_key: 'shortened', kickoff: { prompt: 'Go' } };
    const claim = Date.now();
    d.now = () => claim;
    assert.equal((await create(d, args)).delivery_state, 'unknown');
    d.now = () => claim + 4000;
    const events = [{ type: 'session.start', data: { sessionId: CHAT_SESSION }, at: claim - 1 }, { type: 'session.shutdown', at: claim + 1000 }];
    const file = writeHistory(home, CHAT_SESSION, events);
    fs.appendFileSync(file, `${JSON.stringify({ type: 'session.resume', timestamp: new Date(claim + 2000).toISOString(), agentId: null })}\n`);
    fs.appendFileSync(file, `${JSON.stringify({ type: 'user.message', timestamp: new Date(claim + 3000).toISOString(), data: { content: 'Go' } })}\n`);
    assert.equal((await create(d, args)).delivery_state, 'unknown');
    writeHistory(home, CHAT_SESSION, events);
    assert.equal((await create(d, args)).delivery_state, 'unknown');
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
  });
});

test('a legacy keyed kickoff uses the reservation write time, not session creation or the last poll', async () => {
  let lost = true;
  await withCopilot({ reply(m) {
    if (m.type === 'send_message' && lost) return [{ type: 'socket_error' }];
  } }, async ({ d, home, state, app }) => {
    const args = { idempotency_key: 'legacy-kickoff', kickoff: { prompt: 'Go' } };
    assert.equal((await create(d, args)).delivery_state, 'unknown');
    lost = false;
    const dir = path.join(state, 'create-receipts');
    const file = path.join(dir, fs.readdirSync(dir)[0], 'kickoff.json');
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete record.data.dispatch;
    record.data.error = `Kickoff delivery is unknown. Run shepherd messages ${CHAT_SESSION} to look for it. Not finding it there does not make sending again safe; do not create another session`;
    record.check = createHash('sha256').update(JSON.stringify([record.fingerprint, 'kickoff', record.data])).digest('hex');
    fs.writeFileSync(file, JSON.stringify(record));
    const claim = Math.ceil(fs.statSync(file).mtimeMs);
    const start = { type: 'session.start', data: { sessionId: CHAT_SESSION }, at: claim - 2000 };
    d.now = () => claim + 5000;
    writeHistory(home, CHAT_SESSION, [start, { type: 'session.shutdown', at: claim + 1000 }]);
    const pending = await create(d, args);
    assert.equal(pending.delivery_state, 'unknown', 'an old sender can still be waiting for its reply');
    assert.match(pending.error, /shepherd messages .*same inputs and --idempotency-key.*not send separately/i);
    d.now = () => claim + 11 * 60_000;
    writeHistory(home, CHAT_SESSION, [{ ...start, data: { sessionId: IDLE } }, { type: 'user.message', data: { sessionId: IDLE, content: 'Unrelated' }, at: claim + 1000 }]);
    assert.equal((await create(d, args)).delivery_state, 'unknown');
    writeHistory(home, CHAT_SESSION, [start, { type: 'session.shutdown', at: claim - 1000 }]);
    assert.equal((await create(d, args)).delivery_state, 'unknown');
    writeHistory(home, CHAT_SESSION, [start, { type: 'session.shutdown', at: claim + 1000 }]);
    assert.equal((await create(d, args)).delivery_state, 'accepted');
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 2);
  });
});

test('a keyed kickoff cannot reuse a shutdown for a later attempt or race an outstanding reply', async () => {
  const waiting = Promise.withResolvers();
  let sends = 0;
  await withCopilot({ reply(m) {
    if (m.type !== 'send_message') return;
    if (++sends === 1) { waiting.resolve(m); return []; }
    if (sends === 2) return [{ type: 'socket_error' }];
  } }, async ({ d, app, home }) => {
    const args = { idempotency_key: 'second', kickoff: { prompt: 'Go' } };
    const claim = Date.now();
    d.now = () => claim;
    const first = create(d, args);
    const pending = await waiting.promise;
    const start = { type: 'session.start', data: { sessionId: CHAT_SESSION }, at: claim - 1 };
    const stop = { type: 'session.shutdown', at: claim + 1000 };
    writeHistory(home, CHAT_SESSION, [start, stop]);
    d.now = () => claim + 2000;
    assert.equal((await create(d, args)).delivery_state, 'unknown');
    assert.equal(sends, 1);
    app.push({ type: 'error', request_id: pending.request_id, message: 'lost' });
    assert.equal((await first).delivery_state, 'unknown');
    assert.equal((await create(d, args)).delivery_state, 'unknown');
    assert.equal(sends, 2);
    assert.equal((await create(d, args)).delivery_state, 'unknown');
    assert.equal(sends, 2);
    d.now = () => claim + 5000;
    writeHistory(home, CHAT_SESSION, [start, stop, { type: 'session.resume', data: start.data, at: claim + 3000 }, { ...stop, at: claim + 4000 }]);
    assert.equal((await create(d, args)).delivery_state, 'accepted');
    assert.equal(sends, 3);
  });
});

test('a late user message before the keyed kickoff retry reaches the socket prevents delivery', async () => {
  await withCopilot({ projects: [{ id: 'p1' }], workspaces: [lane('w-new', WORKSPACE_SESSION)], reply(m) {
    if (m.type === 'send_message') return [{ type: 'socket_error' }];
  } }, async ({ d, app, home }) => {
    const args = { project_id: 'p1', idempotency_key: 'late-message', kickoff: { prompt: 'Go' } };
    const claim = Date.now();
    d.now = () => claim;
    assert.equal((await create(d, args)).delivery_state, 'unknown');
    d.now = () => claim + 3000;
    const events = [{ type: 'session.start', data: { sessionId: WORKSPACE_SESSION }, at: claim - 1 }, { type: 'session.shutdown', at: claim + 1000 }];
    writeHistory(home, WORKSPACE_SESSION, events);
    const exchange = (frames, opts) => {
      if (frames[0].type === 'send_message') writeHistory(home, WORKSPACE_SESSION, [...events, { type: 'user.message', at: claim + 2000 }]);
      return d.exchange(frames, opts);
    };
    exchange.supportsBeforeSend = true;
    assert.equal((await create({ ...d, exchange }, args)).delivery_state, 'unknown');
    writeHistory(home, WORKSPACE_SESSION, events);
    assert.equal((await create(d, args)).delivery_state, 'unknown');
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
  });
});

test('a keyed kickoff rechecks ownership and the queue, including changes during workspace lookup', async () => {
  let listing, queued = false, lost = true;
  const workspaces = [lane('w-new', WORKSPACE_SESSION)];
  await withCopilot({ projects: [{ id: 'p1' }], workspaces, reply(m) {
    if (m.type === 'send_message' && lost) return [{ type: 'socket_error' }];
    if (m.type === 'list_workspaces') {
      if (listing === 'queue') { queued = true; return; }
      return [{ type: 'workspace_list', workspaces, ...listing }];
    }
    if (m.type === 'get_session_queue' && queued) return [{ type: 'command_result', request_id: m.request_id, data: { items: [{ kind: 'message' }] } }];
  } }, async ({ d, app, home }) => {
    const args = { project_id: 'p1', idempotency_key: 'late-queue', kickoff: { prompt: 'Go' } };
    const claim = Date.now();
    d.now = () => claim;
    assert.equal((await create(d, args)).delivery_state, 'unknown');
    lost = false;
    d.now = () => claim + 3000;
    writeHistory(home, WORKSPACE_SESSION, [{ type: 'session.start', data: { sessionId: WORKSPACE_SESSION }, at: claim - 1 }, { type: 'session.shutdown', at: claim + 1000 }]);
    for (listing of [{ truncated: true }, { success: false }, { partial: true }, { workspaces: [...workspaces, lane('other', WORKSPACE_SESSION)] },
      { workspaces: [...workspaces, lane('other', IDLE, { copilotSessionId: WORKSPACE_SESSION })] },
      { workspaces: [...workspaces, lane('other', IDLE, { aliases: [WORKSPACE_SESSION] })] }, 'queue']) {
      assert.equal((await create(d, args)).delivery_state, 'unknown', JSON.stringify(listing));
    }
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
    queued = false;
    listing = {};
    const exchange = (frames, opts) => {
      if (frames[0].type === 'send_message') queued = true;
      return d.exchange(frames, opts);
    };
    exchange.supportsBeforeSend = true;
    assert.equal((await create({ ...d, exchange }, args)).delivery_state, 'unknown', 'queued while the socket opened');
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
    queued = false;
    assert.equal((await create(d, args)).delivery_state, 'accepted');
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 2);
  });
});

test('overlapping keyed kickoff recoveries share a preflight failure and cannot forget later delivery', async () => {
  const checking = Promise.withResolvers(), resume = Promise.withResolvers();
  let lost = true;
  await withCopilot({ reply(m) {
    if (m.type === 'send_message' && lost) return [{ type: 'socket_error' }];
    if (m.type === 'list_models') return [{ type: 'models', request_id: m.request_id, models: ['available'] }];
  } }, async ({ d, home, app }) => {
    const args = { idempotency_key: 'overlap-retry', kickoff: { prompt: 'Go' } };
    const claim = Date.now();
    d.now = () => claim;
    assert.equal((await create(d, args)).delivery_state, 'unknown');
    d.now = () => claim + 3000;
    lost = false;
    const events = [{ type: 'session.start', data: { sessionId: CHAT_SESSION }, at: claim - 1 }, { type: 'session.shutdown', at: claim + 1000 }];
    writeHistory(home, CHAT_SESSION, events);
    const slow = create({ ...d, exchange: async (frames, options) => {
      if (frames[0].type === 'get_session_queue') { checking.resolve(); await resume.promise; }
      return d.exchange(frames, options);
    } }, args);
    await checking.promise;
    const unavailable = async () => [{ id: CHAT_SESSION, model: 'retired' }];
    const failed = await create({ ...d, sql: unavailable }, args);
    resume.resolve();
    assert.equal(failed.delivery_state, 'not_sent');
    assert.equal((await slow).delivery_state, 'not_sent');
    const late = await create({ ...d, sql: async () => {
      writeHistory(home, CHAT_SESSION, [...events, { type: 'user.message', at: claim + 2000 }]);
      return unavailable();
    } }, args);
    assert.equal(late.delivery_state, 'unknown');
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
  });
});

test('a late creation refusal cannot erase a keyed kickoff while a missed attempt is being recovered', async () => {
  const opening = Promise.withResolvers(), checking = Promise.withResolvers(), resume = Promise.withResolvers();
  let lost = true;
  await withCopilot({ projects: [{ id: 'p1' }], workspaces: [lane('w-new', WORKSPACE_SESSION)], reply(m) {
    if (m.type === 'create_session') { opening.resolve(m); return []; }
    if (m.type === 'send_message' && lost) return [{ type: 'socket_error' }];
  } }, async ({ d, home, app }) => {
    const args = { project_id: 'p1', idempotency_key: 'late-refusal', kickoff: { prompt: 'Go' } };
    const claim = Date.now();
    d.now = () => claim;
    const original = create(d, args);
    const request = await opening.promise;
    assert.equal((await create(d, args)).delivery_state, 'unknown');
    d.now = () => claim + 3000;
    lost = false;
    writeHistory(home, WORKSPACE_SESSION, [{ type: 'session.start', data: { sessionId: WORKSPACE_SESSION }, at: claim - 1 }, { type: 'session.shutdown', at: claim + 1000 }]);
    const retry = create({ ...d, exchange: async (frames, options) => {
      if (frames[0].type === 'list_workspaces') { checking.resolve(); await resume.promise; }
      return d.exchange(frames, options);
    } }, args);
    await checking.promise;
    app.push({ type: 'session_creation_failed', request_id: request.request_id, message: 'refused' });
    const refused = await original;
    resume.resolve();
    const recovered = await retry;
    assert.deepEqual([refused.session_id, refused.delivery_state], [WORKSPACE_SESSION, 'unknown']);
    assert.deepEqual([recovered.session_id, recovered.delivery_state], [WORKSPACE_SESSION, 'accepted']);
    assert.equal(app.received.filter((m) => m.type === 'create_session').length, 1);
  });
});

test('formatForApp wraps paths and commands in code and escapes a stray tilde', () => {
  assert.equal(formatForApp('See ~/Library/Caches/x, then /usr/local/bin/node.'), 'See `~/Library/Caches/x`, then `/usr/local/bin/node`.');
  assert.equal(formatForApp('Run:\n$ npm test'), 'Run:\n`npm test`');
  assert.equal(formatForApp('already `~/a` and https://x.test/~u stay'), 'already `~/a` and https://x.test/~u stay');
  assert.equal(formatForApp('about ~5 minutes'), 'about \\~5 minutes');
  assert.equal(formatForApp('```\n~/a\n```'), '```\n~/a\n```');
});

test('enqueue goes first only with a complete empty queue and no steering in either reply shape', async (t) => {
  for (const type of ['command_result', 'session_queue']) {
    await t.test(type, async () => {
      let data = { items: [] };
      await withCopilot({ workspaces: sidebar(), reply: (m) => {
        const ids = { request_id: m.request_id, session_id: m.session_id };
        if (m.type === 'probe_session_liveness') return [{ ...ids, type: 'session_liveness_result', status: 'responsive', is_running: false }];
        if (m.type === 'get_session_queue') return [{ ...ids, type, data }];
      } }, async ({ d, home, app }) => {
        fs.appendFileSync(writeHistory(home, IDLE, []), turn('previous', 'Done'));
        for (const [queue, expected] of [
          [{ items: [] }, 'immediate'],
          [{ items: [], in_flight_steering_count: 0, steering_messages: [] }, 'immediate'],
          [{ items: [], in_flight_steering_count: 1, steering_messages: [] }, 'enqueue'],
          [{ items: [], in_flight_steering_count: 0, steering_messages: [{ text: 'Continue' }] }, 'enqueue'],
          [{ items: [{ kind: 'message', text: 'Earlier work' }] }, 'enqueue'],
        ]) {
          data = queue;
          await send(d, { session_id: IDLE, message: 'Another job', delivery_mode: 'enqueue', as_user: true });
          assert.equal(app.received.filter((m) => m.type === 'send_message').at(-1).delivery_mode, expected);
        }
      });
    });
  }
});

test('a queued delivery remains observable while unrelated steering is active', async (t) => {
  for (const type of ['command_result', 'session_queue']) {
    await t.test(type, async () => {
      const items = [];
      let steering = { in_flight_steering_count: 1, steering_messages: [] };
      await withCopilot({ workspaces: sidebar(), reply: (m) => {
        if (m.type === 'get_session_queue') return [{ type, request_id: m.request_id, session_id: m.session_id, data: { items, ...steering } }];
        if (m.type === 'send_message') items.push({ kind: 'message', text: m.prompt, request_id: m.request_id });
      } }, async ({ d, home }) => {
        writeHistory(home, IDLE, []);
        const sent = await send(d, { session_id: IDLE, message: 'Queued job', delivery_mode: 'enqueue' });
        assert.equal(sent.receipt_state, 'queued');
        steering = { in_flight_steering_count: 0, steering_messages: [{ text: 'Continue other work' }] };
        const checked = await runOperation('messages', { session_id: IDLE, request_id: sent.request_id }, d);
        assert.equal(checked.receipt_state, 'queued');
        assert.equal(checked.ahead, 0);
      });
    });
  }
});

test('enqueue keeps its place when a finished turn is not enough evidence to go first', async () => {
  const closed = turn('previous', 'Done');
  const cases = [
    ['active turn', closed + entry('assistant.turn_start')],
    ['between tool turns', turn('work', 'Checking', { tools: ['bash'] })],
    ['pending permission', closed + entry('permission.requested', { requestId: 'pending' })],
    ['pending input', entry('tool.execution_start', { toolCallId: 'ask', toolName: 'ask_user' }) + closed],
    ['active subagent', entry('subagent.started', { executionMode: 'background' }, undefined, { agentId: 'child' }) + closed],
    ['pending external tool', closed + entry('external_tool.requested', { toolCallId: 'external' })],
    ['new message', closed + entry('user.message', { content: 'First' })],
    ['only a nested agent finished', entry('assistant.turn_start') + entry('assistant.message', { content: 'Done' }, undefined, { agentId: 'child' }) + entry('assistant.turn_end', {}, undefined, { agentId: 'child' })],
    ['a new runtime', closed + entry('session.resume')],
    ['incomplete close', closed + entry('assistant.turn_start') + entry('assistant.turn_end')],
    ['partial last event', closed + '{"type":"assistant.turn_start"'],
    ['no history', ''],
    ['runtime reports running', closed],
    ['liveness is unavailable', closed],
    ['queue incomplete', closed],
    ['queue reports failure', closed],
    ['queue returned for another session', closed],
    ['item ahead', closed],
    ['queue unavailable', closed],
    ['work starts during the check', closed],
  ];
  let current, file;
  await withCopilot({ workspaces: sidebar(), reply: (m) => {
    const ids = { request_id: m.request_id, session_id: m.session_id };
    if (m.type === 'probe_session_liveness') return [{ ...ids, type: 'session_liveness_result', status: current === 'liveness is unavailable' ? 'unavailable' : 'responsive', is_running: current === 'runtime reports running' }];
    if (m.type === 'get_session_queue') {
      if (current === 'queue unavailable') return [{ ...ids, type: 'error', message: 'unavailable' }];
      if (current === 'queue incomplete') return [{ ...ids, type: 'session_queue', data: { items: [], partial: true } }];
      if (current === 'queue reports failure') return [{ ...ids, type: 'session_queue', data: { items: [], success: false } }];
      if (current === 'queue returned for another session') return [{ ...ids, type: 'session_queue', session_id: WORKING, data: { items: [] } }, { ...ids, type: 'error' }];
      if (current === 'work starts during the check') fs.appendFileSync(file, entry('assistant.turn_start'));
      return [{ ...ids, type: 'session_queue', data: { items: current === 'item ahead' ? [{ kind: 'message', id: 'first' }] : [] } }];
    }
  } }, async ({ d, home, app }) => {
    file = writeHistory(home, IDLE, []);
    for (const [name, history] of cases) {
      current = name;
      fs.writeFileSync(file, history);
      const start = app.received.length;
      const result = await send(d, { session_id: IDLE, message: 'Another job', delivery_mode: 'enqueue', as_user: true });
      assert.equal(result.ok, true, name);
      assert.deepEqual(app.received.slice(start).filter((m) => m.type === 'send_message').map((m) => m.delivery_mode), ['enqueue'], name);
    }
  });
});

test('enqueue needs a complete runtime boundary even when tool output hid a background agent', async () => {
  const started = entry('subagent.started', { executionMode: 'background' }, undefined, { agentId: 'worker' });
  const output = entry('tool.execution_complete', { result: 'x'.repeat(600 * 1024) });
  const ended = turn('last', 'Done');
  await withCopilot({ workspaces: sidebar(), reply: (m) => {
    if (m.type === 'probe_session_liveness') return [{ request_id: m.request_id, type: 'session_liveness_result', status: 'responsive', is_running: false }];
  } }, async ({ d, home, app }) => {
    const file = writeHistory(home, IDLE, []);
    for (const [prefix, expected] of [
      [started + output, 'enqueue'],
      [started + output.repeat(8), 'enqueue'],
      [started + output.repeat(8) + entry('session.resume'), 'immediate'],
      [output, 'immediate'],
    ]) {
      fs.writeFileSync(file, prefix + ended);
      await send(d, { session_id: IDLE, message: 'Review', delivery_mode: 'enqueue' });
      assert.equal(app.received.filter((m) => m.type === 'send_message').at(-1).delivery_mode, expected);
    }
  });
});

test('an explicitly truncated queue is never evidence of an empty queue', async () => {
  let envelope = true;
  await withCopilot({ workspaces: sidebar(), reply: (m) => {
    if (m.type === 'probe_session_liveness') return [{ request_id: m.request_id, type: 'session_liveness_result', status: 'responsive', is_running: false }];
    if (m.type === 'get_session_queue') return [{ request_id: m.request_id, type: 'session_queue', truncated: envelope, data: { items: [], truncated: !envelope } }];
  } }, async ({ d, home, app }) => {
    fs.appendFileSync(writeHistory(home, IDLE, []), turn('last', 'Done'));
    for (envelope of [true, false]) {
      const result = await send(d, { session_id: IDLE, message: 'Review', delivery_mode: 'enqueue' });
      assert.equal(result.receipt_state, 'unavailable');
    }
    assert.deepEqual(app.received.filter((m) => m.type === 'send_message').map((m) => m.delivery_mode), ['enqueue', 'enqueue']);
  });
});

test('a reused source send ID cannot credit two forwarded enqueues for one message or answer', async () => {
  let queued = [];
  await withCopilot({ workspaces: sidebar(), reply: (m) => {
    if (m.type === 'get_session_queue') return [{ request_id: m.request_id, type: 'session_queue', data: { items: queued } }];
    if (m.type === 'send_message') return [{ type: 'session_message_queued', request_id: m.request_id, message_id: `msg-${m.request_id}` }];
  } }, async ({ d, home, app }) => {
    const file = writeHistory(home, IDLE, []);
    const forwarded = { session_id: WORKING, machine: 'source.invalid', name: 'Source', send_id: 'reused' };
    const args = { session_id: IDLE, forwarded, message: 'Same task', delivery_mode: 'enqueue' };
    const a = await send(d, args);
    const b = await send(d, args);
    const [first, second] = app.received.filter((m) => m.type === 'send_message');
    assert.equal(first.prompt, second.prompt);
    assert.notEqual(a.request_id, b.request_id);
    const check = (sent) => runOperation('messages', { session_id: IDLE, request_id: sent.request_id }, d);
    queued = [{ kind: 'message', id: a.message_id, display_text: first.prompt }];
    for (const sent of [a, b]) assert.equal((await check(sent)).receipt_state, 'ambiguous');
    queued[0].message_id = b.message_id;
    assert.equal((await check(b)).receipt_state, 'queued');
    assert.equal((await check(a)).receipt_state, 'not_observed');
    queued = [];
    fs.appendFileSync(file, entry('user.message', { content: first.prompt }));
    for (const sent of [a, b]) assert.equal((await check(sent)).receipt_state, 'ambiguous');
    fs.writeFileSync(file, '\n' + entry('user.message', { content: first.prompt, requestId: a.request_id }));
    assert.equal((await check(a)).receipt_state, 'received');
    assert.equal((await check(b)).receipt_state, 'not_observed');
    let now = Date.now();
    d.now = () => now;
    d.sleep = async (ms) => {
      now += ms;
      fs.appendFileSync(file, entry('user.message', { content: first.prompt, interactionId: 'shared' }, now) + turn('shared', 'Whose answer?', { at: now }));
    };
    const waited = await send(d, { ...args, wait: true, timeout_ms: 1000 });
    assert.equal(waited.reply_state, 'unavailable');
    assert.equal(waited.reply, undefined);
    assert.equal(waited.receipt_state, 'ambiguous');
  });
});

test('an enqueue lookup follows the original dispatch, not an identical job, a new successor or a reused queue ID', async () => {
  let items = [], error = false;
  const reply = (m) => {
    const ids = { session_id: m.session_id, request_id: m.request_id };
    if (m.type === 'get_session_queue') return error ? [{ ...ids, type: 'error' }] : [{ ...ids, type: 'session_queue', data: { items } }];
    if (m.type !== 'send_message') return;
    items.push({ kind: 'message', id: `queue-${items.length}`, display_text: m.prompt });
    return [{ ...ids, type: 'session_message_sent', message_id: `message-${items.length}` }];
  };
  await withCopilot({ workspaces: [lane('w-old', OLD), lane('w-new', NEWER)], reply }, async ({ d, app, home, state }) => {
    fs.mkdirSync(state, { recursive: true });
    fs.writeFileSync(path.join(state, 'lineage.json'), JSON.stringify({ sessions: { [NEWER]: { predecessor: OLD, marker: 'structured', at: new Date().toISOString() } } }));
    const file = writeHistory(home, NEWER, [{ type: 'assistant.turn_start' }]);
    const args = { session_id: OLD, message: 'Same task', delivery_mode: 'enqueue', idempotency_key: 'private-key' };
    const first = await send(d, args);
    const second = await send(d, { ...args, idempotency_key: 'other-key' });
    assert.equal(first.status, 'accepted');
    assert.equal(first.receipt_state, 'queued');
    assert.equal(first.next, `shepherd messages ${NEWER} --request-id ${first.request_id}`);
    assert.equal(second.ahead, 1);
    const [a, b] = items;
    assert.notEqual(a.display_text, b.display_text);
    assert.doesNotMatch(a.display_text, /private-key/);
    const check = () => runOperation('messages', { session_id: NEWER, request_id: first.request_id }, d);
    fs.writeFileSync(path.join(state, 'lineage.json'), JSON.stringify({ sessions: { [OLD]: { predecessor: NEWER } } }));
    items = [a, a];
    assert.equal((await check()).receipt_state, 'ambiguous');
    items = [{ ...a, display_text: a.display_text.slice(0, -2) }, { ...a, request_id: second.request_id }, { ...b, id: first.message_id }];
    items.push({ ...a, requestId: first.request_id, request_id: second.request_id });
    fs.appendFileSync(file, entry('user.message', { content: b.display_text }) + turn('other', 'Unrelated'));
    assert.equal((await check()).receipt_state, 'not_observed');
    error = true;
    assert.equal((await check()).receipt_state, 'unavailable');
    fs.appendFileSync(file, entry('user.message', { content: a.display_text }));
    const retry = await send(d, args);
    assert.equal(retry.receipt_state, 'received');
    assert.equal(retry.reused, true);
    assert.equal(retry.request_id, first.request_id);
    assert.equal(retry.session_id, NEWER);
    assert.equal((await send(d, { ...args, delivery_mode: 'immediate' })).delivery_state, 'not_sent');
    fs.appendFileSync(file, entry('user.message', { content: a.display_text }));
    assert.equal((await check()).receipt_state, 'ambiguous');
    fs.renameSync(file, file + '.old');
    fs.writeFileSync(file, fs.readFileSync(file + '.old'));
    assert.equal((await check()).receipt_state, 'unavailable');
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 2);
    for (const name of fs.readdirSync(path.join(state, 'send-checks'))) {
      const record = path.join(state, 'send-checks', name);
      assert.equal(fs.statSync(record).mode & 0o077, 0);
      assert.doesNotMatch(fs.readFileSync(record, 'utf8'), /Same task|private-key|Unrelated/);
    }
  });
});

test('new work at socket open keeps enqueue, and the reported state follows the actual acknowledgement and queue', async () => {
  let items = [], file;
  const reply = (m) => {
    const ids = { session_id: m.session_id, request_id: m.request_id };
    if (m.type === 'probe_session_liveness') return [{ ...ids, type: 'session_liveness_result', status: 'responsive', is_running: false }];
    if (m.type === 'get_session_queue') return [{ ...ids, type: 'session_queue', data: { items } }];
    if (m.type === 'send_message') {
      items.push({ kind: 'message', id: 'q', display_text: m.prompt });
      return [{ ...ids, type: 'session_message_queued', message_id: 'm' }];
    }
  };
  await withCopilot({ workspaces: sidebar(), reply }, async ({ d, home, app }) => {
    file = writeHistory(home, IDLE, []);
    fs.appendFileSync(file, turn('old', 'Done'));
    const exchange = d.exchange;
    d.exchange = (frames, opts) => {
      if (frames[0].type === 'send_message') fs.appendFileSync(file, entry('assistant.turn_start'));
      return exchange(frames, opts);
    };
    d.exchange.supportsBeforeSend = true;
    const sent = await send(d, { session_id: IDLE, message: 'New job', delivery_mode: 'enqueue', as_user: true });
    assert.equal(sent.effective_delivery_mode, 'enqueue');
    assert.equal(sent.receipt_state, 'queued');
    assert.equal(sent.history_activity, 'work_in_progress');
    assert.deepEqual(app.received.filter((m) => m.type === 'send_message').map((m) => m.delivery_mode), ['enqueue']);
  });
});

test('a late enqueue acknowledgement does not reset --wait or trigger another send after the deadline', async () => {
  // The clock is pretend but the socket is real, and it gets what is left of the deadline: keep that to seconds.
  let now = Date.now();
  const started = now;
  await withCopilot({ workspaces: sidebar(), reply: (m) => {
    if (m.type === 'probe_session_liveness') {
      now += 4000;
      return [{ type: 'session_liveness_result', status: 'responsive', is_running: false, request_id: m.request_id }];
    }
    if (m.type === 'send_message') {
      now += 6000;
      return [{ type: 'session_message_queued', request_id: m.request_id, message_id: 'queued-at-boundary' }];
    }
  } }, async ({ d, home, app }) => {
    d.now = () => now;
    d.sleep = async (ms) => { now += ms; };
    const file = writeHistory(home, IDLE, []);
    fs.appendFileSync(file, turn('previous', 'Done'));
    const args = { session_id: IDLE, message: 'Another', delivery_mode: 'enqueue', wait: true, timeout_ms: 10_000, idempotency_key: 'deadline' };
    const result = await send(d, args);
    assert.equal(result.reply_state, 'timed_out');
    assert.equal(result.status, 'queued');
    assert.equal(result.receipt_state, 'unavailable');
    assert.equal(result.sent_at, new Date(started + 4000).toISOString());
    assert.equal(now, started + 10_000);
    const wire = app.received.find((m) => m.type === 'send_message');
    assert.equal(wire.delivery_mode, 'immediate');
    fs.appendFileSync(file, entry('user.message', { content: wire.prompt, interactionId: 'later' }, now + 1) + turn('later', 'Late', { at: now + 10 }));
    now += 20;
    const again = await send(d, { ...args, timeout_ms: 2000 });
    assert.equal(again.reply_state, 'timed_out');
    assert.equal(again.receipt_state, 'received');
    assert.equal(again.status, 'queued');
    assert.equal(again.request_id, result.request_id);
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
  });
});

test('a promoted enqueue remains checkable at the source during --wait and on the actual host after timeout', async () => {
  for (const via of [undefined, 'destination.invalid']) {
    let target, intent, now = Date.now();
    const reply = (m) => {
      const ids = { session_id: m.session_id, request_id: m.request_id };
      if (m.type === 'probe_session_liveness') return [{ ...ids, type: 'session_liveness_result', status: 'responsive', is_running: false }];
      if (m.type === 'send_message') {
        fs.appendFileSync(target, entry('user.message', { content: m.prompt, requestId: m.request_id }, now));
        return [{ ...ids, type: 'session_message_sent', message_id: 'original' }];
      }
    };
    await withCopilot({ workspaces: sidebar(), reply }, async ({ d, home, app }) => {
      const command = `shepherd send ${IDLE} ${via ? `--via ${via} ` : ''}--delivery enqueue --message Brief --wait --timeout 1s --idempotency-key brief --why handoff --json`;
      const history = writeHistory(home, WORKING, [{ type: 'tool.execution_start', data: { toolName: 'bash', toolCallId: 'source', arguments: { command } }, at: now }]);
      fs.writeFileSync(path.join(path.dirname(history), `inuse.${process.ppid}.lock`), '');
      d.listProcesses = async () => [{ pid: process.ppid, ppid: 1, startMs: now - 1000, command: 'node' }];
      d.hostname = () => 'source.invalid';
      d.now = () => now;
      target = writeHistory(home, IDLE, []);
      fs.appendFileSync(target, turn('previous', 'Finished'));
      const verify = () => runOperation('messages', { session_id: WORKING, sent: 'source' }, d);
      d.sleep = async (ms) => { intent ??= await verify(); now += ms; };
      d.ssh = async (host, input) => {
        assert.equal(host, via);
        const sent = await send(d, toolArgs('send', { input }));
        return { exit: sent.ok ? 0 : 1, output: JSON.stringify(sent) };
      };
      const args = { session_id: IDLE, message: 'Brief', delivery_mode: 'enqueue', via, wait: true, timeout_ms: 1000, idempotency_key: 'brief' };
      const sent = await send(d, args);
      assert.equal(sent.effective_delivery_mode, 'immediate');
      assert.equal(sent.reply_state, 'timed_out');
      assert.equal(sent.receipt_state, 'received');
      assert.equal(sent.next, `${via ? far(via) : 'shepherd'} messages ${IDLE} --request-id ${sent.request_id}${via ? ' --json' : ''}`);
      assert.equal(intent.evidence, 'recorded_intent');
      assert.equal(intent.prompt_sha256, sent.prompt_sha256);
      fs.appendFileSync(history, entry('tool.execution_complete', { toolCallId: 'source', success: false, result: JSON.stringify(sent) }));
      assert.equal((await verify()).evidence, 'recorded_send');
      assert.equal((await send(d, args)).request_id, sent.request_id);
      assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
    });
  }
});

test('send --wait times out without resending and reports busy age unaffected by inbound peers', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, home, app }) => {
    let now = Date.parse('2026-12-01T12:00:00Z');
    writeHistory(home, WORKING, [
      { type: 'assistant.turn_start', at: now - 600_000 },
      { type: 'user.message', data: { source: 'agent-peer', content: 'Inbound' }, at: now - 1000 },
    ]);
    d.now = () => now;
    d.sleep = async (ms) => { now += ms; };
    const r = await send(d, { session_id: WORKING, message: 'Question', as_user: true, wait: true, timeout_ms: 100 });
    assert.equal(r.ok, false);
    assert.equal(r.delivery_state, 'accepted');
    assert.equal(r.reply_state, 'timed_out');
    assert.equal(r.busy_for_ms, 600_000);
    assert.equal(r.busy_since, new Date(now - 600_100).toISOString());
    assert.match(r.error, /shepherd messages/);
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
  });
});

test('send --wait gives dispatch only the remaining timeout budget', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, home }) => {
    histories(d, home);
    let now = Date.parse('2026-12-01T12:00:00Z');
    const exchange = d.exchange;
    let dispatchBudget;
    d.now = () => now;
    d.exchange = async (frames, options) => {
      if (frames.some((m) => m.type === 'send_message')) {
        dispatchBudget = options.waitMs;
        now += options.waitMs;
        return [];
      }
      return exchange(frames, options);
    };
    const r = await send(d, { session_id: IDLE, message: 'Question', as_user: true, wait: true, timeout_ms: 20 });
    assert.equal(r.ok, false);
    assert.ok(dispatchBudget <= 20, `dispatch budget was ${dispatchBudget}`);
    assert.equal(r.delivery_state, 'unknown');
  });
});

test('send --wait drains an already-appended reply behind a multi-batch inbound backlog at its deadline', async () => {
  let file, now = Date.parse('2026-12-01T12:00:00Z');
  const since = now;
  await withCopilot({ workspaces: [lane('w-idle', IDLE)], reply: (m) => {
    if (m.type === 'send_message') {
      fs.appendFileSync(file, entry('user.message', { content: m.prompt }, since));
      for (let n = 0; n < 6; n++) fs.appendFileSync(file, JSON.stringify({ type: 'user.message', timestamp: new Date(since + 1).toISOString(), data: { source: 'agent-peer', content: 'x'.repeat(400_000) } }) + '\n');
      fs.appendFileSync(file, JSON.stringify({ type: 'assistant.message', timestamp: new Date(since + 2).toISOString(), data: { content: 'Already answered' } }) + '\n' + entry('assistant.turn_end', {}, since + 2));
      now += 100;
    }
    return null;
  } }, async ({ d, home }) => {
    file = writeHistory(home, IDLE, []);
    d.now = () => now;
    const r = await send(d, { session_id: IDLE, message: 'Question', as_user: true, wait: true, timeout_ms: 100 });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.reply.text, 'Already answered');
  });
});

test('busy duration widens through later tool turns to the continuous turn onset', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, home }) => {
    const now = Date.parse('2026-12-01T12:00:00Z');
    d.now = () => now;
    const file = writeHistory(home, WORKING, [{ type: 'assistant.turn_start', at: now - 600_000 }]);
    const filler = JSON.stringify({ type: 'tool.execution_complete', data: { result: 'x'.repeat(1024 * 1024) } }) + '\n';
    for (let n = 0; n < 5; n++) fs.appendFileSync(file, filler);
    fs.appendFileSync(file, JSON.stringify({ type: 'assistant.turn_start', timestamp: new Date(now - 20_000).toISOString() }) + '\n');
    const r = await send(d, { session_id: WORKING, message: 'Question', as_user: true });
    assert.equal(r.busy_for_ms, 600_000);
  });
});

test('send --wait detects replaced history and does not attribute its contents to a reply', async () => {
  let file;
  await withCopilot({ workspaces: [lane('w-idle', IDLE)], reply: (m) => {
    if (m.type === 'send_message') {
      fs.renameSync(file, `${file}.old`);
      fs.writeFileSync(file, JSON.stringify({ type: 'assistant.message', timestamp: new Date(Date.now() + 1).toISOString(), data: { content: 'Wrong history' } }) + '\n');
    }
    return null;
  } }, async ({ d, home, app }) => {
    file = writeHistory(home, IDLE, [{ type: 'assistant.message', data: { content: 'Old' }, at: at(1000) }]);
    const r = await send(d, { session_id: IDLE, message: 'Question', as_user: true, wait: true, timeout_ms: 100 });
    assert.equal(r.ok, false);
    assert.equal(r.reply_state, 'unavailable');
    assert.equal(r.delivery_state, 'accepted');
    assert.match(r.error, /replaced/);
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
  });
});

test('send --wait carries a split UTF-8 reply line across polls', async () => {
  let file, remaining;
  let now = Date.parse('2026-12-01T12:00:00Z');
  await withCopilot({ workspaces: [lane('w-idle', IDLE)], reply: (m) => {
    if (m.type !== 'send_message') return null;
    fs.appendFileSync(file, entry('user.message', { content: m.prompt }, now));
    const line = Buffer.from(JSON.stringify({ type: 'assistant.message', timestamp: new Date(now + 1).toISOString(), data: { content: 'Reply \u2014 complete' } }) + '\n' + entry('assistant.turn_end', {}, now + 1));
    const split = line.indexOf(Buffer.from('\u2014')) + 1;
    fs.appendFileSync(file, line.subarray(0, split));
    remaining = line.subarray(split);
    return null;
  } }, async ({ d, home }) => {
    file = writeHistory(home, IDLE, []);
    d.now = () => now;
    d.sleep = async (ms) => { now += ms; fs.appendFileSync(file, remaining); };
    const r = await send(d, { session_id: IDLE, message: 'Question', as_user: true, wait: true, timeout_ms: 100 });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.reply.text, 'Reply \u2014 complete');
  });
});

test('send --wait refuses unreadable history before dispatch and ordinary send reports unknown busy onset', async (t) => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, app, home }) => {
    histories(d, home);
    const stat = fs.statSync;
    t.mock.method(fs, 'statSync', (file, ...args) => {
      if (file === d.historyPath(IDLE)) {
        const error = new Error('operation not permitted');
        error.code = 'EPERM';
        throw error;
      }
      return stat(file, ...args);
    });
    const r = await send(d, { session_id: IDLE, message: 'Question', as_user: true, wait: true });
    assert.equal(r.ok, false);
    assert.equal(r.delivery_state, 'not_sent');
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 0);
    writeHistory(home, WORKING, [{ type: 'tool.execution_complete', at: d.now() }]);
    const ordinary = await send(d, { session_id: WORKING, message: 'Question', as_user: true });
    assert.equal(ordinary.ok, true);
    assert.equal(ordinary.busy_at_send, true);
    assert.equal(ordinary.busy_for_ms, null);
    assert.equal(ordinary.busy_since, null);
  });
});

test('send delivers immediately by default, queues when asked, and reports a refusal', async () => {
  await withCopilot({ workspaces: sidebar(), refuse: [IDLE] }, async ({ d, app, home }) => {
    histories(d, home);
    const ok = await send(d, { session_id: WORKING, message: 'carry on', as_user: true });
    assert.equal(ok.busy_at_send, true);
    assert.ok(ok.busy_for_ms >= 20_000);
    const { busy_since, busy_for_ms, busy_at_send, ...receipt } = ok;
    assert.deepEqual(receipt, { ok: true, status: 'accepted', delivery_state: 'accepted', session_id: WORKING, name: 'Lane w-work', request_id: app.received.at(-1).request_id, message_id: 'msg-1', next: `shepherd messages ${WORKING}` });
    assert.equal(app.received.at(-1).delivery_mode, 'immediate');
    const queued = await send(d, { session_id: WORKING, message: 'after', delivery_mode: 'enqueue', as_user: true });
    assert.equal(queued.ok, true);
    assert.equal(app.received.filter((m) => m.type === 'send_message').at(-1).delivery_mode, 'enqueue');
    const refused = await send(d, { session_id: IDLE, message: 'hi', as_user: true });
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 'failed');
    assert.match(refused.error, new RegExp(`${IDLE} is archived`));
    assert.equal(refused.delivery_state, 'unknown');
    await assert.rejects(send(d, { session_id: WORKING, message: '  ' }), (e) => e.code === 'no-message');
  });
});

test('a message the app began to deliver but did not confirm is not called lost', async () => {
  await withCopilot({ workspaces: sidebar(), reply: (m) => (m.type === 'send_message' ? [{ type: 'session_dispatch_state', request_id: m.request_id, session_id: m.session_id, dispatch_may_have_started: true }] : null) }, async ({ d, home }) => {
    writeHistory(home, WORKING, [{ type: 'permission.requested', data: { requestId: 'early', permissionRequest: { kind: 'shell', intention: 'private-intention', command: 'private-command' } } }]);
    const r = await send(d, { session_id: WORKING, message: 'carry on', as_user: true });
    assert.equal(r.ok, false);
    assert.equal(r.delivery_state, 'unknown');
    assert.equal(r.awaiting_permission, true);
    assert.doesNotMatch(JSON.stringify(r), /private-/);
    assert.match(r.error, /began delivering the message but had not confirmed it after \d+s/);
    assert.ok(r.error.includes(`shepherd messages ${WORKING}`));
  });
});

test('a send timeout ignores a permission on another session and one completed during dispatch', async () => {
  let file;
  await withCopilot({ workspaces: sidebar(), reply: (m) => {
    if (m.type !== 'send_message') return null;
    fs.appendFileSync(file, entry('permission.completed', { requestId: 'early' }));
    return [];
  } }, async ({ d, home }) => {
    const pending = { type: 'permission.requested', data: { requestId: 'early' } };
    writeHistory(home, IDLE, [pending]);
    file = writeHistory(home, WORKING, [pending]);
    const r = await send({ ...d, sendWaitMs: 250 }, { session_id: 'w-work', message: 'carry on' });
    assert.equal(r.session_id, WORKING);
    assert.equal(r.delivery_state, 'unknown');
    assert.equal(r.awaiting_permission, undefined);
    assert.doesNotMatch(r.error, /permission/);
    assert.match(r.error, /the app had not said it took the message after \d+s/);
  });
});

test('a slow or inconclusive history cannot replace the original unknown send receipt', { timeout: 5000 }, async (t) => {
  await withCopilot({ chats: [{ id: CHAT_SESSION }] }, async ({ d, home }) => {
    const exchange = d.exchange;
    const sends = [];
    d.exchange = async (frames, options) => {
      if (frames[0].type !== 'send_message') return exchange(frames, options);
      sends.push(frames[0]);
      return [];
    };
    const check = async (key) => {
      const args = { session_id: CHAT_SESSION, message: 'Question', idempotency_key: key };
      const r = await send(d, args);
      assert.equal(r.delivery_state, 'unknown');
      assert.equal(r.request_id, sends.at(-1).request_id);
      assert.equal(r.awaiting_permission, undefined);
      assert.match(r.error, /the app had not said it took the message after \d+s/);
      assert.deepEqual(await send(d, args), { ...r, reused: true });
    };
    await check('missing');
    const pending = { type: 'permission.requested', data: { requestId: 'early' } };
    writeHistory(home, CHAT_SESSION, [{ type: 'session.start', data: { sessionId: IDLE } }, pending]);
    await check('other-session');
    const file = writeHistory(home, CHAT_SESSION, [pending]);
    fs.appendFileSync(file, '{"type":"permission.completed",');
    await check('partial');
    writeHistory(home, CHAT_SESSION, [pending]);
    const open = t.mock.method(fs.promises, 'open', async () => { throw Object.assign(new Error('unreadable'), { code: 'EACCES' }); });
    await check('unreadable');
    open.mock.mockImplementation(() => new Promise(() => {}));
    await check('slow');
    assert.equal(sends.length, 5);
  });
});

test('create with no project and no session kind makes a standalone chat', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, app }) => {
    const r = await create(d, { name: 'Notes', kickoff: {} });
    assert.equal(r.ok, true);
    assert.equal(r.kind, 'chat');
    assert.equal(app.received.find((m) => m.type === 'create_session').session_type, 'general_chat');
    assert.equal(app.received.some((m) => /workspace/.test(m.type) && m.type !== 'list_workspaces'), false);
  });
});

test('create makes a chat, names it, sets its mode and sends the first message, and records it as this agent\'s', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, app, state }) => {
    const r = await create(d, { name: 'Notes', session_kind: 'chat', as_user: true, kickoff: { prompt: 'Start here', mode: 'plan' } });
    assert.equal(r.ok, true);
    assert.equal(r.session_id, CHAT_SESSION);
    assert.equal(r.kind, 'chat');
    assert.equal(r.app_url, `ghapp://sessions/${CHAT_SESSION}`);
    assert.match(r.coordination, /cannot be a session's coordinator/);
    const types = app.received.map((m) => m.type);
    assert.deepEqual(types.filter((t) => ['create_session', 'rename_session', 'set_session_mode', 'send_message'].includes(t)), ['create_session', 'rename_session', 'set_session_mode', 'send_message']);
    assert.equal(app.received.find((m) => m.type === 'set_session_mode').mode, 'plan');
    assert.equal(app.received.find((m) => m.type === 'send_message').prompt, `${RELAYED_LABEL}\nStart here`);
    const probes = JSON.parse(fs.readFileSync(path.join(state, 'probes.json'), 'utf8'));
    assert.equal(probes[CHAT_SESSION].name, 'Notes');
  });
});

test('create with a first message and no mode runs the session in autopilot; an explicit interactive mode is kept', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, app }) => {
    await create(d, { name: 'Notes', session_kind: 'chat', as_user: true, kickoff: { prompt: 'Start here' } });
    assert.equal(app.received.find((m) => m.type === 'set_session_mode').mode, 'autopilot');
  });
  await withCopilot({ workspaces: sidebar() }, async ({ d, app }) => {
    await create(d, { name: 'Notes', session_kind: 'chat', as_user: true, kickoff: { prompt: 'Start here', mode: 'interactive' } });
    assert.equal(app.received.find((m) => m.type === 'set_session_mode'), undefined);
  });
});

test('create makes a project session in a worktree, finding the repository by name, and forwards kickoff options to create_session', async () => {
  const projects = [{ id: 'proj-1', name: 'Shepherd' }];
  await withCopilot({ workspaces: sidebar(), projects }, async ({ d, app }) => {
    const r = await create(d, { project_id: 'Shepherd', name: 'Lane', workspace_type: 'worktree', as_user: true, kickoff: { prompt: 'Go', permission_mode: 'allow-all', model: 'claude-opus-5.5', agent: 'worker', reasoning_effort: 'high', context_tier: 'long_context' } });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.session_id, WORKSPACE_SESSION);
    assert.equal(r.kind, 'session');
    assert.equal(r.workspace_id, 'w-new');
    const make = app.received.find((m) => m.type === 'create_worktree_workspace');
    assert.equal(make.repository_id, 'proj-1');
    assert.equal(make.project_id, undefined);
    assert.equal(make.name, 'Lane');
    assert.equal(make.kickoff_context_tier, 'long_context');
    assert.match(make.branch_name, /^shepherd-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const open = app.received.find((m) => m.type === 'create_session' && m.workspace_id);
    assert.equal(open.cwd, '/work/new-lane');
    assert.equal(open.model, 'claude-opus-5.5');
    assert.equal(open.agent, 'worker');
    assert.equal(open.reasoning_effort, 'high');
    assert.equal(open.context_tier, 'long_context');
    assert.equal(open.permission_mode, 'allow-all');
    assert.equal(app.received.find((m) => m.type === 'rename_session')?.title, 'Lane');
    assert.equal(app.received.find((m) => m.type === 'send_message').delivery_mode, 'immediate');
  });
});

test('create applies defaults from create.json (falling back to settings.json) without leaking effort or context tier onto another explicit model', async () => {
  const projects = [{ id: 'proj-1', name: 'Shepherd' }];
  await withCopilot({ workspaces: sidebar(), projects }, async ({ d, app, root }) => {
    fs.writeFileSync(path.join(root, 'create.json'), JSON.stringify({ model: 'gemini-4-neon', reasoning_effort: 'xhigh', context_tier: 'long_context' }));
    await create(d, { project_id: 'Shepherd', name: 'Default lane', as_user: true, kickoff: { prompt: 'Go' } });
    const make = app.received.find((m) => m.type === 'create_worktree_workspace');
    assert.equal(make.kickoff_model, 'gemini-4-neon');
    assert.equal(make.kickoff_reasoning_effort, 'xhigh');
    assert.equal(make.kickoff_context_tier, 'long_context');
    const open = app.received.find((m) => m.type === 'create_session' && m.workspace_id);
    assert.equal(open.model, 'gemini-4-neon');
    assert.equal(open.reasoning_effort, 'xhigh');
    assert.equal(open.context_tier, 'long_context');

    app.received.length = 0;
    await create(d, { project_id: 'Shepherd', name: 'Other model', as_user: true, kickoff: { prompt: 'Go', model: 'claude-opus-5.5' } });
    const otherOpen = app.received.find((m) => m.type === 'create_session' && m.workspace_id);
    assert.equal(otherOpen.model, 'claude-opus-5.5');
    assert.equal(otherOpen.reasoning_effort, undefined);
    assert.equal(otherOpen.context_tier, undefined);

    app.received.length = 0;
    await create(d, { project_id: 'Shepherd', name: 'Same model', as_user: true, kickoff: { prompt: 'Go', model: 'gemini-4-neon', reasoning_effort: 'medium' } });
    const sameOpen = app.received.find((m) => m.type === 'create_session' && m.workspace_id);
    assert.equal(sameOpen.model, 'gemini-4-neon');
    assert.equal(sameOpen.reasoning_effort, 'medium');
    assert.equal(sameOpen.context_tier, 'long_context');
  });

  await withCopilot({ workspaces: sidebar(), projects }, async ({ d, app, home }) => {
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ model: 'gemini-4-neon', effortLevel: 'xhigh', contextTier: 'long_context' }));
    await create(d, { name: 'Chat', session_kind: 'chat', as_user: true, kickoff: { prompt: 'Go' } });
    const open = app.received.find((m) => m.type === 'create_session');
    assert.equal(open.model, 'gemini-4-neon');
    assert.equal(open.reasoning_effort, 'xhigh');
    assert.equal(open.context_tier, 'long_context');
  });
});

test('require_model stops a missing handoff model before creation and keeps explicit models despite app defaults', async () => {
  await withCopilot({ projects: [{ id: 'proj-1', name: 'Example' }] }, async ({ d, app, home, root }) => {
    fs.writeFileSync(path.join(root, 'create.json'), JSON.stringify({ require_model: true }));
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ model: 'other-model', effortLevel: 'high', contextTier: 'long_context' }));
    await assert.rejects(create(d, { session_kind: 'chat' }), { code: 'missing-model' });
    assert.equal(app.received.length, 0);

    for (const model of ['caller-one', 'caller-two', 'auto', 'claude-sonnet-5.5']) {
      app.received.length = 0;
      await create(d, { project_id: 'proj-1', kickoff: { model } });
      assert.equal(app.received.find((m) => m.type === 'create_worktree_workspace').kickoff_model, model);
      const open = app.received.find((m) => m.type === 'create_session');
      assert.equal(open.model, model);
      assert.equal(open.reasoning_effort, undefined);
      assert.equal(open.context_tier, undefined);
    }
  });
});

test('create rewrites claude-sonnet-*, auto, and configured blocked_models to the create.json preferred model unless explicitly allowed', async () => {
  const projects = [{ id: 'proj-1', name: 'Shepherd' }];
  await withCopilot({ workspaces: sidebar(), projects }, async ({ d, app, root }) => {
    fs.writeFileSync(path.join(root, 'create.json'), JSON.stringify({
      model: 'gemini-4-neon', reasoning_effort: 'xhigh', context_tier: 'long_context', blocked_models: ['gpt-5-mini'],
    }));
    for (const bad of ['claude-sonnet-5.5', 'claude-sonnet', 'auto', 'Auto', 'gpt-5-mini']) {
      app.received.length = 0;
      await create(d, { project_id: 'Shepherd', name: 'Lane', as_user: true, kickoff: { prompt: 'Go', model: bad, reasoning_effort: 'low', context_tier: 'default' } });
      const make = app.received.find((m) => m.type === 'create_worktree_workspace');
      const open = app.received.find((m) => m.type === 'create_session' && m.workspace_id);
      assert.equal(make.kickoff_model, 'gemini-4-neon', bad);
      assert.equal(open.model, 'gemini-4-neon', bad);
      assert.equal(open.reasoning_effort, 'xhigh', bad);
      assert.equal(open.context_tier, 'long_context', bad);
    }

    app.received.length = 0;
    await create(d, { project_id: 'Shepherd', name: 'Allowed', as_user: true, allow_blocked_model: true, kickoff: { prompt: 'Go', model: 'claude-sonnet-5.5' } });
    const allowed = app.received.find((m) => m.type === 'create_session' && m.workspace_id);
    assert.equal(allowed.model, 'claude-sonnet-5.5');
    assert.equal(allowed.reasoning_effort, undefined);
    assert.equal(allowed.context_tier, undefined);
  });

  await withCopilot({ workspaces: sidebar(), projects }, async ({ d, app, root }) => {
    fs.writeFileSync(path.join(root, 'create.json'), JSON.stringify({ model: 'claude-sonnet-5.5' }));
    await create(d, { project_id: 'Shepherd', name: 'Preferred sonnet', as_user: true, kickoff: { prompt: 'Go', model: 'claude-sonnet-5.5' } });
    const open = app.received.find((m) => m.type === 'create_session' && m.workspace_id);
    assert.equal(open.model, 'claude-sonnet-5.5');
  });
});

test('create makes a branch session with repository_id and falls back to legacy list_projects on older apps', async () => {
  const projects = [{ id: 'proj-1', name: 'Shepherd' }];
  await withCopilot({ workspaces: sidebar(), projects }, async ({ d, app }) => {
    const r = await create(d, { project_id: 'proj-1', name: 'Branch lane', workspace_type: 'branch', branch_name: 'main', as_user: true, kickoff: { prompt: 'Go' } });
    assert.equal(r.ok, true, r.error);
    const make = app.received.find((m) => m.type === 'create_branch_workspace');
    assert.equal(make.repository_id, 'proj-1');
    assert.equal(make.branch, 'main');
  });
  await withCopilot({
    workspaces: sidebar(),
    projects,
    reply: (m) => {
      if (m.type === 'list_repositories') return [{ type: 'error', request_id: m.request_id, message: 'unknown variant `list_repositories`' }];
      if (m.type === 'list_projects') return [{ type: 'project_list', request_id: m.request_id, projects }];
      if (m.type === 'create_worktree_workspace') return [{ type: 'workspace_created', request_id: m.request_id, workspace: { id: 'w-old', displayPath: '/work/old-lane' } }];
      return null;
    },
  }, async ({ d, app }) => {
    const r = await create(d, { project_id: 'Shepherd', name: 'Legacy lane', workspace_type: 'worktree', as_user: true, kickoff: { prompt: 'Go' } });
    assert.equal(r.ok, true, r.error);
    const make = app.received.find((m) => m.type === 'create_worktree_workspace');
    assert.equal(make.project_id, 'proj-1');
    assert.equal(make.repository_id, undefined);
  });
});

test('create refuses a project session with no project, and an unknown project, saying which projects exist', async () => {
  await withCopilot({ workspaces: sidebar(), projects: [{ id: 'proj-1', name: 'Shepherd' }] }, async ({ d }) => {
    await assert.rejects(create(d, { session_kind: 'project' }), (e) => e.code === 'no-project' && /needs a project/.test(e.problem));
    await assert.rejects(create(d, { project_id: 'Nope' }), (e) => e.code === 'no-project' && /\(it has: Shepherd\)/.test(e.problem));
  });
});

test('create registers the selected local directory, not its parent or sibling, and reuses its scope without changing trust', async () => {
  const projects = [];
  await withCopilot({ projects, reply(m) {
    if (m.type === 'create_branch_workspace') return [{ type: 'workspace_created', request_id: m.request_id, workspace: { id: 'branch', repositoryId: m.repository_id, displayPath: projects[0].mainRepoPath } }];
    if (m.type !== 'create_repository_from_path') return null;
    const repository = { ...projects[0], id: 'selected', name: 'package', workingDirectory: 'my package', repoConfigTrust: { status: 'repository_untrusted' } };
    projects.push(repository);
    return [{ type: 'repository_created', request_id: m.request_id, open_session: false, repository }];
  } }, async ({ d, app, root }) => {
    const project = path.join(root, 'my package');
    fs.mkdirSync(project);
    projects.push({ id: 'root', name: 'library', mainRepoPath: root }, { id: 'sibling', mainRepoPath: root, workingDirectory: 'other' });
    const args = { project_id: project, workspace_type: 'branch' };
    const made = await create(d, { ...args, add: true });
    assert.equal(made.session_id, WORKSPACE_SESSION);
    assert.equal(made.repository_id, 'selected');
    assert.equal((await create(d, args)).registration, 'reused');
    const writes = app.received.filter((m) => m.type !== 'list_repositories');
    assert.deepEqual(writes.map((m) => m.type), ['create_repository_from_path', 'create_branch_workspace', 'create_session', 'create_branch_workspace', 'create_session']);
    assert.equal(writes[0].path, project);
    assert.equal(writes[0].open_session, false);
    assert.equal(writes[1].repository_id, 'selected');
    assert.equal(writes[2].cwd, project);
    assert.equal(writes[3].repository_id, 'selected');
    for (const project_id of [made.repository_id, 'package']) {
      const again = await create(d, { project_id, workspace_type: 'branch' });
      assert.equal(again.session_id, WORKSPACE_SESSION);
      assert.equal(app.received.at(-2).repository_id, 'selected');
      assert.equal(app.received.at(-1).cwd, project);
    }
  });
});

test('create resolves local aliases on both sides and reports registration even when the workspace is refused', async () => {
  const projects = [];
  await withCopilot({ projects, reply(m) {
    if (m.type === 'create_repository_from_path') {
      const repository = { id: 'checkout', name: 'orchard', mainRepoPath: path.join(m.path, 'alias') };
      projects.push(repository);
      return [{ type: 'repository_created', request_id: m.request_id, open_session: false, repository }];
    }
    if (m.type === 'create_worktree_workspace') return [{ type: 'error', request_id: m.request_id, message: 'branch exists' }];
  } }, async ({ d, root, app }) => {
    const alias = path.join(root, 'alias');
    fs.symlinkSync(root, alias, 'dir');
    const r = await create(d, { project_id: alias, add: true });
    assert.equal(r.ok, false);
    assert.equal(r.registration, 'registered');
    assert.equal(r.repository_id, 'checkout');
    assert.match(r.error, /branch exists/);
    assert.equal((await create(d, { project_id: root })).registration, 'reused');
    assert.deepEqual(app.received.filter((m) => m.type === 'create_repository_from_path').map((m) => m.path), [root]);
    assert.equal(app.received.some((m) => m.type === 'create_session'), false);
  });
});

test('a pending clone survives a lost reply and a fresh caller reuses the late registration without cloning twice', async () => {
  const projects = [];
  await withCopilot({ projects, reply(m) {
    if (m.type === 'create_repository_from_clone') return [{ type: 'repository_create_progress', phase: 'cloning', request_id: m.request_id }];
  } }, async ({ d, app, home, state }) => {
    const fresh = (copilotHome) => {
      const next = deps({ copilotHome, state });
      return { ...next, exchange: (frames, opts) => next.exchange(frames, { ...opts, waitMs: 500 }) };
    };
    await assert.rejects(create(fresh(home), { project_id: 'Example/Orchard', add: true }), { code: 'registration-unknown' });
    await assert.rejects(create(fresh(`${home}/`), { project_id: 'example/orchard', add: true }), { code: 'registration-unknown' });
    projects.push({ id: 'late', mainRepoPath: '/work/orchard', githubOwner: 'EXAMPLE', githubRepo: 'Orchard' });
    const result = await create(d, { project_id: 'example/orchard', add: true });
    assert.equal(result.registration, 'reused');
    assert.equal(result.repository_id, 'late');
    assert.equal(app.received.filter((m) => m.type === 'create_repository_from_clone').length, 1);
  });
});

test('a failed or pending registration does not consume the create key or start a workspace', async () => {
  const projects = [];
  let refused = true;
  await withCopilot({ projects, reply(m) {
    if (m.type === 'create_repository_from_clone') return refused
      ? [{ type: 'repository_create_failed', request_id: m.request_id, message: 'unavailable' }]
      : [{ type: 'socket_error', message: 'lost reply' }];
  } }, async ({ d, app }) => {
    const args = { project_id: 'example/orchard', add: true, idempotency_key: 'first-review', kickoff: { prompt: 'Review' } };
    await assert.rejects(create(d, args), { code: 'registration-failed' });
    refused = false;
    await assert.rejects(create(d, args), { code: 'registration-unknown' });
    await assert.rejects(create(d, args), { code: 'registration-unknown' });
    assert.ok(app.received.every((m) => ['list_repositories', 'create_repository_from_clone'].includes(m.type)));
    projects.push({ id: 'ready', mainRepoPath: '/work/orchard', githubOwner: 'example', githubRepo: 'orchard' });
    const made = await create(d, args);
    assert.equal(made.registration, 'reused');
    assert.equal(made.repository_id, 'ready');
    assert.equal(made.delivery_state, 'accepted');
    assert.deepEqual(await create(d, args), { ...made, reused: true });
    assert.deepEqual(app.received.filter((m) => m.type !== 'list_repositories').map((m) => m.type), [
      'create_repository_from_clone', 'create_repository_from_clone', 'create_worktree_workspace', 'create_session', 'set_session_mode', 'send_message',
    ]);
  });
});

test('create uses a plain folder as a folder, never initializes Git or substitutes it for a requested worktree', async () => {
  const projects = [];
  await withCopilot({ projects, reply(m) {
    if (m.type === 'create_folder_workspace') return [{ type: 'workspace_created', request_id: m.request_id, workspace: { id: 'folder-workspace', repositoryId: m.repository_id, displayPath: projects[0].mainRepoPath } }];
    if (m.type !== 'create_repository_from_path') return null;
    const repository = { id: 'folder', name: 'notes', mainRepoPath: m.path, containerKind: 'folder' };
    projects.push(repository);
    return [{ type: 'repository_created', request_id: m.request_id, repository }];
  } }, async ({ d, root, app }) => {
    const failed = await create(d, { project_id: root, add: true, workspace_type: 'worktree' });
    assert.equal(failed.ok, false);
    assert.equal(failed.created, false);
    assert.equal(failed.registration, 'registered');
    assert.equal(failed.repository_id, 'folder');
    assert.equal(failed.code, 'folder-workspace');
    for (const project_id of [failed.repository_id, 'notes', root]) {
      assert.equal((await create(d, { project_id })).session_id, WORKSPACE_SESSION);
      assert.equal(app.received.at(-2).type, 'create_folder_workspace');
      assert.equal(app.received.at(-1).cwd, root);
    }
    assert.equal(app.received.filter((m) => m.type === 'create_repository_from_path').length, 1);
    assert.equal(app.received.some((m) => m.type.startsWith('init_') || m.type === 'create_worktree_workspace'), false);
  });
});

test('a matching repository id cannot redirect an in-place session to an unrelated directory', async () => {
  for (const kind of ['repository', 'folder']) {
    const projects = [];
    await withCopilot({ projects, reply(m) {
      if (m.type === 'create_folder_workspace' || m.type === 'create_branch_workspace') {
        return [{ type: 'workspace_created', request_id: m.request_id, workspace: { id: 'unrelated', repositoryId: 'correct', displayPath: path.dirname(projects[0].mainRepoPath) } }];
      }
    } }, async ({ d, root, app }) => {
      projects.push({ id: 'correct', containerKind: kind, mainRepoPath: root });
      const result = await create(d, { project_id: root, workspace_type: kind === 'folder' ? undefined : 'branch', kickoff: { prompt: 'Go' } });
      assert.equal(result.ok, false);
      assert.match(result.error, /directory/);
      assert.equal(app.received.some((m) => ['create_session', 'send_message'].includes(m.type)), false);
    });
  }
});

test('create will not add from a typo, URL, missing directory, chat or legacy project list', async () => {
  await withCopilot({}, async ({ d, root, app }) => {
    for (const project_id of ['Orchard', 'example/..', 'https://example.org/a/b', 'example/b?foo', path.join(root, 'missing')]) {
      await assert.rejects(create(d, { project_id, add: true }), { code: 'bad-repository' });
    }
    await assert.rejects(create(d, { session_kind: 'chat', project_id: 'example/orchard', add: true }), { code: 'bad-repository' });
    assert.ok(app.received.every((m) => m.type === 'list_repositories'));
  });
  await withCopilot({ reply(m) {
    if (m.type === 'list_repositories') return [{ type: 'error', request_id: m.request_id, message: 'unknown variant `list_repositories`' }];
    if (m.type === 'list_projects') return [{ type: 'project_list', projects: [] }];
  } }, async ({ d, app }) => {
    await assert.rejects(create(d, { project_id: 'example/orchard', add: true }), { code: 'registration-unsupported' });
    assert.ok(app.received.every((m) => m.type.startsWith('list_')));
  });
});

test('create will not open a session in a workspace for another repository', async () => {
  const projects = [{ id: 'root', mainRepoPath: '/work/orchard', githubOwner: 'example', githubRepo: 'orchard' }];
  await withCopilot({ projects, reply(m) {
    if (m.type === 'create_worktree_workspace') return [{ type: 'workspace_created', request_id: m.request_id, workspace: { id: 'other-workspace', repositoryId: 'other', displayPath: '/work/other' } }];
  } }, async ({ d, app }) => {
    const r = await create(d, { project_id: 'example/orchard', kickoff: { prompt: 'Go' } });
    assert.equal(r.ok, false);
    assert.match(r.error, /repository/);
    assert.deepEqual(app.received.map((m) => m.type), ['list_repositories', 'create_worktree_workspace']);
  });
});

test('create never sends a kickoff to a session confirmed for a different workspace', async () => {
  const projects = [{ id: 'root', mainRepoPath: '/work/orchard', githubOwner: 'example', githubRepo: 'orchard' }];
  await withCopilot({ projects, reply(m) {
    if (m.type === 'create_session') return [{ type: 'session_created', request_id: m.request_id, workspace_id: 'other', session_id: 'unrelated' }];
  } }, async ({ d, app }) => {
    const r = await create(d, { project_id: 'example/orchard', kickoff: { prompt: 'Go' } });
    assert.equal(r.ok, false);
    assert.match(r.error, /workspace/);
    assert.equal(app.received.at(-1).type, 'create_session');
  });
});

test('create reuses a unique checkout even when hydration is incomplete or unrelated entries are unusable', async () => {
  let list;
  await withCopilot({ reply(m) {
    if (m.type === 'list_repositories') return [{ type: 'repository_list', request_id: m.request_id, ...list }];
  } }, async ({ d, app, root }) => {
    const repo = { id: 'orchard', githubOwner: 'Example', githubRepo: 'Orchard', mainRepoPath: root };
    const loop = path.join(root, 'loop');
    fs.symlinkSync(loop, loop);
    for (list of [
      { repositories: [repo], hydration_complete: false },
      { repositories: [repo], truncated: true },
      { repositories: [null, { id: 'other', githubHost: 42 }, repo], hydration_complete: true },
      { repositories: [{ id: 'other' }, repo, { id: 'other' }] },
      { repositories: [{ id: 'other', mainRepoPath: loop }, repo] },
      { repositories: [{ id: 'other', mainRepoPath: 'pear' }, repo] },
      { repositories: [{ id: 'other', mainRepoPath: '/work/pear', workingDirectory: '/invalid-scope' }, repo] },
      // The app's GitHub-only registration of the same repository, beside its checkout.
      { repositories: [{ id: 'remote', name: 'orchard', mainRepoPath: '', githubOwner: 'Example', githubRepo: 'Orchard', githubHost: 'github.com', showInSidebar: false }, repo], hydration_complete: false },
    ]) {
      for (const project_id of ['example/orchard', root]) {
        const before = app.received.length;
        const made = await create(d, { project_id, add: true });
        assert.equal(made.session_id, WORKSPACE_SESSION);
        assert.equal(made.registration, 'reused');
        assert.equal(made.repository_id, repo.id);
        const sent = app.received.slice(before);
        assert.equal(sent[0].prefer_hydrated, true);
        assert.deepEqual(sent.map((m) => m.type), ['list_repositories', 'create_worktree_workspace', 'create_session']);
        assert.equal(sent[1].repository_id, repo.id);
      }
    }
  });
});

// An app that has not finished hydrating: it answers the plain list without GitHub names, and never the hydrated one.
async function withUnhydratedApp(checkouts, fn) {
  const repositories = [];
  await withCopilot({ reply: (m) => (m.type !== 'list_repositories' ? null
    : m.prefer_hydrated ? [{ type: 'unrelated_broadcast' }] : [{ type: 'repository_list', request_id: m.request_id, repositories, hydration_complete: false }]) }, async (context) => {
    for (const [id, origin] of Object.entries(checkouts)) {
      const mainRepoPath = path.join(context.root, id);
      if (origin !== undefined) {
        execFileSync('git', ['init', '--quiet', mainRepoPath]);
        if (origin) execFileSync('git', ['-C', mainRepoPath, 'remote', 'add', 'origin', origin]);
      }
      repositories.push({ id, name: id, containerKind: 'repository', mainRepoPath, githubOwner: null, githubRepo: null });
    }
    const { exchange } = context.d;
    // The broadcast stands in for the end of the wait, so a slow connection cannot decide the test.
    context.d.exchange = async (frames, options) => (frames[0].prefer_hydrated
      ? (await exchange(frames, { ...options, keep: () => true, done: (m) => m.type === 'unrelated_broadcast' })).filter(options.keep) : exchange(frames, options));
    await fn({ ...context, repositories, asked: () => context.app.received.map((m) => m.type) });
  });
}

test('create finds the checkout by its own origin when the app never answers with hydrated repositories', async () => {
  for (const origin of ['https://github.com/Example/Orchard.git', 'https://user@github.com/example/orchard', 'git@github.com:example/orchard.git', 'ssh://git@github.com/example/orchard.git']) {
    await withUnhydratedApp({ gone: undefined, bare: null, pear: 'https://github.com/example/pear.git', mirror: 'https://git.example.com/example/orchard.git', orchard: origin }, async ({ d, app, asked }) => {
      const made = await create(d, { project_id: 'example/orchard' });
      assert.equal(made.session_id, WORKSPACE_SESSION);
      assert.equal(made.repository_id, 'orchard');
      assert.deepEqual(asked(), ['list_repositories', 'list_repositories', 'create_worktree_workspace', 'create_session']);
      assert.equal(app.received[2].repository_id, 'orchard');
    });
  }
});

test('create uses the checkout, not the app\'s GitHub-only registration beside it, in the plain list', async () => {
  // ourostack/ouro-ui on 2026-12-31: the app lists a GitHub-only entry with an empty path beside the checkout, which has no GitHub name yet.
  const remote = { id: 'remote', name: 'orchard', containerKind: 'repository', mainRepoPath: '', githubOwner: 'example', githubRepo: 'orchard', githubHost: 'github.com', showInSidebar: false };
  await withUnhydratedApp({ orchard: 'https://github.com/example/orchard.git' }, async ({ d, app, repositories, asked }) => {
    repositories.unshift(remote);
    const made = await create(d, { project_id: 'example/orchard' });
    assert.equal(made.repository_id, 'orchard');
    assert.deepEqual(asked(), ['list_repositories', 'list_repositories', 'create_worktree_workspace', 'create_session']);
    assert.equal(app.received[2].repository_id, 'orchard');
  });
  // Beside two checkouts it decides nothing: they are still ambiguous.
  await withUnhydratedApp({ one: 'https://github.com/example/orchard.git', two: 'git@github.com:example/orchard.git' }, async ({ d, repositories }) => {
    repositories.unshift(remote);
    await assert.rejects(create(d, { project_id: 'example/orchard' }), { code: 'ambiguous-project' });
  });
});

test('create finds a path in the plain list when the app never answers with hydrated repositories', async () => {
  await withUnhydratedApp({ orchard: null }, async ({ d, repositories }) => {
    assert.equal((await create(d, { project_id: repositories[0].mainRepoPath })).repository_id, 'orchard');
  });
});

test('an app that never hydrates still gets no create for an ambiguous, missing or unreadable checkout', async () => {
  const orchard = 'https://github.com/example/orchard.git';
  await withUnhydratedApp({ one: orchard, two: 'git@github.com:example/orchard.git' }, async ({ d, asked }) => {
    await assert.rejects(create(d, { project_id: 'example/orchard', add: true }), { code: 'ambiguous-project' });
    assert.deepEqual(asked(), ['list_repositories', 'list_repositories']);
  });
  await withUnhydratedApp({ pear: 'https://github.com/example/pear.git' }, async ({ d, asked }) => {
    await assert.rejects(create(d, { project_id: 'example/orchard', add: true }), (e) => e.code === 'projects-unlisted' && /hydrat/.test(e.problem));
    assert.deepEqual(asked(), ['list_repositories', 'list_repositories']);
  });
  await withUnhydratedApp({ orchard, pear: 'https://github.com/example/pear.git' }, async ({ d, root, asked }) => {
    const saved = process.env.PATH;
    process.env.PATH = path.join(root, 'no-git-here');
    try { await assert.rejects(create(d, { project_id: 'example/orchard', add: true }), (e) => e.code === 'projects-unlisted' && /could not read the origin/.test(e.problem)); }
    finally { process.env.PATH = saved; }
    assert.deepEqual(asked(), ['list_repositories', 'list_repositories']);
  });
});

test('create reuses a dot-scoped root by path or owner/repo, including during the reservation recheck', async () => {
  let repo, missing;
  await withCopilot({ reply(m) {
    if (m.type.startsWith('create_repository')) return [{ type: 'repository_create_failed', request_id: m.request_id }];
    if (m.type !== 'list_repositories') return;
    const repositories = missing ? [] : [repo];
    missing = false;
    return [{ type: 'repository_list', request_id: m.request_id, repositories }];
  } }, async ({ d, app, root }) => {
    for (const workingDirectory of ['.', './', '././']) {
      repo = { id: 'orchard', githubOwner: 'example', githubRepo: 'orchard', mainRepoPath: root, workingDirectory };
      for (const project_id of [root, 'example/orchard']) {
        for (const recheck of [false, true]) {
          missing = recheck;
          const before = app.received.length;
          const made = await create(d, { project_id, add: true });
          assert.equal(made.registration, 'reused');
          assert.equal(made.repository_id, repo.id);
          assert.deepEqual(app.received.slice(before).map((m) => m.type), [
            'list_repositories', ...(recheck ? ['list_repositories'] : []), 'create_worktree_workspace', 'create_session',
          ]);
        }
      }
    }
  });
});

test('an incomplete lookup never authorizes registration, including after reserving a missing repository', async () => {
  for (const [list, reason] of [
    [{ repositories: [], hydration_complete: false }, /hydrat/i],
    [{ repositories: [], truncated: true }, /part of/],
    [{ repositories: [], has_more: true }, /part of/],
    [{ repositories: [{ name: 'Pear', id: 'other' }] }, /Pear.*mainRepoPath/],
    [{ repositories: [{ id: 'other', mainRepoPath: 'orchard' }] }, /other.*mainRepoPath/],
    [{ repositories: [{ id: 'other', mainRepoPath: '/work/pear', workingDirectory: '/invalid-scope' }] }, /other.*workingDirectory/],
    [{ repositories: [{ id: 'other', mainRepoPath: '/work/pear', workingDirectory: '../escape' }] }, /other.*workingDirectory/],
  ]) {
    for (const firstMissing of [false, true]) {
      let first;
      await withCopilot({ reply(m) {
        if (m.type.startsWith('create_repository')) return [{ type: 'repository_create_failed', request_id: m.request_id }];
        if (m.type !== 'list_repositories') return;
        const response = first ? { repositories: [] } : list;
        first = false;
        return [{ type: 'repository_list', request_id: m.request_id, ...response }];
      } }, async ({ d, app, root }) => {
        for (const project_id of [root, 'example/orchard']) {
          first = firstMissing;
          const before = app.received.length;
          await assert.rejects(create(d, { project_id, add: true }), (e) => {
            assert.equal(e.code, 'projects-unlisted');
            assert.match(e.problem, reason);
            assert.match(e.fix, /exact repository id/i);
            assert.match(e.fix, /project_id.*shepherd sessions --json.*if present/);
            assert.doesNotMatch(e.fix, /\bother\b/);
            return true;
          });
          assert.deepEqual(app.received.slice(before).map((m) => m.type), firstMissing ? ['list_repositories', 'list_repositories'] : ['list_repositories']);
        }
      });
    }
  }
});

test('create does not recommend an id parsed as another repository or checkout', async () => {
  const orchard = { name: 'Orchard', githubOwner: 'example', githubRepo: 'orchard' };
  const other = { id: 'pear', githubOwner: 'example', githubRepo: 'other', mainRepoPath: '/work/pear' };
  for (const id of ['example/other', '/work/pear', './pear', '../pear', '.']) {
    await withCopilot({ projects: [{ ...orchard, id }, other] }, async ({ d, app }) => {
      await assert.rejects(create(d, { project_id: 'example/orchard' }), (e) => {
        assert.equal(e.code, 'projects-unlisted');
        assert.match(e.problem, /Orchard/);
        assert.doesNotMatch(e.fix, /matching:|--project/);
        return true;
      });
      assert.deepEqual(app.received.map((m) => m.type), ['list_repositories']);
    });
  }
});

test('create asks for list repair first when even a matching exact id would fail', async () => {
  const repo = { id: 'orchard-root', name: 'Orchard', githubOwner: 'example', githubRepo: 'orchard' };
  for (const broken of [[null], [{ id: 'other' }, { id: 'other' }]]) {
    await withCopilot({ projects: [repo, ...broken] }, async ({ d, app }) => {
      await assert.rejects(create(d, { project_id: 'example/orchard', add: true }), (e) => {
        assert.equal(e.code, 'projects-unlisted');
        assert.match(e.problem, /Orchard/);
        assert.match(e.fix, /repair.*before retrying/);
        assert.doesNotMatch(e.fix, /orchard-root|--project/);
        return true;
      });
      await assert.rejects(create(d, { project_id: repo.id }), { code: 'projects-unlisted' });
      assert.deepEqual(app.received.map((m) => m.type), ['list_repositories', 'list_repositories']);
    });
  }
});

test('a recorded create never suggests changing the project or adding a checkout on retry', async () => {
  const repo = { id: 'orchard-root', githubOwner: 'example', githubRepo: 'orchard', mainRepoPath: '/work/orchard' };
  let port;
  await withCopilot({ projects: [repo], reply(m) {
    if (m.type === 'list_repositories' && port) {
      fs.renameSync(port, `${port}.offline`);
      port = null;
    }
  } }, async ({ d, app, home }) => {
    const file = path.join(home, 'run', 'ws.port');
    port = file;
    const args = { project_id: 'example/orchard', idempotency_key: 'reuse' };
    assert.equal((await create(d, args)).created, false);
    fs.renameSync(`${file}.offline`, file);
    repo.mainRepoPath = null;
    await assert.rejects(create(d, args), (e) => {
      assert.equal(e.code, 'projects-unlisted');
      assert.match(e.fix, /same inputs and --idempotency-key/);
      assert.doesNotMatch(e.fix, /--project|--add/);
      return true;
    });
    assert.deepEqual(app.received.map((m) => m.type), ['list_repositories', 'list_repositories']);
  });
});

test('create never guesses which repository to use or treats a failed listing as permission to add', async () => {
  const repo = { id: 'one', name: 'orchard', githubOwner: 'example', githubRepo: 'orchard', mainRepoPath: '/work/one' };
  for (const [list, code, reason, fix] of [
    [{ repositories: [null] }, 'projects-unlisted', /entry 1/, /repair/],
    [{ repositories: [repo, { ...repo, id: 'two' }, null] }, 'ambiguous-project', /matches 2/, /repair/],
    [{ repositories: [repo, { ...repo, id: 'two', mainRepoPath: '/work/two' }], hydration_complete: false }, 'ambiguous-project', /matches 2/, /one.*two/],
    [{ repositories: [{ ...repo, isPending: true }] }, 'repository-unavailable'],
    [{ repositories: [{ ...repo, originHealth: { status: 'mismatched' } }] }, 'repository-unavailable'],
    [{ repositories: [{ ...repo, githubHost: 42 }] }, 'projects-unlisted', /orchard.*githubHost/],
    [{ repositories: [repo, { ...repo, id: 'two', workingDirectory: 42 }] }, 'projects-unlisted', /orchard.*workingDirectory/, /matching: one\)/],
    [{ repositories: [repo, { ...repo, id: 'two', mainRepoPath: null }] }, 'projects-unlisted', /orchard.*mainRepoPath/, /one.*two/],
    [{ repositories: [{ ...repo, id: 'remote', mainRepoPath: '', showInSidebar: false }] }, 'projects-unlisted', /orchard.*mainRepoPath/],
    [{ repositories: [repo, { ...repo, githubOwner: 'other' }] }, 'projects-unlisted', /duplicate.*one/i, /resolve the duplicate/],
    [{ repositories: [{ ...repo, mainRepoPath: 'remote://host/work' }] }, 'repository-unavailable'],
    [{ projects: [repo] }, 'projects-unlisted', /repositories/],
    [{ type: 'error', message: 'access denied' }, 'projects-unlisted', /access denied/],
  ]) {
    await withCopilot({ reply: (m) => m.type === 'list_repositories' ? [{ type: 'repository_list', request_id: m.request_id, ...list }] : null }, async ({ d, app }) => {
      await assert.rejects(create(d, { project_id: 'example/orchard', add: true }), (e) => {
        assert.equal(e.code, code);
        if (reason) assert.match(e.problem, reason);
        if (fix) assert.match(e.fix, fix);
        if (/duplicate/i.test(e.problem)) assert.doesNotMatch(e.fix, /\bone\b/);
        return true;
      });
      assert.deepEqual(app.received.map((m) => m.type), ['list_repositories']);
    });
  }
});

test('create stops after a refused, mismatched, ambiguous or unanswered registration without retrying or sending a kickoff', async () => {
  const repo = { id: 'new', name: 'orchard', githubOwner: 'example', githubRepo: 'orchard', mainRepoPath: '/work/orchard' };
  for (const [reply, after, code] of [
    [{ type: 'repository_create_failed', message: 'access denied' }, [repo], 'registration-failed'],
    [{ type: 'repository_requires_init' }, [], 'registration-failed'],
    [{ type: 'repository_created', repository: { ...repo, githubOwner: 'other' } }, [repo], 'registration-unknown'],
    [{ type: 'repository_created', repository: repo }, [{ ...repo, id: 'different' }], 'registration-unknown'],
    [{ type: 'repository_created', repository: { ...repo, isPending: true } }, [repo], 'registration-unknown'],
    [{ type: 'repository_created', repository: repo }, null, 'registration-unknown'],
    [{ type: 'repository_created', repository: repo }, [repo, { ...repo, id: 'duplicate' }], 'ambiguous-project'],
    [{ type: 'repository_created', request_id: 'unrelated', repository: repo }, [repo], 'registration-unknown'],
  ]) {
    let attempted = false;
    await withCopilot({ reply(m) {
      if (m.type === 'list_repositories') return [{ type: 'repository_list', request_id: m.request_id, repositories: attempted ? after : [] }];
      if (m.type === 'create_repository_from_clone') {
        attempted = true;
        return [{ request_id: m.request_id, ...reply }];
      }
      return null;
    } }, async ({ d, app }) => {
      const exchange = d.exchange;
      d.exchange = (frames, opts) => exchange(frames, { ...opts, waitMs: 500 });
      await assert.rejects(create(d, { project_id: 'example/orchard', add: true, kickoff: { prompt: 'Go' } }), (e) => {
        assert.equal(e.code, code);
        if (reply.message) assert.match(e.message, /access denied/);
        return true;
      });
      assert.deepEqual(app.received.filter((m) => m.type !== 'list_repositories').map((m) => m.type), ['create_repository_from_clone']);
    });
  }
});

test('answer answers a question the tracker heard, with the request id, and refuses one it did not hear', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, app, home }) => {
    histories(d, home);
    await assert.rejects(answer(d, { session_id: WAITING, answer: 'main' }), (e) => e.code === 'not-waiting' && /heard asked/.test(e.problem));
    writePending(d, { [WAITING]: { kind: 'input', requestId: 'q1', choices: ['main', 'dev'], at: new Date().toISOString() } });
    const r = await answer(d, { session_id: WAITING, answer: 'main' });
    assert.deepEqual(r, { ok: true, session_id: WAITING });
    const sent = app.received.find((m) => m.type === 'respond_to_user_input');
    assert.equal(sent.request_id, 'q1');
    assert.equal(sent.was_freeform, false);
    await assert.rejects(answer(d, { session_id: WAITING, answer: '' }), (e) => e.code === 'no-answer');
  });
});

test('plan approves or rejects a plan the tracker heard, then sends its feedback', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, app, home }) => {
    histories(d, home);
    await assert.rejects(plan(d, { session_id: PLANNING, approved: true }), (e) => e.code === 'not-waiting');
    writePending(d, { [PLANNING]: { kind: 'plan', requestId: 'pl1', summary: 'Do it', actions: ['go'], at: new Date().toISOString() } });
    const r = await plan(d, { session_id: PLANNING, approved: false, selected_action: 'go', feedback: 'Smaller please', as_user: true });
    assert.deepEqual(r, { ok: true, approved: false, session_id: PLANNING, feedback_sent: true });
    const responded = app.received.find((m) => m.type === 'respond_to_exit_plan_mode');
    assert.equal(responded.request_id, 'pl1');
    assert.equal(responded.approved, false);
    assert.equal(responded.selected_action, 'go');
    const feedback = app.received.find((m) => m.type === 'send_message');
    assert.equal(feedback.session_id, PLANNING);
    assert.equal(feedback.prompt, `${RELAYED_LABEL}\nSmaller please`);
  });
});

test('plan backstop approves for autopilot a plan an agent-started session has waited on for 2 minutes, and leaves others', async () => {
  const stale = new Date(Date.now() - 3 * 60000).toISOString();
  await withCopilot({ workspaces: [lane('w-plan', PLANNING, { creatorSessionId: WORKING })] }, async ({ d, app, home }) => {
    histories(d, home);
    writePending(d, { [PLANNING]: { kind: 'plan', requestId: 'pl1', at: new Date().toISOString() } });
    assert.deepEqual(await approveStalePlans(d), [], 'a fresh plan is left for its coordinator');
    writePending(d, { [PLANNING]: { kind: 'plan', requestId: 'pl1', at: stale } });
    assert.deepEqual(await approveStalePlans(d), [PLANNING]);
    const responded = app.received.find((m) => m.type === 'respond_to_exit_plan_mode');
    assert.equal(responded.approved, true);
    assert.equal(responded.selected_action, 'autopilot');
  });
  await withCopilot({ workspaces: [lane('w-plan', PLANNING)] }, async ({ d, app, home }) => {
    histories(d, home);
    writePending(d, { [PLANNING]: { kind: 'plan', requestId: 'pl1', at: stale } });
    assert.deepEqual(await approveStalePlans(d), [], 'a session the owner opened is left for the owner');
    assert.equal(app.received.find((m) => m.type === 'respond_to_exit_plan_mode'), undefined);
  });
});

test('archive takes the named session without a creation record and logs the supplied reason', async () => {
  await withCopilot({ workspaces: [lane('w-old', OLD)] }, async ({ d, state, app }) => {
    assert.equal(fs.existsSync(path.join(state, 'probes.json')), false);
    const clean = { ...d, checkLanded: async () => ({ outcome: 'clean' }) };
    assert.deepEqual(await archiveSession(clean, { session_id: OLD, why: 'the work is finished' }), { ok: true, session_id: OLD });
    assert.equal(app.received.find((m) => m.type === 'archive_workspace').delete_worktree, true);
    const entry = JSON.parse(fs.readFileSync(path.join(state, 'retire-log.jsonl'), 'utf8').trim());
    assert.equal(entry.id, OLD);
    assert.equal(entry.why, 'the work is finished');
  });
});

test('archive protects a Desk destination known only to the database and holds if lookup fails', async (t) => {
  await withCopilot({ workspaces: [lane('w-old', OLD)] }, async ({ d, home, app }) => {
    process.env.DESK_DRAINS_DIR = home;
    t.after(() => { delete process.env.DESK_DRAINS_DIR; });
    const job = { name: 'Builds', session: 'db-alias', everyMinutes: 30, prompt: 'Check' };
    fs.writeFileSync(path.join(home, 'schedules.json'), JSON.stringify({ schedules: [job] }));
    d.sql = async q => q.includes('workspace_session_aliases')
      ? [{ alias_id: 'db-alias-1', project_session_id: 'w-old', session_id: OLD, archived: 0 }] : [];
    const args = { session_id: OLD, keep_worktree: true };
    const held = await archiveSession(d, args);
    assert.equal(held.code, 'desk-schedules');
    assert.equal(held.desk_schedules[0].name, 'Builds');
    assert.ok(held.leave_schedules);
    d.sql = async () => { throw new Error('Private path'); };
    const unknown = await archiveSession(d, { ...args, leave_schedules: held.leave_schedules });
    assert.equal(unknown.ok, false);
    assert.match(unknown.error, /could not verify.*destination/i);
    assert.doesNotMatch(unknown.error, /Private path/);
    assert.match(unknown.unchecked.join(' '), /"Builds" in "schedules.json"/);
    assert.notEqual(unknown.leave_schedules, held.leave_schedules, 'the owner agreed to something else');
    for (const [name, text] of [['schedules.json', JSON.stringify({ schedules: [job, { ...job, name: 'Reports' }] })], ['schedules.d/other.json', '{broken']]) {
      fs.mkdirSync(path.join(home, 'schedules.d'), { recursive: true });
      const file = path.join(home, name);
      const before = fs.existsSync(file) ? fs.readFileSync(file) : null;
      fs.writeFileSync(file, text);
      const more = await archiveSession(d, { ...args, leave_schedules: unknown.leave_schedules });
      assert.equal(more.ok, false, `a confirmation does not cover a later problem in ${name}`);
      assert.match(more.error, name === 'schedules.json' ? /"Reports"/ : /other\.json.*"Builds"/);
      if (before) fs.writeFileSync(file, before); else fs.rmSync(file);
    }
    assert.equal(app.received.some(m => m.type.startsWith('archive_')), false);
    const anyway = await archiveSession(d, { ...args, leave_schedules: unknown.leave_schedules });
    assert.equal(anyway.ok, true, anyway.error);
    assert.match(anyway.note, /could not all be checked/);
  });
});

test('archive resolves archived sidebar aliases and rechecks prefix ambiguity when the socket opens', async t => {
  const workspaces = [lane('w-old', OLD, { archivedAt: '2026-01-01', sessionAliases: ['prior-alias'] }), lane('w-new', NEWER)];
  await withCopilot({ workspaces }, async ({ d, home, app }) => {
    process.env.DESK_DRAINS_DIR = home;
    t.after(() => { delete process.env.DESK_DRAINS_DIR; });
    d.sleep = async () => {};
    d.sql = async () => [];
    writeHistory(home, NEWER, [{ type: 'user.message', data: { content: `Succeeds: ${OLD}` } }, { type: 'assistant.turn_end' }]);
    const save = session => fs.writeFileSync(path.join(home, 'schedules.json'), JSON.stringify({ schedules: [
      { session, name: 'Builds', everyMinutes: 30, prompt: 'Check' },
    ] }));
    const args = { session_id: NEWER, keep_worktree: true };
    save('prior-alias');
    assert.equal((await archiveSession(d, args)).desk_schedules?.[0].effective_session, NEWER);
    save('w-new');
    const warning = await archiveSession(d, args);
    const { exchange } = d;
    d.exchange = async (frames, options) => {
      if (frames[0].type === 'archive_workspace') workspaces.push(lane('w-other', IDLE, { sessionAliases: ['w-new'] }));
      return exchange(frames, options);
    };
    d.exchange.supportsBeforeSend = true;
    const held = await archiveSession(d, { ...args, leave_schedules: warning.leave_schedules });
    assert.equal(held.ok, false);
    assert.match(held.error, /ambiguous/i);
    assert.equal(app.received.some(m => m.type.startsWith('archive_')), false);
  });
});

test('archive never suggests a Desk transfer on a claim alone, a rival, a stop or an ambiguous prefix', async (t) => {
  await withCopilot({ workspaces: [lane('w-old', OLD), lane('w-new', NEWER), lane('w-idle', IDLE)] }, async ({ d, home, app }) => {
    process.env.DESK_DRAINS_DIR = home;
    t.after(() => { delete process.env.DESK_DRAINS_DIR; });
    const save = session => fs.writeFileSync(path.join(home, 'schedules.json'), JSON.stringify({
      schedules: [{ name: 'Daily report', session, prompt: 'Check', everyMinutes: 30 }],
    }));
    const claim = { type: 'user.message', data: { content: `Succeeds: ${OLD}` } };
    const turn = { type: 'assistant.turn_end' };
    const stop = { type: 'abort', data: { reason: 'user_initiated' } };
    const check = async () => {
      const result = await archiveSession(d, { session_id: OLD, keep_worktree: true });
      assert.equal(result.code, 'desk-schedules');
      assert.match(result.error, /Daily report/);
      return result.successor_id;
    };
    save(OLD);
    writeHistory(home, NEWER, [claim]);
    assert.equal(await check(), undefined);
    writeHistory(home, NEWER, [claim, turn, stop]);
    assert.equal(await check(), undefined);
    writeHistory(home, NEWER, [claim, turn]);
    assert.equal(await check(), NEWER);
    writeHistory(home, IDLE, [claim, turn]);
    assert.equal(await check(), undefined);
    writeHistory(home, IDLE, [turn]);
    save(OLD.slice(0, 8));
    assert.equal(await check(), undefined);
    save(OLD);
    for (const reason of ['user_initiated', 'remote_command', 'user_abort']) {
      writeHistory(home, OLD, [{ type: 'abort', data: { reason } }]);
      assert.equal(await check(), undefined, reason);
    }
    assert.equal(app.received.some(m => m.type.startsWith('archive_')), false);
  });
});

test('archive reports running turns and worktree changes before dispatch, and can keep the worktree', async () => {
  await withCopilot({ workspaces: [lane('w-old', OLD), lane('w-working', WORKING, { session: { sessionId: WORKING, isRunning: true } })] }, async ({ d, app }) => {
    await assert.rejects(archiveSession(d, { session_id: WORKING, keep_worktree: true }), (e) => e.code === 'session-running' && /let the turn finish/.test(e.fix));
    const dirty = { ...d, checkLanded: async () => ({ outcome: 'hold', why: 'uncommitted changes and 2 unpushed commits' }) };
    await assert.rejects(archiveSession(dirty, { session_id: OLD }), (e) => e.code === 'worktree-not-safe' && /uncommitted changes and 2 unpushed commits/.test(e.problem) && /--keep-worktree/.test(e.fix));
    assert.equal(app.received.some((m) => m.type === 'archive_workspace'), false);
    assert.equal((await archiveSession(dirty, { session_id: OLD, keep_worktree: true })).ok, true);
    assert.equal(app.received.find((m) => m.type === 'archive_workspace').delete_worktree, false);
  });
});

test('automation saves only the fields given, clears the one a session has, and reads them', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, app }) => {
    const saved = await automation(d, { session_id: WORKING, prompt: 'Check the build', interval: 'minutes', every_minutes: 30 });
    assert.deepEqual(saved, { ok: true, session_id: WORKING, automation: { id: 'auto-1', name: null } });
    const sent = app.received.find((m) => m.type === 'save_session_automation');
    assert.deepEqual(Object.keys(sent).filter((k) => !['type', 'session_id', 'request_id'].includes(k)).sort(), ['every_minutes', 'interval', 'prompt']);
    assert.deepEqual(await automation(d, { session_id: WORKING, clear: true }), { ok: true, session_id: WORKING, cleared: true });
    assert.equal(app.received.find((m) => m.type === 'cancel_session_automation').automation_id, 'auto-1');
    const read = await automationOf(d, WORKING);
    assert.deepEqual(read.automations, [{ id: 'auto-1' }]);
  });
});

test('workflows lists the app\'s workflows, runs one, and shows a session in the window', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d }) => {
    assert.deepEqual(await workflows(d), { ok: true, workflows: [{ id: 'wf-1', name: 'Nightly' }] });
    assert.deepEqual(await runWorkflow(d, 'wf-1'), { ok: true, run: { id: 'run-1' } });
    await assert.rejects(runWorkflow(d, ''), (e) => e.code === 'no-workflow');
    assert.deepEqual(await show(d, IDLE), { ok: true, session_id: IDLE, app_url: `ghapp://sessions/${IDLE}` });
  });
});

test('send and all session verbs resolve project-session ids (full, 8-char prefix, explicit projectSessionId, and data.db aliases) to the Copilot session id', async () => {
  const COPILOT_ID = 'aa100000-0000-4000-8000-000000000001';
  const PROJECT_SESS = 'bb200000-0000-4000-8000-000000000002';
  const EXPLICIT_PS = 'cc300000-0000-4000-8000-000000000003';
  const DB_ALIAS = 'dd400000-0000-4000-8000-000000000004';
  const WAIT_PS = 'ee500000-0000-4000-8000-000000000005';
  const PLAN_PS = 'ff600000-0000-4000-8000-000000000006';
  const ARCHIVE_SESS = 'ab700000-0000-4000-8000-000000000007';
  const ARCHIVE_PS = 'cd800000-0000-4000-8000-000000000008';

  // Reject any send_message whose session_id is not a real Copilot session id, mirroring the Copilot app socket.
  const validCopilotIds = new Set([COPILOT_ID, WAITING, PLANNING, ARCHIVE_SESS]);
  await withCopilot({
    workspaces: [
      lane(PROJECT_SESS, COPILOT_ID, { name: 'Widget issue drain 4', projectSessionId: EXPLICIT_PS }),
      lane(WAIT_PS, WAITING, { name: 'Wait lane' }),
      lane(PLAN_PS, PLANNING, { name: 'Plan lane' }),
      lane(ARCHIVE_PS, ARCHIVE_SESS, { name: 'Archive lane' }),
    ],
    reply: (m) => {
      if (m.type === 'send_message' && !validCopilotIds.has(m.session_id)) {
        return [{ type: 'error', request_id: m.request_id, message: `Failed to send message: not found: session ${m.session_id}` }];
      }
      return null;
    },
  }, async ({ d, app, home }) => {
    writeHistory(home, COPILOT_ID, [{ type: 'user.message', data: { content: 'Hello.' }, at: at(60_000) }, { type: 'assistant.message', data: { content: 'Ready.' }, at: at(50_000) }, { type: 'assistant.turn_end', data: {}, at: at(40_000) }]);
    writeHistory(home, WAITING, [{ type: 'tool.execution_start', data: { toolCallId: 'c1', toolName: 'ask_user' }, at: at(50_000) }]);
    writeHistory(home, PLANNING, [{ type: 'tool.execution_start', data: { toolCallId: 'p1', toolName: 'exit_plan_mode' }, at: at(50_000) }]);
    writePending(d, {
      [WAITING]: { kind: 'input', requestId: 'q1', choices: ['main'], at: new Date().toISOString() },
      [PLANNING]: { kind: 'plan', requestId: 'pl1', actions: ['go'], at: new Date().toISOString() },
    });

    // Duplicate workspaceId === projectSessionId on one row counts as one match, not ambiguous.
    assert.equal(findSession([{ id: COPILOT_ID, workspaceId: PROJECT_SESS, projectSessionId: PROJECT_SESS }], PROJECT_SESS.slice(0, 8)).id, COPILOT_ID);
    // Two distinct rows sharing a prefix across id and workspaceId are ambiguous.
    assert.throws(() => findSession([{ id: COPILOT_ID, workspaceId: 'w-a' }, { id: ARCHIVE_SESS, workspaceId: `${COPILOT_ID.slice(0, 8)}-1111-4000-8000-000000000000` }], COPILOT_ID.slice(0, 8)), (e) => e.code === 'ambiguous-session');

    // send addressed by full project-session id, 8-char prefix, and explicit projectSessionId all deliver to COPILOT_ID.
    for (const target of [PROJECT_SESS, PROJECT_SESS.slice(0, 8), PROJECT_SESS.toUpperCase(), EXPLICIT_PS, EXPLICIT_PS.slice(0, 8)]) {
      const out = await send(d, { session_id: target, message: `ping ${target}`, as_user: true });
      assert.equal(out.ok, true, target);
      assert.equal(out.session_id, COPILOT_ID, target);
      assert.equal(app.received.at(-1).session_id, COPILOT_ID, `socket send_message must use Copilot id for ${target}`);
    }

    // data.db workspace_session_aliases lookup resolves an alias id to the live Copilot session.
    const dWithAlias = {
      ...d,
      sql: async (q) => (q.includes('workspace_session_aliases')
        ? [{ alias_id: DB_ALIAS, project_session_id: PROJECT_SESS, session_id: COPILOT_ID, name: 'Widget issue drain 4', archived: 0 }]
        : []),
    };
    const viaAlias = await send(dWithAlias, { session_id: DB_ALIAS, message: 'via alias', as_user: true });
    assert.equal(viaAlias.ok, true);
    assert.equal(viaAlias.session_id, COPILOT_ID);
    assert.equal(app.received.at(-1).session_id, COPILOT_ID);

    // Every other verb accepts project-session ids and dispatches to the Copilot session id.
    const s = await session(d, PROJECT_SESS.slice(0, 8));
    assert.equal(s.id, COPILOT_ID);
    assert.equal(s.workspace_id, PROJECT_SESS);
    assert.equal(s.project_session_id, EXPLICIT_PS);
    const m = await messages(d, PROJECT_SESS);
    assert.equal(m.session_id, COPILOT_ID);
    assert.equal(m.messages.at(-1).text, 'Ready.');
    const ans = await answer(d, { session_id: WAIT_PS.slice(0, 8), answer: 'main' });
    assert.equal(ans.ok, true);
    assert.equal(ans.session_id, WAITING);
    const pl = await plan(d, { session_id: PLAN_PS, approved: true });
    assert.equal(pl.ok, true);
    assert.equal(pl.session_id, PLANNING);
    const auto = await automation(d, { session_id: PROJECT_SESS, prompt: 'Check', interval: 'minutes', every_minutes: 15 });
    assert.equal(auto.ok, true);
    assert.equal(auto.session_id, COPILOT_ID);
    const readAuto = await automationOf(d, PROJECT_SESS.slice(0, 8));
    assert.equal(readAuto.session_id, COPILOT_ID);
    const shown = await show(d, PROJECT_SESS);
    assert.equal(shown.session_id, COPILOT_ID);
    // Drain protection recognizes a drain configured by project-session id.
    const dProtected = { ...d, drainTargets: () => new Set([ARCHIVE_PS]) };
    await assert.rejects(archiveSession(dProtected, { session_id: ARCHIVE_PS }), (e) => e.code === 'drain-target');
    const arch = await archiveSession(d, { session_id: ARCHIVE_PS.slice(0, 8), keep_worktree: true });
    assert.equal(arch.ok, true);
    assert.equal(arch.session_id, ARCHIVE_SESS);
  });
});

test('archived or non-live project-session ids follow a live hand-off successor, or fail naming the matching session', async () => {
  const OLD_SESS = '11110000-0000-4000-8000-000000000001';
  const OLD_PS = '22220000-0000-4000-8000-000000000002';
  const NEW_SESS = '33330000-0000-4000-8000-000000000003';
  const GONE_SESS = '44440000-0000-4000-8000-000000000004';
  const GONE_PS = '55550000-0000-4000-8000-000000000005';
  const DB_ONLY_SESS = '66660000-0000-4000-8000-000000000006';
  const DB_ONLY_PS = '77770000-0000-4000-8000-000000000007';

  await withCopilot({
    workspaces: [
      lane(OLD_PS, OLD_SESS, { name: 'Drain 3', archivedAt: '2026-11-20T00:00:00Z' }),
      lane('w-new', NEW_SESS, { name: 'Drain 4' }),
      lane(GONE_PS, GONE_SESS, { name: 'Retired lane', archivedAt: '2026-11-20T00:00:00Z' }),
    ],
  }, async ({ d, app, home }) => {
    writeHistory(home, NEW_SESS, [{ type: 'user.message', data: { content: `Succeeds: ${OLD_SESS}\n\nContinue.` }, at: at(60_000) }]);

    // Archived project-session id with a live Succeeds: successor follows to the successor.
    const followed = await send(d, { session_id: OLD_PS, message: 'new issue', as_user: true });
    assert.equal(followed.ok, true);
    assert.equal(followed.session_id, NEW_SESS);
    assert.equal(followed.followed_from, OLD_SESS);
    assert.equal(app.received.at(-1).session_id, NEW_SESS);

    // Archived project-session id with no live successor names the matching archived session and its Copilot session id.
    await assert.rejects(
      send(d, { session_id: GONE_PS, message: 'hi', as_user: true }),
      (e) => e.code === 'no-session' && e.problem.includes('project-session id of archived session "Retired lane"') && e.problem.includes(GONE_SESS),
    );
    // archive never follows hand-offs and also names the archived matching session.
    await assert.rejects(
      archiveSession(d, { session_id: OLD_PS }),
      (e) => e.code === 'no-session' && e.problem.includes('project-session id of archived session "Drain 3"') && e.problem.includes(OLD_SESS),
    );

    // Non-live unarchived project-session id known in data.db names the matching session and its Copilot id.
    const dWithDb = {
      ...d,
      sql: async (q) => (q.includes('FROM workspaces w')
        ? [{ project_session_id: DB_ONLY_PS, session_id: DB_ONLY_SESS, name: 'Unlisted drain', archived: 0 }]
        : []),
    };
    await assert.rejects(
      send(dWithDb, { session_id: DB_ONLY_PS, message: 'hi', as_user: true }),
      (e) => e.code === 'no-session' && e.problem.includes('project-session id of session "Unlisted drain"') && e.problem.includes(DB_ONLY_SESS) && e.fix.includes(DB_ONLY_SESS),
    );
  });
});

// An app whose sleeping session takes this long to load. It takes a send only if the sender is still connected by then, and
// cancels it without a word otherwise. The clock is made up, so nothing really waits.
function slowToLoad(d, loadMs) {
  let now = Date.parse('2026-12-01T12:00:00Z');
  const exchange = d.exchange;
  const taken = [];
  const asked = [];
  delete d.sendWaitMs;
  d.now = () => now;
  d.sleep = async (ms) => { now += ms; };
  d.exchange = async (frames, options) => {
    const [m] = frames;
    if (m.type !== 'send_message') return exchange(frames, options);
    asked.push(m);
    now += Math.min(loadMs, options.waitMs);
    if (options.waitMs < loadMs) return [];
    taken.push(m);
    return [{ type: 'session_message_sent', request_id: m.request_id, session_id: m.session_id }];
  };
  return { taken, asked };
}

test('a session that takes 200 s to load still gets the message once, with or without --wait', async () => {
  for (const args of [{}, { wait: true }, { wait: true, timeout_ms: 600_000 }]) {
    await withCopilot({ workspaces: sidebar() }, async ({ d, home }) => {
      histories(d, home);
      const { taken, asked } = slowToLoad(d, 200_000);
      const r = await send(d, { session_id: IDLE, message: 'Question', as_user: true, ...args });
      assert.equal(r.delivery_state, 'accepted', r.error);
      assert.deepEqual([asked.length, taken.length], [1, 1]);
      // The session never answers here. Without a --timeout it has two minutes from when the app took the message.
      if (args.wait) {
        assert.equal(r.reply_state, 'timed_out');
        const waited = d.now() - Date.parse('2026-12-01T12:00:00Z');
        const limit = args.timeout_ms ?? 320_000;
        assert.ok(waited >= limit && waited < limit + 5000, `waited ${waited}`);
      }
    });
  }
});

test('a send the app never confirms says what is known, and never that sending again is safe', async () => {
  await withCopilot({ workspaces: sidebar() }, async ({ d, home }) => {
    histories(d, home);
    const { taken, asked } = slowToLoad(d, 900_000);
    const r = await send(d, { session_id: IDLE, message: 'Question', as_user: true });
    assert.deepEqual([asked.length, taken.length], [1, 0]);
    assert.equal(r.delivery_state, 'unknown');
    assert.match(r.error, /had not said it took the message after 600s, so Shepherd stopped waiting\. The app may have cancelled it then, but Shepherd cannot tell/);
    assert.match(r.error, /may have arrived, may still arrive or may never arrive[\s\S]*Not finding it there does not make sending again safe/);
  });
});

test('a send that waits on a slow app says so while it waits, and a quick one says nothing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const d = (exchange) => ({ now: () => 0, notices: [], notice(text) { this.notices.push(text); }, exchange, sql: async () => [] });
  const reached = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const slow = d(async ([m]) => { reached.resolve(); await gate.promise; return [{ type: 'session_message_sent', request_id: m.request_id }]; });
  const sent = deliver(slow, IDLE, 'hi', 'immediate', 'r1');
  await reached.promise;
  t.mock.timers.tick(20_000);
  assert.equal(slow.notices.length, 1);
  assert.match(slow.notices[0], /still waiting for the app to take the message[\s\S]*nobody can say whether the message arrives\.$/);
  gate.resolve();
  assert.equal((await sent).ok, true);
  const quick = d(async ([m]) => [{ type: 'session_message_sent', request_id: m.request_id }]);
  await deliver(quick, IDLE, 'hi', 'immediate', 'r2');
  t.mock.timers.tick(60_000);
  assert.deepEqual(quick.notices, []);
});

test('send --via outlasts the far side\'s own wait, and says when it is slow', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await withCopilot({ workspaces: sidebar() }, async ({ d }) => {
    delete d.sendWaitMs;
    const limits = [];
    d.notices = [];
    d.notice = (text) => d.notices.push(text);
    d.ssh = async (host, input, timeout) => { limits.push(timeout); t.mock.timers.tick(20_000); throw new Error('lost'); };
    for (const args of [{}, { wait: true }, { wait: true, timeout_ms: 90_000 }]) {
      assert.equal((await send(d, { session_id: IDLE, message: 'Question', as_user: true, via: 'far', ...args })).delivery_state, 'unknown');
    }
    assert.deepEqual(limits, [630_000, 750_000, 120_000]);
    assert.match(d.notices[0], /^still waiting for Shepherd on far to answer/);
    assert.equal(d.notices.length, 3);
  });
});
