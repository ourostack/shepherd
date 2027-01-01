import './setup.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { renderWatch, watchStatus } from '../src/health-watch.mjs';
import { watchDeps, watchDuties } from '../src/resident.mjs';
import { deps } from '../src/sessions.mjs';
import { sendTo } from '../src/socket.mjs';
import { deliver } from '../src/operate.mjs';
import { recoverModels } from '../src/model-fallback.mjs';
import { wakeSender } from '../src/wakes.mjs';
import { startFakeApp } from './fake-app.mjs';

const fallback = 'gpt-6.3-astra';

// reply(m, db) answers a request with a frame, null for the default, or false to stay silent. waitMs shortens every wait.
async function fixture(t, reply = () => null, { waitMs } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'models-'));
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE sessions (id TEXT, model TEXT, reasoning_effort TEXT, context_tier TEXT, archived_at TEXT);
    CREATE TABLE workspaces (session_id TEXT, archived_at TEXT);
    INSERT INTO sessions VALUES ('old','retired','high','default',NULL), ('live','available','low',NULL,NULL),
      ('unset',NULL,NULL,NULL,NULL), ('archived','retired',NULL,NULL,'yesterday'), ('closed','retired',NULL,NULL,NULL);
    INSERT INTO workspaces VALUES ('closed','yesterday')`);
  const app = await startFakeApp(home, { reply(m) {
    const own = reply(m, db);
    if (own === false) return [];
    const frame = own ?? {
      list_models: { type: 'models', models: [{ id: fallback }, { id: 'available' }] },
      probe_session_liveness: { type: 'session_liveness_result', status: 'responsive', is_running: false },
      set_session_model: { type: 'session_model_result', model: m.model },
      send_message: { type: 'session_message_sent' },
      list_workspaces: { type: 'workspace_list', workspaces: [] },
      list_general_chat_sessions: { type: 'general_chat_sessions_list', sessions: [] },
    }[m.type] ?? { type: 'error', message: `unexpected ${m.type}` };
    return [{ request_id: m.request_id, session_id: m.session_id, ...frame }];
  } });
  t.after(async () => { await app.close(); db.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const logs = [];
  const config = path.join(home, 'create.json');
  const base = deps({ copilotHome: home, state: home });
  const exchange = waitMs ? (msgs, o) => base.exchange(msgs, { ...o, waitMs }) : base.exchange;
  const makeDeps = (d = { ...base, exchange }) => ({ ...d, log: (line) => logs.push(line), createConfigFile: config, sql: async (q) => db.prepare(q).all() });
  const duties = watchDuties({ copilotHome: home, makeDeps: () => makeDeps(watchDeps({ copilotHome: home, state: home })), log: (line) => logs.push(line) });
  t.after(() => duties.close());
  const duty = duties.find((x) => x.name === 'model fallback');
  return { run: () => duty.run(), d: makeDeps(), app, logs, config, db, status: () => watchStatus(home, { signinCfg: { enabled: false } }) };
}

test('probe and move only loaded sessions on absent models, retaining effort and tier', async (t) => {
  const { run, app, logs } = await fixture(t);
  await run();
  assert.deepEqual(app.received.map(({ request_id, ...m }) => m), [
    { type: 'list_models' },
    { type: 'probe_session_liveness', session_id: 'old' },
    { type: 'set_session_model', session_id: 'old', model: fallback, reasoning_effort: 'high', context_tier: 'default' },
  ]);
  assert.equal(app.connections, 1);
  assert.match(logs.join('\n'), /old.*retired.*gpt-6\.3-astra/);
});

test('only responsive runtimes are switched, including those mid-turn', async (t) => {
  const { run, app, db, status } = await fixture(t, (m) => m.type === 'probe_session_liveness'
    ? { type: 'session_liveness_result', status: m.session_id === 'old' ? 'responsive' : 'unknown', is_running: true } : null);
  db.exec("INSERT INTO sessions VALUES ('other','retired',NULL,NULL,NULL)");
  await run();
  assert.deepEqual(app.received.filter((m) => m.type === 'set_session_model').map((m) => m.session_id), ['old']);
  assert.equal(status().counts.broken, 1);
});

test('only a window rejection retries with long context, using the configured fallback', async (t) => {
  const { run, app, config } = await fixture(t, (m) => m.type === 'set_session_model' && m.context_tier === 'default'
    ? { type: 'session_model_change_rejected', warning: 'Conversation exceeds the context window' } : null);
  fs.writeFileSync(config, JSON.stringify({ model_fallback: 'available', reasoning_effort: 'low' }));
  await run();
  assert.deepEqual(app.received.slice(2).map((m) => [m.model, m.reasoning_effort, m.context_tier]),
    [['available', 'high', 'default'], ['available', 'high', 'long_context']]);
});

test('remote error is broken without a resume roster, does not block later moves and clears on recovery', async (t) => {
  const { run, app, db, status } = await fixture(t, (m) => m.session_id === 'old' ? { type: 'error', message: 'session is not local' } : null);
  db.exec("INSERT INTO sessions VALUES ('next','retired',NULL,'long_context',NULL)");
  await run();
  assert.equal(status().counts.broken, 1);
  assert.match(renderWatch(status()), /old.*not local/);
  assert.equal(app.received.at(-1).session_id, 'next');
  assert.equal(app.received.at(-1).context_tier, 'long_context');
  db.exec("UPDATE sessions SET model = 'available'");
  await run();
  assert.equal(status().counts?.broken ?? 0, 0);
});

test('empty, failed or malformed catalogues never authorize a switch', async (t) => {
  for (const frame of [{ models: [] }, { type: 'error', message: 'offline' }, { models: [fallback, {}] }, { models: [fallback], error: 'partial' }]) {
    const { run, app } = await fixture(t, () => ({ type: 'models', ...frame }));
    await run();
    assert.deepEqual(app.received.map((m) => m.type), ['list_models']);
  }
});

test('an unloaded session is deferred, not broken, until a real send', async (t) => {
  const { run, status, app, d } = await fixture(t, (m) => m.type === 'probe_session_liveness'
    ? { type: 'session_liveness_result', status: 'idle_without_runtime' } : null);
  await run();
  assert.equal(status().counts.broken, 0);
  assert.match(renderWatch(status()), /1 deferred/);
  assert.deepEqual(app.received.map((m) => m.type), ['list_models', 'probe_session_liveness']);
  assert.equal((await wakeSender(d)('old', 'wake', 'immediate')).ok, true);
  assert.deepEqual(app.received.slice(2).filter((m) => !['list_workspaces', 'list_general_chat_sessions'].includes(m.type)).map((m) => m.type),
    ['list_models', 'set_session_model', 'send_message']);
});

test('a probe or a model change the app does not answer in time is deferred, not broken; a refusal stays broken', async (t) => {
  for (const silent of ['probe_session_liveness', 'set_session_model']) {
    const { d, logs, status, db } = await fixture(t, (m) => {
      if (m.type === silent && m.session_id === 'old') return false;
      return m.session_id === 'gone' ? { type: 'error', message: 'session is not local' } : null;
    }, { waitMs: 200 });
    db.exec("INSERT INTO sessions VALUES ('gone','retired',NULL,NULL,NULL)");
    await recoverModels(d, (line) => logs.push(line), false);
    const s = status();
    assert.deepEqual(s.models.deferred, ['old'], silent);
    assert.deepEqual(s.models.unanswered, ['old']);
    assert.deepEqual(s.models.failures.map((f) => f.id), ['gone']);
    assert.equal(s.counts.broken, 1);
    const text = renderWatch(s);
    assert.match(text, /model fallback: 1 deferred, not broken \(1 no answer from the app\)/);
    assert.match(text, /model fallback: 1 BROKEN\n {2}gone .*not local/);
  }
});

test('an unavailable runtime is deferred until it responds on a later pass', async (t) => {
  let runtime = 'unavailable';
  const { run, status, app } = await fixture(t, (m) => m.type === 'probe_session_liveness'
    ? { type: 'session_liveness_result', status: runtime } : null);
  await run();
  assert.equal(status().counts.broken, 0);
  assert.deepEqual(status().models.deferred, ['old']);
  assert.match(renderWatch(status()), /1 deferred.*unavailable/);
  assert.deepEqual(app.received.map((m) => m.type), ['list_models', 'probe_session_liveness']);

  runtime = 'responsive';
  await run();
  assert.equal(app.received.at(-1).type, 'set_session_model');
  assert.doesNotMatch(renderWatch(status()), /deferred|BROKEN/);
});

test('old or missing model echoes never count as a move or authorize delivery', async (t) => {
  for (const model of ['retired', undefined]) {
    const { run, status, app, logs, d } = await fixture(t, (m) => m.type === 'set_session_model'
      ? { type: 'session_model_result', model } : null);
    await run();
    assert.equal(status().counts.broken, 1);
    assert.doesNotMatch(logs.join('\n'), /moved from/);
    assert.equal((await sendTo(d, 'old', 'wake', 1000)).ok, false);
    assert.equal((await deliver(d, 'old', 'work', 'immediate')).delivery_state, 'not_sent');
    assert.ok(!app.received.some((m) => m.type === 'send_message'));
  }
});

test('direct delivery verifies a retired model switch and leaves a supported model alone', async (t) => {
  const { d, app } = await fixture(t);
  for (const id of ['old', 'live']) assert.equal((await deliver(d, id, 'work', 'immediate')).ok, true);
  assert.deepEqual(app.received.map((m) => m.type), ['list_models', 'set_session_model', 'send_message', 'list_models', 'send_message']);
});

test('blocked or unavailable fallbacks report the affected session without warming it', async (t) => {
  const { run, app, config, status } = await fixture(t, (m) => m.type === 'list_models'
    ? { type: 'models', models: ['available', 'Auto', 'claude-sonnet-5'] } : null);
  for (const model_fallback of ['Auto', 'claude-sonnet-5', 'missing']) {
    fs.writeFileSync(config, JSON.stringify({ model_fallback }));
    await run();
    assert.equal(status().counts.broken, 1);
    assert.ok(renderWatch(status()).includes(model_fallback));
  }
  assert.ok(!app.received.some((m) => m.type === 'set_session_model'));
});

test('a working model chosen during the probe is not overwritten', async (t) => {
  const { run, app } = await fixture(t, (m, db) => {
    if (m.type === 'probe_session_liveness') db.exec("UPDATE sessions SET model='available' WHERE id='old'");
  });

  await run();
  assert.deepEqual(app.received.map((m) => m.type), ['list_models', 'probe_session_liveness']);
});

test('an unrelated rejection is not retried or counted twice with a broken resume', async (t) => {
  const { run, app, config, status } = await fixture(t, (m) => m.type === 'set_session_model'
    ? { type: 'session_model_change_rejected', warning: 'permission denied' } : null);
  fs.writeFileSync(path.join(path.dirname(config), 'health-watch.json'), JSON.stringify({
    roster: { sessions: { old: { status: 'broken' } }, since: Date.now(), until: new Date().toISOString() },
  }));
  await run();
  assert.equal(app.received.length, 3);
  assert.equal(status().counts.broken, 1);
  assert.match(renderWatch(status()), /permission denied/);
});
