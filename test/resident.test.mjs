// `shepherd watch --every`: passes run on a fake clock, never overlap, and one duty's failure does not stop the others.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runResident, watchDeps, watchDuties } from '../src/resident.mjs';
import { cloudHook } from '../src/cloud-hook.mjs';
import { SESSIONS } from '../src/cloud-followup.mjs';
import { blockCloud, cloudStatus, place, watchBilling } from '../src/place.mjs';
import { readPending } from '../src/store.mjs';
import { readViaWatch } from '../src/serve.mjs';
import { startFakeApp, writeHistory } from './fake-app.mjs';
import { copilotReplies } from './fake-copilot.mjs';
import { nativeRetirementDb } from './fake-retire.mjs';

test('the watch and its read server ask 20 questions across passes on one connection', async (t) => {
  const copilotHome = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-questions-'));
  process.env.SHEPHERD_STUCK_RESUME_CONFIG = path.join(copilotHome, 'stuck-resume.json');
  fs.writeFileSync(process.env.SHEPHERD_STUCK_RESUME_CONFIG, '{"enabled":true}');
  t.after(() => { delete process.env.SHEPHERD_STUCK_RESUME_CONFIG; });
  const sidebar = copilotReplies({ chats: [{ id: 'chat' }] });
  let workspaces;
  const app = await startFakeApp(copilotHome, { reply(m) {
    // Neither question gets an answer until both have arrived.
    if (m.type === 'list_workspaces') { workspaces = sidebar(m); return []; }
    return [...sidebar(m), ...workspaces];
  } });
  t.after(() => app.close());
  const duties = watchDuties({ copilotHome });
  const run = (name) => duties.find((d) => d.name === name).run();
  try {
    await run('read server');
    for (let i = 0; i < 9; i++) await run('stuck resume');
    const listed = await readViaWatch(copilotHome, 'sessions', {});
    assert.equal(listed.sessions[0].id, 'chat');
    assert.equal(app.received.length, 20);
    assert.equal(app.connections, 1);
  } finally { await duties.close(); }
  await t.waitFor(() => assert.equal(app.active, 0));
});

function fakeClock() {
  let t = 0;
  return { now: () => t, advance: (ms) => { t += ms; }, sleep: async (ms) => { t += ms; } };
}

function fakeBill(state, amount) {
  const gh = path.join(state, 'fake-gh.cjs');
  fs.writeFileSync(gh, `#!${process.execPath}
    require('node:fs').appendFileSync(__dirname + '/reads', 'x');
    if (${amount === null} || process.argv.at(-1) !== 'organizations/example/settings/billing/usage?year=2030&month=1') process.exit(1);
    console.log(JSON.stringify([{ usageItems: [{ product: 'sandbox', organizationName: 'example', date: '2030-01-10', grossAmount: ${amount} }] }]));
  `, { mode: 0o755 });
  return { gh, includedCents: 1000, reserveCents: 150 };
}

const settle = { timeout: 15000 };

test('the resident closes cloud and warns a running coordinator within half an hour without a placement ask', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const c = fakeClock();
  const start = Date.parse('2030-01-10T12:00:00Z');
  c.advance(start);
  const state = path.join(os.tmpdir(), 'billing');
  const app = await startFakeApp(state);
  t.after(() => app.close());
  const db = nativeRetirementDb(t);
  db.exec(`
    ALTER TABLE sessions ADD COLUMN model TEXT;
    ALTER TABLE sessions ADD COLUMN reasoning_effort TEXT;
    ALTER TABLE sessions ADD COLUMN context_tier TEXT;
    CREATE TABLE projects (id TEXT, github_owner TEXT, github_repo TEXT);
    CREATE TABLE remote_environments (id TEXT, kind_json TEXT);
    INSERT INTO projects VALUES ('p', 'example', 'project'), ('q', 'other', 'project');
    INSERT INTO remote_environments VALUES ('cloud', '{"envKind":"managed-sandbox"}');
    INSERT INTO sessions (id, execution_location, is_running) VALUES
      ('coordinator', 'local', 1), ('worker', 'local', 0), ('project-lead', 'local', 1), ('another-worker', 'local', 0),
      ('replacement', 'local', 1), ('reporting-worker', 'remote', 0), ('unrelated', 'local', 1), ('detached', 'local', 0),
      ('chat-lead', 'local', 1), ('chat', 'local', 0);
    INSERT INTO workspaces (id, session_id, project_id, host_id, coordinating_creator_session_id) VALUES
      ('a', 'worker', 'p', 'local', 'coordinator'), ('b', 'project-lead', 'p', 'local', NULL),
      ('c', 'another-worker', 'q', 'local', 'project-lead'), ('d', 'reporting-worker', 'p', 'cloud', 'archived'),
      ('e', 'unrelated', 'q', 'local', NULL), ('f', 'detached', 'p', 'local', NULL), ('g', 'chat-lead', 'p', 'local', NULL);
    INSERT INTO chat_parent_links (session_id, coordinating_creator_session_id) VALUES ('chat', 'chat-lead');`);
  const d = { ...watchDeps({ copilotHome: state, state }), now: c.now, sendWaitMs: settle.timeout, sql: async (query) => db.prepare(query).all() };
  writeHistory(state, 'reporting-worker', [['assistant.message', { toolRequests: [{ name: 'send_session_message', arguments: { session_id: 'replacement' } }] }]]);
  const logged = [];
  const watch = watchDuties({ makeDeps: () => d, now: c.now, quiet: true, log: (line) => logged.push(line) });
  t.after(() => watch.close());
  const billing = watch.find((duty) => duty.name === 'cloud billing');
  const context = () => cloudHook(d, 'postToolUse', { sessionId: 'coordinator', toolName: 'list_repositories' });
  const notices = () => app.received.filter((m) => m.type === 'send_message');
  fs.writeFileSync(path.join(state, 'place.json'), JSON.stringify({ billing: { Example: fakeBill(state, 8.49) } }));
  const stop = [{ repo: null, owner: 'example', reason: 'spent', usage: true, at: start + 30 * 60000, until: Date.parse('2030-02-01T00:00:00Z') }];
  const advance = (minutes) => { c.advance(minutes * 60000); t.mock.timers.tick(minutes * 60000); };
  await billing.run();
  assert.deepEqual(await context(), {});
  fakeBill(state, 8.50);
  advance(20);
  await billing.run();
  assert.deepEqual(cloudStatus(d), []);
  advance(10);
  await t.waitFor(() => assert.equal(notices().length, 4), settle);
  assert.deepEqual(cloudStatus(d), stop);
  assert.deepEqual(notices().map((m) => m.session_id).sort(), ['chat-lead', 'coordinator', 'project-lead', 'replacement']);
  assert.match(notices().find((m) => m.session_id === 'coordinator').prompt, /example.*2030-02-01/);
  assert.match((await context()).additionalContext, /example's repositories until 2030-02-01.*local session/);
  fakeBill(state, null);
  advance(30);
  await t.waitFor(() => assert.match(logged.join('\n'), /could not read monthly usage for example/), settle);
  assert.deepEqual(cloudStatus(d), stop, 'a failed read must leave the same stop and deadline');
  blockCloud(d, { owner: 'example', minutes: 120 });
  fakeBill(state, 8);
  advance(30);
  await t.waitFor(() => assert.equal(cloudStatus(d).length, 1), settle);
  assert.deepEqual(cloudStatus(d).map((b) => b.reason), ['manual']);
  assert.match((await context()).additionalContext, /closure you were told about is over/);
  assert.equal(notices().length, 4);
  assert.equal(fs.readFileSync(path.join(state, 'reads'), 'utf8'), 'xxxx');
  assert.equal(fs.existsSync(path.join(state, 'place-log.jsonl')), false);
});

test('a cached ask and a slow second bill do not hide the first owner’s warning or delay startup prompts', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const state = path.join(os.tmpdir(), 'billing-overlap');
  const app = await startFakeApp(state);
  t.after(() => app.close());
  const d = { ...watchDeps({ copilotHome: state, state }), now: () => Date.parse('2030-01-10T12:00:00Z'), sendWaitMs: settle.timeout, sql: async () => [
    { id: 'coordinator', location: 'local' },
    { id: 'worker', env: 'managed-sandbox', repo: 'example/project', coordinatingCreatorSessionId: 'coordinator' },
  ] };
  const cfg = fakeBill(state, 9);
  const config = path.join(state, 'place.json');
  fs.writeFileSync(config, JSON.stringify({ billing: { example: { ...cfg, reserveCents: 100 } } }));
  const repo = { repo: 'example/project' };
  await place(d, repo, { usage: async () => ({ usedCents: 800, complete: true }) });
  fs.writeFileSync(config, JSON.stringify({ billing: { example: cfg, other: cfg } }));
  const first = Promise.withResolvers(), second = Promise.withResolvers();
  const started = Promise.withResolvers();
  const readUsage = (owner) => {
    if (owner === 'example') { started.resolve(); return first.promise; }
    return second.promise;
  };
  const watch = watchDuties({ makeDeps: () => d, now: d.now, readUsage });
  const duties = watch.filter((duty) => ['prompt tracker', 'cloud billing'].includes(duty.name));
  let done = false;
  const running = runResident({ duties, everyMs: 60000, stop: () => done, sleep: async () => { done = true; } });
  try {
    await Promise.race([started.promise, running]);
    await t.waitFor(() => assert.equal(app.active, 1), settle);
    app.push({ type: 'user_input_request', session_id: 'question', request_id: 'q' });
    app.push({ type: 'exit_plan_mode_request', session_id: 'plan', request_id: 'p' });
    await t.waitFor(() => assert.deepEqual(Object.keys(readPending(d)).sort(), ['plan', 'question']), settle);
    const cached = await place(d, repo, { usage: async () => null });
    assert.equal(cached.place, 'cloud');
    first.resolve({ usedCents: 850, complete: true });
    await t.waitFor(() => assert.deepEqual(app.received.filter((m) => m.type === 'send_message').map((m) => m.session_id), ['coordinator']), settle);
    assert.deepEqual(cloudStatus(d).map((b) => b.owner), ['example']);
  } finally {
    first.resolve(null);
    second.resolve(null);
    await running;
    await watch.close();
  }
});

test('a temporarily unreadable chat link does not consume the only coordinator warning', async (t) => {
  const state = path.join(os.tmpdir(), 'billing-chat');
  fs.mkdirSync(state);
  fs.writeFileSync(path.join(state, 'place.json'), JSON.stringify({ billing: { example: fakeBill(state, 9) } }));
  const db = nativeRetirementDb(t);
  db.exec("INSERT INTO chat_parent_links (session_id, coordinating_creator_session_id) VALUES ('chat', 'lead')");
  const sent = [];
  let busy = true;
  const d = { state, now: () => Date.parse('2030-01-10T12:00:00Z'), sql: async (query) => {
    if (query === SESSIONS) return [{ id: 'lead', location: 'local', running: 1, repo: 'example/project' }, { id: 'chat' }];
    if (!query.includes('chat_parent_links')) return [];
    if (busy) throw new Error('SQLITE_BUSY');
    return db.prepare(query).all();
  }, exchange: async ([message]) => {
    sent.push(message.session_id);
    return [{ ...message, type: 'session_message_sent' }];
  } };
  const check = () => watchBilling(d, async () => ({ usedCents: 900, complete: true }));
  await check();
  assert.equal(cloudStatus(d)[0].reason, 'spent');
  busy = false;
  await check();
  await check();
  assert.deepEqual(sent, ['lead']);
});

test('the watch checks every configured owner even if another bill fails or a recent ask cached a lower total', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const state = path.join(os.tmpdir(), 'billing-owners');
  fs.mkdirSync(state);
  const c = fakeClock();
  c.advance(Date.parse('2030-01-10T12:00:00Z'));
  const d = { state, now: c.now, exchange: async () => [] };
  const logged = [];
  const watch = watchDuties({ makeDeps: () => d, now: c.now, log: (line) => logged.push(line) });
  t.after(() => watch.close());
  const duty = watch.find((duty) => duty.name === 'cloud billing');
  await duty.run();
  assert.deepEqual(fs.readdirSync(state), []);
  const cfg = fakeBill(state, 9);
  fs.writeFileSync(path.join(state, 'place.json'), JSON.stringify({ billing: { other: cfg, example: cfg } }));
  c.advance(29 * 60000);
  const ask = await place(d, { repo: 'example/project' }, { usage: async () => ({ usedCents: 800, complete: true }) });
  assert.equal(ask.place, 'cloud');
  c.advance(60000);
  t.mock.timers.tick(30 * 60000);
  await t.waitFor(() => assert.match(logged.join('\n'), /could not read monthly usage for other/), settle);
  assert.deepEqual(cloudStatus(d).map((b) => b.owner), ['example']);
});

test('a cached owner whose reading expires during another owner’s check can still record a newer bill', async () => {
  const state = path.join(os.tmpdir(), 'billing-expiry');
  fs.mkdirSync(state);
  const c = fakeClock();
  c.advance(Date.parse('2030-01-10T12:00:00Z'));
  const d = { state, now: c.now };
  const cfg = fakeBill(state, 8);
  fs.writeFileSync(path.join(state, 'place.json'), JSON.stringify({ billing: { other: cfg, example: cfg } }));
  const below = { usedCents: 800, complete: true };
  await place(d, { repo: 'example/project' }, { usage: async () => below });
  c.advance(299000);
  const pending = Promise.withResolvers();
  const refresh = watchBilling(d, (owner) => owner === 'example' ? pending.promise : null);
  const ask = place(d, {}, { usage: async (owner) => {
    if (owner === 'example') return { usedCents: 850, complete: true };
    c.advance(2000);
    pending.resolve(below);
    await refresh;
    return below;
  } });
  assert.equal((await ask).cloud.blocked, true);
  assert.deepEqual(cloudStatus(d).map((b) => b.owner), ['example']);
});

test('pending coordinator notices do not postpone the next bill or repeat a send', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const state = path.join(os.tmpdir(), 'billing-notices');
  fs.mkdirSync(state);
  const cfg = fakeBill(state, 9);
  fs.writeFileSync(path.join(state, 'place.json'), JSON.stringify({ billing: { first: cfg, second: cfg } }));
  const pending = Promise.withResolvers();
  const sent = [];
  const d = { state, now: () => Date.parse('2030-01-10T12:00:00Z'), sql: async () => ['first', 'second'].flatMap((owner) => [
    { id: owner, location: 'local' },
    { id: `${owner}-worker`, env: 'managed-sandbox', repo: `${owner}/project`, coordinatingCreatorSessionId: owner },
  ]), exchange: async ([message]) => {
    sent.push(message.session_id);
    if (message.session_id === 'first') await pending.promise;
    return [{ ...message, type: 'session_message_sent' }];
  } };
  let later = false;
  const readUsage = async (owner) => ({ usedCents: owner === 'first' || later ? 900 : 800, complete: true });
  const watch = watchDuties({ makeDeps: () => d, readUsage });
  const watching = watch.find((duty) => duty.name === 'cloud billing').run();
  try {
    await t.waitFor(() => assert.deepEqual(sent, ['first']), settle);
    later = true;
    t.mock.timers.tick(30 * 60000);
    await t.waitFor(() => assert.deepEqual(sent, ['first', 'second']), settle);
  } finally {
    pending.resolve();
    await watching;
    await watch.close();
  }
});

test('a session listing cannot consume a warning for an owner that crossed the stop after it started', async (t) => {
  for (const reverse of [false, true]) {
    const state = path.join(os.tmpdir(), `billing-listing-${reverse}`);
    fs.mkdirSync(state);
    const cfg = fakeBill(state, 9);
    fs.writeFileSync(path.join(state, 'place.json'), JSON.stringify({ billing: { first: cfg, second: cfg } }));
    const second = Promise.withResolvers(), listings = [], sent = [];
    const d = { state, now: () => Date.parse('2030-01-10T12:00:00Z'), sql: (query) => {
      if (query !== SESSIONS) return [];
      const listing = Promise.withResolvers();
      listings.push(listing);
      return listing.promise;
    }, exchange: async ([message]) => {
      sent.push(message.session_id);
      return [{ ...message, type: 'session_message_sent' }];
    } };
    const reached = { usedCents: 900, complete: true };
    const checking = watchBilling(d, (owner) => owner === 'first' ? reached : second.promise);
    await t.waitFor(() => assert.equal(listings.length, 1), settle);
    second.resolve(reached);
    await t.waitFor(() => assert.equal(listings.length, 2), settle);
    for (const i of reverse ? [1, 0] : [0, 1]) {
      listings[i].resolve(['first', 'second'].flatMap((owner) => [
        { id: owner, location: 'local', running: owner === 'first' || i === 1 },
        { id: `${owner}-worker`, repo: `${owner}/project`, coordinatingCreatorSessionId: owner },
      ]));
      await new Promise((resolve) => setImmediate(resolve));
    }
    await checking;
    assert.deepEqual(sent.sort(), ['first', 'second']);
  }
});

test('passes start a full interval apart, and a slow pass pushes the next one back instead of overlapping it', async () => {
  const c = fakeClock();
  const durations = [90000, 5000, 5000];
  const starts = [];
  const sleeps = [];
  let running = 0;
  let maxRunning = 0;
  let passes = 0;
  const duty = (name, work) => ({ name, run: async () => { running++; maxRunning = Math.max(maxRunning, running); await work(); running--; } });
  const duties = [
    duty('health watch', async () => { starts.push(c.now()); c.advance(durations[passes++]); }),
    duty('quota balancer', async () => { c.advance(1000); }),
  ];
  await runResident({ everyMs: 60000, duties, now: c.now, sleep: async (ms) => { sleeps.push(ms); await c.sleep(ms); }, stop: () => passes >= 3 });
  assert.deepEqual(starts, [0, 91000, 151000]);
  assert.deepEqual(sleeps, [0, 54000], 'each sleep is what is left of the interval after the pass');
  assert.equal(maxRunning, 1, 'duties never run at the same time');
});

test('a duty that throws is logged, and the other duties of that pass still run', async () => {
  const c = fakeClock();
  const ran = [];
  const logged = [];
  const duties = [
    { name: 'health watch', run: async () => { ran.push('health'); throw new Error('the app is not serving'); } },
    { name: 'quota balancer', run: async () => { ran.push('quota'); } },
  ];
  await runResident({ everyMs: 60000, duties, now: c.now, sleep: c.sleep, stop: () => ran.length >= 2, log: (line) => logged.push(line) });
  assert.deepEqual(ran, ['health', 'quota']);
  assert.deepEqual(logged, ['shepherd: health watch failed: the app is not serving']);
});

test('the size watch runs with no config file, and says once every half hour that it skipped while the app is not serving', async () => {
  const { watchDuties } = await import('../src/resident.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-size-'));
  try {
    const names = watchDuties({ copilotHome: dir }).map((d) => d.name);
    assert.ok(names.includes('size watch') && !names.includes('retire'), names.join(', '));
    assert.equal(names.includes('job watch'), false, 'retired waiting-job notices never run');
    for (const name of ['health watch', 'responsiveness', 'wake runners', 'stuck resume', 'quota balancer', 'inbox', 'morning sign-ins']) {
      assert.ok(names.includes(name), `${name} remains a resident duty`);
    }
    const ran = [];
    const logged = [];
    let t = 0;
    const size = watchDuties({ copilotHome: dir, log: (line) => logged.push(line), now: () => t }).find((d) => d.name === 'size watch');
    const skipped = "shepherd: size watch: skipped: the app's socket did not answer, so over-cap sessions were not checked";
    await runResident({ everyMs: 60000, duties: [size, { name: 'quota balancer', run: async () => { ran.push('quota'); } }], now: () => t, sleep: async (ms) => { t += ms; }, stop: () => ran.length >= 3, log: (line) => logged.push(line) });
    assert.deepEqual(ran, ['quota', 'quota', 'quota']);
    assert.deepEqual(logged, [skipped], 'once, not once a pass');
    t = 31 * 60000;
    await size.run();
    assert.equal(logged.length, 2);
    assert.match(logged[1], /skipped: .* \(and 2 more like it since 1970-01-01T00:00:00\.000Z\)$/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the wake runners and the stuck resume do nothing until their configs enable them, so nothing runs twice', async () => {
  const { watchDuties: duties } = await import('../src/resident.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-wakes-'));
  const keys = ['HOME', 'SHEPHERD_WAKES_CONFIG', 'SHEPHERD_STUCK_RESUME_CONFIG'];
  const was = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    process.env.HOME = dir;
    process.env.SHEPHERD_WAKES_CONFIG = path.join(dir, 'wakes.json');
    process.env.SHEPHERD_STUCK_RESUME_CONFIG = path.join(dir, 'stuck-resume.json');
    const marker = path.join(dir, 'ran');
    const runner = { name: 'issues', command: [process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x'); process.stdout.write('{"wakes":[]}')`] };
    fs.writeFileSync(process.env.SHEPHERD_WAKES_CONFIG, JSON.stringify({ enabled: false, runners: [runner] }));
    const watch = duties({ copilotHome: dir });
    await watch.find((d) => d.name === 'wake runners').run();
    await watch.find((d) => d.name === 'stuck resume').run();
    assert.equal(fs.existsSync(marker), false, 'a runner in a disabled config does not run');
    fs.writeFileSync(process.env.SHEPHERD_WAKES_CONFIG, JSON.stringify({ enabled: true, runners: [runner] }));
    await watch.find((d) => d.name === 'wake runners').run();
    assert.equal(fs.existsSync(marker), true, 'an enabled runner runs on the pass');
    assert.equal(fs.existsSync(path.join(dir, 'Library', 'Caches', 'shepherd', 'wake-runners.json')), true, 'and its state is kept');
  } finally {
    for (const k of keys) if (was[k] === undefined) delete process.env[k]; else process.env[k] = was[k];
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a duty that never settles is logged and skipped, so the duties after it still run every pass and it never overlaps itself', async () => {
  const ran = [];
  const logged = [];
  let stuckStarts = 0;
  const duties = [
    { name: 'inbox', maxMs: 20, run: () => { stuckStarts++; return new Promise(() => {}); } },
    { name: 'wake runners', run: async () => { ran.push('wakes'); } },
  ];
  await runResident({ everyMs: 0, duties, sleep: async () => {}, stop: () => ran.length >= 3, log: (line) => logged.push(line) });
  assert.deepEqual(ran, ['wakes', 'wakes', 'wakes']);
  assert.equal(stuckStarts, 1, 'the stuck duty is not started again while it is still running');
  assert.deepEqual(logged, ['shepherd: inbox still running after 0s; the pass moves on']);
});

test('the morning sign-ins duty routes open asks to Housesitter when signin.json enables it', async () => {
  const { watchDuties } = await import('../src/resident.mjs');
  const { queue, status, routedToHousesitter } = await import('../src/signin.mjs');
  const { deps } = await import('../src/sessions.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-signin-'));
  const keys = ['HOME', 'SHEPHERD_SIGNIN_CONFIG'];
  const was = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    process.env.HOME = dir;
    process.env.SHEPHERD_SIGNIN_CONFIG = path.join(dir, 'signin.json');
    const fakeHs = path.join(dir, 'fake-hs.mjs');
    fs.writeFileSync(fakeHs, `#!${process.execPath}\nconsole.log(JSON.stringify({ ok: true, id: 'watch01', status: 'sent' }));\n`, { mode: 0o755 });
    fs.writeFileSync(process.env.SHEPHERD_SIGNIN_CONFIG, JSON.stringify({ hour: 23, housesitter: { enabled: true, bin: fakeHs } }));
    const d = deps({ copilotHome: dir });
    const item = queue(d, { what: 'Work SSO', why: 'job paused', resume: 'echo go', tool: 'job', evidence: { command: 'echo fail', output: 'HTTP 401 unauthorized' } });
    const said = [];
    const duty = watchDuties({ copilotHome: dir, say: (m) => said.push(m) }).find((x) => x.name === 'morning sign-ins');
    await duty.run();
    const cur = status(d, item.id);
    assert.equal(routedToHousesitter(cur), true);
    assert.equal(cur.housesitter.messageId, 'watch01');
    assert.ok(said.some((m) => /1 item\(s\) routed to housesitter/.test(m)));
  } finally {
    for (const k of keys) if (was[k] === undefined) delete process.env[k]; else process.env[k] = was[k];
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the morning sign-ins duty records failed sends and surfaces overdue failures through watchStatus and its log', async () => {
  const { watchDuties } = await import('../src/resident.mjs');
  const { watchStatus } = await import('../src/health-watch.mjs');
  const { stateDir } = await import('../src/sessions.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-signin-fail-'));
  const keys = ['HOME', 'SHEPHERD_SIGNIN_CONFIG'];
  const was = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    process.env.HOME = dir;
    process.env.SHEPHERD_SIGNIN_CONFIG = path.join(dir, 'signin.json');
    fs.writeFileSync(process.env.SHEPHERD_SIGNIN_CONFIG, JSON.stringify({ session: 'aaaaaaaa-0000-4000-8000-0000000000a1', hour: 0 }));
    const state = stateDir(dir);
    fs.mkdirSync(state, { recursive: true });
    const dueAt = new Date(Date.now() - 3 * 3600000).toISOString();
    fs.writeFileSync(path.join(state, 'signin-queue.json'), JSON.stringify({
      items: [{ id: 'fail0001', what: 'publish token', why: 'release blocked', resume: 'echo go', tool: 'release', evidence: { command: 'npm whoami', output: 'ENEEDAUTH: login required', at: dueAt }, at: dueAt, doneAt: null }],
      dropped: [],
      sentSig: {},
      sentIds: {},
      deliveryFailures: {
        work: { dueAt, firstAt: dueAt, lastAt: dueAt, attempts: 1, error: 'prior error', ids: ['fail0001'] },
      },
      lastSent: null,
      lastSentPersonal: null,
      personalRetryAt: null,
    }));
    const logged = [];
    const duty = watchDuties({ copilotHome: dir, log: (m) => logged.push(m) }).find((x) => x.name === 'morning sign-ins');
    await duty.run();
    const st = watchStatus(state);
    assert.equal(st.counts.broken, 1);
    assert.equal(st.signin.broken, true);
    assert.deepEqual(st.signin.ids, ['fail0001']);
    assert.match(st.signin.lastError, /not serving|socket_error/);
    assert.ok(logged.some((l) => /shepherd: morning sign-ins: .*watch --status reports broken/.test(l)), logged.join('\n'));
  } finally {
    for (const k of keys) if (was[k] === undefined) delete process.env[k]; else process.env[k] = was[k];
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('watchDuties retains quota deps across passes so unchanged history is cached, invalidates on file or time change, and isolates homes', async () => {
  const { watchDuties } = await import('../src/resident.mjs');
  const { deps: realDeps } = await import('../src/sessions.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-quota-cache-'));
  const homeA = path.join(dir, 'home-a');
  const homeB = path.join(dir, 'home-b');
  fs.mkdirSync(homeA, { recursive: true });
  fs.mkdirSync(homeB, { recursive: true });
  const envKeys = ['HOME', 'SHEPHERD_QUOTA_CONFIG', 'SHEPHERD_QUOTA_STATE', 'SHEPHERD_QUOTA_APP', 'SHEPHERD_QUOTA_WAITING', 'SHEPHERD_QUOTA_LOG'];
  const saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  const S1 = '11111111-0000-4000-8000-000000000001';
  const baseNow = Date.parse('2026-11-16T12:00:00Z');
  const evLine = (type, ms, data = {}) => JSON.stringify({ type, data, timestamp: new Date(ms).toISOString() });
  const writeHist = (home, id, lines, mtimeMs) => {
    const folder = path.join(home, 'session-state', id);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, `inuse.${process.pid}.lock`), '');
    const file = path.join(folder, 'events.jsonl');
    fs.writeFileSync(file, `${lines.join('\n')}\n`);
    const when = new Date(mtimeMs);
    fs.utimesSync(file, when, when);
  };

  try {
    process.env.HOME = dir;
    process.env.SHEPHERD_QUOTA_CONFIG = path.join(dir, 'quota.json');
    process.env.SHEPHERD_QUOTA_STATE = path.join(dir, 'quota-balance.json');
    process.env.SHEPHERD_QUOTA_APP = path.join(dir, 'quota-app.json');
    process.env.SHEPHERD_QUOTA_WAITING = path.join(dir, 'waiting.json');
    process.env.SHEPHERD_QUOTA_LOG = path.join(dir, 'quota.jsonl');
    fs.writeFileSync(process.env.SHEPHERD_QUOTA_CONFIG, JSON.stringify({ enabled: true, me: 'test' }));

    writeHist(homeA, S1, [
      evLine('user.message', baseNow - 60000),
      evLine('assistant.turn_start', baseNow - 30000),
      evLine('assistant.turn_end', baseNow + 60000),
    ], baseNow - 10000);
    writeHist(homeB, S1, [
      evLine('user.message', baseNow - 60000),
      evLine('assistant.turn_start', baseNow - 50000),
      evLine('assistant.turn_end', baseNow - 40000),
    ], baseNow - 10000);

    let clock = baseNow;
    const createdByHome = new Map();
    const readsByHome = new Map();
    const makeDeps = ({ copilotHome }) => {
      createdByHome.set(copilotHome, (createdByHome.get(copilotHome) ?? 0) + 1);
      const base = realDeps({ copilotHome, state: copilotHome });
      return {
        ...base,
        now: () => clock,
        sql: async (q) => {
          if (/FROM sessions/.test(q)) return [{ id: S1, title: 's1', is_running: 0, updated_at: new Date(baseNow - 1000).toISOString(), project_id: null, name: 's1' }];
          return [];
        },
        exchange: async () => [],
        history: (id) => {
          readsByHome.set(copilotHome, (readsByHome.get(copilotHome) ?? 0) + 1);
          return base.history(id);
        },
      };
    };
    const noListen = () => ({ stop() {} });

    const dutiesA = watchDuties({ copilotHome: homeA, makeDeps, listen: noListen });
    const quotaA = dutiesA.find((d) => d.name === 'quota balancer');
    const healthA = dutiesA.find((d) => d.name === 'health watch');

    // Pass 1 & 2 on homeA with unchanged history reuse the same deps object and cached history.
    await quotaA.run();
    await quotaA.run();
    assert.equal(createdByHome.get(homeA), 1, 'quota duty retains one deps object across passes');
    assert.equal(readsByHome.get(homeA), 1, 'unchanged history is read once across two resident quota passes');

    // Pass 3 after advancing the clock past S1's future turn_end invalidates the cached interpretation.
    clock = baseNow + 60000;
    await quotaA.run();
    assert.equal(readsByHome.get(homeA), 2, 'crossing a future event timestamp invalidates the cache');

    // Pass 4 after modifying the file on disk invalidates the cache again.
    writeHist(homeA, S1, [
      evLine('user.message', baseNow - 60000),
      evLine('assistant.turn_start', baseNow - 30000),
      evLine('assistant.turn_end', baseNow + 60000),
      evLine('user.message', baseNow + 61000),
    ], baseNow + 61000);
    clock = baseNow + 62000;
    await quotaA.run();
    assert.equal(readsByHome.get(homeA), 3, 'changing the file on disk invalidates the cache');

    // A second watchDuties for homeB gets its own retained deps and never shares homeA's cache.
    const quotaB = watchDuties({ copilotHome: homeB, makeDeps, listen: noListen }).find((d) => d.name === 'quota balancer');
    await quotaB.run();
    await quotaB.run();
    assert.equal(createdByHome.get(homeB), 1);
    assert.equal(readsByHome.get(homeB), 1, 'homeB caches independently of homeA');
    assert.equal(readsByHome.get(homeA), 3);

    // Health-watch duty retains its own behavior and still runs cleanly alongside quota balancer.
    assert.equal((await healthA.run()).action, 'none');
    assert.equal((await healthA.run()).action, 'none');
  } finally {
    for (const k of envKeys) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
