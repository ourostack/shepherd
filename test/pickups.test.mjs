// Desk's shared pickups, each delivered to one new worker, against a fake app and Desk's real output shape. The fake Desk keeps
// one offer: it repeats it until its save is acknowledged, and checks it again on request. Nothing real is touched.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deliverPickups, pickupLines, pickupSource, readPickups, savePickups } from '../src/pickups.mjs';
import { promptHash } from '../src/history.mjs';
import { deps } from '../src/sessions.mjs';
import { drainsDir } from '../src/store.mjs';
import { parseWakeOutput, planWakes, readWakeDecisions, readWakeStates, runWakeRunners, runnerDeps, wakeStatusLines, wakesConfig } from '../src/wakes.mjs';
import { startFakeApp } from './fake-app.mjs';
import { WORKSPACE_SESSION, copilotReplies } from './fake-copilot.mjs';

const REPO = 'example/widgets';
const ID = `pickup-${'a1'.repeat(32)}`;
const HOUR = 3600_000;
const ok = (value) => ({ ok: true, stdout: JSON.stringify(value), error: null });

// Desk, the app and one runner. `desk` and `reply` change what each says. go(ms) is one pass of the watch, ms after the first.
async function world(fn, { workspace = {}, drains = [{ repo: REPO, pickupJournal: {} }], runner: over = {}, require_model } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-pickups-'));
  const dir = drainsDir();
  fs.mkdirSync(dir, { recursive: true });
  const [config, state] = ['config.json', 'state.json'].map((name) => path.join(dir, name));
  const launcher = path.join(dir, 'run.mjs');
  fs.writeFileSync(config, JSON.stringify({ drains }));
  const home = path.join(root, 'app');
  const workspaces = [];
  const base = copilotReplies({ workspaces, projects: [{ id: 'p1', name: 'widgets', mainRepoPath: root, githubOwner: 'example', githubRepo: 'widgets' }] });
  const w = {
    root, config, state, launcher, workspaces, calls: [], reply: null, workspace,
    offer: {
      repo: REPO, number: 7, title: 'Repair a widget', updatedAt: '2026-11-16T15:58:00Z', seenAt: '2026-11-16T16:00:00.000Z', why: 'new issue',
      claimMarker: '<!-- ouro-drain-status -->\n<!-- ouro-pickup 00000000-0000-4000-8000-000000000007 claim -->',
      answerMarker: '<!-- ouro-drain-status -->\n<!-- ouro-pickup 00000000-0000-4000-8000-000000000007 answer -->',
      code: 'drains_pickup_unconfirmed', message: `Read ${REPO}#7 and check who is working on it. Use the draining-issues skill.`,
      pickupId: ID, ack: [process.execPath, launcher, 'ack', '--repo', REPO, '--wake', ID, '--config', config, '--state', state],
    },
    entry: { number: 7, updatedAt: '2026-11-16T15:58:00Z', offeredAt: '2026-11-16T16:00:00.000Z', status: 'unconfirmed', runnerSave: 'pending' },
    ack() {
      const changed = w.entry.runnerSave === 'pending';
      w.entry.runnerSave = 'saved';
      return ok({ ok: true, changed, reason: changed ? 'saved' : 'already_saved' });
    },
    poll: () => ok({ at: w.entry.offeredAt, wakes: [], pickups: w.entry.runnerSave === 'pending' ? [w.offer] : [], pickupState: { [REPO]: [w.entry] }, status: ['shared pickup'], errors: [], calls: 1 }),
    resume: () => ok({ at: w.entry.offeredAt, wakes: [], pickups: [], status: [], errors: [], resumed: w.offer, pickupState: { [REPO]: [w.entry] } }),
  };
  const app = await startFakeApp(home, { reply: (m, say) => {
    const own = w.reply?.(m, say);
    if (own) return own;
    if (m.type === 'create_session' && !workspaces.length) {
      workspaces.push({ id: 'w-new', name: 'new', workspaceType: 'worktree', repositoryId: 'p1', session: { sessionId: WORKSPACE_SESSION, isRunning: true, executionLocation: 'local' }, ...w.workspace });
    }
    return base(m);
  } });
  w.app = app;
  w.createConfigFile = path.join(root, 'create.json');
  if (require_model) fs.writeFileSync(w.createConfigFile, JSON.stringify({ require_model }));
  let clock = Date.now();
  const start = clock;
  // Real milliseconds for the pretend app to answer over its real socket, however busy the machine.
  w.d = { ...deps({ copilotHome: home, state: path.join(root, 'state') }), createConfigFile: w.createConfigFile, sendWaitMs: 5000, now: () => clock, sql: async () => [] };
  w.runner = { name: 'pickups', command: [process.execPath, launcher, 'poll', '--pickup-receipts', '--config', config, '--state', state], everySeconds: 300, delivery: 'immediate', pickups: {}, ...over };
  const run = async (argv) => {
    const kind = argv[2] === 'ack' ? 'ack' : argv.includes('--resume') ? 'resume' : 'poll';
    w.calls.push(kind);
    if (kind === 'ack') assert.deepEqual(argv, w.offer.ack);
    if (kind === 'resume') assert.deepEqual(argv, [process.execPath, launcher, 'poll', '--pickup-receipts', '--resume', `${w.offer.repo}#7`, '--config', config, '--state', state]);
    return w[kind](argv);
  };
  w.go = async (ms = 0) => {
    clock = start + ms;
    return (await runWakeRunners(w.d.state, [w.runner], runnerDeps(w.d, clock, run))).pickups;
  };
  w.run = run;
  w.count = (type) => app.received.filter((m) => m.type === type).length;
  w.status = () => readPickups(w.d.state);
  w.lines = () => wakeStatusLines([w.runner], readWakeStates(w.d.state), clock, readWakeDecisions(w.d.state), w.status()).join('\n');
  w.record = () => JSON.parse(fs.readFileSync(path.join(w.d.state, 'pickups', `${ID}.json`), 'utf8')).data;
  w.land = (change = {}) => {
    const sent = app.received.findLast((m) => m.type === 'send_message');
    const file = w.d.historyPath(WORKSPACE_SESSION);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify({ type: 'user.message', timestamp: new Date(clock + 1000).toISOString(), data: { content: sent.prompt, requestId: sent.request_id, ...change } })}\n`);
  };
  try { return await fn(w); } finally {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('a pickup reaches one new worker with Desk\'s message and markers unchanged, and only Desk ends it', async () => {
  await world(async (w) => {
    const first = await w.go();
    assert.equal(first.lastError, undefined);
    assert.equal(first.lastPickupsDelivered, 1);
    assert.deepEqual(w.calls, ['poll', 'ack', 'resume', 'resume'], 'saved, confirmed, then checked before the session and again before its first message');
    const sent = w.app.received.filter((m) => m.type === 'send_message');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].session_id, WORKSPACE_SESSION);
    for (const text of [w.offer.message, w.offer.claimMarker, w.offer.answerMarker]) assert.ok(sent[0].prompt.includes(text));
    assert.ok(sent[0].prompt.includes(JSON.stringify([process.execPath, w.launcher, 'status', '--config', w.config, '--state', w.state])));
    assert.doesNotMatch(sent[0].prompt, /unknown agent/);
    assert.match(w.lines(), /shared pickup example\/widgets#7: delivered to session ws-session-1111-2222-3333-444444444444, not claimed yet/);
    for (let i = 1; i < 4; i++) assert.equal((await w.go(i * HOUR)).lastError, undefined);
    assert.equal(w.count('send_message'), 1);
    assert.equal(w.count('create_session'), 1);
    assert.equal(w.status()[0].state, 'delivered', 'delivery is never a claim');
    w.entry = { ...w.entry, status: 'claimed', commentId: 5 };
    await w.go(5 * HOUR);
    assert.deepEqual(w.status(), []);
    assert.deepEqual(readWakeDecisions(w.d.state).map((entry) => entry.decision), ['delivered', 'acknowledged']);
    assert.doesNotMatch(JSON.stringify([readWakeDecisions(w.d.state), readWakeStates(w.d.state)]), /ouro-pickup|draining-issues/);
  });
});

test('a poll with no pickups starts nothing and asks the app nothing', async () => {
  await world(async (w) => {
    w.poll = () => ok({ wakes: [], pickups: [], pickupState: { [REPO]: [] }, status: [], errors: [] });
    await w.go();
    assert.deepEqual([w.calls, w.app.received, w.status()], [['poll'], [], []]);
  });
});

test('a lost or refused save starts no worker, and the same callback is tried again', async () => {
  await world(async (w) => {
    const { ack } = w;
    for (const answer of [{ ok: false, error: 'timed out' }, ok({ ok: false, changed: false, reason: 'unverified' }), ok({ ok: true, changed: false, reason: 'saved' }), { ok: true, stdout: 'saved' }]) {
      w.ack = () => answer;
      assert.match((await w.go()).lastError, /example\/widgets#7: saved here, no worker yet.*has not confirmed the save/);
    }
    // Desk saved it, but the answer was lost.
    w.ack = () => { ack(); return { ok: false, error: 'closed' }; };
    await w.go();
    assert.equal(w.app.received.length, 0);
    w.ack = ack;
    assert.equal((await w.go()).lastPickupsDelivered, 1);
    assert.equal(w.count('send_message'), 1);
  });
  await world(async (w) => {
    w.ack = () => ok({ ok: false, changed: false, reason: 'stale_or_wrong_observer' });
    assert.match((await w.go()).lastError, /Desk refused the save/);
    assert.match(w.lines(), /Desk refused the save/);
    assert.equal(w.app.received.length, 0);
  });
});

test('anything but the exact saved offer holds the worker, and it stays recoverable', async () => {
  await world(async (w) => {
    const { resume } = w;
    const answers = [
      { errors: [{ error: 'Issue changed' }], pickupState: {} },
      { errors: [], resumed: { ...w.offer, message: 'Something else' } },
      { errors: [], resumed: w.offer, pickupState: { [REPO]: [{ ...w.entry, runnerSave: 'pending' }] } },
      { errors: [], resumed: w.offer, pickupState: { [REPO]: [{ ...w.entry, runnerSave: 'saved', status: 'claimed' }] } },
      { resumed: w.offer, pickupState: { [REPO]: [{ ...w.entry, runnerSave: 'saved' }] } },
    ];
    for (const [i, answer] of answers.entries()) {
      w.resume = () => ok(answer);
      assert.match((await w.go(i * 2 * HOUR)).lastError, /no worker has it yet/);
      assert.equal(w.app.received.length, 0);
    }
    assert.match(w.lines(), /no worker has it yet.*Shepherd tries again after 20/);
    w.resume = resume;
    assert.equal((await w.go(24 * HOUR)).lastPickupsDelivered, 1);
  });
});

test('a refused recheck shows the code Desk gave for it', async () => {
  await world(async (w) => {
    w.resume = () => ok({ errors: [{ error: 'No pickup was verified', code: 'quota-hold' }], pickupState: {} });
    assert.match((await w.go()).lastError, /Desk could not check it again \(No pickup was verified; quota-hold\)/);
  });
});

const obsolete = () => ok({ errors: [{ code: 'drains_pickup_obsolete', error: 'The issue is closed or gone, so there is nothing to dispatch' }], pickupState: {} });

test('an obsolete pickup retires once before create or send, survives restart and allows a new offer', async () => {
  for (const at of ['before create', 'before send']) await world(async (w) => {
    const { resume } = w;
    w.resume = () => ok({ errors: [{ code: 'drains_poll_timeout', error: 'Not verified' }] });
    assert.match((await w.go()).lastError, /Not verified/);
    let checks = 0;
    w.resume = () => (++checks === (at === 'before create' ? 1 : 2) ? obsolete() : resume());
    assert.equal((await w.go(HOUR)).lastError, undefined, at);
    assert.deepEqual(w.status(), []);
    assert.deepEqual([w.count('create_session'), w.count('send_message')], [at === 'before create' ? 0 : 1, 0]);
    assert.equal(w.record().phase, 'obsolete');
    assert.equal(w.record().retryAt, undefined);
    const decisions = readWakeDecisions(w.d.state);
    assert.equal(decisions.length, 2, 'one transient refusal and one terminal decision');
    assert.equal(decisions[1].decision, 'undeliverable');
    assert.match(decisions[1].reason, /closed or gone.*new pickup/i);
    assert.doesNotMatch(w.lines(), /last error:|no worker has it yet|tries again/);
    const calls = [...w.calls];
    const record = w.record();
    const { state, copilotHome } = w.d;
    w.d = { ...w.d, ...deps({ copilotHome, state }), now: w.d.now, sql: async () => [] };
    for (let i = 2; i < 5; i++) {
      assert.equal((await w.go(i * HOUR)).lastError, undefined);
      assert.deepEqual(w.status(), []);
    }
    assert.deepEqual(w.calls.slice(calls.length), ['poll', 'poll', 'poll'], 'never rechecks the retired pickup');
    assert.deepEqual(w.record(), record, 'the terminal record is durable');
    assert.deepEqual(readWakeDecisions(state), decisions, 'no repeated terminal decision');
    w.offer = { ...w.offer, pickupId: `pickup-${'b2'.repeat(32)}`, updatedAt: '2026-11-17T15:58:00Z' };
    w.offer.ack = [...w.offer.ack];
    w.offer.ack[6] = w.offer.pickupId;
    w.entry = { ...w.entry, updatedAt: w.offer.updatedAt, offeredAt: '2026-11-17T16:00:00Z', runnerSave: 'pending' };
    w.resume = resume;
    assert.equal((await w.go(5 * HOUR)).lastPickupsDelivered, 1);
    await w.go(6 * HOUR);
    assert.equal(w.count('send_message'), 1, 'the reopened issue reaches exactly one worker');
    assert.equal(w.status().length, 1);
    assert.equal(w.status()[0].pickup_id, w.offer.pickupId);
  });
});

test('a late obsolete recheck retires even when the send socket has already timed out', async () => {
  await world(async (w) => {
    const { resume } = w;
    let checks = 0;
    w.d.sendWaitMs = 50;
    w.resume = () => ++checks === 2 ? new Promise((resolve) => setTimeout(() => resolve(obsolete()), 150)) : resume();
    assert.equal((await w.go()).lastError, undefined);
    assert.deepEqual(w.status(), []);
    assert.deepEqual([w.count('create_session'), w.count('send_message')], [1, 0]);
    assert.equal(readWakeDecisions(w.d.state).length, 1);
    await w.go(HOUR);
    assert.equal(checks, 2);
    assert.equal(readWakeDecisions(w.d.state).length, 1);
  });
});

test('an interruption after retirement cannot lose or duplicate its decision', async () => {
  await world(async (w) => {
    w.resume = obsolete;
    await assert.rejects(runWakeRunners(w.d.state, [w.runner], {
      ...runnerDeps(w.d, w.d.now(), w.run),
      onDecisions() { throw new Error('interrupted before decision log'); },
    }), /interrupted before decision log/);
    assert.equal(w.record().phase, 'obsolete');
    const decisions = readWakeDecisions(w.d.state);
    assert.equal(decisions.length, 1);
    assert.equal(decisions[0].decision, 'undeliverable');
    for (let i = 1; i < 4; i++) await w.go(i * HOUR);
    assert.deepEqual(readWakeDecisions(w.d.state), decisions);
    assert.deepEqual(w.status(), []);
    assert.deepEqual(w.calls, ['poll', 'ack', 'resume', 'poll', 'poll', 'poll']);
  });
});

test('malformed or ambiguous obsolete answers remain retryable', async () => {
  for (const errors of [
    { 0: { code: 'drains_pickup_obsolete' } },
    'drains_pickup_obsolete',
    [{ error: 'drains_pickup_obsolete' }],
    [{ code: 'drains_pickup_obsolete' }, { code: 'drains_poll_timeout' }],
  ]) await world(async (w) => {
    w.resume = () => ok({ errors });
    assert.match((await w.go()).lastError, /no worker has it yet/);
    assert.equal(w.record().phase, 'acked');
    assert.equal(w.status().length, 1);
    await w.go(HOUR);
    assert.equal(w.calls.filter((call) => call === 'resume').length, 2);
    assert.equal(w.count('create_session'), 0);
  });
});

test('an issue that changes while the session starts leaves that session without a message, then uses it', async () => {
  await world(async (w) => {
    const { resume } = w;
    let checks = 0;
    w.resume = () => (++checks === 2 ? ok({ errors: [{ error: 'Issue changed' }] }) : resume());
    assert.match((await w.go()).lastError, /first message has delivery state not_sent.*Issue changed/);
    assert.deepEqual([w.count('create_session'), w.count('send_message')], [1, 0]);
    assert.equal(w.status()[0].session_id, WORKSPACE_SESSION);
    assert.doesNotMatch(w.lines(), /shepherd create/);
    assert.equal((await w.go(HOUR)).lastPickupsDelivered, 1);
    assert.deepEqual([w.count('create_session'), w.count('send_message')], [1, 1]);
  });
});

for (const [name, session, reason] of [
  ['on another machine', { executionLocation: 'far' }, /runs session .* on another machine/],
  ['with no stated location', { executionLocation: undefined }, /does not say where session .* runs/],
]) test(`a worker ${name} gets no first message until the app says it is local`, async () => {
  await world(async (w) => {
    assert.match((await w.go()).lastError, reason);
    const receipts = fs.readdirSync(path.join(w.d.state, 'create-receipts'), { recursive: true }).length;
    for (let i = 1; i < 6; i++) assert.match((await w.go(i * 2 * HOUR)).lastError, reason);
    assert.equal(w.count('send_message'), 0);
    assert.equal(fs.readdirSync(path.join(w.d.state, 'create-receipts'), { recursive: true }).length, receipts, 'a long hold leaves no trail of receipts');
    w.workspaces[0].session.executionLocation = 'local';
    assert.equal((await w.go(24 * HOUR)).lastPickupsDelivered, 1);
    assert.deepEqual([w.count('create_session'), w.count('send_message')], [1, 1]);
  }, { workspace: { session: { sessionId: WORKSPACE_SESSION, ...session } } });
});

test('a first message with no reply stays with its session, across restarts, until its exact receipt', async () => {
  await world(async (w) => {
    w.reply = (m) => (m.type === 'send_message' ? [] : null);
    const first = await w.go();
    assert.equal(first.lastPickupsDelivered, 0);
    assert.match(first.lastError, /may have it, but Shepherd has no receipt.*will not be sent again/);
    fs.rmSync(path.join(w.d.state, 'wake-runners.json'));
    w.land({ requestId: 'another-request' });
    w.reply = null;
    for (let i = 1; i < 4; i++) assert.equal((await w.go(i * HOUR)).lastPickupsDelivered, 0, 'the same text under another request is not a receipt');
    // The app says what the session waits on through its history.
    fs.appendFileSync(w.d.historyPath(WORKSPACE_SESSION), `${JSON.stringify({ type: 'permission.requested', timestamp: new Date().toISOString(), data: { requestId: 'r1', permissionRequest: { kind: 'shell' } } })}\n`);
    await w.go(4 * HOUR);
    assert.equal(w.status()[0].awaiting, 'permission');
    assert.match(w.lines(), /ws-session-1111-2222-3333-444444444444 is waiting for a permission prompt/);
    w.land();
    assert.equal((await w.go(5 * HOUR)).lastPickupsDelivered, 1);
    assert.deepEqual([w.count('create_session'), w.count('send_message')], [1, 1]);
  });
});

test('a lost session reply is recovered into the same session, never a second one', async () => {
  await world(async (w) => {
    w.reply = (m) => {
      if (m.type !== 'create_session') return null;
      w.workspaces.push({ id: 'w-new', repositoryId: 'p1', workspaceType: 'worktree', session: { sessionId: WORKSPACE_SESSION, executionLocation: 'local' } });
      return [{ type: 'socket_error' }];
    };
    assert.match((await w.go()).lastError, /creation is unknown/);
    assert.equal((await w.go(HOUR)).lastPickupsDelivered, 1);
    assert.deepEqual([w.count('create_worktree_workspace'), w.count('create_session'), w.count('send_message')], [1, 1, 1]);
  });
});

// A busy app: it gets each request of these kinds, and answers none in time.
function slow(w, ...types) {
  const { exchange } = w.d;
  w.d.exchange = Object.assign((frames, options) => exchange(frames, types.includes(frames[0].type) ? { ...options, waitMs: 50 } : options), { supportsBeforeSend: true });
  w.reply = (m) => (types.includes(m.type) ? [] : null);
}
const history = (w, ...events) => {
  const file = w.d.historyPath(WORKSPACE_SESSION);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, events.map((event) => `${JSON.stringify({ timestamp: new Date().toISOString(), ...event })}\n`).join(''));
};
const mode = (newMode, more) => ({ type: 'session.mode_changed', data: { newMode }, ...more });
const sqlWorkspace = (row) => async (query) => (query.includes("LOWER(w.id) = 'w-new'") ? [{ project_session_id: 'w-new', session_id: WORKSPACE_SESSION, archived: 0, ...row }] : []);

test('a mode the app set too late counts on the next try, which comes within 15 minutes', async () => {
  await world(async (w) => {
    slow(w, 'set_session_mode');
    for (let i = 0; i < 6; i++) assert.match((await w.go(i * 15 * 60_000)).lastError, /did not confirm its mode.*first message was not sent/);
    assert.equal(w.count('set_session_mode'), 6, 'tried at least every 15 minutes');
    history(w, mode('interactive'), mode('autopilot', { agentId: 'helper' }));
    assert.match((await w.go(90 * 60_000)).lastError, /did not confirm its mode/, 'neither another mode nor a helper agent\'s counts');
    const asked = w.count('set_session_mode');
    history(w, mode('autopilot'));
    assert.equal((await w.go(105 * 60_000)).lastPickupsDelivered, 1);
    assert.equal(w.count('set_session_mode'), asked, 'what the session already did is not asked for again');
    assert.deepEqual([w.count('create_session'), w.count('send_message')], [1, 1]);
  });
});

test('a mode that arrives while Shepherd waits for the answer is enough', async () => {
  await world(async (w) => {
    slow(w, 'set_session_mode');
    const { reply } = w;
    w.reply = (m) => { if (m.type === 'set_session_mode') history(w, mode('autopilot')); return reply(m); };
    assert.equal((await w.go()).lastPickupsDelivered, 1);
    assert.equal(w.count('send_message'), 1);
  });
});

test('while the app cannot list its workspaces, its saved record of this workspace names the session', async () => {
  for (const lost of ['create_session', 'set_session_mode']) await world(async (w) => {
    slow(w, lost);
    const { reply } = w;
    w.reply = (m) => {
      if (m.type === 'create_session' && lost === m.type) w.workspaces.push({ id: 'w-new', repositoryId: 'p1', workspaceType: 'worktree', session: { sessionId: WORKSPACE_SESSION, executionLocation: 'local' } });
      return reply(m);
    };
    await w.go();
    history(w, mode('autopilot'));
    const { exchange } = w.d;
    let unlisted = 0;
    w.reply = null;
    // Only the list this create asks for fails. The check just before sending reads the app's own list.
    w.d.exchange = Object.assign(async (frames, options) => {
      if (frames[0].type === 'list_workspaces' && options.waitMs === 120_000) { unlisted += 1; return []; }
      return exchange(frames, options);
    }, { supportsBeforeSend: true });
    for (const [i, row] of [{ archived: 1 }, { session_id: null }, { session_id: 'another-session-2222' }].entries()) {
      w.d.sql = sqlWorkspace(row);
      if (row.session_id === 'another-session-2222' && lost === 'create_session') continue;
      assert.equal((await w.go((i + 1) * HOUR)).lastPickupsDelivered, 0, JSON.stringify(row));
    }
    w.d.sql = sqlWorkspace();
    assert.equal((await w.go(5 * HOUR)).lastPickupsDelivered, 1, lost);
    assert.ok(unlisted);
    assert.deepEqual([w.count('create_worktree_workspace'), w.count('create_session'), w.count('send_message')], [1, 1, 1]);
  });
});

test('a session only the saved record names is left alone unless the app says it runs here', async () => {
  for (const location of ['remote', null]) await world(async (w) => {
    slow(w, 'create_session');
    await w.go();
    w.reply = null;
    if (location) w.workspaces.push({ id: 'w-new', repositoryId: 'p1', workspaceType: 'worktree', session: { sessionId: WORKSPACE_SESSION, executionLocation: location } });
    const { exchange } = w.d;
    w.d.exchange = Object.assign(async (frames, options) => (frames[0].type === 'list_workspaces' && options.waitMs === 120_000 ? [] : exchange(frames, options)), { supportsBeforeSend: true });
    w.d.sql = sqlWorkspace();
    assert.equal((await w.go(HOUR)).lastPickupsDelivered, 0);
    for (let i = 2; i < 8; i++) await w.go(i * HOUR);
    assert.deepEqual([w.count('rename_session'), w.count('set_session_mode'), w.count('send_message')], [0, 0, 0], String(location));
    assert.equal(Date.parse(w.record().retryAt) - w.d.now(), (location ? 60 : 15) * 60_000);
  });
});

test('a connection lost after the app set the mode does not stop the message', async () => {
  await world(async (w) => {
    w.reply = (m) => {
      if (m.type !== 'set_session_mode') return null;
      history(w, mode('autopilot'));
      return [{ type: 'socket_error', message: 'closed' }];
    };
    assert.equal((await w.go()).lastPickupsDelivered, 1);
    assert.equal(w.count('send_message'), 1);
  });
});

test('a refused mode stops the message, even when the history shows that mode', async () => {
  await world(async (w) => {
    w.reply = (m) => {
      if (m.type !== 'set_session_mode') return null;
      history(w, mode('autopilot'));
      return [{ type: 'session_mode_result', session_id: m.session_id, request_id: m.request_id, ok: false, error: 'refused' }];
    };
    assert.match((await w.go()).lastError, /did not confirm its mode \(refused\)/);
    assert.equal(w.count('send_message'), 0);
  });
});

test('a late start sends nothing once somebody else has claimed the issue', async () => {
  await world(async (w) => {
    slow(w, 'set_session_mode');
    await w.go();
    history(w, mode('autopilot'));
    const { resume } = w;
    const claimed = () => ok({ errors: [{ error: 'Start no worker: somebody has claimed the issue since this news', code: 'drains_pickup_claimed' }] });
    w.resume = claimed;
    for (let i = 1; i < 4; i++) assert.match((await w.go(i * HOUR)).lastError, /somebody has claimed the issue/);
    // Claimed between the two checks.
    let checks = 0;
    w.resume = () => (++checks === 2 ? claimed() : resume());
    assert.match((await w.go(5 * HOUR)).lastError, /somebody has claimed the issue/);
    assert.deepEqual([w.count('create_session'), w.count('send_message')], [1, 0]);
  });
});

test('Desk running out of time is tried again within 15 minutes, and a refusal within the hour', async () => {
  for (const [code, minutes] of [['drains_poll_timeout', 15], ['drains_pickup_claimed', 60], [null, 15]]) await world(async (w) => {
    w.resume = () => (code ? ok({ errors: [{ error: 'Not verified', code }] }) : 'not JSON');
    for (let i = 0; i < 6; i++) await w.go(i * 2 * HOUR);
    assert.equal(Date.parse(w.record().retryAt) - w.d.now(), minutes * 60_000);
  });
});

// A first message the app never confirmed. `closed` is when the session's log says it shut down, in ms after the send.
async function unconfirmed(w, { closed, before = false } = {}) {
  const at = (ms) => new Date(w.d.now() + ms).toISOString();
  const start = { type: 'session.start', timestamp: at(-9000), data: { sessionId: WORKSPACE_SESSION } };
  history(w, start, ...(before ? [{ type: 'session.shutdown', timestamp: at(-5000), data: {} }] : []));
  // The two ways it happened: the app could not open a closed session, or never answered and opened it later.
  w.reply = (m) => (m.type !== 'send_message' ? null : before ? [{ type: 'send_message_result', session_id: m.session_id, request_id: m.request_id, ok: false, error: 'history_preserved' }] : []);
  w.d.sendWaitMs = 1500;
  assert.match((await w.go()).lastError, /may have it, but Shepherd has no receipt/);
  w.reply = null;
  w.d.sendWaitMs = 5000;
  w.workspaces[0].session.isRunning = false;
  if (closed) history(w, { type: 'session.resume', timestamp: at(closed - 500), data: { sessionId: WORKSPACE_SESSION } }, { type: 'session.shutdown', timestamp: at(closed), data: {} });
}

test('a session that closed without its first message gets it, and no second session starts', async () => {
  for (const [how, wait] of [[{ closed: 1000 }, HOUR / 4], [{ before: true }, HOUR]]) await world(async (w) => {
    await unconfirmed(w, how);
    if (how.before) {
      for (const ms of [HOUR / 4, HOUR / 2, HOUR - 60_000]) await w.go(ms);
      assert.equal(w.count('send_message'), 1, 'a log that has not moved yet is no proof');
      // The pass just before the hour set the next try.
      assert.equal((await w.go(wait + HOUR / 4)).lastPickupsDelivered, 1);
    } else assert.equal((await w.go(wait)).lastPickupsDelivered, 1);
    const sends = w.app.received.filter((m) => m.type === 'send_message');
    assert.deepEqual(sends.map((m) => [m.session_id, m.prompt]), Array(2).fill([WORKSPACE_SESSION, sends[0].prompt]));
    assert.deepEqual([w.count('create_worktree_workspace'), w.count('create_session')], [1, 1]);
    assert.equal(w.record().check.request_id, sends[1].request_id);
    await w.go(wait + 5 * HOUR);
    assert.equal(w.count('send_message'), 2);
  });
});

const queued = (items) => (w) => { w.reply = (m) => (m.type === 'get_session_queue' ? [{ type: 'command_result', request_id: m.request_id, session_id: m.session_id, data: { items } }] : null); };
for (const [name, change, how = { closed: 1000 }] of [
  ['received', (w) => history(w, { type: 'user.message', data: { content: 'Something else' } }, { type: 'session.shutdown', data: {} })],
  ['started again', (w) => history(w, { type: 'session.resume', data: { sessionId: WORKSPACE_SESSION } })],
  ['started after a quiet log', (w) => history(w, { type: 'session.resume', data: { sessionId: WORKSPACE_SESSION } }), { before: true }],
  ['never closed', () => {}, {}],
  ['queued', queued([{ kind: 'message', text: 'Something else' }])],
  ['queue unreadable', (w) => { w.reply = (m) => (m.type === 'get_session_queue' ? [{ type: 'socket_error' }] : null); }],
  ['running', (w) => { w.workspaces[0].session.isRunning = true; }],
  ['log rolled back', (w) => {
    const file = w.d.historyPath(WORKSPACE_SESSION), size = fs.statSync(file).size;
    history(w, { type: 'user.message', data: { content: 'It arrived' } }, { type: 'session.shutdown', data: {} });
    fs.truncateSync(file, size);
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
  }, { before: true }],
  ['first receipt lost', (w) => {
    const dir = path.join(w.d.state, 'create-receipts');
    for (const name of fs.readdirSync(dir, { recursive: true }).filter((item) => /kickoff|result/.test(item))) fs.renameSync(path.join(dir, name), path.join(w.root, path.basename(name)));
  }],
  ['damaged log', (w) => fs.appendFileSync(w.d.historyPath(WORKSPACE_SESSION), '{"type":\n')],
]) test(`an unconfirmed first message is not sent again: ${name}`, async () => {
  await world(async (w) => {
    await unconfirmed(w, how);
    change(w);
    const { check } = w.record();
    for (let i = 1; i < 4; i++) assert.match((await w.go(i * HOUR)).lastError, /may have it, but Shepherd has no receipt/, name);
    assert.deepEqual([w.count('create_session'), w.count('send_message')], [1, 1], name);
    assert.deepEqual(w.record().check, check, `${name}: still looks for the message it sent`);
  });
});

test('a missed first message is not sent again once somebody else has claimed the issue', async () => {
  await world(async (w) => {
    await unconfirmed(w, { closed: 1000 });
    const { resume } = w;
    w.resume = () => ok({ errors: [{ error: 'Start no worker: somebody has claimed the issue since this news', code: 'drains_pickup_claimed' }] });
    const { check } = w.record();
    for (let i = 1; i < 4; i++) assert.match((await w.go(i * HOUR)).lastError, /may have it, but Shepherd has no receipt/);
    assert.equal(w.count('send_message'), 1);
    assert.deepEqual(w.record().check, check);
    w.resume = resume;
    assert.equal((await w.go(6 * HOUR)).lastPickupsDelivered, 1);
    assert.deepEqual([w.count('create_session'), w.count('send_message')], [1, 2]);
  });
});

test('an obsolete refusal never retires a possibly delivered pickup, including a refused resend', async () => {
  for (const phase of ['sent', 'delivered', 'interrupted', 'resend']) await world(async (w) => {
    if (phase === 'interrupted') await killedWhileSending(w);
    else if (phase === 'resend') await unconfirmed(w, { closed: 1000 });
    else {
      if (phase === 'sent') {
        w.reply = (m) => m.type === 'send_message' ? [] : null;
        w.d.sendWaitMs = 1500;
      }
      await w.go();
    }
    const { check } = w.record();
    w.resume = obsolete;
    for (let i = 1; i < 4; i++) await w.go(i * HOUR);
    assert.equal(w.status().length, 1, phase);
    assert.notEqual(w.record().phase, 'obsolete', phase);
    assert.deepEqual(w.record().check, check, phase);
    assert.deepEqual([w.count('create_session'), w.count('send_message')], [1, 1], phase);
    assert.ok(!readWakeDecisions(w.d.state).some((entry) => /closed or gone/i.test(entry.reason)), phase);
  });
});

test('a crash at each saved step resumes the same worker', async () => {
  for (const crash of ['create_worktree_workspace', 'create_session', 'set_session_mode', 'send_message']) {
    await world(async (w) => {
      const { exchange } = w.d;
      let crashed = false;
      w.d.exchange = Object.assign((frames, options) => {
        if (crashed || frames[0].type !== crash) return exchange(frames, options);
        // The process dies after the app got the request: no reply is read, and nothing after this runs.
        return exchange(frames, options).then(() => { crashed = true; throw new Error('killed'); });
      }, { supportsBeforeSend: true });
      await w.go();
      assert.ok(crashed);
      if (crash === 'send_message') w.land();
      for (let i = 1; i < 4; i++) await w.go(i * 2 * HOUR);
      const counts = ['create_worktree_workspace', 'create_session', 'send_message'].map(w.count);
      assert.ok(counts.every((n) => n <= 1), `${crash}: ${counts}`);
      if (crash === 'set_session_mode' || crash === 'send_message') assert.equal(w.status()[0].state, 'delivered', crash);
    });
  }
});

// The record as a killed process leaves it: the app has the message, and nothing after beforeSend was saved.
async function killedWhileSending(w, { reserved = true } = {}) {
  let cut;
  const { exchange } = w.d;
  w.d.exchange = Object.assign(async (frames, options) => {
    if (frames[0].type !== 'send_message' || cut) return exchange(frames, options);
    if (!reserved) {
      cut = { ...w.record(), session_id: WORKSPACE_SESSION, check: { session_id: WORKSPACE_SESSION, request_id: 'never-sent', hash: 'x', sent_at: new Date().toISOString() } };
      throw new Error('killed before the write');
    }
    return exchange(frames, { ...options, beforeSend: async (...args) => {
      const allowed = await options.beforeSend(...args);
      cut = w.record();
      return allowed;
    } });
  }, { supportsBeforeSend: true });
  await w.go();
  assert.ok(cut.check);
  assert.equal(cut.phase, 'acked');
  const file = path.join(w.d.state, 'pickups', `${ID}.json`);
  fs.writeFileSync(file, JSON.stringify({ data: cut, checksum: promptHash(JSON.stringify(cut)) }));
}

test('a restart mid-send never says that no worker has it, whatever Desk or the app says next', async () => {
  for (const change of [
    (w) => { w.resume = () => ok({ errors: [{ error: 'Issue changed' }] }); },
    (w) => { w.workspaces[0].session.executionLocation = undefined; },
  ]) await world(async (w) => {
    await killedWhileSending(w);
    assert.match(w.lines(), /may have it.*Do not start another worker/);
    change(w);
    const kickoffs = fs.readdirSync(path.join(w.d.state, 'create-receipts'), { recursive: true }).filter((name) => /kickoff|result/.test(name));
    assert.ok(kickoffs.length);
    // The process died before it could save what the app answered.
    for (const name of kickoffs.filter((item) => /result/.test(item))) fs.renameSync(path.join(w.d.state, 'create-receipts', name), path.join(w.root, 'result.json'));
    const next = await w.go(HOUR);
    assert.match(next.lastError, /may have it.*will not be sent again/);
    assert.doesNotMatch(w.lines(), /no worker has it|was not sent/);
    w.land();
    assert.equal((await w.go(2 * HOUR)).lastPickupsDelivered, 1);
    assert.equal(w.count('send_message'), 1);
  });
});

test('an interrupted send whose create receipts are gone never makes a second session', async () => {
  await world(async (w) => {
    await killedWhileSending(w);
    fs.renameSync(path.join(w.d.state, 'create-receipts'), path.join(w.root, 'lost'));
    assert.match((await w.go(HOUR)).lastError, /may have it.*will not be sent again/);
    await w.go(5 * HOUR);
    assert.deepEqual([w.count('create_worktree_workspace'), w.count('create_session'), w.count('send_message')], [1, 1, 1]);
  });
});

test('a newer offer names an earlier session only if that session was given the issue', async () => {
  for (const given of [true, false]) await world(async (w) => {
    if (given) await w.go();
    else {
      const { resume } = w;
      let checks = 0;
      w.resume = () => (++checks === 2 ? ok({ errors: [{ error: 'Issue changed' }] }) : resume());
      await w.go();
      assert.equal(w.status()[0].session_id, WORKSPACE_SESSION);
    }
    const next = `pickup-${'c3'.repeat(32)}`;
    w.entry = { ...w.entry, offeredAt: '2026-11-16T17:00:00.000Z', runnerSave: 'pending' };
    w.offer = { ...w.offer, pickupId: next, ack: w.offer.ack.with(6, next) };
    w.ack = () => ({ ok: false, error: 'down' });
    await w.go(HOUR);
    const [only, ...rest] = w.status();
    assert.deepEqual([only.pickup_id, only.earlier_session_id, rest.length], [next, given ? WORKSPACE_SESSION : undefined, 0]);
  });
});

test('a restart just before the send is held by the same checks, then sends once', async () => {
  await world(async (w) => {
    const { resume } = w;
    await killedWhileSending(w, { reserved: false });
    w.resume = () => ok({ errors: [{ error: 'Issue changed' }] });
    assert.match((await w.go(HOUR)).lastError, /no worker has it yet.*Issue changed/);
    assert.equal(w.record().check, undefined);
    w.resume = resume;
    assert.equal((await w.go(3 * HOUR)).lastPickupsDelivered, 1);
    assert.deepEqual([w.count('create_session'), w.count('send_message')], [1, 1]);
  });
});

test('a lock left without an owner is taken over, and one that stays held is reported', async () => {
  await world(async (w) => {
    w.ack = () => ({ ok: false, error: 'down' });
    await w.go();
    const lock = path.join(w.d.state, 'pickups', `${ID}.json.lock`);
    fs.mkdirSync(lock);
    const old = new Date(Date.now() - HOUR);
    fs.utimesSync(lock, old, old);
    assert.match((await w.go()).lastError, /has not confirmed the save/);
    assert.equal(fs.existsSync(lock), false);
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, `pickup-${process.pid}-00000000-0000-4000-8000-000000000001`), '');
    fs.utimesSync(lock, old, old);
    assert.match((await w.go()).lastError, /another process has held .*\.lock since/);
  });
});

test('a pickup leaves status when Desk refuses its save or stops listing it', async () => {
  await world(async (w) => {
    w.ack = () => ok({ ok: false, changed: false, reason: 'stale_or_wrong_observer' });
    await w.go();
    assert.deepEqual(w.status(), []);
    assert.match(w.lines(), /Desk offers the issue again if it still needs a worker/);
  });
  await world(async (w) => {
    await w.go();
    w.poll = () => ok({ wakes: [], pickups: [], pickupState: { [REPO]: [] }, status: [], errors: [{ repo: REPO, error: 'offline' }] });
    await w.go(HOUR);
    assert.equal(w.status().length, 1, 'a poll that failed proves nothing');
    const listed = (entries) => { w.poll = () => ok({ wakes: [], pickups: [], pickupState: { [REPO]: entries }, status: [], errors: [] }); };
    listed([]);
    await w.go(HOUR);
    assert.equal(w.status().length, 1, 'Desk also prints an empty list when it has lost its state');
    listed([{ ...w.entry, number: 8 }]);
    await w.go(2 * HOUR);
    assert.deepEqual(w.status(), []);
    assert.match(w.lines(), /Desk no longer lists this pickup/);
  });
});

test('a failed create says what to fix, never to run create by hand', async () => {
  await world(async (w) => {
    w.offer = { ...w.offer, repo: 'example/missing', ack: w.offer.ack.with(4, 'example/missing') };
    const { entry } = w;
    w.poll = () => ok({ wakes: [], pickups: [w.offer], pickupState: { 'example/missing': [entry] }, status: [], errors: [] });
    w.resume = () => ok({ errors: [], resumed: w.offer, pickupState: { 'example/missing': [entry] } });
    assert.match((await w.go()).lastError, /not in the Copilot app\. Add the repository in the Copilot app\. Shepherd tries again after/);
    assert.doesNotMatch(w.lines(), /shepherd create/);
  }, { drains: [{ repo: 'example/missing', pickupJournal: {} }] });
});

test('overlapping passes start one worker', async () => {
  await world(async (w) => {
    await Promise.all([w.go(), w.go(), w.go()]);
    await w.go(HOUR);
    assert.deepEqual([w.count('create_session'), w.count('send_message')], [1, 1]);
  });
});

test('when the app refuses to make a session, status says so and a later pass tries again', async () => {
  await world(async (w) => {
    w.reply = (m) => (m.type === 'create_worktree_workspace' ? [{ type: 'workspace_creation_failed', request_id: m.request_id, message: 'No room' }] : null);
    assert.match((await w.go()).lastError, /no worker has it yet.*No room.*Shepherd tries again after/);
    await w.go(60_000);
    assert.equal(w.count('create_worktree_workspace'), 1, 'not before it is due');
    assert.match(w.lines(), /example\/widgets#7: no worker has it yet/);
    w.reply = null;
    assert.equal((await w.go(HOUR)).lastPickupsDelivered, 1);
    assert.equal(w.count('send_message'), 1);
  });
});

test('with the app closed the pickup waits, and is delivered once it opens', async () => {
  await world(async (w) => {
    const port = path.join(w.d.copilotHome, 'run', 'ws.port');
    fs.renameSync(port, `${port}.off`);
    assert.match((await w.go()).lastError, /example\/widgets#7: no worker has it yet/);
    fs.renameSync(`${port}.off`, port);
    assert.equal((await w.go(HOUR)).lastPickupsDelivered, 1);
  });
});

test('a machine that needs a model chosen says so, and uses the runner\'s once it has one', async () => {
  await world(async (w) => {
    assert.match((await w.go()).lastError, /requires an explicit model/);
    w.runner.pickups = { model: 'example-model' };
    assert.equal((await w.go(HOUR)).lastPickupsDelivered, 1);
    assert.equal(w.app.received.find((m) => m.type === 'create_worktree_workspace').kickoff_model, 'example-model');
  }, { require_model: true });
});

test('a runner set up wrongly does not poll, so Desk keeps the work', async () => {
  const command = (w) => w.runner.command;
  for (const [change, reason] of [
    [(w) => { command(w).splice(3, 1); }, /--pickup-receipts/],
    [(w) => { command(w)[1] = '/tmp/other.mjs'; }, /must run .*run\.mjs/],
    [(w) => { command(w).push('--resume', `${REPO}#7`); }, /poll options are invalid/],
    [(w) => { fs.writeFileSync(w.config, JSON.stringify({ drains: [{ repo: REPO, pickupJournal: {} }, { repo: 'example/named', session: 's' }] })); }, /also has drains with a named session/],
    [(w) => { fs.rmSync(w.config); }, /could not read the drains/],
  ]) await world(async (w) => {
    change(w);
    const state = await w.go();
    assert.match(state.lastError, /cannot deliver shared pickups, so it did not poll/);
    assert.match(state.lastError, reason);
    assert.doesNotMatch(state.lastError, /poll-failed/);
    const [plan] = await planWakes([w.runner], w.run);
    assert.match(plan.error, reason);
    assert.deepEqual(w.calls, [], 'neither a pass nor a preview polled');
  });
});

test('a callback that is not this poll\'s own is never run, and the offer is not saved', async () => {
  await world(async (w) => {
    const { offer } = w;
    const other = path.join(w.root, 'node');
    fs.writeFileSync(other, '');
    for (const change of [
      { ack: undefined }, { ack: [other, ...offer.ack.slice(1)] }, { ack: ['node', ...offer.ack.slice(1)] }, { ack: [offer.ack[0], '/tmp/run.mjs', ...offer.ack.slice(2)] },
      { ack: [...offer.ack, '--error'] }, { ack: offer.ack.with(6, `pickup-${'b'.repeat(64)}`) }, { ack: offer.ack.with(8, '/tmp/config.json') }, { ack: offer.ack.with(10, '/tmp/state.json') },
      { pickupId: undefined }, { pickupId: '../../escape' }, { claimMarker: undefined }, { message: '' }, { number: 0 }, { repo: 'example/../x' },
    ]) {
      w.offer = { ...offer, ...change };
      assert.match((await w.go()).lastError, /could not save a shared pickup.*Desk still has it/);
    }
    assert.deepEqual([w.status(), w.app.received, w.calls.includes('ack')], [[], [], false]);
  });
});

test('a damaged record or different work under the same ID starts no worker', async () => {
  await world(async (w) => {
    w.ack = () => ({ ok: false, error: 'down' });
    await w.go();
    const { offer } = w;
    w.offer = { ...offer, message: 'Different work' };
    w.ack = () => assert.fail('never confirmed');
    const { ack } = w;
    w.ack = () => ({ ok: false, error: 'down' });
    assert.match((await w.go()).lastError, /different work under the same pickup ID/);
    w.offer = offer;
    w.ack = ack;
    fs.appendFileSync(path.join(w.d.state, 'pickups', `${ID}.json`), 'x');
    assert.match((await w.go()).lastError, /could not (save|read)/);
    assert.match(w.lines(), /damaged, so no worker is started/);
    assert.equal(w.app.received.length, 0);
  });
});

test('Desk\'s newer offer for the issue ends the old one; an older poll does not', async () => {
  await world(async (w) => {
    w.resume = () => ok({ errors: [{ error: 'No' }] });
    await w.go();
    const { entry } = w;
    w.entry = { ...entry, offeredAt: '2026-11-16T15:00:00.000Z', status: 'claimed' };
    await w.go(HOUR);
    assert.equal(w.status().length, 1);
    w.entry = { ...entry, offeredAt: '2026-11-16T17:00:00.000Z' };
    await w.go(2 * HOUR);
    assert.deepEqual([w.status(), w.app.received], [[], []]);
  });
});

test('wakes.json turns pickups on with true or a model, and a preview saves and starts nothing', async () => {
  await world(async (w) => {
    const file = path.join(w.root, 'wakes.json');
    const read = (pickups) => { fs.writeFileSync(file, JSON.stringify({ enabled: true, runners: [{ name: 'p', command: ['node'], pickups }] })); return wakesConfig(file).runners[0].pickups; };
    assert.deepEqual([read(true), read({ model: 'm' }), read(false), read(undefined)], [{}, { model: 'm' }, undefined, undefined]);
    for (const bad of ['yes', {}, { model: '' }, { model: 'm', session: 's' }, null]) assert.throws(() => read(bad), (error) => /pickups must be true/.test(error.problem));
    const [plan] = await planWakes([w.runner], w.run);
    assert.deepEqual([plan.error, plan.pickups], [null, [{ repo: REPO, number: 7 }]]);
    assert.deepEqual([w.calls, w.status(), w.app.received], [['poll'], [], []]);
    assert.ok(parseWakeOutput(w.poll().stdout).pickupProblem, 'a runner without the setting still reports what it cannot deliver');
    assert.match(parseWakeOutput(JSON.stringify({ wakes: [], pickups: {} }), { pickups: true }).pickupProblem.error, /invalid Desk pickups/);
    assert.deepEqual(pickupLines([]), []);
    assert.ok(pickupSource(w.runner).launcher && savePickups && deliverPickups);
  });
});
