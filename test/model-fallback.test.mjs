import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { renderWatch, watchStatus } from '../src/health-watch.mjs';
import { watchDuties } from '../src/resident.mjs';
import { deps } from '../src/sessions.mjs';
import { startFakeApp } from './fake-app.mjs';

const fallback = 'gpt-6.3-astra';

async function fixture(t, reply = () => null) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'models-'));
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE sessions (id TEXT, model TEXT, reasoning_effort TEXT, context_tier TEXT, archived_at TEXT);
    CREATE TABLE workspaces (session_id TEXT, archived_at TEXT);
    INSERT INTO sessions VALUES ('old','retired','high','default',NULL), ('live','available','low',NULL,NULL),
      ('unset',NULL,NULL,NULL,NULL), ('archived','retired',NULL,NULL,'yesterday'), ('closed','retired',NULL,NULL,NULL);
    INSERT INTO workspaces VALUES ('closed','yesterday')`);
  const app = await startFakeApp(home, { reply(m) {
    const frame = reply(m, db) ?? (m.type === 'list_models'
      ? { type: 'models', models: [{ id: fallback }, { id: 'available' }] }
      : { type: m.type === 'ensure_session_warmup' ? 'session_runtime_bound' : 'session_model_result' });
    return [{ request_id: m.request_id, session_id: m.session_id, ...frame }];
  } });
  t.after(async () => { await app.close(); db.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const logs = [];
  const config = path.join(home, 'create.json');
  const makeDeps = () => ({ ...deps({ copilotHome: home, state: home }), createConfigFile: config, sql: async (q) => db.prepare(q).all() });
  const duty = watchDuties({ copilotHome: home, makeDeps, log: (line) => logs.push(line) }).find((x) => x.name === 'model fallback');
  return { run: () => duty.run(), app, logs, config, db, status: () => watchStatus(home, { signinCfg: { enabled: false } }) };
}

test('warm and move only absent models, retaining effort and tier and logging the confirmed move', async (t) => {
  const { run, app, logs } = await fixture(t);
  await run();
  assert.deepEqual(app.received.map(({ request_id, ...m }) => m), [
    { type: 'list_models' },
    { type: 'ensure_session_warmup', session_id: 'old' },
    { type: 'set_session_model', session_id: 'old', model: fallback, reasoning_effort: 'high', context_tier: 'default' },
  ]);
  assert.equal(app.connections, 1);
  assert.match(logs.join('\n'), /old.*retired.*gpt-6\.3-astra/);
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

test('empty, failed or malformed catalogues never authorize warmup', async (t) => {
  for (const frame of [{ models: [] }, { type: 'error', message: 'offline' }, { models: [fallback, {}] }, { models: [fallback], error: 'partial' }]) {
    const { run, app } = await fixture(t, () => ({ type: 'models', ...frame }));
    await run();
    assert.deepEqual(app.received.map((m) => m.type), ['list_models']);
  }
});

test('blocked or unavailable fallbacks report the affected session without warming it', async (t) => {
  const { run, app, config, status } = await fixture(t, () => ({ type: 'models', models: ['available', 'Auto', 'claude-sonnet-5'] }));
  for (const model_fallback of ['Auto', 'claude-sonnet-5', 'missing']) {
    fs.writeFileSync(config, JSON.stringify({ model_fallback }));
    await run();
    assert.equal(status().counts.broken, 1);
    assert.ok(renderWatch(status()).includes(model_fallback));
  }
  assert.ok(app.received.every((m) => m.type === 'list_models'));
});

test('a working model chosen during warmup is not overwritten', async (t) => {
  const { run, app } = await fixture(t, (m, db) => {
    if (m.type === 'ensure_session_warmup') db.exec("UPDATE sessions SET model='available' WHERE id='old'");
  });

  await run();
  assert.deepEqual(app.received.map((m) => m.type), ['list_models', 'ensure_session_warmup']);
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
