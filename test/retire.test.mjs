// Retirement: a handed-off session is archived once its successor has taken a turn; an idle orphan after a day. Plus the plan
// that changes nothing.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { archiveRow, statePath, writeJson } from '../src/store.mjs';
import { FINISHED_IDLE_MS, HANDOFF_QUIET_MS, childrenNote, clearAutomationSupersession, drainTargets, readAutomationSupersessions, renderRetire, retireSessions, retireSupersessionsFile, supersedeAutomation, supersedeCurrentAutomation, watchRetire } from '../src/retire.mjs';
import { fakeApp, iso, NOW, row, sessionHistory, sparseHistory, testDeps, working, writeHistory } from './fake-sidebar.mjs';
import { activityReply, nativeRetirementDb, retirementDb } from './fake-retire.mjs';
import { copilotReplies } from './fake-copilot.mjs';
import { startFakeApp } from './fake-app.mjs';
import { deps } from '../src/sessions.mjs';
import { TAIL_BYTES } from '../src/history.mjs';
import { readOversize } from '../src/size-watch.mjs';

const P = 'aaaaaaaa-0000-4000-8000-000000000001';
const S = 'bbbbbbbb-0000-4000-8000-000000000002';
const CHILD = 'cccccccc-0000-4000-8000-000000000003';
const ORPHAN = 'dddddddd-0000-4000-8000-000000000004';
const GONE = 'eeeeeeee-0000-4000-8000-000000000005';
const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), name));

// P was handed off to S: P has worked and is idle; S's first message names P, and S has taken its first turn.
function handedOff(home, { turned = true, first = `Succeeds: ${P}\n\nCarry on.` } = {}) {
  sessionHistory(home, P, 'Original work.', { turned: true });
  sessionHistory(home, S, first, { turned });
}
const quiet = { lastActivity: iso(NOW - HANDOFF_QUIET_MS - 1), updatedAt: iso(NOW - HANDOFF_QUIET_MS - 1) };
const day = { lastActivity: iso(NOW - FINISHED_IDLE_MS - 1), updatedAt: iso(NOW - FINISHED_IDLE_MS - 1) };

test('a predecessor is archived once its successor took a turn and it has been idle five minutes, with a note and a log line', async () => {
  const home = tmp('retire-');
  handedOff(home);
  const app = fakeApp();
  const d = testDeps(home, { app });
  const listed = [row(P, { name: 'Old coordinator', ...quiet }), row(S, { ...working, name: 'New coordinator' })];
  const entries = await retireSessions(listed, d, { apply: true });
  assert.deepEqual(entries.map((e) => [e.what, e.id, e.reason, e.done]), [['archive', P, 'handed-off', true]]);
  assert.equal(entries[0].why, `succeeded by "New coordinator" (${S.slice(0, 8)}); branch work in example/project`);
  assert.deepEqual(app.archived, ['w-aaaa']);
  assert.deepEqual(app.sent, [], 'no children, nothing to tell');
  const log = fs.readFileSync(path.join(d.state, 'retire-log.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(log[0].reason, 'handed-off');
  fs.rmSync(home, { recursive: true, force: true });
});

test('the successor first turn is awaited, and a predecessor that is busy, waiting, stuck, remote or recently active is never archived', async () => {
  const home = tmp('retire-busy-');
  handedOff(home, { turned: false });
  const app = fakeApp();
  const d = testDeps(home, { app });
  assert.deepEqual(await retireSessions([row(P, quiet), row(S, working)], d, { apply: true }), []);
  sessionHistory(home, S, `Succeeds: ${P}\n\nCarry on.`, { turned: true });
  for (const over of [working, { state: 'waiting', awaiting: 'input' }, { state: 'waiting', awaiting: 'plan' }, { state: 'stuck' }, { remote: true }, { lastActivity: iso(NOW - 60_000), updatedAt: iso(NOW - 60_000) }]) {
    assert.deepEqual(await retireSessions([row(P, { ...quiet, ...over }), row(S, working)], d, { apply: true }), [], JSON.stringify(over));
  }
  assert.deepEqual(app.archived, []);
  fs.rmSync(home, { recursive: true, force: true });
});

test('the predecessor is held while a session it coordinates works, then archived, and its successor is told which children it had', async () => {
  const home = tmp('retire-children-');
  handedOff(home);
  const app = fakeApp();
  const d = testDeps(home, { app });
  const lane = { coordinatingCreatorSessionId: P };
  const held = await retireSessions([row(P, quiet), row(S, { ...working, ...lane }), row(CHILD, { ...working, ...lane, name: 'Lane' })], d, { apply: true });
  assert.deepEqual(held.map((e) => e.what), ['hold']);
  assert.deepEqual(app.archived, []);
  const done = await retireSessions([row(P, quiet), row(S, working), row(CHILD, { ...lane, name: 'Lane' })], d, { apply: true });
  assert.deepEqual(done.map((e) => [e.id, e.done]), [[P, true]]);
  assert.deepEqual(app.sent, [{ id: S, text: childrenNote(row(P, { name: 'session aaaa' }), [row(CHILD, { name: 'Lane' })]) }]);
  assert.match(app.sent[0].text, /It coordinated "Lane" \(cccccccc-0000-4000-8000-000000000003\)/);
  fs.rmSync(home, { recursive: true, force: true });
});

test('two sessions that claim to succeed each other retire neither, and an archive the app refuses is not counted', async () => {
  const home = tmp('retire-loop-');
  sessionHistory(home, P, `Succeeds: ${S}`, { turned: true });
  sessionHistory(home, S, `Succeeds: ${P}`, { turned: true });
  const d = testDeps(home);
  assert.deepEqual(await retireSessions([row(P, quiet), row(S, quiet)], d, { apply: true }), []);
  fs.rmSync(path.join(home, 'state'), { recursive: true });
  fs.rmSync(path.join(home, 'session-state'), { recursive: true });
  handedOff(home);
  const refused = testDeps(home, { app: { exchange: async (m) => m.map((x) => ({ type: 'error', request_id: x.request_id, message: 'busy' })) } });
  assert.deepEqual(await retireSessions([row(P, quiet), row(S, working)], refused, { apply: true }), []);
  fs.rmSync(home, { recursive: true, force: true });
});

test('a plan decides the same and changes nothing: no archive, no message, no hand-off record', async () => {
  const home = tmp('retire-plan-');
  handedOff(home);
  const app = fakeApp();
  const d = testDeps(home, { app });
  const entries = await retireSessions([row(P, quiet), row(S, working)], d, { apply: false });
  assert.deepEqual(entries.map((e) => [e.id, e.done]), [[P, false]]);
  assert.deepEqual(app.archived, []);
  assert.equal(fs.existsSync(path.join(d.state, 'successions.json')), false);
  assert.equal(fs.existsSync(path.join(d.state, 'retire-log.jsonl')), false);
  fs.rmSync(home, { recursive: true, force: true });
});

test('an idle orphan whose coordinator is gone is archived after a day, and one with a live coordinator, an open pull request, an automation, a busy child or a recent turn is kept', async () => {
  const home = tmp('retire-orphan-');
  const app = fakeApp();
  const d = testDeps(home, { app });
  const gone = { ...day, coordinatingCreatorSessionId: GONE };
  const orphan = await retireSessions([row(ORPHAN, { ...gone, detail: 'its turn ended' })], d, { apply: true });
  assert.deepEqual(orphan.map((e) => [e.id, e.reason, e.why]), [[ORPHAN, 'finished', 'its turn ended; branch work in example/project']]);
  for (const listed of [
    [row(ORPHAN, { ...day, coordinatingCreatorSessionId: P }), row(P, working)],
    [row(ORPHAN, day)],
    [row(ORPHAN, { ...gone, openPullRequest: 'https://github.com/example/project/pull/1' })],
    [row(ORPHAN, { ...gone, automation: true })],
    [row(ORPHAN, gone), row(CHILD, { ...working, coordinatingCreatorSessionId: ORPHAN })],
    [row(ORPHAN, { ...gone, lastActivity: iso(NOW - FINISHED_IDLE_MS + 60_000) })],
    [row(ORPHAN, { ...gone, state: 'waiting', awaiting: 'input' })],
  ]) assert.deepEqual(await retireSessions(listed, d, { apply: true }), [], JSON.stringify(listed[0]));
  assert.equal(app.archived.length, 1);
  fs.rmSync(home, { recursive: true, force: true });
});

test('a lane whose recorded coordinator is archived is kept while a listed session it reports to still coordinates it', async () => {
  const home = tmp('retire-reports-');
  handedOff(home);
  const reportTo = JSON.stringify({ type: 'assistant.message', data: { toolRequests: [{ name: 'send_session_message', arguments: { session_id: 'w-cccc' } }] } });
  fs.mkdirSync(path.join(home, 'session-state', ORPHAN), { recursive: true });
  fs.writeFileSync(path.join(home, 'session-state', ORPHAN, 'events.jsonl'), `${reportTo}\n`);
  const d = testDeps(home);
  const lane = row(ORPHAN, { ...day, coordinatingCreatorSessionId: GONE });
  assert.deepEqual(await retireSessions([row(CHILD, working), lane], d, { apply: true }), []);
  fs.rmSync(home, { recursive: true, force: true });
});

test('a pass that cannot verify the inventory changes nothing and says why', async (t) => {
  const home = tmp('retire-down-');
  const db = retirementDb(t);
  db.exec('DROP TABLE session_automations');
  const d = { ...testDeps(home), sql: async (q) => db.prepare(q).all() };
  const r = await watchRetire(d, { apply: true });
  assert.deepEqual(r.retire, []);
  assert.deepEqual(r.size, []);
  assert.match(r.errors[0], /session_automations/);
  assert.equal(fs.existsSync(d.state), false);
  fs.rmSync(home, { recursive: true, force: true });
});

// ---------- the landed gate: nothing is archived while its work is not on main ----------

import { accountFor, checkLanded } from '../src/landed.mjs';

// A scripted git and gh: each call is matched by its arguments, and every call is kept.
function scripted(answers) {
  const calls = [];
  const answer = (tool) => async (cwd, args) => {
    const line = `${tool} ${args.join(' ')}`;
    calls.push(line);
    const hit = Object.entries(answers).find(([k]) => line.startsWith(k));
    const v = hit ? hit[1] : '';
    return typeof v === 'object' ? { code: v.code, stdout: v.stdout ?? '', stderr: v.stderr ?? '' } : { code: 0, stdout: `${v}\n`, stderr: '' };
  };
  return { calls, landDeps: { git: answer('git'), gh: answer('gh'), exists: () => true } };
}
const LOCAL = 'a'.repeat(40), BASE = 'b'.repeat(40), PUSHED = 'c'.repeat(40);
const AHEAD = `git rev-list --count ${BASE}..${LOCAL}`;
const UNPUSHED = `git rev-list --count ${PUSHED}..${LOCAL}`;
const MAIN = `ref: refs/heads/main\tHEAD\n${BASE}\tHEAD`;
const REPO = {
  'git rev-parse --is-inside-work-tree': 'true', 'git remote get-url origin': 'https://github.com/example/project.git',
  'git symbolic-ref --short -q HEAD': 'work', 'git rev-parse HEAD': LOCAL, 'git status --porcelain': '', 'git stash list': '',
  'git ls-remote': `${MAIN}\n${PUSHED}\trefs/heads/work`, [AHEAD]: '3', [UNPUSHED]: '0', 'gh pr list': '[]',
};
const wsRow = (over = {}) => row(P, { path: '/work/tree', ...over });

function inventory(t, { reply = () => null, git = {} } = {}) {
  const home = tmp('retire-db-');
  const db = retirementDb(t);
  const app = fakeApp();
  const frames = [];
  const d = {
    ...testDeps(home), checkLanded: undefined, ...scripted({ ...REPO, [AHEAD]: '0', ...git }),
    sql: async (q) => db.prepare(q).all(),
    exchange: async (messages) => {
      const results = [];
      for (const m of messages) {
        frames.push(m);
        results.push(...(await reply(m, db) ?? (m.type.startsWith('archive_') ? await app.exchange([m]) : activityReply(m))));
      }
      return results;
    },
  };
  db.prepare('INSERT INTO sessions(id, archived_at) VALUES (?, ?)').run(GONE, day.updatedAt);
  db.prepare("INSERT INTO sessions(id, updated_at, session_type) VALUES (?, ?, 'project')").run(P, day.updatedAt);
  db.prepare(`INSERT INTO workspaces(id, session_id, project_id, name, branch, worktree_id, coordinating_creator_session_id, updated_at)
    VALUES ('workspace', ?, 'project', 'Finished work', 'work', 'tree', ?, ?)`).run(P, GONE, day.updatedAt);
  db.exec(`INSERT INTO worktrees VALUES ('tree','/work/tree');
    INSERT INTO workspace_session_aliases VALUES ('workspace', 'alias');
    INSERT INTO workspace_repo_contexts VALUES ('workspace', NULL)`);
  sessionHistory(home, P, 'Original work.', { turned: true, at: NOW - 2 * 86400_000 });
  const add = (id, parent = null, first = 'Work.') => {
    db.prepare('INSERT INTO sessions(id, updated_at, parent_session_id) VALUES (?, ?, ?)').run(id, quiet.updatedAt, parent);
    sessionHistory(home, id, first, { turned: true });
  };
  return { home, db, d, frames, app, add };
}

test('retirement keeps a scheduled predecessor until the Desk owner moves the schedules', async (t) => {
  const { home, d, app, add } = inventory(t);
  process.env.DESK_DRAINS_DIR = home;
  t.after(() => { delete process.env.DESK_DRAINS_DIR; });
  add(S, null, `Succeeds: ${P}`);
  const file = path.join(home, 'schedules.json');
  const jobs = ['Builds', 'Reports'].map(name => ({ name, session: 'alias', everyMinutes: 30, prompt: 'Check work' }));
  fs.writeFileSync(file, JSON.stringify({ schedules: jobs }));
  const plan = await watchRetire(d, { retire: true });
  assert.deepEqual(plan.errors, []);
  assert.equal(plan.report.workspaces[0].reason, 'desk-schedules');
  assert.equal(plan.report.counts.all.eligible, 0);
  assert.match(renderRetire(plan), /Builds.*Reports/);
  assert.equal(plan.retire[0].successorId, S);
  const held = await watchRetire(d, { retire: true, apply: true });
  assert.equal(held.retire[0].reason, 'desk-schedules');
  assert.deepEqual(held.retire[0].desk_schedules, plan.retire[0].desk_schedules);
  assert.deepEqual(app.archived, []);
  assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify({ schedules: jobs }));
  const moved = JSON.stringify({ schedules: jobs.map(job => ({ ...job, session: S })) });
  fs.writeFileSync(file, moved);
  const result = await watchRetire(d, { retire: true, apply: true });
  assert.equal(result.retire[0].done, true);
  assert.deepEqual(app.archived, ['workspace']);
  assert.equal(fs.readFileSync(file, 'utf8'), moved);
});

test('an automation supersession does not transfer a Desk schedule, nor does moving the schedule clear the timer', async (t) => {
  const home = tmp('retire-schedules-');
  process.env.DESK_DRAINS_DIR = home;
  t.after(() => { delete process.env.DESK_DRAINS_DIR; });
  handedOff(home);
  const d = testDeps(home);
  const listed = [row(P, { ...quiet, automation: true }), row(S, working)];
  const file = path.join(home, 'schedules.json');
  const schedule = { name: 'Builds', session: P, everyMinutes: 30, prompt: 'Check work' };
  writeJson(file, { schedules: [schedule] });
  const superseded = [{ predecessor: P, successor: S, why: 'App timer replaced' }];
  const [hold] = await retireSessions(listed, d, { superseded });
  assert.equal(hold.reason, 'desk-schedules');
  assert.match(hold.why, /Builds/);
  writeJson(file, { schedules: [{ ...schedule, session: S }] });
  assert.equal((await retireSessions(listed, d))[0].reason, 'automation');
});

test('retirement checks a worktree, keeps it on archive and never lists even with drain targets or a failed note', async (t) => {
  const { d, app, frames, add } = inventory(t, {
    reply: (m) => m.type === 'send_message' ? [{ type: 'error', request_id: m.request_id, message: 'session not found' }] : null,
  });
  add(S, null, `Succeeds: ${P}`);
  add(CHILD, 'alias');
  d.drainTargets = () => new Set(['unrelated']);
  const r = await watchRetire(d, { retire: true, apply: true });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.retire.map((e) => [e.what, e.id, e.reason, e.done]), [['archive', P, 'handed-off', true]]);
  assert.deepEqual(app.archived, ['workspace']);
  assert.equal(frames.find((m) => m.type === 'archive_workspace').delete_worktree, false);
  assert.equal(frames.find((m) => m.type === 'send_message').session_id, S);
  assert.deepEqual(frames.filter((m) => /^list_(workspaces|general_chat_sessions)$/.test(m.type)), []);
});

test('a clean worktree with a confirmed archived coordinator can retire, even with no loaded runtime', async (t) => {
  const { d, app, frames } = inventory(t, { reply: (m) => m.type === 'probe_session_liveness' ? activityReply(m, { status: 'idle_without_runtime' }) : null });
  const r = await watchRetire(d, { retire: true, apply: true });
  assert.deepEqual(r.retire.map((e) => [e.what, e.reason, e.done]), [['archive', 'finished', true]]);
  assert.deepEqual(app.archived, ['workspace']);
  assert.equal(d.calls.filter((line) => line.startsWith('gh pr list')).length, 1);
  assert.equal(frames.filter((m) => m.type === 'probe_session_liveness').length, 2);
});

test('a finished session is archived when a history in a live hand-off chain was packed, and held when that history is gone or damaged', async (t) => {
  for (const [state, archived] of [['packed', ['workspace']], ['gone', []], ['damaged', []]]) await t.test(state, async (t) => {
    const { home, db, d, app, add } = inventory(t);
    add(S, null, `Succeeds: ${CHILD}`);
    db.prepare('INSERT INTO sessions(id, archived_at) VALUES (?, ?)').run(CHILD, day.updatedAt);
    const file = sessionHistory(home, CHILD, 'Earlier job.', { turned: true });
    // Longer than the part that gets unpacked, and it doesn't compress.
    fs.appendFileSync(file, historyEvent('session.info', { text: randomBytes(200_000).toString('base64') }));
    if (state === 'packed') fs.writeFileSync(`${file}.gz`, zlib.gzipSync(fs.readFileSync(file)));
    if (state === 'damaged') fs.writeFileSync(`${file}.gz`, 'not a gzip file');
    fs.rmSync(file);
    const r = await watchRetire(d, { retire: true, apply: true });
    assert.deepEqual(app.archived, archived);
    if (!archived.length) assert.match(JSON.stringify(r.retire), /cannot verify the first message of session cccccccc/);
  });
});

test('the inline creator flag cannot replace a missing workspace coordinator column', async (t) => {
  for (const relation of ['live coordinator', 'running child']) await t.test(relation, async (t) => {
    const { db, d, app, add } = inventory(t);
    db.exec('ALTER TABLE workspaces ADD COLUMN coordinate_with_creator INTEGER');
    if (relation === 'live coordinator') {
      add(S);
      db.prepare('UPDATE workspaces SET coordinate_with_creator=1, creator_session_id=?, coordinating_creator_session_id=?').run(GONE, S);
    } else {
      add(S, null, `Succeeds: ${P}`);
      add(CHILD);
      db.exec('UPDATE workspaces SET coordinate_with_creator=0, coordinating_creator_session_id=NULL');
      db.prepare("UPDATE sessions SET session_type='project', is_running=1 WHERE id=?").run(CHILD);
      db.prepare(`INSERT INTO workspaces(id, session_id, coordinate_with_creator, coordinating_creator_session_id, updated_at)
        VALUES ('child', ?, 1, ?, ?)`).run(CHILD, P, day.updatedAt);
    }
    db.exec('ALTER TABLE workspaces RENAME COLUMN coordinating_creator_session_id TO unknown_coordinator');
    for (const apply of [false, true]) {
      const result = await watchRetire(d, { retire: true, apply });
      assert.deepEqual(result.errors, []);
      assert.deepEqual(result.retire.filter((e) => e.what === 'archive'), []);
    }
    assert.deepEqual(app.archived, []);
  });
});

function linkedInventory(t, duringProbe = () => {}) {
  const home = tmp('retire-linked-');
  const db = nativeRetirementDb(t);
  const app = fakeApp();
  const add = (id, chat = false, running = false) => {
    db.prepare(`INSERT INTO sessions(id,title,session_type,is_running,was_interrupted,execution_location,updated_at,lifecycle_generation)
      VALUES (?,?,?,?,0,'local',?,1)`).run(id, id, chat ? 'general_chat' : 'project', Number(running), day.updatedAt);
    if (!chat) {
      db.prepare(`INSERT INTO workspaces(id,session_id,project_id,worktree_id,workspace_type,branch,name,host_id,
        updated_at,agent_merge_enabled,lifecycle_generation,coordination_generation)
        VALUES (?,?, 'project','tree','worktree','work',?,'local',?,0,1,1)`).run(`w-${id}`, id, id, day.updatedAt);
      db.prepare("INSERT INTO workspace_repo_contexts(workspace_id,repo_full_name) VALUES (?, 'example/one')").run(`w-${id}`);
    }
    sessionHistory(home, id, 'Read the guide.', { turned: true, at: NOW - 2 * 86400_000 });
  };
  db.prepare('INSERT INTO sessions(id, archived_at) VALUES (?, ?)').run(GONE, day.updatedAt);
  db.exec("INSERT INTO worktrees(id,path) VALUES ('tree','/work/tree')");
  add(P);
  db.prepare('UPDATE workspaces SET coordinating_creator_session_id=? WHERE session_id=?').run(GONE, P);
  const d = {
    ...testDeps(home), checkLanded: undefined, ...scripted({ ...REPO, [AHEAD]: '0' }),
    sql: async (query) => db.prepare(query).all(),
    exchange: async (frames) => {
      const replies = [];
      for (const m of frames) {
        if (m.type === 'probe_session_liveness' && m.session_id === P) duringProbe(db);
        replies.push(...(m.type.startsWith('archive_') ? await app.exchange([m]) : activityReply(m)));
      }
      return replies;
    },
  };
  return { home, db, d, app, add };
}

const missingLogCounts = { 'no-log-local-missing': 0, 'no-log-remote-cloud': 0 };

function previewFixture(t, change) {
  const { home, db, app, d, add } = linkedInventory(t);
  const old = NOW - 5 * 86400_000;
  db.prepare('UPDATE workspaces SET coordinating_creator_session_id=NULL WHERE session_id=?').run(P);
  const child = (id, owner = P, age = old, chat = false) => {
    add(id, chat);
    db.prepare('UPDATE sessions SET updated_at=? WHERE id=?').run(iso(old), id);
    if (chat) db.prepare('INSERT INTO chat_parent_links(session_id,coordinating_creator_session_id,coordination_generation) VALUES (?,?,1)').run(id, owner);
    else db.prepare('UPDATE workspaces SET coordinating_creator_session_id=?,updated_at=? WHERE session_id=?').run(owner, iso(old), id);
    sessionHistory(home, id, 'Review the work.', { turned: true, at: age });
  };
  const frames = [];
  d.exchange = async (messages) => messages.flatMap((m) => {
    frames.push(m);
    return change?.(m, db) ?? activityReply(m);
  });
  return { home, db, app, d, child, frames, old };
}

test('coordinator preview distinguishes recent, protected, missing activity and unowned work without reaching a host', async (t) => {
  const { coordinatorPreview } = await import('../src/retire-preview.mjs');
  const { db, home, d, child, frames, old } = previewFixture(t, (m) => {
    if (m.session_id === 'silent') return [];
    if (m.session_id === 'waiting') return activityReply(m, { awaiting_input: true });
    if (m.session_id === 'queue' && m.type === 'get_session_queue') return [{ ...activityReply(m)[0], data: { items: [{ kind: 'prompt' }] } }];
  });
  for (const id of ['clean', 'open', 'dirty', 'drain', 'timer', 'silent', 'waiting', 'queue', 'gone', 'remote', 'busy', 'partial']) child(id);
  child('recent', P, NOW - 3600000);
  child('boundary', P, NOW - 72 * 3600000 - 3000);
  child('unassigned', null);
  child('creator', null);
  child('other', S);
  child('unrelated-recent', null);
  db.exec(`UPDATE workspaces SET created_pr_number=7,created_pr_state='open' WHERE session_id='open';
    INSERT INTO session_automations(id,session_id) VALUES ('a','timer');
    UPDATE sessions SET is_running=1 WHERE id='busy';
    UPDATE sessions SET execution_location='{"kind":"remote","host_id":"host"}' WHERE id='remote'`);
  db.prepare("UPDATE workspaces SET creator_session_id=? WHERE session_id='creator'").run(P);
  db.prepare("UPDATE workspaces SET updated_at=? WHERE session_id='unrelated-recent'").run(iso(NOW));
  fs.unlinkSync(d.historyPath('gone'));
  fs.appendFileSync(d.historyPath('partial'), '{"type":"user.message"');
  d.drainTargets = () => new Set(['w-drain']);
  const checked = [];
  d.checkLanded = async (row) => {
    checked.push(row.id);
    return row.id === 'dirty' ? { outcome: 'hold', why: 'uncommitted changes' } : { outcome: 'clean' };
  };
  const preview = await coordinatorPreview(d, P);
  assert.deepEqual(preview.digest.map((r) => [r.sessionId, r.status, r.reason]).sort(), [
    ['clean', 'review', 'idle'], ['dirty', 'protected', 'unlanded'], ['drain', 'protected', 'drain-target'],
    ['open', 'protected', 'open-pr'], ['timer', 'protected', 'automation'],
  ]);
  assert.ok(preview.digest.every((r) => r.idleSince === iso(old + 3000)));
  assert.deepEqual(preview.unknownActivity.map((r) => r.sessionId).sort(), ['partial', 'queue', 'silent', 'waiting']);
  assert.deepEqual(preview.handoffUnverified, [{ sessionId: 'gone', reason: 'handoff-unverified', cause: 'no-log-local-missing' }]);
  assert.equal(preview.counts.recentOrRunning, 3);
  assert.deepEqual(preview.noCoordinator.map((r) => r.sessionId).sort(), ['creator', 'unassigned']);
  for (const row of preview.noCoordinator) {
    assert.equal(row.workspaceId, `w-${row.sessionId}`);
    assert.deepEqual(row.link, { field: 'workspaces.coordinating_creator_session_id', value: null });
    assert.equal(row.checks.coordinator, 'missing');
    assert.equal(row.checks.activity, 'unchecked');
    assert.equal(row.checks.checkout, 'unchecked');
  }
  assert.deepEqual(preview.remote.map((r) => r.sessionId), ['remote']);
  assert.equal(preview.remote[0].checks.activity, 'unchecked');
  assert.deepEqual(checked.sort(), ['clean', 'dirty']);
  assert.ok(frames.every((m) => ['get_session_queue', 'probe_session_liveness'].includes(m.type)
    && !['remote', 'creator', 'unassigned', 'other', 'recent', 'busy', 'boundary'].includes(m.session_id)));
  assert.equal(fs.existsSync(d.state), false);
  assert.ok(fs.existsSync(home));
});

test('coordinator preview rejects unknown, alias or disputed owners and permits an empty owner', async (t) => {
  const { coordinatorPreview } = await import('../src/retire-preview.mjs');
  const { db, d, child, frames } = previewFixture(t);
  const empty = await coordinatorPreview(d, P);
  assert.deepEqual(empty.digest, []);
  assert.deepEqual(empty.heldChildren, []);
  child('other', null);
  db.prepare("INSERT INTO workspace_session_aliases(session_id,workspace_id) VALUES (?, 'w-other')").run(S);
  for (const id of [S, P.slice(0, 8), GONE, 'bad-id']) await assert.rejects(coordinatorPreview(d, id), /coordinator/i);
  db.prepare("INSERT INTO workspace_session_aliases(session_id,workspace_id) VALUES (?, 'w-other')").run(P);
  await assert.rejects(coordinatorPreview(d, P), /coordinator/i);
  assert.deepEqual(frames, []);
});

test('coordinator preview refuses stale successors and aliases on workspaces missing a session', async (t) => {
  const { coordinatorPreview } = await import('../src/retire-preview.mjs');
  for (const mode of ['successor', 'missing workspace session']) await t.test(mode, async (t) => {
    const { home, db, d, child, frames } = previewFixture(t);
    child('work');
    if (mode === 'successor') {
      child(S, null);
      sessionHistory(home, S, `Succeeds: ${P}`, { turned: true });
    } else {
      db.exec("INSERT INTO workspaces(id) VALUES ('disconnected')");
      db.prepare("INSERT INTO workspace_session_aliases(session_id,workspace_id) VALUES (?,'disconnected')").run(P);
    }
    await assert.rejects(coordinatorPreview(d, P), /coordinator/i);
    assert.deepEqual(frames, []);
  });
});

test('coordinator preview separates remote from unknown locations and checks every direct session timestamp', async (t) => {
  const { coordinatorPreview } = await import('../src/retire-preview.mjs');
  const { db, d, child, frames } = previewFixture(t);
  for (const id of ['older-remote', 'unknown-place', 'recent-remote', 'newer-db', 'later-event', 'protected-child']) child(id);
  db.exec(`UPDATE sessions SET execution_location='cloud' WHERE id IN ('older-remote','recent-remote');
    UPDATE sessions SET execution_location=NULL WHERE id='unknown-place';
    UPDATE sessions SET title='Owner notes' WHERE id='protected-child';
    INSERT INTO session_automations(id,session_id) VALUES ('schedule','protected-child')`);
  db.prepare("UPDATE sessions SET updated_at=? WHERE id='newer-db'").run(iso(NOW - 1000));
  db.prepare("UPDATE workspaces SET updated_at=? WHERE session_id='recent-remote'").run(iso(NOW - 1000));
  fs.appendFileSync(d.historyPath('later-event'), JSON.stringify({ type: 'system.notification', timestamp: iso(NOW - 1000) }) + '\n');
  const preview = await coordinatorPreview(d, P);
  assert.equal(preview.counts.direct, 6);
  assert.equal(preview.counts.recentOrRunning, 3);
  assert.equal(preview.counts.remote, 1);
  assert.equal(preview.counts.unverifiedLocation, 1);
  assert.deepEqual(preview.digest.map((item) => item.title), ['Owner notes']);
  assert.ok(frames.every((frame) => frame.session_id === 'protected-child'));
});

test('coordinator preview withholds changed, disputed or incomplete work on the final read', async (t) => {
  const { coordinatorPreview } = await import('../src/retire-preview.mjs');
  for (const mode of ['same child', 'earlier child', 'owner', 'conflict', 'activity', 'new child', 'disputed']) await t.test(mode, async (t) => {
    const { db, d, child, frames } = previewFixture(t);
    child('first');
    child('second');
    let changed = false;
    d.checkLanded = async (row) => {
      if (row.id === 'second' && !changed) {
        changed = true;
        if (mode === 'same child' || mode === 'earlier child') db.prepare('UPDATE workspaces SET coordinating_creator_session_id=? WHERE session_id=?')
          .run(S, mode === 'same child' ? 'second' : 'first');
        if (mode === 'owner') db.prepare('UPDATE sessions SET archived_at=? WHERE id=?').run(iso(NOW), P);
        if (mode === 'conflict') db.prepare("UPDATE workspaces SET creator_session_id=? WHERE session_id='first'").run(S);
        if (mode === 'activity') fs.appendFileSync(d.historyPath('first'), JSON.stringify({ type: 'user.message', timestamp: iso(NOW), data: { content: 'Continue.' } }) + '\n');
        if (mode === 'new child') child('grandchild', 'first');
        if (mode === 'disputed') db.prepare("INSERT INTO workspace_session_aliases(session_id,workspace_id) VALUES ('first','w-second')").run();
      }
      return { outcome: 'clean' };
    };
    if (mode === 'owner') await assert.rejects(coordinatorPreview(d, P), /coordinator/i);
    else {
      const result = await coordinatorPreview(d, P);
      const disputed = mode === 'same child' ? 'second' : 'first';
      assert.ok(result.digest.every((r) => r.sessionId !== disputed || r.status === 'protected'));
      if (['same child', 'earlier child', 'conflict', 'disputed'].includes(mode)) assert.ok(!result.digest.some((r) => r.sessionId === disputed));
    }
    assert.ok(changed);
    assert.ok(frames.every((m) => ['get_session_queue', 'probe_session_liveness'].includes(m.type)));
  });
});

test('coordinator preview never credits incomplete turns, stops, failed probes or unresolved work as finished', async (t) => {
  const { coordinatorPreview } = await import('../src/retire-preview.mjs');
  let checks = 0;
  const { home, db, d, child, old, frames } = previewFixture(t, (m) => {
    if (m.session_id === 'unstable' && m.type === 'probe_session_liveness' && ++checks === 2) return [];
  });
  for (const id of ['stop', 'incomplete', 'no-time', 'unknown-state', 'unstable', 'scheduled', 'delegate', 'worker']) child(id);
  db.exec(`UPDATE sessions SET was_interrupted=NULL WHERE id='unknown-state';
    UPDATE workspaces SET coordinating_creator_session_id='delegate' WHERE session_id='worker';
    INSERT INTO session_automations(id,session_id) VALUES ('job','scheduled')`);
  fs.unlinkSync(d.historyPath('scheduled'));
  writeHistory(home, 'incomplete', [{ type: 'session.start', data: { sessionId: 'incomplete' }, at: old },
    { type: 'assistant.turn_end', data: {}, at: old + 2000 }]);
  fs.appendFileSync(d.historyPath('stop'), JSON.stringify({ type: 'abort', timestamp: iso(old + 5000), data: { reason: 'user_initiated' } }) + '\n');
  fs.appendFileSync(d.historyPath('no-time'), '{"type":"system.notification"}\n');
  const result = await coordinatorPreview(d, P);
  assert.deepEqual(result.digest.map((r) => [r.sessionId, r.reason]), [['delegate', 'has-children']]);
  assert.deepEqual(Object.fromEntries(result.unknownActivity.map((r) => [r.sessionId, r.reason])), {
    stop: 'stopped', 'no-time': 'unverified-activity', 'unknown-state': 'unverified-state', unstable: 'unverified-activity',
  });
  assert.deepEqual(result.handoffUnverified.map((r) => [r.sessionId, r.cause]), [['incomplete', 'no-user-message'], ['scheduled', 'no-log-local-missing']]);
  assert.equal(result.counts.review, 0);
  assert.ok(frames.every((m) => ['delegate', 'unstable'].includes(m.session_id)));
});

test('preview reads only the bound CLI session, never the workspace or a prior alias as a substitute', async (t) => {
  const { coordinatorPreview } = await import('../src/retire-preview.mjs');
  const { home, db, d, child, frames } = previewFixture(t);
  child(CHILD);
  db.prepare('UPDATE workspaces SET id=? WHERE session_id=?').run(ORPHAN, CHILD);
  db.prepare('UPDATE workspace_repo_contexts SET workspace_id=? WHERE workspace_id=?').run(ORPHAN, `w-${CHILD}`);
  db.prepare('INSERT INTO workspace_session_aliases(workspace_id,session_id) VALUES (?,?)').run(ORPHAN, S);
  for (const decoy of [ORPHAN, S]) sessionHistory(home, decoy, `Succeeds: ${P}`, { turned: true });
  const pathOf = d.historyPath;
  const reads = [];
  d.historyPath = (id) => { reads.push(id); return pathOf(id); };
  const good = await coordinatorPreview(d, P);
  assert.deepEqual(good.digest.map((r) => [r.sessionId, r.workspaceId, r.status]), [[CHILD, ORPHAN, 'review']]);
  assert.deepEqual(good.handoffUnverified, []);
  fs.unlinkSync(pathOf(CHILD));
  const missing = await coordinatorPreview(d, P);
  assert.deepEqual(missing.handoffUnverified, [{ sessionId: CHILD, reason: 'handoff-unverified', cause: 'no-log-local-missing' }]);
  writeHistory(home, CHILD, [{ type: 'session.start', data: { sessionId: S } }, { type: 'user.message', data: { content: 'Private' } }]);
  const disputed = await coordinatorPreview(d, P);
  assert.deepEqual(disputed.handoffUnverified, [{ sessionId: CHILD, reason: 'handoff-unverified', cause: 'not-session-owned' }]);
  assert.ok(reads.includes(CHILD) && reads.every((id) => id === CHILD || id === P));
  assert.ok(frames.every((m) => m.session_id === CHILD));
});

test('only a stable archived predecessor with no log counts under archived', async (t) => {
  const { coordinatorPreview, renderCoordinatorPreview } = await import('../src/retire-preview.mjs');
  for (const mode of ['equal IDs', 'distinct IDs', 'session only', 'readable', 'damaged', 'wrong owner', 'read error', 'log returns',
    'restored', 'changed timestamp', 'rebound', 'invalid timestamp']) await t.test(mode, async (t) => {
    const { home, db, d, child, old } = previewFixture(t);
    child('ready');
    child(S, null);
    sessionHistory(home, S, `Succeeds: ${GONE}`, { turned: true });
    const workspace = mode === 'equal IDs' ? GONE : ORPHAN;
    const alias = mode === 'equal IDs' ? GONE : CHILD;
    const sessionOnly = mode === 'session only';
    db.prepare(`UPDATE sessions SET execution_location='local', archived_at=?, session_type='project',
      title='Private predecessor', updated_at=?, was_interrupted=0, is_running=0 WHERE id=?`).run(sessionOnly ? iso(old) : null, iso(old), GONE);
    db.prepare(`INSERT INTO workspaces(id,session_id,host_id,archived_at) VALUES (?,?,'local',?)`)
      .run(workspace, GONE, sessionOnly ? null : mode === 'invalid timestamp' ? 'unknown' : iso(old));
    db.prepare('INSERT INTO workspace_session_aliases(workspace_id,session_id) VALUES (?,?)').run(workspace, alias);
    if (mode !== 'equal IDs') for (const id of [workspace, alias]) sessionHistory(home, id, `Succeeds: ${P}`, { turned: true });
    if (mode === 'readable') sessionHistory(home, GONE, 'Earlier job.', { turned: true });
    if (mode === 'damaged') fs.writeFileSync(sessionHistory(home, GONE, null), 'Private broken log\n');
    if (mode === 'wrong owner') writeHistory(home, GONE, [{ type: 'session.start', data: { sessionId: alias } }]);
    const pathOf = d.historyPath, reads = [];
    d.historyPath = (id) => {
      reads.push(id);
      if (mode === 'read error' && id === GONE) throw new Error('Private read error');
      return pathOf(id);
    };
    d.checkLanded = async () => {
      if (mode === 'restored') db.prepare('UPDATE workspaces SET archived_at=NULL WHERE id=?').run(workspace);
      if (mode === 'changed timestamp') db.prepare('UPDATE workspaces SET archived_at=? WHERE id=?').run(iso(old + 1), workspace);
      if (mode === 'rebound') db.prepare('UPDATE workspaces SET session_id=? WHERE id=?').run(alias, workspace);
      if (mode === 'log returns') sessionHistory(home, GONE, 'Earlier job.', { turned: true });
      return { outcome: 'clean' };
    };
    const result = await coordinatorPreview(d, P);
    const cause = {
      'equal IDs': 'archived', 'distinct IDs': 'archived', 'session only': 'archived',
      damaged: 'parse-error', 'wrong owner': 'not-session-owned', 'read error': 'read-error',
    }[mode] ?? 'no-log-local-missing';
    const readable = mode === 'readable';
    assert.deepEqual(result.handoffUnverified, readable ? [] : [
      { sessionId: GONE, reason: 'handoff-unverified', cause },
    ]);
    assert.deepEqual(result.counts.handoffUnverifiedByCause, readable ? missingLogCounts : { ...missingLogCounts, [cause]: 1 });
    assert.deepEqual(result.handoffDependents, readable || cause === 'archived' ? [] : [{ sessionId: S, reason: 'handoff-unverified' }]);
    assert.equal(result.counts.handoffDependentsReleased, cause === 'archived' ? 1 : 0);
    assert.deepEqual(result.digest.map((r) => [r.sessionId, r.status]), [['ready', 'review']]);
    const text = renderCoordinatorPreview(result);
    assert.equal(text.includes(`${GONE} — handoff-unverified (${cause})`), !readable);
    assert.doesNotMatch(text + JSON.stringify(result), /Private|events\.jsonl/);
    assert.ok(reads.includes(GONE) && reads.every((id) => [P, GONE, S, 'ready'].includes(id)));
  });
});

test('preview follows fresh local claims through aliases and archived intermediaries despite negative caches', async (t) => {
  const { coordinatorPreview } = await import('../src/retire-preview.mjs');
  for (const mode of ['negative cache', 'uppercase', 'archived', 'unreadable intermediary', 'remote intermediary', 'child alias']) await t.test(mode, async (t) => {
    const { home, db, d, child, frames } = previewFixture(t);
    child(CHILD);
    child(S, null);
    let predecessor = P;
    if (mode === 'negative cache') writeJson(statePath(d, 'successions'), { sessions: { [S]: { predecessor: null, offset: 100 } } });
    if (mode === 'uppercase') {
      db.prepare('UPDATE sessions SET id=? WHERE id=?').run(P.toUpperCase(), P);
      db.prepare('UPDATE workspaces SET session_id=? WHERE session_id=?').run(P.toUpperCase(), P);
      db.prepare('UPDATE workspaces SET coordinating_creator_session_id=? WHERE session_id=?').run(P.toUpperCase(), CHILD);
    }
    if (mode === 'child alias') {
      predecessor = ORPHAN;
      db.prepare('INSERT INTO workspace_session_aliases(session_id,workspace_id) VALUES (?,?)').run(ORPHAN.toUpperCase(), `w-${CHILD}`);
    }
    if (mode === 'archived' || mode.endsWith('intermediary')) {
      predecessor = GONE;
      db.prepare('UPDATE sessions SET execution_location=? WHERE id=?').run(mode === 'remote intermediary' ? 'cloud' : 'local', GONE);
      if (mode !== 'unreadable intermediary') sessionHistory(home, GONE, `Succeeds: ${P}`, { turned: true });
    }
    sessionHistory(home, S, `Succeeds: ${predecessor}`, { turned: true });
    const read = d.historyPath;
    let remoteReads = 0;
    d.historyPath = (id) => { if (mode === 'remote intermediary' && id === GONE) remoteReads++; return read(id); };
    if (mode === 'child alias') {
      const result = await coordinatorPreview(d, P);
      assert.equal(result.digest[0].reason, 'handoff-linked');
      assert.equal(result.counts.review, 0);
    } else if (mode === 'unreadable intermediary') {
      const result = await coordinatorPreview(d, P);
      assert.deepEqual(result.handoffUnverified, [{ sessionId: GONE, reason: 'handoff-unverified', cause: 'archived' }]);
      assert.deepEqual(result.handoffDependents, []);
      assert.equal(result.counts.handoffDependentsReleased, 1);
      assert.deepEqual(result.digest.map((r) => [r.sessionId, r.status]), [[CHILD, 'review']]);
    } else {
      await assert.rejects(coordinatorPreview(d, P), /coordinator/);
      assert.deepEqual(frames, []);
    }
    assert.equal(remoteReads, 0);
  });
});

test('preview holds an unreadable predecessor through alias claims and descendants, never up through a sibling', async (t) => {
  const { coordinatorPreview, renderCoordinatorPreview } = await import('../src/retire-preview.mjs');
  const { db, d, child, frames } = previewFixture(t);
  child(CHILD);
  child(S);
  child('worker', ORPHAN.toUpperCase());
  child('nested', 'worker');
  child('healthy');
  child('independent', null);
  db.prepare("UPDATE sessions SET execution_location='local' WHERE id=?").run(GONE);
  db.prepare('INSERT INTO workspace_session_aliases(session_id,workspace_id) VALUES (?,?)').run(ORPHAN.toUpperCase(), `w-${S}`);
  db.prepare("UPDATE sessions SET title='Private details' WHERE id IN (?,?)").run(CHILD, S);
  writeJson(statePath(d, 'lineage'), { sessions: { [ORPHAN]: { predecessor: GONE }, [CHILD]: { predecessor: S } } });
  const preview = await coordinatorPreview(d, P);
  assert.deepEqual(preview.handoffUnverified, [{ sessionId: GONE, reason: 'handoff-unverified', cause: 'archived' }]);
  assert.deepEqual(preview.counts.handoffUnverifiedByCause, { ...missingLogCounts, archived: 1 });
  assert.deepEqual(preview.handoffDependents, [S, CHILD, 'nested', 'worker'].sort().map((sessionId) => ({ sessionId, reason: 'handoff-unverified' })));
  assert.deepEqual(preview.digest.map((r) => [r.sessionId, r.status]), [['healthy', 'review']]);
  assert.deepEqual(preview.noCoordinator.map((r) => r.sessionId), ['independent']);
  assert.deepEqual([preview.counts.direct, preview.counts.directHeld, preview.counts.unverifiedOwnership], [3, 2, 0]);
  assert.ok(frames.every((m) => m.session_id === 'healthy'));
  assert.doesNotMatch(JSON.stringify(preview) + renderCoordinatorPreview(preview), /Private details/);
});

test('preview keeps the workspace and aliases of an unreadable archived predecessor from either snapshot', async (t) => {
  const { coordinatorPreview, renderCoordinatorPreview } = await import('../src/retire-preview.mjs');
  for (const mode of ['first alias', 'final alias', 'first workspace', 'final workspace', 'shared alias', 'ambiguous']) await t.test(mode, async (t) => {
    const { home, db, d, child, frames } = previewFixture(t);
    child(CHILD);
    child(S, null);
    sessionHistory(home, S, `Succeeds: ${GONE}`, { turned: true });
    db.prepare("UPDATE sessions SET execution_location='local' WHERE id=?").run(GONE);
    db.prepare("UPDATE sessions SET title='Private child' WHERE id=?").run(CHILD);
    const attach = () => {
      db.prepare("INSERT INTO workspaces(id,session_id,host_id,archived_at) VALUES ('past',?,'local',?)").run(GONE, iso(NOW));
      db.prepare("INSERT INTO workspace_session_aliases(workspace_id,session_id) VALUES ('past',?)")
        .run(mode === 'shared alias' ? CHILD.toUpperCase() : ORPHAN.toUpperCase());
    };
    if (mode === 'shared alias') child('healthy');
    else db.prepare('UPDATE workspaces SET coordinating_creator_session_id=? WHERE session_id=?')
      .run(mode.endsWith('workspace') ? 'PAST' : ORPHAN, P);
    if (!mode.startsWith('final')) attach();
    if (mode === 'ambiguous') {
      db.prepare("INSERT INTO workspaces(id,session_id,archived_at) VALUES ('other',?,?)").run(GONE.toUpperCase(), iso(NOW));
      await assert.rejects(coordinatorPreview(d, P), /ambiguous coordinator predecessor/);
      assert.deepEqual(frames, []);
      return;
    }
    const sql = d.sql;
    let queries = 0;
    d.sql = async (q) => {
      if (q.includes('SELECT s.id, s.execution_location, w.host_id') && ++queries === 2) {
        if (mode.startsWith('final')) attach();
        if (mode.startsWith('first')) db.exec("DELETE FROM workspace_session_aliases; DELETE FROM workspaces WHERE id='past'");
      }
      return sql(q);
    };
    const result = await coordinatorPreview(d, P);
    assert.equal(queries, 2);
    const cause = mode === 'shared alias' ? 'archived' : 'no-log-local-missing';
    assert.deepEqual(result.handoffUnverified, [{ sessionId: GONE, reason: 'handoff-unverified', cause }]);
    assert.deepEqual(result.handoffDependents.map((r) => r.sessionId), mode === 'shared alias' ? [S, CHILD] : [P, S, CHILD]);
    assert.equal(result.counts.directHeld, 1);
    assert.deepEqual(result.heldChildren, [{ sessionId: CHILD, reason: mode === 'shared alias' ? 'conflicting-claim' : 'unverified-parent' }]);
    assert.deepEqual(result.digest.map((r) => [r.sessionId, r.status]), mode === 'shared alias' ? [['healthy', 'review']] : []);
    assert.deepEqual(result.unknownActivity, []);
    assert.doesNotMatch(JSON.stringify(result) + renderCoordinatorPreview(result), /Private child/);
    if (!mode.startsWith('final')) assert.ok(frames.every((m) => m.session_id === 'healthy'));
  });
});

test('preview verifies a successor’s own children, keeping the archived predecessor and independent failures held', async (t) => {
  const { coordinatorPreview, renderCoordinatorPreview } = await import('../src/retire-preview.mjs');
  const { db, d, child, frames } = previewFixture(t);
  child(CHILD);
  child('nested', CHILD);
  child('healthy');
  child('failing');
  child('dependent', 'failing');
  child('unrelated', S);
  child('independent', null);
  fs.unlinkSync(d.historyPath('failing'));
  db.prepare("UPDATE sessions SET execution_location='local' WHERE id=?").run(GONE);
  writeJson(statePath(d, 'successions'), { sessions: { [P]: { predecessor: GONE } } });
  const preview = await coordinatorPreview(d, P);
  assert.deepEqual(preview.handoffUnverified.map((r) => [r.sessionId, r.cause]), [[GONE, 'archived'], ['failing', 'no-log-local-missing']]);
  assert.deepEqual(preview.handoffDependents.map((r) => r.sessionId), ['dependent']);
  assert.equal(preview.counts.handoffDependentsReleased, 4);
  assert.equal(preview.counts.directHeld, 1);
  assert.deepEqual(preview.noCoordinator.map((r) => r.sessionId), ['independent']);
  assert.deepEqual(preview.digest.map((r) => [r.sessionId, r.status, r.reason]).sort(), [
    [CHILD, 'protected', 'has-children'], ['healthy', 'review', 'idle'],
  ]);
  assert.deepEqual(preview.unknownActivity, []);
  assert.ok(frames.length > 0 && frames.every((m) => [CHILD, 'healthy'].includes(m.session_id)));
  assert.match(renderCoordinatorPreview(preview), /4 dependent holds released/);
  frames.length = 0;
  fs.unlinkSync(d.historyPath(P));
  const missing = await coordinatorPreview(d, P);
  assert.deepEqual(missing.handoffUnverified.map((r) => r.sessionId), [P, GONE, 'failing']);
  assert.deepEqual(missing.handoffDependents.map((r) => r.sessionId), [CHILD, 'dependent', 'healthy', 'nested']);
  assert.equal(missing.counts.handoffDependentsReleased, 0);
  assert.deepEqual(missing.heldChildren, [
    { sessionId: CHILD, reason: 'unverified-parent' },
    { sessionId: 'failing', reason: 'no-log-local-missing' },
    { sessionId: 'healthy', reason: 'unverified-parent' },
  ]);
  assert.equal(renderCoordinatorPreview(missing).split(P).length, 2);
  child(S, null);
  fs.unlinkSync(d.historyPath(S));
  writeJson(statePath(d, 'lineage'), { sessions: { [S]: { predecessor: P } } });
  await assert.rejects(coordinatorPreview(d, P), /unique current local coordinator/);
  assert.deepEqual(frames, []);
});

test('an archived hand-off is not permission to inspect another owner’s children or skip normal protections', async (t) => {
  const { coordinatorPreview } = await import('../src/retire-preview.mjs');
  const { db, home, d, child, old, frames } = previewFixture(t);
  db.prepare("UPDATE sessions SET execution_location='local' WHERE id=?").run(GONE);
  sessionHistory(home, P, `Succeeds: ${GONE}`, { turned: true, at: old });
  for (const id of ['ready', 'busy', 'scheduled', 'dirty', 'cloud', 'blocked', 'disputed']) child(id);
  child('prior-child', GONE);
  child('structural', null);
  child('unrelated', S);
  db.prepare("UPDATE workspaces SET creator_session_id=? WHERE session_id='structural'").run(P);
  db.prepare("UPDATE workspaces SET creator_session_id=? WHERE session_id='disputed'").run(S);
  db.exec(`UPDATE sessions SET is_running=1 WHERE id='busy';
    UPDATE sessions SET execution_location='cloud' WHERE id='cloud';
    INSERT INTO session_automations(id,session_id) VALUES ('schedule','scheduled')`);
  writeHistory(home, 'blocked', [{ type: 'session.start', data: { sessionId: 'unknown' }, at: old }]);
  const checked = [];
  d.checkLanded = async (row) => {
    checked.push(row.id);
    return { outcome: row.id === 'dirty' ? 'hold' : 'clean' };
  };
  const result = await coordinatorPreview(d, P);
  assert.deepEqual(result.digest.map((r) => [r.sessionId, r.reason]).sort(),
    [['dirty', 'unlanded'], ['ready', 'idle'], ['scheduled', 'automation']]);
  assert.deepEqual(checked.sort(), ['dirty', 'ready']);
  assert.equal(result.counts.recentOrRunning, 1);
  assert.deepEqual(result.handoffUnverified.map((r) => [r.sessionId, r.cause]), [['blocked', 'not-session-owned'], [GONE, 'archived']]);
  assert.deepEqual(result.handoffDependents.map((r) => r.sessionId), ['cloud', 'disputed', 'prior-child', 'structural']);
  assert.equal(result.counts.handoffDependentsReleased, 5);
  assert.deepEqual(result.heldChildren, [
    { sessionId: 'blocked', reason: 'not-session-owned' },
    { sessionId: 'cloud', reason: 'remote-log-unchecked' },
  ]);
  assert.ok(frames.every((m) => ['ready', 'dirty', 'scheduled'].includes(m.session_id)));
});

test('preview explains six direct holds once, in ID order, without revealing titles or changing sibling checks', async (t) => {
  const { coordinatorPreview, renderCoordinatorPreview } = await import('../src/retire-preview.mjs');
  const { db, d, child, home, old, frames } = previewFixture(t);
  const ids = ['z-missing', 'f-wrong', 'e-start', 'c-damaged', 'b-prior', 'a-conflict'];
  for (const id of ids) child(id);
  child('ready');
  child('earlier', null);
  child('separate', null);
  db.exec("UPDATE sessions SET title='Private child' WHERE id <> 'ready'");
  fs.unlinkSync(d.historyPath('z-missing'));
  fs.unlinkSync(d.historyPath('earlier'));
  writeHistory(home, 'f-wrong', [{ type: 'session.start', data: { sessionId: S }, at: old }]);
  sessionHistory(home, 'e-start', null, { at: old });
  fs.writeFileSync(d.historyPath('c-damaged'), 'Private malformed content\n');
  db.prepare("UPDATE sessions SET execution_location='local' WHERE id=?").run(GONE);
  sessionHistory(home, 'a-conflict', `Succeeds: ${GONE}`, { turned: true, at: old });
  sessionHistory(home, 'separate', `Succeeds: ${GONE}`, { turned: true, at: old });
  writeJson(statePath(d, 'lineage'), { sessions: {
    'b-prior': { predecessor: 'earlier' }, 'z-missing': { predecessor: 'earlier' },
  } });
  const result = await coordinatorPreview(d, P);
  const expected = [
    ['a-conflict', 'conflicting-claim'], ['b-prior', 'unverified-predecessor'], ['c-damaged', 'parse-error'],
    ['e-start', 'no-user-message'], ['f-wrong', 'not-session-owned'], ['z-missing', 'no-log-local-missing'],
  ];
  assert.deepEqual(result.heldChildren, expected.map(([sessionId, reason]) => ({ sessionId, reason })));
  assert.equal(result.counts.directHeld, 6);
  assert.equal(result.counts.direct, 7);
  assert.equal(result.counts.handoffUnverified, 6);
  assert.equal(result.counts.handoffDependents, 3);
  assert.deepEqual(result.digest.map((r) => [r.sessionId, r.status]), [['ready', 'review']]);
  assert.ok(frames.length && frames.every((m) => m.session_id === 'ready'));
  const text = renderCoordinatorPreview(result);
  assert.ok(text.includes(expected.map(([id, why]) => `${id} — ${why}`).join('\n')));
  for (const id of ids) assert.equal(text.split(id).length, 2);
  assert.doesNotMatch(text + JSON.stringify(result), /Private|events\.jsonl|SyntaxError/);
});

test('held child explanations follow retained failures rather than nearby released archives', async (t) => {
  const { coordinatorPreview } = await import('../src/retire-preview.mjs');
  const { db, d, child, home } = previewFixture(t);
  for (const id of ['before', 'indirect', 'unknown', 'competing', 'pending']) child(id);
  for (const id of ['later', 'prior', 'middle']) child(id, null);
  for (const id of ['later', 'prior']) fs.unlinkSync(d.historyPath(id));
  db.exec("UPDATE sessions SET execution_location=NULL WHERE id='unknown'");
  db.prepare("UPDATE sessions SET execution_location='local' WHERE id=?").run(GONE);
  db.prepare("INSERT INTO sessions(id,execution_location,archived_at) VALUES (?,'local',?)").run(ORPHAN, iso(NOW));
  db.prepare("INSERT INTO workspaces(id,session_id,archived_at) VALUES ('past','other',?)").run(iso(NOW));
  db.exec("INSERT INTO workspace_session_aliases(workspace_id,session_id) VALUES ('past','COMPETING')");
  sessionHistory(home, P, `Succeeds: ${GONE}`, { turned: true });
  writeJson(statePath(d, 'successions'), { sessions: {
    later: { predecessor: 'before' }, middle: { predecessor: 'prior' }, indirect: { predecessor: 'middle' },
    competing: { predecessor: 'prior' }, pending: { predecessor: ORPHAN, pending: true },
  } });
  const result = await coordinatorPreview(d, P);
  assert.deepEqual(result.heldChildren.map((r) => [r.sessionId, r.reason]), [
    ['before', 'unverified-successor'], ['competing', 'unverified-predecessor'], ['indirect', 'unverified-dependency'],
    ['pending', 'unresolved-archive-dependency'], ['unknown', 'location-unverified'],
  ]);
  assert.equal(result.counts.directHeld, result.heldChildren.length);
  assert.deepEqual(result.counts.handoffLogsUnchecked, { remoteCloud: 0, unverifiedLocation: 1 });
});

test('a direct hold requires unchanged ownership in both snapshots', async (t) => {
  const { coordinatorPreview } = await import('../src/retire-preview.mjs');
  const { db, d, child } = previewFixture(t);
  child('moved');
  child('incoming', S);
  child('checked');
  for (const id of ['moved', 'incoming']) fs.unlinkSync(d.historyPath(id));
  d.checkLanded = async () => {
    db.prepare("UPDATE workspaces SET coordinating_creator_session_id=? WHERE session_id='moved'").run(S);
    db.prepare("UPDATE workspaces SET coordinating_creator_session_id=? WHERE session_id='incoming'").run(P);
    return { outcome: 'clean' };
  };
  const result = await coordinatorPreview(d, P);
  assert.deepEqual(result.heldChildren, []);
  assert.equal(result.counts.directHeld, 0);
  assert.equal(result.counts.unverifiedOwnership, 2);
  assert.equal(result.counts.handoffUnverified, 2);
  assert.deepEqual(result.digest.map((r) => r.sessionId), ['checked']);
});

test('a disputed child does not spread its archive-only hold to a separately verified sibling', async (t) => {
  const { coordinatorPreview } = await import('../src/retire-preview.mjs');
  const { db, home, d, child, frames } = previewFixture(t);
  db.prepare("UPDATE sessions SET execution_location='local' WHERE id=?").run(GONE);
  sessionHistory(home, P, `Succeeds: ${GONE}`, { turned: true });
  child('ready');
  child('conflict');
  child('other', null);
  db.exec("INSERT INTO workspace_session_aliases(workspace_id,session_id) VALUES ('w-other','CONFLICT')");
  const result = await coordinatorPreview(d, P);
  assert.deepEqual(result.handoffDependents.map((r) => r.sessionId), ['conflict', 'other']);
  assert.equal(result.counts.handoffDependentsReleased, 2);
  assert.deepEqual(result.digest.map((r) => r.sessionId), ['ready']);
  assert.ok(frames.every((m) => m.session_id === 'ready'));
});

test('an archived predecessor never erases another failure reaching the same successor', async (t) => {
  const { coordinatorPreview } = await import('../src/retire-preview.mjs');
  for (const mode of ['local missing', 'not owned', 'malformed', 'overlap', 'rival', 'remote successor', 'alias conflict',
    'archived alias rival', 'quoted claim', 'malformed claim', 'pending claim', 'shared parent', 'independent parent']) await t.test(mode, async (t) => {
    const { db, d, home, child, frames } = previewFixture(t);
    child('work');
    db.prepare("UPDATE sessions SET execution_location='local' WHERE id=?").run(GONE);
    sessionHistory(home, P, `Succeeds: ${GONE}`, { turned: true });
    if (mode === 'local missing') db.prepare("UPDATE sessions SET archived_at=NULL, session_type='general_chat' WHERE id=?").run(GONE);
    if (mode === 'not owned') writeHistory(home, GONE, [{ type: 'session.start', data: { sessionId: S } }]);
    if (mode === 'malformed') fs.writeFileSync(sessionHistory(home, GONE, null), '{bad\n');
    if (mode === 'quoted claim') sessionHistory(home, P, `For example:\n> Succeeds: ${GONE}`);
    if (mode === 'malformed claim') sessionHistory(home, P, `Succeeds: ${GONE}\nSucceeds: invalid`);
    if (mode === 'pending claim') {
      sessionHistory(home, P, 'New work.');
      writeJson(statePath(d, 'successions'), { sessions: { [P]: { predecessor: GONE, pending: true } } });
    }
    if (mode === 'shared parent') db.prepare('UPDATE workspaces SET coordinating_creator_session_id=? WHERE session_id=?').run(GONE, P);
    if (mode === 'independent parent') {
      child(S, null);
      fs.unlinkSync(d.historyPath(S));
      db.prepare('UPDATE workspaces SET coordinating_creator_session_id=? WHERE session_id=?').run(S, P);
    }
    if (mode === 'alias conflict') {
      child(S, null);
      db.prepare('INSERT INTO workspace_session_aliases(workspace_id,session_id) VALUES (?,?)').run(`w-${P}`, ORPHAN);
      writeJson(statePath(d, 'lineage'), { sessions: { [ORPHAN]: { predecessor: S } } });
    }
    if (mode === 'archived alias rival') {
      child(S, null);
      db.prepare("INSERT INTO workspaces(id,session_id,archived_at) VALUES ('past',?,?)").run(GONE, iso(NOW));
      db.prepare("INSERT INTO workspace_session_aliases(workspace_id,session_id) VALUES ('past',?)").run(ORPHAN);
      writeJson(statePath(d, 'lineage'), { sessions: { [S]: { predecessor: ORPHAN } } });
    }
    if (mode === 'overlap') {
      child(S, null);
      fs.unlinkSync(d.historyPath(S));
      writeJson(statePath(d, 'lineage'), { sessions: { [GONE]: { predecessor: S } } });
    }
    if (mode === 'rival' || mode === 'remote successor') {
      child(S, null);
      if (mode === 'remote successor') db.prepare("UPDATE sessions SET execution_location='cloud' WHERE id=?").run(S);
      writeJson(statePath(d, 'successions'), { sessions: { [S]: { predecessor: GONE } } });
    }
    const result = await coordinatorPreview(d, P);
    assert.equal(result.counts.handoffDependentsReleased, 0);
    assert.ok(result.handoffDependents.some((r) => r.sessionId === 'work'));
    assert.deepEqual(result.digest, []);
    assert.deepEqual(result.unknownActivity, []);
    assert.deepEqual(frames, []);
  });
});

test('a separately verified succession never bypasses a held parent', async (t) => {
  const { coordinatorPreview, renderCoordinatorPreview } = await import('../src/retire-preview.mjs');
  const { db, d, home, child, frames, old } = previewFixture(t);
  child(S, null);
  child(CHILD);
  child('grandchild', CHILD);
  db.prepare("UPDATE sessions SET execution_location='local' WHERE id=?").run(GONE);
  db.prepare("INSERT INTO sessions(id,execution_location,archived_at) VALUES (?,'local',?)").run(ORPHAN, iso(old));
  db.prepare('UPDATE workspaces SET creator_session_id=? WHERE session_id=?').run(S, P);
  db.prepare("UPDATE sessions SET title='Private dependent' WHERE id=?").run(CHILD);
  sessionHistory(home, S, `Succeeds: ${GONE}`, { turned: true, at: old });
  sessionHistory(home, CHILD, `Succeeds: ${ORPHAN}`, { turned: true, at: old });
  const result = await coordinatorPreview(d, P);
  assert.deepEqual(result.handoffDependents.map((r) => r.sessionId), [P, CHILD, 'grandchild']);
  assert.equal(result.counts.handoffDependentsReleased, 1);
  assert.equal(result.counts.directHeld, 1);
  assert.deepEqual(result.digest, []);
  assert.deepEqual(result.unknownActivity, []);
  assert.deepEqual(frames, []);
  assert.doesNotMatch(JSON.stringify(result) + renderCoordinatorPreview(result), /Private dependent/);
});

test('an unreachable archived workspace can still dispute the verified predecessor’s identities', async (t) => {
  const { coordinatorPreview, renderCoordinatorPreview } = await import('../src/retire-preview.mjs');
  for (const mode of ['alias', 'workspace', 'session']) await t.test(mode, async (t) => {
    const { db, home, d, child, frames, old } = previewFixture(t);
    child('first');
    child('second');
    db.exec("UPDATE sessions SET title='Private dependent' WHERE id IN ('first','second')");
    db.prepare("UPDATE sessions SET execution_location='local' WHERE id=?").run(GONE);
    db.prepare("INSERT INTO sessions(id,execution_location,archived_at) VALUES (?,'local',?)").run(S, iso(old));
    db.prepare("INSERT INTO workspaces(id,session_id,archived_at) VALUES ('old',?,?), ('other',?,?)").run(GONE, iso(old), S, iso(old));
    const name = mode === 'alias' ? ORPHAN : mode === 'session' ? S : 'other';
    db.prepare("INSERT INTO workspace_session_aliases(workspace_id,session_id) VALUES ('old',?)").run(name.toUpperCase());
    if (mode === 'alias') db.prepare("INSERT INTO workspace_session_aliases(workspace_id,session_id) VALUES ('other',?)").run(name);
    sessionHistory(home, P, `Succeeds: ${GONE}`, { turned: true });
    const result = await coordinatorPreview(d, P);
    assert.equal(result.counts.handoffDependentsReleased, 0);
    assert.equal(result.counts.directHeld, 2);
    assert.deepEqual(result.handoffDependents.map((r) => r.sessionId), [P, 'first', 'second']);
    assert.deepEqual(frames, []);
    assert.doesNotMatch(JSON.stringify(result) + renderCoordinatorPreview(result), /Private dependent/);
  });
});

test('archive relief checks successor and child names against unrelated archived bindings', async (t) => {
  const { coordinatorPreview, renderCoordinatorPreview } = await import('../src/retire-preview.mjs');
  for (const mode of ['owner', 'child', 'workspace', 'alias', 'archived session', 'during checkout', 'during probe', 'unrelated']) await t.test(mode, async (t) => {
    const { db, home, d, child, frames, old } = previewFixture(t, (m) => {
      if (mode === 'during probe' && m.session_id === CHILD && m.type === 'probe_session_liveness') compete();
    });
    child('ready');
    child(CHILD);
    db.prepare("UPDATE sessions SET execution_location='local' WHERE id=?").run(GONE);
    db.prepare("UPDATE sessions SET title='Private child' WHERE id=?").run(CHILD);
    db.prepare("INSERT INTO workspaces(id,session_id,archived_at) VALUES ('other','old-one',?), ('another','old-two',?)").run(iso(old), iso(old));
    sessionHistory(home, P, `Succeeds: ${GONE}`, { turned: true });
    const target = mode === 'owner' ? P : mode === 'workspace' ? `w-${CHILD}` : ['alias', 'unrelated'].includes(mode) ? S : CHILD;
    if (mode === 'alias') db.prepare('INSERT INTO workspace_session_aliases(workspace_id,session_id) VALUES (?,?)').run(`w-${CHILD}`, S);
    const compete = () => {
      db.prepare("INSERT INTO workspace_session_aliases(workspace_id,session_id) VALUES ('other',?)").run(target.toUpperCase());
      if (mode !== 'alias') db.prepare("INSERT INTO workspace_session_aliases(workspace_id,session_id) VALUES ('another',?)").run(target);
    };
    if (mode === 'archived session') db.prepare('INSERT INTO sessions(id,archived_at) VALUES (?,?)').run(`W-${CHILD.toUpperCase()}`, iso(old));
    else if (!mode.startsWith('during')) compete();
    const checkouts = [];
    d.checkLanded = async (row) => {
      checkouts.push(row.id);
      if (mode === 'during checkout' && row.id === 'ready') compete();
      return { outcome: 'clean' };
    };
    const result = await coordinatorPreview(d, P);
    const visible = mode === 'owner' ? [] : mode === 'unrelated' ? [CHILD, 'ready'] : ['ready'];
    assert.deepEqual(result.digest.map((r) => r.sessionId).sort(), visible);
    assert.equal(result.counts.handoffDependentsReleased, mode === 'owner' ? 0 : mode === 'unrelated' ? 3 : 2);
    if (mode === 'unrelated' || mode.startsWith('during')) assert.deepEqual(result.heldChildren, []);
    else if (mode !== 'owner') assert.deepEqual(result.heldChildren, [{ sessionId: CHILD, reason: 'conflicting-claim' }]);
    assert.deepEqual(result.handoffDependents.map((r) => r.sessionId), mode === 'owner' ? [P, CHILD, 'ready'] : mode === 'unrelated' ? [] : [CHILD]);
    assert.deepEqual(checkouts.sort(), visible);
    if (mode !== 'during probe') assert.ok(frames.every((m) => visible.includes(m.session_id)));
    if (mode !== 'unrelated') assert.doesNotMatch(JSON.stringify(result) + renderCoordinatorPreview(result), /Private child/);
  });
});

test('provisional archive relief is checked again after a change in ownership, host or archive evidence', async (t) => {
  const { coordinatorPreview, renderCoordinatorPreview } = await import('../src/retire-preview.mjs');
  for (const mode of ['restored', 'rebound', 'timestamp', 'claim lost', 'cached claim lost', 'alias', 'owner', 'host']) await t.test(mode, async (t) => {
    const { db, home, d, child, frames, old } = previewFixture(t);
    child('first');
    child('second');
    db.exec("UPDATE sessions SET title='Hidden result' WHERE id='second'");
    db.prepare("UPDATE sessions SET execution_location='local',archived_at=NULL WHERE id=?").run(GONE);
    db.prepare("INSERT INTO workspaces(id,session_id,archived_at) VALUES ('past',?,?)").run(GONE, iso(old));
    sessionHistory(home, P, `Succeeds: ${GONE}`, { turned: true });
    if (mode === 'cached claim lost') writeJson(statePath(d, 'successions'), { sessions: { [P]: { predecessor: GONE } } });
    let changed = false;
    d.checkLanded = async (row) => {
      if (row.id === 'first') {
        changed = true;
        if (mode === 'restored') db.exec("UPDATE workspaces SET archived_at=NULL WHERE id='past'");
        if (mode === 'rebound') db.exec("UPDATE workspaces SET session_id='other' WHERE id='past'");
        if (mode === 'timestamp') db.prepare("UPDATE workspaces SET archived_at=? WHERE id='past'").run(iso(NOW));
        if (mode.endsWith('claim lost')) sessionHistory(home, P, 'Different job.', { turned: true });
        if (mode === 'alias') db.exec("INSERT INTO workspace_session_aliases(workspace_id,session_id) VALUES ('past','SECOND')");
        if (mode === 'owner') db.prepare("UPDATE workspaces SET coordinating_creator_session_id=? WHERE session_id='second'").run(S);
        if (mode === 'host') db.exec("UPDATE sessions SET execution_location='cloud' WHERE id='second'");
      }
      return { outcome: 'clean' };
    };
    const result = await coordinatorPreview(d, P);
    assert.ok(changed);
    assert.doesNotMatch(JSON.stringify(result) + renderCoordinatorPreview(result), /Hidden result/);
    if (mode === 'alias') assert.equal(result.handoffUnverified[0].cause, 'archived');
    if (mode === 'host' || mode === 'owner') {
      assert.ok(frames.every((m) => m.session_id === 'first'));
      assert.equal(result.counts.handoffDependentsReleased, 2);
      assert.deepEqual(result.heldChildren, []);
    } else {
      assert.equal(result.counts.handoffDependentsReleased, 0);
      assert.deepEqual(result.digest, []);
    }
  });
});

test('preview separates confirmed missing local logs from remote and unknown logs it never checked', async (t) => {
  const { coordinatorPreview, renderCoordinatorPreview } = await import('../src/retire-preview.mjs');
  const { db, d, child, frames } = previewFixture(t);
  for (const id of ['missing', 'cloud', 'remote', 'unknown', 'busy-cloud']) child(id, null);
  db.exec(`UPDATE sessions SET execution_location='cloud' WHERE id IN ('cloud','busy-cloud');
    UPDATE sessions SET execution_location='{"kind":"remote","host_id":"example"}' WHERE id='remote';
    UPDATE sessions SET execution_location=NULL WHERE id='unknown';
    UPDATE sessions SET is_running=1 WHERE id='busy-cloud'`);
  fs.unlinkSync(d.historyPath('missing'));
  const attempts = [];
  for (const name of ['historyPath', 'historySize', 'history']) {
    const read = d[name];
    d[name] = (id) => { if (id !== 'missing' && id !== P) attempts.push(id); return read(id); };
  }
  const result = await coordinatorPreview(d, P);
  assert.deepEqual(result.counts.handoffUnverifiedByCause, { 'no-log-local-missing': 1, 'no-log-remote-cloud': 0 });
  assert.deepEqual(result.counts.handoffLogsUnchecked, { remoteCloud: 3, unverifiedLocation: 1 });
  assert.deepEqual(result.handoffUnverified, [{ sessionId: 'missing', reason: 'handoff-unverified', cause: 'no-log-local-missing' }]);
  assert.equal(result.counts.remote, 2);
  assert.ok([...result.remote, ...result.unverifiedLocation].every((r) => r.checks.handoff === 'unchecked'));
  assert.match(renderCoordinatorPreview(result), /3 remote\/cloud logs unchecked/);
  assert.deepEqual(attempts, []);
  assert.deepEqual(frames, []);
});

test('preview keeps either snapshot’s kickoff failure private, including size and mid-stream read errors', async (t) => {
  const { coordinatorPreview, renderCoordinatorPreview } = await import('../src/retire-preview.mjs');
  for (const mode of ['size', 'second chunk', 'final']) await t.test(mode, async (t) => {
    const { db, d, child, frames } = previewFixture(t);
    child('broken');
    child('healthy');
    db.exec("UPDATE sessions SET title='Private title' WHERE id='broken'");
    const file = d.historyPath('broken');
    const restore = fs.readFileSync(file);
    let failed = false;
    if (mode === 'final') fs.appendFileSync(file, '{"type":');
    if (mode === 'size') {
      const stat = fs.lstatSync;
      t.mock.method(fs, 'lstatSync', (path, ...args) => {
        if (!failed && path === file) { failed = true; throw new Error('Private size and callback'); }
        return stat(path, ...args);
      });
    }
    if (mode === 'second chunk') {
      sessionHistory(d.copilotHome, 'broken', 'Private message'.repeat(6000), { turned: true });
      const inode = fs.statSync(file).ino;
      const read = fs.readSync;
      t.mock.method(fs, 'readSync', (...args) => {
        if (!failed && args[4] > 0 && fs.fstatSync(args[0]).ino === inode) { failed = true; throw new Error('Private path and callback'); }
        return read(...args);
      });
    }
    d.checkLanded = async () => {
      fs.writeFileSync(file, mode === 'final' ? 'Private invalid kickoff\n' : restore);
      return { outcome: 'clean' };
    };
    const preview = await coordinatorPreview(d, P);
    if (mode !== 'final') assert.ok(failed);
    const cause = mode === 'final' ? 'parse-error' : 'read-error';
    assert.deepEqual(preview.handoffUnverified, [{ sessionId: 'broken', reason: 'handoff-unverified', cause }]);
    assert.deepEqual(preview.heldChildren, [{ sessionId: 'broken', reason: cause }]);
    assert.deepEqual(preview.counts.handoffUnverifiedByCause, { ...missingLogCounts, [cause]: 1 });
    assert.deepEqual(preview.handoffDependents, []);
    assert.deepEqual(preview.digest.map((r) => r.sessionId), ['healthy']);
    assert.deepEqual(preview.unknownActivity, []);
    assert.doesNotMatch(JSON.stringify(preview) + renderCoordinatorPreview(preview), /Private|events\.jsonl|callback/);
    assert.ok(frames.every((m) => m.session_id === 'healthy'));
  });
});

const historyEvent = (type, data, extra = {}) => JSON.stringify({ type, data, timestamp: iso(NOW), ...extra }) + '\n';

test('preview counts the first failed read once, distinguishes missing from lost logs, and excludes dependents', async (t) => {
  const { coordinatorPreview, renderCoordinatorPreview } = await import('../src/retire-preview.mjs');
  const { db, d, child } = previewFixture(t);
  for (const id of ['absent', 'empty', 'nested', 'orphan', 'lost', 'removed', 'callback', 'partial', 'oversized']) child(id);
  child('dependent', 'absent');
  child('healthy');
  db.exec("UPDATE sessions SET title='Private title' WHERE id <> 'healthy'");
  fs.unlinkSync(d.historyPath('absent'));
  fs.writeFileSync(d.historyPath('empty'), '');
  fs.writeFileSync(d.historyPath('nested'), historyEvent('session.start', { sessionId: 'nested' })
    + historyEvent('user.message', { content: 'Private' }, { agentId: 'worker' }));
  fs.writeFileSync(d.historyPath('orphan'), historyEvent('user.message', { content: 'Private' }));
  fs.writeFileSync(d.historyPath('partial'), historyEvent('session.start', { sessionId: 'partial' }) + '{"type":');
  fs.writeFileSync(d.historyPath('oversized'), historyEvent('session.start', { sessionId: 'oversized' })
    + historyEvent('user.message', { content: 'x'.repeat(1024 * 1024) }));
  const lost = d.historyPath('lost'), open = fs.openSync;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (file === lost && fs.existsSync(file)) fs.unlinkSync(file);
    return open(file, ...args);
  });
  const historyPath = d.historyPath;
  d.historyPath = (id) => {
    if (id === 'callback') throw Object.assign(new Error('Private callback'), { code: 'ENOENT', cause: 'Private exception' });
    return historyPath(id);
  };
  d.checkLanded = async (row) => {
    if (row.id === 'healthy') {
      fs.writeFileSync(d.historyPath('absent'), 'Private malformed replacement\n');
      fs.unlinkSync(d.historyPath('removed'));
    }
    return { outcome: 'clean' };
  };
  const result = await coordinatorPreview(d, P);
  const expected = {
    absent: 'no-log-local-missing', callback: 'read-error', empty: 'no-user-message', lost: 'read-error', nested: 'no-user-message',
    orphan: 'not-session-owned', oversized: 'first-event-oversize', partial: 'parse-error', removed: 'read-error',
  };
  assert.deepEqual(result.handoffUnverified, Object.entries(expected).map(([sessionId, cause]) => ({ sessionId, reason: 'handoff-unverified', cause })));
  assert.deepEqual(result.handoffDependents, [{ sessionId: 'dependent', reason: 'handoff-unverified' }]);
  assert.deepEqual(result.counts.handoffUnverifiedByCause, {
    'no-log-local-missing': 1, 'no-log-remote-cloud': 0, 'no-user-message': 2, 'first-event-oversize': 1, 'parse-error': 1, 'not-session-owned': 1, 'read-error': 3,
  });
  assert.equal(result.counts.handoffUnverified, 9);
  assert.deepEqual(result.digest.map((r) => r.sessionId), ['healthy']);
  assert.doesNotMatch(JSON.stringify(result) + renderCoordinatorPreview(result), /Private|ENOENT|events\.jsonl|SyntaxError/);
});

test('preview diagnoses an invalid first event in a sparse 400 MiB log without scanning the tail', async (t) => {
  const { coordinatorPreview } = await import('../src/retire-preview.mjs');
  const { d, child, frames } = previewFixture(t);
  child('large');
  const file = d.historyPath('large');
  fs.writeFileSync(file, historyEvent('session.start', { sessionId: 'large' }) + historyEvent('user.message', { content: null }));
  fs.truncateSync(file, 400 * 1024 * 1024);
  const stat = fs.statSync(file), read = fs.readSync;
  assert.equal(stat.size, 400 * 1024 * 1024);
  let bytes = 0;
  t.mock.method(fs, 'readSync', (...args) => {
    const n = read(...args);
    if (fs.fstatSync(args[0]).ino === stat.ino) bytes += n;
    return n;
  });
  const result = await coordinatorPreview(d, P);
  assert.deepEqual(result.handoffUnverified, [{ sessionId: 'large', reason: 'handoff-unverified', cause: 'parse-error' }]);
  assert.deepEqual(result.counts.handoffUnverifiedByCause, { ...missingLogCounts, 'parse-error': 1 });
  assert.ok(bytes > 0 && bytes <= 2 * 16 * 1024, `read ${bytes} bytes across both snapshots`);
  assert.deepEqual(frames, []);
});

test('a log lost during an otherwise clean read is a read error, not a missing log or a clean end', async (t) => {
  const { coordinatorPreview } = await import('../src/retire-preview.mjs');
  const { d, child } = previewFixture(t);
  child('lost');
  const file = d.historyPath('lost');
  fs.writeFileSync(file, historyEvent('session.start', { sessionId: 'lost' }));
  const inode = fs.statSync(file).ino, read = fs.readSync;
  t.mock.method(fs, 'readSync', (...args) => {
    const n = read(...args);
    if (fs.fstatSync(args[0]).ino === inode && fs.existsSync(file)) fs.unlinkSync(file);
    return n;
  });
  const result = await coordinatorPreview(d, P);
  assert.deepEqual(result.handoffUnverified, [{ sessionId: 'lost', reason: 'handoff-unverified', cause: 'read-error' }]);
  assert.deepEqual(result.counts.handoffUnverifiedByCause, { ...missingLogCounts, 'read-error': 1 });
});

test('preview reads only the first chunk of a 100 MiB history and rechecks its identity before reusing a claim', async (t) => {
  const { kickoffReader } = await import('../src/retire-inventory.mjs');
  const { home, d } = previewFixture(t);
  const file = sessionHistory(home, S, `Succeeds: ${P}`, { turned: true });
  const mib = 1024 * 1024;
  const event = historyEvent('tool.execution_complete', { result: '' });
  const block = (bytes) => Buffer.from(historyEvent('tool.execution_complete', { result: 'x'.repeat(bytes - event.length) }));
  const tail = block(mib);
  fs.appendFileSync(file, block(mib - fs.statSync(file).size));
  for (let i = 1; i < 100; i++) fs.appendFileSync(file, tail);
  assert.equal(fs.statSync(file).size, 100 * mib);
  const read = fs.readSync;
  let bytes = 0;
  t.mock.method(fs, 'readSync', (...args) => {
    const size = read(...args);
    bytes += size;
    return size;
  });
  const kickoff = kickoffReader(d, { preview: true });
  assert.equal(kickoff(S), `Succeeds: ${P}`);
  assert.ok(bytes > 0 && bytes <= 16 * 1024, `read ${bytes} bytes`);
  const first = bytes;
  assert.equal(kickoff(S), `Succeeds: ${P}`);
  assert.equal(bytes, first);
  sessionHistory(home, S, `Succeeds: ${CHILD}`, { turned: true });
  assert.equal(kickoff(S), `Succeeds: ${CHILD}`);
});

test('preview reads a packed first message, and reports no log when it is too far in to reach', async (t) => {
  const { kickoffCause, kickoffReader } = await import('../src/retire-inventory.mjs');
  const { home, d } = previewFixture(t);
  const pack = (file) => { fs.writeFileSync(`${file}.gz`, zlib.gzipSync(fs.readFileSync(file))); fs.rmSync(file); };
  const kickoff = kickoffReader(d, { preview: true });
  pack(sessionHistory(home, S, `Succeeds: ${P}`, { turned: true }));
  assert.equal(kickoff(S), `Succeeds: ${P}`);
  const file = sessionHistory(home, CHILD, null);
  fs.appendFileSync(file, historyEvent('session.info', { text: randomBytes(200_000).toString('base64') }) + historyEvent('user.message', { content: 'Work.' }));
  pack(file);
  assert.throws(() => kickoff(CHILD), (e) => kickoffCause(e) === 'no-log');
});

test('preview rejects a log replaced while reading a multi-chunk kickoff', async (t) => {
  const { kickoffReader } = await import('../src/retire-inventory.mjs');
  const { home, d } = previewFixture(t);
  const file = sessionHistory(home, S, 'A'.repeat(80000));
  const newer = `${file}.new`;
  fs.writeFileSync(newer, historyEvent('session.start', { sessionId: S }) + historyEvent('user.message', { content: `Succeeds: ${P}` }));
  const read = fs.readSync;
  t.mock.method(fs, 'readSync', (...args) => {
    const n = read(...args);
    fs.renameSync(newer, file);
    return n;
  }, { times: 1 });
  const kickoff = kickoffReader(d, { preview: true });
  assert.throws(() => kickoff(S), /changed/);
  assert.equal(kickoff(S), `Succeeds: ${P}`);
});

test('preview finds a split root claim after a long startup, ignoring nested and later user messages', async (t) => {
  const { coordinatorPreview, renderCoordinatorPreview } = await import('../src/retire-preview.mjs');
  const { d, child, frames } = previewFixture(t);
  child(S, null);
  child('ready');
  const file = d.historyPath(S);
  const start = historyEvent('session.start', { sessionId: S });
  const nested = historyEvent('user.message', { content: `Succeeds: ${P}` }, { agentId: 'nested' });
  const setup = historyEvent('session.info', { text: 'x'.repeat(1200000) });
  const user = (content) => historyEvent('user.message', { content });
  const prefix = start + setup + nested;
  const chunk = 16 * 1024;
  const padding = chunk - 1 - (prefix.length + user('🪶').indexOf('🪶')) % chunk;
  const first = (message) => prefix + user('x'.repeat(padding) + '🪶\n' + message);
  fs.writeFileSync(file, first('Unrelated work.') + user(`Succeeds: ${P}`));
  const result = await coordinatorPreview(d, P);
  assert.deepEqual(result.handoffUnverified, []);
  assert.deepEqual(result.counts.handoffUnverifiedByCause, missingLogCounts);
  assert.doesNotMatch(renderCoordinatorPreview(result), /Causes:/);
  assert.deepEqual(result.digest.map((r) => r.sessionId), ['ready']);
  frames.length = 0;
  fs.writeFileSync(file, first(`Succeeds: ${P}`) + user('Unrelated work.'));
  await assert.rejects(coordinatorPreview(d, P), /unique current local coordinator/);
  assert.deepEqual(frames, []);
});

test('preview holds a first claim with ambiguous agent attribution instead of accepting a later user message', async (t) => {
  const { coordinatorPreview, renderCoordinatorPreview } = await import('../src/retire-preview.mjs');
  const { d, db, child, old, frames } = previewFixture(t);
  const invalid = { null: null, boolean: false, empty: '', whitespace: '  ', number: 1, object: {}, damaged: '\uFFFD' };
  const setup = historyEvent('session.info', { text: 'x'.repeat(1024 * 1024) }, { timestamp: iso(old) });
  for (const [id, agentId] of Object.entries({ ...invalid, nested: 'worker' })) {
    child(id);
    const file = d.historyPath(id);
    const [start, ...later] = fs.readFileSync(file, 'utf8').split('\n');
    const claim = historyEvent('user.message', { content: `Succeeds: ${P}` }, { agentId, timestamp: iso(old) });
    fs.writeFileSync(file, `${start}\n${setup}${claim}${later.join('\n')}`);
  }
  db.exec("UPDATE sessions SET title='Private title' WHERE id <> 'nested'");
  const result = await coordinatorPreview(d, P);
  assert.deepEqual(result.handoffUnverified, Object.keys(invalid).sort().map((sessionId) => ({ sessionId, reason: 'handoff-unverified', cause: 'not-session-owned' })));
  assert.equal(result.counts.directHeld, Object.keys(invalid).length);
  assert.deepEqual(result.digest.map((r) => [r.sessionId, r.status]), [['nested', 'review']]);
  assert.ok(frames.every((m) => m.session_id === 'nested'));
  assert.doesNotMatch(JSON.stringify(result) + renderCoordinatorPreview(result), /Private title/);
});

test('cached kickoff preserves the last UTF-16 code unit even when it splits a surrogate pair', async (t) => {
  const { kickoffReader } = await import('../src/retire-inventory.mjs');
  const { home, d } = previewFixture(t);
  const kickoff = kickoffReader(d, { preview: true });
  const text = 'x'.repeat(16383) + '🪶' + 'y'.repeat(50000);
  sessionHistory(home, S, text);
  assert.equal(kickoff(S), text.slice(0, 16384));
  assert.equal(kickoff(S), text.slice(0, 16384));
});

test('preview never skips an invalid, oversized or incomplete first user event to accept a later one', async (t) => {
  const { coordinatorPreview, renderCoordinatorPreview } = await import('../src/retire-preview.mjs');
  const { d, child, frames } = previewFixture(t);
  const user = (content) => historyEvent('user.message', { content });
  const line = (bytes) => user('x'.repeat(bytes - user('').length + 1));
  const valid = user('Ordinary later event.');
  const damaged = Buffer.from(user('Private') + valid);
  damaged[damaged.indexOf('Private')] = 0xff;
  const cases = {
    oversized: line(1024 * 1024 + 1) + valid,
    null: user(null) + valid,
    damaged,
    timestamp: historyEvent('user.message', { content: 'Private' }, { timestamp: 0 }) + valid,
    malformed: '{"type":"user.message"\n' + valid,
    foreign: historyEvent('session.resume', { sessionId: S }) + valid,
    huge: historyEvent('session.info', { text: 'x'.repeat(8 * 1024 * 1024) }) + valid,
    partial: valid.trimEnd(),
  };
  for (const [id, events] of Object.entries({ ...cases, boundary: line(1024 * 1024) })) {
    child(id, null);
    fs.writeFileSync(d.historyPath(id), historyEvent('session.start', { sessionId: id }));
    fs.appendFileSync(d.historyPath(id), events);
  }
  child('ready');
  const result = await coordinatorPreview(d, P);
  const causes = { oversized: 'first-event-oversize', huge: 'first-event-oversize', foreign: 'not-session-owned' };
  assert.deepEqual(result.handoffUnverified, Object.keys(cases).sort().map((sessionId) => ({
    sessionId, reason: 'handoff-unverified', cause: causes[sessionId] ?? 'parse-error',
  })));
  assert.deepEqual(result.digest.map((r) => r.sessionId), ['ready']);
  assert.ok(frames.every((m) => m.session_id === 'ready'));
  assert.doesNotMatch(renderCoordinatorPreview(result) + JSON.stringify(result), /Private|Ordinary later event/);
});

test('preview gives every local session its own read even when earlier kickoffs exceed 64 MiB together', async (t) => {
  const { coordinatorPreview } = await import('../src/retire-preview.mjs');
  const { d, child } = previewFixture(t);
  const startup = historyEvent('session.info', { details: 'x'.repeat(512 * 1024) });
  for (const id of ['first', 'second', 'third']) {
    child(id, null);
    const file = d.historyPath(id);
    fs.writeFileSync(file, historyEvent('session.start', { sessionId: id }));
    for (let i = 0; i < 44; i++) fs.appendFileSync(file, startup);
    fs.appendFileSync(file, historyEvent('user.message', { content: 'Other work.' }));
  }
  child('ready');
  const result = await coordinatorPreview(d, P);
  assert.deepEqual(result.handoffUnverified, []);
  assert.deepEqual(result.digest.map((r) => r.sessionId), ['ready']);
});

test('preview never converts a failed database query into a per-session hold', async (t) => {
  const { coordinatorPreview } = await import('../src/retire-preview.mjs');
  const { home, d, child } = previewFixture(t);
  child(CHILD);
  sessionHistory(home, CHILD, `Succeeds: ${GONE}`, { turned: true });
  const sql = d.sql;
  for (const query of ['SELECT s.id, s.execution_location, w.host_id', 'AND NOT EXISTS (SELECT 1 FROM workspace_session_aliases']) {
    d.sql = async (q) => {
      if (q.includes(query)) throw new Error('verification query failed');
      return sql(q);
    };
    await assert.rejects(coordinatorPreview(d, P), /verification query failed/);
    sessionHistory(home, CHILD, 'A direct child.', { turned: true, at: NOW - 5 * 86400_000 });
  }
});

test('preview rejects disconnected case-folded bindings and dangling aliases before disclosing titles', async (t) => {
  const { coordinatorPreview } = await import('../src/retire-preview.mjs');
  for (const target of [P, CHILD]) for (const source of ['binding', 'alias']) await t.test(`${source} ${target === P ? 'owner' : 'child'}`, async (t) => {
    const { db, d, child, frames } = previewFixture(t);
    child(CHILD);
    if (source === 'binding') db.prepare("INSERT INTO workspaces(id,session_id) VALUES ('missing',?)").run(target.toUpperCase());
    else db.prepare("INSERT INTO workspace_session_aliases(session_id,workspace_id) VALUES (?,'missing')").run(target.toUpperCase());
    if (target === P) await assert.rejects(coordinatorPreview(d, P), /coordinator/);
    else {
      const result = await coordinatorPreview(d, P);
      assert.equal(result.counts.unverifiedOwnership, 1);
      assert.equal(result.digest.length, 0);
      assert.deepEqual(result.unknownActivity, []);
    }
    assert.deepEqual(frames, []);
  });
});

test('preview stops all interactions with a child moved to cloud or another owner during a checkout', async (t) => {
  const { coordinatorPreview } = await import('../src/retire-preview.mjs');
  for (const mode of ['cloud', 'owner', 'same child', 'during probe']) await t.test(mode, async (t) => {
    const changed = mode === 'same child' ? 'first' : 'second';
    let moved = false;
    const calls = [];
    const move = (db) => {
      if (moved) return;
      moved = true;
      if (mode === 'owner') db.prepare('UPDATE workspaces SET coordinating_creator_session_id=? WHERE session_id=?').run(S, changed);
      else db.prepare("UPDATE sessions SET execution_location='cloud' WHERE id=?").run(changed);
    };
    const { db, d, child } = previewFixture(t, (m, db) => {
      if (moved && m.session_id === changed) calls.push(m.type);
      if (mode === 'during probe' && m.session_id === changed && m.type === 'probe_session_liveness') move(db);
    });
    child('first');
    child('second');
    for (const key of ['history', 'historySize', 'historyPath']) {
      const read = d[key];
      d[key] = (id) => { if (moved && id === changed) calls.push(key); return read(id); };
    }
    d.checkLanded = async (row) => {
      if (moved && row.id === changed) calls.push('checkout');
      if (row.id === 'first' && mode !== 'during probe') move(db);
      return { outcome: 'clean' };
    };
    const result = await coordinatorPreview(d, P);
    assert.ok(moved);
    assert.deepEqual(calls, []);
    assert.ok(!result.digest.some((r) => r.sessionId === changed));
  });
});

test('preview checks for a dangling child added to an earlier candidate during later checkout', async (t) => {
  const { coordinatorPreview } = await import('../src/retire-preview.mjs');
  const { db, d, child } = previewFixture(t);
  child('first');
  child('second');
  d.checkLanded = async (row) => {
    if (row.id === 'second') db.exec("INSERT INTO session_side_chats(session_id,parent_session_id) VALUES ('absent','first')");
    return { outcome: 'clean' };
  };
  const result = await coordinatorPreview(d, P);
  assert.deepEqual(result.digest.map((r) => [r.sessionId, r.reason]).sort(), [['first', 'unverified-child'], ['second', 'idle']]);
});

test('preview requires a valid user payload and complete permission evidence', async (t) => {
  const { coordinatorPreview } = await import('../src/retire-preview.mjs');
  const { d, child, frames } = previewFixture(t);
  for (const id of ['null-message', 'no-request-id']) {
    child(id);
    const file = d.historyPath(id);
    const events = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
    if (id === 'null-message') events[1].data = null;
    else events.splice(3, 0, { type: 'permission.requested', data: {}, timestamp: events[2].timestamp });
    fs.writeFileSync(file, events.map((e) => JSON.stringify(e)).join('\n') + '\n');
  }
  const result = await coordinatorPreview(d, P);
  assert.equal(result.counts.idle, 0);
  assert.deepEqual(result.handoffUnverified, [{ sessionId: 'null-message', reason: 'handoff-unverified', cause: 'parse-error' }]);
  assert.deepEqual(result.unknownActivity.map((r) => r.sessionId), ['no-request-id']);
  assert.deepEqual(frames, []);
});

test('preview diagnostics match the older primary report cohorts and mark checks that did not run', async (t) => {
  const { coordinatorPreview } = await import('../src/retire-preview.mjs');
  const { db, d, child, frames } = previewFixture(t);
  for (const id of ['missing', 'running', 'timer', 'drain', 'cloud', 'busy-cloud']) child(id, null);
  db.exec(`UPDATE sessions SET is_running=1 WHERE id IN ('running','busy-cloud');
    UPDATE sessions SET execution_location='cloud' WHERE id IN ('cloud','busy-cloud');
    INSERT INTO session_automations(id,session_id) VALUES ('schedule','timer')`);
  d.drainTargets = () => new Set(['w-drain']);
  const prior = (await watchRetire(d, { retire: true })).report.workspaces;
  const result = await coordinatorPreview(d, P);
  for (const [reason, entries] of [['no-coordinator', result.noCoordinator], ['remote', result.remote]]) {
    const expected = prior.filter((r) => r.reason === reason && r.olderThanThreeDays);
    assert.equal(expected.length, 1);
    assert.deepEqual(entries.map((r) => r.workspaceId), expected.map((r) => r.workspaceId));
    for (const check of ['quietPeriod', 'archivedCoordinator', 'completion', 'liveness', 'checkout']) assert.equal(entries[0].checks[check], 'unchecked');
  }
  assert.deepEqual(frames, []);
});

test('preview guard reads stay local to the owner and target as the roster grows', async (t) => {
  const { coordinatorPreview } = await import('../src/retire-preview.mjs');
  const { db, d, child, frames } = previewFixture(t);
  child('ready');
  child('timer');
  db.exec(`INSERT INTO session_automations(id,session_id) VALUES ('timer','timer');
    WITH RECURSIVE batch(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM batch WHERE n < 611)
    INSERT INTO sessions(id,session_type,execution_location,is_running,was_interrupted,updated_at,lifecycle_generation)
      SELECT 'remote-' || n,'project','cloud',0,0,'2026-11-01T00:00:00Z',1 FROM batch;
    INSERT INTO workspaces(id,session_id,workspace_type,agent_merge_enabled,updated_at,lifecycle_generation,coordination_generation)
      SELECT 'w-' || id,id,'worktree',0,updated_at,1,1 FROM sessions WHERE execution_location='cloud'`);
  const sql = d.sql, pathOf = d.historyPath;
  const sizes = [], reads = [];
  d.sql = async (q) => {
    const rows = await sql(q);
    if (rows[0]?.version && 'workspace_id' in rows[0]) sizes.push(rows.length);
    return rows;
  };
  d.historyPath = (id) => { reads.push(id); return pathOf(id); };
  const result = await coordinatorPreview(d, P);
  assert.equal(result.counts.remote, 611);
  assert.equal(result.counts.review, 1);
  assert.equal(result.counts.protected, 1);
  assert.deepEqual(sizes.filter((n) => n > 2), [614, 614]);
  assert.ok(sizes.length <= 10);
  assert.ok(reads.every((id) => !id.startsWith('remote-')));
  assert.ok(frames.every((m) => ['ready', 'timer'].includes(m.session_id)));
});

test('preview preserves positive claims in long kickoffs and refreshes a changed local claimant', async (t) => {
  const { coordinatorPreview } = await import('../src/retire-preview.mjs');
  for (const mode of ['large', 'new first message', 'archived behind alias']) await t.test(mode, async (t) => {
    const { home, db, d, child } = previewFixture(t);
    child(CHILD);
    child(S);
    db.prepare('UPDATE sessions SET is_running=1 WHERE id=?').run(S);
    if (mode === 'large') sessionHistory(home, S, `Succeeds: ${P}\n${'x'.repeat(80000)}`, { turned: true });
    if (mode === 'archived behind alias') {
      child('separate', null);
      db.prepare("UPDATE sessions SET execution_location='local' WHERE id=?").run(GONE);
      db.prepare("INSERT INTO workspace_session_aliases(session_id,workspace_id) VALUES (?,'w-separate')").run(GONE);
      sessionHistory(home, S, `Succeeds: ${GONE}`, { turned: true });
      sessionHistory(home, GONE, `Succeeds: ${P}`, { turned: true });
    }
    if (mode === 'new first message') {
      sessionHistory(home, S, null);
      d.checkLanded = async () => {
        sessionHistory(home, S, `Succeeds: ${P}`, { turned: true });
        db.prepare('UPDATE sessions SET updated_at=? WHERE id=?').run(iso(NOW), S);
        return { outcome: 'clean' };
      };
    }
    await assert.rejects(coordinatorPreview(d, P), /coordinator/);
  });
});

test('unrelated claims do not prevent a verified coordinator from reviewing its child', async (t) => {
  const { coordinatorPreview } = await import('../src/retire-preview.mjs');
  for (const mode of ['conflicting', 'conflicting unlisted', 'quoted example', 'quoted ID', 'remote lineage']) await t.test(mode, async (t) => {
    const { home, db, d, child } = previewFixture(t);
    child(CHILD);
    child(S, null);
    child(ORPHAN, null);
    if (mode === 'quoted example') sessionHistory(home, S, 'Example:\n> Succeeds: <prior-session-id>', { turned: true });
    if (mode === 'quoted ID') sessionHistory(home, S, 'Example:\n> Succeeds: ffffffff-0000-4000-8000-000000000006', { turned: true });
    if (mode === 'conflicting unlisted') {
      writeJson(statePath(d, 'lineage'), { sessions: { [S]: { predecessor: 'ffffffff-0000-4000-8000-000000000006' } } });
      sessionHistory(home, S, `Succeeds: ${ORPHAN}`, { turned: true });
    }
    if (mode === 'conflicting') {
      child('unrelated', null);
      writeJson(statePath(d, 'lineage'), { sessions: { [S]: { predecessor: 'unrelated' } } });
      sessionHistory(home, S, `Succeeds: ${ORPHAN}`, { turned: true });
    }
    if (mode === 'remote lineage') {
      db.prepare("UPDATE sessions SET execution_location='cloud' WHERE id IN (?,?)").run(S, GONE);
      writeJson(statePath(d, 'lineage'), { sessions: { [S]: { predecessor: GONE } } });
    }
    const result = await coordinatorPreview(d, P);
    assert.deepEqual(result.digest.map((item) => [item.sessionId, item.status]), [[CHILD, 'review']]);
  });
});

test('preview reads dangling links and ownership together before final local activity access', async (t) => {
  const { coordinatorPreview } = await import('../src/retire-preview.mjs');
  for (const mode of ['cloud', 'owner']) await t.test(mode, async (t) => {
    const { db, d, child } = previewFixture(t);
    child(CHILD);
    const sql = d.sql, read = d.historyPath;
    let snapshots = 0, moved = false, staleReads = 0;
    d.sql = async (query) => {
      if (query.includes("'alias' AS kind") && ++snapshots === 2) {
        moved = true;
        if (mode === 'cloud') db.prepare("UPDATE sessions SET execution_location='cloud' WHERE id=?").run(CHILD);
        else db.prepare('UPDATE workspaces SET coordinating_creator_session_id=? WHERE session_id=?').run(S, CHILD);
      }
      return sql(query);
    };
    d.historyPath = (id) => { if (moved && id === CHILD) staleReads++; return read(id); };
    const result = await coordinatorPreview(d, P);
    assert.ok(moved);
    assert.equal(staleReads, 0);
    assert.deepEqual(result.digest, []);
    assert.deepEqual(result.unknownActivity, []);
  });
});

test('the ordinary plan and preview keep an alias-only hand-off in the same primary no-coordinator group', async (t) => {
  const { coordinatorPreview } = await import('../src/retire-preview.mjs');
  const { db, d, home, child } = previewFixture(t);
  child('missing', null);
  child(S, P);
  db.prepare("INSERT INTO workspace_session_aliases(session_id,workspace_id) VALUES (?,'w-missing')").run(ORPHAN);
  sessionHistory(home, S, `Succeeds: ${ORPHAN}`, { turned: true, at: NOW - 5 * 86400_000 });
  const baseline = (await watchRetire(d, { retire: true })).report;
  const expected = baseline.workspaces.filter((w) => w.olderThanThreeDays && w.reason === 'no-coordinator');
  assert.deepEqual(expected.map((w) => w.sessionId), ['missing']);
  const preview = await coordinatorPreview(d, P);
  assert.deepEqual(preview.noCoordinator.map((w) => w.sessionId), ['missing']);
  assert.equal(preview.noCoordinator[0].checks.aliasClaim, 'present');
  assert.equal(preview.counts.review, 0);
});

test('preview follows alias lineage and legacy prefixes to the same archived coordinator claim', async (t) => {
  const { coordinatorPreview } = await import('../src/retire-preview.mjs');
  for (const mode of ['alias lineage', 'legacy prefix', 'unrelated legacy prefix']) await t.test(mode, async (t) => {
    const { home, db, d, child, frames } = previewFixture(t);
    child(CHILD);
    child(S, null);
    db.prepare("UPDATE sessions SET execution_location='local' WHERE id=?").run(GONE);
    sessionHistory(home, GONE, mode === 'unrelated legacy prefix' ? 'Unrelated work.' : `Succeeds: ${P}`, { turned: true });
    if (mode === 'alias lineage') {
      db.prepare('INSERT INTO workspace_session_aliases(session_id,workspace_id) VALUES (?,?)').run(ORPHAN, `w-${S}`);
      writeJson(statePath(d, 'lineage'), { sessions: { [ORPHAN]: { predecessor: GONE } } });
    } else sessionHistory(home, S, `successor to ${GONE.slice(0, 8)}`, { turned: true });
    if (mode === 'unrelated legacy prefix') {
      const preview = await coordinatorPreview(d, P);
      assert.deepEqual(preview.digest.map((item) => [item.sessionId, item.status]), [[CHILD, 'review']]);
    } else {
      await assert.rejects(coordinatorPreview(d, P), /coordinator/);
      assert.deepEqual(frames, []);
    }
  });
});

test('preview revalidates location after asynchronous archived-claim reads before revealing titles', async (t) => {
  const { coordinatorPreview } = await import('../src/retire-preview.mjs');
  const { home, db, d, child } = previewFixture(t);
  child(CHILD);
  child(S, null);
  child('alias-owner', null);
  db.prepare("UPDATE sessions SET execution_location='local' WHERE id=?").run(GONE);
  db.prepare("INSERT INTO workspace_session_aliases(session_id,workspace_id) VALUES (?,'w-alias-owner')").run(GONE);
  sessionHistory(home, S, `Succeeds: ${GONE}`, { turned: true });
  sessionHistory(home, GONE, 'Separate work.', { turned: true });
  const sql = d.sql;
  let lookups = 0, moved = false, staleReads = 0;
  d.sql = async (q) => {
    if (q.includes('SELECT s.id, s.execution_location, w.host_id') && ++lookups === 2) {
      db.prepare("UPDATE sessions SET execution_location='cloud' WHERE id=?").run(CHILD);
      moved = true;
    }
    return sql(q);
  };
  for (const key of ['historySize', 'historyPath', 'history']) {
    const read = d[key];
    d[key] = (id) => { if (moved && id === CHILD) staleReads++; return read(id); };
  }
  const preview = await coordinatorPreview(d, P);
  assert.ok(moved);
  assert.equal(staleReads, 0);
  assert.equal(preview.counts.unverifiedOwnership, 1);
  assert.deepEqual(preview.digest, []);
  assert.deepEqual(preview.unknownActivity, []);
});

test('an alias succeeding a drain preserves the primary missing-link cohort and independently protects a direct child', async (t) => {
  const { coordinatorPreview } = await import('../src/retire-preview.mjs');
  const { db, d, child } = previewFixture(t);
  child('missing', null);
  child(CHILD);
  child('bound', null);
  db.prepare("INSERT INTO workspace_session_aliases(session_id,workspace_id) VALUES (?,'w-missing'), (?,?), ('target','w-bound')").run(ORPHAN, S, `w-${CHILD}`);
  writeJson(statePath(d, 'lineage'), { sessions: { [ORPHAN]: { predecessor: 'drain' }, [S]: { predecessor: 'drain' } } });
  d.drainTargets = () => new Set(['drain', 'target']);
  const prior = await watchRetire(d, { retire: true });
  const baseline = prior.report.workspaces.filter((w) => w.olderThanThreeDays && w.reason === 'no-coordinator');
  assert.deepEqual(baseline.map((w) => w.sessionId), ['missing']);
  const preview = await coordinatorPreview(d, P);
  assert.deepEqual(preview.noCoordinator.map((w) => w.sessionId), ['missing']);
  assert.equal(preview.noCoordinator[0].checks.aliasDrain, 'protected');
  assert.deepEqual(preview.digest.map((r) => [r.status, r.reason]), [['protected', 'drain-target']]);
});

test('flat PR links on the workspace and every repository can veto retirement', async (t) => {
  for (const table of ['workspaces', 'workspace_repo_contexts']) {
    for (const role of ['created', 'source']) {
      const { db, d, app } = linkedInventory(t);
      db.prepare("INSERT INTO workspace_repo_contexts(workspace_id,repo_full_name) VALUES (?, 'example/two')").run(`w-${P}`);
      const where = table === 'workspaces' ? '' : " WHERE repo_full_name='example/two'";
      const set = (state, merged) => db.prepare(`UPDATE ${table} SET ${role}_pr_number=7, ${role}_pr_state=?, ${role}_pr_merged_at=?${where}`).run(state, merged);
      for (const [state, merged] of [['OPEN', null], [null, null], ['open', day.updatedAt], ['closed', 'invalid']]) {
        set(state, merged);
        const result = await watchRetire(d, { retire: true, apply: true });
        assert.deepEqual(result.errors, []);
        assert.deepEqual(app.archived, [], `${table}.${role} ${state}`);
      }
      set('closed', day.updatedAt);
      await watchRetire(d, { retire: true, apply: true });
      assert.deepEqual(app.archived, [`w-${P}`]);
    }
  }
});

test('plan accounts for every unarchived workspace once using its own update time, not its session or size actions', async (t) => {
  const { db, d, add, app } = linkedInventory(t);
  const cutoff = NOW - 3 * 86400_000;
  const older = iso(cutoff - 1);
  db.prepare('UPDATE workspaces SET updated_at=?').run(older);
  add('busy', false, true);
  add('chat', true, true);
  add('unowned');
  add('retired');
  add('pr');
  add('bad-date');
  add('duplicate');
  db.prepare("UPDATE workspaces SET updated_at=? WHERE session_id='busy'").run(iso(cutoff));
  db.prepare("UPDATE sessions SET updated_at=? WHERE id='busy'").run(older);
  db.prepare("UPDATE workspaces SET created_pr_number=4, created_pr_state='open', updated_at=? WHERE session_id='pr'").run(older);
  db.prepare("UPDATE sessions SET archived_at=? WHERE id='retired'").run(older);
  db.exec(`UPDATE workspaces SET updated_at='invalid' WHERE session_id='bad-date';
    INSERT INTO workspaces(id,session_id,updated_at) VALUES
      ('blank',NULL,'2026-10-01T00:00:00Z'), ('missing','lost','2026-10-02T00:00:00Z'),
      ('second','duplicate','2026-11-16T00:00:00Z');
    INSERT INTO workspaces(id,archived_at) VALUES ('archived','2026-10-01T00:00:00Z')`);
  d.historySize = (id) => id === 'busy' ? 501 * 1024 * 1024 : 1;
  const result = await watchRetire(d, { retire: true });
  const { report } = result;
  assert.deepEqual(result.errors, []);
  const expectedIds = db.prepare('SELECT id FROM workspaces WHERE archived_at IS NULL ORDER BY id').all().map((r) => r.id);
  assert.deepEqual(report.workspaces.map((r) => r.workspaceId).sort(), expectedIds);
  assert.deepEqual(report.chats.map((r) => r.sessionId), ['chat']);
  assert.deepEqual(Object.fromEntries(report.workspaces.map((r) => [r.workspaceId, r.reason])), {
    [`w-${P}`]: 'finished', 'w-busy': 'running', 'w-unowned': 'no-coordinator', 'w-pr': 'open-pr',
    'w-bad-date': 'unverified-state', 'w-retired': 'archived-session', blank: 'no-session',
    missing: 'missing-session', 'w-duplicate': 'ambiguous-identity', second: 'ambiguous-identity',
  });
  assert.equal(report.asOf, iso(NOW));
  assert.equal(report.olderThan, iso(cutoff));
  assert.equal(report.counts.all.total, 10);
  assert.equal(report.counts.all.eligible, 1);
  assert.equal(report.counts.all.held, 9);
  assert.equal(report.counts.unknownUpdatedAt, 1);
  assert.deepEqual(report.counts.olderThanThreeDays, {
    total: 4, eligible: 1, held: 3, byReason: { finished: 1, 'open-pr': 1, 'no-session': 1, 'missing-session': 1 },
  });
  assert.equal(report.counts.chats.byReason.running, 1);
  assert.ok(result.size.some((a) => a.id === 'busy'));
  assert.deepEqual(result.retire.filter((a) => a.what === 'archive').map((a) => a.id), [P]);
  assert.deepEqual(app.archived, []);
  assert.equal((await watchRetire(d, { retire: true, apply: true })).report, undefined);
  assert.deepEqual(app.archived, [`w-${P}`]);
});

test('plan counts workspace holds even when the relationship schema is unsupported', async (t) => {
  const { db, d, app, add } = linkedInventory(t);
  add('chat', true);
  db.exec(`INSERT INTO workspaces(id) VALUES ('empty');
    ALTER TABLE session_side_chats RENAME COLUMN parent_session_id TO missing`);
  const result = await watchRetire(d, { retire: true });
  assert.match(result.errors[0], /incomplete session_side_chats/);
  assert.deepEqual(result.report.workspaces.map((r) => r.workspaceId).sort(), ['empty', `w-${P}`]);
  assert.deepEqual(result.report.counts.all.byReason, { 'unverified-inventory': 2 });
  assert.deepEqual(result.report.counts.chats.byReason, { 'unverified-inventory': 1 });
  db.exec('DROP TABLE sessions');
  const unavailable = await watchRetire(d, { retire: true });
  assert.deepEqual(unavailable.report.counts.all.byReason, { 'unverified-inventory': 2 });
  assert.equal(unavailable.report.counts.chats, null);
  assert.deepEqual(app.archived, []);
});

test('plan age uses UTC for SQLite times and never treats malformed values as old', async (t) => {
  const { db, d } = linkedInventory(t);
  db.exec(`INSERT INTO workspaces(id,updated_at) VALUES
    ('old','2026-11-13 15:59:59'), ('boundary','2026-11-13T08:00:00-08:00'),
    ('invalid','2026-02-30T00:00:00Z'), ('zero','0')`);
  const { report } = await watchRetire(d, { retire: true });
  assert.deepEqual(report.workspaces.filter((w) => w.olderThanThreeDays).map((w) => w.workspaceId), ['old']);
  assert.equal(report.counts.unknownUpdatedAt, 2);
});

test('the plan names early exclusions without creating extra retirement actions', async (t) => {
  const { db, d, app, add } = linkedInventory(t);
  for (const id of ['timer', 'recent', 'remote', 'child', 'interrupted', 'broken', 'partial']) add(id);
  db.exec(`INSERT INTO session_automations(id,session_id) VALUES ('job','timer');
    UPDATE sessions SET execution_location='cloud' WHERE id='remote';
    UPDATE sessions SET was_interrupted=1 WHERE id='interrupted';
    UPDATE workspaces SET source_pr_title='Unverified' WHERE session_id='partial';
    INSERT INTO workspace_parent_links(child_workspace_id,parent_workspace_id) VALUES ('w-broken','missing')`);
  db.prepare('UPDATE workspaces SET coordinating_creator_session_id=? WHERE session_id=?').run(P, 'child');
  db.prepare("UPDATE workspaces SET coordinating_creator_session_id=?, updated_at=? WHERE session_id='recent'").run(GONE, quiet.updatedAt);
  db.prepare('UPDATE workspaces SET coordinating_creator_session_id=NULL WHERE session_id=?').run(P);
  const result = await watchRetire(d, { retire: true });
  assert.deepEqual(result.retire, []);
  assert.deepEqual(result.report.counts.all.byReason, {
    automation: 1, 'recent-activity': 1, remote: 1, 'live-coordinator': 1, interrupted: 1,
    'unverified-links': 1, 'unverified-pr': 1, 'no-coordinator': 1,
  });
  db.exec('DROP TABLE workspace_session_aliases');
  const partial = await watchRetire(d, { retire: true });
  assert.deepEqual(partial.report.counts.all.byReason, { 'unverified-links': 8 });
  assert.deepEqual(app.archived, []);
});

test('missing state or location does not prove interruption or remote execution', async (t) => {
  const { db, d, add, app } = linkedInventory(t);
  add('unknown-location');
  db.prepare('UPDATE sessions SET was_interrupted=NULL WHERE id=?').run(P);
  db.exec("UPDATE sessions SET execution_location=NULL WHERE id='unknown-location'");
  const result = await watchRetire(d, { retire: true });
  assert.deepEqual(result.report.counts.all.byReason, { 'unverified-state': 1, 'unverified-location': 1 });
  assert.deepEqual(result.retire, []);
  assert.deepEqual(app.archived, []);
});

test('plan recognizes structured remote locations without releasing or guessing unknown sessions', async (t) => {
  const { db, d, add, app } = linkedInventory(t);
  const cases = [
    [P, '{"kind":"remote","host_id":"remote-1"}', 'remote', true],
    ['hostless', '{"kind":"remote"}', 'remote', false],
    ['plain', 'remote', 'remote', false],
    ['malformed', '{"kind":"remote"', 'unverified-location', true],
    ['unknown', '{"kind":"other","host_id":"remote-1"}', 'unverified-location', true],
    ['duplicate-host', '{"kind":"remote","host_id":"local","host_id":"remote-1"}', 'unverified-location', true],
    ['duplicate-kind', '{"kind":"local","kind":"remote","host_id":"remote-1"}', 'unverified-location', true],
    ['bad-host', '{"kind":"remote","host_id":3}', 'unverified-location', false],
    ['empty-host', '{"kind":"remote","host_id":" "}', 'unverified-location', false],
    ['local-host', '{"kind":"remote","host_id":"local"}', 'unverified-location', false],
    ['list', '[{"kind":"remote"}]', 'unverified-location', false],
  ];
  for (const [id, location, , old] of cases) {
    if (id !== P) add(id);
    db.prepare('UPDATE sessions SET execution_location=? WHERE id=?').run(location, id);
    if (old) db.prepare('UPDATE workspaces SET updated_at=? WHERE session_id=?').run(iso(NOW - 4 * 86400_000), id);
  }
  const result = await watchRetire(d, { retire: true });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.report.counts.all.byReason, { remote: 3, 'unverified-location': 8 });
  assert.deepEqual(result.report.counts.olderThanThreeDays.byReason, { remote: 1, 'unverified-location': 4 });
  assert.deepEqual(Object.fromEntries(result.report.workspaces.map((w) => [w.sessionId, w.reason])),
    Object.fromEntries(cases.map(([id, , reason]) => [id, reason])));
  assert.ok(result.report.workspaces.every((w) => w.decision === 'held'));
  assert.deepEqual(result.retire, []);
  assert.deepEqual((await watchRetire(d, { retire: true, apply: true })).retire, []);
  assert.deepEqual(app.archived, []);
});

test('only a running child is described as active in an orphan or hand-off hold', async (t) => {
  for (const handoff of [false, true]) for (const state of ['running', 'stopped', 'idle cloud']) {
    await t.test(`${handoff ? 'handoff' : 'orphan'}: ${state}`, async (t) => {
      const { db, d, app, home, add } = linkedInventory(t);
      add(CHILD, true, state === 'running');
      if (state === 'stopped') db.prepare('UPDATE sessions SET was_interrupted=1 WHERE id=?').run(CHILD);
      if (state === 'idle cloud') db.prepare("UPDATE sessions SET execution_location='cloud' WHERE id=?").run(CHILD);
      db.prepare('INSERT INTO chat_parent_links(session_id,parent_session_id) VALUES (?,?)').run(CHILD, P);
      if (handoff) {
        add(S, true);
        sessionHistory(home, S, `Succeeds: ${P}`, { turned: true });
      }
      const result = await watchRetire(d, { retire: true });
      assert.deepEqual(result.errors, []);
      assert.equal(result.report.workspaces[0].reason, state === 'running' ? 'active-child' : 'unverified-child');
      assert.deepEqual(result.retire.map((e) => [e.id, e.what, e.reason]), handoff ? [[P, 'hold', 'handed-off']] : []);
      if (state !== 'running') assert.doesNotMatch(renderRetire(result), /still work/);
      assert.deepEqual(app.archived, []);
    });
  }
});

test('five two-row collisions and one fifteen-row collision keep six workspaces, not twenty-five', async (t) => {
  const { db, d, app, add } = linkedInventory(t);
  const aliasTime = iso(NOW - 3 * 86400_000);
  for (let i = 0; i < 6; i++) {
    const current = i ? `current-${i}` : P;
    if (i) add(current);
    for (let j = 0; j < (i === 5 ? 14 : 1); j++) {
      const previous = `previous-${i}-${j}`;
      db.prepare(`INSERT INTO sessions(id,session_type,is_running,was_interrupted,execution_location,updated_at)
        VALUES (?, 'project',0,0,'local',?)`).run(previous, iso(NOW - 4 * 86400_000));
      db.prepare('INSERT INTO workspace_session_aliases(session_id,workspace_id,created_at) VALUES (?,?,?)')
        .run(previous, `w-${current}`, aliasTime);
    }
  }
  const result = await watchRetire(d, { retire: true });
  assert.deepEqual(result.errors, []);
  const { report } = result;
  assert.equal(result.retire.length, 25);
  assert.ok(result.retire.every((e) => e.what === 'hold' && e.reason === 'ambiguous-identity'));
  assert.equal(new Set(report.workspaces.map((r) => r.workspaceId)).size, 6);
  assert.deepEqual(report.counts.all, { total: 6, eligible: 0, held: 6, byReason: { 'ambiguous-identity': 6 } });
  assert.equal(report.chats.length, 0);
  assert.equal(report.unboundSessionCount, 19);
  assert.deepEqual(report.collisions.map((c) => c.rowCount).sort((a, b) => a - b), [2, 2, 2, 2, 2, 15]);
  assert.ok(report.collisions.every((c) => c.aliasLinks === 'confirmed' && c.succession === 'unknown' && c.reason === 'alias-link-only'));
  db.exec(`UPDATE workspace_session_aliases SET created_at=NULL WHERE session_id='previous-1-0';
    UPDATE sessions SET session_type='general_chat' WHERE id='previous-2-0'`);
  const changed = (await watchRetire(d, { retire: true })).report;
  assert.equal(changed.collisions.find((c) => c.keys.includes('previous-1-0')).reason, 'missing-alias-time');
  assert.equal(changed.collisions.find((c) => c.keys.includes('previous-2-0')).succession, 'contradictory');
  assert.equal(changed.chats.length, 1);
  assert.equal(changed.counts.all.eligible, 0);
  for (const [first, second] of [[null, 'general_chat'], ['general_chat', null]]) {
    db.prepare("UPDATE sessions SET session_type=? WHERE id='previous-5-0'").run(first);
    db.prepare("UPDATE sessions SET session_type=? WHERE id='previous-5-9'").run(second);
    const mixed = await watchRetire(d, { retire: true });
    const large = mixed.report.collisions.find((c) => c.rowCount === 15);
    assert.equal(large.succession, 'contradictory');
    assert.equal(large.reason, 'chat-alias');
    assert.deepEqual(mixed.retire, result.retire);
  }
  assert.deepEqual(app.archived, []);
});

test('structural links protect busy children without making the child an orphan candidate', async (t) => {
  for (const kind of ['chat', 'side chat', 'workspace']) {
    const { db, d, app, add } = linkedInventory(t);
    add(CHILD, kind !== 'workspace', true);
    if (kind === 'chat') db.prepare('INSERT INTO chat_parent_links(session_id,parent_session_id) VALUES (?,?)').run(CHILD, P);
    if (kind === 'side chat') db.prepare('INSERT INTO session_side_chats(session_id,parent_session_id) VALUES (?,?)').run(CHILD, P);
    if (kind === 'workspace') db.prepare('INSERT INTO workspace_parent_links(child_workspace_id,parent_workspace_id) VALUES (?,?)').run(`w-${CHILD}`, `w-${P}`);
    const r = await watchRetire(d, { retire: true, apply: true });
    assert.deepEqual(r.errors, []);
    assert.deepEqual(app.archived, [], kind);
    db.prepare('UPDATE sessions SET is_running=0 WHERE id=?').run(CHILD);
    db.prepare('UPDATE sessions SET archived_at=? WHERE id=?').run(day.updatedAt, P);
    db.prepare('UPDATE workspaces SET archived_at=? WHERE session_id=?').run(day.updatedAt, P);
    await watchRetire(d, { retire: true, apply: true });
    assert.deepEqual(app.archived, [], `${kind} parentage alone is not coordination`);
  }
});

test('native inventory keeps contradictory, incomplete and changed ownership or PR evidence', async (t) => {
  for (const [name, setup, change] of [
    ['new active PR', null, (db) => db.exec("UPDATE workspace_repo_contexts SET source_pr_id=5,source_pr_state='open'")],
    ['new lifecycle', null, (db) => db.exec('UPDATE workspaces SET lifecycle_generation=2')],
    ['new coordinator generation', null, (db) => db.exec('UPDATE workspaces SET coordination_generation=2')],
    ['child linked during probe', ({ add }) => add(CHILD, true, true), (db) => db.prepare('INSERT OR REPLACE INTO session_side_chats(session_id,parent_session_id) VALUES (?,?)').run(CHILD, P)],
    ['conflicting chat parent', ({ db, add }) => {
      add(CHILD, true);
      db.prepare('INSERT INTO chat_parent_links(session_id,parent_session_id,coordinating_creator_session_id) VALUES (?,?,?)').run(CHILD, P, GONE);
    }],
    ['conflicting workspace parent', ({ db, add }) => {
      add(CHILD);
      db.prepare('INSERT INTO workspace_parent_links(child_workspace_id,parent_workspace_id) VALUES (?,?)').run(`w-${P}`, `w-${CHILD}`);
    }],
    ['missing parent workspace', ({ db }) => db.prepare("INSERT INTO workspace_parent_links(child_workspace_id,parent_workspace_id) VALUES (?, 'missing')").run(`w-${P}`)],
    ['partial context PR fields', ({ db }) => db.exec('ALTER TABLE workspace_repo_contexts DROP COLUMN created_pr_state')],
    ['missing worktree table', ({ db }) => db.exec('DROP TABLE worktrees')],
    ['missing PR metadata table', ({ db }) => db.exec('DROP TABLE workspace_repo_contexts')],
    ['missing alias evidence', ({ db }) => db.exec('DROP TABLE workspace_session_aliases')],
    ['missing chat coordination source', ({ db, add }) => { add(CHILD, true, true); db.exec('DROP TABLE chat_parent_links'); }],
    ['dangling chat link', ({ db }) => db.prepare('INSERT INTO chat_parent_links(session_id,coordinating_creator_session_id) VALUES (?,?)').run(CHILD, P)],
    ['dangling workspace link', ({ db }) => db.prepare('INSERT INTO workspace_parent_links(child_workspace_id,parent_workspace_id) VALUES (?,?)').run('missing', `w-${P}`)],
  ]) await t.test(name, async (t) => {
    const f = linkedInventory(t, change);
    setup?.(f);
    const result = await watchRetire(f.d, { retire: true, apply: true });
    assert.deepEqual(result.errors, []);
    assert.deepEqual(f.app.archived, []);
  });
});

test('partial PR hints and incomplete context schemas keep the workspace even without a PR state or rows', async (t) => {
  for (const [name, sql] of [
    ['second repository', `INSERT INTO workspace_repo_contexts(workspace_id,repo_full_name,source_pr_head_ref,source_pr_title)
      SELECT id,'example/two','feature','Review' FROM workspaces`],
    ['workspace head', `UPDATE workspaces SET created_pr_repo_full_name='example/one', created_pr_head_sha='${LOCAL}'`],
    ['source repository', "UPDATE workspaces SET source_pr_repo_full_name='example/one'"],
    ['provider badge', "UPDATE workspaces SET provider_pr_badge_title='Review'"],
    ['contradictory PR identity', "UPDATE workspaces SET created_pr_number=7,created_pr_state='closed',created_pr_html_url='https://github.com/example/one/pull/8'"],
    ['empty partial contexts', 'DELETE FROM workspace_repo_contexts; ALTER TABLE workspace_repo_contexts DROP COLUMN created_pr_state'],
    ['missing historical field', 'DELETE FROM workspace_repo_contexts; ALTER TABLE workspace_repo_contexts DROP COLUMN source_pr_title'],
  ]) await t.test(name, async (t) => {
    const { db, d, app } = linkedInventory(t);
    db.exec(sql);
    for (const apply of [false, true]) {
      const result = await watchRetire(d, { retire: true, apply });
      assert.deepEqual(result.errors, []);
      assert.deepEqual(result.retire.filter((e) => e.what === 'archive'), []);
    }
    assert.deepEqual(app.archived, []);
  });
});

test('mixed coordination metadata must agree and stay unchanged through dispatch', async (t) => {
  for (const mode of ['disabled', 'disabled during probe', 'flag added during probe', 'enabled']) await t.test(mode, async (t) => {
    let added = false;
    const { db, d, app } = linkedInventory(t, (db) => {
      if (mode === 'disabled during probe') db.exec('UPDATE workspaces SET coordinate_with_creator=0');
      if (mode === 'flag added during probe' && !added) {
        db.exec('ALTER TABLE workspaces ADD COLUMN coordinate_with_creator INTEGER; UPDATE workspaces SET coordinate_with_creator=0');
        added = true;
      }
    });
    if (mode !== 'flag added during probe') {
      db.exec('ALTER TABLE workspaces ADD COLUMN coordinate_with_creator INTEGER');
      db.prepare('UPDATE workspaces SET creator_session_id=?, coordinate_with_creator=?').run(GONE, mode === 'disabled' ? 0 : 1);
    }
    const result = await watchRetire(d, { retire: true, apply: true });
    assert.deepEqual(result.errors, []);
    assert.deepEqual(app.archived, mode === 'enabled' ? [`w-${P}`] : []);
  });
});

test('missing authority fields cannot hide busy children or an owned timer', async (t) => {
  for (const change of ['workspace coordinator', 'side chat', 'timer owner', 'structural tables']) await t.test(change, async (t) => {
    const { home, db, d, app, add } = linkedInventory(t);
    if (change === 'workspace coordinator') {
      add(S, true);
      sessionHistory(home, S, `Succeeds: ${P}`, { turned: true });
      add(CHILD, false, true);
      db.prepare('UPDATE workspaces SET coordinating_creator_session_id=? WHERE session_id=?').run(P, CHILD);
      db.exec('ALTER TABLE workspaces RENAME COLUMN coordinating_creator_session_id TO unknown_coordinator');
    } else if (change === 'side chat') {
      add(CHILD, true, true);
      db.prepare('INSERT INTO session_side_chats(session_id,parent_session_id) VALUES (?,?)').run(CHILD, P);
      db.exec('ALTER TABLE session_side_chats RENAME TO unknown_side_chats');
    } else if (change === 'timer owner') {
      add(CHILD, true);
      db.prepare("INSERT INTO session_automations(id,session_id,owner_session_id) VALUES ('timer',?,?)").run(CHILD, P);
      db.exec('ALTER TABLE session_automations RENAME COLUMN owner_session_id TO unknown_owner');
    } else {
      db.exec('DROP TABLE session_side_chats; DROP TABLE workspace_parent_links; DROP TABLE chat_parent_links');
    }
    const result = await watchRetire(d, { retire: true, apply: true });
    assert.deepEqual(result.errors, []);
    assert.deepEqual(app.archived, []);
  });
});

test('a dangling child blocks only its parent and explains why no archive was sent', async (t) => {
  const { db, d, app, add } = linkedInventory(t);
  add(ORPHAN);
  db.prepare('UPDATE workspaces SET coordinating_creator_session_id=? WHERE session_id=?').run(GONE, ORPHAN);
  db.prepare('INSERT INTO chat_parent_links(session_id,coordinating_creator_session_id) VALUES (?,?)').run(CHILD, P);
  for (const apply of [false, true]) {
    const result = await watchRetire(d, { retire: true, apply });
    const held = result.retire.find((e) => e.id === P);
    assert.equal(held.what, 'hold');
    assert.match(held.why, /child link/);
    assert.doesNotMatch(held.why, /did not confirm|unconfirmed/i);
    assert.deepEqual(app.archived, apply ? [`w-${ORPHAN}`] : []);
  }
});

test('identity collisions protect parents and hand-off chains through dispatch and the size watch', async (t) => {
  for (const when of ['initial', 'during probe']) for (const relation of ['child', 'successor', 'predecessor']) {
    await t.test(`${relation}: ${when}`, async (t) => {
      const collide = (db) => db.prepare('INSERT OR IGNORE INTO workspace_session_aliases(session_id,workspace_id) VALUES (?,?)')
        .run(relation === 'child' ? CHILD : relation === 'successor' ? S : P, `w-${ORPHAN}`);
      const { home, db, d, app, add } = linkedInventory(t, when === 'initial' ? undefined : collide);
      add(ORPHAN);
      add(S, true);
      sessionHistory(home, S, `Succeeds: ${P}`, { turned: true });
      if (relation === 'child') {
        add(CHILD, true);
        db.prepare('INSERT INTO chat_parent_links(session_id,parent_session_id) VALUES (?,?)').run(CHILD, P);
      }
      if (when === 'initial') collide(db);
      d.historySize = (id) => id === P ? 501 * 1024 * 1024 : 1;
      writeJson(statePath(d, 'oversize'), { sessions: { [P]: { successorId: S, handedOffAt: quiet.updatedAt, to: 'handoff' } } });
      for (const retire of [true, false]) {
        const result = await watchRetire(d, { retire, apply: true, autoHandoff: true });
        assert.deepEqual(result.errors, []);
        assert.ok([...result.retire, ...result.size].some((e) => e.id === P && e.what === 'hold' && e.reason === 'ambiguous-identity'));
        assert.deepEqual(app.archived, []);
        assert.deepEqual(app.sent, []);
      }
    });
  }
});

test('a repeated identifier within one SQL row still identifies a single eligible workspace', async (t) => {
  const { db, d, app } = linkedInventory(t);
  db.prepare('INSERT INTO workspace_session_aliases(session_id,workspace_id) VALUES (?,?)').run(P, `w-${P}`);
  const result = await watchRetire(d, { retire: true, apply: true });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(app.archived, [`w-${P}`]);
});

test('a timer fingerprint does not authorize an ambiguous owner or target', async (t) => {
  for (const endpoint of ['owner', 'target']) for (const when of ['before', 'during probe', 'mixed case before', 'mixed case during probe', 'unique']) {
    await t.test(`${endpoint}: ${when}`, async (t) => {
      for (const apply of [false, true]) {
        const mixed = when.startsWith('mixed case');
        const other = mixed ? 'TIMER-ALIAS' : CHILD;
        const collide = (db) => db.prepare('INSERT OR IGNORE INTO workspace_session_aliases(session_id,workspace_id) VALUES (?,?)').run(other.toLowerCase(), `w-${ORPHAN}`);
        const { db, d, add, home, app } = linkedInventory(t, when.endsWith('during probe') ? collide : undefined);
        if (mixed) {
          add(CHILD.toUpperCase());
          db.prepare('INSERT INTO workspace_session_aliases(session_id,workspace_id) VALUES (?,?)').run('Timer-Alias', `w-${CHILD.toUpperCase()}`);
        } else add(CHILD, true);
        add(ORPHAN);
        add(S, true);
        sessionHistory(home, S, `Succeeds: ${P}`, { turned: true });
        db.prepare(`INSERT INTO session_automations(id,session_id,owner_session_id,prompt,execution,interval,every_minutes,updated_at)
          VALUES ('timer',?,?,'Private duty','session','minutes',30,?)`).run(...(endpoint === 'owner' ? [P, other] : [other, P]), day.updatedAt);
        const options = { predecessor: P, successor: S, why: 'moved' };
        await supersedeCurrentAutomation(d, options);
        if (when.endsWith('before')) collide(db);
        const result = await watchRetire(d, { retire: true, apply });
        assert.deepEqual(result.errors, []);
        const decision = result.retire.find((e) => e.id === P);
        assert.equal(decision?.reason, when === 'unique' ? 'handed-off' : 'ambiguous-identity');
        if (mixed) {
          const disputed = result.retire.find((e) => e.id === CHILD.toUpperCase());
          assert.deepEqual(disputed.identity.keys, ['timer-alias']);
          assert.match(disputed.why, /Timer-Alias/);
          assert.ok(disputed.identity.sources.some((source) => source.sessionId === CHILD.toUpperCase()));
        }
        assert.deepEqual(app.archived, when === 'unique' && apply ? [`w-${P}`] : []);
        if (when !== 'unique') {
          assert.ok(readAutomationSupersessions(d)[P]);
          await assert.rejects(supersedeCurrentAutomation(d, options), { code: 'retire-supersede' });
          assert.doesNotMatch(JSON.stringify(result), /Private duty/);
        }
      }
    });
  }
});

test('a drain target caught in a later reciprocal collision has one hold with both reasons', async (t) => {
  for (const apply of [false, true]) {
    const { d, add, app } = linkedInventory(t, (db) => {
      db.prepare('UPDATE workspaces SET id=? WHERE session_id=?').run(S, P);
      db.prepare('UPDATE workspaces SET id=? WHERE session_id=?').run(P, S);
    });
    add(S);
    d.drainTargets = () => new Set([S]);
    const result = await watchRetire(d, { retire: true, apply });
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.retire.map((e) => e.id).sort(), [P, S]);
    const held = result.retire.find((e) => e.id === S);
    assert.equal(held.reason, 'ambiguous-identity');
    assert.deepEqual(held.alsoHeldFor, ['drain-target']);
    assert.match(held.why, /drain/);
    assert.equal(held.identity.rowCount, 2);
    assert.deepEqual(held.identity.keys, [P, S]);
    assert.equal(held.identity.sources.length, 2);
    assert.ok(result.retire.every((e) => e.what === 'hold' && !e.done));
    assert.deepEqual(app.archived, []);
  }
});

test('a new rival or unresolved claimant during a probe cannot authorize a hand-off', async (t) => {
  for (const variant of ['rival', 'disputed rival', 'disputed unknown', 'disputed unrelated']) await t.test(variant, async (t) => {
    for (const apply of [false, true]) {
      let inserted = false;
      const { db, d, add, home, app } = linkedInventory(t, () => {
        if (inserted) return;
        inserted = true;
        add(CHILD, true);
        const first = variant.endsWith('rival') ? `Succeeds: ${P}` : variant.endsWith('unknown') ? null : 'Other work.';
        sessionHistory(home, CHILD, first, { turned: Boolean(first) });
        if (variant.startsWith('disputed')) db.prepare('INSERT INTO workspace_session_aliases(session_id,workspace_id) VALUES (?,?)').run(CHILD, `w-${ORPHAN}`);
      });
      add(ORPHAN);
      add(S, true);
      sessionHistory(home, S, `Succeeds: ${P}`, { turned: true });
      const result = await watchRetire(d, { retire: true, apply });
      assert.ok(inserted);
      assert.deepEqual(result.errors, []);
      const eligible = variant === 'disputed unrelated';
      assert.equal(result.retire.find((e) => e.id === P)?.what, eligible ? 'archive' : 'hold');
      assert.deepEqual(app.archived, eligible && apply ? [`w-${P}`] : []);
    }
  });
});

test('a disputed child protects its live coordinator without blocking a sibling hand-off', async (t) => {
  for (const apply of [false, true]) {
    const { db, d, add, home, app } = linkedInventory(t);
    add(S, true);
    sessionHistory(home, S, `Succeeds: ${P}`, { turned: true });
    add(ORPHAN);
    add(CHILD, true);
    const parent = 'parent';
    add(parent, true);
    db.prepare('UPDATE workspaces SET coordinating_creator_session_id=? WHERE session_id=?').run(parent, P);
    db.prepare('INSERT INTO chat_parent_links(session_id,coordinating_creator_session_id) VALUES (?,?)').run(CHILD, parent);
    db.prepare('INSERT INTO workspace_session_aliases(session_id,workspace_id) VALUES (?,?)').run(CHILD, `w-${ORPHAN}`);
    const result = await watchRetire(d, { retire: true, apply });
    assert.deepEqual(result.errors, []);
    assert.equal(result.retire.find((e) => e.id === parent)?.reason, 'ambiguous-identity');
    assert.equal(result.retire.find((e) => e.id === P)?.what, 'archive');
    assert.deepEqual(app.archived, apply ? [`w-${P}`] : []);
  }
});

function disputedCoordinator(t, running = false) {
  const fixture = linkedInventory(t);
  const { db, add } = fixture;
  add(CHILD, true);
  add(ORPHAN);
  db.prepare('INSERT INTO workspace_session_aliases(session_id,workspace_id) VALUES (?,?)').run(CHILD, `w-${ORPHAN}`);
  db.prepare('UPDATE workspaces SET coordinating_creator_session_id=? WHERE session_id=?').run(CHILD, P);
  if (running) db.prepare('UPDATE sessions SET is_running=1 WHERE id=?').run(P);
  return fixture;
}

test('a verified hand-off does not need either session’s disputed coordinator', async (t) => {
  for (const retire of [false, true]) for (const apply of [false, true]) {
    const { db, d, add, home, app } = disputedCoordinator(t);
    const parent = retire ? ORPHAN : CHILD;
    db.prepare('UPDATE workspaces SET creator_session_id=?, coordinating_creator_session_id=? WHERE session_id=?')
      .run(parent.toUpperCase(), retire ? `w-${parent}` : parent, P);
    if (retire) db.prepare('INSERT INTO workspace_parent_links(child_workspace_id,parent_workspace_id) VALUES (?,?)')
      .run(`w-${P}`, `W-${parent.toUpperCase()}`);
    add(S, true);
    db.prepare('INSERT INTO chat_parent_links(session_id,coordinating_creator_session_id) VALUES (?,?)').run(S, CHILD);
    sessionHistory(home, S, `Succeeds: ${P}`, { turned: true });
    d.historySize = (id) => id === P ? 501 * 1024 * 1024 : 1;
    writeJson(statePath(d, 'oversize'), { sessions: { [P]: { successorId: S, handedOffAt: quiet.updatedAt, to: 'handoff' } } });
    const result = await watchRetire(d, { retire, apply, autoHandoff: true });
    assert.deepEqual(result.errors, []);
    const actions = [...result.retire, ...result.size];
    assert.deepEqual(actions.filter((e) => e.reason === 'ambiguous-identity').map((e) => e.id).sort(), [CHILD, ORPHAN]);
    assert.deepEqual(actions.filter((e) => e.what === 'archive').map((e) => [e.id, e.successorId, e.done]), [[P, S, apply]]);
    assert.deepEqual(app.archived, apply ? [`w-${P}`] : []);
  }
});

test('structural links still protect a hand-off when either workspace ID changes case', async (t) => {
  for (const child of [`w-${P}`, `W-${P.toUpperCase()}`]) for (const parent of [`W-${ORPHAN.toUpperCase()}`, 'missing', `w-${S}`]) {
    const { db, d, add, home, app } = disputedCoordinator(t);
    add(S);
    sessionHistory(home, S, `Succeeds: ${P}`, { turned: true });
    db.prepare('UPDATE workspaces SET coordinating_creator_session_id=? WHERE session_id=?').run(ORPHAN, P);
    db.prepare('INSERT INTO workspace_parent_links(child_workspace_id,parent_workspace_id) VALUES (?,?)').run(child, parent);
    const eligible = parent === `W-${ORPHAN.toUpperCase()}`;
    for (const apply of [false, true]) {
      const result = await watchRetire(d, { retire: true, apply });
      assert.deepEqual(result.errors, []);
      assert.equal(result.retire.some((e) => e.what === 'archive' && e.id === P), eligible, `${child} to ${parent}`);
      assert.deepEqual(app.archived, apply && eligible ? [`w-${P}`] : []);
    }
  }
});

test('a new dispute after archive withholds the child list from the successor', async (t) => {
  for (const collide of [false, true]) {
    const { db, d, home, add, app } = disputedCoordinator(t);
    add(S, true);
    add('idle', true);
    db.prepare("INSERT INTO chat_parent_links(session_id,coordinating_creator_session_id) VALUES ('idle',?)").run(P);
    sessionHistory(home, S, `Succeeds: ${P}`, { turned: true });
    const { sql, exchange } = d;
    d.sql = async (query) => {
      if (query.includes('s.model IS NOT NULL')) {
        if (collide) db.prepare('INSERT INTO workspace_session_aliases(session_id,workspace_id) VALUES (?,?)').run(S, `w-${ORPHAN}`);
        return [];
      }
      return sql(query);
    };
    d.exchange = (frames, options) => frames[0].type === 'send_message' ? app.exchange(frames) : exchange(frames, options);
    const result = await watchRetire(d, { retire: true, apply: true });
    assert.deepEqual(result.errors, []);
    assert.deepEqual(app.archived, [`w-${P}`]);
    assert.deepEqual(app.sent.map((m) => m.id), collide ? [] : [S]);
  }
});

test('a running child can checkpoint and receive reports while its coordinator is disputed', async (t) => {
  const { db, d, add } = disputedCoordinator(t, true);
  add(S, true, true);
  db.prepare('INSERT INTO chat_parent_links(session_id,coordinating_creator_session_id) VALUES (?,?)').run(S, P);
  d.exchange = async (frames) => frames.flatMap((m) => activityReply(m, { is_running: true }));
  d.historySize = (id) => (id === S ? 401 : id === P ? 501 : 1) * 1024 * 1024;
  const sent = [];
  d.send = async (id, text) => { sent.push({ id, text }); return { ok: true }; };
  const plan = await watchRetire(d);
  const reminder = plan.size.find((e) => e.what === 'ask' && e.id === P);
  assert.deepEqual(reminder?.to, [P]);
  assert.match(reminder.why, /checkpoint/);
  assert.deepEqual(sent, []);
  const result = await watchRetire(d, { apply: true, autoHandoff: true });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.size.filter((e) => e.reason === 'ambiguous-identity').map((e) => e.id).sort(), [CHILD, ORPHAN]);
  assert.deepEqual(sent.map((m) => m.id), [P, S, P]);
  assert.match(sent.at(-1).text, /checkpoint.*coordinator/i);
  assert.doesNotMatch(sent.at(-1).text, /start a fresh successor/i);
  assert.equal(readOversize(d)[P].to, P);
  await watchRetire(d, { apply: true });
  assert.equal(sent.length, 3);
  db.exec('DELETE FROM workspace_session_aliases');
  await watchRetire(d, { apply: true });
  assert.deepEqual(sent.slice(3).map((m) => m.id), [CHILD, P]);
});

test('a checkpoint below the cap never authorizes retirement of a drain', async (t) => {
  for (const ok of [false, true]) {
    const { db, d, add, home, app } = disputedCoordinator(t, true);
    d.drainTargets = () => new Set([P]);
    d.historySize = (id) => id === P ? 401 * 1024 * 1024 : 1;
    const { exchange } = d;
    d.exchange = async (frames) => frames.flatMap((m) => activityReply(m, { is_running: true }));
    d.send = async () => ({ ok });
    const reminder = await watchRetire(d, { apply: true });
    assert.equal(reminder.size.find((e) => e.what === 'soft-ask')?.done, ok);
    d.exchange = exchange;
    db.prepare('UPDATE sessions SET is_running=0 WHERE id=?').run(P);
    add(S, true);
    sessionHistory(home, S, `Succeeds: ${P}`, { turned: true });
    const result = await watchRetire(d, { apply: true, retire: true });
    assert.deepEqual(result.errors, []);
    assert.equal(result.retire.find((e) => e.id === P)?.reason, 'drain-target');
    assert.deepEqual(app.archived, []);
  }
});

test('an unanswered probe under a disputed coordinator alerts the owner without messaging the child', async (t) => {
  const { db, d } = disputedCoordinator(t, true);
  d.historySize = (id) => id === P ? 501 * 1024 * 1024 : 1;
  d.exchange = async () => [];
  const told = [], sent = [];
  d.tell = async (text) => { told.push(text); return { ok: true }; };
  d.send = async (id) => { sent.push(id); return { ok: true }; };
  const result = await watchRetire(d, { apply: true, autoHandoff: true });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(sent, []);
  assert.match(told[0], /check its activity/);
  assert.equal(readOversize(d)[P].to, 'owner');
  await watchRetire(d, { apply: true });
  assert.equal(told.length, 1);
  d.exchange = async (frames) => frames.flatMap((m) => activityReply(m, { is_running: true }));
  await watchRetire(d, { apply: true });
  assert.deepEqual(sent, [P]);
  db.exec('DELETE FROM workspace_session_aliases');
  await watchRetire(d, { apply: true });
  assert.deepEqual(sent, [P, CHILD, P]);
});

test('a live coordinator keeps its child out of orphan retirement in either case', async (t) => {
  const { db, d } = disputedCoordinator(t);
  for (const id of [CHILD, CHILD.toUpperCase(), ORPHAN, `w-${ORPHAN}`, `W-${ORPHAN.toUpperCase()}`]) {
    db.prepare('UPDATE workspaces SET coordinating_creator_session_id=? WHERE session_id=?').run(id, P);
    const result = await watchRetire(d, { retire: true });
    assert.deepEqual(result.errors, []);
    assert.equal(result.report.workspaces.find((r) => r.sessionId === P).reason, 'live-coordinator');
    assert.deepEqual(result.retire.map((e) => e.id).sort(), [CHILD, ORPHAN]);
  }
});

test('an existing disputed session can first claim the coordinator during an activity probe', async (t) => {
  for (const replacement of [false, true]) {
    const { home, db, d, add } = linkedInventory(t, () => {
      sessionHistory(home, CHILD, replacement ? `Succeeds: ${GONE}` : 'Other work.', { turned: true });
    });
    add(CHILD, true);
    add(ORPHAN);
    sessionHistory(home, CHILD, null);
    db.prepare('INSERT INTO workspace_session_aliases(session_id,workspace_id) VALUES (?,?)').run(CHILD, `w-${ORPHAN}`);
    d.historySize = (id) => id === P ? 501 * 1024 * 1024 : 1;
    const handedOff = [];
    d.handoff = async (row) => { handedOff.push(row.id); return { ok: true, successor_id: S }; };
    const result = await watchRetire(d, { apply: true, autoHandoff: true });
    assert.deepEqual(result.errors, []);
    assert.deepEqual(handedOff, replacement ? [] : [P]);
  }
});

test('the watch rechecks after model selection and before each cold hand-off write', async (t) => {
  for (const [boundary, fault] of [['model'], ['create_session', 'collision'], ['send_message', 'collision'],
    ['create_session', 'read'], ['send_message', 'read'], ['send_message', 'schedule'], ['unchanged']]) await t.test(`${boundary} ${fault ?? ''}`, async (t) => {
    const { home, db, d, add } = linkedInventory(t);
    process.env.DESK_DRAINS_DIR = home;
    t.after(() => { delete process.env.DESK_DRAINS_DIR; });
    const running = boundary === 'model';
    add(CHILD);
    if (running) {
      add(S, true);
      db.prepare('UPDATE sessions SET is_running=1 WHERE id=?').run(P);
      db.prepare('UPDATE workspaces SET coordinating_creator_session_id=? WHERE session_id=?').run(S, P);
    } else {
      db.prepare('DELETE FROM workspaces WHERE session_id=?').run(P);
      db.prepare("UPDATE sessions SET session_type='general_chat' WHERE id=?").run(P);
    }
    const collide = (id) => db.prepare('INSERT OR IGNORE INTO workspace_session_aliases(session_id,workspace_id) VALUES (?,?)').run(id, `w-${CHILD}`);
    const { sql } = d;
    let failRead = false;
    d.sql = async (query) => {
      if (failRead && query.includes('AS live_ids')) { failRead = false; throw new Error('database busy'); }
      if (running && query.includes('s.model IS NOT NULL')) collide(S);
      if (query.includes('s.permission_mode')) return [{ id: P, session_type: 'general_chat', permission_mode: 'manual' }];
      if (query.includes('s.model IS NOT NULL')) return [];
      return sql(query);
    };
    const writes = [];
    let repaired = false;
    if (boundary === 'create_session') writeJson(statePath(d, 'oversize'), { sessions: { [P]: { nudgedAt: quiet.updatedAt, scheduleNotice: 'previous' } } });
    const reply = copilotReplies({ chats: [{ id: P, permissionMode: 'manual' }] });
    d.historySize = (id) => id === P ? 501 * 1024 * 1024 : 1;
    d.exchange = async (frames, options) => {
      if (!repaired && frames[0].type === boundary) {
        if (fault === 'read') failRead = true;
        else if (fault === 'schedule') writeJson(path.join(home, 'schedules.json'), { schedules: [{ name: 'Builds', session: P }] });
        else collide(P);
      }
      if (options?.beforeSend && !await options.beforeSend()) return [];
      for (const frame of frames) if (['create_session', 'send_message'].includes(frame.type)) writes.push(frame.type);
      return frames.flatMap((m) => reply(m) ?? activityReply(m, { is_running: running }));
    };
    d.exchange.supportsBeforeSend = true;
    const result = await watchRetire(d, { apply: true, autoHandoff: true });
    assert.deepEqual(result.errors, []);
    assert.deepEqual(writes, boundary === 'unchanged' ? ['create_session', 'send_message'] : boundary === 'send_message' ? ['create_session'] : []);
    assert.equal(result.size.some((e) => e.what === 'handoff' && e.done), boundary === 'unchanged');
    if (boundary === 'create_session' || boundary === 'send_message') {
      const error = result.size.find((e) => e.what === 'handoff').error;
      assert.doesNotMatch(error, /unknown|timed out/);
      assert.match(error, boundary === 'create_session' ? /no successor was created/i : /chat-session-.*kickoff was not sent/i);
      repaired = true;
      db.exec('DELETE FROM workspace_session_aliases');
      if (fault === 'schedule') writeJson(path.join(home, 'schedules.json'), { schedules: [] });
      await watchRetire(d, { apply: true, autoHandoff: true });
      assert.deepEqual(writes, boundary === 'create_session' ? ['create_session', 'send_message'] : ['create_session']);
    }
  });
});

test('only a disputed coordinator, not a structural parent, prevents a cold hand-off', async (t) => {
  for (const relation of ['creator', 'coordinator', 'late coordinator', 'replacement', 'late replacement', 'late report']) await t.test(relation, async (t) => {
    let added = false;
    const collide = () => {
      if (added) return;
      added = true;
      add(CHILD, true);
      add(ORPHAN);
      db.prepare('INSERT INTO workspace_session_aliases(session_id,workspace_id) VALUES (?,?)').run(CHILD, `w-${ORPHAN}`);
      if (relation.endsWith('replacement')) sessionHistory(home, CHILD, `Succeeds: ${GONE}`, { turned: true });
    };
    const late = relation.startsWith('late');
    const { home, db, d, add, app } = linkedInventory(t, late ? collide : undefined);
    if (!late) collide();
    if (relation === 'creator') db.prepare('UPDATE workspaces SET creator_session_id=?, coordinating_creator_session_id=NULL WHERE session_id=?').run(CHILD, P);
    if (relation === 'late report') reportedTo(home, CHILD);
    if (relation.endsWith('coordinator')) db.prepare('UPDATE workspaces SET coordinating_creator_session_id=? WHERE session_id=?').run(CHILD.toUpperCase(), P);
    d.historySize = (id) => id === P ? 501 * 1024 * 1024 : 1;
    const handedOff = [], sent = [];
    d.handoff = async (row) => { handedOff.push(row.id); return { ok: true, successor_id: S }; };
    d.send = async (id) => { sent.push(id); return { ok: true }; };
    const result = await watchRetire(d, { apply: true, autoHandoff: true });
    assert.deepEqual(result.errors, []);
    assert.deepEqual(handedOff, relation === 'creator' ? [P] : []);
    assert.equal(result.size.some((e) => e.id === P && e.reason === 'ambiguous-identity'), relation !== 'creator');
    assert.deepEqual(sent, []);
    assert.deepEqual(app.archived, []);
  });
});

test('reciprocal session and workspace matches report both keys without counting either workspace twice', async (t) => {
  const { db, d, add, app } = linkedInventory(t);
  add(S);
  for (const [id, workspace] of [[P, S], [S, P]]) {
    db.prepare('UPDATE workspaces SET id=? WHERE session_id=?').run(workspace, id);
    db.prepare('UPDATE workspace_repo_contexts SET workspace_id=? WHERE workspace_id=?').run(workspace, `w-${id}`);
  }
  for (const apply of [false, true]) {
    const result = await watchRetire(d, { retire: true, apply });
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.retire.map((e) => e.id).sort(), [P, S]);
    for (const entry of result.retire) {
      assert.equal(entry.reason, 'ambiguous-identity');
      assert.equal(entry.identity.rowCount, 2);
      assert.equal(entry.identity.sources.length, 2);
      assert.deepEqual(entry.identity.keys, [P, S]);
      for (const source of entry.identity.sources) {
        assert.deepEqual(source.matches[source.sessionId], ['sessions.id', 'workspaces.session_id']);
        assert.deepEqual(source.matches[source.workspaceId], ['workspaces.id']);
      }
    }
    assert.deepEqual(app.archived, []);
  }
});

test('a shared archived parent with older lineage does not spread a collision between independent orphans', async (t) => {
  const { db, d, app, add } = linkedInventory(t);
  add(ORPHAN);
  add(CHILD);
  db.prepare('UPDATE workspaces SET coordinating_creator_session_id=? WHERE session_id=?').run(GONE, ORPHAN);
  db.prepare('INSERT INTO workspace_session_aliases(session_id,workspace_id) VALUES (?,?)').run(CHILD, `w-${ORPHAN}`);
  writeJson(statePath(d, 'lineage'), { sessions: { [GONE]: { predecessor: S, marker: 'structured', turned: true } } });
  const result = await watchRetire(d, { apply: true, retire: true });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(app.archived, [`w-${P}`]);
  assert.deepEqual(result.retire.filter((e) => e.reason === 'ambiguous-identity').map((e) => e.id).sort(), [CHILD, ORPHAN]);
});

function reportedTo(home, id) {
  writeHistory(home, P, [
    { type: 'session.start', data: { sessionId: P } },
    { type: 'user.message', data: { content: 'Report back.' } },
    { type: 'assistant.turn_start' },
    { type: 'assistant.message', data: { toolRequests: [{ name: 'send_session_message', arguments: { session_id: id } }] } },
    { type: 'assistant.turn_end' },
    { type: 'assistant.turn_start' },
    { type: 'assistant.message', data: { content: 'Reported.' } },
    { type: 'assistant.turn_end' },
  ]);
}

test('the size watch cannot treat a disputed reporting target as a missing coordinator', async (t) => {
  for (const [late, running, mb] of [[false, false, 501], [true, false, 501], [true, true, 401], [true, true, 501]]) {
    const { home, db, d, add } = linkedInventory(t);
    add(S, true);
    add(CHILD);
    const collide = () => db.prepare('INSERT INTO workspace_session_aliases(session_id,workspace_id) VALUES (?,?)').run(S, `w-${CHILD}`);
    if (!late) collide();
    reportedTo(home, S);
    if (running) {
      db.prepare('UPDATE sessions SET is_running=1 WHERE id=?').run(P);
      d.exchange = async (frames) => frames.flatMap((m) => activityReply(m, { is_running: true }));
    }
    d.historySize = (id) => id === P ? mb * 1024 * 1024 : 1;
    const handoffs = [], sent = [];
    d.send = async (id) => { sent.push(id); collide(); return { ok: running, error: 'unreachable' }; };
    d.handoff = async (row) => { handoffs.push(row.id); return { ok: true, successor_id: ORPHAN }; };
    const result = await watchRetire(d, { apply: true, autoHandoff: true });
    assert.deepEqual(result.errors, []);
    assert.deepEqual(handoffs, []);
    assert.deepEqual(sent, late ? [S] : []);
    if (!running) assert.ok(result.size.some((e) => e.id === P && e.reason === 'ambiguous-identity'));
    assert.doesNotMatch(renderRetire(result), /handed off instead/);
  }
});

test('the size watch checks identities after the schedule lookup', async (t) => {
  for (const [running, mb, target] of [[true, 401, S], [true, 501, S], [false, 501, P]]) {
    const { home, db, d, add } = linkedInventory(t);
    process.env.DESK_DRAINS_DIR = home;
    t.after(() => { delete process.env.DESK_DRAINS_DIR; });
    writeJson(path.join(home, 'schedules.json'), { schedules: [{ name: 'Builds', session: 'unlisted' }] });
    add(CHILD);
    if (running) {
      add(S, true);
      db.prepare('UPDATE sessions SET is_running=1 WHERE id=?').run(P);
      db.prepare('UPDATE workspaces SET coordinating_creator_session_id=? WHERE session_id=?').run(S, P);
      d.exchange = async (frames) => frames.flatMap((m) => activityReply(m, { is_running: true }));
    }
    const { sql } = d;
    let lookups = 0;
    d.sql = async (query) => {
      if (query.includes('AS alias_id') && query.includes('unlisted') && ++lookups === (running ? 1 : 2)) {
        db.prepare('INSERT INTO workspace_session_aliases(session_id,workspace_id) VALUES (?,?)').run(target, `w-${CHILD}`);
      }
      return sql(query);
    };
    d.historySize = (id) => id === P ? mb * 1024 * 1024 : 1;
    const handedOff = [], sent = [];
    d.handoff = async (row) => { handedOff.push(row.id); return { ok: true, successor_id: S }; };
    d.send = async (id) => { sent.push(id); return { ok: true }; };
    const result = await watchRetire(d, { apply: true, autoHandoff: true });
    assert.deepEqual(result.errors, []);
    assert.ok(lookups >= (running ? 1 : 2));
    assert.deepEqual(sent, running ? [P] : []);
    assert.deepEqual(handedOff, []);
  }
});

test('a collision introduced while another oversized session hands off stops the queued hand-off', async (t) => {
  const { db, d, add } = linkedInventory(t);
  add(S);
  add(CHILD);
  d.historySize = (id) => [P, S].includes(id) ? 501 * 1024 * 1024 : 1;
  const handedOff = [];
  d.handoff = async (row) => {
    handedOff.push(row.id);
    db.prepare('INSERT INTO workspace_session_aliases(session_id,workspace_id) VALUES (?,?)').run(row.id === P ? S : P, `w-${CHILD}`);
    return { ok: true, successor_id: ORPHAN };
  };
  const result = await watchRetire(d, { apply: true, autoHandoff: true });
  assert.equal(handedOff.length, 1);
  assert.ok(result.size.some((e) => e.id === (handedOff[0] === P ? S : P) && e.reason === 'ambiguous-identity'));
});

test('a collision while nudging the coordinator prevents sending to a disputed session', async (t) => {
  const { db, d, add } = linkedInventory(t);
  add(S, true, true);
  add(CHILD);
  db.prepare('INSERT INTO chat_parent_links(session_id,coordinating_creator_session_id) VALUES (?,?)').run(S, P);
  d.exchange = async (messages) => messages.flatMap((m) => activityReply(m, { is_running: m.session_id === S }));
  d.historySize = (id) => id === S ? 401 * 1024 * 1024 : 1;
  const sent = [];
  d.send = async (id) => {
    sent.push(id);
    db.prepare('INSERT OR IGNORE INTO workspace_session_aliases(session_id,workspace_id) VALUES (?,?)').run(S, `w-${CHILD}`);
    return { ok: true };
  };
  const result = await watchRetire(d, { apply: true });
  assert.deepEqual(sent, [P]);
  assert.ok(result.size.some((e) => e.id === S && e.reason === 'ambiguous-identity'));
});

test('retirement rechecks the app and checkout when a GitHub lookup returns', async (t) => {
  for (const change of ['message queued', 'runtime busy', 'checkout dirty', 'new stash', 'different HEAD', 'branch changed']) {
    await t.test(change, async (t) => {
      let changed = false;
      const { d, app } = inventory(t, { reply(m) {
        if (changed && change === 'message queued' && m.type === 'get_session_queue') {
          return [{ ...m, type: 'session_queue', data: { items: [{ kind: 'message' }] } }];
        }
        if (changed && change === 'runtime busy' && m.type === 'probe_session_liveness') return activityReply(m, { is_running: true });
      } });
      const { git, gh } = d.landDeps;
      d.landDeps.gh = async (...args) => { changed = true; return gh(...args); };
      d.landDeps.git = async (cwd, args) => {
        if (changed) {
          const result = { 'checkout dirty': ['status', ' M file'], 'new stash': ['stash', 'On work: saved'],
            'different HEAD': ['rev-parse HEAD', PUSHED], 'branch changed': ['symbolic-ref', 'other'] }[change];
          if (result && args.join(' ').startsWith(result[0])) return { code: 0, stdout: result[1] };
        }
        return git(cwd, args);
      };
      for (const apply of [false, true]) {
        changed = false;
        const r = await watchRetire(d, { retire: true, apply });
        assert.ok(changed);
        assert.equal(r.retire[0].what, 'hold');
      }
      assert.deepEqual(app.archived, []);
    });
  }
});

test('a running successor needs a completed response to its hand-off and a known empty queue', async (t) => {
  for (const scenario of ['lone turn end', 'unrelated answer', 'pending permission', 'missing queue', 'queued work', 'completed hand-off']) {
    await t.test(scenario, async (t) => {
      const { home, db, add, d, app } = inventory(t, { reply(m) {
        if (m.session_id !== S) return null;
        if (m.type === 'get_session_queue' && scenario === 'missing queue') return [];
        if (m.type === 'get_session_queue' && scenario === 'queued work') return [{ ...m, type: 'session_queue', data: { items: [{ kind: 'message' }] } }];
        return activityReply(m, { is_running: true });
      } });
      add(S, null, `Succeeds: ${P}`);
      db.prepare('UPDATE sessions SET is_running=1 WHERE id=?').run(S);
      if (scenario === 'pending permission') fs.appendFileSync(d.historyPath(S), `${JSON.stringify({
        type: 'permission.requested', data: { requestId: 'q' }, timestamp: iso(NOW),
      })}\n`);
      if (scenario === 'lone turn end' || scenario === 'unrelated answer') writeHistory(home, S, [
        { type: 'user.message', data: { content: `Succeeds: ${P}`, interactionId: 'transfer' } },
        ...(scenario === 'unrelated answer' ? [
          { type: 'user.message', data: { content: 'Different job.', interactionId: 'other' } },
          { type: 'assistant.turn_start', data: { interactionId: 'other' } },
          { type: 'assistant.message', data: { interactionId: 'other', content: 'Done.' } },
        ] : []),
        { type: 'assistant.turn_end' },
      ]);
      const result = await watchRetire(d, { retire: true, apply: true });
      assert.deepEqual(result.errors, []);
      assert.deepEqual(app.archived, scenario === 'completed hand-off' ? ['workspace'] : []);
    });
  }
});

test('a later archived claimant cannot hide the live replacement coordinator', async (t) => {
  const { db, d, add, app } = inventory(t);
  add(S, null, `Succeeds: ${GONE}`);
  db.prepare('INSERT INTO sessions(id, archived_at) VALUES (?, ?)').run(CHILD, iso(NOW));
  writeJson(statePath(d, 'lineage'), { sessions: { [CHILD]: { predecessor: GONE, marker: 'structured', turned: true, at: iso(NOW - 1000) } } });
  for (const apply of [false, true]) {
    const result = await watchRetire(d, { retire: true, apply });
    assert.deepEqual(result.retire.filter((e) => e.what === 'archive'), []);
  }
  assert.deepEqual(app.archived, []);
});

test('orphan checks follow a live claim through archived histories, including an unrecorded intermediate hop', async (t) => {
  for (const scenario of ['replacement', 'unresolved', 'cycle', 'unrelated']) await t.test(scenario, async (t) => {
    const { home, db, d, app, add } = inventory(t);
    db.prepare('INSERT INTO sessions(id, archived_at) VALUES (?, ?)').run(CHILD, iso(NOW - 1000));
    add(S, null, `Succeeds: ${CHILD}`);
    if (scenario !== 'unresolved') {
      const first = scenario === 'unrelated' ? 'Another job.' : `Succeeds: ${scenario === 'cycle' ? S : GONE}`;
      sessionHistory(home, CHILD, first, { turned: true });
    }
    for (const apply of [false, true]) {
      const result = await watchRetire(d, { retire: true, apply });
      assert.deepEqual(result.errors, []);
      const decision = result.retire.find((e) => e.id === P);
      assert.equal(decision.what, scenario === 'unrelated' ? 'archive' : 'hold');
      if (scenario === 'replacement') assert.match(decision.why, /replacement coordinator/);
      if (scenario === 'unresolved') assert.match(decision.why, /first message.*cccccccc/);
      if (scenario === 'cycle') assert.match(decision.why, /cycle/);
    }
    assert.deepEqual(app.archived, scenario === 'unrelated' ? ['workspace'] : []);
  });
});

test('a missing claimant in a mixed inventory holds orphans individually while verified hand-offs and size notices proceed', async (t) => {
  const { home, db, d, app, add, frames } = inventory(t);
  add(CHILD, GONE);
  db.prepare('UPDATE sessions SET updated_at=? WHERE id=?').run(day.updatedAt, CHILD);
  sessionHistory(home, CHILD, 'Another orphan.', { turned: true, at: NOW - 2 * 86400_000 });
  add(ORPHAN, null, 'Hand this job over.');
  add(S, null, `Succeeds: ${ORPHAN}`);
  db.prepare("INSERT INTO sessions(id, updated_at, execution_location) VALUES (?, ?, 'cloud')").run(RIVAL, quiet.updatedAt);
  add('large');
  const size = d.historySize;
  d.historySize = (id) => id === 'large' ? 501 * 1024 * 1024 : size(id);
  const notices = [];
  d.tell = async (text) => { notices.push(text); return { ok: true }; };
  const historyPath = d.historyPath;
  let attempts = 0;
  d.historyPath = (id) => { if (id === RIVAL) attempts++; return historyPath(id); };
  for (const apply of [false, true]) {
    attempts = 0;
    const result = await watchRetire(d, { retire: true, apply });
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.retire.filter((e) => e.what === 'archive').map((e) => [e.id, e.reason, e.done]), [[ORPHAN, 'handed-off', apply]]);
    for (const id of [P, CHILD]) {
      const kept = result.retire.find((e) => e.id === id);
      assert.equal(kept.what, 'hold');
      assert.match(kept.why, /first message.*99999999/);
    }
    assert.ok(attempts <= 2, `read a missing claimant ${attempts} times`);
    assert.deepEqual(result.size.map((e) => [e.what, e.done]), [['flag', apply], ['owner', apply]]);
    assert.deepEqual(app.archived, apply ? [ORPHAN] : []);
    assert.equal(notices.length, apply ? 1 : 0);
  }
  assert.deepEqual(frames.filter((m) => /^list_/.test(m.type)), []);
});

test('restoring a replacement coordinator during the PR check keeps the child', async (t) => {
  for (const apply of [false, true]) {
    const { db, d, app, add } = inventory(t);
    add(S, null, `Succeeds: ${GONE}`);
    db.prepare('UPDATE sessions SET archived_at=? WHERE id=?').run(iso(NOW - 1000), S);
    writeJson(statePath(d, 'lineage'), { sessions: { [S]: { predecessor: GONE, marker: 'structured', turned: true, at: quiet.updatedAt } } });
    let restored = false;
    d.landDeps.gh = async () => {
      restored = db.prepare('UPDATE sessions SET archived_at=NULL WHERE id=?').run(S).changes === 1;
      return { code: 0, stdout: '[]' };
    };
    const result = await watchRetire(d, { retire: true, apply });
    assert.ok(restored);
    assert.deepEqual(result.errors, []);
    assert.equal(result.retire[0].what, 'hold');
    assert.deepEqual(app.archived, []);
  }
});

test('a fresh ownership claim by an already listed coordinator also keeps the child', async (t) => {
  const { d, app, add } = inventory(t);
  add(S);
  d.landDeps.gh = async () => {
    writeJson(statePath(d, 'lineage'), { sessions: { [S]: { predecessor: GONE, marker: 'structured', turned: true, at: iso(NOW) } } });
    return { code: 0, stdout: '[]' };
  };
  const result = await watchRetire(d, { retire: true, apply: true });
  assert.equal(result.retire[0].what, 'hold');
  assert.deepEqual(app.archived, []);
});

test('orphan dispatch needs current claimant histories, records and workspace aliases', async (t) => {
  for (const change of ['first message', 'workspace alias', 'unreadable lineage', 'unreadable successions', 'removed records', 'missing history', 'unresolved first message', 'first message outside the window', 'unrelated first message']) {
    await t.test(change, async (t) => {
      const { home, db, d, app, add } = inventory(t);
      add(S);
      if (change.includes('first message')) sessionHistory(home, S, null);
      if (change === 'workspace alias') {
        db.prepare("UPDATE sessions SET session_type='project' WHERE id=?").run(S);
        db.prepare("INSERT INTO workspaces(id, session_id, updated_at) VALUES ('other', ?, ?)").run(S, quiet.updatedAt);
        writeJson(statePath(d, 'lineage'), { sessions: { [CHILD]: { predecessor: GONE, marker: 'structured', turned: true, at: quiet.updatedAt } } });
      }
      d.landDeps.gh = async () => {
        if (change === 'first message') sessionHistory(home, S, `Succeeds: ${GONE}`);
        if (change === 'first message outside the window') sessionHistory(home, S, 'x'.repeat(128 * 1024));
        if (change === 'unrelated first message') sessionHistory(home, S, 'Another job.');
        if (change === 'workspace alias') db.prepare("INSERT INTO workspace_session_aliases VALUES ('other', ?)").run(CHILD);
        if (change === 'unreadable lineage') fs.writeFileSync(statePath(d, 'lineage'), '{');
        if (change === 'unreadable successions') fs.writeFileSync(statePath(d, 'successions'), '{"sessions":null}');
        if (change === 'removed records') fs.unlinkSync(statePath(d, 'lineage'));
        if (change === 'missing history') fs.unlinkSync(d.historyPath(S));
        return { code: 0, stdout: '[]' };
      };
      const result = await watchRetire(d, { retire: true, apply: true });
      assert.equal(result.retire[0].what, change === 'unrelated first message' ? 'archive' : 'hold');
      assert.deepEqual(app.archived, change === 'unrelated first message' ? ['workspace'] : []);
    });
  }
});

test('only an identified, intact kickoff can rule out a replacement coordinator', async (t) => {
  for (const change of ['foreign resume', 'missing identity', 'empty kickoff', 'damaged UTF-8', 'incomplete marker', 'identified unrelated kickoff']) {
    await t.test(change, async (t) => {
      const { home, d, app, add } = inventory(t);
      add(S);
      d.landDeps.gh = async () => {
        const marker = `Succeeds: ${GONE}`;
        const text = change === 'empty kickoff' ? '  ' : change === 'damaged UTF-8' ? marker
          : change === 'incomplete marker' ? marker.slice(0, -1) : 'Unrelated work.';
        const file = writeHistory(home, S, [
          { type: 'session.resume', data: { sessionId: change === 'foreign resume' ? CHILD : change === 'missing identity' ? null : S } },
          { type: 'user.message', data: { content: text } },
        ]);
        if (change === 'damaged UTF-8') {
          const bytes = fs.readFileSync(file);
          bytes[bytes.indexOf(marker) + 1] = 0xff;
          fs.writeFileSync(file, bytes);
        }
        return { code: 0, stdout: '[]' };
      };
      const result = await watchRetire(d, { retire: true, apply: true });
      const eligible = change === 'identified unrelated kickoff';
      assert.equal(result.retire[0].what, eligible ? 'archive' : 'hold');
      assert.deepEqual(app.archived, eligible ? ['workspace'] : []);
    });
  }
});

test('legacy claims resolve archived predecessors recorded only as lineage values, unless the prefix is ambiguous', async (t) => {
  for (const ambiguous of [false, true]) {
    const { home, d, app, add } = inventory(t);
    sessionHistory(home, ORPHAN, 'An unrelated archived root.', { turned: true });
    const old = ambiguous ? ORPHAN.slice(0, 8) : ORPHAN;
    add(S, null, `You are the successor of ${old}.`);
    const sessions = { [CHILD]: { predecessor: ORPHAN, marker: 'structured', turned: true, at: quiet.updatedAt } };
    if (ambiguous) sessions[RIVAL] = { predecessor: `${old}-1111-4000-8000-000000000001`, marker: 'structured' };
    writeJson(statePath(d, 'lineage'), { sessions });
    for (const apply of [false, true]) {
      const result = await watchRetire(d, { retire: true, apply });
      assert.equal(result.retire[0].what, ambiguous ? 'hold' : 'archive');
    }
    assert.deepEqual(app.archived, ambiguous ? [] : ['workspace']);
  }
});

test('a running session over 300 MB receives one handover ask through the verified fake socket', async (t) => {
  for (const type of ['command_result', 'session_queue']) {
    await t.test(type, async (t) => {
      const { home, db, d } = inventory(t);
      db.prepare('UPDATE sessions SET is_running = 1 WHERE id = ?').run(P);
      const tail = fs.readFileSync(d.historyPath(P), 'utf8');
      sparseHistory(home, P, 301 * 1024 * 1024, `\n${tail}`);
      const app = await startFakeApp(home, { turns: true, drop: [P], reply: (m) => {
        if (m.type === 'get_session_queue') return [{ type, request_id: m.request_id,
          data: { items: [], in_flight_steering_count: 0, steering_messages: [] } }];
        return m.type === 'send_message' ? null : activityReply(m, { is_running: true });
      } });
      t.after(() => app.close());
      // Sends use the fake app's default acknowledgement and synthetic history write.
      d.exchange = deps({ copilotHome: home }).exchange;
      const first = await watchRetire(d, { apply: true });
      assert.deepEqual(first.errors, []);
      assert.deepEqual(first.size.map((e) => [e.what, e.id, e.done]), [['soft-ask', P, true]]);
      const [ask] = app.received.filter((m) => m.type === 'send_message');
      assert.equal(ask.session_id, P);
      assert.match(ask.prompt, /301 MB/);
      assert.ok(d.history(P).lines.some((line) => line.includes(JSON.stringify(ask.prompt))));
      assert.equal(readOversize(d)[P].softNudgedAt, new Date(NOW).toISOString());
      assert.deepEqual((await watchRetire(d, { apply: true })).size, []);
      assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
      assert.ok(app.received.some((m) => m.type === 'get_session_queue' && m.session_id === P));
      assert.ok(app.received.some((m) => m.type === 'probe_session_liveness' && m.session_id === P));
      assert.ok(app.received.every((m) => !m.type.startsWith('archive_')));
    });
  }
});

test('steering, concurrent activity and failed sends do not record a 300 MB handover ask', async (t) => {
  for (const scenario of ['steering count', 'steering message', 'runtime changed', 'inventory changed', 'send failed']) {
    await t.test(scenario, async (t) => {
      const { home, db, d, frames } = inventory(t, { reply: (m, db) => {
        if (m.type === 'get_session_queue') {
          if (scenario === 'inventory changed') db.prepare('UPDATE sessions SET was_interrupted = 1 WHERE id = ?').run(P);
          return [{ type: 'command_result', request_id: m.request_id, session_id: m.session_id,
            data: { items: [], in_flight_steering_count: scenario === 'steering count' ? 1 : 0,
              steering_messages: scenario === 'steering message' ? [{ text: 'Continue work' }] : [] } }];
        }
        if (m.type === 'send_message') return [{ type: 'error', request_id: m.request_id, message: 'send refused' }];
        return activityReply(m, { is_running: true, awaiting_user_input: scenario === 'runtime changed' });
      } });
      db.prepare('UPDATE sessions SET is_running = 1 WHERE id = ?').run(P);
      sparseHistory(home, P, 301 * 1024 * 1024, '\n');
      const result = await watchRetire(d, { apply: true });
      assert.deepEqual(result.errors, []);
      assert.deepEqual(result.size, []);
      assert.equal(readOversize(d)[P]?.softNudgedAt, undefined);
      assert.equal(frames.filter((m) => m.type === 'send_message').length, scenario === 'send failed' ? 1 : 0);
      assert.ok(frames.every((m) => !m.type.startsWith('archive_')));
    });
  }
});

test('an oversized session whose runtime started before the history tail is reported without an automatic archive', async (t) => {
  const { d, home, app } = inventory(t);
  const at = NOW - 2 * 86400_000;
  const events = [{ type: 'session.start', data: { sessionId: P }, at }];
  for (let i = 0; i < 1024; i++) {
    const interactionId = `turn-${i}`;
    events.push({ type: 'user.message', data: { interactionId, content: 'Check the queue.' }, at: at + i },
      { type: 'assistant.turn_start', data: { interactionId }, at: at + i },
      { type: 'assistant.message', data: { interactionId, content: 'x'.repeat(4096) }, at: at + i },
      { type: 'assistant.turn_end', data: { interactionId }, at: at + i });
  }
  writeHistory(home, P, events);
  assert.ok(d.historySize(P) > TAIL_BYTES);
  d.historySize = () => 501 * 1024 * 1024;
  const notices = [];
  d.tell = async (text) => { notices.push(text); return { ok: true }; };
  d.handoff = async () => { throw new Error('unverified sessions must stay put'); };
  const run = (apply) => watchRetire(d, { retire: true, autoHandoff: true, apply });
  assert.deepEqual((await run(false)).size.map((e) => e.what), ['flag', 'owner']);
  assert.deepEqual(notices, []);
  assert.deepEqual((await run(true)).size.map((e) => [e.what, e.done]), [['flag', true], ['owner', true]]);
  await run(true);
  assert.equal(notices.length, 1);
  assert.deepEqual(app.archived, []);
  assert.deepEqual(app.sent, []);
});

test('the owner still learns where the history went when retirement archives a size hand-off first', async (t) => {
  const { d, add } = inventory(t);
  add(S, null, `Succeeds: ${P}`);
  writeJson(statePath(d, 'oversize'), { sessions: { [P]: { successorId: GONE, handedOffAt: quiet.updatedAt, to: 'handoff' } } });
  d.archive = async () => {
    // A resident pass no longer sees the compressed history while retirement is still running.
    const overlap = await watchRetire(d, { apply: true, autoHandoff: true });
    assert.deepEqual(overlap.errors, []);
    return true;
  };
  const told = [];
  d.tell = async (text) => { told.push(text); return { ok: true }; };
  const run = (apply) => watchRetire(d, { retire: true, apply });
  await run(false);
  assert.deepEqual(told, []);
  const result = await run(true);
  assert.ok(result.retire.some((a) => a.what === 'archive' && a.id === P && a.done));
  assert.equal(told.length, 1);
  assert.ok(told[0].includes(S), 'report the successor retirement verified, not the one in the old size record');
  assert.ok(told[0].includes(`shepherd restore-history ${P}`));
});

test('retirement saves the archive notice before the first size flag or a later size check can fail', async (t) => {
  const { d, add } = inventory(t);
  add(S, null, `Succeeds: ${P}`);
  let archived = false;
  d.historySize = (id) => {
    if (archived) throw new Error('size check failed');
    return id === P ? 501 * 1024 * 1024 : 1;
  };
  d.archive = async () => { archived = true; return true; };
  const told = [];
  d.tell = async (text) => { told.push(text); return { ok: true }; };
  const result = await watchRetire(d, { retire: true, apply: true });
  assert.ok(result.retire.some((a) => a.what === 'archive' && a.id === P && a.done));
  assert.match(result.errors[0], /size check failed/);
  d.historySize = () => 0;
  await watchRetire(d, { apply: true, autoHandoff: true });
  assert.equal(told.length, 1);
  assert.ok(told[0].includes(`shepherd restore-history ${P}`));
});

test('a failed owner notice write does not erase a confirmed archive', async (t) => {
  const { d, add } = inventory(t);
  add(S, null, `Succeeds: ${P}`);
  writeJson(statePath(d, 'oversize'), { sessions: { [P]: { successorId: S, handedOffAt: quiet.updatedAt } } });
  fs.writeFileSync(path.join(d.state, 'archive-notices'), 'not a directory');
  const result = await watchRetire(d, { retire: true, apply: true });
  assert.ok(result.retire.some((a) => a.what === 'archive' && a.id === P && a.done));
  assert.ok(result.retire.some((a) => a.what === 'owner' && a.id === P && !a.done && a.error));
});

test('an unavailable notice lock leaves size-watch archives visible for the next delivery attempt', async (t) => {
  const { d, add } = inventory(t);
  add(S, null, `Succeeds: ${P}`);
  d.historySize = (id) => id === P ? 501 * 1024 * 1024 : 1;
  writeJson(statePath(d, 'oversize'), { sessions: { [P]: { successorId: S, handedOffAt: quiet.updatedAt } } });
  const mkdir = fs.mkdirSync;
  const mock = t.mock.method(fs, 'mkdirSync', (dir, ...args) => {
    if (dir === path.join(d.state, 'archive-notices', 'sending.lock')) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    return mkdir(dir, ...args);
  });
  const told = [];
  d.tell = async (text) => { told.push(text); return { ok: true }; };
  const run = () => watchRetire(d, { apply: true, autoHandoff: true });
  const result = await run();
  assert.match(result.errors[0], /permission denied/);
  assert.ok(result.size.some((a) => a.what === 'archive' && a.id === P && a.done));
  mock.mock.restore();
  d.historySize = () => 0;
  await run();
  assert.equal(told.length, 1);
});

test('the size watch rechecks the original work, successor and liveness before an automatic archive', async (t) => {
  let answer = false;
  const { home, db, d, app, frames, add } = inventory(t, {
    reply: (m) => !answer && m.session_id === P ? [] : null,
  });
  add(S, null, `Succeeds: ${P}`);
  const tail = fs.readFileSync(d.historyPath(P), 'utf8');
  sparseHistory(home, P, 501 * 1024 * 1024, `\n${tail}`);
  writeJson(statePath(d, 'oversize'), { sessions: { [P]: { successorId: S, handedOffAt: quiet.updatedAt, to: 'handoff' } } });
  const run = async () => (await watchRetire(d, { apply: true, autoHandoff: true })).size;
  db.prepare("INSERT INTO session_automations (id, session_id) VALUES ('a', ?)").run(P);
  assert.ok((await run()).some((e) => e.reason === 'automation' && !e.done));
  db.exec('DELETE FROM session_automations');
  assert.ok((await run()).some((e) => e.what === 'hold'));
  assert.deepEqual(app.archived, []);
  answer = true;
  d.drainTargets = () => new Set(['alias']);
  assert.ok((await run()).some((e) => e.reason === 'oversize-handoff' && e.done));
  assert.deepEqual(app.archived, ['workspace']);
  assert.deepEqual(frames.filter((m) => m.type.startsWith('list_')), []);
});

test('retirement needs a completed response to the latest prompt in an intact runtime', async (t) => {
  const at = NOW - 2 * 86400_000;
  const turn = [
    { type: 'assistant.turn_start', data: { interactionId: 'first' }, at },
    { type: 'assistant.message', data: { interactionId: 'first', content: 'Done.' }, at },
    { type: 'assistant.turn_end', data: { interactionId: 'first' }, at },
  ];
  const queued = { type: 'user.message', data: { interactionId: 'second', content: 'And this?' }, at };
  for (const [name, events] of [
    ['turn end alone', [turn[2]]],
    ['undated completion', [{ type: 'user.message', data: { interactionId: 'first', content: 'Work.' }, at },
      ...turn.slice(0, 2), { ...turn[2], at: null }]],
    ['queued before the prior answer', [turn[0], queued, ...turn.slice(1)]],
    ['prior interaction after a queued prompt', [queued, ...turn]],
    ['clipped pending permission', [{ type: 'permission.requested', data: { requestId: 'q' }, at },
      { type: 'padding', data: { content: 'x'.repeat(TAIL_BYTES) }, at }, ...turn]],
  ]) await t.test(name, async (t) => {
    const { d, app } = inventory(t);
    fs.writeFileSync(d.historyPath(P), events.map(({ type, data, at }) => JSON.stringify({ type, data, timestamp: at && iso(at) })).join('\n') + '\n');
    for (const apply of [false, true]) {
      const r = await watchRetire(d, { retire: true, apply });
      assert.deepEqual(r.retire.filter((e) => e.what === 'archive'), []);
    }
    assert.deepEqual(app.archived, []);
  });
});

test('plan and apply both leave a newly orphaned child with its live successor coordinator', async (t) => {
  const { d, db, home, add, app } = inventory(t, { reply(m, db) {
    if (m.type === 'archive_workspace') db.prepare('UPDATE sessions SET archived_at=? WHERE id=?').run(iso(NOW), P);
  } });
  add(S, null, `Succeeds: ${P}`);
  add(CHILD, P);
  db.prepare('UPDATE sessions SET updated_at=? WHERE id=?').run(day.updatedAt, CHILD);
  sessionHistory(home, CHILD, 'Work.', { turned: true, at: NOW - 2 * 86400_000 });
  for (const apply of [false, true]) {
    const r = await watchRetire(d, { apply, retire: true });
    assert.deepEqual(r.retire.filter((e) => e.what === 'archive').map((e) => e.id), [P]);
  }
  assert.deepEqual(app.archived, ['workspace']);
  assert.deepEqual((await watchRetire(d, { apply: true, retire: true })).retire.filter((e) => e.what === 'archive'), []);
});

test('retirement rechecks a timer after the async Desk alias lookup', async t => {
  const { d, db, add, app, home } = inventory(t);
  process.env.DESK_DRAINS_DIR = home;
  t.after(() => { delete process.env.DESK_DRAINS_DIR; });
  add(S, null, `Succeeds: ${P}`);
  db.prepare("INSERT INTO session_automations (id, session_id) VALUES ('timer', ?)").run(P);
  await supersedeCurrentAutomation(d, { predecessor: P, successor: S, why: 'moved' });
  writeJson(path.join(home, 'schedules.json'), { schedules: [{ name: 'Builds', session: 'unlisted', everyMinutes: 30, prompt: 'Check' }] });
  const { sql } = d;
  let changed = false;
  d.sql = async query => {
    if (query.includes('AS alias_id') && query.includes('unlisted')) {
      changed = true;
      db.exec("UPDATE session_automations SET prompt='Replacement duty'");
    }
    return sql(query);
  };
  const result = await watchRetire(d, { retire: true, apply: true });
  assert.ok(changed);
  assert.equal(result.retire[0].what, 'hold');
  assert.deepEqual(app.archived, []);
});

test('automation supersession must still cover this timer at dispatch', async (t) => {
  for (const [name, change] of [
    ['revoked', (d) => clearAutomationSupersession(d, P)],
    ['reauthorized with a different reason', (d) => supersedeCurrentAutomation(d, { predecessor: P, successor: S, why: 'different duty' })],
    ['replaced', (d, db) => db.exec("UPDATE session_automations SET id='other'")],
    ['changed revision', (d, db) => db.exec("UPDATE session_automations SET updated_at='2026-02-02T00:00:00Z'")],
    ['prompt changed in place', (d, db) => db.exec("UPDATE session_automations SET prompt='A new job'")],
    ['schedule changed in place', (d, db) => db.exec('UPDATE session_automations SET every_minutes=30')],
    ['execution changed in place', (d, db) => db.exec("UPDATE session_automations SET execution='child_subagent'")],
    ['unknown revision', (d, db) => db.exec('UPDATE session_automations SET updated_at=NULL')],
  ]) await t.test(name, async (t) => {
    const { d, db, add, app } = inventory(t, { async reply(m) {
      if (m.type === 'probe_session_liveness' && m.session_id === P) await change(d, db);
    } });
    add(S, null, `Succeeds: ${P}`);
    db.prepare("INSERT INTO session_automations (id, session_id) VALUES ('timer', ?)").run(P);
    await supersedeCurrentAutomation(d, { predecessor: P, successor: S, why: 'moved' });
    const result = await watchRetire(d, { retire: true, apply: true });
    assert.deepEqual(result.errors, []);
    assert.deepEqual(app.archived, []);
  });
});

test('a supersession cannot retire a timer without verifiable schedule and prompt evidence', async (t) => {
  const { db, d, add, app } = inventory(t);
  add(S, null, `Succeeds: ${P}`);
  db.prepare("INSERT INTO session_automations (id, session_id) VALUES ('timer', ?)").run(P);
  await supersedeCurrentAutomation(d, { predecessor: P, successor: S, why: 'moved' });
  db.exec('ALTER TABLE session_automations DROP COLUMN prompt');
  await assert.rejects(supersedeCurrentAutomation(d, { predecessor: P, successor: S, why: 'moved' }), { code: 'retire-supersede' });
  const r = await watchRetire(d, { retire: true, apply: true });
  assert.equal(r.retire[0].what, 'hold');
  assert.deepEqual(app.archived, []);
});

test('a same-timestamp timer change stays held across retries until explicitly reconfirmed', async (t) => {
  let changed = false;
  const { d, db, add, app } = inventory(t, { reply(m, db) {
    if (!changed && m.type === 'probe_session_liveness' && m.session_id === P) {
      db.exec("UPDATE session_automations SET prompt='Replacement duty'");
      changed = true;
    }
  } });
  add(S, null, `Succeeds: ${P}`);
  db.prepare("INSERT INTO session_automations (id, session_id) VALUES ('timer', ?)").run(P);
  const authorize = () => supersedeCurrentAutomation(d, { predecessor: P, successor: S, why: 'moved' });
  await authorize();
  const run = () => watchRetire(d, { apply: true, retire: true });
  assert.equal((await run()).retire[0].what, 'hold');
  assert.ok(changed);
  assert.equal((await run()).retire[0].what, 'hold');
  assert.deepEqual(app.archived, []);
  await authorize();
  assert.doesNotMatch(fs.readFileSync(retireSupersessionsFile(d), 'utf8'), /Replacement duty/);
  assert.equal((await run()).retire[0].what, 'archive');
  assert.deepEqual(app.archived, ['workspace']);
});

test('legacy timer authorization stays intact and asks for explicit reconfirmation', async (t) => {
  const { d, db, add, app } = inventory(t);
  add(S, null, `Succeeds: ${P}`);
  db.prepare("INSERT INTO session_automations (id, session_id) VALUES ('timer', ?)").run(P);
  const prior = { predecessor: P, successor: S, why: 'moved', at: iso(NOW) };
  writeJson(retireSupersessionsFile(d), { sessions: { [P]: prior } });
  const result = await watchRetire(d, { retire: true, apply: true });
  assert.deepEqual(app.archived, []);
  assert.deepEqual(readAutomationSupersessions(d)[P], prior);
  assert.match(result.retire[0].why, /retire supersede/);
});

test('public row-based apply cannot send an archive or consume an unbound supersession', async (t) => {
  const home = tmp('retire-direct-');
  handedOff(home);
  const app = await startFakeApp(home);
  t.after(() => app.close());
  const d = { ...testDeps(home), exchange: deps({ copilotHome: home }).exchange };
  const legacy = supersedeAutomation(d, { predecessor: P, successor: S, why: 'moved' });
  const listed = [row(P, { ...quiet, automation: true }), row(S, working)];
  for (const superseded of [null, [legacy]]) {
    const result = await retireSessions(listed, d, { apply: true, superseded });
    assert.deepEqual(app.received, []);
    assert.equal(result[0].what, 'hold');
    assert.match(result[0].why, /retire supersede/);
    assert.deepEqual(readAutomationSupersessions(d)[P], legacy);
  }
});

test('a timer changed as the archive socket opens blocks the write', async (t) => {
  const { d, db, home, add } = inventory(t);
  add(S, null, `Succeeds: ${P}`);
  db.prepare("INSERT INTO session_automations (id, session_id) VALUES ('timer', ?)").run(P);
  await supersedeCurrentAutomation(d, { predecessor: P, successor: S, why: 'moved' });
  const socket = await startFakeApp(home);
  t.after(() => socket.close());
  const transport = deps({ copilotHome: home }).exchange;
  const probe = d.exchange;
  d.exchange = async (messages, options) => {
    if (messages[0]?.type !== 'archive_workspace') return probe(messages, options);
    db.exec("UPDATE session_automations SET id='replacement'");
    return transport(messages, options);
  };
  d.exchange.supportsBeforeSend = true;
  const r = await watchRetire(d, { retire: true, apply: true });
  assert.equal(socket.connections, 1);
  assert.deepEqual(socket.received, []);
  assert.ok(r.retire.some((e) => e.what === 'hold'));
  assert.ok(readAutomationSupersessions(d)[P]);
});

test('the size watch does not retry a retirement whose acknowledgement was lost in the same pass', async (t) => {
  const { d, home, add, frames } = inventory(t, { reply: (m) => m.type === 'archive_workspace' ? [] : null });
  add(S, null, `Succeeds: ${P}`);
  sparseHistory(home, P, 501 * 1024 * 1024, `\n${fs.readFileSync(d.historyPath(P), 'utf8')}`);
  writeJson(statePath(d, 'oversize'), { sessions: { [P]: { successorId: S, handedOffAt: quiet.updatedAt, to: 'handoff' } } });
  const result = await watchRetire(d, { retire: true, autoHandoff: true, apply: true });
  assert.deepEqual(result.errors, []);
  assert.equal(frames.filter((m) => m.type === 'archive_workspace').length, 1);
  assert.equal(result.retire[0].done, false);
});

test('retirement queries origin without fetching and rejects a detached checkout of a recorded branch', async (t) => {
  const { d } = inventory(t);
  const r = await watchRetire(d, { retire: true });
  assert.deepEqual(r.retire.filter((e) => e.what === 'archive').map((e) => e.id), [P]);
  assert.deepEqual(d.calls.filter((cmd) => cmd.startsWith('git fetch')), []);
  const { d: detached } = inventory(t, { git: { 'git symbolic-ref --short -q HEAD': '', 'git branch -r --contains': '  origin/main' } });
  assert.equal((await watchRetire(detached, { retire: true })).retire[0].what, 'hold');
});

test('retirement keeps unfinished, stale, stopped and unverified work even after a full day', async (t) => {
  for (const [name, change, opts] of [
    ['active schedule', ({ db }) => db.prepare("INSERT INTO session_automations (id, session_id) VALUES ('a', ?)").run(P)],
    ['agent merge', ({ db }) => db.exec('UPDATE workspaces SET agent_merge_enabled=1')],
    ['open PR', ({ db }) => db.exec(`UPDATE workspace_repo_contexts SET created_pull_request='{"state":"open"}'`)],
    ['unknown PR', ({ db }) => db.exec("UPDATE workspace_repo_contexts SET created_pull_request='{}'")],
    ['drain alias', ({ d }) => { d.drainTargets = () => new Set(['alias']); }],
    ['missing coordinator', ({ db }) => db.exec("UPDATE workspaces SET coordinating_creator_session_id='unknown'")],
    ['archived workspace without a coordinator session', ({ db }) => {
      db.exec("INSERT INTO workspaces(id, archived_at) VALUES ('missing','2026-10-01'); UPDATE workspaces SET coordinating_creator_session_id='missing' WHERE id='workspace'");
    }],
    ['missing PR context', ({ db }) => db.exec('DELETE FROM workspace_repo_contexts')],
    ['missing child session', ({ db }) => db.prepare("INSERT INTO workspaces (id, session_id, coordinating_creator_session_id) VALUES ('child','missing',?)").run(P)],
    ['no project session type', ({ db }) => db.exec('UPDATE sessions SET session_type=NULL')],
    ['missing workspace type', ({ db }) => db.exec('UPDATE workspaces SET workspace_type=NULL')],
    ['partial hand-off', ({ add }) => add(S, null, `Succeeds: ${P}`), { reply: (m) => m.session_id === S ? activityReply(m, { partial: true }) : null }],
    ['stale successor claim', ({ add, d }) => {
      add(S);
      writeJson(statePath(d, 'successions'), { sessions: { [S]: { predecessor: P, marker: 'structured', turned: true } } });
    }],
    ['busy child', ({ add }) => add(CHILD, 'workspace'), { reply: (m) => m.session_id === CHILD ? activityReply(m, { is_running: true }) : null }],
    ['unresponsive successor', ({ add }) => add(S, null, `Succeeds: ${P}`), { reply: (m) => m.session_id === S ? [] : null }],
    ['interrupted', ({ db }) => db.exec('UPDATE sessions SET was_interrupted=1')],
    ['missing activity', ({ db }) => db.exec('UPDATE sessions SET is_running=NULL')],
    ['no history', ({ d }) => fs.unlinkSync(d.historyPath(P))],
    ['partial history', ({ d }) => fs.appendFileSync(d.historyPath(P), '{"type":"user.message"')],
    ['person stop', ({ home }) => writeHistory(home, P, [{ type: 'abort', data: { reason: 'user_initiated' }, at: NOW - 2 * 86400_000 }])],
    ['waiting', ({ home }) => writeHistory(home, P, [{ type: 'tool.execution_start', data: { toolCallId: 'q', toolName: 'ask_user' }, at: NOW - 2 * 86400_000 }])],
    ['pending plan', ({ d }) => { fs.mkdirSync(d.state); fs.writeFileSync(statePath(d, 'pending'), JSON.stringify({ [P]: { kind: 'plan' } })); }],
    ['wrong reply', null, { reply: (m) => activityReply(m, { session_id: S }) }],
    ['failed probe', null, { reply: (m) => activityReply(m, { status: 'unavailable' }) }],
    ['waiting at the app', null, { reply: (m) => activityReply(m, { awaiting_user_input: true }) }],
    ['queued message', null, { reply: (m) => m.type === 'get_session_queue' ? [{ ...m, type: 'session_queue', data: { items: [{ kind: 'message' }] } }] : null }],
    ['stale inventory', null, { reply: (m, db) => { if (m.type === 'probe_session_liveness') db.exec('UPDATE sessions SET is_running=1'); } }],
    ['reassigned workspace', null, { reply: (m, db) => { if (m.type === 'probe_session_liveness') db.exec("UPDATE workspaces SET session_id='new'"); } }],
    ['dirty tree', null, { git: { 'git status --porcelain': ' M file' } }],
    ['unpushed', null, { git: { [UNPUSHED]: '1' } }],
    ['stash', null, { git: { 'git stash list': 'On work: saved changes' } }],
    ['changed branch', null, { git: { 'git symbolic-ref --short -q HEAD': 'other' } }],
    ['unknown push count', null, { git: { [UNPUSHED]: '' } }],
    ['missing current base object', null, { git: { [AHEAD]: { code: 128 } } }],
    ['GitHub open PR', null, { git: { 'gh pr list': '[{"state":"OPEN","number":1}]' } }],
    ['unreadable GitHub', null, { git: { 'gh pr list': { code: 1 } } }],
  ]) {
    const fixture = inventory(t, opts);
    change?.(fixture);
    for (const apply of [false, true]) {
      const r = await watchRetire(fixture.d, { retire: true, apply });
      assert.deepEqual(r.errors, [], name);
      assert.deepEqual(r.retire.filter((e) => e.what === 'archive'), [], name);
      assert.deepEqual(fixture.app.archived, [], name);
    }
  }
});

test('landed check: clean and merged goes; each kind of unlanded work is named; anything unknown is held', async () => {
  const merged = JSON.stringify([{ number: 7, state: 'MERGED', url: 'u', headRefOid: LOCAL, baseRefName: 'main' }]);
  const cases = [
    ['merged branch', { 'gh pr list': merged }, 'clean'],
    ['nothing beyond main', { [AHEAD]: '0' }, 'clean'],
    ['uncommitted changes', { 'git status --porcelain': ' M a.js' }, 'hold'],
    ['unpushed commits', { [UNPUSHED]: '2' }, 'hold'],
    ['never pushed', { 'git ls-remote': MAIN }, 'hold'],
    ['pushed, no pull request', {}, 'hold'],
    ['pull request open and pushed', { 'gh pr list': JSON.stringify([{ number: 8, state: 'OPEN', url: 'pr8', headRefOid: 'abc' }]) }, 'hold'],
    ['pull request closed unmerged', { 'gh pr list': JSON.stringify([{ number: 9, state: 'CLOSED', url: 'pr9', headRefOid: 'abc' }]) }, 'hold'],
    ['merged but head moved on', { 'gh pr list': JSON.stringify([{ number: 7, state: 'MERGED', url: 'u', headRefOid: 'old' }]) }, 'hold'],
    ['squash-merged: merged at this head though main has other commits', { 'gh pr list': merged, [AHEAD]: '5' }, 'clean'],
    ['squash-merged with a deleted remote branch', { 'gh pr list': merged, 'git ls-remote': MAIN }, 'clean'],
    ['deleted after a squash merge but dirty', { 'gh pr list': merged, 'git ls-remote': MAIN, 'git status --porcelain': ' M file' }, 'hold'],
    ['deleted remote, local commit after the squash', { 'gh pr list': merged.replace(LOCAL, PUSHED), 'git ls-remote': MAIN }, 'hold'],
    ['deleted remote, merged to another base', { 'gh pr list': merged.replace('main', 'other'), 'git ls-remote': MAIN }, 'hold'],
    ['merged, then a local commit never pushed', { 'gh pr list': merged, [UNPUSHED]: '1' }, 'hold'],
    ['merged, but a stash on its branch', { 'gh pr list': merged, 'git stash list': 'WIP on work: abc wip' }, 'hold'],
    ['merged, a stash on a detached head', { 'gh pr list': merged, 'git stash list': 'On (no branch): x' }, 'hold'],
    ['merged, a stash that names no branch', { 'gh pr list': merged, 'git stash list': 'autostash' }, 'hold'],
    ['merged, a stash on another branch only', { 'gh pr list': merged, 'git stash list': 'WIP on other: abc' }, 'clean'],
    ['stash unreadable', { 'gh pr list': merged, 'git stash list': { code: 1 } }, 'hold'],
    ['gh answers garbage', { 'gh pr list': 'not json' }, 'hold'],
    ['detached head not on origin', { 'git symbolic-ref --short -q HEAD': '' }, 'hold'],
    ['detached head already on origin', { 'git symbolic-ref --short -q HEAD': '', 'git branch -r --contains': '  origin/main' }, 'hold'],
    ['detached head on origin but dirty', { 'git symbolic-ref --short -q HEAD': '', 'git branch -r --contains': '  origin/main', 'git status --porcelain': ' M a' }, 'hold'],
    ['origin unavailable', { 'git ls-remote': { code: 1 } }, 'hold'],
    ['gh unavailable', { 'gh pr list': { code: 1 } }, 'hold'],
    ['dirty on main', { 'git symbolic-ref --short -q HEAD': 'main', 'git status --porcelain': '?? x' }, 'hold', 'main'],
    ['clean on main', { 'git symbolic-ref --short -q HEAD': 'main', [AHEAD]: '0' }, 'clean', 'main'],
    ['open PR from main', { 'git symbolic-ref --short -q HEAD': 'main', [AHEAD]: '0', 'gh pr list': '[{"state":"OPEN","number":1}]' }, 'hold', 'main'],
  ];
  for (const [name, over, want, branch = 'work'] of cases) {
    const s = scripted({ ...REPO, ...over });
    assert.equal((await checkLanded(wsRow({ branch }), { landDeps: s.landDeps })).outcome, want, name);
  }
  assert.equal((await checkLanded(row(P, { path: null }), { landDeps: scripted(REPO).landDeps })).outcome, 'hold');
  assert.equal((await checkLanded(row(P, { path: '/x' }), { landDeps: { ...scripted(REPO).landDeps, exists: () => false } })).outcome, 'hold');
  assert.equal((await checkLanded(row(P, { kind: 'chat', path: null }), {})).outcome, 'clean');
});

test('retire: a finished session with unlanded work is held and never committed, pushed or archived; clean goes', async () => {
  const home = tmp('retire-landed-');
  const listed = [row(ORPHAN, { ...day, coordinatingCreatorSessionId: GONE, path: '/w/o' })];
  sessionHistory(home, ORPHAN, 'work', { turned: true });
  for (const apply of [false, true]) {
    const app = fakeApp();
    const e = await retireSessions(listed, { ...testDeps(home, { app }), checkLanded: async () => ({ outcome: 'hold', why: '2 unpushed commit(s) on work: land it, then retire' }) }, { apply });
    assert.deepEqual(e.map((x) => [x.what, x.reason]), [['hold', 'unlanded']]);
    assert.deepEqual(app.archived, []);
  }
  const app = fakeApp();
  const go = await retireSessions(listed, { ...testDeps(home, { app }), checkLanded: async () => ({ outcome: 'clean' }) }, { apply: true });
  assert.deepEqual(go.map((x) => x.what), ['archive']);
  assert.equal(app.archived.length, 1);
  fs.rmSync(home, { recursive: true, force: true });
});

test('retire: a handed-off session with unlanded work is held, once, not again as finished', async () => {
  const home = tmp('retire-landed-ho-');
  handedOff(home);
  const app = fakeApp();
  const d = { ...testDeps(home, { app }), checkLanded: async () => ({ outcome: 'hold', why: 'dirty' }) };
  const e = await retireSessions([row(P, { ...quiet, ...day, coordinatingCreatorSessionId: GONE }), row(S, { ...working })], d, { apply: true });
  assert.equal(e.filter((x) => x.id === P).length, 1);
  assert.deepEqual(app.archived, []);
  fs.rmSync(home, { recursive: true, force: true });
});

const TWO_HOURS = 2 * 3_600_000;
const idle = (ms, over = {}) => ({ lastActivity: iso(NOW - ms), updatedAt: iso(NOW - ms), ...over });
const clean = { checkLanded: async () => ({ outcome: 'clean' }) };

const HOT = { stressed: true, why: 'memory pressure warning' };
test('a cloud-hosted orphan idle over a day is archived with nothing to land; one with a working child stays', async () => {
  const home = tmp('retire-remote-');
  const app = fakeApp();
  const d = { ...testDeps(home, { app }), checkLanded: async () => ({ outcome: 'hold', why: 'no working folder' }) };
  const old = { ...idle(FINISHED_IDLE_MS + 1), remote: true };
  const orphan = { ...old, coordinatingCreatorSessionId: GONE };
  const e = await retireSessions([row(ORPHAN, orphan), row(CHILD, orphan)], d, { apply: true });
  assert.deepEqual(e.filter((x) => x.what === 'archive').map((x) => x.id).sort(), [CHILD, ORPHAN].sort());
  assert.equal(app.archived.length, 2);
  const e2 = await retireSessions([row(ORPHAN, orphan), row(CHILD, { ...working, coordinatingCreatorSessionId: ORPHAN })], d, { apply: true });
  assert.deepEqual(e2.filter((x) => x.id === ORPHAN), [], 'a working child keeps its coordinator');
  fs.rmSync(home, { recursive: true, force: true });
});

test('a cloud session whose GitHub task is already archived (the app answers 409) has its sidebar entry deleted, a local one never', async () => {
  const home = tmp('retire-409-');
  const app = fakeApp({ alreadyArchived: ['w-aaaa', 'w-bbbb'] });
  const d = { ...testDeps(home, { app }), ...clean };
  const old = { ...idle(FINISHED_IDLE_MS + 1), remote: true };
  const orphan = { ...old, coordinatingCreatorSessionId: GONE };
  const e = await retireSessions([row(P, orphan), row(S, { ...orphan, remote: false })], d, { apply: true });
  assert.deepEqual(e.filter((x) => x.what === 'archive').map((x) => x.id), [P]);
  assert.deepEqual(app.deleted, ['w-aaaa'], 'only the cloud session is deleted');
  assert.deepEqual(app.archived, []);
  const log = fs.readFileSync(path.join(d.state, 'retire-log.jsonl'), 'utf8');
  assert.match(log, /already archived, so its sidebar entry was deleted/);
  fs.rmSync(home, { recursive: true, force: true });
});

test('landed check: origin and PR queries use the repository account, and an unreachable origin holds the session', async () => {
  assert.deepEqual(['https://github.com/gim-home/CIT.git', 'https://arimendelow_microsoft@github.com/arimendelow_microsoft/desk.git', 'https://github.com/teams-microsoft/x', 'git@github.com:shared-internal-tools/y.git', 'https://github.com/ourostack/shepherd.git', 'git@github.com:arimendelow/desk.git', ''].map(accountFor), ['work', 'work', 'work', 'work', 'personal', 'personal', 'personal']);
  const accounts = [];
  const s = scripted({ ...REPO, 'git remote get-url origin': 'https://github.com/gim-home/CIT.git' });
  const as = (tool) => async (cwd, args, account) => { accounts.push(`${tool} ${args[0]} ${account}`); return s.landDeps[tool](cwd, args); };
  const found = await checkLanded(wsRow(), { landDeps: { ...s.landDeps, git: as('git'), gh: as('gh') } });
  assert.equal(found.account, 'work');
  assert.ok(accounts.some((a) => a === 'git ls-remote work') && accounts.some((a) => a === 'gh pr work'), accounts.join(', '));
  assert.ok(!accounts.some((a) => a.endsWith('personal')));
  const failed = scripted({ ...REPO, 'git ls-remote': { code: 1 } });
  assert.equal((await checkLanded(wsRow(), { landDeps: failed.landDeps })).outcome, 'hold');
});

test('a session a drain sends its wakes to, configured or recorded as successor, is never archived', async () => {
  const home = tmp('retire-');
  handedOff(home);
  const dir = tmp('drains-');
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ drains: [{ repo: 'o/r', session: P }] }));
  const d = testDeps(home, { app: fakeApp() });
  d.drainTargets = () => drainTargets(dir);
  const listed = [row(P, quiet), row(S, { lastActivity: iso(NOW), updatedAt: iso(NOW) })];
  const out = await retireSessions(listed, d, { apply: true });
  assert.deepEqual(out.filter((e) => e.what === 'archive'), []);
  assert.equal(out.find((e) => e.id === P).reason, 'drain-target');
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ 'o/r': { successor: { from: P, to: ORPHAN } } }));
  assert.deepEqual([...drainTargets(dir)].sort(), [P, ORPHAN].sort());
  assert.deepEqual([...drainTargets(path.join(dir, 'missing'))], []);
});

test('the shared archive door refuses a drain target, so a duty that skips retire cannot archive it', async () => {
  const home = tmp('retire-');
  const dir = tmp('drains-');
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ drains: [{ repo: 'o/r', session: P }] }));
  const d = testDeps(home, { app: fakeApp() });
  d.drainTargets = () => drainTargets(dir);
  assert.equal(await archiveRow(d, row(P, quiet), 'oversize-idle', 'big'), false);
  assert.equal(fs.existsSync(statePath(d, 'retireLog')), false);
});

test('retire retires an oversize handed-off drain target while protecting its live successor', async () => {
  const home = tmp('retire-drain-ho-');
  const dir = tmp('drains-');
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ drains: [{ repo: 'o/r', session: P }] }));
  sparseHistory(home, P, 520 * 1024 * 1024);
  sessionHistory(home, S, `Succeeds: ${P}\n\nCarry on.`, { turned: true });
  const ws = (id, name) => ({ id: `w-${id.slice(0, 4)}`, name, branch: 'work', workspaceType: 'worktree', checkoutBindings: [{ repoFullName: 'example/project' }], session: { sessionId: id, isRunning: false, updatedAt: iso(NOW - TWO_HOURS - 1), executionLocation: 'local' } });
  const app = fakeApp({ workspaces: [ws(P, 'Drain (1)'), ws(S, 'Drain (2)')] });
  const d = { ...testDeps(home, { app }), drainTargets: () => drainTargets(dir) };
  const out = await retireSessions([row(P, { ...quiet, name: 'Drain (1)' }), row(S, { ...idle(TWO_HOURS + 1), name: 'Drain (2)' })], d, { apply: true });
  assert.deepEqual(out.filter((e) => e.what === 'archive').map((e) => [e.id, e.reason]), [[P, 'handed-off']]);
  assert.equal(out.find((e) => e.id === S).reason, 'drain-target', 'live successor is protected as active drain target');
  assert.deepEqual(app.archived, ['w-aaaa']);
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------- issue #1015: handed-off automation guard, explicit supersession, and intentional stop preservation ----------

const RIVAL = '99999999-0000-4000-8000-000000000009';

test('handed-off predecessor carrying an ongoing automation is held even after successor turns (with or without successor automation) and never triggers land or orphan notes', async (t) => {
  const home = tmp('retire-auto-hold-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  handedOff(home);
  let landedChecked = 0;
  for (const heirAuto of [false, true]) {
    const app = fakeApp();
    const d = {
      ...testDeps(home, { app }),
      checkLanded: async () => { landedChecked += 1; return { outcome: 'clean' }; },
    };
    const listed = [
      row(P, { name: 'Automated parent', ...quiet, automation: true }),
      row(S, { ...working, name: 'Turned successor', ...(heirAuto ? { automation: true } : {}) }),
      row(CHILD, { ...quiet, name: 'Automated child', coordinatingCreatorSessionId: P, automation: true }),
    ];
    const out = await retireSessions(listed, d, { apply: true });
    assert.deepEqual(out.map((e) => [e.what, e.id, e.reason, e.done]), [['hold', P, 'automation', false]], `heirAuto=${heirAuto}`);
    assert.match(out[0].why, /ongoing automation/);
    assert.match(out[0].why, new RegExp(`shepherd retire supersede ${P} --to ${S}`));
    assert.deepEqual(app.archived, [], `nothing archived when heirAuto=${heirAuto}`);
    assert.deepEqual(app.sent, [], `no orphan notes sent when heirAuto=${heirAuto}`);
  }
  assert.equal(landedChecked, 0, 'held automated predecessor must not run landedGate');
});

test('explicit automation supersession bound to (predecessor, successor, why) plans cleanly, archives on apply, consumes state, and notes active child automations', async (t) => {
  const { d, db, app, add } = inventory(t);
  add(S, null, `Succeeds: ${P}`);
  add(CHILD, P);
  db.prepare("UPDATE sessions SET title='Scheduled lane' WHERE id=?").run(CHILD);
  db.prepare("INSERT INTO session_automations (id, session_id) VALUES ('parent', ?), ('child', ?)").run(P, CHILD);
  d.send = async (id, text) => { app.sent.push({ id, text }); return { ok: true }; };
  const recorded = await supersedeCurrentAutomation(d, { predecessor: P, successor: S, why: 'moved hourly schedule to successor' });
  assert.deepEqual(recorded, { predecessor: P, successor: S, why: 'moved hourly schedule to successor', at: new Date(NOW).toISOString() });
  const before = readAutomationSupersessions(d);
  assert.equal(fs.existsSync(retireSupersessionsFile(d)), true);

  // Plan shows the supersession rationale and leaves state untouched.
  const { retire: planned } = await watchRetire(d, { retire: true, apply: false });
  assert.deepEqual(planned.map((e) => [e.what, e.id, e.reason, e.done]), [['archive', P, 'handed-off', false]]);
  assert.match(planned[0].why, /automation superseded \(moved hourly schedule to successor\)/);
  assert.doesNotMatch(planned[0].why, /its automation was removed with it/);
  assert.deepEqual(app.archived, []);
  assert.deepEqual(readAutomationSupersessions(d), before, 'plan never consumes supersession');

  // Apply archives the predecessor, consumes the supersession, logs why, and notes the child's active automation.
  const { retire: applied } = await watchRetire(d, { retire: true, apply: true });
  assert.deepEqual(applied.map((e) => [e.what, e.id, e.reason, e.done]), [['archive', P, 'handed-off', true]]);
  assert.deepEqual(app.archived, ['workspace']);
  assert.deepEqual(readAutomationSupersessions(d), {}, 'supersession consumed on successful archive');
  const log = fs.readFileSync(path.join(d.state, 'retire-log.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.match(log[0].note, /automation superseded \(moved hourly schedule to successor\)/);
  assert.equal(app.sent.length, 1);
  assert.equal(app.sent[0].id, S);
  assert.match(app.sent[0].text, /"Scheduled lane" \(cccccccc-0000-4000-8000-000000000003, still has an active automation\)/);
});

test('in-memory superseded option works without disk state, and clearing automation retires normally without supersession', async (t) => {
  const home = tmp('retire-auto-mem-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  handedOff(home);
  const app = fakeApp();
  const d = testDeps(home, { app });
  const listed = [row(P, { name: 'Automated parent', ...quiet, automation: true }), row(S, { ...working, name: 'Successor' })];

  const mem = await retireSessions(listed, d, { apply: false, superseded: [{ predecessor: P, successor: S, why: 'retired old trigger' }] });
  assert.deepEqual(mem.map((e) => [e.what, e.id, e.done]), [['archive', P, false]]);
  assert.match(mem[0].why, /automation superseded \(retired old trigger\)/);

  // Without automation, normal handoff retires with no supersession needed.
  const cleared = await retireSessions([row(P, { name: 'Cleared parent', ...quiet }), row(S, { ...working, name: 'Successor' })], d, { apply: true });
  assert.deepEqual(cleared.map((e) => [e.what, e.id, e.done]), [['archive', P, true]]);
  assert.deepEqual(app.archived, ['w-aaaa']);
});

test('stale, mismatched, invalid, or rival-claimant supersessions fail closed and hold', async (t) => {
  const home = tmp('retire-auto-stale-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  handedOff(home);
  const app = fakeApp();
  const d = testDeps(home, { app });

  // Validation rejects missing why, bad ids, and self-supersession.
  assert.throws(() => supersedeAutomation(d, { predecessor: P, successor: P, why: 'same' }), (e) => e.code === 'retire-supersede');
  assert.throws(() => supersedeAutomation(d, { predecessor: P, successor: S, why: '   ' }), (e) => e.code === 'retire-supersede');
  assert.throws(() => supersedeAutomation(d, { predecessor: 'bad id!', successor: S, why: 'x' }), (e) => e.code === 'retire-supersede');

  const listed = [row(P, { name: 'Automated parent', ...quiet, automation: true }), row(S, { ...working, name: 'Live successor' })];

  // Supersession bound to a different successor holds.
  supersedeAutomation(d, { predecessor: P, successor: RIVAL, why: 'old successor' });
  const mismatch = await retireSessions(listed, d, { apply: true });
  assert.deepEqual(mismatch.map((e) => [e.what, e.id, e.reason, e.done]), [['hold', P, 'automation', false]]);
  assert.match(mismatch[0].why, /targets 99999999, not live successor bbbbbbbb/);

  // Clear supersession returns cleared: true once, then false.
  assert.deepEqual(clearAutomationSupersession(d, P), { predecessor: P, cleared: true });
  assert.deepEqual(clearAutomationSupersession(d, P), { predecessor: P, cleared: false });

  // Corrupt / missing-why persisted entry is ignored (fails closed).
  fs.mkdirSync(d.state, { recursive: true });
  fs.writeFileSync(retireSupersessionsFile(d), JSON.stringify({ sessions: { [P]: { predecessor: P, successor: S, why: '' } } }));
  assert.deepEqual(readAutomationSupersessions(d), {});
  const badDisk = await retireSessions(listed, d, { apply: true });
  assert.deepEqual(badDisk.map((e) => [e.what, e.id, e.reason]), [['hold', P, 'automation']]);

  // Supersession for a different predecessor does not unlock P.
  supersedeAutomation(d, { predecessor: ORPHAN, successor: S, why: 'other predecessor' });
  const wrongPred = await retireSessions(listed, d, { apply: true });
  assert.deepEqual(wrongPred.map((e) => [e.what, e.id, e.reason]), [['hold', P, 'automation']]);

  // Rival live claimant alongside the superseded successor fails closed via verifySuccessionChain.
  sessionHistory(home, RIVAL, `Succeeds: ${P}\n\nEarlier rival.`, { turned: true, at: NOW - 4000_000 });
  supersedeAutomation(d, { predecessor: P, successor: S, why: 'intended successor' });
  const rivalOut = await retireSessions([...listed, row(RIVAL, { ...working, name: 'Rival claimant' })], d, { apply: true });
  assert.deepEqual(rivalOut.map((e) => [e.what, e.id, e.reason, e.done]), [['hold', P, 'automation', false]]);
  assert.match(rivalOut[0].why, /live successor claimants/);
  assert.deepEqual(app.archived, []);
});

test('intentional person stops on the predecessor are always held, even with a turned successor and explicit supersession', async (t) => {
  const home = tmp('retire-stop-pred-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  handedOff(home);
  const app = fakeApp();
  const d = testDeps(home, { app });
  supersedeAutomation(d, { predecessor: P, successor: S, why: 'moved schedule' });

  // Case 1: detail says 'stopped by the person' (also old enough for finished/idle-landed).
  const byDetail = await retireSessions([
    row(P, { name: 'Stopped parent', ...day, coordinatingCreatorSessionId: GONE, detail: 'stopped by the person', automation: true }),
    row(S, { ...working, name: 'Successor' }),
  ], d, { apply: true });
  assert.deepEqual(byDetail.map((e) => [e.what, e.id, e.reason, e.done]), [['hold', P, 'stopped', false]]);
  assert.match(byDetail[0].why, /stopped by the person/);

  // History alone protects the predecessor, even with a generic row detail and no automation.
  for (const reason of ['user_initiated', 'remote_command', 'user_abort']) {
    writeHistory(home, P, [
      { type: 'session.start', data: { sessionId: P }, at: NOW - FINISHED_IDLE_MS - 10_000 },
      { type: 'user.message', data: { content: 'Do work.' }, at: NOW - FINISHED_IDLE_MS - 5_000 },
      { type: 'abort', data: { reason }, at: NOW - FINISHED_IDLE_MS - 1_000 },
    ]);
    const byAbort = await retireSessions([
      row(P, { name: 'Aborted parent', ...day, coordinatingCreatorSessionId: GONE, detail: 'its turn ended' }),
      row(S, { ...working, name: 'Successor' }),
    ], d, { apply: true });
    assert.deepEqual(byAbort.map((e) => [e.what, e.id, e.reason, e.done]), [['hold', P, 'stopped', false]], reason);
  }
  assert.deepEqual(app.archived, []);
});

test('stopped, stuck, interrupted, or archived successor holds handed-off retirement for both automated and unautomated predecessors', async (t) => {
  const home = tmp('retire-stop-heir-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  handedOff(home);
  const app = fakeApp();
  const d = testDeps(home, { app });
  supersedeAutomation(d, { predecessor: P, successor: S, why: 'moved schedule' });

  const badHeirs = [
    ['stopped state', row(S, { ...quiet, state: 'stopped', detail: 'stopped' })],
    ['person stop detail', row(S, { ...quiet, detail: 'stopped by the person' })],
    ['stuck', row(S, { ...quiet, state: 'stuck', detail: 'mid-turn' })],
    ['interrupted idle', row(S, { ...quiet, wasInterrupted: true })],
    ['archived', row(S, { ...quiet, archived: true })],
  ];
  for (const [label, heirRow] of badHeirs) {
    for (const auto of [false, true]) {
      const out = await retireSessions([
        row(P, { name: 'Parent', ...quiet, ...(auto ? { automation: true } : {}) }),
        heirRow,
      ], d, { apply: true });
      assert.deepEqual(out.map((e) => [e.what, e.id, e.reason, e.done]), [['hold', P, 'successor-stopped', false]], `${label} auto=${auto}`);
    }
  }
  assert.deepEqual(app.archived, []);
});

test('legitimate unautomated hand-off with an idle automated child still retires the parent cleanly while keeping the automated child unarchived', async (t) => {
  const home = tmp('retire-unauto-child-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  handedOff(home);
  const app = fakeApp();
  const d = testDeps(home, { app });
  const listed = [
    row(P, { name: 'Plain parent', ...quiet }),
    row(S, { ...working, name: 'Healthy successor' }),
    row(CHILD, { ...day, name: 'Automated child', coordinatingCreatorSessionId: P, automation: true }),
  ];
  const out = await retireSessions(listed, d, { apply: true });
  assert.deepEqual(out.map((e) => [e.what, e.id, e.reason, e.done]), [['archive', P, 'handed-off', true]]);
  assert.deepEqual(app.archived, ['w-aaaa'], 'only the unautomated parent is archived; the automated child stays');
  assert.equal(app.sent.length, 1);
  assert.match(app.sent[0].text, /"Automated child" \(cccccccc-0000-4000-8000-000000000003, still has an active automation\)/);
});
