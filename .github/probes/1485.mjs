import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
const saved = name => import(pathToFileURL(path.join(process.env.SAVED_PROBE, name)));
const { install, world, SCHEMA, insert, id, ago, chat, lists, ran, show, sleep } = await saved('lib.mjs');
const load = (r, name) => import(pathToFileURL(path.join(r.dir, 'src', name)));
const S = id(5);
const history = [
  ['user.message', { content: 'Please do the synthetic job.' }, ago(40)],
  ['assistant.turn_start', {}, ago(39)],
];
const settled = [
  ['session.start', { sessionId: S }, ago(42)],
  ['user.message', { content: 'Please do the synthetic job.' }, ago(41)],
  ['assistant.turn_start', {}, ago(40)],
  ['assistant.message', { content: 'Done.' }, ago(39)],
  ['assistant.turn_end', {}, ago(39)],
];
const sql = SCHEMA + insert('sessions', {
  id: S, title: 'Synthetic lane', session_type: 'general_chat', mode: 'autopilot', updated_at: ago(30),
});
const savedExtras = `
ALTER TABLE workspaces ADD COLUMN created_at TEXT;
ALTER TABLE workspaces ADD COLUMN source_path TEXT;
ALTER TABLE workspace_repo_contexts ADD COLUMN created_pr_number INTEGER;
ALTER TABLE workspace_repo_contexts ADD COLUMN created_pr_html_url TEXT;
ALTER TABLE workspace_repo_contexts ADD COLUMN created_pr_state TEXT;
CREATE TABLE workspace_checkout_bindings (workspace_id TEXT, checkout_path TEXT, repo_full_name TEXT);
CREATE TABLE chat_parent_links (session_id TEXT, parent_session_id TEXT, coordinating_creator_session_id TEXT);
`;

async function receipts(r) {
  const { deps } = await load(r, 'sessions.mjs');
  const { checkpoint, saveCheck } = await load(r, 'delivery.mjs');
  const { promptHash } = await load(r, 'history.mjs');
  const { startReadServer, servePath } = await load(r, 'serve.mjs');
  const { copilotReplies } = await import(pathToFileURL(path.join(r.dir, 'test', 'fake-copilot.mjs')));
  const receipt = id(77);
  const source = 'probe-source';
  const sourceEvents = [['tool.execution_start', {
    toolCallId: source, toolName: 'bash',
    arguments: { command: `shepherd send ${id(6)} --message "Synthetic request" --why "Disposable verification" --json` },
  }, new Date().toISOString()]];
  let queue = [{ kind: 'message', text: 'Synthetic delivered prompt', request_id: receipt }];
  const stock = copilotReplies({ chats: [chat(S)] });
  const reply = m => m.type === 'get_session_queue'
    ? [{ type: 'session_queue', request_id: m.request_id, session_id: S, data: { items: queue } }]
    : stock(m);
  const w = await world(r, { label: 'receipts', sql, app: { reply }, env: { SHEPHERD_NO_SERVE: '' } });
  let resident;
  const lookup = (kind, more = {}) => w.run(['messages', S, kind, kind === '--request-id' ? receipt : source, '--json'], more);
  try {
    w.history(S, [...settled, ...sourceEvents]);
    const d = deps({ copilotHome: w.copilotHome, state: path.join(w.home, 'Library', 'Caches', 'shepherd') });
    saveCheck(d, { session_id: S, request_id: receipt, sent_at: new Date().toISOString(),
      hash: promptHash('Synthetic delivered prompt'), cursor: checkpoint(d, S),
      status: 'queued', delivery_state: 'accepted' });
    resident = await startReadServer(d, { path: path.join(w.tmp, path.basename(servePath(w.copilotHome))) });
    const before = w.fake.connections;
    for (let i = 0; i < 3; i++) {
      for (const kind of ['--request-id', '--sent']) {
        const out = await lookup(kind);
        show(kind, { status: out.status, receipt_state: out.json?.receipt_state, evidence: out.json?.evidence });
        assert.equal(out.status, 0);
      }
    }
    const sequential = w.fake.connections - before;
    const concurrent = await Promise.all(Array.from({ length: 6 }, (_, i) => lookup(i % 2 ? '--sent' : '--request-id')));
    assert.ok(concurrent.every(o => o.status === 0));
    const afterConcurrent = w.fake.connections - before;
    w.history(S, [...settled, ...sourceEvents, ['user.message', { content: 'Synthetic delivered prompt', requestId: receipt }, new Date().toISOString()]]);
    const fresh = await lookup('--request-id');
    show('fresh request evidence', { status: fresh.status, receipt_state: fresh.json?.receipt_state });
    assert.equal(fresh.json?.receipt_state, 'received');
    show('receipt connections', { sequential, afterConcurrent, fresh: fresh.json?.receipt_state });
    fs.appendFileSync(path.join(w.copilotHome, 'session-state', S, 'events.jsonl'),
      JSON.stringify({ type: 'tool.execution_complete', timestamp: new Date().toISOString(),
        data: { toolCallId: source, success: true, result: '{}' } }) + '\n');
    const changedSource = await lookup('--sent');
    show('changed source evidence', { status: changedSource.status, evidence: changedSource.json?.evidence });
    assert.equal(changedSource.json?.evidence, 'unverifiable');
    w.history(S, [...settled, ...sourceEvents]);
    await resident.close(); resident = null;
    const directBefore = w.fake.connections;
    for (const kind of ['--sent', '--request-id']) assert.equal((await lookup(kind)).status, 0);
    const absent = w.fake.connections - directBefore;
    const disabledBefore = w.fake.connections;
    for (const kind of ['--sent', '--request-id']) assert.equal((await lookup(kind, { env: { SHEPHERD_NO_SERVE: '1' } })).status, 0);
    const disabled = w.fake.connections - disabledBefore;
    const sock = path.join(w.tmp, path.basename(servePath(w.copilotHome)));
    let olderReply = { ok: true, result: { receipt_state: 'received' } };
    const older = net.createServer(c => {
      c.once('data', () => c.end(`${JSON.stringify(olderReply)}\n`));
    });
    await new Promise((resolve, reject) => { older.once('error', reject); older.listen(sock, resolve); });
    const olderBefore = w.fake.connections;
    try {
      assert.equal((await lookup('--request-id')).status, 0);
      olderReply = { ok: false, error: { code: 'sidebar-unlisted', problem: 'An older reader error', fix: 'Direct fallback' } };
      assert.equal((await lookup('--request-id')).status, 0);
    }
    finally { await new Promise(resolve => older.close(resolve)); }
    show('receipt fallbacks', { absent, disabled, older: w.fake.connections - olderBefore, writes: w.sent().length });
    assert.equal(w.sent().length, 0);
    return { sequential, afterConcurrent, absent, disabled, fresh: fresh.json?.receipt_state };
  } finally { await resident?.close(); await w.close(); }
}

async function retirement(r) {
  const { app } = await saved('cases/b-common.mjs');
  const { sessions } = await saved('cases/1270-list.mjs');
  const result = {};
  for (const kind of ['normal', 'missing', 'damaged']) {
    const a = await app(r, sessions().filter(s => [9, 1, 2, 4, 5, 6].includes(s.n)), { label: `retire-${kind}` });
    try {
      if (kind !== 'normal') {
        const file = a.historyOf(5);
        fs.writeFileSync(`${file}.gz`, kind === 'damaged' ? 'not a gzip history' : zlib.gzipSync(fs.readFileSync(file)));
        fs.unlinkSync(file);
        if (kind === 'missing') fs.unlinkSync(`${file}.gz`);
        a.db.prepare('UPDATE sessions SET archived_at = ? WHERE id = ?').run(new Date().toISOString(), id(5));
        a.chats.splice(a.chats.findIndex(c => c.id === id(5)), 1);
      }
      ran(`${kind}: retire plan`, await a.w.run(['retire', 'plan']));
      for (let pass = 1; pass <= 2; pass++) {
        const out = await a.w.run(['retire', 'apply']);
        ran(`${kind}: retire apply ${pass}`, out);
      }
      result[kind] = a.archived.map(a.name);
      show(`${kind} archived`, result[kind]);
      if (kind !== 'normal') assert.ok(!a.archived.includes(id(1)));
    } finally { await a.close(); }
  }
  return result;
}

async function carryRefusal(r) {
  const { pretendApp, stock } = await saved('cases/c-lib.mjs');
    const w = await world(r, { label: 'clear-refusal', app: false, sql });
    w.history(S, history);
    const base = await stock(r, {});
    const asked = [];
    const start = Date.now();
    const app = await pretendApp(w.copilotHome, (m, conn) => {
      if (m.type === 'list_workspaces') return conn.say({ type: 'workspace_list', request_id: m.request_id, workspaces: [] });
      if (m.type === 'list_general_chat_sessions') return conn.say({ type: 'general_chat_sessions_list', request_id: m.request_id, sessions: [chat(S, { mode: 'autopilot' })] });
      if (m.type === 'send_message') {
        asked.push(Math.round((Date.now() - start) / 1000));
        return conn.say({ type: 'error', request_id: m.request_id, message: `${m.session_id} is archived` });
      }
      (base(m) ?? []).forEach(conn.say);
    });
    w.config('stuck-resume.json', { enabled: true });
    const watch = w.start(['watch', '--every', '20']);
    try {
      await sleep(370000);
      await watch.stop();
      show('explicit refusal request seconds', asked);
      assert.equal(asked.length, 2);
      assert.ok(asked[1] - asked[0] >= 300 && asked[1] - asked[0] <= 345);
      return asked;
    } finally { await watch.stop(); await app.close(); await w.close(); }
}
async function carry(r) {
  const { runCases } = await saved('cases/c-wake.mjs');
  const [delivery, refused] = await Promise.all([
    runCases(r, [
      { name: 'hangup then delivery at 330 seconds', stuck: true, keeps: true, want: 1, forMs: 780000, load: 330, dropAt: 5 },
      { name: 'unknown then delivery at 330 seconds', stuck: true, keeps: true, want: 1, forMs: 780000, load: 330, unknownAt: 5 },
      { name: 'hangup then delivery at 100 seconds', stuck: true, keeps: true, want: 1, forMs: 780000, load: 100, dropAt: 5 },
      { name: 'lost first message is retried', stuck: true, keeps: true, want: 1, forMs: 780000, load: 2, dropAt: 5, loseFirst: true },
    ]),
    carryRefusal(r),
  ]);
  return { delivery, refused };
}

async function quota(r) {
  const w = await world(r, { label: 'quota', sql, app: false });
  Object.assign(process.env, Object.fromEntries([
    ['SHEPHERD_QUOTA_STATE', 'quota-balance.json'], ['SHEPHERD_QUOTA_APP', 'quota-app.json'],
    ['SHEPHERD_QUOTA_WAITING', 'waiting.json'], ['SHEPHERD_QUOTA_LOG', 'quota.jsonl'],
  ].map(([k, f]) => [k, path.join(w.root, f)])));
  const Q = await load(r, 'quota.mjs');
  const { deps } = await load(r, 'sessions.mjs');
  const { heldExchange } = await load(r, 'serve.mjs');
  const { startFakeApp } = await import(pathToFileURL(path.join(r.dir, 'test', 'fake-app.mjs')));
  let accept = false;
  const pins = {};
  const app = await startFakeApp(w.copilotHome, { reply(m) {
    if (m.type === 'set_project_copilot_account') {
      if (accept) {
        pins[m.project_id] = m.account_id;
        return [{ type: 'project_updated', project: { id: m.project_id }, request_id: m.request_id }];
      }
      return [{ type: 'error', message: 'unknown variant `set_project_copilot_account`' }];
    }
    return [];
  } });
  const held = heldExchange(w.copilotHome);
  const accounts = [
    { id: 'a1', login: 'synthetic-one', host: 'github.com', is_default: 1, settings_json: '{}' },
    { id: 'a2', login: 'synthetic-two', host: 'github.com', is_default: 0, settings_json: '{}' },
  ];
  const projects = ['p1', 'p2'].map(p => ({
    id: p, name: p, github_owner: 'example', github_repo: p,
    github_account_id: 'a1', copilot_account_id: 'a1', copilot_account_source: 'app',
  }));
  const d = {
    ...deps({ copilotHome: w.copilotHome, state: path.join(w.root, 'state') }),
    sql: async query => {
      if (/FROM accounts/i.test(query)) return accounts;
      const pin = /SELECT copilot_account_id FROM projects WHERE id = '([^']*)'/.exec(query);
      if (pin) return [{ copilot_account_id: pins[pin[1]] ?? null }];
      if (/FROM projects/i.test(query)) return projects.map(p => ({ ...p, copilot_account_id: pins[p.id] ?? p.copilot_account_id }));
      if (/FROM app_state/i.test(query)) return [{ value: JSON.stringify({ separateCopilotAccountEnabled: true }) }];
      return [];
    },
    exchange: held,
  };
  const cfg = { ...Q.DEFAULTS, enabled: true, me: 'synthetic' };
  const start = Date.now();
  let now = start;
  const fetchDirect = async a => Q.normalize({
    entitlement: 1000, remaining: a.id === 'a1' ? 0 : 800,
    percent_remaining: a.id === 'a1' ? 0 : 80, has_quota: a.id !== 'a1',
  }, { source: 'direct', at: new Date(now).toISOString() });
  const results = [];
  try {
    for (let pass = 0; pass <= 5; pass++) {
      now = start + pass * 60000;
      const before = app.received.length, opened = app.connections, at = Date.now();
      const out = await Q.tick(d, { apply: true, cfg, now, fetchDirect });
      const entry = { pass, requests: app.received.length - before, connections: app.connections - opened, ms: Date.now() - at, out };
      results.push(entry);
      show('quota pass', entry);
    }
    const cli = await w.run(['quota'], { env: Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key.startsWith('SHEPHERD_QUOTA_')),
    ) });
    ran('quota while unsupported', cli);
    if (r.tag === process.env.SEE_NEW) assert.match(cli.stdout, /cannot move a project.*rechecks after/s);
    accept = true;
    now = start + 86400001;
    const before = app.received.length;
    const retry = await Q.tick(d, { apply: true, cfg, now, fetchDirect });
    show('quota after a day', { requests: app.received.length - before, retry });
    return { passes: results.map(({ pass, requests, connections, ms }) => ({ pass, requests, connections, ms })), retry };
  } finally { held.close(); await app.close(); await w.close(); }
}

async function wakes(r) {
  const { deps } = await load(r, 'sessions.mjs');
  const { heldExchange } = await load(r, 'serve.mjs');
  const { runnerDeps, runWakeRunners } = await load(r, 'wakes.mjs');
  const { pretendApp } = await saved('cases/c-lib.mjs');
  const { copilotReplies } = await import(pathToFileURL(path.join(r.dir, 'test', 'fake-copilot.mjs')));
  const w = await world(r, { label: 'wakes', sql: sql + savedExtras, app: false });
  const stock = copilotReplies({ chats: [chat(S, { name: 'Synthetic lane', mode: 'autopilot' })] });
  const seen = new WeakMap();
  const connections = new Set();
  const app = await pretendApp(w.copilotHome, (m, conn) => {
    connections.add(conn);
    if (m.type === 'list_workspaces' || m.type === 'list_general_chat_sessions') {
      const set = seen.get(conn) ?? new Set();
      if (set.has(m.type)) return;
      set.add(m.type); seen.set(conn, set);
    }
    if (m.type === 'send_message') {
      fs.appendFileSync(path.join(w.copilotHome, 'session-state', S, 'events.jsonl'),
        JSON.stringify({ type: 'user.message', data: { content: m.prompt }, timestamp: new Date().toISOString() }) + '\n');
    }
    (stock(m) ?? []).forEach(conn.say);
  });
  const held = heldExchange(w.copilotHome);
  const exchange = (frames, opts) => held(frames, { ...opts, waitMs: Math.min(opts?.waitMs ?? 30000, 1200) });
  exchange.supportsBeforeSend = true;
  exchange.greeted = held.greeted;
  const d = { ...deps({ copilotHome: w.copilotHome, state: path.join(w.root, 'state') }), exchange };
  const result = [];
  try {
    w.history(S, settled);
    await held([{ type: 'get_session_queue', request_id: id(80), session_id: S }], {
      done: f => f.request_id === id(80), keep: f => f.request_id === id(80), waitMs: 2000,
    });
    const runner = { name: 'synthetic', command: ['fake-poll'], everySeconds: 1, session: S, delivery: 'immediate' };
    for (let i = 0; i < 4; i++) {
      const output = { wakes: [{ session: S, message: `Synthetic wake ${i}` }], status: [] };
      const at = Date.now();
      const out = await runWakeRunners(d.state, [runner], runnerDeps(d, at, async () => ({ ok: true, stdout: JSON.stringify(output), error: null })));
      show(`wake ${i}`, out);
      result.push(out);
    }
    show('wake requests', app.received.map(m => ({ type: m.type, to: m.session_id })));
    const delivered = app.of('send_message').length;
    w.history(S, [...history, ['session.shutdown', {}, ago(20)]]);
    const interrupted = await runWakeRunners(path.join(w.root, 'interrupted-state'), [runner], runnerDeps(d, Date.now(),
      async () => ({ ok: true, stdout: JSON.stringify({ wakes: [{ session: S, message: 'Must not reach interrupted lane' }] }), error: null })));
    show('idle row with interrupted history', interrupted);
    const after = app.of('send_message').length;
    return { passes: result, connections: connections.size, listRequests: app.of('list_workspaces').length, delivered, afterInterrupted: after };
  } finally { held.close(); await app.close(); await w.close(); }
}

async function wakeControls(r) {
  const { deps } = await load(r, 'sessions.mjs');
  const { heldExchange } = await load(r, 'serve.mjs');
  const { runnerDeps } = await load(r, 'wakes.mjs');
  const result = {};
  for (const kind of ['compatible', 'no-greeting', 'incompatible']) {
    const w = await world(r, { label: kind, sql: sql + savedExtras + insert('sessions', {
      id: id(6), title: 'Synthetic decoy', session_type: 'general_chat', updated_at: ago(30),
    }), app: { reply: lists({ chats: [chat(S), chat(id(6))] }) } });
    const held = heldExchange(w.copilotHome);
    const exchange = (...args) => held(...args);
    exchange.greeted = kind === 'no-greeting' ? () => false : held.greeted;
    const d = { ...deps({ copilotHome: w.copilotHome, state: path.join(w.root, 'state') }), exchange };
    try {
      if (kind === 'incompatible') {
        const db = new DatabaseSync(path.join(w.copilotHome, 'data.db'));
        db.exec('ALTER TABLE sessions RENAME COLUMN title TO legacy_title'); db.close();
      }
      await held([{ type: 'get_session_queue', request_id: id(81), session_id: S }], {
        done: f => f.type === 'session_queue', waitMs: 300,
      });
      const before = w.fake.received.length;
      const rows = await runnerDeps(d, Date.now()).listSessions();
      const listsAsked = w.fake.received.slice(before).filter(m => m.type.startsWith('list_')).length;
      result[kind] = { rows: rows.map(row => row.id), listsAsked };
      show(`wake list ${kind}`, result[kind]);
      if (kind !== 'compatible') assert.ok(listsAsked > 0);
    } finally { held.close(); await w.close(); }
  }
  return result;
}

async function pickups(r) {
  const w = await world(r, { label: 'pickups', sql: SCHEMA + savedExtras, app: false });
  const dir = path.join(w.root, 'drains');
  process.env.DESK_DRAINS_DIR = dir;
  fs.mkdirSync(dir);
  const launcher = path.join(dir, 'run.mjs');
  fs.writeFileSync(launcher, '// Synthetic producer; invoked through the supplied callback.\n');
  const config = path.join(dir, 'config.json'), state = path.join(dir, 'state.json');
  const repo = 'example/widgets';
  fs.writeFileSync(config, JSON.stringify({ drains: [{ repo, pickupJournal: {} }] }));
  const { deps } = await load(r, 'sessions.mjs');
  const { heldExchange } = await load(r, 'serve.mjs');
  const { runWakeRunners, runnerDeps } = await load(r, 'wakes.mjs');
  const { copilotReplies, WORKSPACE_SESSION } = await import(pathToFileURL(path.join(r.dir, 'test', 'fake-copilot.mjs')));
  const { pretendApp } = await saved('cases/c-lib.mjs');
  const db = new DatabaseSync(path.join(w.copilotHome, 'data.db'));
  db.exec(insert('projects', { id: 'p1', name: 'widgets', main_repo_path: w.root, github_owner: 'example', github_repo: 'widgets' }));
  const workspaces = [], connections = new Set(), seen = new WeakMap();
  const stock = copilotReplies({ workspaces, projects: [{ id: 'p1', name: 'widgets', mainRepoPath: w.root, githubOwner: 'example', githubRepo: 'widgets' }] });
  const app = await pretendApp(w.copilotHome, (m, conn) => {
    connections.add(conn);
    if (m.type === 'list_workspaces' || m.type === 'list_general_chat_sessions') {
      const set = seen.get(conn) ?? new Set();
      if (set.has(m.type)) return;
      set.add(m.type); seen.set(conn, set);
    }
    if (m.type === 'create_session' && !workspaces.length) {
      workspaces.push({ id: 'w-new', name: 'new', workspaceType: 'worktree', repositoryId: 'p1', session: { sessionId: WORKSPACE_SESSION, isRunning: true, executionLocation: 'local' } });
      db.exec(insert('sessions', { id: WORKSPACE_SESSION, title: 'new', is_running: 1, updated_at: new Date().toISOString() }));
      db.exec(insert('workspaces', { id: 'w-new', session_id: WORKSPACE_SESSION, project_id: 'p1', name: 'new' }));
    }
    if (m.type === 'send_message') {
      const file = path.join(w.copilotHome, 'session-state', m.session_id, 'events.jsonl');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, JSON.stringify({ type: 'user.message', timestamp: new Date().toISOString(), data: { content: m.prompt, requestId: m.request_id } }) + '\n');
    }
    (stock(m) ?? []).forEach(conn.say);
  });
  const held = heldExchange(w.copilotHome);
  const exchange = (frames, opts) => held(frames, { ...opts, waitMs: Math.min(opts?.waitMs ?? 30000, 1200) });
  exchange.greeted = held.greeted; exchange.supportsBeforeSend = true;
  const d = { ...deps({ copilotHome: w.copilotHome, state: path.join(w.root, 'state') }), exchange, sendWaitMs: 3000 };
  const pickupId = `pickup-${'a1'.repeat(32)}`;
  const at = new Date().toISOString();
  const offer = {
    repo, number: 7, title: 'Synthetic job', updatedAt: at, seenAt: at, why: 'new issue',
    claimMarker: '<!-- ouro-drain-status -->\n<!-- ouro-pickup 00000000-0000-4000-8000-000000000007 claim -->',
    answerMarker: '<!-- ouro-drain-status -->\n<!-- ouro-pickup 00000000-0000-4000-8000-000000000007 answer -->',
    code: 'drains_pickup_unconfirmed', message: 'Please perform this synthetic job.',
    pickupId, ack: [process.execPath, launcher, 'ack', '--repo', repo, '--wake', pickupId, '--config', config, '--state', state],
  };
  const runner = { name: 'pickups', command: [process.execPath, launcher, 'poll', '--pickup-receipts', '--config', config, '--state', state], everySeconds: 300, delivery: 'immediate', pickups: {} };
  let savedOffer = false;
  const entry = () => ({ number: 7, updatedAt: at, offeredAt: at, status: 'unconfirmed', runnerSave: savedOffer ? 'saved' : 'pending' });
  const ok = value => ({ ok: true, stdout: JSON.stringify(value), error: null });
  const run = async argv => {
    if (argv[2] === 'ack') { savedOffer = true; return ok({ ok: true, changed: true, reason: 'saved' }); }
    const output = { at, wakes: [], pickups: savedOffer ? [] : [offer], pickupState: { [repo]: [entry()] }, status: [], errors: [], calls: 1 };
    if (argv.includes('--resume')) output.resumed = offer;
    return ok(output);
  };
  const passes = [];
  try {
    await held([{ type: 'get_session_queue', request_id: id(82), session_id: S }], { done: f => f.request_id === id(82), waitMs: 500 });
    for (let i = 0; i < 4; i++) {
      const out = await runWakeRunners(d.state, [runner], runnerDeps(d, Date.now() + i * 3600000, run));
      const p = out.pickups;
      passes.push({ lastPickupsDelivered: p.lastPickupsDelivered, lastError: p.lastError });
      show(`pickup pass ${i}`, passes.at(-1));
    }
    const writes = app.of('send_message').map(m => ({ to: m.session_id, correct: m.prompt.includes(offer.message) }));
    return { passes, connections: connections.size, listRequests: app.of('list_workspaces').length, created: app.of('create_session').length, writes };
  } finally { held.close(); db.close(); await app.close(); await w.close(); }
}

const name = process.env.PROBE_CASE;
const cases = { receipts, retirement, carry, carryRefusal, quota, wakes, wakeControls, pickups };
const old = { receipts: 'v0.22.132', retirement: 'v0.22.133', carry: 'v0.22.134', carryRefusal: 'v0.22.134', quota: 'v0.22.136', wakes: 'v0.22.137', wakeControls: 'v0.22.137', pickups: 'v0.22.137' };
for (const tag of process.env.ONLY_TAG ? [process.env.ONLY_TAG] : [old[name], process.env.SEE_NEW]) {
  const release = install(tag);
  const sha = spawnSync('git', ['-C', release.dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
  const v = spawnSync(release.command, ['--version'], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: path.join(release.dir, 'isolated-version-home') } });
  console.log(`RELEASE ${tag} SHA ${sha} VERSION ${v.stdout.trim()}`);
  assert.equal(v.status, 0);
  const result = await cases[name](release);
  console.log(`RESULT ${name} ${tag} ${JSON.stringify(result)}`);
}
