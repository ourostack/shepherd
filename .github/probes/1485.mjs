import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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

async function receipts(r) {
  const { deps } = await load(r, 'sessions.mjs');
  const { startReadServer, servePath } = await load(r, 'serve.mjs');
  const { copilotReplies } = await import(pathToFileURL(path.join(r.dir, 'test', 'fake-copilot.mjs')));
  const receipt = id(77);
  const source = 'probe-source';
  const sourceEvents = [['tool.execution_start', {
    toolCallId: source, toolName: 'bash',
    arguments: { command: `shepherd send ${id(6)} --message "Synthetic request" --why "Disposable verification" --json` },
  }, new Date().toISOString()]];
  let queue = [];
  const stock = copilotReplies({ chats: [chat(S)] });
  const reply = m => m.type === 'get_session_queue'
    ? [{ type: 'session_queue', request_id: m.request_id, session_id: S, data: { items: queue } }]
    : stock(m);
  const w = await world(r, { label: 'receipts', sql, app: { reply }, env: { SHEPHERD_NO_SERVE: '' } });
  let resident;
  const lookup = (kind, more = {}) => w.run(['messages', S, kind, kind === '--request-id' ? receipt : source, '--json'], more);
  try {
    w.history(S, [...settled, ...sourceEvents]);
    resident = await startReadServer(deps({ copilotHome: w.copilotHome, state: path.join(w.root, 'state') }));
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
    await resident.close(); resident = null;
    const directBefore = w.fake.connections;
    for (const kind of ['--sent', '--request-id']) assert.equal((await lookup(kind)).status, 0);
    const absent = w.fake.connections - directBefore;
    const disabledBefore = w.fake.connections;
    for (const kind of ['--sent', '--request-id']) assert.equal((await lookup(kind, { env: { SHEPHERD_NO_SERVE: '1' } })).status, 0);
    const disabled = w.fake.connections - disabledBefore;
    const sock = servePath(w.copilotHome);
    const older = net.createServer(c => {
      c.once('data', () => c.end(`${JSON.stringify({ ok: true, result: { receipt_state: 'received' } })}\n`));
    });
    await new Promise((resolve, reject) => { older.once('error', reject); older.listen(sock, resolve); });
    const olderBefore = w.fake.connections;
    try { assert.equal((await lookup('--request-id')).status, 0); }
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

async function carry(r) {
  const { runCases } = await saved('cases/c-wake.mjs');
  const { pretendApp, stock } = await saved('cases/c-lib.mjs');
  const refusal = async () => {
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
        return conn.say({ type: 'error', request_id: m.request_id, message: 'synthetic explicit refusal' });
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
  };
  const [delivery, refused] = await Promise.all([
    runCases(r, [
      { name: 'hangup then delivery at 330 seconds', stuck: true, keeps: true, want: 1, forMs: 780000, load: 330, dropAt: 5 },
      { name: 'unknown then delivery at 330 seconds', stuck: true, keeps: true, want: 1, forMs: 780000, load: 330, unknownAt: 5 },
      { name: 'hangup then delivery at 100 seconds', stuck: true, keeps: true, want: 1, forMs: 780000, load: 100, dropAt: 5 },
      { name: 'lost first message is retried', stuck: true, keeps: true, want: 1, forMs: 780000, load: 2, dropAt: 5, loseFirst: true },
    ]),
    refusal(),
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
    const cli = await w.run(['quota']);
    ran('quota while unsupported', cli);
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
  const w = await world(r, { label: 'wakes', sql, app: false });
  const stock = copilotReplies({ chats: [chat(S, { name: 'Synthetic lane', mode: 'autopilot' })] });
  const seen = new WeakMap();
  const app = await pretendApp(w.copilotHome, (m, conn) => {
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
    return { passes: result, listRequests: app.of('list_workspaces').length, delivered, afterInterrupted: after };
  } finally { held.close(); await app.close(); await w.close(); }
}

const name = process.env.PROBE_CASE;
const cases = { receipts, retirement, carry, quota, wakes };
const old = { receipts: 'v0.22.132', retirement: 'v0.22.133', carry: 'v0.22.134', quota: 'v0.22.136', wakes: 'v0.22.137' };
for (const tag of process.env.ONLY_TAG ? [process.env.ONLY_TAG] : [old[name], process.env.SEE_NEW]) {
  const release = install(tag);
  const sha = spawnSync('git', ['-C', release.dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
  const v = spawnSync(release.command, ['--version'], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: path.join(release.dir, 'isolated-version-home') } });
  console.log(`RELEASE ${tag} SHA ${sha} VERSION ${v.stdout.trim()}`);
  assert.equal(v.status, 0);
  const result = await cases[name](release);
  console.log(`RESULT ${name} ${tag} ${JSON.stringify(result)}`);
}
