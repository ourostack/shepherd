import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { main } from '../src/cli.mjs';
import { deliveriesDir, judgeRemote, payloadDigest, wakeId } from '../src/remote-wakes.mjs';
import { watchDuties } from '../src/resident.mjs';
import { deps } from '../src/sessions.mjs';
import { readViaWatch, SERVE_CALL_MS, servePath, startReadServer } from '../src/serve.mjs';
import { startFakeApp } from './fake-app.mjs';
import { copilotReplies } from './fake-copilot.mjs';
import { writeHistory } from './fake-sidebar.mjs';

const id = 'a1000000-0000-4000-8000-000000000001';
const home = path.join(os.homedir(), '.copilot');
const marker = path.join(os.homedir(), '.config', 'shepherd', 'hold.json');
const hold = { what: 'Session histories', why: 'Keep the original records intact', who: 'Records team', link: 'https://example.org/records' };
const mark = (value = hold) => fs.writeFileSync(marker, JSON.stringify(value));

async function run(args, stdin = '') {
  let stdout = '', stderr = '';
  const exit = await main(args, {
    stdin: Readable.from([stdin]),
    stdout: { write(s) { stdout += s; } },
    stderr: { write(s) { stderr += s; } },
  });
  return { exit, stdout, stderr, result: args.includes('--json') ? JSON.parse(stdout) : undefined };
}

// Count attempts, even when a reader catches the error or returns no messages.
function observeOpens(t) {
  const opens = [];
  for (const [object, names] of [[fs, ['openSync', 'open', 'readFileSync', 'readFile', 'createReadStream']], [fs.promises, ['open', 'readFile']]]) {
    for (const name of names) {
      const original = object[name];
      t.mock.method(object, name, function (file, ...args) {
        if (String(file).includes('/session-state/')) opens.push([name, path.basename(String(file))]);
        return original.call(this, file, ...args);
      });
    }
  }
  return opens;
}

async function fixture(t, reply) {
  process.env.SHEPHERD_HOME = os.homedir();
  t.after(() => { delete process.env.SHEPHERD_HOME; });
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  mark();
  t.after(() => fs.rmSync(marker, { force: true }));
  const workspaces = [{ id: 'workspace', name: 'Review', branch: 'topic', session: { sessionId: id, isRunning: true, executionLocation: 'local' } }];
  const base = copilotReplies({ workspaces, chats: [{ id: 'chat-one', title: 'Notes', isRunning: false }] });
  const file = writeHistory(home, id, [
    { type: 'user.message', data: { content: 'Private text' } },
    { type: 'tool.execution_start', data: { toolName: 'bash', toolCallId: 'call_1', arguments: { command: `shepherd send ${id} --message Brief --why handoff --read-history` } } },
  ], Date.now());
  let queue = [];
  const app = await startFakeApp(home, { reply(m) {
    if (m.type === 'get_session_queue') return [{ type: 'session_queue', session_id: id, request_id: m.request_id, data: { items: queue } }];
    if (m.type === 'send_message') {
      if (m.delivery_mode === 'enqueue') {
        queue = [{ kind: 'message', request_id: m.request_id, text: m.prompt }];
        return [{ type: 'session_message_queued', session_id: id, request_id: m.request_id, message_id: 'queued' }];
      }
      for (const [type, data] of [['user.message', { content: m.prompt, requestId: m.request_id }], ['assistant.message', { content: 'Reply' }], ['assistant.turn_end', {}]]) {
        fs.appendFileSync(file, `${JSON.stringify({ type, data, timestamp: new Date().toISOString() })}\n`);
      }
    }
    return reply?.(m) ?? base(m);
  } });
  t.after(() => app.close());
  return { app, opens: observeOpens(t), sends: () => app.received.filter((m) => m.type === 'send_message'), emptyQueue: () => { queue = []; } };
}

function warning(r) {
  assert.equal(r.stdout.trim().split('\n').length, 1);
  const h = r.result.history_hold;
  assert.equal(h.reason, hold.why);
  assert.equal(h.what, hold.what);
  assert.equal(h.who, hold.who);
  assert.equal(h.link, hold.link);
  assert.match(h.alternative, /^shepherd sessions\b/);
  assert.match(h.read_anyway, / --read-history\b/);
  assert.ok(h.omitted);
  return h;
}

// These fixtures use only plain shell words. Replay the printed argument list, not a hand-built equivalent.
const replay = (line, stdin) => run(line.split(' ').slice(1), stdin);

test('the printed command preserves false overrides of JSON, including a request not to cancel', async (t) => {
  const { opens, app, sends } = await fixture(t);
  const input = JSON.stringify({ session_id: id, clear: true });
  const list = await run(['automation', '--input', '-', '--clear=false', '--json'], input);
  const request = JSON.stringify({ session_id: id, as_user: true, message: 'Brief', wait: true });
  const send = await run(['send', '--input', '-', '--as-user=false', '--wait=false', '--json'], request);
  assert.deepEqual(opens, []);
  const direct = await replay(warning(send).send_without_history, request);
  assert.equal(direct.result.delivery_state, 'accepted');
  assert.match(sends()[0].prompt, /^\[From an unknown agent/);
  const listed = await replay(warning(list).read_anyway, input);
  assert.equal(listed.result.automations[0].id, 'auto-1');
  assert.ok(!app.received.some((m) => m.type === 'cancel_session_automation'));
});

test('an incomplete or malformed sidebar is never a confirmed empty list, absent source or unique session', async (t) => {
  let frame;
  const { opens } = await fixture(t, (m) => {
    if (m.type === 'list_workspaces') return [{ type: 'workspace_list', ...frame }];
    if (m.type === 'list_general_chat_sessions') return [{ type: 'general_chat_sessions_list', sessions: [] }];
  });
  for (frame of [{ workspaces: [], partial: true }, { workspaces: [], error: 'unavailable' }, { workspaces: [null] }, { workspaces: [{}] }, { workspaces: [], nextCursor: 'more' }]) {
    const list = await run(['sessions', '--json']);
    warning(list);
    assert.equal(list.exit, 1);
    assert.equal(list.result.summary, undefined);
    assert.equal(list.result.sessions, undefined);
    assert.match(list.result.error, /incomplete/i);
  }
  frame = { workspaces: [{ id: 'workspace', session: { sessionId: id, isRunning: true } }], has_more: true };
  for (const args of [['session', id.slice(0, 8)], ['messages', 'missing-id', '--sent', 'call_1']]) {
    const partial = await run([...args, '--json']);
    warning(partial);
    assert.equal(partial.exit, 1);
    assert.match(partial.result.error, /incomplete/i);
    assert.equal(partial.result.id, undefined);
    assert.doesNotMatch(partial.stdout, /did not list this exact ID/);
  }
  frame = { workspaces: [] };
  const empty = await run(['sessions', '--json']);
  assert.equal(empty.exit, 0);
  assert.deepEqual(empty.result.summary, { total: 0, running: 0 });
  assert.deepEqual(opens, []);
});

test('a marked sidebar reports app flags, not inferred activity or handoffs', async (t) => {
  const { opens } = await fixture(t);
  const list = await run(['sessions', '--json']);
  assert.equal(list.exit, 0, list.stderr);
  assert.deepEqual(list.result.summary, { total: 2, running: 1 });
  assert.deepEqual(list.result.sessions.map((s) => [s.name, s.is_running]), [['Review', true], ['Notes', false]]);
  assert.equal(list.result.sessions[0].branch, 'topic');
  assert.match(warning(list).omitted, /activity/i);
  const one = await run(['session', id.slice(0, 8), '--json']);
  assert.equal(one.result.id, id);
  for (const key of ['activity', 'awaiting_permission', 'awaiting_user_input', 'coordinator_session_id']) assert.ok(!(key in one.result));
  const filtered = await run(['sessions', '--state', 'idle', '--json']);
  assert.match(warning(filtered).omitted, /--state/);
  assert.equal(filtered.exit, 1);
  const text = await run(['sessions']);
  assert.match(text.stdout, /Review.*running/);
  assert.match(text.stdout, /Notes.*not running/);
  assert.ok(text.stdout.includes(hold.why) && text.stdout.includes(hold.link));
  t.diagnostic(text.stdout);
  assert.deepEqual(opens, []);
  const normal = await replay(warning(one).read_anyway);
  assert.equal(normal.result.activity.status, 'busy');
  assert.ok(opens.length);
  fs.unlinkSync(marker);
  const ordinary = await run(['sessions', '--json']);
  assert.equal(ordinary.result.sessions[0].activity.status, 'busy');
  assert.equal(ordinary.result.history_hold, undefined);
});

test('only an intact shared declaration that explicitly allows reading restores the normal CLI', async (t) => {
  const { opens } = await fixture(t);
  const args = ['messages', id, '--json'];
  for (const value of [{ ...hold, reading: true }, { ...hold, reading: 'Allowed' }, { ...hold, who: '', reading: 'allowed' }, { what: 'Logs', why: 'Evidence', who: 'Owner' }]) {
    mark(value);
    const r = await run(args);
    assert.equal(r.result.history_hold.reason, value.why);
    assert.equal(r.result.coverage, 'omitted');
  }
  assert.deepEqual(opens, []);
  mark({ ...hold, reading: 'allowed' });
  const allowed = await run(args);
  assert.equal(allowed.result.history_hold, undefined);
  assert.equal(allowed.result.messages[0].text, 'Private text');
  assert.ok(opens.length);
  mark();
  opens.length = 0;
  warning(await run(args));
  assert.deepEqual(opens, []);
});

test('status reads only the local database while marked', { skip: !fs.existsSync('/usr/bin/sqlite3') && !process.env.CI }, async (t) => {
  const { opens } = await fixture(t);
  const file = path.join(home, 'data.db');
  t.after(() => fs.rmSync(file, { force: true }));
  execFileSync('/usr/bin/sqlite3', [file], { input: `
    CREATE TABLE sessions (id TEXT, title TEXT, mode TEXT, is_running INTEGER, was_interrupted INTEGER, execution_location TEXT, archived_at TEXT);
    CREATE TABLE workspaces (id TEXT, session_id TEXT, archived_at TEXT);
    INSERT INTO sessions VALUES ('${id}', 'Review', 'interactive', 1, 0, 'local', NULL), ('elsewhere', 'Remote', NULL, 0, 0, 'remote', NULL);
  ` });
  const status = await run(['status', '--json']);
  assert.deepEqual(status.result.sessions, [{ id, title: 'Review', mode: 'interactive', running: true }]);
  assert.match(warning(status).omitted, /size/);
  assert.deepEqual(opens, []);
  assert.equal((await replay(warning(status).read_anyway)).result.sessions[0].state, 'busy');
  assert.ok(opens.length);
});

test('messages, source evidence and enqueue checks never infer receipt from a skipped history', async (t) => {
  const { opens, sends, emptyQueue } = await fixture(t);
  const sent = await run(['send', id, '--message', 'Brief', '--delivery', 'enqueue', '--read-history', '--json']);
  assert.equal(sent.result.receipt_state, 'queued');
  opens.length = 0;
  for (const flags of [['--count', '3'], ['--sent', 'call_1'], ['--request-id', sent.result.request_id]]) {
    const args = ['messages', id, ...flags, '--json'];
    const r = await run(args);
    const h = warning(r);
    assert.deepEqual(opens, []);
    assert.doesNotMatch(r.stdout, /Private text|"messages":|"history_activity":/);
    if (flags[0] === '--sent') {
      assert.equal(r.result.evidence, 'unverifiable');
      assert.equal(r.result.name, 'Review');
    }
    if (flags[0] === '--request-id') {
      assert.equal(r.result.delivery_state, 'accepted');
      assert.equal(r.result.receipt_state, 'queued');
    }
    const allowed = await replay(h.read_anyway);
    assert.equal(allowed.exit, 0, allowed.stderr);
    assert.ok(opens.length);
    if (flags[0] === '--sent') assert.equal(allowed.result.evidence, 'recorded_intent');
    if (flags[0] === '--count') assert.equal(allowed.result.messages[0].text, 'Private text');
    fs.unlinkSync(marker);
    const ordinary = await run(args);
    assert.equal(ordinary.exit, 0, ordinary.stderr);
    assert.equal(ordinary.result.history_hold, undefined);
    assert.deepEqual(ordinary.result.messages ?? ordinary.result.evidence ?? ordinary.result.receipt_state,
      allowed.result.messages ?? allowed.result.evidence ?? allowed.result.receipt_state);
    mark();
    opens.length = 0;
  }
  const plain = await run(['messages', id]);
  assert.match(plain.stdout, /messages omitted/i);
  assert.ok(plain.stdout.includes(`shepherd messages ${id} --read-history`));
  emptyQueue();
  const missing = await run(['messages', id, '--request-id', sent.result.request_id, '--json']);
  assert.equal(missing.result.receipt_state, 'unavailable');
  assert.equal(missing.result.delivery_state, 'accepted');
  assert.deepEqual(opens, []);
  assert.equal(sends().length, 1);
  t.diagnostic(plain.stdout);
});

test('send choices precede dispatch, including an enqueue, a wait and an input object', async (t) => {
  const { opens, sends } = await fixture(t);
  const args = ['send', id, '--message', 'Brief', '--why', 'handoff', '--json'];
  const choices = [];
  for (const flags of [[], ['--delivery', 'enqueue', '--idempotency-key', 'original'], ['--wait', '--timeout', '2s'], ['--via', 'example.invalid']]) {
    const r = await run([...args, ...flags]);
    assert.equal(r.result.delivery_state, 'not_sent');
    assert.equal(r.exit, 1);
    choices.push(warning(r));
  }
  const stdin = await run(['send', '--input', '-', '--json'], JSON.stringify({ session_id: id, message: 'Private payload', wait: true }));
  assert.doesNotMatch(stdin.stdout, /Private payload/);
  assert.match(warning(stdin).read_anyway, /--input -/);
  assert.deepEqual(opens, []);
  assert.equal(sends().length, 0);
  const direct = await replay(choices[1].send_without_history);
  assert.equal(direct.result.delivery_state, 'accepted');
  assert.equal(direct.result.receipt_state, 'unavailable');
  assert.match(direct.result.receipt_note, /not checked/i);
  assert.equal(sends()[0].delivery_mode, 'enqueue');
  assert.equal((await replay(choices[1].send_without_history)).result.reused, true);
  assert.equal(sends().length, 1);
  const idle = await run(['send', 'chat-one', '--message', 'Brief', '--json']);
  assert.equal(warning(idle).send_without_history, undefined);
  const rejected = await run(['send', 'chat-one', '--message', 'Brief', '--without-history', '--json']);
  assert.equal(rejected.result.delivery_state, 'not_sent');
  assert.deepEqual(opens, []);
  const waited = await replay(choices[2].read_anyway);
  assert.equal(waited.result.reply.text, 'Reply');
  assert.ok(opens.length);
  assert.equal(sends().length, 2);
  fs.unlinkSync(marker);
  assert.equal((await run(args)).result.delivery_state, 'accepted');
  assert.equal(sends().length, 3);
});

test('a running resident, an unavailable sidebar and an invalid marker cannot turn a warning into a history read', async (t) => {
  const other = path.join(os.homedir(), 'offline');
  writeHistory(other, id, [{ type: 'user.message', data: { content: 'Offline' } }]);
  const { opens } = await fixture(t);
  fs.unlinkSync(marker);
  const server = await startReadServer(deps({ copilotHome: home }));
  t.after(() => server.close());
  const logs = [];
  const watch = watchDuties({ copilotHome: home, log: (line) => logs.push(line) });
  mark();
  await watch.find((duty) => duty.name === 'size watch').run();
  assert.ok(logs[0].includes(hold.why) && logs[0].includes('--read-history'));
  await assert.rejects(readViaWatch(home, 'messages', { session_id: id }), { code: 'history-hold' });
  warning(await run(['messages', id, '--json']));
  const r = await run(['messages', id, '--copilot-home', other, '--json']);
  assert.ok(warning(r).alternative.includes(other));
  fs.writeFileSync(marker, '{');
  assert.match((await run(['messages', id])).stdout, /hold\.json/);
  assert.deepEqual(opens, []);
  const allowed = await replay(warning(r).read_anyway);
  assert.equal(allowed.result.messages[0].text, 'Offline');
  assert.ok(opens.length);
});

test('a hold set while waiting for the resident survives a lost response before any local fallback', async (t) => {
  const { opens } = await fixture(t);
  let expire = false;
  const server = net.createServer((conn) => conn.once('data', () => {
    mark();
    if (expire) t.mock.timers.tick(SERVE_CALL_MS);
    else conn.end();
  }));
  await new Promise((resolve, reject) => server.once('error', reject).listen(servePath(home), resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  for (const args of [['messages', id], ['messages', id.slice(0, 8)], ['session', id], ['sessions']]) {
    fs.unlinkSync(marker);
    const result = await run([...args, '--json']);
    warning(result);
    assert.doesNotMatch(result.stdout, /Private text|"activity":/);
    assert.deepEqual(opens, []);
  }
  fs.unlinkSync(marker);
  expire = true;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const expired = await run(['messages', id, '--json']);
    warning(expired);
    assert.equal(expired.result.coverage, 'omitted');
    assert.deepEqual(opens, []);
  } finally { t.mock.timers.reset(); }
});

test('a held wake gives the exact wire identity without inferring arrival or reading history', async (t) => {
  const { opens, app } = await fixture(t);
  const message = 'Synthetic wake';
  const occurrence = 'example-1';
  const digest = payloadDigest(message);
  const record = { session: id, occurrence, digest, wakeId: wakeId(occurrence, id, digest), host: 'far' };
  const stdin = JSON.stringify({ session_id: id, occurrence, payload_digest: digest, wake_id: record.wakeId, message, delivery_mode: 'enqueue' });
  for (const check of [true, false]) {
    const result = await run(['deliver-wake', '--input', '-', '--json', ...(check ? ['--check'] : [])], stdin);
    const choice = warning(result);
    assert.equal(choice.read_anyway.includes('--check'), check);
    assert.doesNotMatch(result.stdout, /Synthetic wake/);
    const verdict = judgeRemote({ code: result.exit, stdout: result.stdout }, record, { check });
    assert.equal(verdict.state, check ? 'uncertain' : 'refused');
    assert.match(verdict.reason, /history hold/i);
    assert.equal(verdict.dispatched, false);
  }
  const directory = deliveriesDir(deps({ copilotHome: home }).state);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, `${record.wakeId}.json`), '{"phase":"dispatching","note":"private journal"}');
  const previous = await run(['deliver-wake', '--input', '-', '--json'], stdin);
  const earlier = judgeRemote({ code: previous.exit, stdout: previous.stdout }, record);
  assert.equal(earlier.state, 'uncertain');
  assert.equal(earlier.dispatched, true);
  assert.doesNotMatch(previous.stdout, /private journal/);
  assert.deepEqual(opens, []);
  assert.deepEqual(app.received, []);
});

test('a schedule preview stays a preview, and place still answers without reading cloud starts', async (t) => {
  const { opens, app } = await fixture(t);
  const preview = await run(['archive', id, '--leave-schedules', 'previous', '--dry-run', '--json']);
  const choice = warning(preview).read_anyway;
  assert.match(choice, /--dry-run\b/);
  const place = await run(['place', '--repo', 'example/project', '--json']);
  assert.equal(place.result.place, 'cloud');
  assert.ok(place.result.cloud.unread);
  assert.match(warning(place).read_anyway, /--repo example\/project/);
  assert.deepEqual(opens, []);
  assert.deepEqual(app.received, []);
  const full = await replay(choice);
  assert.equal(full.result.state, 'planned');
  assert.ok(opens.length);
  assert.ok(app.received.every((m) => m.type.startsWith('list_')));
  opens.length = 0;
  const checked = await replay(warning(place).read_anyway);
  assert.equal(checked.result.cloud.unread, undefined);
  assert.ok(opens.length);
});

test('other history readers explain what did not run; unrelated status and previews still work', async (t) => {
  const { opens, app } = await fixture(t);
  for (const args of [
    ['watch'], ['watch', id], ['stuck'], ['quota', 'plan'], ['spend'], ['place', 'report'], ['restore-history', id],
    ['retire', 'plan'], ['retire', 'apply'], ['retire', 'supersede', id, '--to', 'chat-one', '--why', 'transfer'], ['recover', 'release'], ['recover', 'plan'], ['recover', 'apply'],
    ['wakes', 'poll'], ['deliver-wake', '--check', '--input', '{}'], ['answer', id, '--answer', 'yes'], ['plan', id, '--approved', 'false'], ['archive', id],
    ['automation', id], ['open', id], ['create', '--prompt', 'Brief'],
  ]) {
    const result = await run([...args, '--json']);
    assert.equal(result.exit, 1, args.join(' '));
    assert.ok(warning(result).read_anyway.startsWith(`shepherd ${args[0]} `));
  }
  assert.equal((await run(['watch', '--status', '--json'])).exit, 0);
  assert.equal((await run(['send', id, '--message', 'Brief', '--dry-run', '--json'])).result.state, 'planned');
  assert.deepEqual(opens, []);
  assert.deepEqual(app.received, []);
});
