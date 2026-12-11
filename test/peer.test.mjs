// A message to a session goes out as a peer message from Ouroboros' own chat, formatted so a `~` never strikes text through.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deps } from '../src/index.mjs';
import { send, deliver, create, RELAYED_LABEL } from '../src/operate.mjs';
import { relayOutcome, relayArgs, sendAsPeer } from '../src/peer.mjs';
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
async function withRelay(relay, fn, sendReply = null) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-peer-'));
  const home = path.join(root, 'app');
  const chats = [{ id: CHAT_SESSION, title: 'Ouroboros', updatedAt: new Date().toISOString() }];
  const base = copilotReplies({ chats, workspaces: [{ id: 'w1', name: 'Target', workspaceType: 'worktree', session: { sessionId: TARGET, isRunning: false, updatedAt: target.updatedAt, executionLocation: 'local' } }] });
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
    const r = await send(d, { session_id: TARGET, message: 'Look in ~/Library/Caches/shepherd and ~/Library/Logs' });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.from, 'Ouroboros');
    assert.equal(r.from_session_id, CHAT_SESSION);
    assert.equal(r.message, 'Look in `~/Library/Caches/shepherd` and `~/Library/Logs`');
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
  const operations = {
    rows: async () => [target, { id: CHAT_SESSION, name: 'Ouroboros', state: 'idle' }],
    create: async () => { throw new Error('must not replace the identity'); },
    deliver: async () => { sends += 1; return { ok: true }; },
  };
  try { await fn({ d, file, append, start, end, operations, sends: () => sends }); }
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
  await withPeer(async ({ d, file, append, start, end, operations }) => {
    fs.truncateSync(file, 331 * 1024 * 1024);
    fs.appendFileSync(file, '\n');
    operations.deliver = async () => {
      start('new');
      return { ok: true };
    };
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
  await withPeer(async ({ d, file, end, operations }) => {
    d.now = () => Date.now();
    d.relayWaitMs = 100;
    const line = JSON.stringify({ type: 'tool.execution_start', timestamp: new Date().toISOString(), data: { toolCallId: 'partial', toolName: 'send_session_message', arguments: { session_id: TARGET, message: 'hello' } } });
    operations.deliver = async () => { fs.appendFileSync(file, line.slice(0, 40)); return { ok: true }; };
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
    await withPeer(async ({ d, start, end, operations }) => {
      operations.deliver = async () => { start('new'); end('new', result); return { ok: true }; };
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
  await withPeer(async ({ d, operations, start, end }) => {
    let unblock;
    let dispatched;
    const entered = new Promise((resolve) => { dispatched = resolve; });
    const release = new Promise((resolve) => { unblock = resolve; });
    let calls = 0;
    operations.deliver = async () => {
      calls += 1;
      dispatched();
      await release;
      start(`call-${calls}`);
      end(`call-${calls}`);
      return { ok: true };
    };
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

test('the identity chat is never archived, and the retire watch leaves it out', async () => {
  await withRelay('ok', async ({ d }) => {
    fs.mkdirSync(d.state, { recursive: true });
    fs.writeFileSync(path.join(d.state, 'identity.json'), JSON.stringify({ session_id: CHAT_SESSION }));
    assert.deepEqual(await archive(d, { id: CHAT_SESSION }), { ok: false, error: "Ouroboros' own chat is the sender of its peer messages and is never archived" });
    const out = await watchRetire(d, { apply: true });
    assert.deepEqual(out.retire.filter((e) => e.id === CHAT_SESSION), []);
  });
});

test('an unresolved request settles itself once its call ends or the relay shut down before it arrived', async () => {
  for (const how of ['sent', 'refused', 'shutdown']) {
    await withPeer(async ({ d, start, end, append, operations, sends }) => {
      const first = await sendAsPeer(d, TARGET, 'hello', 'immediate', operations);
      assert.equal(first.delivery_state, 'unknown');
      if (how === 'shutdown') append('session.shutdown', {});
      else {
        start('late');
        if (how === 'sent') end('late');
        else append('tool.execution_complete', { toolCallId: 'late', success: false, error: { message: 'session is archived' } });
      }
      let n = 0;
      operations.deliver = async () => { n += 1; start(`next-${n}`); end(`next-${n}`); return { ok: true }; };
      const next = await sendAsPeer({ ...d }, TARGET, 'hello', 'immediate', operations);
      assert.equal(next.ok, true, `${how}: ${next.error}`);
      assert.equal(sends(), 1);
      assert.equal(n, 1);
    });
  }
});

test('a request that reached the relay before it shut down, or is still running, stays unresolved', async () => {
  for (const how of ['arrived', 'running']) {
    await withPeer(async ({ d, start, append, operations, sends }) => {
      await sendAsPeer(d, TARGET, 'hello', 'immediate', operations);
      if (how === 'arrived') {
        append('user.message', { content: 'Relay request. Call the send_session_message tool exactly once' });
        append('session.shutdown', {});
      } else start('late');
      const next = await sendAsPeer({ ...d }, TARGET, 'hello', 'immediate', operations);
      assert.equal(next.delivery_state, 'not_sent', how);
      assert.match(next.error, /unresolved/);
      assert.equal(sends(), 1);
    });
  }
});

test('a request that never reached a relay whose process stopped is settled after ten minutes, not before, and never while it runs', async () => {
  for (const [how, row, wait, settles] of [['stopped', 'idle', 11, true], ['too soon', 'idle', 5, false], ['running', 'working', 11, false]]) {
    await withPeer(async ({ d, start, end, append, operations, sends }) => {
      const first = await sendAsPeer(d, TARGET, 'hello', 'immediate', operations);
      assert.equal(first.delivery_state, 'unknown');
      append('session.resume', {});
      const base = d.now();
      d.now = () => base + wait * 60_000;
      // The shape rows() really gives (src/rows.mjs): isRunning, and state 'working' during a turn.
      operations.rows = async () => [target, { id: CHAT_SESSION, name: 'Ouroboros', kind: 'workspace', state: row, isRunning: row === 'working' }];
      let n = 0;
      operations.deliver = async () => { n += 1; start(`next-${n}`); end(`next-${n}`); return { ok: true }; };
      const next = await sendAsPeer({ ...d }, TARGET, 'hello', 'immediate', operations);
      assert.equal(next.ok, settles, `${how}: ${next.error}`);
      assert.equal(n, settles ? 1 : 0, how);
      assert.equal(sends(), 1);
    });
  }
});
