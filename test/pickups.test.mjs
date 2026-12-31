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
export async function world(fn, { workspace = {}, drains = [{ repo: REPO, pickupJournal: {} }], runner: over = {}, require_model, recovery = false } = {}) {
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
    root, config, state, launcher, workspaces, calls: [], operations: [], logs: [], observers: new Map([[config, state]]), reply: null, workspace,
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
  const authority = { worker: null, successor: null, winner: null, postingRetryAt: 0 };
  w.authority = authority;
  w.operation = (operation, argv) => {
    assert.deepEqual(Object.keys(operation).sort(), (operation.action === 'successor' ? ['action', 'outcome', 'pickupId', 'worker']
      : operation.action === 'posting-refused' ? ['action', 'pickupId', 'refusedAt', 'worker', ...(operation.retryAt !== undefined ? ['retryAt'] : [])] : ['action', 'pickupId', 'worker']).sort());
    const observer = argv[argv.indexOf('--state') + 1];
    if (['claimed', 'answered'].includes(w.entry.status)) return ok({ errors: [], pickupOperation: { status: w.entry.status, commentId: 7 } });
    const fail = (error) => ok({ errors: [{ error }] });
    if (operation.action === 'posting-refused') {
      if (authority.worker !== operation.worker) return fail('Wrong worker');
      authority.postingRetryAt = Math.max(authority.postingRetryAt, operation.refusedAt + 15 * 60_000, operation.retryAt ?? 0);
      return ok({ errors: [], pickupOperation: { status: 'posting-paused', retryAt: new Date(authority.postingRetryAt).toISOString() } });
    }
    if (authority.postingRetryAt > w.d.now()) return fail('Posting paused');
    if (operation.action === 'bind') {
      if (w.entry.runnerSave !== 'saved' || operation.pickupId !== w.offer.pickupId
        || (authority.worker && authority.worker !== operation.worker)) return fail('Wrong worker');
      authority.worker = operation.worker;
      return ok({ errors: [], pickupOperation: { status: 'worker-bound' } });
    }
    if (operation.action === 'successor') {
      if (authority.successor) return observer === authority.winner
        ? ok({ errors: [], pickupOperation: { status: 'successor-authorized', offer: authority.successor } }) : fail('Another observer won');
      if (operation.pickupId !== ID || authority.worker !== operation.worker) return fail('Wrong worker');
      const next = `pickup-${'b2'.repeat(32)}`;
      const paths = ['--config', argv[argv.indexOf('--config') + 1], '--state', observer];
      w.offer = { ...w.offer, pickupId: next, seenAt: new Date(w.d.now()).toISOString(), message: 'Checked successor work',
        claimMarker: '<!-- ouro-drain-status -->\n<!-- ouro-pickup 00000000-0000-4000-8000-000000000008 claim -->',
        answerMarker: '<!-- ouro-drain-status -->\n<!-- ouro-pickup 00000000-0000-4000-8000-000000000008 answer -->',
        ack: [process.execPath, launcher, 'ack', '--repo', REPO, '--wake', next, ...paths] };
      w.entry = { ...w.entry, offeredAt: w.offer.seenAt, runnerSave: 'pending' };
      authority.successor = w.offer;
      authority.winner = observer;
      authority.worker = null;
      return ok({ errors: [], pickupOperation: { status: 'successor-authorized', offer: w.offer } });
    }
    return fail('Invalid operation');
  };
  const resume = w.resume;
  const poll = w.poll;
  w.poll = () => authority.successor ? ok({ wakes: [], pickups: [], pickupState: { [REPO]: [w.entry] }, status: [], errors: [] }) : poll();
  w.resume = () => authority.successor
    ? ok({ errors: authority.postingRetryAt > w.d.now() ? [{ error: 'Posting paused' }] : [],
      pickupDispatch: { offer: w.offer, message: 'Fresh dispatch work' }, pickupState: { [REPO]: [w.entry] } })
    : resume();
  let creating = 0;
  const app = await startFakeApp(home, { reply: (m, say) => {
    const own = w.reply?.(m, say);
    if (own) return own;
    if (recovery && m.type === 'create_worktree_workspace') {
      creating++;
      return [{ type: 'workspace_created', request_id: m.request_id,
        workspace: { id: `w-new-${creating}`, repositoryId: m.repository_id, displayPath: root } }];
    }
    if (recovery && m.type === 'create_session') {
      const sessionId = creating === 1 ? WORKSPACE_SESSION : `successor-session-${creating}`;
      workspaces.push({ id: m.workspace_id, name: 'new', workspaceType: 'worktree', repositoryId: 'p1', archivedAt: null,
        session: { sessionId, isRunning: true, wasInterrupted: false, executionLocation: 'local' }, ...w.workspace });
      const file = w.d.historyPath(sessionId);
      if (!fs.existsSync(file)) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, `${JSON.stringify({ type: 'session.start', timestamp: new Date(w.d.now()).toISOString(), data: { sessionId } })}\n`);
      }
      return [{ type: 'session_created', request_id: m.request_id, session_id: sessionId, workspace_id: m.workspace_id }];
    }
    if (recovery && m.type === 'probe_session_liveness') return [{ type: 'session_liveness_result', request_id: m.request_id,
      session_id: m.session_id, status: 'responsive', is_running: workspaces.find((item) => item.session?.sessionId === m.session_id)?.session.isRunning ?? true }];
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
  if (recovery) w.d.pickupRecovery = true;
  w.d.log = (message) => w.logs.push(message);
  w.runner = { name: 'pickups', command: [process.execPath, launcher, 'poll', '--pickup-receipts', '--config', config, '--state', state], everySeconds: 300, delivery: 'immediate', pickups: {}, ...over };
  const run = async (argv) => {
    const operation = argv.includes('--pickup-operation') ? JSON.parse(argv.at(-1)) : null;
    const kind = operation?.action ?? (argv[2] === 'ack' ? 'ack' : argv.includes('--resume') ? 'resume' : 'poll');
    w.calls.push(kind);
    if (operation) {
      w.operations.push(operation);
      return w.operation(operation, argv);
    }
    if (kind === 'ack') assert.deepEqual(argv, w.offer.ack);
    if (kind === 'resume') {
      assert.deepEqual(argv, [process.execPath, launcher, 'poll', '--pickup-receipts', '--resume', `${w.offer.repo}#7`, ...argv.slice(-4)]);
      assert.equal(w.observers.get(argv.at(-3)), argv.at(-1));
    }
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
  w.record = (id = ID) => JSON.parse(fs.readFileSync(path.join(w.d.state, 'pickups', `${id}.json`), 'utf8')).data;
  w.persist = (record, stateDir = w.d.state) => {
    const dir = path.join(stateDir, 'pickups');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${record.pickup.pickupId}.json`), JSON.stringify({ data: record, checksum: promptHash(JSON.stringify(record)) }));
  };
  w.land = (change = {}) => {
    const sent = app.received.findLast((m) => m.type === 'send_message');
    const file = w.d.historyPath(WORKSPACE_SESSION);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify({ type: 'user.message', timestamp: new Date(clock + 1000).toISOString(), data: { content: sent.prompt, requestId: sent.request_id, ...change } })}\n`);
  };
  w.event = (type, data = {}, ms = 0) => {
    const file = w.d.historyPath(WORKSPACE_SESSION);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify({ type, timestamp: new Date(clock + ms).toISOString(), data })}\n`);
  };
  try { return await fn(w); } finally {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

for (const outcome of ['ended-after-delivery', 'closed-before-delivery']) test(`a ${outcome} worker releases its pickup through Desk, not a local retry`, async () => {
    await world(async (w) => {
      const checkedResume = w.resume;
      w.event('session.start', { sessionId: WORKSPACE_SESSION });
      if (outcome === 'closed-before-delivery') {
        const resume = w.resume;
        w.resume = () => w.count('create_session') === 1 ? ok({ errors: [{ error: 'Hold before send' }] }) : resume();
      }
      await w.go();
      w.resume = checkedResume;
      assert.equal(w.record().bound, true, `${w.lines()}\n${w.logs.join('\n')}`);
      if (outcome === 'ended-after-delivery') w.land();
      w.event('session.shutdown', {}, 2000);
      w.workspaces[0].session.isRunning = false;
      await w.go(HOUR);
      assert.equal(w.calls.filter((kind) => kind === 'successor').length, 1, 'the exact terminal case requests Desk authority');
      const newId = w.offer.pickupId;
      assert.equal(w.record().phase, 'replaced');
      assert.equal(w.record(newId).phase, 'saved');
      await w.go(2 * HOUR);
      assert.equal(w.record(newId).phase, 'delivered', w.lines());
      assert.equal(w.count('create_session'), 2);
      const sends = w.app.received.filter((m) => m.type === 'send_message');
      assert.equal(sends.filter((m) => m.session_id === WORKSPACE_SESSION).length, outcome === 'ended-after-delivery' ? 1 : 0);
      assert.equal(sends.filter((m) => m.session_id !== WORKSPACE_SESSION).length, 1);
      assert.ok(sends.at(-1).prompt.includes('Fresh dispatch work'));
      assert.ok(sends.at(-1).prompt.includes(w.offer.claimMarker));
      assert.ok(sends.at(-1).prompt.includes(w.offer.answerMarker));
      assert.equal(w.operations[0].action, 'bind');
      assert.equal(w.operations[1].outcome, outcome);
    }, { recovery: true });
});

export async function terminal(w, { before = false, end = true } = {}) {
  const resume = w.resume;
  if (before) {
    w.resume = () => w.count('create_session') === 1 ? ok({ errors: [{ error: 'Hold before send' }] }) : resume();
  }
  await w.go();
  w.resume = resume;
  assert.equal(w.record().bound, true, w.lines());
  if (!before) w.land();
  if (end) {
    w.event('session.shutdown', {}, 2000);
    w.workspaces[0].session.isRunning = false;
  }
}

for (const [name, change] of [
  ['a live runtime', (w) => { w.workspaces[0].session.isRunning = true; }],
  ['a sleeping runtime', (w) => { w.event('permission.requested', { requestId: 'permission-1', permissionRequest: { kind: 'shell' } }, 3000); }],
  ['unknown location', (w) => { w.workspaces[0].session.executionLocation = undefined; }],
  ['a remote runtime', (w) => { w.workspaces[0].session.executionLocation = 'remote'; }],
  ['an interrupted runtime', (w) => { w.workspaces[0].session.wasInterrupted = true; }],
  ['a duplicate listing', (w) => { w.workspaces.push({ ...w.workspaces[0] }); }],
  ['a missing listing', (w) => { w.workspaces.length = 0; }],
  ['legacy unbound custody', (w) => { const record = w.record(); delete record.worker; delete record.bound; w.persist(record); }],
  ['a reused session incarnation', (w) => { w.event('session.resume', { sessionId: WORKSPACE_SESSION }, 3000); w.event('session.shutdown', {}, 4000); }],
  ['a partial history', (w) => { fs.appendFileSync(w.d.historyPath(WORKSPACE_SESSION), '{"type":'); }],
  ['a packed history', (w) => { fs.writeFileSync(`${w.d.historyPath(WORKSPACE_SESSION)}.gz`, 'packed'); }],
  ['missing create custody', (w) => { fs.renameSync(path.join(w.d.state, 'create-receipts'), path.join(w.root, 'lost-create')); }],
  ['unfinished tool work', (w) => { w.event('tool.execution_start', { toolCallId: 'tool-1', toolName: 'bash', arguments: { command: 'work' } }, 3000); w.event('session.shutdown', {}, 4000); }],
  ['an unknown queue', (w) => { w.reply = (m) => m.type === 'get_session_queue' ? [{ type: 'command_result', request_id: m.request_id, data: {} }] : null; }],
  ['an outstanding queued send', (w) => { w.reply = (m) => m.type === 'get_session_queue' ? [{ type: 'command_result', request_id: m.request_id, data: { items: [{ kind: 'message', text: 'pending' }] } }] : null; }],
  ['an unknown runtime probe', (w) => { w.reply = (m) => m.type === 'probe_session_liveness' ? [{ type: 'session_liveness_result', request_id: m.request_id, status: 'unknown', is_running: false }] : null; }],
]) test(`${name} never authorizes a successor`, async () => {
  await world(async (w) => {
    await terminal(w);
    change(w);
    await w.go(HOUR);
    assert.equal(w.calls.includes('successor'), false, `${w.lines()}\n${w.logs.join('\n')}`);
    assert.equal(w.count('create_session'), 1);
    assert.equal(w.count('send_message'), 1);
  }, { recovery: true });
});

test('a receipt or silence is not a terminal outcome, and an uncertain send cannot be replaced', async () => {
  await world(async (w) => {
    await terminal(w, { end: false });
    w.workspaces[0].session.isRunning = false;
    await w.go(HOUR);
    assert.equal(w.calls.includes('successor'), false);
    assert.equal(w.count('create_session'), 1);
  }, { recovery: true });
  await world(async (w) => {
    w.reply = (m) => m.type === 'send_message' ? [] : null;
    await w.go();
    assert.equal(w.record().phase, 'sent');
    w.event('session.shutdown', {}, 2000);
    w.workspaces[0].session.isRunning = false;
    await w.go(HOUR);
    assert.equal(w.calls.includes('successor'), false);
    assert.equal(w.count('create_session'), 1);
    assert.equal(w.count('send_message'), 1);
    assert.match(w.lines(), /could land|still uncertain/);
  }, { recovery: true });
});

test('a lost bind reply repeats the same exact binding and create, not a new worker', async () => {
  await world(async (w) => {
    const operation = w.operation;
    let lost = true;
    w.operation = (request, argv) => {
      const answer = operation(request, argv);
      if (request.action === 'bind' && lost) { lost = false; return { ok: false, error: 'lost reply' }; }
      return answer;
    };
    await w.go();
    const original = w.record();
    assert.equal(w.count('send_message'), 0);
    await w.go(HOUR);
    assert.equal(w.record().phase, 'delivered');
    assert.equal(w.record().worker, original.worker);
    assert.deepEqual(w.operations[0], w.operations[1]);
    assert.equal(w.count('create_session'), 1);
    assert.equal(w.count('send_message'), 1);
  }, { recovery: true });
});

test('a lost successor reply and restart recover the same saved offer once', async () => {
  await world(async (w) => {
    await terminal(w);
    const operation = w.operation;
    let lost = true;
    w.operation = (request, argv) => {
      const answer = operation(request, argv);
      if (request.action === 'successor' && lost) { lost = false; return { ok: false, error: 'lost successor reply' }; }
      return answer;
    };
    await w.go(HOUR);
    assert.equal(w.record().phase, 'delivered');
    const savedOperation = w.record().successorOperation;
    fs.rmSync(path.join(w.d.state, 'wake-runners.json'));
    await w.go(2 * HOUR);
    await w.go(3 * HOUR);
    assert.equal(w.count('create_session'), 2);
    assert.equal(w.count('send_message'), 2);
    assert.deepEqual(w.operations.filter((entry) => entry.action === 'successor'), [savedOperation, savedOperation]);
    assert.equal(w.record(w.offer.pickupId).phase, 'delivered');
  }, { recovery: true });
});

for (const status of ['claimed', 'answered']) test(`a late marked ${status} is reconciled before replacement and before successor delivery`, async () => {
  await world(async (w) => {
    await terminal(w);
    w.entry = { ...w.entry, status, commentId: 7 };
    await w.go(HOUR);
    assert.equal(w.record().phase, 'settled');
    assert.equal(w.count('create_session'), 1);
    assert.equal(w.calls.includes('successor'), false);
  }, { recovery: true });
  for (const step of ['create', 'send']) await world(async (w) => {
    await terminal(w);
    await w.go(HOUR);
    if (step === 'create') w.entry = { ...w.entry, status, commentId: 7 };
    else {
      const operation = w.operation;
      w.operation = (request, argv) => {
        const answer = operation(request, argv);
        if (request.action === 'bind') w.entry = { ...w.entry, status, commentId: 7 };
        return answer;
      };
    }
    await w.go(2 * HOUR);
    await w.go(3 * HOUR);
    assert.equal(w.count('create_session'), step === 'create' ? 1 : 2);
    assert.equal(w.count('send_message'), 1);
  }, { recovery: true });
});

for (const step of ['create', 'send']) test(`the entire saved successor dispatch is required immediately before ${step}`, async () => {
  for (const bad of ['different-offer', 'missing-dispatch', 'unsaved', 'errors', 'missing-message']) await world(async (w) => {
    await terminal(w);
    await w.go(HOUR);
    const resume = w.resume;
    w.resume = () => {
      const reply = JSON.parse(resume().stdout);
      if (step === 'send' && w.count('create_session') === 1) return ok(reply);
      if (bad === 'different-offer') reply.pickupDispatch.offer = { ...w.offer, message: 'different offer' };
      if (bad === 'missing-dispatch') { delete reply.pickupDispatch; reply.resumed = w.offer; }
      if (bad === 'unsaved') reply.pickupState[REPO][0] = { ...w.entry, runnerSave: 'pending' };
      if (bad === 'errors') reply.errors = [{ error: 'No exact dispatch' }];
      if (bad === 'missing-message') delete reply.pickupDispatch.message;
      return ok(reply);
    };
    await w.go(2 * HOUR);
    assert.equal(w.count('create_session'), step === 'create' ? 1 : 2, bad);
    assert.equal(w.count('send_message'), 1, bad);
    assert.notEqual(w.record(w.offer.pickupId).phase, 'delivered');
  }, { recovery: true });
});

test('a real tool refusal is durably reported before replacement and survives a restart', async () => {
  await world(async (w) => {
    await terminal(w, { end: false });
    w.event('tool.execution_start', { toolCallId: 'post-1', toolName: 'bash',
      arguments: { command: `gh issue comment ${REPO}#7 --body "${w.offer.claimMarker}"` } }, 2000);
    w.event('tool.execution_complete', { toolCallId: 'post-1', success: false, result: 'gh: temporarily blocked from content creation (HTTP 403)' }, 3000);
    w.event('session.shutdown', {}, 4000);
    w.workspaces[0].session.isRunning = false;
    const refusedAt = w.d.now() + 3000;
    await w.go(5 * 60_000);
    assert.deepEqual(w.operations.at(-1), { action: 'posting-refused', pickupId: ID, worker: w.record().worker, refusedAt });
    assert.equal(w.calls.includes('successor'), false);
    assert.match(w.lines(), /posts are paused until.*check shepherd wakes status/);
    fs.rmSync(path.join(w.d.state, 'wake-runners.json'));
    await w.go(10 * 60_000);
    assert.equal(w.operations.filter((entry) => entry.action === 'posting-refused').length, 1);
    assert.equal(w.calls.includes('successor'), false);
    await w.go(20 * 60_000);
    await w.go(25 * 60_000);
    assert.equal(w.count('create_session'), 2);
    assert.equal(w.count('send_message'), 2);
  }, { recovery: true });
});

test('refusal-looking user text cannot set a posting pause', async () => {
  await world(async (w) => {
    await terminal(w, { end: false });
    w.event('user.message', { content: 'gh: temporarily blocked from content creation', requestId: 'unrelated-message' }, 2000);
    w.event('session.shutdown', {}, 3000);
    w.workspaces[0].session.isRunning = false;
    await w.go(HOUR);
    assert.equal(w.calls.includes('posting-refused'), false);
    assert.equal(w.record().phase, 'replaced');
  }, { recovery: true });
});

test('the held integration is inaccessible to an ordinary runner and preserves fenced custody', async () => {
  await world(async (w) => {
    await terminal(w);
    await w.go(HOUR);
    const successor = w.record(w.offer.pickupId);
    delete w.d.pickupRecovery;
    const count = w.operations.length;
    await w.go(2 * HOUR);
    assert.equal(w.operations.length, count);
    assert.equal(w.count('create_session'), 1);
    assert.equal(w.count('send_message'), 1);
    assert.equal(w.record(w.offer.pickupId).phase, successor.phase);
    assert.match(w.lines(), /qualified runner.*recovery is held/);
  }, { recovery: true });
});

test('competing observers and their restarts deliver exactly one saved successor', async () => {
  for (const before of [false, true]) await world(async (w) => {
    await terminal(w, { before });
    const otherState = path.join(w.root, 'other-state');
    const otherConfig = path.join(path.dirname(w.config), 'other-config.json');
    const otherDesk = path.join(path.dirname(w.state), 'other-desk.json');
    fs.writeFileSync(otherConfig, fs.readFileSync(w.config));
    w.observers.set(otherConfig, otherDesk);
    const otherApp = { ...w.d, state: otherState };
    fs.cpSync(path.join(w.d.state, 'create-receipts'), path.join(otherState, 'create-receipts'), { recursive: true });
    const original = w.record();
    const other = { ...original, pickup: { ...original.pickup, ack: [...original.pickup.ack.slice(0, -4),
      '--config', otherConfig, '--state', otherDesk] } };
    w.persist(other, otherState);
    const runner = { ...w.runner, command: [...w.runner.command.slice(0, -4), '--config', otherConfig, '--state', otherDesk] };
    const source = pickupSource(runner);
    const output = () => ({ pickups: [], pickupState: { [REPO]: [{ ...w.entry }] }, pickupsComplete: true });
    const advanceOther = () => deliverPickups(runner, source, output(), runnerDeps(otherApp, w.d.now(), w.run), otherState);
    await Promise.all([w.go(HOUR), advanceOther()]);
    const winner = w.authority.winner;
    assert.ok([w.state, otherDesk].includes(winner));
    assert.equal(fs.existsSync(path.join(w.d.state, 'pickups', `${w.offer.pickupId}.json`))
      + fs.existsSync(path.join(otherState, 'pickups', `${w.offer.pickupId}.json`)), 1);
    await w.go(2 * HOUR);
    await advanceOther();
    await w.go(3 * HOUR);
    await advanceOther();
    assert.equal(w.count('create_session'), 2);
    assert.equal(w.count('send_message'), before ? 1 : 2);
    const winnerState = winner === w.state ? w.d.state : otherState;
    assert.equal(JSON.parse(fs.readFileSync(path.join(winnerState, 'pickups', `${w.offer.pickupId}.json`), 'utf8')).data.phase, 'delivered');
  }, { recovery: true });
});

test('a dispatch withdrawn while create inputs are read prevents the irreversible create', async () => {
  await world(async (w) => {
    await terminal(w);
    await w.go(HOUR);
    w.reply = (m) => {
      if (m.type === 'list_repositories') w.entry = { ...w.entry, status: 'answered', commentId: 7 };
      return null;
    };
    await w.go(2 * HOUR);
    assert.equal(w.count('create_worktree_workspace'), 1);
    assert.equal(w.count('create_session'), 1);
    assert.equal(w.count('send_message'), 1);
  }, { recovery: true });
});

test('asynchronous shell custody follows exact running and terminal results', async () => {
  for (const finish of ['running', 'read', 'stop', 'notification', 'late-notification', 'wrong-shell', 'reused-shell']) await world(async (w) => {
    await terminal(w, { end: false });
    w.event('tool.execution_start', { toolCallId: 'async-1', toolName: 'bash', arguments: { command: 'synthetic work', mode: 'async' } }, 2000);
    w.event('tool.execution_complete', { toolCallId: 'async-1', success: true,
      result: finish === 'running' ? '<command with shellId: job-1 is still running after 30 seconds.>' : 'shellId: job-1' }, 3000);
    if (['read', 'wrong-shell', 'reused-shell'].includes(finish)) {
      w.event('tool.execution_start', { toolCallId: 'read-1', toolName: 'read_bash', arguments: { shellId: 'job-1' } }, 4000);
      w.event('tool.execution_complete', { toolCallId: 'read-1', success: true,
        result: `<shellId: ${finish === 'wrong-shell' ? 'job-2' : 'job-1'} completed with exit code 0>` }, 5000);
    }
    if (finish === 'stop') {
      w.event('tool.execution_start', { toolCallId: 'stop-1', toolName: 'stop_bash', arguments: { shellId: 'job-1' } }, 4000);
      w.event('tool.execution_complete', { toolCallId: 'stop-1', success: true, result: 'Shell stopped' }, 5000);
    }
    if (finish === 'notification') w.event('system.notification', { kind: { type: 'shell_completed', shellId: 'job-1' } }, 5000);
    if (finish === 'reused-shell') {
      w.event('tool.execution_start', { toolCallId: 'async-2', toolName: 'bash', arguments: { command: 'more work', mode: 'async' } }, 5500);
      w.event('tool.execution_complete', { toolCallId: 'async-2', success: true, result: 'shellId: job-1' }, 5600);
    }
    w.event('session.shutdown', {}, 6000);
    if (finish === 'late-notification' || finish === 'reused-shell') w.event('system.notification', { kind: { type: 'shell_completed', shellId: 'job-1' } }, 7000);
    w.workspaces[0].session.isRunning = false;
    await w.go(HOUR);
    const completed = ['read', 'stop', 'notification', 'late-notification'].includes(finish);
    assert.equal(w.calls.includes('successor'), completed, finish);
    assert.equal(w.record().phase, completed ? 'replaced' : 'delivered', finish);
  }, { recovery: true });
});

test('exact received history and ended transport settle a lost send acknowledgement, never an in-flight send', async () => {
  for (const ended of [false, true]) await world(async (w) => {
    w.reply = (m) => m.type === 'send_message' ? [] : null;
    await w.go();
    w.land();
    w.event('session.shutdown', {}, 2000);
    w.workspaces[0].session.isRunning = false;
    const dir = path.join(w.d.state, 'create-receipts');
    const marker = fs.readdirSync(dir, { recursive: true }).find((name) => name.endsWith('kickoff-ended.json'));
    assert.ok(marker);
    if (!ended) fs.renameSync(path.join(dir, marker), path.join(w.root, 'unfinished-transport.json'));
    await w.go(HOUR);
    assert.equal(w.calls.includes('successor'), ended);
    assert.equal(w.count('send_message'), 1);
    assert.equal(w.count('create_session'), 1);
  }, { recovery: true });
});

test('a bind committed before a lost reply is reconciled after the exact worker closes before delivery', async () => {
  await world(async (w) => {
    const operation = w.operation;
    let lost = true;
    w.operation = (request, argv) => {
      const answer = operation(request, argv);
      if (request.action === 'bind' && lost) { lost = false; return { ok: false, error: 'lost bind reply' }; }
      return answer;
    };
    await w.go();
    assert.equal(w.record().bound, undefined);
    assert.equal(w.count('send_message'), 0);
    w.event('session.shutdown', {}, 2000);
    w.workspaces[0].session.isRunning = false;
    await w.go(HOUR);
    assert.equal(w.record().phase, 'replaced', w.lines());
    assert.deepEqual(w.operations[0], w.operations[1]);
    await w.go(2 * HOUR);
    assert.equal(w.count('create_session'), 2);
    assert.equal(w.count('send_message'), 1);
  }, { recovery: true });
});

test('numeric, URL and API marked posting refusals retain their real retry deadline, not body-text targets', async () => {
  for (const style of ['number', 'url', 'api', 'wrong-target']) await world(async (w) => {
    await terminal(w, { end: false });
    const body = `${w.offer.claimMarker}\n${REPO}#7`;
    const command = style === 'api' ? `gh api repos/${REPO}/issues/7/comments -f 'body=${body}'`
      : style === 'url' ? `gh issue comment https://github.com/${REPO}/issues/7 --body '${body}'`
        : `gh issue comment ${style === 'wrong-target' ? 8 : 7} --repo ${REPO} --body '${body}'`;
    w.event('tool.execution_start', { toolCallId: 'post-1', toolName: 'bash', arguments: { command } }, 2000);
    const retryAt = w.d.now() + HOUR;
    w.event('tool.execution_complete', { toolCallId: 'post-1', success: false,
      result: { content: 'gh: temporarily blocked from content creation (HTTP 403)', retryAt } }, 3000);
    w.event('session.shutdown', {}, 4000);
    w.workspaces[0].session.isRunning = false;
    await w.go(20 * 60_000);
    assert.equal(w.calls.includes('posting-refused'), style !== 'wrong-target', style);
    assert.equal(w.calls.includes('successor'), false, style);
    if (style !== 'wrong-target') assert.equal(w.record().postingRetryAt, new Date(retryAt).toISOString());
  }, { recovery: true });
});

test('already-offered authorization reconciles only an exact locally saved successor', async () => {
  await world(async (w) => {
    await terminal(w);
    await w.go(HOUR);
    const old = w.record();
    await w.go(2 * HOUR);
    w.persist({ ...old, phase: 'delivered' });
    const operation = w.operation;
    w.operation = (request, argv) => request.action === 'successor'
      ? ok({ errors: [], pickupOperation: { status: 'successor-already-offered', next: ['not-an-authority'] } }) : operation(request, argv);
    await w.go(3 * HOUR);
    assert.equal(w.record().phase, 'replaced');
    assert.equal(w.count('create_session'), 2);
    assert.equal(w.count('send_message'), 2);
    fs.renameSync(path.join(w.d.state, 'pickups', `${w.offer.pickupId}.json`), path.join(w.root, 'lost-successor.json'));
    w.persist({ ...old, phase: 'delivered' });
    await w.go(4 * HOUR);
    assert.equal(w.record().phase, 'delivered');
    assert.match(w.record().note, /saved offer is missing/);
    assert.equal(w.count('create_session'), 2);
    assert.equal(w.count('send_message'), 2);
  }, { recovery: true });
});

test('all supported asynchronous shell result forms retain custody until the exact final footer', async () => {
  for (const format of ['trailing-handle', 'moved', 'running-and-completed']) await world(async (w) => {
    await terminal(w, { end: false });
    w.event('tool.execution_start', { toolCallId: 'async-1', toolName: 'bash', arguments: { command: 'synthetic work', mode: 'async' } }, 2000);
    w.event('tool.execution_complete', { toolCallId: 'async-1', success: true, result: format === 'trailing-handle'
      ? 'some output\n<shellId: job-1>' : '<command with shellId: job-1 moved to background for a new user message. It is still running.>' }, 3000);
    if (format === 'running-and-completed') {
      w.event('tool.execution_start', { toolCallId: 'read-1', toolName: 'read_bash', arguments: { shellId: 'job-1' } }, 4000);
      w.event('tool.execution_complete', { toolCallId: 'read-1', success: true,
        result: '<command with shellId: job-1 is still running after 30 seconds.>\n<shellId: job-1 completed with exit code 0>' }, 5000);
    }
    w.event('session.shutdown', {}, 6000);
    w.workspaces[0].session.isRunning = false;
    await w.go(HOUR);
    assert.equal(w.calls.includes('successor'), format === 'running-and-completed', format);
    assert.equal(w.count('create_session'), 1);
    assert.equal(w.count('send_message'), 1);
  }, { recovery: true });
});

test('quoted equals bodies and method-first API posts report the same exact refusal', async () => {
  for (const format of ['equals-body', 'method-first-api', 'equals-field', 'flags-first-comment', 'value-quoted-field']) await world(async (w) => {
    await terminal(w, { end: false });
    const body = w.offer.claimMarker;
    const command = format === 'equals-body' ? `gh issue comment 7 --repo ${REPO} --body='${body}'`
      : format === 'equals-field' ? `gh api --method=POST repos/${REPO}/issues/7/comments --raw-field='body=${body}'`
        : format === 'flags-first-comment' ? `gh issue comment --repo=${REPO} --body='${body}' 7`
          : format === 'value-quoted-field' ? `gh api -X POST repos/${REPO}/issues/7/comments -f body='${body}'`
          : `gh api -X POST repos/${REPO}/issues/7/comments -f 'body=${body}'`;
    w.event('tool.execution_start', { toolCallId: 'post-1', toolName: 'bash', arguments: { command } }, 2000);
    w.event('tool.execution_complete', { toolCallId: 'post-1', success: false, result: 'gh: temporarily blocked from content creation (HTTP 403)' }, 3000);
    w.event('session.shutdown', {}, 4000);
    w.workspaces[0].session.isRunning = false;
    await w.go(5 * 60_000);
    assert.equal(w.calls.includes('posting-refused'), true, format);
    assert.equal(w.calls.includes('successor'), false, format);
  }, { recovery: true });
});

test('an unknown live shell read retains custody and an exact async refusal terminal footer reports the pause', async () => {
  for (const foreign of [false, true]) await world(async (w) => {
    await terminal(w, { end: false });
    w.event('tool.execution_start', { toolCallId: 'read-1', toolName: 'read_powershell', arguments: { shellId: 'orphan-1' } }, 2000);
    w.event('tool.execution_complete', { toolCallId: 'read-1', success: true,
      result: foreign ? '<command with shellId: foreign-1 is still running after 30 seconds.>\n<shellId: foreign-1 completed with exit code 0>'
        : '<command with shellId: orphan-1 is still running after 30 seconds.>' }, 3000);
    w.event('session.shutdown', {}, 4000);
    w.workspaces[0].session.isRunning = false;
    await w.go(HOUR);
    assert.equal(w.calls.includes('successor'), false);
    assert.equal(w.count('create_session'), 1);
  }, { recovery: true });
  await world(async (w) => {
    await terminal(w, { end: false });
    w.event('tool.execution_start', { toolCallId: 'post-1', toolName: 'bash',
      arguments: { command: `gh issue comment 7 --repo ${REPO} --body='${w.offer.claimMarker}'`, mode: 'async' } }, 2000);
    w.event('tool.execution_complete', { toolCallId: 'post-1', success: true, result: 'shellId: post-1' }, 3000);
    w.event('tool.execution_start', { toolCallId: 'read-1', toolName: 'read_bash', arguments: { shellId: 'post-1' } }, 4000);
    w.event('tool.execution_complete', { toolCallId: 'read-1', success: false,
      result: '<command with shellId: post-1 is still running after 30 seconds.>\ngh: temporarily blocked from content creation (HTTP 403)\n<shellId: post-1 completed with exit code 1>' }, 5000);
    w.event('session.shutdown', {}, 6000);
    w.workspaces[0].session.isRunning = false;
    await w.go(5 * 60_000);
    assert.equal(w.calls.includes('posting-refused'), true);
    assert.equal(w.calls.includes('successor'), false);
    assert.match(w.lines(), /posts are paused/);
  }, { recovery: true });
});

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
