// A message to a session goes out as a peer message from Ouroboros' own chat, formatted so a `~` never strikes text through.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { deps } from '../src/index.mjs';
import { send, deliver, create, RELAYED_LABEL } from '../src/operate.mjs';
import { relayOutcome, relayArgs, relayRequest, sendAsPeer } from '../src/peer.mjs';
import { MAX_HISTORY_BYTES } from '../src/sessions.mjs';
import { archive } from '../src/socket.mjs';
import { watchRetire } from '../src/retire.mjs';
import { formatForApp } from '../src/format.mjs';
import { startFakeApp } from './fake-app.mjs';
import { CHAT_SESSION, copilotReplies } from './fake-copilot.mjs';
import { historyFile } from '../src/index.mjs';

const TARGET = 'a1000000-0000-4000-8000-000000000001';
const target = { id: TARGET, name: 'Target', isRunning: false, updatedAt: new Date().toISOString() };

// The pretend app, with Ouroboros' chat listed and its agent making (relay: 'ok'), failing or altering the send_session_message call.
async function withRelay(relay, fn, sendReply = null, { workspaces = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-peer-'));
  const home = path.join(root, 'app');
  const chats = [{ id: CHAT_SESSION, title: 'Ouroboros', updatedAt: new Date().toISOString() }];
  const base = copilotReplies({ chats, workspaces: [{ id: 'w1', name: 'Target', workspaceType: 'worktree', session: { sessionId: TARGET, isRunning: false, updatedAt: target.updatedAt, executionLocation: 'local' } }, ...workspaces] });
  const append = (event) => {
    const file = historyFile(home, CHAT_SESSION);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify({ ...event, timestamp: new Date().toISOString() })}\n`);
  };
  const app = await startFakeApp(home, {
    reply: (m) => {
      if (m.type === 'send_message' && m.session_id === CHAT_SESSION && relay) {
        if (sendReply) return sendReply(m);
        const args = JSON.parse(m.prompt.split('\n').at(-1));
        append({ type: 'user.message', data: { content: m.prompt } });
        append({ type: 'assistant.turn_start', data: {} });
        append({ type: 'tool.execution_start', data: { toolCallId: 't1', toolName: 'send_session_message', arguments: relay === 'altered' ? { ...args, message: 'other' } : args } });
        if (relay !== 'altered') append({ type: 'tool.execution_complete', data: { toolCallId: 't1', success: relay !== 'refused', error: relay === 'refused' ? { message: 'session is archived' } : undefined } });
      }
      return base(m);
    },
  });
  const d = { ...deps({ copilotHome: home, state: path.join(root, 'state') }), sendWaitMs: 1500, relayWaitMs: 1500, pollMs: 20 };
  try { return await fn({ d, app }); } finally { await app.close(); fs.rmSync(root, { recursive: true, force: true }); }
}

test('a message to a session is relayed as a peer message from Ouroboros, with paths in code', async () => {
  await withRelay('ok', async ({ d, app }) => {
    d.state && fs.mkdirSync(d.state, { recursive: true });
    fs.writeFileSync(path.join(d.state, 'identity.json'), JSON.stringify({ session_id: CHAT_SESSION }));
    const r = await send(d, { session_id: TARGET, message: 'It\u2019s ready in ~/Library/Caches/shepherd and ~/Library/Logs' });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.from, 'Ouroboros');
    assert.equal(r.from_session_id, CHAT_SESSION);
    assert.equal(r.message, 'It\u2019s ready in `~/Library/Caches/shepherd` and `~/Library/Logs`');
    const toTarget = app.received.filter((m) => m.type === 'send_message' && m.session_id === TARGET);
    assert.equal(toTarget.length, 0, 'nothing goes to the session as a user prompt');
    assert.equal(app.received.filter((m) => m.type === 'send_message' && m.session_id === CHAT_SESSION).length, 1);
    assert.equal(app.received.filter((m) => m.type === 'list_workspaces').length, 1);
    assert.equal(r.delivery_state, 'accepted');
  });
});

test('a relay that fails or alters the text is reported, never sent as a user prompt', async () => {
  for (const relay of ['refused', 'altered', null]) {
    await withRelay(relay, async ({ d, app }) => {
      fs.mkdirSync(d.state, { recursive: true });
      fs.writeFileSync(path.join(d.state, 'identity.json'), JSON.stringify({ session_id: CHAT_SESSION }));
      const r = await send(d, { session_id: TARGET, message: 'hello' });
      assert.equal(r.ok, false);
      assert.equal(r.status, 'failed');
      assert.equal(app.received.filter((m) => m.type === 'send_message' && m.session_id === TARGET).length, 0);
    });
  }
});

test('history_preserved names the relay session and how to inspect unknown delivery without retrying', async () => {
  for (const dispatched of [false, true]) {
    await withRelay('ok', async ({ d, app }) => {
      fs.mkdirSync(d.state, { recursive: true });
      fs.writeFileSync(path.join(d.state, 'identity.json'), JSON.stringify({ session_id: CHAT_SESSION }));
      const r = await send(d, { session_id: TARGET, message: 'hello' });
      assert.equal(r.ok, false);
      assert.equal(r.status, 'failed');
      assert.equal(r.from_session_id, CHAT_SESSION);
      assert.match(r.error, /history_preserved/);
      assert.match(r.error, /delivery is unknown/);
      assert.ok(r.error.includes(`shepherd messages ${CHAT_SESSION}`));
      assert.ok(r.error.includes(`shepherd open ${CHAT_SESSION}`));
      assert.match(r.error, /before (?:sending|retrying)/);
      if (dispatched) assert.match(r.error, /Saved conversation could not be loaded/);
      assert.deepEqual(app.received.filter((m) => m.type === 'send_message').map((m) => m.session_id), [CHAT_SESSION]);
      assert.equal(app.received.some((m) => m.type === 'create_session'), false);
      assert.equal(JSON.parse(fs.readFileSync(path.join(d.state, 'identity.json'), 'utf8')).session_id, CHAT_SESSION);
    }, (m) => [
      ...(dispatched ? [{ type: 'session_dispatch_state', request_id: m.request_id, session_id: m.session_id, dispatch_may_have_started: true }] : []),
      dispatched
        ? { type: 'session_resume_failed', request_id: m.request_id, session_id: m.session_id, reason: 'history_preserved', message: 'Saved conversation could not be loaded' }
        : { type: 'error', request_id: m.request_id, error: 'history_preserved' },
    ]);
  }
});

test('--as-user sends the owner\'s words as a labelled user prompt', async () => {
  await withRelay('ok', async ({ d, app }) => {
    const r = await send(d, { session_id: TARGET, message: 'from the owner', as_user: true });
    assert.equal(r.ok, true);
    assert.equal(app.received.find((m) => m.type === 'send_message' && m.session_id === TARGET).prompt, `${RELAYED_LABEL}\nfrom the owner`);
  });
});

test('formatForApp wraps paths and commands in code and escapes a stray tilde', () => {
  assert.equal(formatForApp('See ~/Library/Caches/x, then /usr/local/bin/node.'), 'See `~/Library/Caches/x`, then `/usr/local/bin/node`.');
  assert.equal(formatForApp('Run:\n$ npm test'), 'Run:\n`npm test`');
  assert.equal(formatForApp('already `~/a` and https://x.test/~u stay'), 'already `~/a` and https://x.test/~u stay');
  assert.equal(formatForApp('about ~5 minutes'), 'about \\~5 minutes');
  assert.equal(formatForApp('```\n~/a\n```'), '```\n~/a\n```');
});

test('only an exact tool call counts, and unrelated calls keep the receipt pending', async () => {
  const args = relayArgs(TARGET, 'hi');
  assert.deepEqual(Object.keys(args), ['session_id', 'message'], 'the relayed tool takes no delivery_mode');
  const at = new Date().toISOString();
  const start = (id, a) => JSON.stringify({ type: 'tool.execution_start', timestamp: at, data: { toolCallId: id, toolName: 'send_session_message', arguments: a } });
  const end = (id, success) => JSON.stringify({ type: 'tool.execution_complete', timestamp: at, data: { toolCallId: id, success } });
  const extra = { ...args, source_user_message: { id: 'x' } };
  assert.equal(relayOutcome([start('a', extra), end('a', false), start('b', args), end('b', true)], args, 0).state, 'sent');
  assert.equal(relayOutcome([start('a', extra), end('a', true)], args, 0).state, 'pending');
});

async function withPeer(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-receipt-'));
  const d = deps({ copilotHome: path.join(root, 'app'), state: path.join(root, 'state') });
  let now = Date.now();
  d.now = () => now;
  d.sleep = async (ms) => { now += ms; };
  d.pollMs = 10;
  d.relayWaitMs = 50;
  const file = d.historyPath(CHAT_SESSION);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  fs.mkdirSync(d.state, { recursive: true });
  fs.writeFileSync(path.join(d.state, 'identity.json'), JSON.stringify({ session_id: CHAT_SESSION }));
  const append = (type, data) => fs.appendFileSync(file, `${JSON.stringify({ type, timestamp: new Date(now).toISOString(), data })}\n`);
  const start = (toolCallId, args = { session_id: TARGET, message: 'hello' }) => append('tool.execution_start', { toolCallId, toolName: 'send_session_message', arguments: args });
  const end = (toolCallId, result) => append('tool.execution_complete', { toolCallId, success: true, ...(result ? { result } : {}) });
  let sends = 0;
  let performSend = async () => { sends += 1; return { ok: true }; };
  const operations = {
    rows: async () => [target, { id: CHAT_SESSION, name: 'Ouroboros', state: 'idle' }],
    create: async () => { throw new Error('must not replace the identity'); },
    deliver: async (_d, _id, prompt) => {
      append('user.message', { content: prompt });
      append('assistant.turn_start', {});
      return performSend();
    },
  };
  const onSend = (fn) => { performSend = fn; };
  try { await fn({ d, file, append, start, end, operations, onSend, sends: () => sends }); }
  finally { fs.rmSync(root, { recursive: true, force: true }); }
}

test('an old identical receipt cannot confirm a new send within the old two-second lookback', async () => {
  await withPeer(async ({ d, start, end, operations }) => {
    start('old');
    end('old');
    const r = await sendAsPeer(d, TARGET, 'hello', 'immediate', operations);
    assert.equal(r.ok, false);
    assert.equal(r.delivery_state, 'unknown');
    assert.match(r.error, /may still|may have/);
    assert.ok(r.error.includes(`shepherd messages ${TARGET}`));
  });
});

test('a receipt survives more than one tail window after a large existing history', async () => {
  await withPeer(async ({ d, file, append, start, end, operations, onSend }) => {
    fs.truncateSync(file, 331 * 1024 * 1024);
    fs.appendFileSync(file, '\n');
    onSend(async () => {
      start('new');
      return { ok: true };
    });
    const sleep = d.sleep;
    d.sleep = async (ms) => {
      append('assistant.message', { content: 'x'.repeat(5 * 1024 * 1024) });
      end('new');
      await sleep(ms);
    };
    const r = await sendAsPeer(d, TARGET, 'hello', 'immediate', operations);
    assert.equal(r.ok, true, r.error);
    assert.equal(r.delivery_state, 'accepted');
  });
});

test('a partially appended event yields so the writer can finish its receipt', async () => {
  await withPeer(async ({ d, file, end, operations, onSend }) => {
    d.now = () => Date.now();
    d.relayWaitMs = 100;
    const line = JSON.stringify({ type: 'tool.execution_start', timestamp: new Date().toISOString(), data: { toolCallId: 'partial', toolName: 'send_session_message', arguments: { session_id: TARGET, message: 'hello' } } });
    onSend(async () => { fs.appendFileSync(file, line.slice(0, 40)); return { ok: true }; });
    let sleeps = 0;
    d.sleep = async () => {
      sleeps += 1;
      fs.appendFileSync(file, `${line.slice(40)}\n`);
      end('partial');
    };
    const r = await sendAsPeer(d, TARGET, 'hello', 'immediate', operations);
    assert.equal(r.ok, true, r.error);
    assert.equal(sleeps, 1);
  });
});

test('a tool transport success containing a refused send is not a delivery receipt', async () => {
  for (const result of [
    { isError: true, content: 'target is archived' },
    { content: JSON.stringify({ ok: false, error: 'target is archived' }) },
    { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: 'target is archived' }) }] },
    { structuredContent: { ok: false, error: 'target is archived' } },
  ]) {
    await withPeer(async ({ d, start, end, operations, onSend }) => {
      onSend(async () => { start('new'); end('new', result); return { ok: true }; });
      const r = await sendAsPeer(d, TARGET, 'hello', 'immediate', operations);
      assert.equal(r.ok, false);
      assert.equal(r.delivery_state, 'unknown');
      assert.match(r.error, /target is archived/);
    });
  }
});

test('an oversized or permission-blocked relay refuses before injecting any request', async () => {
  for (const blocked of ['oversize', 'permission']) {
    await withPeer(async ({ d, operations, sends }) => {
      if (blocked === 'oversize') d.historySize = () => MAX_HISTORY_BYTES + 1;
      else operations.rows = async () => [target, { id: CHAT_SESSION, state: 'waiting', awaiting: 'permission' }];
      const r = await sendAsPeer(d, TARGET, 'hello', 'immediate', operations);
      assert.equal(r.ok, false);
      assert.equal(r.delivery_state, 'not_sent');
      assert.equal(sends(), 0);
      assert.match(r.error, blocked === 'oversize' ? /shepherd messages/ : /shepherd open/);
    });
  }
});

test('a second process cannot dispatch through a relay with an unresolved request', async () => {
  await withPeer(async ({ d, operations, sends }) => {
    const first = await sendAsPeer(d, TARGET, 'hello', 'immediate', operations);
    assert.equal(first.ok, false);
    // A fresh dependency object represents another CLI invocation using the same state directory.
    const second = await sendAsPeer({ ...d }, TARGET, 'hello', 'immediate', operations);
    assert.equal(second.delivery_state, 'not_sent');
    assert.match(second.error, /unresolved/);
    assert.equal(sends(), 1);
  });
});

test('concurrent sends cannot share a receipt, and a confirmed receipt releases the relay', async () => {
  await withPeer(async ({ d, operations, start, end, onSend }) => {
    let unblock;
    let dispatched;
    const entered = new Promise((resolve) => { dispatched = resolve; });
    const release = new Promise((resolve) => { unblock = resolve; });
    let calls = 0;
    onSend(async () => {
      calls += 1;
      dispatched();
      await release;
      start(`call-${calls}`);
      end(`call-${calls}`);
      return { ok: true };
    });
    const first = sendAsPeer(d, TARGET, 'hello', 'immediate', operations);
    await entered;
    const second = await sendAsPeer({ ...d }, TARGET, 'hello', 'immediate', operations);
    assert.equal(second.delivery_state, 'not_sent');
    unblock();
    assert.equal((await first).ok, true);
    assert.equal((await sendAsPeer({ ...d }, TARGET, 'hello', 'immediate', operations)).ok, true);
    assert.equal(calls, 2);
  });
});

test('overlapping retries stay unknown until their exact receipt arrives, even if another key goes next', async () => {
  await withRelay('ok', async ({ d, app }) => {
    fs.mkdirSync(d.state, { recursive: true });
    fs.writeFileSync(path.join(d.state, 'identity.json'), JSON.stringify({ session_id: CHAT_SESSION }));
    const input = { session_id: TARGET, message: 'The brief', idempotency_key: 'brief' };
    const prompts = () => app.received.filter((m) => m.type === 'send_message');
    let now = Date.now(), concurrent;
    d.now = () => now;
    d.sleep = async () => {
      now += d.relayWaitMs;
      concurrent = await send({ ...d }, input);
    };
    const first = await send(d, input);
    assert.equal(first.delivery_state, 'unknown');
    assert.equal(concurrent.delivery_state, 'unknown');
    assert.equal(concurrent.request_id, first.request_id);
    assert.match(concurrent.error, /same.*key/);
    assert.equal(prompts().length, 1);
    const directory = path.dirname(d.historyPath(CHAT_SESSION));
    fs.mkdirSync(directory, { recursive: true });
    const append = (type, data) => fs.appendFileSync(d.historyPath(CHAT_SESSION), `${JSON.stringify({ type, timestamp: new Date(now).toISOString(), data })}\n`);
    const accept = (frame) => {
      append('user.message', { content: frame.prompt });
      append('assistant.turn_start', {});
      append('tool.execution_start', { toolCallId: 'receipt', toolName: 'send_session_message', arguments: JSON.parse(frame.prompt.split('\n').at(-1)) });
      append('tool.execution_complete', { toolCallId: 'receipt', success: true });
    };
    accept(prompts()[0]);
    assert.equal((await send({ ...d }, input)).delivery_state, 'accepted');
    fs.renameSync(d.historyPath(CHAT_SESSION), `${d.historyPath(CHAT_SESSION)}.old`);
    d.sleep = async () => { accept(prompts().at(-1)); now += 1; };
    const next = await send({ ...d }, { ...input, idempotency_key: 'intentional' });
    assert.equal(next.delivery_state, 'accepted', next.error);
    assert.notEqual(next.request_id, first.request_id);
    assert.equal(prompts().length, 2);
    fs.rmSync(d.historyPath(CHAT_SESSION));
    const again = await send({ ...d }, input);
    assert.equal(again.delivery_state, 'accepted', again.error);
    assert.equal(again.request_id, first.request_id);
    assert.equal(prompts().length, 2);
  }, (m) => [{ type: 'session_message_queued', request_id: m.request_id, session_id: m.session_id }]);
});

test('a storage failure after the tool accepted the message never downgrades that receipt', async (t) => {
  await withRelay('ok', async ({ d, app }) => {
    fs.mkdirSync(d.state, { recursive: true });
    fs.writeFileSync(path.join(d.state, 'identity.json'), JSON.stringify({ session_id: CHAT_SESSION }));
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (a, b) => {
      if (path.dirname(b) === path.join(d.state, 'peer-receipts')) throw new Error('disk full');
      return rename(a, b);
    });
    const input = { session_id: TARGET, message: 'The brief', idempotency_key: 'brief' };
    const first = await send(d, input);
    assert.equal(first.delivery_state, 'accepted');
    assert.match(first.error, /disk full/);
    assert.equal((await send({ ...d }, input)).request_id, first.request_id);
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
  });
});

test('a keyed retry waits from the original send and never borrows a later reply', async () => {
  await withRelay('ok', async ({ d, app }) => {
    fs.mkdirSync(d.state, { recursive: true });
    fs.writeFileSync(path.join(d.state, 'identity.json'), JSON.stringify({ session_id: CHAT_SESSION }));
    const input = { session_id: TARGET, message: 'A question', idempotency_key: 'question', wait: true, timeout_ms: 500 };
    let now = Date.now();
    d.now = () => now;
    const reply = (content) => {
      const file = d.historyPath(TARGET);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, `${JSON.stringify({ type: 'assistant.message', data: { content }, timestamp: new Date(++now).toISOString() })}\n`);
    };
    d.sleep = async () => reply('First answer');
    const first = await send(d, input);
    assert.equal(first.reply?.text, 'First answer');
    reply('Later answer');
    const retry = await send({ ...d }, input);
    assert.equal(retry.reply?.text, 'First answer');
    assert.equal(retry.sent_at, first.sent_at);
    fs.renameSync(d.historyPath(TARGET), `${d.historyPath(TARGET)}.old`);
    reply('Replacement history');
    const replaced = await send({ ...d }, input);
    assert.equal(replaced.reply_state, 'unavailable');
    assert.equal(replaced.delivery_state, 'accepted');
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
  });
});

test('a deadline that expires before dispatch does not consume the retry key', async () => {
  await withRelay('ok', async ({ d, app }) => {
    fs.mkdirSync(d.state, { recursive: true });
    fs.writeFileSync(path.join(d.state, 'identity.json'), JSON.stringify({ session_id: CHAT_SESSION }));
    const input = { session_id: TARGET, message: 'Question', idempotency_key: 'first' };
    let now = Date.now();
    d.now = () => now;
    d.sql = async () => { now += 20; return []; };
    const first = await send(d, { ...input, wait: true, timeout_ms: 10 });
    assert.equal(first.delivery_state, 'not_sent');
    assert.equal(app.received.some((m) => m.type === 'send_message'), false);
    assert.equal((await send({ ...d }, input)).delivery_state, 'accepted');
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
  });
});

test('a keyed lookup keeps the relay tool refusal until the run settles', async () => {
  await withRelay('refused', async ({ d, app }) => {
    fs.mkdirSync(d.state, { recursive: true });
    fs.writeFileSync(path.join(d.state, 'identity.json'), JSON.stringify({ session_id: CHAT_SESSION }));
    const input = { session_id: TARGET, message: 'Question', idempotency_key: 'question' };
    const first = await send(d, input);
    const again = await send({ ...d }, input);
    assert.equal(again.request_id, first.request_id);
    assert.equal(again.delivery_state, 'unknown');
    assert.match(again.error, /session is archived/);
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
  });
});

test('a dispatch exception preserves delivery uncertainty and the duplicate guard', async () => {
  await withPeer(async ({ d, operations }) => {
    operations.deliver = async () => { throw new Error('connection lost'); };
    const r = await sendAsPeer(d, TARGET, 'hello', 'immediate', operations);
    assert.equal(r.delivery_state, 'unknown');
    assert.match(r.error, /connection lost/);
    assert.equal((await sendAsPeer({ ...d }, TARGET, 'hello', 'immediate', operations)).delivery_state, 'not_sent');
  });
});

test('the receipt deadline includes time spent submitting the relay request', async () => {
  await withPeer(async ({ d, operations }) => {
    const sleep = d.sleep;
    operations.deliver = async () => { await sleep(50); return { ok: true }; };
    let extraSleeps = 0;
    d.sleep = async (ms) => { extraSleeps += 1; await sleep(ms); };
    const r = await sendAsPeer(d, TARGET, 'hello', 'immediate', operations);
    assert.equal(r.delivery_state, 'unknown');
    assert.equal(extraSleeps, 0);
  });
});

test('sidebar failure reports no dispatch rather than losing send delivery certainty', async () => {
  await withPeer(async ({ d }) => {
    d.exchange = async (frames) => {
      assert.ok(frames.every((f) => f.type.startsWith('list_')));
      return [{ type: 'socket_error', message: 'app unavailable' }];
    };
    const r = await send(d, { session_id: TARGET, message: 'hello' });
    assert.equal(r.ok, false);
    assert.equal(r.delivery_state, 'not_sent');
    assert.match(r.error, /sidebar-unlisted/);
  });
});

test('deliver ignores another request error and accepts only its own acknowledgement', async () => {
  await withPeer(async ({ d }) => {
    d.exchange = async ([frame], opts) => {
      const other = { type: 'error', request_id: 'another-request', message: 'unrelated error' };
      assert.equal(opts.keep(other), false);
      const accepted = { type: 'session_message_sent', request_id: frame.request_id, session_id: frame.session_id };
      return [other, accepted].filter(opts.keep);
    };
    const r = await deliver(d, TARGET, 'hello', 'immediate');
    assert.equal(r.ok, true, r.error);
  });
});

test('a failed kickoff keeps the newly created session id and reports delivery uncertainty', async () => {
  await withRelay(null, async ({ d }) => {
    fs.mkdirSync(d.state, { recursive: true });
    fs.writeFileSync(path.join(d.state, 'identity.json'), JSON.stringify({ session_id: CHAT_SESSION }));
    const r = await create(d, { session_kind: 'chat', kickoff: { prompt: 'hello' } });
    assert.equal(r.ok, false);
    assert.equal(r.created, true);
    assert.equal(r.session_id, CHAT_SESSION);
    assert.equal(r.delivery_state, 'unknown');
    assert.match(r.error, /delivery is unknown/);
    assert.doesNotMatch(r.error, /not accepted/);
  });
});

test('create preserves its id when relay cleanup throws after dispatch', async (t) => {
  await withRelay('ok', async ({ d }) => {
    fs.mkdirSync(d.state, { recursive: true });
    fs.writeFileSync(path.join(d.state, 'identity.json'), JSON.stringify({ session_id: CHAT_SESSION }));
    const unlink = fs.unlinkSync;
    t.mock.method(fs, 'unlinkSync', (file) => {
      if (file === path.join(d.state, `relay-${CHAT_SESSION}.json`)) {
        const error = new Error('operation not permitted');
        error.code = 'EPERM';
        throw error;
      }
      return unlink(file);
    });
    const r = await create(d, { session_kind: 'chat', kickoff: { prompt: 'hello' } });
    assert.equal(r.ok, false);
    assert.equal(r.created, true);
    assert.equal(r.session_id, CHAT_SESSION);
    assert.equal(r.delivery_state, 'accepted');
    assert.match(r.error, /EPERM/);
    assert.match(r.error, new RegExp(`shepherd messages ${CHAT_SESSION}`));
  });
});

test('create keeps not_sent when recording and cleanup both fail before dispatch', async (t) => {
  await withRelay('ok', async ({ d, app }) => {
    fs.mkdirSync(d.state, { recursive: true });
    fs.writeFileSync(path.join(d.state, 'identity.json'), JSON.stringify({ session_id: CHAT_SESSION }));
    const record = path.join(d.state, `relay-${CHAT_SESSION}.json`);
    const write = fs.writeFileSync, unlink = fs.unlinkSync;
    t.mock.method(fs, 'writeFileSync', (file, ...args) => {
      if (typeof file === 'number') {
        const error = new Error('record denied'); error.code = 'EPERM'; throw error;
      }
      return write(file, ...args);
    });
    t.mock.method(fs, 'unlinkSync', (file) => {
      if (file === record) { const error = new Error('cleanup denied'); error.code = 'EPERM'; throw error; }
      return unlink(file);
    });
    const r = await create(d, { session_kind: 'chat', kickoff: { prompt: 'hello' } });
    assert.equal(r.created, true);
    assert.equal(r.delivery_state, 'not_sent');
    assert.match(r.error, /EPERM/);
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 0);
  });
});

test('the identity chat is never archived, and the retire watch leaves it out', async () => {
  await withRelay('ok', async ({ d }) => {
    fs.mkdirSync(d.state, { recursive: true });
    fs.writeFileSync(path.join(d.state, 'identity.json'), JSON.stringify({ session_id: CHAT_SESSION }));
    assert.deepEqual(await archive(d, { id: CHAT_SESSION }), { ok: false, error: "Ouroboros' own chat is the sender of its peer messages and is never archived" });
    const out = await watchRetire(d, { apply: true, retire: true });
    assert.deepEqual(out.retire.filter((e) => e.id === CHAT_SESSION), []);
  });
});

test('a late exact receipt lets a different request proceed without replaying the original', async () => {
  await withPeer(async ({ d, start, end, operations, onSend, sends }) => {
    const first = await sendAsPeer(d, TARGET, 'hello', 'immediate', operations);
    assert.equal(first.delivery_state, 'unknown');
    start('late');
    end('late');
    let n = 0;
    onSend(async () => { n += 1; start(`next-${n}`, { session_id: TARGET, message: 'next' }); end(`next-${n}`); return { ok: true }; });
    const next = await sendAsPeer({ ...d }, TARGET, 'next', 'immediate', operations);
    assert.equal(next.ok, true, next.error);
    assert.equal(sends(), 1);
    assert.equal(n, 1);
  });
});

test('relay tool JSON preserves Unicode punctuation, line breaks and literal escapes', () => {
  const args = { session_id: TARGET, message: 'It\u2019s ready \u{1F680}\n"quoted" \\u2019' };
  const wire = relayRequest(args).split('\n').at(-1);
  assert.match(wire, /\\u2019/);
  assert.doesNotMatch(wire, /[^\x20-\x7e]/);
  assert.deepEqual(JSON.parse(wire), args);
});

test('a late exact receipt beyond the old scan window reconciles without dispatching the same payload', async () => {
  await withPeer(async ({ d, start, end, append, operations, sends }) => {
    const text = 'It\u2019s ready';
    assert.equal((await sendAsPeer(d, TARGET, text, 'immediate', operations)).delivery_state, 'unknown');
    start('late', { session_id: TARGET, message: text });
    for (let i = 0; i < 9; i++) append('assistant.message', { content: 'x'.repeat(1024 * 1024) });
    end('late');
    const result = await sendAsPeer({ ...d }, TARGET, text, 'immediate', operations);
    assert.equal(result.delivery_state, 'accepted');
    assert.equal((await sendAsPeer({ ...d }, TARGET, text, 'immediate', operations)).delivery_state, 'accepted');
    assert.equal(sends(), 1);
  });
});

test('an altered successful tool call never clears the guard, even when the relay stops', async () => {
  await withPeer(async ({ d, start, end, operations, sends }) => {
    await sendAsPeer(d, TARGET, 'It\u2019s ready', 'immediate', operations);
    start('altered', { session_id: TARGET, message: "It's ready" });
    end('altered');
    const now = d.now;
    d.now = () => now() + 11 * 60_000;
    operations.rows = async () => [target, { id: CHAT_SESSION, state: 'idle', isRunning: false }];
    const result = await sendAsPeer({ ...d }, TARGET, 'another message', 'immediate', operations);
    assert.equal(result.delivery_state, 'not_sent');
    assert.equal(sends(), 1);
  });
});

test('a receipt from replaced history does not clear an unresolved request', async () => {
  await withPeer(async ({ d, file, start, end, operations, sends }) => {
    await sendAsPeer(d, TARGET, 'hello', 'immediate', operations);
    fs.renameSync(file, `${file}.previous`);
    start('other-history');
    end('other-history');
    const result = await sendAsPeer({ ...d }, TARGET, 'hello', 'immediate', operations);
    assert.equal(result.delivery_state, 'not_sent');
    assert.equal(sends(), 1);
  });
});

test('an arrived, running or failed request without acceptance stays unresolved', async () => {
  for (const how of ['arrived', 'running', 'failed']) {
    await withPeer(async ({ d, start, append, operations, sends }) => {
      await sendAsPeer(d, TARGET, 'hello', 'immediate', operations);
      if (how === 'arrived') {
        append('user.message', { content: 'Relay request. Call the send_session_message tool exactly once' });
        append('session.shutdown', {});
      } else {
        start('late');
        if (how === 'failed') append('tool.execution_complete', { toolCallId: 'late', success: false });
      }
      const next = await sendAsPeer({ ...d }, TARGET, 'hello', 'immediate', operations);
      assert.equal(next.delivery_state, 'not_sent', how);
      assert.match(next.error, /unresolved/);
      assert.equal(sends(), 1);
    });
  }
});

test('shutdown and idle time do not confirm cancellation of a queued relay prompt', async () => {
  await withPeer(async ({ d, append, operations }) => {
    let dispatches = 0;
    operations.deliver = async () => { dispatches += 1; return { ok: true }; };
    assert.equal((await sendAsPeer(d, TARGET, 'hello', 'immediate', operations)).delivery_state, 'unknown');
    append('session.shutdown', {});
    const now = d.now;
    d.now = () => now() + 11 * 60_000;
    operations.rows = async () => [target, { id: CHAT_SESSION, state: 'idle', isRunning: false }];
    assert.equal((await sendAsPeer({ ...d }, TARGET, 'hello', 'immediate', operations)).delivery_state, 'not_sent');
    assert.equal(dispatches, 1);
  });
});

test('a relay prompt queued behind a running turn is confirmed by its own later turn', async () => {
  for (const path of ['live', 'recovered']) {
    await withPeer(async ({ d, start, end, append, operations, sends }) => {
      append('user.message', { content: 'An earlier prompt' });
      append('assistant.turn_start', {});
      operations.deliver = async (_d, _id, prompt) => { append('user.message', { content: prompt }); return { ok: true }; };
      const ownTurn = () => {
        append('assistant.turn_end', {});
        append('assistant.turn_start', {});
        start('queued');
        end('queued');
        append('assistant.turn_end', {});
      };
      if (path === 'live') {
        const sleep = d.sleep;
        let once = false;
        d.sleep = async (ms) => { if (!once) { once = true; ownTurn(); } await sleep(ms); };
        const r = await sendAsPeer(d, TARGET, 'hello', 'immediate', operations);
        assert.equal(r.delivery_state, 'accepted', r.error);
        return;
      }
      assert.equal((await sendAsPeer(d, TARGET, 'hello', 'immediate', operations)).delivery_state, 'unknown');
      ownTurn();
      let dispatched = 0;
      operations.deliver = async () => { dispatched += 1; return { ok: true }; };
      const again = await sendAsPeer({ ...d }, TARGET, 'hello', 'immediate', operations);
      assert.equal(again.delivery_state, 'accepted', again.error);
      assert.equal(dispatched, 0, 'the original is never replayed');
      assert.equal(sends(), 0);
    });
  }
});

test('a queued brief gets its own receipt, even when the earlier sender takes another step', async () => {
  for (const recovery of [false, true]) for (const tagged of [true, false]) {
    await withPeer(async ({ d, append, start, end, operations }) => {
      const watcher = { session_id: TARGET, message: 'A question' };
      const brief = { session_id: TARGET, message: 'The brief' };
      const step = (interactionId) => append('assistant.turn_start', { interactionId });
      append('user.message', { content: relayRequest(watcher, 'earlier'), interactionId: 'watcher' });
      step('watcher');
      let request;
      operations.deliver = async (_d, _id, prompt) => {
        request = relayRecord(d);
        append('user.message', { content: prompt, ...(tagged ? { interactionId: 'brief' } : {}) });
        append('assistant.turn_end', {});
        step('watcher');
        start('old', watcher);
        end('old');
        append('assistant.turn_end', {});
        step('watcher');
        append('assistant.turn_end', {});
        if (tagged) append('abort', { interactionId: 'watcher' });
        return { ok: true, frame: { type: 'session_message_queued' } };
      };
      const own = () => { step('brief'); start('own', brief); end('own'); };
      const sendBrief = () => sendAsPeer({ ...d }, TARGET, brief.message, 'enqueue', operations);
      if (recovery) {
        const first = await sendBrief();
        assert.equal(first.delivery_state, 'unknown');
        assert.doesNotMatch(first.error, /different message/);
        own();
        operations.deliver = async () => assert.fail('the brief was already submitted');
      } else {
        const sleep = d.sleep;
        d.sleep = async (ms) => { own(); await sleep(ms); };
      }
      const result = await sendBrief();
      assert.equal(result.delivery_state, 'accepted', result.error);
      assert.equal(result.request_id, request.requestId);
      assert.equal(result.message, brief.message);
    });
  }
});

test('an earlier interaction cannot lend an identical receipt to a queued prompt', async () => {
  await withPeer(async ({ d, append, start, end, operations }) => {
    operations.deliver = async (_d, _id, prompt) => {
      append('user.message', { content: prompt, interactionId: 'mine' });
      append('assistant.turn_start', { interactionId: 'earlier' });
      start('other');
      end('other');
      append('assistant.turn_end', {});
      return { ok: true };
    };
    const result = await sendAsPeer(d, TARGET, 'hello', 'enqueue', operations);
    assert.equal(result.delivery_state, 'unknown');
    assert.equal(result.request_id, relayRecord(d).requestId);
  });
});

test('a completion tagged with a different interaction cannot finish the current call', async () => {
  await withPeer(async ({ d, append, start, operations }) => {
    operations.deliver = async (_d, _id, prompt) => {
      append('user.message', { content: prompt, interactionId: 'mine' });
      append('assistant.turn_start', { interactionId: 'mine' });
      start('shared');
      append('tool.execution_complete', { toolCallId: 'shared', interactionId: 'earlier', success: true });
      return { ok: true };
    };
    const result = await sendAsPeer(d, TARGET, 'hello', 'immediate', operations);
    assert.equal(result.delivery_state, 'unknown');
  });
});

test('an exact call in the turn that was running when the prompt was queued does not confirm it', async () => {
  await withPeer(async ({ d, start, end, append, operations }) => {
    append('assistant.turn_start', {});
    operations.deliver = async (_d, _id, prompt) => { append('user.message', { content: prompt }); return { ok: true }; };
    assert.equal((await sendAsPeer(d, TARGET, 'hello', 'immediate', operations)).delivery_state, 'unknown');
    start('earlier');
    end('earlier');
    append('assistant.turn_end', {});
    operations.deliver = async () => { throw new Error('must not dispatch'); };
    assert.equal((await sendAsPeer({ ...d }, TARGET, 'hello', 'immediate', operations)).delivery_state, 'not_sent');
  });
});

test('an identical tool call in an unrelated turn does not confirm the relay; its own ended turn fails it', async () => {
  await withPeer(async ({ d, start, end, append, operations, sends }) => {
    await sendAsPeer(d, TARGET, 'hello', 'immediate', operations);
    append('assistant.turn_end', {});
    append('user.message', { content: 'An unrelated prompt' });
    append('assistant.turn_start', {});
    start('unrelated');
    end('unrelated');
    const logged = [];
    d.log = (line) => logged.push(line);
    const next = await sendAsPeer({ ...d }, TARGET, 'hello', 'immediate', operations);
    assert.equal(next.delivery_state, 'unknown', 'a fresh request went out instead of borrowing the unrelated receipt');
    assert.equal(sends(), 2);
    assert.match(logged.join('\n'), /failed: the relay's turn ended without/);
  });
});

test('another prompt queued during the relay turn does not discard its receipt', async () => {
  await withPeer(async ({ d, start, end, append, operations, onSend }) => {
    onSend(async () => {
      append('user.message', { content: 'Another prompt, queued mid-turn' });
      start('own');
      end('own');
      return { ok: true };
    });
    const r = await sendAsPeer(d, TARGET, 'hello', 'immediate', operations);
    assert.equal(r.delivery_state, 'accepted', r.error);
  });
});

test('a recovery lock left by a process that died is reclaimed, and a live one still refuses', async () => {
  const gone = spawnSync(process.execPath, ['-e', '']).pid;
  for (const [owner, expected] of [[gone, 'accepted'], [process.ppid, 'not_sent'], ['', 'not_sent']]) {
    await withPeer(async ({ d, start, end, operations, onSend }) => {
      fs.writeFileSync(path.join(d.state, `relay-${CHAT_SESSION}.json.recovery`), String(owner));
      onSend(async () => { start('own'); end('own'); return { ok: true }; });
      const r = await sendAsPeer(d, TARGET, 'hello', 'immediate', operations);
      assert.equal(r.delivery_state, expected, `owner ${owner || 'unnamed'}`);
      if (expected === 'not_sent') assert.match(r.error, /recovery lock/);
    });
  }
});

test('an aborted relay turn cannot lend its receipt to a later prompt that makes the same call', () => {
  const args = { session_id: TARGET, message: 'hello' };
  const prompt = relayRequest(args, 'request-1');
  const at = new Date().toISOString();
  const line = (type, data = {}) => JSON.stringify({ type, timestamp: at, data });
  for (const ending of [line('abort', { reason: 'user_initiated' }), null]) {
    const lines = [line('user.message', { content: prompt }), line('assistant.turn_start'), ending,
      line('user.message', { content: 'Please send hello' }), line('assistant.turn_start'),
      line('tool.execution_start', { toolCallId: 'later', toolName: 'send_session_message', arguments: args }),
      line('tool.execution_complete', { toolCallId: 'later', success: true })].filter(Boolean);
    assert.equal(relayOutcome(lines, args, 0, new Map(), { prompt, phase: null }).state, 'pending', ending ? 'abort' : 'unrecorded end');
  }
});

test('a stale recovery lock is not taken while another process is taking it over', async () => {
  const gone = spawnSync(process.execPath, ['-e', '']).pid;
  await withPeer(async ({ d, operations, sends }) => {
    const lock = path.join(d.state, `relay-${CHAT_SESSION}.json.recovery`);
    fs.writeFileSync(lock, String(gone));
    fs.writeFileSync(`${lock}.takeover`, '');
    const r = await sendAsPeer(d, TARGET, 'hello', 'immediate', operations);
    assert.equal(r.delivery_state, 'not_sent');
    assert.match(r.error, /recovery lock/);
    assert.equal(sends(), 0);
  });
});

// A relay request that never reached the relay: its first send records it, then the app answers the lost-request probes.
async function withLostRequest(answers, fn, { minutes = 11, arrived = false } = {}) {
  await withPeer(async ({ d, start, end, append, operations, onSend }) => {
    const deliver = operations.deliver;
    operations.deliver = async (_d, _id, prompt) => {
      if (arrived) append('user.message', { content: prompt });
      return { ok: true };
    };
    assert.equal((await sendAsPeer(d, TARGET, 'hello', 'immediate', operations)).delivery_state, 'unknown');
    const record = path.join(d.state, `relay-${CHAT_SESSION}.json`);
    const { requestId } = JSON.parse(fs.readFileSync(record, 'utf8'));
    operations.deliver = deliver;
    let sends = 0;
    onSend(async () => { sends += 1; start('next', { session_id: TARGET, message: 'next' }); end('next'); return { ok: true }; });
    const now = d.now;
    d.now = () => now() + minutes * 60_000;
    const asked = [];
    d.exchange = async ([frame]) => {
      asked.push(frame.type);
      const answer = answers[frame.type];
      if (answer instanceof Error) throw answer;
      return answer ? [{ request_id: frame.request_id, session_id: frame.session_id, ...answer(requestId) }] : [{ type: 'socket_error' }];
    };
    const logged = [];
    d.log = (line) => logged.push(line);
    const result = await sendAsPeer({ ...d }, TARGET, 'next', 'immediate', operations);
    await fn({ result, asked, logged, requestId, record, sends: () => sends });
  });
}

const idle = () => ({ type: 'session_liveness_result', status: 'idle_without_runtime', is_running: false });
const notAttached = () => ({ type: 'command_result', error_code: 'session_not_attached', error: 'not found: live session' });

test('a relay request lost with the runtime is cleared after ten minutes and the next send goes out', async () => {
  const queues = [notAttached, () => ({ type: 'session_queue', data: { items: [{ id: 'q1', kind: 'message', display_text: 'unrelated' }] } })];
  for (const queue of queues) {
    await withLostRequest({ probe_session_liveness: idle, get_session_queue: queue }, async ({ result, asked, logged, requestId, record, sends }) => {
      assert.equal(result.delivery_state, 'accepted', result.error);
      assert.equal(sends(), 1, 'the new request is dispatched once');
      assert.deepEqual(asked, ['probe_session_liveness', 'get_session_queue']);
      assert.equal(logged.length, 1);
      assert.match(logged[0], new RegExp(`cleared lost request ${requestId} for ${TARGET}`));
      assert.equal(fs.existsSync(record), false);
    });
  }
});

test('a relay request that may still run stays pending', async () => {
  const queued = (requestId) => ({ type: 'session_queue', data: { items: [{ id: 'q1', kind: 'message', text: `Relay request. …\nRequest ID (not a tool argument): ${requestId}` }] } });
  const truncated = () => ({ type: 'session_queue', data: { items: [{ id: 'q1', kind: 'message', display_text: 'Relay request. Call the send_…' }] } });
  const cases = [
    ['a responsive runtime', { probe_session_liveness: () => ({ type: 'session_liveness_result', status: 'responsive', is_running: false }), get_session_queue: notAttached }],
    ['a queue holding the request', { probe_session_liveness: idle, get_session_queue: queued }],
    ['a queue holding a truncated relay request', { probe_session_liveness: idle, get_session_queue: truncated }],
    ['a failed liveness probe', { get_session_queue: notAttached }],
    ['a thrown liveness probe', { probe_session_liveness: new Error('socket closed'), get_session_queue: notAttached }],
    ['an unknown liveness', { probe_session_liveness: () => ({ type: 'session_liveness_result', status: 'unknown' }), get_session_queue: notAttached }],
    ['a failed queue probe', { probe_session_liveness: idle }],
    ['another queue error', { probe_session_liveness: idle, get_session_queue: () => ({ type: 'command_result', error_code: 'internal', error: 'boom' }) }],
  ];
  for (const [name, answers] of cases) {
    await withLostRequest(answers, async ({ result, logged, record, sends }) => {
      assert.equal(result.delivery_state, 'not_sent', name);
      assert.match(result.error, /unresolved/, name);
      assert.equal(sends(), 0, name);
      assert.deepEqual(logged, [], name);
      assert.equal(fs.existsSync(record), true, name);
    });
  }
});

test('a relay request under ten minutes old, or one the relay recorded, is never probed', async () => {
  for (const [name, options] of [['under ten minutes', { minutes: 9 }], ['recorded by the relay', { arrived: true }]]) {
    await withLostRequest({ probe_session_liveness: idle, get_session_queue: notAttached }, async ({ result, asked, sends }) => {
      assert.equal(result.delivery_state, 'not_sent', name);
      assert.deepEqual(asked, [], name);
      assert.equal(sends(), 0, name);
    }, options);
  }
});

const DISPOSED = 'Failed to send message: RPC error -32603: Request session.mcp.list failed with message: MCP session host is disposed';
const FRESH = 'b2000000-0000-4000-8000-000000000002';

// A relay whose runtime the app cannot start: a send set to fail is refused before the relay records it, and the app then reports the
// relay idle with no runtime and no queue. `send(outcome)` sends 'hello' 11 minutes after the last one; outcome is an error to fail
// with, or null for a receipt. A fresh relay, once made, always delivers.
async function withStuckRelay(fn, { liveness = idle } = {}) {
  await withPeer(async ({ d, append, start, end, operations }) => {
    let skew = 0, created = 0, outcome = null;
    const base = d.now;
    d.now = () => base() + skew;
    const relaySends = { [CHAT_SESSION]: 0, [FRESH]: 0 };
    operations.create = async () => { created += 1; return { ok: true, session_id: FRESH }; };
    operations.deliver = async (_d, sessionId, prompt) => {
      relaySends[sessionId] += 1;
      if (sessionId === FRESH) {
        const file = d.historyPath(FRESH);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const at = new Date(d.now()).toISOString();
        for (const [type, data] of [['user.message', { content: prompt }], ['assistant.turn_start', {}],
          ['tool.execution_start', { toolCallId: 'f1', toolName: 'send_session_message', arguments: { session_id: TARGET, message: 'hello' } }],
          ['tool.execution_complete', { toolCallId: 'f1', success: true }]]) fs.appendFileSync(file, `${JSON.stringify({ type, timestamp: at, data })}\n`);
        return { ok: true };
      }
      if (outcome) return { ok: false, error: outcome };
      append('user.message', { content: prompt });
      append('assistant.turn_start', {});
      start(`c${relaySends[sessionId]}`);
      end(`c${relaySends[sessionId]}`);
      return { ok: true };
    };
    d.exchange = async ([frame]) => {
      const answer = { probe_session_liveness: liveness, get_session_queue: notAttached }[frame.type];
      return [{ request_id: frame.request_id, session_id: frame.session_id, ...answer() }];
    };
    const logged = [];
    d.log = (line) => logged.push(line);
    const send = async (error = null) => {
      skew += 11 * 60_000;
      outcome = error;
      return sendAsPeer(d, TARGET, 'hello', 'immediate', operations);
    };
    const failures = path.join(d.state, `relay-failures-${CHAT_SESSION}.json`);
    await fn({ d, send, logged, relaySends, operations, created: () => created, failures, record: path.join(d.state, `relay-${CHAT_SESSION}.json`) });
  });
}

const storedRelay = (d) => JSON.parse(fs.readFileSync(path.join(d.state, 'identity.json'), 'utf8')).session_id;

test('a relay the app twice fails to start is retired, and the next send goes out once through a fresh relay', async () => {
  await withStuckRelay(async ({ d, send, logged, relaySends, created, failures, record }) => {
    assert.equal((await send(DISPOSED)).delivery_state, 'unknown');
    assert.equal((await send(DISPOSED)).delivery_state, 'unknown');
    assert.equal(JSON.parse(fs.readFileSync(failures, 'utf8')).count, 2);
    const r = await send();
    assert.equal(r.delivery_state, 'accepted', r.error);
    assert.equal(r.from_session_id, FRESH);
    assert.deepEqual(relaySends, { [CHAT_SESSION]: 2, [FRESH]: 1 });
    assert.equal(created(), 1);
    assert.equal(storedRelay(d), FRESH);
    const aside = JSON.parse(fs.readFileSync(path.join(d.state, `identity.retired-${CHAT_SESSION}.json`), 'utf8'));
    assert.equal(aside.session_id, CHAT_SESSION);
    assert.match(aside.reason, /session host is disposed/);
    assert.ok(Date.parse(aside.retired_at));
    assert.equal(fs.existsSync(record), false);
    assert.equal(fs.existsSync(failures), false);
    assert.equal(logged.filter((line) => line.includes('retired')).length, 1);
    assert.match(logged.at(-1), new RegExp(`relay ${CHAT_SESSION}: retired .* new relay ${FRESH}`));
    assert.deepEqual(await archive(d, { id: CHAT_SESSION }), { ok: false, error: 'a retired Ouroboros relay keeps its history and is never archived' });
  });
});

test('a single start failure does not retire the relay', async () => {
  await withStuckRelay(async ({ d, send, relaySends, created }) => {
    await send(DISPOSED);
    assert.equal((await send()).delivery_state, 'accepted');
    assert.deepEqual(relaySends, { [CHAT_SESSION]: 2, [FRESH]: 0 });
    assert.equal(created(), 0);
    assert.equal(storedRelay(d), CHAT_SESSION);
  });
});

test('a confirmed relay send resets the start-failure count', async () => {
  await withStuckRelay(async ({ d, send, relaySends, created, failures }) => {
    await send(DISPOSED);
    assert.equal((await send()).delivery_state, 'accepted');
    assert.equal(fs.existsSync(failures), false);
    await send(DISPOSED);
    assert.equal(JSON.parse(fs.readFileSync(failures, 'utf8')).count, 1);
    assert.equal((await send()).delivery_state, 'accepted');
    assert.deepEqual(relaySends, { [CHAT_SESSION]: 4, [FRESH]: 0 });
    assert.equal(created(), 0);
    assert.equal(storedRelay(d), CHAT_SESSION);
  });
});

test('a relay whose last request may still run is not retired and keeps blocking', async () => {
  const responsive = () => ({ type: 'session_liveness_result', status: 'responsive', is_running: false });
  await withStuckRelay(async ({ d, send, relaySends, created, record, failures }) => {
    let liveness = idle;
    d.exchange = ((exchange) => async (frames) => {
      if (frames[0].type !== 'probe_session_liveness') return exchange(frames);
      return [{ request_id: frames[0].request_id, session_id: frames[0].session_id, ...liveness() }];
    })(d.exchange);
    await send(DISPOSED);
    await send(DISPOSED);
    liveness = responsive;
    const r = await send();
    assert.equal(r.delivery_state, 'not_sent');
    assert.match(r.error, /unresolved/);
    assert.deepEqual(relaySends, { [CHAT_SESSION]: 2, [FRESH]: 0 });
    assert.equal(created(), 0);
    assert.equal(storedRelay(d), CHAT_SESSION);
    assert.equal(fs.existsSync(path.join(d.state, `identity.retired-${CHAT_SESSION}.json`)), false);
    assert.equal(fs.existsSync(record), true);
    assert.equal(JSON.parse(fs.readFileSync(failures, 'utf8')).count, 2);
  });
});

test('a relay failure of another kind does not count toward retiring it', async () => {
  await withStuckRelay(async ({ d, send, relaySends, created, failures }) => {
    await send('Failed to send message: session is archived');
    await send('timed out waiting for the app');
    assert.equal(fs.existsSync(failures), false);
    assert.equal((await send()).delivery_state, 'accepted');
    assert.deepEqual(relaySends, { [CHAT_SESSION]: 3, [FRESH]: 0 });
    assert.equal(created(), 0);
    assert.equal(storedRelay(d), CHAT_SESSION);
  });
});

test('a send that resolved the old relay before its handoff is refused rather than sent through it', async () => {
  await withStuckRelay(async ({ d, send, relaySends, operations }) => {
    await send(DISPOSED);
    await send(DISPOSED);
    const listed = operations.rows;
    let resume;
    const paused = new Promise((resolve) => { resume = resolve; });
    let reading;
    const read = new Promise((resolve) => { reading = resolve; });
    const late = sendAsPeer(d, TARGET, 'hello', 'immediate', { ...operations, rows: async (...a) => { reading(); await paused; return listed(...a); } });
    await read;
    assert.equal((await send()).from_session_id, FRESH);
    resume();
    const r = await late;
    assert.equal(r.delivery_state, 'not_sent');
    assert.equal(r.from_session_id, CHAT_SESSION);
    assert.match(r.error, /handed off/);
    assert.deepEqual(relaySends, { [CHAT_SESSION]: 2, [FRESH]: 1 });
  });
});

test('if the app will not make a fresh relay, the handoff is undone and tried again on the next send', async () => {
  await withStuckRelay(async ({ d, send, relaySends, operations, failures, record }) => {
    await send(DISPOSED);
    await send(DISPOSED);
    const make = operations.create;
    operations.create = async () => ({ ok: false, error: 'app starting' });
    await assert.rejects(send(), /would not make/);
    assert.equal(storedRelay(d), CHAT_SESSION);
    assert.equal(fs.existsSync(path.join(d.state, `identity.retired-${CHAT_SESSION}.json`)), false);
    assert.equal(fs.existsSync(record), true);
    assert.equal(fs.existsSync(failures), true);
    operations.create = make;
    assert.equal((await send()).from_session_id, FRESH);
    assert.deepEqual(relaySends, { [CHAT_SESSION]: 2, [FRESH]: 1 });
  });
});

// A session that took over TARGET's job: Shepherd's lineage records it, and the sidebar lists it.
const SUCCESSOR = 'c3000000-0000-4000-8000-000000000003';
const successor = { id: SUCCESSOR, name: 'Target (2)', isRunning: false, updatedAt: new Date().toISOString() };
const recordSuccession = (d, from = TARGET, to = SUCCESSOR) => fs.writeFileSync(path.join(d.state, 'lineage.json'),
  JSON.stringify({ sessions: { [to]: { predecessor: from, marker: 'structured', at: new Date().toISOString() } } }));
const relayRecord = (d) => JSON.parse(fs.readFileSync(path.join(d.state, `relay-${CHAT_SESSION}.json`), 'utf8'));

test('the turn that consumed a relay prompt is final once it ends', () => {
  const args = { session_id: TARGET, message: 'hello' };
  const prompt = relayRequest(args, 'request-1');
  const at = new Date().toISOString();
  const line = (type, data = {}) => JSON.stringify({ type, timestamp: at, data });
  const call = (id, a) => [line('tool.execution_start', { toolCallId: id, toolName: 'send_session_message', arguments: a }), line('tool.execution_complete', { toolCallId: id, success: true })];
  const outcome = (body, successors) => relayOutcome([line('user.message', { content: prompt }), line('assistant.turn_start'), ...body], args, 0, new Map(), { prompt, phase: null, successors });
  const toSuccessor = call('s', { session_id: SUCCESSOR, message: 'hello' });

  const moved = outcome([...toSuccessor, line('assistant.turn_end')], new Set([SUCCESSOR]));
  assert.equal(moved.state, 'sent');
  assert.equal(moved.successor, SUCCESSOR);
  assert.match(moved.note, new RegExp(`${SUCCESSOR}.*succeeds ${TARGET}`));

  for (const [name, body] of [
    ['no call', [line('assistant.message', { content: 'I cannot do that' })]],
    ['a different message', call('x', { session_id: TARGET, message: 'other' })],
    ['an unrecorded successor', toSuccessor],
    ['another session', call('y', { session_id: 'd4000000-0000-4000-8000-000000000004', message: 'hello' })],
  ]) {
    const r = outcome([...body, line('assistant.turn_end')], new Set());
    assert.equal(r.state, 'failed', name);
    assert.equal(r.final, true, name);
    assert.match(r.error, /the relay's turn ended without/, name);
  }

  assert.equal(outcome(toSuccessor, new Set([SUCCESSOR])).state, 'pending', 'an unfinished turn stays pending');
  assert.equal(outcome([], new Set()).state, 'pending');
});

test('a relay run that continues past a tool-calling step is final only when the run ends', () => {
  const args = { session_id: TARGET, message: 'hello' };
  const prompt = relayRequest(args, 'request-1');
  const at = new Date().toISOString();
  const line = (type, data = {}) => JSON.stringify({ type, timestamp: at, data });
  const run = { interactionId: 'run-1' };
  const lines = [line('user.message', { content: prompt, interactionId: 'run-1' }), line('assistant.turn_start', { turnId: '0', ...run }),
    line('assistant.message', { content: '', toolRequests: [{ name: 'report_intent' }] }),
    line('tool.execution_start', { toolCallId: 'i', toolName: 'report_intent', arguments: {} }), line('tool.execution_complete', { toolCallId: 'i', success: true }),
    line('assistant.turn_end', { turnId: '0' })];
  const request = () => ({ prompt, phase: null });
  assert.equal(relayOutcome(lines, args, 0, new Map(), request()).state, 'pending', 'the run may still make the call');
  const exact = [line('assistant.turn_start', { turnId: '1', ...run }),
    line('tool.execution_start', { toolCallId: 's', toolName: 'send_session_message', arguments: args }), line('tool.execution_complete', { toolCallId: 's', success: true }),
    line('assistant.turn_end', { turnId: '1' })];
  assert.equal(relayOutcome([...lines, ...exact], args, 0, new Map(), request()).state, 'sent', 'a later step of the same run counts');
  const finished = [line('assistant.turn_start', { turnId: '1', ...run }), line('assistant.message', { content: 'done' }), line('assistant.turn_end', { turnId: '1' })];
  assert.equal(relayOutcome([...lines, ...finished], args, 0, new Map(), request()).state, 'failed', 'a step without tool calls ends the run');
  const next = [line('user.message', { content: 'Another prompt' }), line('assistant.turn_start', { turnId: '0', interactionId: 'run-2' }),
    line('tool.execution_start', { toolCallId: 'n', toolName: 'send_session_message', arguments: args }), line('tool.execution_complete', { toolCallId: 'n', success: true })];
  assert.equal(relayOutcome([...lines, ...next], args, 0, new Map(), request()).state, 'failed', 'another run ends it, and its call does not count');
});

test('a relay that sent the message to the target\'s recorded successor counts as sent and frees the relay', async () => {
  await withPeer(async ({ d, start, end, append, operations, sends, onSend }) => {
    assert.equal((await sendAsPeer(d, TARGET, 'hello', 'immediate', operations)).delivery_state, 'unknown');
    recordSuccession(d);
    operations.rows = async () => [target, successor, { id: CHAT_SESSION, name: 'Ouroboros', state: 'idle' }];
    start('moved', { session_id: SUCCESSOR, message: 'hello' });
    end('moved');
    append('assistant.turn_end', {});
    const logged = [];
    d.log = (line) => logged.push(line);
    const again = await sendAsPeer({ ...d }, TARGET, 'hello', 'immediate', operations);
    assert.equal(again.delivery_state, 'accepted', again.error);
    assert.equal(again.session_id, SUCCESSOR);
    assert.equal(sends(), 1, 'the message the successor already has is not sent again');
    let n = 0;
    onSend(async () => { n += 1; start('next', { session_id: SUCCESSOR, message: 'next' }); end('next'); return { ok: true }; });
    const next = await sendAsPeer({ ...d }, TARGET, 'next', 'immediate', operations);
    assert.equal(next.delivery_state, 'accepted', next.error);
    assert.equal(n, 1);
    assert.ok(logged.some((line) => line.includes(`sent request`) && line.includes(SUCCESSOR)), logged.join('\n'));
  });
});

test('a consumed relay turn with no send or a different message fails and unblocks the next send', async () => {
  for (const how of ['no send', 'different message']) {
    await withPeer(async ({ d, start, end, append, operations, sends, onSend }) => {
      assert.equal((await sendAsPeer(d, TARGET, 'hello', 'immediate', operations)).delivery_state, 'unknown', how);
      if (how === 'no send') append('assistant.message', { content: 'I will not send that' });
      else { start('altered', { session_id: TARGET, message: 'Hello!' }); end('altered'); }
      append('assistant.turn_end', {});
      const logged = [];
      d.log = (line) => logged.push(line);
      let n = 0;
      onSend(async () => { n += 1; start('retry'); end('retry'); return { ok: true }; });
      const retry = await sendAsPeer({ ...d }, TARGET, 'hello', 'immediate', operations);
      assert.equal(retry.delivery_state, 'accepted', `${how}: ${retry.error}`);
      assert.equal(sends(), 1, how);
      assert.equal(n, 1, how);
      assert.equal(logged.length, 1, how);
      assert.match(logged[0], new RegExp(`relay ${CHAT_SESSION}: request .* for ${TARGET} failed: the relay's turn ended without`), how);
    });
  }
});

test('a relay turn that ends without the call while Shepherd waits fails at once and leaves no record', async () => {
  await withPeer(async ({ d, append, operations, onSend, start, end }) => {
    let n = 0;
    onSend(async () => { n += 1; append('assistant.message', { content: 'No.' }); append('assistant.turn_end', {}); return { ok: true }; });
    let slept = 0;
    const sleep = d.sleep;
    d.sleep = async (ms) => { slept += 1; await sleep(ms); };
    const r = await sendAsPeer(d, TARGET, 'hello', 'immediate', operations);
    assert.equal(r.ok, false);
    assert.equal(r.delivery_state, 'unknown');
    assert.match(r.error, /the relay's turn ended without/);
    assert.match(r.error, /free/);
    assert.equal(slept, 0, 'no wait for the deadline');
    assert.equal(fs.existsSync(path.join(d.state, `relay-${CHAT_SESSION}.json`)), false);
    onSend(async () => { n += 1; start('next'); end('next'); return { ok: true }; });
    assert.equal((await sendAsPeer({ ...d }, TARGET, 'hello', 'immediate', operations)).delivery_state, 'accepted');
    assert.equal(n, 2);
  });
});

test('a successor send in a turn that has not ended keeps the request pending', async () => {
  await withPeer(async ({ d, start, end, operations, sends }) => {
    await sendAsPeer(d, TARGET, 'hello', 'immediate', operations);
    recordSuccession(d);
    operations.rows = async () => [target, successor, { id: CHAT_SESSION, name: 'Ouroboros', state: 'idle' }];
    start('moved', { session_id: SUCCESSOR, message: 'hello' });
    end('moved');
    const next = await sendAsPeer({ ...d }, TARGET, 'next', 'immediate', operations);
    assert.equal(next.delivery_state, 'not_sent');
    assert.match(next.error, /unresolved/);
    assert.equal(sends(), 1);
  });
});

test('a relay to a session that has been handed off goes to its newest live successor', async () => {
  await withPeer(async ({ d, operations, onSend, start, end }) => {
    recordSuccession(d);
    operations.rows = async () => [target, successor, { id: CHAT_SESSION, name: 'Ouroboros', state: 'idle' }];
    let prompt, record;
    const deliver = operations.deliver;
    operations.deliver = async (...a) => { prompt = a[2]; record = relayRecord(d); return deliver(...a); };
    onSend(async () => { start('s', { session_id: SUCCESSOR, message: 'hello' }); end('s'); return { ok: true }; });
    const logged = [];
    d.log = (line) => logged.push(line);
    const r = await sendAsPeer(d, TARGET, 'hello', 'immediate', operations);
    assert.equal(r.delivery_state, 'accepted', r.error);
    assert.equal(r.session_id, SUCCESSOR);
    assert.equal(r.requested_session_id, TARGET);
    assert.deepEqual(JSON.parse(prompt.split('\n').at(-1)), { session_id: SUCCESSOR, message: 'hello' });
    assert.equal(record.target, SUCCESSOR);
    assert.equal(record.requested, TARGET);
    assert.equal(logged.length, 1);
    assert.match(logged[0], new RegExp(`${TARGET}.*succeeded by ${SUCCESSOR}`));
  });
});

test('a relay target with no live successor is relayed to as named', async () => {
  for (const how of ['none', 'not listed', 'follow: false']) {
    await withPeer(async ({ d, operations, onSend, start, end }) => {
      if (how !== 'none') recordSuccession(d);
      if (how === 'follow: false') operations.rows = async () => [target, successor, { id: CHAT_SESSION, name: 'Ouroboros', state: 'idle' }];
      let prompt, record;
      const deliver = operations.deliver;
      operations.deliver = async (...a) => { prompt = a[2]; record = relayRecord(d); return deliver(...a); };
      onSend(async () => { start('s'); end('s'); return { ok: true }; });
      const logged = [];
      d.log = (line) => logged.push(line);
      const r = await sendAsPeer(d, TARGET, 'hello', 'immediate', { ...operations, follow: how !== 'follow: false' });
      assert.equal(r.delivery_state, 'accepted', `${how}: ${r.error}`);
      assert.equal(r.session_id, TARGET, how);
      assert.equal(r.requested_session_id, undefined, how);
      assert.equal(JSON.parse(prompt.split('\n').at(-1)).session_id, TARGET, how);
      assert.equal(record.target, TARGET, how);
      assert.equal(record.requested, TARGET, how);
      assert.deepEqual(logged, [], how);
    });
  }
});

test('send reports the successor a handed-off session\'s message was relayed to', async () => {
  const workspaces = [{ id: 'w2', name: 'Target (2)', workspaceType: 'worktree', session: { sessionId: SUCCESSOR, isRunning: false, updatedAt: successor.updatedAt, executionLocation: 'local' } }];
  await withRelay('ok', async ({ d, app }) => {
    fs.mkdirSync(d.state, { recursive: true });
    fs.writeFileSync(path.join(d.state, 'identity.json'), JSON.stringify({ session_id: CHAT_SESSION }));
    recordSuccession(d);
    d.log = () => {};
    const r = await send(d, { session_id: TARGET, message: 'hello' });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.session_id, SUCCESSOR);
    assert.equal(r.name, 'Target (2)');
    assert.equal(r.followed_from, TARGET);
    assert.match(r.note, /successor/);
    const relayed = app.received.find((m) => m.type === 'send_message' && m.session_id === CHAT_SESSION);
    assert.equal(JSON.parse(relayed.prompt.split('\n').at(-1)).session_id, SUCCESSOR);
  }, null, { workspaces });
});
