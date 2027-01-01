// Messages to a command-line session: a pretend app that does not list it, a pretend process table, and the real hook.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installCliHook, tendCliMail } from '../src/cli-mail.mjs';
import { deps } from '../src/index.mjs';
import { runOperation, send } from '../src/operate.mjs';
import { startFakeApp } from './fake-app.mjs';
import { copilotReplies } from './fake-copilot.mjs';

const ID = 'c1000000-0000-4000-8000-000000000001';
const PID = 4242;

async function withCli(fn, { startedAfterHook = 5000 } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "shepherd-cli's-"));
  const home = path.join(base, 'home');
  const app = await startFakeApp(home, { reply: copilotReplies({ workspaces: [], chats: [], projects: [] }) });
  const installed = Date.now() - 60_000;
  const processes = [{ pid: PID, startMs: installed + startedAfterHook }];
  const d = { ...deps({ copilotHome: home, state: path.join(base, 'state') }), sendWaitMs: 1500, isRunning: (pid) => processes.some((p) => p.pid === pid),
    readProcessField: async (pid) => new Date(processes.find((p) => p.pid === pid).startMs).toISOString() };
  const folder = path.join(home, 'session-state', ID);
  const history = path.join(folder, 'events.jsonl');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, `inuse.${PID}.lock`), '');
  const log = (type, data, more = {}) => fs.appendFileSync(history, `${JSON.stringify({ type, data, timestamp: new Date().toISOString(), ...more })}\n`);
  log('session.start', { sessionId: ID });
  installCliHook(d, { node: process.execPath, now: installed });
  const hook = (event, call = {}) => {
    const { hooks } = JSON.parse(fs.readFileSync(path.join(home, 'hooks', 'shepherd.json'), 'utf8'));
    return JSON.parse(execFileSync('bash', ['--norc', '--noprofile', '-c', hooks[event][0].bash], { input: JSON.stringify({ sessionId: ID, ...call }), encoding: 'utf8' }));
  };
  const state = async (ref) => (await runOperation('messages', { session_id: ID, request_id: ref }, d)).receipt_state;
  try { return await fn({ d, app, log, hook, state, processes }); } finally {
    await app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
}

test('the installed hook tells a session of a block written while it runs, once, and leaves its mail alone', () => withCli(async ({ d, hook }) => {
  const blocks = path.join(d.state, 'cloud-blocks.json');
  const quiet = () => assert.deepEqual(hook('postToolUse', { toolName: 'bash' }), {});
  assert.deepEqual(hook('userPromptSubmitted', { prompt: 'Go' }), {});
  quiet();
  fs.writeFileSync(blocks, JSON.stringify([{ owner: 'example', reason: 'spent', until: Date.now() + 86400000 }]));
  assert.match(hook('postToolUse', { toolName: 'bash' }).additionalContext, /cloud is closed.*example's repositories.*local session/i);
  quiet();
  assert.deepEqual(hook('userPromptSubmitted', { prompt: 'Go on' }), {});
  await send(d, { session_id: ID, message: 'Hello' });
  assert.deepEqual(hook('postToolUse', { toolName: 'bash', agentId: 'sub' }), {}, 'a subagent leaves the mail');
  const mail = hook('postToolUse').additionalContext;
  assert.match(mail, /Hello/);
  assert.doesNotMatch(mail, /cloud is closed/i, 'told once');
  // A look at a session says nothing new, so it doesn't put off the reminder.
  const file = path.join(d.state, 'cloud-shown', ID), before = fs.statSync(file).mtimeMs;
  assert.deepEqual(hook('postToolUse', { toolName: 'get_session' }), {});
  assert.equal(fs.statSync(file).mtimeMs, before);
  // Told again after six hours and when the closure changes, but not when the file is only written again.
  const told = path.join(d.state, 'cloud-shown', ID);
  const old = new Date(Date.now() - 7 * 3600000);
  fs.utimesSync(blocks, new Date(old - 3600000), new Date(old - 3600000));
  fs.writeFileSync(told, JSON.stringify({ ...JSON.parse(fs.readFileSync(told, 'utf8')), at: old.getTime() }));
  fs.utimesSync(told, old, old);
  assert.match(hook('userPromptSubmitted', { prompt: 'And now' }).additionalContext, /cloud is closed/i);
  fs.utimesSync(blocks, new Date(Date.now() + 1000), new Date(Date.now() + 1000));
  quiet();
  fs.writeFileSync(blocks, JSON.stringify([{ owner: 'example', reason: 'spent', until: Date.now() + 2 * 86400000 }]));
  assert.match(hook('postToolUse', { toolName: 'bash' }).additionalContext, /cloud is closed/i);
  fs.writeFileSync(blocks, '[]');
  assert.match(hook('postToolUse', { toolName: 'bash' }).additionalContext, /closure.*is over.*shepherd place/i);
  quiet();
}));

test('one tool call can bring both its mail and the cloud line, and a missing release leaves the answer alone', () => withCli(async ({ d, hook }) => {
  const blocks = path.join(d.state, 'cloud-blocks.json');
  fs.writeFileSync(blocks, JSON.stringify([{ owner: 'example', reason: 'spent', until: Date.now() + 86400000 }]));
  await send(d, { session_id: ID, message: 'Hello' });
  assert.match(hook('postToolUse', { toolName: 'bash', agentId: 'sub' }).additionalContext, /^Cloud is closed(?![\s\S]*Hello)/, 'mail waiting for the session does not hide the line from its subagent');
  fs.rmSync(path.join(d.state, 'cloud-shown'), { recursive: true });
  const both = hook('postToolUse', { toolName: 'bash' }).additionalContext;
  assert.match(both, /^Cloud is closed[\s\S]*Hello[\s\S]*<!-- shepherd-request: \S+ -->$/, 'the mail ends the text, so a cut would show');
  assert.deepEqual(hook('postToolUse', { toolName: 'bash' }), {});
  // A message with no room beside it goes alone, and the cloud line comes at the next call.
  fs.rmSync(path.join(d.state, 'cloud-shown'), { recursive: true });
  await send(d, { session_id: ID, message: 'y'.repeat(8800) });
  assert.doesNotMatch(hook('postToolUse', { toolName: 'bash' }).additionalContext, /cloud is closed/i);
  assert.match(hook('postToolUse', { toolName: 'bash' }).additionalContext, /cloud is closed/i);
  fs.writeFileSync(path.join(d.state, 'cli-mail', 'cloud-hook.mjs'), "await import('./gone.mjs');\n");
  fs.rmSync(path.join(d.state, 'cloud-shown'), { recursive: true });
  assert.deepEqual(hook('postToolUse', { toolName: 'bash' }), {});
}));

test('a cloud hook that hangs does not hold up the mail', () => withCli(async ({ d, hook }) => {
  fs.writeFileSync(path.join(d.state, 'cloud-blocks.json'), '[]');
  await send(d, { session_id: ID, message: 'Hello' });
  fs.writeFileSync(path.join(d.state, 'cli-mail', 'cloud-hook.mjs'), 'setInterval(() => {}, 1000);\n');
  assert.match(hook('postToolUse', { toolName: 'bash' }).additionalContext, /Hello/);
}));

test('send leaves a message a running command-line session reads after its tool call, and says when it was read', () => withCli(async ({ d, app, log, hook, state }) => {
  const sent = await send(d, { session_id: ID.slice(0, 8), message: 'The plan changed' });
  assert.deepEqual([sent.ok, sent.status, sent.delivery_state, sent.receipt_state, sent.session_id], [true, 'queued', 'accepted', 'queued', ID]);
  assert.equal(sent.next, `shepherd messages ${ID} --request-id ${sent.request_id}`);
  assert.equal(app.received.filter((r) => r.type === 'send_message').length, 0);

  assert.deepEqual(hook('postToolUse', { agentId: 'sub' }), {}, 'a subagent does not take it');
  assert.deepEqual(hook('postToolUse', { sessionId: 'someone-else', toolResult: 'x'.repeat(1 << 20) }), {}, 'it reads a large input it does not need');
  const { hooks } = JSON.parse(fs.readFileSync(path.join(d.copilotHome, 'hooks', 'shepherd.json'), 'utf8'));
  for (const [event, list] of Object.entries(hooks)) {
    assert.equal(list.length, 1, `${event} runs one hook`);
    assert.match(list[0].bash, /^IFS= read -r -d '' /, `${event} reads its input before it starts anything`);
  }
  // The shell takes the start of a large input and cat the rest, and nothing between them is lost.
  const echo = `${hooks.agentStop[0].bash.split('; ')[0]}; printf %s "$call" | wc -c`;
  for (const size of [1, 511, 16383, 16384, 16385, 300000]) assert.equal(Number(execFileSync('bash', ['-c', echo], { input: 'é'.repeat(size), encoding: 'utf8', env: { ...process.env, LC_ALL: 'en_US.UTF-8' } })), 2 * size);
  const { additionalContext } = hook('postToolUse');
  assert.match(additionalContext, /not the owner[\s\S]*The plan changed/);
  assert.deepEqual(hook('postToolUse'), {}, 'it arrives once');

  assert.equal(await state(sent.request_id), 'queued', 'handed over is not read');
  log('tool.execution_complete', { result: { content: additionalContext.slice(0, -10) } });
  log('assistant.message', { content: 'Only part of it' });
  assert.equal(await state(sent.request_id), 'queued', 'a cut-off message is not read');
  log('tool.execution_complete', { result: { content: additionalContext } });
  log('assistant.message', { content: 'subagent' }, { agentId: 'sub' });
  assert.equal(await state(sent.request_id), 'queued');
  log('assistant.message', { content: 'Changing course' });
  assert.equal(await state(sent.request_id), 'received');
}));

test('a session about to finish gets the message before it does', () => withCli(async ({ d, hook }) => {
  await send(d, { session_id: ID, message: 'One more thing' });
  const out = hook('agentStop');
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /One more thing/);
}));

test('an ended session is called ended, and a message it never read is not called received', () => withCli(async ({ d, state, processes, hook }) => {
  const sent = await send(d, { session_id: ID, message: 'Too late' });
  processes.length = 0;
  assert.equal(await state(sent.request_id), 'not_observed');
  processes.push({ pid: PID, startMs: Date.now() - 30_000 });
  assert.deepEqual(hook('postToolUse'), {}, 'a resumed session does not get it');
  assert.equal(await state(sent.request_id), 'not_observed');
  processes.length = 0;
  const after = await send(d, { session_id: ID, message: 'Anyone there?' });
  assert.deepEqual([after.ok, after.status, after.delivery_state, after.session_id], [false, 'failed', 'not_sent', ID]);
  assert.match(after.error, /has ended/);
  processes.push({ pid: PID, startMs: Date.now() + 60_000 });
  assert.match((await send(d, { session_id: ID, message: 'Anyone?' })).error, /has ended/, 'a new process with the old number is not it');
}));

test('a session that started before the hook is told apart, and --wait is refused with the way to check', async () => {
  await withCli(async ({ d }) => {
    const out = await send(d, { session_id: ID, message: 'Hello' });
    assert.equal(out.delivery_state, 'not_sent');
    assert.match(out.error, /started before Shepherd's hook/);
  }, { startedAfterHook: -5000 });
  await withCli(async ({ d }) => {
    const out = await send(d, { session_id: ID, message: 'Hello', wait: true });
    assert.deepEqual([out.delivery_state, out.reply_state], ['not_sent', undefined]);
    assert.match(out.error, /without --wait/);
  });
});

test('a running command-line session is reached while the app does not answer', () => withCli(async ({ d, app, hook, processes }) => {
  await app.close();
  const known = await send({ ...d, sql: async () => [{ sessionId: ID, id: ID, session_id: ID }] }, { session_id: ID, message: 'Hello' });
  assert.equal(known.delivery_state, 'not_sent', 'a session the app knows waits for the app');
  const sent = await send({ ...d, sql: async () => [] }, { session_id: ID, message: 'Hello' });
  assert.equal(sent.receipt_state, 'queued');
  assert.match(hook('postToolUse').additionalContext, /Hello/);
  const noDatabase = { ...d, sql: async () => { throw Object.assign(new Error('no database'), { code: 'no-database' }); } };
  assert.equal((await send(noDatabase, { session_id: ID, message: 'Hello again' })).receipt_state, 'queued');
  processes.length = 0;
  assert.match((await send({ ...d, sql: async () => [] }, { session_id: ID, message: 'Hello' })).error, /has ended/);
  assert.match((await send(noDatabase, { session_id: ID, message: 'Hello' })).error, /sidebar-unlisted/, 'with no database, the app\'s reason stands');
}));

test('a message Copilot would cut off is refused whole', () => withCli(async ({ d, hook }) => {
  const out = await send(d, { session_id: ID, message: 'é'.repeat(5200) });
  assert.equal(out.delivery_state, 'not_sent');
  assert.match(out.error, /too long[\s\S]*file/);
  assert.deepEqual(hook('postToolUse'), {});
}));

test('a repeated key leaves one message, and a claim a killed hook left goes back', () => withCli(async ({ d, hook }) => {
  const args = { session_id: ID, message: 'Once', idempotency_key: 'k1' };
  const first = await send(d, args);
  const again = await send(d, args);
  assert.deepEqual([again.reused, again.request_id, again.receipt_state], [true, first.request_id, 'queued']);
  const box = (name) => path.join(d.state, 'cli-mail', name);
  const [name, ...rest] = fs.readdirSync(box('waiting'));
  assert.equal(rest.length, 0);
  fs.renameSync(path.join(box('waiting'), name), path.join(box('claimed'), name));
  await tendCliMail(d);
  assert.deepEqual(hook('postToolUse'), {}, 'a fresh claim is left alone');
  const old = new Date(Date.now() - 10 * 60_000);
  fs.utimesSync(path.join(box('claimed'), name), old, old);
  await tendCliMail(d);
  assert.match(hook('postToolUse').additionalContext, /Once/);
}));
