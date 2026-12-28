import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFakeApp, writeHistory } from './fake-app.mjs';
import { nativeRetirementDb } from './fake-retire.mjs';
import { deps } from '../src/sessions.mjs';
import { renderWatch, tellAgent, watchStatus } from '../src/health-watch.mjs';
import { noteAutomatic } from '../src/automatic-messages.mjs';
import { watchDuties } from '../src/resident.mjs';
import { FILE } from '../src/responsiveness.mjs';

const now = Date.now();
const at = (minutes) => now - minutes * 60000;
const iso = (minutes) => new Date(at(minutes)).toISOString();
const message = (content, minutes) => ['assistant.message', { content }, at(minutes)];
const call = (toolName, args, result, minutes, success = true) => [
  ['tool.execution_start', { toolName, arguments: args, toolCallId: `call-${minutes}` }, at(minutes) - 100],
  ['tool.execution_complete', { toolCallId: `call-${minutes}`, success, result: { content: result } }, at(minutes)],
];
const shell = (command, text, minutes, code = 0) => call('bash', { command }, `${text}\n<shellId: 7 completed with exit code ${code}>`, minutes);
const change = call('apply_patch', {}, 'Done', 24);
const link = 'https://github.com/example/widgets/issues/17';
const comment = `${link}#issuecomment-300`;
const snapshot = (url, comments) => shell('gh issue view 17 -R example/widgets --json url,comments', JSON.stringify({ url, comments }), 18);
const reply = { url: comment, body: 'sensitive reply', createdAt: iso(20), viewerDidAuthor: false };
const observedReply = [message(`Waiting for an answer on ${link}.`, 23), ...snapshot(link, [reply])];
const waiting = `Waiting for an answer on [the reply](${comment}).\nLook again by: 2030-05-04T10:00Z`;

function fixture(rows = []) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-'));
  if (rows.length) fs.writeFileSync(path.join(home, 'data.db'), '');
  const notices = [];
  const d = { ...deps({ copilotHome: home, state: home }), now: () => now, sql: async () => rows,
    tell: async (text) => { notices.push(text); return { ok: true }; } };
  function history(id, events, cli = false) {
    const file = writeHistory(home, id, [['session.start', { sessionId: id }, at(30)], ...events]);
    if (cli) fs.writeFileSync(path.join(path.dirname(file), `inuse.${process.pid}.lock`), '');
    fs.utimesSync(file, new Date(at(1)), new Date(at(1)));
    return file;
  }
  const duty = () => watchDuties({ makeDeps: () => d }).find((v) => v.name === 'job watch');
  const status = () => watchStatus(home, { now });
  return { d, home, notices, history, duty, status };
}

test('a running app job still waiting on a reply it cited gets one review, never a second writer', async (t) => {
  const f = fixture([{ id: 'app-job', running: 1 }]);
  const app = await startFakeApp(f.home);
  t.after(() => app.close());
  const history = [...change, ...observedReply, message(waiting, 16),
    ...shell('gh issue edit 17 --add-label waiting', 'updated', 11), message(waiting, 10)];
  f.history('app-job', history, true);
  await f.duty().run();
  await f.duty().run();
  const r = f.status();
  assert.equal(r.jobs.sessions.length, 1);
  const [job] = r.jobs.sessions;
  assert.equal(job.source, 'app');
  assert.equal(job.waits[0].target, 'example/widgets#17');
  assert.equal(job.waits[0].answer, 'reply to review');
  assert.equal(job.waits[0].lookAgainBy, '2030-05-04T10:00Z');
  assert.deepEqual(job.lastProgress, { what: 'changed a file', at: iso(24) });
  assert.equal(job.fault, null);
  assert.match(renderWatch(r), /reply to review/);
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0], /holds/);
  assert.doesNotMatch(JSON.stringify([r, f.notices]), /sensitive reply|--add-label/);
  assert.deepEqual(app.received, []);
  f.history('app-job', [...history, ...call('edit', {}, 'ok', 2)]);
  await f.duty().run();
  assert.equal(f.status().jobs.sessions[0].lastProgress.at, iso(2));
  assert.equal(f.status().jobs.sessions[0].state, 'progress observed');
  assert.equal(f.notices.length, 1);
});

test('CLI without an app: the same failing check after a change matters while waiting for verification', async () => {
  const f = fixture();
  const check = (name, minutes) => shell('node --test', `not ok 1 - ${name}\n# fail 1`, minutes, 1);
  const before = [...check('restores a saved job', 27), ...change, message('Waiting for verification.\nLook again by: 2030-05-04T10:00Z', 19)];
  f.history('still-failing', [...before, ...check('restores a saved job', 15)], true);
  f.history('different-test', [...before, ...check('saves a file', 15)], true);
  f.history('closed-cli', [...before, ...check('restores a saved job', 15)]);
  f.history('normal-iteration', [...check('one', 27), ...change, ...check('one', 15)], true);
  await f.duty().run();
  const list = () => f.status().jobs.sessions;
  const job = () => list().find((row) => row.id === 'still-failing');
  assert.equal(job().source, 'cli');
  assert.equal(job().fault.state, 'failed again');
  assert.equal(job().fault.at, iso(15));
  assert.equal(list().find((row) => row.id === 'different-test').fault, null);
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0], /still-failing/);
  assert.doesNotMatch(f.notices[0], /different-test|closed-cli|normal-iteration|restores a saved job/);
  f.history('still-failing', [...before, ...check('restores a saved job', 15), ...shell('node --test', 'ok 1 - restores a saved job\n# fail 0', 9)], true);
  await f.duty().run();
  assert.equal(job().fault.state, 'passed on recheck');
  assert.equal(job().state, 'progress observed');
  assert.equal(f.notices.length, 1);
});

test('a real wait, a hold, an unrelated reply, a failed read and silence do not clear a dependency', async () => {
  const f = fixture();
  const real = message(`Waiting for ${link} to close.\nLook again by: 2030-05-04T10:00Z`, 12);
  for (const [id, events] of Object.entries({
    open: [...snapshot(link, [reply]), real],
    unrelated: [...snapshot(`${link}0`, [reply]), message(waiting, 12)],
    unknown: [message(waiting, 12), ...shell('gh issue view 17 --json url,comments', 'error', 10, 1)],
    held: [...observedReply, message(`${waiting}\nHold: h7:build`, 12)],
    input: [...observedReply, message(waiting, 12), ['permission.requested', { requestId: 'p' }, at(10)]],
    stopped: [...observedReply, message(waiting, 12), ['abort', { reason: 'user_initiated' }, at(10)]],
    late: [message('Waiting for a decision.\nLook again by: 2020-01-01T00:00Z', 10)],
    chatter: [message('Claimed this. Still running.', 8), ...call('edit', {}, 'refused', 7, false)],
  })) f.history(id, events, true);
  const watch = f.duty();
  await watch.run();
  const job = (id) => f.status().jobs.sessions.find((row) => row.id === id);
  assert.equal(job('unknown').waits[0].answer, 'unknown');
  assert.equal(job('unrelated').waits[0].answer, 'unknown');
  assert.equal(job('open').state, 'waiting');
  assert.equal(job('late').state, 'waiting');
  assert.equal(job('chatter').lastProgress, null);
  assert.equal(job('chatter').state, 'unknown');
  assert.deepEqual(f.notices, []);
});

test('a fresh app listing can disprove a fix while the waiting CLI history stays still', async () => {
  const f = fixture();
  f.history('verify', [...change, message('Waiting for a successful session listing.\nLook again by: 2030-05-04T10:00Z', 20)], true);
  const watch = f.duty();
  const sample = (list, minutes, listMs) => fs.appendFileSync(path.join(f.home, FILE), `${JSON.stringify({ at: at(minutes), list, listMs })}\n`);
  sample('timed_out', 26);
  sample('unavailable', 19);
  await watch.run();
  const job = () => f.status().jobs.sessions[0];
  assert.equal(job().fault, null);
  assert.equal(f.notices.length, 0);
  sample('timed_out', 17);
  await watch.run();
  assert.equal(job().fault.state, 'listing timed out');
  assert.equal(job().state, 'needs review');
  sample('timed_out', 10);
  await f.duty().run();
  assert.equal(f.notices.length, 1);
  sample('completed', 3);
  await watch.run();
  assert.equal(job().waits[0].answer, 'unknown');
  sample('completed', 2, 300);
  await watch.run();
  assert.equal(job().waits[0].answer, 'listing completed');
  assert.equal(job().fault, null);
});

test('repeated polls cannot hide a merged dependency or mistake the merge for a release', async () => {
  const f = fixture();
  const pr = 'https://github.com/example/widgets/pull/4';
  const seen = (state, minutes) => shell('gh pr view 4 -R example/widgets --json url,state', JSON.stringify({ url: pr, state }), minutes);
  f.history('merge', [message(`Waiting for ${pr} to merge.`, 19), ...seen('MERGED', 18), ...seen('MERGED', 1)], true);
  f.history('release', [message(`Waiting for a release after ${pr} merged.`, 19), ...seen('MERGED', 18)], true);
  f.history('progress', [message(`Waiting for ${pr} to merge.`, 26), ...change, ...seen('MERGED', 18)], true);
  f.history('reopened', [message(`Waiting for ${link} to close.`, 19),
    ...shell('gh issue view 17 --json url,state', JSON.stringify({ url: link, state: 'CLOSED' }), 18), ...snapshot(link, [])], true);
  f.history('example', [message(`\`\`\`\nWaiting for ${pr} to merge.\n\`\`\``, 19), ...seen('MERGED', 18)], true);
  f.d.tell = async (text) => { f.notices.push(text); return { ok: false }; };
  await f.duty().run();
  await f.duty().run();
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0], /cli merge: needs review/);
  assert.doesNotMatch(f.notices[0], /cli (release|progress|reopened|example):/);
  assert.match(renderWatch(f.status()), /unconfirmed/);
});

test('a native result must belong to the exact pending job, and a hold remains visible', async () => {
  const f = fixture();
  const asyncShell = call('bash', { mode: 'async', shellId: '7', command: 'sleep 300' }, '<shellId: 7>', 25);
  const waitingForShell = message('Waiting for shell 7.', 20);
  const ended = (shellId) => ['system.notification', { kind: { type: 'shell_completed', shellId } }, at(16)];
  f.history('waiting', [...asyncShell, waitingForShell, ended(8)], true);
  f.history('finished', [...asyncShell, waitingForShell, ended(7)], true);
  f.history('question', [message('Waiting for an answer.', 21), ...call('ask_user', {}, 'private answer', 17)], true);
  f.history('pending', [['tool.execution_start', { toolCallId: 'x', toolName: 'ask_user' }, at(12)]], true);
  f.history('hold', [...asyncShell, message('Waiting for shell 7.\nHold: h7:build', 20), ended(7)], true);
  await f.duty().run();
  const job = (id) => f.status().jobs.sessions.find((row) => row.id === id);
  assert.equal(job('waiting').waits[0].answer, 'pending');
  assert.equal(job('finished').waits[0].answer, 'shell finished');
  assert.equal(job('pending').waits[0].kind, 'input');
  assert.equal(job('question').waits[0].answer, 'question returned');
  assert.equal(job('hold').waits[0].held, true);
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0], /cli finished:/);
  assert.doesNotMatch(f.notices[0], /cli (waiting|pending|hold):|private answer/);
});

test('uncertain inventory or history, an existing notice, and handed-off jobs cannot notify', async () => {
  const ids = ['archived', 'interrupted', 'missing', 'torn', 'prior', 'newer', 'busy', 'held'];
  const f = fixture(ids.map((id) => ({ id, excluded: id === 'archived', interrupted: id === 'interrupted' })));
  for (const id of ids.filter((v) => !['missing', 'newer'].includes(v))) {
    const file = f.history(id, [...observedReply, message(waiting, 12)], true);
    if (id === 'torn') fs.appendFileSync(file, '{"type":"abort"');
  }
  fs.writeFileSync(path.join(f.home, 'successions.json'), JSON.stringify({ sessions: { newer: { predecessor: 'prior', turned: true } } }));
  fs.writeFileSync(path.join(f.home, 'stuck-resume.json'), JSON.stringify({ checked: iso(2), left: [{ id: 'busy', why: 'no reply' }] }));
  fs.writeFileSync(path.join(f.home, 'health-watch.json'), JSON.stringify({ roster: { until: iso(-10), sessions: { held: { status: 'broken' } } } }));
  await f.duty().run();
  const jobs = () => f.status().jobs;
  assert.equal(jobs().sessions.find((s) => s.id === 'missing').state, 'unknown');
  assert.equal(jobs().sessions.find((s) => s.id === 'torn').state, 'unknown');
  assert.equal(f.notices.length, 0);
  f.d.sql = async () => { throw new Error('private path'); };
  await f.duty().run();
  assert.match(jobs().problem, /inventory/);
  assert.equal(f.notices.length, 0);
});

test('a confirmed status edit can still cite an earlier reply, but a draft and another thread cannot', async (t) => {
  const f = fixture();
  const db = nativeRetirementDb(t, path.join(f.home, 'data.db'));
  db.exec(`INSERT INTO sessions (id, is_running) VALUES ('owner', 1), ('remote', 1), ('archived', 1);
    INSERT INTO workspaces (id, session_id, host_id) VALUES ('workspace', 'remote', 'elsewhere');
    UPDATE sessions SET archived_at = '2026-01-01' WHERE id = 'archived';
    INSERT INTO workspace_session_aliases (workspace_id, session_id) VALUES ('workspace', 'alias')`);
  f.d.sql = async (query) => db.prepare(query).all();
  const edit = (thread, code) => shell('gh api repos/example/widgets/issues/comments/250 -X PATCH -F body=@status',
    JSON.stringify({ html_url: `${thread}#issuecomment-250`, body: `I read [the reply](${comment}).\nWaiting for the owners' agreement.\nLook again by: 2030-05-04T10:00Z\n<!-- ouro-drain-status -->` }), 10, code);
  for (const id of ['owner', 'archived', 'alias', 'remote', 'different', 'draft']) {
    const thread = id === 'different' ? `${link}0` : link;
    const ask = shell('gh api repos/example/widgets/issues/comments/250 -X PATCH -F body=@status',
      JSON.stringify({ html_url: `${thread}#issuecomment-250`, body: "Waiting for the owners' agreement.\n<!-- ouro-drain-status -->" }), 23, id === 'draft' ? 1 : 0);
    f.history(id, [...ask, ...snapshot(link, [reply]), ...edit(thread, id === 'draft' ? 1 : 0)], true);
  }
  await f.duty().run();
  const { sessions } = f.status().jobs;
  assert.deepEqual(sessions.map((s) => s.id).sort(), ['different', 'draft', 'owner']);
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0], /app owner: needs review/);
  assert.doesNotMatch(f.notices[0], /different|draft|agreement/);
});

test('a background agent result does not settle another wait or override an incomplete history', async () => {
  const f = fixture();
  const started = ['subagent.started', { toolCallId: 'review', executionMode: 'background' }, at(24)];
  const waiting = message('Waiting for background agent review.', 20);
  const done = ['subagent.completed', { toolCallId: 'review' }, at(16)];
  f.history('done', [started, waiting, done], true);
  f.history('other', [started, waiting, ['subagent.completed', { toolCallId: 'other' }, at(15)]], true);
  f.history('stopped', [started, waiting, ['abort', { reason: 'user_initiated' }, at(18)], done], true);
  f.history('old', [['permission.requested', { requestId: 'p' }, at(29)],
    ['assistant.message', { content: 'x'.repeat(4 * 1024 * 1024) }, at(25)], started, waiting, done], true);
  await f.duty().run();
  const job = (id) => f.status().jobs.sessions.find((row) => row.id === id);
  assert.equal(job('other').waits[0].answer, 'pending');
  assert.equal(job('done').waits[0].answer, 'agent finished');
  assert.match(job('old').problem, /incomplete/);
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0], /cli done:/);
  assert.doesNotMatch(f.notices[0], /cli (other|old|stopped):/);
});

test('a refreshed wait cannot drop a hold or make a stale result current; a repeated successful look is quiet', async () => {
  const f = fixture();
  const view = observedReply;
  f.history('hold', [...view, message(`${waiting}\nHold: h7:build`, 12), message(waiting, 11)], true);
  f.history('recheck-failed', [...view, message(waiting, 13), ...shell('gh issue view 17 --json url,comments', 'offline', 9, 1)], true);
  f.history('not-yet', [message(`Waiting for a reply on ${link}.`, 23),
    ...shell('gh issue view 17 --json url,comments', JSON.stringify({ url: link, comments: [reply] }), 1)], true);
  f.history('stable', [...view, message(waiting, 12)], true);
  const history = f.d.history;
  let reads = 0;
  f.d.history = (id) => { reads++; return history(id); };
  const watch = f.duty();
  await watch.run();
  await watch.run();
  assert.equal(reads, 4);
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0], /cli stable:/);
  assert.doesNotMatch(f.notices[0], /cli (hold|recheck-failed|not-yet):/);
});

test('one drain can still owe two answers, with independent notices and status edits', async () => {
  const f = fixture();
  const status = (number, minutes, body) => {
    const url = `https://github.com/example/widgets/issues/${number}`;
    const cited = { ...reply, url: `${url}#issuecomment-${number + 100}`, createdAt: iso(minutes + 1.5) };
    return [
      ...(!body ? [message(`Waiting for an answer on ${url}.`, minutes + 2)] : []),
      ...shell(`gh issue view ${number} --json url,comments`, JSON.stringify({ url, comments: [cited] }), minutes + 1),
      ...shell(`gh api repos/example/widgets/issues/comments/${number} -X PATCH -F body=@status`,
        JSON.stringify({ html_url: `${url}#issuecomment-${number}`, body: `${body ?? `Waiting for an answer on [the reply](${cited.url})`}\n<!-- ouro-drain-status -->` }), minutes),
    ];
  };
  const first = status(17, 16);
  const both = [...first, ...status(18, 12)];
  const run = async (events) => {
    f.history('drain', events, true);
    await f.duty().run();
    return f.status().jobs.sessions[0].waits.map((w) => w.target);
  };
  assert.deepEqual(await run(first), ['example/widgets#17']);
  assert.deepEqual(await run(both), ['example/widgets#17', 'example/widgets#18']);
  assert.equal(f.notices.length, 2);
  assert.match(f.notices[1], /widgets#18/);
  assert.doesNotMatch(f.notices[1], /widgets#17/);
  assert.deepEqual(await run([...both, ...status(18, 8, 'Building it.')]), ['example/widgets#17']);
  assert.equal(f.notices.length, 2);
});

test('an exact read_bash terminal receipt settles its shell even without a notification', async () => {
  const f = fixture();
  for (const [id, output] of [['ended', '<shellId: 7 completed with exit code 1>'],
    ['other', '<shellId: 8 completed with exit code 0>'], ['quoted', '<shellId: 7 completed with exit code 0>\nstill running']]) {
    f.history(id, [...call('bash', { mode: 'async', shellId: 7 }, '<shellId: 7>', 24), message('Waiting for shell 7.', 19),
      ...call('read_bash', { shellId: '7' }, output, 16)], true);
  }
  await f.duty().run();
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0], /cli ended:.*shell finished/);
  assert.doesNotMatch(f.notices[0], /cli (other|quoted):/);
});

test('a test can regress after passing and repeated failures do not restart the review clock', async () => {
  const f = fixture();
  const fail = (minutes) => shell('node --test', 'not ok 1 - save', minutes, 1);
  const passed = shell('node --test', 'ok 1 - save', 22);
  const start = [...fail(27), ...change, ...passed, message('Waiting for verification.', 20)];
  f.history('regression', [...start, ...fail(15), ...fail(1)], true);
  f.history('still-broken', [...fail(26), ...change, message('Waiting for verification.', 18), ...fail(12), ...fail(1)], true);
  await f.duty().run();
  assert.equal(f.notices.length, 1);
  for (const job of f.status().jobs.sessions) {
    assert.equal(job.state, 'needs review');
    assert.equal(job.fault.state, 'failed again');
    assert.equal(job.fault.at, iso(1));
  }
});

test('another issue’s read failure and an unrelated edit cannot retire a saved issue wait', async () => {
  const f = fixture();
  const saved = shell('gh api repos/example/widgets/issues/comments/250 -X PATCH -F body=@status',
    JSON.stringify({ html_url: `${link}#issuecomment-250`, body: `${waiting}\n<!-- ouro-drain-status -->` }), 16);
  const a = [...observedReply, ...saved];
  f.history('other-read', [...a, ...shell('gh issue view 18 -R example/widgets --json url,comments', 'offline', 14, 1)], true);
  f.history('other-edit', [...a, ...call('edit', {}, 'ok', 9)], true);
  f.history('same-read', [...a, ...shell('gh issue view 17 -R example/widgets --json url,comments', 'offline', 14, 1)], true);
  await f.duty().run();
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0], /cli other-read:/);
  assert.match(f.notices[0], /cli other-edit:/);
  assert.doesNotMatch(f.notices[0], /cli same-read:|changed a file/);
});

test('a marked or recorded automatic message cannot clear a wait or lift a person’s stop', async () => {
  const f = fixture();
  noteAutomatic(f.home, 'recorded notice');
  const wait = [...observedReply, message(waiting, 14)];
  const wake = ['user.message', { content: 'wake\n<!-- shepherd-wake: abc -->' }, at(13)];
  const notice = ['user.message', { content: 'recorded notice' }, at(12)];
  f.history('kept', [...wait, wake, notice], true);
  f.history('stopped', [['abort', { reason: 'user_abort' }, at(27)], ['user.message', { content: 'recorded notice' }, at(26)], ...wait], true);
  f.history('person', [...wait, ['user.message', { content: 'A new job' }, at(12)]], true);
  await f.duty().run();
  assert.match(f.notices[0], /cli kept:/);
  assert.doesNotMatch(f.notices[0], /cli (stopped|person):/);
});

test('an issue-only wait finds a later external reply, but the question and own updates cannot answer it', async () => {
  const f = fixture();
  const question = { ...reply, createdAt: iso(25), viewerDidAuthor: true };
  const later = { ...reply, url: `${link}#issuecomment-302`, viewerDidAuthor: false };
  f.history('question', [message(`Waiting for an answer to [my question](${comment}).`, 23), ...snapshot(link, [question])], true);
  for (const [id, change] of [['external', {}], ['own', { viewerDidAuthor: true }], ['status', { body: '<!-- ouro-drain-status -->' }]]) {
    f.history(id, [message(`Waiting for an answer on ${link}.`, 23), ...snapshot(link, [question, { ...later, ...change }])], true);
  }
  await f.duty().run();
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0], /cli external:.*reply to review/);
  assert.doesNotMatch(f.notices[0], /cli (question|own|status):/);
});

test('a terminal event resolves a previously observed native wait without requiring magic words', async () => {
  const f = fixture();
  const shellStart = call('bash', { mode: 'async', shellId: '7' }, '<shellId: 7>', 24);
  const agentStart = [['subagent.started', { executionMode: 'background', toolCallId: 'read' }, at(23)]];
  const ended = ['system.notification', { kind: { type: 'shell_completed', shellId: 7 } }, at(12)];
  f.history('shell', shellStart, true);
  f.history('agent', agentStart, true);
  f.history('notified', agentStart, true);
  await f.duty().run();
  assert.equal(f.notices.length, 0);
  f.history('shell', [...shellStart, ended], true);
  f.history('agent', [...agentStart, ['subagent.completed', { toolCallId: 'read' }, at(14)]], true);
  f.history('notified', [...agentStart, ['system.notification', { kind: { type: 'agent_completed', agentId: 'read' } }, at(13)]], true);
  f.history('fast', [...shellStart, ended], true);
  await f.duty().run();
  await f.duty().run();
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0], /cli shell:.*shell finished/);
  assert.match(f.notices[0], /cli agent:.*agent finished/);
  assert.match(f.notices[0], /cli notified:.*agent finished/);
  assert.doesNotMatch(f.notices[0], /cli fast:/);
});

test('a missing sender can recover after backoff; a personal timeout counts as sent and never repeats', async () => {
  for (const timeout of [true, false]) {
    const f = fixture();
    f.history('waiting', [...observedReply, message(waiting, 14)], true);
    const personal = timeout ? { card: 'fake', ouro: path.join(f.home, 'fake') } : null;
    const send = tellAgent({ home: f.home, state: f.home, env: { PATH: f.home }, personal,
      runPersonal: (_file, _args, _opts, cb) => cb(Object.assign(new Error('timeout'), { killed: true }), '', '') });
    let attempts = 0;
    f.d.tell = (...args) => ++attempts === 1 ? send(...args) : { ok: true };
    await f.duty().run();
    await f.duty().run();
    assert.equal(attempts, 1);
    const delivery = () => watchStatus(f.home, { now: f.d.now() }).jobs.sessions[0].waits[0].notice;
    assert.equal(delivery(), timeout ? 'sent' : 'not sent');
    f.d.now = () => now + 31 * 60000;
    await f.duty().run();
    assert.equal(attempts, timeout ? 1 : 2);
    assert.equal(delivery(), 'sent');
  }
});

test('a first timeout does not prove recurrence', async () => {
  const f = fixture();
  f.history('first', [...change, message('Waiting for a successful session listing.', 20)], true);
  fs.writeFileSync(path.join(f.home, FILE), JSON.stringify({ at: at(16), list: 'timed_out' }));
  await f.duty().run();
  assert.equal(f.status().jobs.sessions[0].fault, null);
  assert.equal(f.notices.length, 0);
});

test('large histories catch up in bounded reads while older unanswered permissions still stand', async () => {
  const f = fixture();
  const filler = Array.from({ length: 10 }, () => message('x'.repeat(512 * 1024), 25));
  const recent = [...filler, ...observedReply, message(waiting, 14)];
  f.history('large', recent, true);
  f.history('permission', [['permission.requested', { requestId: 'p' }, at(29)], ...recent], true);
  f.history('earlier-hold', [message(`${waiting}\nHold: h7:build`, 27), ...recent], true);
  const watch = f.duty();
  await watch.run();
  await watch.run();
  await watch.run();
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0], /cli large:/);
  assert.doesNotMatch(f.notices[0], /cli (permission|earlier-hold):/);
});

test('a new reply can earn another review, while rereading the same comments cannot', async () => {
  const f = fixture();
  const first = { ...reply, viewerDidAuthor: false };
  const second = { ...reply, viewerDidAuthor: false, url: `${link}#issuecomment-303`, createdAt: iso(15) };
  const start = [message(`Waiting for an answer on ${link}.`, 24), ...snapshot(link, [first])];
  f.history('two', start, true);
  await f.duty().run();
  const next = shell('gh issue view 17 --json url,comments', JSON.stringify({ url: link, comments: [first, second] }), 13);
  f.history('two', [...start, ...next], true);
  await f.duty().run();
  await f.duty().run();
  assert.equal(f.notices.length, 2);
});

test('a local question or test result cannot answer an unrelated saved claim', async () => {
  const f = fixture();
  const saved = (n, what, minutes) => shell(`gh api repos/example/widgets/issues/comments/${n} -X PATCH -F body=@status`,
    JSON.stringify({ html_url: `https://github.com/example/widgets/issues/${n}#issuecomment-${n}`, body: `Waiting for ${what}.\n<!-- ouro-drain-status -->` }), minutes);
  f.history('many', [...shell('node --test', 'not ok 1 - save', 27, 1), ...change,
    ...saved(12, 'an answer', 22), ...saved(13, 'an answer', 21), ...saved(14, 'verification', 20),
    ...call('ask_user', {}, 'a local answer', 19), ...shell('node --test', 'not ok 1 - save', 16, 1)], true);
  await f.duty().run();
  const waits = f.status().jobs.sessions[0].waits;
  assert.equal(waits.length, 3);
  assert.ok(waits.every((w) => w.answer === 'unknown' && !w.notice));
  assert.deepEqual(f.notices, []);
});

test('an answer-shaped link to the question is not a reply, even if someone else posted it', async () => {
  const f = fixture();
  const ask = `Waiting for a reply to [my request for an answer](${comment}).`;
  for (const owner of [true, false, undefined]) {
    f.history(`owner-${owner}`, [...snapshot(link, [{ ...reply, viewerDidAuthor: owner }]), message(ask, 12)], true);
  }
  await f.duty().run();
  assert.ok(f.status().jobs.sessions.every((s) => s.waits[0].answer === 'unknown'));
  assert.deepEqual(f.notices, []);
});

test('a torn pass cannot consume a native wait or manufacture completion of a reused handle', async () => {
  const f = fixture();
  const started = (minutes) => call('bash', { mode: 'async', shellId: 7 }, '<shellId: 7>', minutes);
  for (const id of ['same', 'reused']) f.history(id, started(24), true);
  await f.duty().run();
  for (const id of ['same', 'reused']) fs.appendFileSync(f.d.historyPath(id), '{"type":');
  await f.duty().run();
  assert.deepEqual(f.notices, []);
  for (const id of ['same', 'reused']) {
    f.history(id, [...started(id === 'same' ? 24 : 22), ['system.notification', { kind: { type: 'shell_completed', shellId: 7 } }, at(13)]], true);
  }
  await f.duty().run();
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0], /cli same:/);
  assert.doesNotMatch(f.notices[0], /cli reused:/);
});

test('a personal command failure after possible submission stays unconfirmed and goes again only after the backoff', async () => {
  const f = fixture();
  const pr = 'https://github.com/example/widgets/pull/4';
  f.history('waiting', [message(`Waiting for ${pr} to merge.`, 19),
    ...shell('gh pr view 4 --json url,state', JSON.stringify({ url: pr, state: 'MERGED' }), 18)], true);
  let attempts = 0;
  f.d.tell = tellAgent({ home: f.home, state: f.home, personal: { card: 'fake', ouro: path.join(f.home, 'fake') },
    runPersonal: (_file, _args, _opts, cb) => { attempts++; cb(Object.assign(new Error('lost reply'), { code: 1 }), '', 'disconnected'); } });
  await f.duty().run();
  await f.duty().run();
  assert.equal(attempts, 1);
  f.d.now = () => now + 31 * 60000;
  await f.duty().run();
  assert.equal(attempts, 2);
  assert.equal(watchStatus(f.home, { now: f.d.now() }).jobs.sessions[0].waits[0].notice, 'unconfirmed');
});

test('a changing large history and a failed read stay local to that job and recover on a stable pass', async () => {
  const f = fixture();
  const pr = 'https://github.com/example/widgets/pull/4';
  const ordinary = [message(`Waiting for ${pr} to merge.`, 19),
    ...shell('gh pr view 4 --json url,state', JSON.stringify({ url: pr, state: 'MERGED' }), 18)];
  const filler = Array.from({ length: 10 }, () => message('x'.repeat(512 * 1024), 25));
  f.history('healthy', ordinary, true);
  f.history('unreadable', [...filler, ...ordinary], true);
  f.history('appending', [...filler, ...ordinary, message('later than the sampled clock', -1)], true);
  const file = f.d.historyPath;
  let lookups = 0;
  f.d.historyPath = (id) => id === 'unreadable' && ++lookups === 3 ? path.join(f.home, 'absent') : file(id);
  const watch = f.duty();
  await watch.run();
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0], /cli healthy:/);
  assert.ok(f.status().jobs.sessions.find((s) => s.id === 'unreadable').problem);
  await watch.run();
  assert.doesNotMatch(f.notices.join('\n'), /cli appending:/);
  f.d.now = () => now + 2 * 60000;
  for (let i = 0; i < 3; i++) await watch.run();
  assert.match(f.notices.join('\n'), /cli appending:/);
  assert.match(f.notices.join('\n'), /cli unreadable:/);
});

test('an ordinary restart can show fresh evidence but never lifts an explicit stop', async () => {
  const f = fixture();
  for (const id of ['resumed', 'aborted']) {
    const stop = id === 'aborted' ? [['abort', { reason: 'user_initiated' }, at(29)]] : [];
    f.history(id, [...stop, ['session.shutdown', {}, at(28)], ['session.resume', { sessionId: id }, at(27)],
      ['user.message', { content: 'The app was restarted at 00:01' }, at(26)], ...change,
      message(`Waiting for ${link} to close.`, 21),
      ...shell('gh issue view 17 --json url,state', JSON.stringify({ url: link, state: 'CLOSED' }), 15)], true);
  }
  await f.duty().run();
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0], /cli resumed:/);
  assert.doesNotMatch(f.notices[0], /cli aborted:/);
});

test('a repeated assistant wait shares the saved hold, its original time and its clear in either order', async () => {
  const f = fixture();
  const wait = `Waiting for an answer on ${link}.`;
  const saved = (minutes, body) => shell('gh api repos/example/widgets/issues/comments/250 -X PATCH -F body=@status',
    JSON.stringify({ html_url: `${link}#issuecomment-250`, body: `${body}\n<!-- ouro-drain-status -->` }), minutes);
  const unrelated = shell('gh api repos/example/widgets/issues/comments/251 -X PATCH -F body=@status',
    JSON.stringify({ html_url: `${link}0#issuecomment-251`, body: `Waiting for ${link}0 to close.\n<!-- ouro-drain-status -->` }), 26);
  const held = `${wait}\nLook again by: 2030-05-04T10:00Z\nHold: h7:build`;
  for (const savedFirst of [true, false]) {
    const id = `saved-first-${savedFirst}`;
    const steps = savedFirst ? [...saved(24, held), message(wait, 22)] : [message(wait, 24), ...saved(22, held)];
    f.history(id, [...unrelated, ...steps, ...snapshot(link, [reply])], true);
    f.history(`cleared-${id}`, [...unrelated, ...steps, ...snapshot(link, [reply]), ...saved(11, 'No longer waiting.')], true);
  }
  f.history('changed', [...saved(27, 'Waiting for verification.'), ...unrelated, message(held, 24),
    ...saved(22, wait), ...snapshot(link, [reply])], true);
  await f.duty().run();
  for (const job of f.status().jobs.sessions) {
    assert.ok(job.waits.some((w) => w.target === 'example/widgets#170'));
    if (job.id.startsWith('cleared-')) assert.equal(job.waits.length, 1);
    else {
      const answer = job.waits.find((w) => w.target === 'example/widgets#17');
      assert.equal(job.waits.length, 2);
      assert.equal(answer.answer, 'reply to review');
      assert.equal(answer.held, true);
      assert.equal(answer.since, iso(24));
      assert.equal(answer.lookAgainBy, '2030-05-04T10:00Z');
    }
  }
  assert.deepEqual(f.notices, []);
});

test('a fresh job after an automatic wake can move; finished work and a person’s stop stay retired', async () => {
  const f = fixture();
  const done = [...change, ...observedReply, ['session.task_complete', { summary: 'finished the first job' }, at(17)]];
  const wake = ['user.message', { content: 'new work\n<!-- shepherd-wake: next -->' }, at(15)];
  const fresh = [message(`Waiting for ${link} to close.`, 14),
    ...shell('gh issue view 17 --json url,state', JSON.stringify({ url: link, state: 'CLOSED' }), 12)];
  f.history('fresh', [...done, wake, ...fresh], true);
  f.history('retired', [...done, wake], true);
  f.history('no-wake', [...done, ...fresh], true);
  f.history('stopped', [...done, ['abort', { reason: 'user_initiated' }, at(16)], wake, ...fresh], true);
  await f.duty().run();
  const jobs = f.status().jobs.sessions;
  assert.deepEqual(jobs.map((j) => j.id), ['fresh']);
  assert.equal(jobs[0].lastProgress, null);
  assert.deepEqual(jobs[0].waits.map((w) => w.answer), ['closed']);
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0], /cli fresh:/);
});
