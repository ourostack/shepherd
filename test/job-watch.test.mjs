import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFakeApp, writeHistory } from './fake-app.mjs';
import { nativeRetirementDb } from './fake-retire.mjs';
import { deps } from '../src/sessions.mjs';
import { renderWatch, watchStatus } from '../src/health-watch.mjs';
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
const reply = { url: comment, body: 'sensitive reply', createdAt: iso(20) };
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
  const history = [...change, ...snapshot(link, [reply]), message(waiting, 16),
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
    held: [...snapshot(link, [reply]), message(`${waiting}\nHold: h7:build`, 12)],
    input: [...snapshot(link, [reply]), message(waiting, 12), ['permission.requested', { requestId: 'p' }, at(10)]],
    stopped: [...snapshot(link, [reply]), message(waiting, 12), ['abort', { reason: 'user_initiated' }, at(10)]],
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
  const sample = (list, minutes) => fs.appendFileSync(path.join(f.home, FILE), `${JSON.stringify({ at: at(minutes), list })}\n`);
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
  sample('completed', 2);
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
    const file = f.history(id, [...snapshot(link, [reply]), message(waiting, 12)], true);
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
    f.history(id, [...snapshot(link, [reply]), ...edit(id === 'different' ? `${link}0` : link, id === 'draft' ? 1 : 0)], true);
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
  const view = snapshot(link, [reply]);
  f.history('hold', [...view, message(`${waiting}\nHold: h7:build`, 12), message(waiting, 11)], true);
  f.history('recheck-failed', [...view, message(waiting, 13), ...shell('gh issue view 17 --json url,comments', 'offline', 9, 1)], true);
  f.history('not-yet', [...view, message(waiting, 1)], true);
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
    const cited = { ...reply, url: `${url}#issuecomment-${number + 100}` };
    return [
      ...shell(`gh issue view ${number} --json url,comments`, JSON.stringify({ url, comments: [cited] }), minutes + 1),
      ...shell(`gh api repos/example/widgets/issues/comments/${number} -X PATCH -F body=@status`,
        JSON.stringify({ html_url: `${url}#issuecomment-${number}`, body: `${body ?? `Waiting for an answer on ${cited.url}`}\n<!-- ouro-drain-status -->` }), minutes),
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
