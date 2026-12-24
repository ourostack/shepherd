// The agent verbs of `shepherd`: their arguments (flags, or one JSON object on stdin), and one run per verb through the real CLI
// against the pretend app, checking that --json prints one JSON result.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { toolArgs } from '../src/agent-cli.mjs';
import { cliShim } from '../src/install.mjs';
import { startFakeApp } from './fake-app.mjs';
import { CHAT_SESSION, WORKSPACE_SESSION, copilotReplies } from './fake-copilot.mjs';
import { writeHistory } from './fake-sidebar.mjs';

const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'shepherd.mjs');
const IDLE = 'a3000000-0000-4000-8000-000000000003';
const WORKING = 'a1000000-0000-4000-8000-000000000001';
const WAITING = 'a2000000-0000-4000-8000-000000000002';
const PLANNING = 'a5000000-0000-4000-8000-000000000005';

const at = (msAgo) => Date.now() - msAgo;
const lane = (id, sessionId, over = {}) => ({
  id, name: `Lane ${id}`, branch: 'lane-branch', workspaceType: 'worktree', checkoutBindings: [{ repoFullName: 'example/project' }],
  session: { sessionId, isRunning: false, updatedAt: new Date(at(60_000)).toISOString(), executionLocation: 'local' }, ...over,
});

// The CLI as a child process (async, so the in-process app can answer it), with HOME in the test's folder for its state.
const ACTIONS = ['send', 'create', 'answer', 'plan', 'archive', 'automation', 'run-workflow'];
function cli(args, { home, stdin = null, why = true, env = {}, started }) {
  const argv = why && ACTIONS.includes(args[0]) ? [...args, '--why', 'a test asked for it'] : args;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, ...argv], { env: { ...process.env, HOME: home, ...env } });
    started?.(child);
    let stdout = '', stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('close', (status, signal) => resolve({ status, signal, stdout, stderr }));
    child.stdin.end(stdin ?? '');
  });
}

// An app with a sidebar of four sessions and their histories, a project, and a question and a plan the tracker heard.
async function withApp(fn, { refuse = [], reply = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-agent-cli-'));
  const home = path.join(root, 'home');
  const appHome = path.join(root, 'app');
  const workspaces = [lane('w-idle', IDLE, { coordinatingCreatorSessionId: WORKING }), lane('w-work', WORKING, { session: { sessionId: WORKING, isRunning: true, updatedAt: new Date(at(1000)).toISOString(), executionLocation: 'local' } }), lane('w-wait', WAITING), lane('w-plan', PLANNING)];
  const base = copilotReplies({ workspaces, projects: [{ id: 'proj-1', name: 'Shepherd' }], refuse });
  const app = await startFakeApp(appHome, { reply: (m) => reply?.(m, appHome) ?? base(m) });
  writeHistory(appHome, IDLE, [{ type: 'user.message', data: { content: 'Carry on.' }, at: at(120_000) }, { type: 'assistant.message', data: { content: 'Done.' }, at: at(110_000) }, { type: 'assistant.turn_end', data: {}, at: at(100_000) }]);
  writeHistory(appHome, WORKING, [{ type: 'user.message', data: { content: 'Work.' }, at: at(30_000) }, { type: 'assistant.turn_start', data: {}, at: at(20_000) }]);
  writeHistory(appHome, WAITING, [{ type: 'assistant.message', data: { toolRequests: [{ name: 'ask_user' }] }, at: at(80_000) }, { type: 'tool.execution_start', data: { toolCallId: 'c1', toolName: 'ask_user' }, at: at(70_000) }]);
  writeHistory(appHome, PLANNING, [{ type: 'tool.execution_start', data: { toolCallId: 'p1', toolName: 'exit_plan_mode' }, at: at(70_000) }]);
  const state = path.join(home, 'Library', 'Caches', 'shepherd');
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, 'pending.json'), JSON.stringify({
    [WAITING]: { kind: 'input', requestId: 'q1', choices: ['main'], at: new Date().toISOString() },
    [PLANNING]: { kind: 'plan', requestId: 'pl1', actions: ['go'], at: new Date().toISOString() },
  }));
  try { return await fn({ appHome, home, app, state }); } finally {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const json = (r) => JSON.parse(r.stdout);

test('toolArgs reads flags into the tool argument names, and kickoff flags into kickoff', () => {
  const p = toolArgs('send', { id: IDLE, message: 'hi', delivery: 'enqueue' });
  assert.deepEqual(p, { session_id: IDLE, message: 'hi', delivery_mode: 'enqueue' });
  const c = toolArgs('create', { project: 'Shepherd', prompt: 'go', mode: 'plan', branch: 'feature-x', 'context-tier': 'long_context' });
  assert.deepEqual(c, { project_id: 'Shepherd', branch_name: 'feature-x', kickoff: { prompt: 'go', mode: 'plan', context_tier: 'long_context' } });
  assert.equal(toolArgs('plan', { id: IDLE, approved: 'false' }).approved, false);
});

test('toolArgs reads one JSON object from --input, and a flag wins over the input', () => {
  const input = JSON.stringify({ session_id: IDLE, message: 'from input', delivery_mode: 'immediate' });
  assert.deepEqual(toolArgs('send', { input, delivery: 'enqueue' }), { session_id: IDLE, message: 'from input', delivery_mode: 'enqueue' });
  assert.deepEqual(toolArgs('send', { input: JSON.stringify({ session_id: IDLE, message: 'm', delivery: 'enqueue', 'as-user': true }) }), { session_id: IDLE, message: 'm', delivery_mode: 'enqueue', as_user: true }, 'a flag\'s own name is taken for its key');
  const c = toolArgs('create', { input: JSON.stringify({ project_id: 'Shepherd', kickoff: { prompt: 'go', permission_mode: 'manual' } }) });
  assert.deepEqual(c, { project_id: 'Shepherd', kickoff: { prompt: 'go', permission_mode: 'manual' } });
});

test('toolArgs refuses what it cannot read, with the verb\'s help as the fix', () => {
  const bad = (verb, input, problem) => assert.throws(() => toolArgs(verb, input), (e) => e.exit === 2 && e.shape.problem === problem && e.shape.fix === `shepherd ${verb} --help`);
  bad('send', { id: IDLE, delivery: 'sometimes' }, '--delivery takes immediate|enqueue');
  bad('send', { input: JSON.stringify({ bogus: 1 }) }, 'unknown input key "bogus" for send; it takes session_id, message, delivery_mode, timeout_ms, idempotency_key, via, as_user, wait');
  bad('send', { input: JSON.stringify({ delivery: 'enqueue', delivery_mode: 'immediate' }) }, '"delivery" and "delivery_mode" are the same input; give one');
  bad('send', { input: '[1]' }, '--input needs one JSON object on stdin');
  bad('messages', { id: IDLE, 'request-id': 'check', sent: 'source' }, '--request-id checks one delivery; omit --count and --sent');
  bad('messages', { input: JSON.stringify({ session_id: IDLE, request_id: 'check', count: 3 }) }, '--request-id checks one delivery; omit --count and --sent');
});

test('a remote-only call has no local caller, and sender text cannot become an app identity', async () => {
  await withApp(async ({ appHome, home, app }) => {
    const flags = ['--json', '--copilot-home', appHome];
    const claimed = { session_id: WORKING, name: 'Ouroboros', machine: 'source.invalid' };
    const sent = await cli(['send', IDLE, '--message', 'From Ouroboros', ...flags], { home, env: { COPILOT_SESSION_ID: WORKING, SHEPHERD_AGENT: 'ouroboros' } });
    assert.equal(sent.status, 0, sent.stderr);
    assert.match(app.received.at(-1).prompt.split('\n')[0], /unknown/i);
    const typed = await cli(['send', '--input', '-', ...flags], { home, stdin: JSON.stringify({ session_id: IDLE, message: 'Claim', sender: claimed }) });
    assert.equal(typed.status, 2);
    const check = await cli(['messages', WORKING, '--sent', json(sent).request_id, ...flags], { home });
    assert.equal(check.status, 1, check.stderr);
    assert.equal(json(check).evidence, 'unverifiable');
    assert.equal(json(check).messages, undefined);
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
  });
});

// A far host for --via, offline: the pretend ssh (fake-ssh.mjs) runs the far line under zsh with `farPath` as its PATH, as a
// non-interactive SSH login does (no startup file adds to it). Stub Shepherds there log their arguments and stdin, then answer
// with the far home's stub.json. Printed commands run through the same pretend ssh.
const FAKE_SSH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-ssh.mjs');
const FAR = 'far.invalid';
const FORWARD = ['send', '--json', '--input', '-', '--why', 'Forward a Shepherd send from the calling session'];
const RELEASE = ['Library', 'Application Support', 'housesitter', 'releases', 'shepherd', 'current', 'bin', 'shepherd.mjs'];
const STUB = `#!/usr/bin/env node
import fs from 'node:fs';
const input = fs.readFileSync(0, 'utf8');
fs.appendFileSync(process.env.HOME + '/stub.log', JSON.stringify({ stub: process.argv[1], args: process.argv.slice(2), input }) + '\\n');
const { exit = 0, stdout = '' } = JSON.parse(fs.readFileSync(process.env.HOME + '/stub.json', 'utf8'));
process.stdout.write(stdout, () => process.exit(exit));
`;
const quote = (v) => `'${v.replace(/'/g, `'\\''`)}'`;
function farHost(home, farPath) {
  const root = path.join(home, 'hosts');
  const far = path.join(root, 'far');
  const local = path.join(root, 'local-bin');
  fs.mkdirSync(far, { recursive: true });
  fs.mkdirSync(local, { recursive: true });
  const config = path.join(root, 'ssh.json');
  const sshLog = path.join(root, 'ssh.log');
  fs.writeFileSync(config, JSON.stringify({ log: sshLog, hosts: { [FAR]: { home: far, mode: 'up', path: farPath.replaceAll('<far>', far) } } }));
  fs.writeFileSync(path.join(local, 'ssh'), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(FAKE_SSH)} ${quote(config)} "$@"\n`, { mode: 0o755 });
  const lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const h = {
    far,
    env: { PATH: local },
    answer: (stdout, exit = 0) => fs.writeFileSync(path.join(far, 'stub.json'), JSON.stringify({ stdout: typeof stdout === 'string' ? stdout : JSON.stringify(stdout), exit })),
    // A stub Shepherd at `file`; `shim` puts it behind the `install --cli` shim, which pins node by its absolute path.
    install: (file, { shim = true } = {}) => {
      const stub = shim ? path.join(far, 'stubs', `${path.basename(path.dirname(file))}.mjs`) : file;
      fs.mkdirSync(path.dirname(stub), { recursive: true });
      fs.writeFileSync(stub, STUB);
      if (shim) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, cliShim({ node: process.execPath, bin: stub }), { mode: 0o755 });
      }
      return stub;
    },
    ssh: () => lines(sshLog),
    runs: () => lines(path.join(far, 'stub.log')),
    // A printed command, run as a person would paste it, through the same pretend ssh.
    run: (command) => new Promise((resolve) => {
      const child = spawn('/bin/sh', ['-c', command], { env: { PATH: local } });
      child.on('close', (status) => resolve(status));
      child.stdin.end();
    }),
  };
  h.answer({ ok: true, status: 'accepted', delivery_state: 'accepted', session_id: IDLE, request_id: 'request', next: `shepherd messages ${IDLE}` });
  return h;
}
const viaSend = (appHome, extra = []) => ['send', IDLE, '--via', FAR, '--message', 'A "private" brief\nSecond line', ...extra, '--json', '--copilot-home', appHome];

test('send --via runs a user install under a bare SSH PATH, writes the payload once, and prints a receipt command that runs the same Shepherd', async () => {
  await withApp(async ({ appHome, home, app }) => {
    const h = farHost(home, '/usr/bin:/bin');
    const stub = h.install(path.join(h.far, '.local', 'bin', 'shepherd'));
    const plan = await cli([...viaSend(appHome), '--dry-run'], { home, env: h.env });
    assert.equal(plan.status, 0, plan.stderr);
    assert.match(plan.stdout, /far\.invalid/);
    assert.deepEqual(h.ssh(), [], 'a dry run never runs ssh');

    const sent = await cli(viaSend(appHome), { home, env: h.env });
    assert.equal(sent.status, 0, sent.stderr);
    assert.equal(json(sent).delivery_state, 'accepted');
    const [call, ...again] = h.ssh();
    assert.deepEqual(again, [], 'one ssh call');
    assert.deepEqual(call.flags, ['-T']);
    assert.deepEqual(call.options, ['BatchMode=yes', 'StrictHostKeyChecking=yes', 'ForwardAgent=no']);
    assert.doesNotMatch(call.command, /private|Second line|PATH=|export|profile|zshrc/);
    const input = JSON.parse(call.input);
    assert.equal(input.handoff.request.message, 'A "private" brief\nSecond line');
    assert.equal(input.handoff.source, null);
    assert.deepEqual(h.runs(), [{ stub, args: FORWARD, input: call.input }], 'the far Shepherd ran once and read the payload whole');
    assert.equal(app.received.some((m) => m.type === 'send_message'), false);

    const { next } = json(sent);
    assert.ok(next.startsWith(`ssh ${FAR} '`) && next.endsWith(`' messages ${IDLE}`), next);
    assert.equal(await h.run(next), 0);
    assert.deepEqual(h.runs().at(-1).args, ['messages', IDLE], 'the printed check finds the same Shepherd under the bare PATH');
    assert.equal(h.ssh().length, 2);
  });
});

test('send --via prefers Shepherd on the SSH PATH, and its enqueue receipt command runs that one', async () => {
  await withApp(async ({ appHome, home }) => {
    const h = farHost(home, '<far>/bin:/usr/bin:/bin');
    const onPath = h.install(path.join(h.far, 'bin', 'shepherd'));
    h.install(path.join(h.far, '.local', 'bin', 'shepherd'));
    h.answer({ ok: true, status: 'queued', delivery_state: 'accepted', session_id: IDLE, request_id: 'request', receipt_state: 'queued', next: 'read it later' });
    const sent = await cli(viaSend(appHome, ['--delivery', 'enqueue']), { home, env: h.env });
    assert.equal(sent.status, 0, sent.stderr);
    assert.deepEqual(h.runs().map((r) => [r.stub, r.args]), [[onPath, FORWARD]]);
    const { next } = json(sent);
    assert.ok(next.startsWith(`ssh ${FAR} '`) && next.endsWith(`' messages ${IDLE} --request-id request`), next);
    assert.equal(await h.run(next), 0);
    assert.deepEqual(h.runs().map((r) => [r.stub, r.args]), [[onPath, FORWARD], [onPath, ['messages', IDLE, '--request-id', 'request']]]);
  });
});

test('send --via runs Housesitter\'s release folder with node by its absolute path when nothing else is installed', async () => {
  await withApp(async ({ appHome, home }) => {
    const h = farHost(home, '/usr/bin:/bin:<far>/node-bin');
    fs.mkdirSync(path.join(h.far, 'node-bin'));
    fs.symlinkSync(process.execPath, path.join(h.far, 'node-bin', 'node'));
    const release = h.install(path.join(h.far, ...RELEASE), { shim: false });
    const sent = await cli(viaSend(appHome), { home, env: h.env });
    assert.equal(sent.status, 0, sent.stderr);
    assert.equal(json(sent).delivery_state, 'accepted');
    assert.deepEqual(h.runs().map((r) => [r.stub, r.args]), [[release, FORWARD]]);
  });
});

test('send --via runs an older ~/.local/bin symlink to a Node script with node by its absolute path, not its shebang', async () => {
  await withApp(async ({ appHome, home }) => {
    const h = farHost(home, '/usr/bin:/bin:<far>/node-bin');
    fs.mkdirSync(path.join(h.far, 'node-bin'));
    fs.symlinkSync(process.execPath, path.join(h.far, 'node-bin', 'node'));
    const script = path.join(h.far, 'checkout', 'bin', 'shepherd.mjs');
    h.install(script, { shim: false });
    fs.writeFileSync(script, fs.readFileSync(script, 'utf8').replace('#!/usr/bin/env node', '#!/no/such/node'), { mode: 0o755 });
    fs.mkdirSync(path.join(h.far, '.local', 'bin'), { recursive: true });
    fs.symlinkSync(script, path.join(h.far, '.local', 'bin', 'shepherd'));
    const sent = await cli(viaSend(appHome), { home, env: h.env });
    assert.equal(sent.status, 0, sent.stderr);
    assert.equal(json(sent).delivery_state, 'accepted');
    assert.deepEqual(h.runs().map((r) => r.args), [FORWARD]);
    assert.equal(await h.run(json(sent).next), 0);
    assert.deepEqual(h.runs().map((r) => r.args), [FORWARD, ['messages', IDLE]]);
  });
});

test('send --via refuses before the payload leaves when the host has no Shepherd to run', async () => {
  await withApp(async ({ appHome, home, app }) => {
    const h = farHost(home, '/usr/bin:/bin');
    const sent = await cli(viaSend(appHome), { home, env: h.env });
    assert.equal(sent.status, 1, sent.stderr);
    assert.equal(json(sent).code, 'no-remote-shepherd');
    assert.match(sent.stderr, /^shepherd: no-remote-shepherd: .*far\.invalid.*nothing was sent\. Fix: .*install --cli.*housesitter deploy shepherd/m);
    const calls = h.ssh();
    assert.equal(calls.length, 1, 'one ssh call, never repeated');
    assert.equal(calls[0].input, '', 'not one byte of the payload was written');
    assert.deepEqual(h.runs(), []);
    assert.equal(app.received.some((m) => m.type === 'send_message'), false);
  });
});

test('send --via reports unknown, never not sent, when the far Shepherd fails after it starts, and never sends again', async () => {
  await withApp(async ({ appHome, home }) => {
    const h = farHost(home, '/usr/bin:/bin');
    h.install(path.join(h.far, '.local', 'bin', 'shepherd'));
    for (const [n, [stdout, exit]] of [['not json', 1], ['', 127], ['{"ok":true', 0]].entries()) {
      h.answer(stdout, exit);
      const sent = await cli(viaSend(appHome), { home, env: h.env });
      assert.equal(sent.status, 1, sent.stderr);
      const r = json(sent);
      assert.equal(r.delivery_state, 'unknown', `exit ${exit} after launch is not a refusal`);
      assert.equal(r.code, undefined);
      assert.equal(h.ssh().length, n + 1, 'no second ssh call');
      assert.deepEqual(h.runs().map((x) => x.args), Array(n + 1).fill(FORWARD), 'the far Shepherd ran once per send');
      assert.ok(h.runs().at(-1).input.includes('"handoff"'));
      assert.match(r.error, /Do not resend.*Nothing was resent/);
      assert.ok(r.next.startsWith(`ssh ${FAR} '`) && r.next.endsWith(`' sessions --json`), r.next);
      const candidate = /then (ssh .*) messages <candidate-id> --json/.exec(r.error)?.[1];
      assert.equal(`${candidate} sessions --json`, r.next, 'the recovery text names the same far command');
    }
    assert.equal(await h.run(json(await cli(viaSend(appHome), { home, env: h.env })).next), 0);
    assert.deepEqual(h.runs().at(-1).args, ['sessions', '--json'], 'the printed recovery command runs under the bare PATH');
  });
});

test('send --via rewrites the far side\'s own follow-up commands to run that same Shepherd', async () => {
  await withApp(async ({ appHome, home }) => {
    const h = farHost(home, '/usr/bin:/bin');
    h.install(path.join(h.far, '.local', 'bin', 'shepherd'));
    h.answer({ ok: false, status: 'accepted', session_id: IDLE, request_id: 'request', delivery_state: 'accepted', reply_state: 'timed_out', error: `No reply yet. Check shepherd messages ${IDLE} later; nothing was resent` }, 1);
    const sent = await cli(viaSend(appHome, ['--wait']), { home, env: h.env });
    assert.equal(sent.status, 1, sent.stderr);
    const r = json(sent);
    assert.equal(r.delivery_state, 'accepted');
    const check = /Check (ssh .*) later;/.exec(r.error)?.[1];
    assert.ok(check?.startsWith(`ssh ${FAR} '`) && check.endsWith(`' messages ${IDLE}`), r.error);
    h.answer('');
    assert.equal(await h.run(check), 0);
    assert.deepEqual(h.runs().at(-1).args, ['messages', IDLE]);
    assert.equal(h.ssh().length, 2);
  });
});

test('enqueue reaches a finished turn once even when a background shell keeps the sidebar busy', async () => {
  let history;
  await withApp(async ({ appHome, home, app }) => {
    history = writeHistory(appHome, WORKING, [
      { type: 'assistant.turn_start' },
      { type: 'assistant.message', data: { toolRequests: [{ name: 'bash' }] } },
      { type: 'tool.execution_start', data: { toolName: 'bash', arguments: { mode: 'async', shellId: 'job' }, toolCallId: 'start' } },
      { type: 'tool.execution_complete', data: { toolCallId: 'start', result: 'shellId: job' } },
      { type: 'assistant.turn_end' },
      { type: 'assistant.turn_start' },
      { type: 'assistant.message', data: { content: 'I will report when it finishes.' } },
      { type: 'assistant.turn_end' },
    ]);
    const flags = ['--json', '--copilot-home', appHome];
    const sent = await cli(['send', WORKING, '--message', 'Next job', '--delivery', 'enqueue', ...flags], { home });
    assert.equal(sent.status, 0, sent.stderr);
    const seen = json(await cli(['messages', WORKING, ...flags], { home }));
    assert.equal(seen.messages.filter((m) => m.role === 'user' && m.text.endsWith('Next job')).length, 1, sent.stdout);
    assert.deepEqual(app.received.filter((m) => m.type === 'send_message').map((m) => m.delivery_mode), ['immediate']);
    assert.equal(json(sent).delivery_state, 'accepted');
    assert.equal(json(sent).receipt_state, 'received');
  }, { reply: (m) => {
    const ids = { request_id: m.request_id, session_id: m.session_id };
    if (m.type === 'probe_session_liveness') return [{ ...ids, type: 'session_liveness_result', status: 'responsive', is_running: false }];
    if (m.type === 'get_session_queue') return [{ ...ids, type: 'session_queue', data: { items: [] } }];
    if (m.type === 'send_message' && m.delivery_mode === 'immediate') {
      fs.appendFileSync(history, JSON.stringify({ type: 'user.message', timestamp: new Date().toISOString(), data: { content: m.prompt, requestId: m.request_id } }) + '\n');
    }
  } });
});

test('a sender can check one enqueue after other turns without reading private messages or sending again', async () => {
  let pending = [], send;
  await withApp(async ({ appHome, home, app }) => {
    const flags = ['--json', '--copilot-home', appHome];
    const r = await cli(['send', WORKING, '--message', 'Private job', '--delivery', 'enqueue', '--as-user', ...flags], { home });
    assert.equal(r.status, 0, r.stderr);
    const first = json(r);
    assert.equal(first.delivery_state, 'accepted');
    assert.equal(first.receipt_state, 'queued');
    assert.equal(first.ahead, 1);
    assert.ok(Number.isFinite(Date.parse(first.sent_at)));
    assert.ok(send.prompt.startsWith('[Relayed at the owner'));
    assert.equal(send.prompt.split('\n').slice(1).join('\n'), 'Private job');
    assert.equal(first.next, `shepherd messages ${WORKING} --request-id ${first.request_id}`);
    const check = async () => {
      const read = await cli([...first.next.split(' ').slice(1), ...flags], { home });
      assert.equal(read.status, 0, read.stderr);
      assert.doesNotMatch(read.stdout, /Private|messages":/);
      const result = json(read);
      assert.equal(result.sent_at, first.sent_at);
      assert.equal(result.request_id, first.request_id);
      assert.equal(result.message_id, first.message_id);
      return result;
    };
    const file = path.join(appHome, 'session-state', WORKING, 'events.jsonl');
    const append = (data, extra = {}) => fs.appendFileSync(file, JSON.stringify({
      type: 'user.message', timestamp: new Date().toISOString(), data: { content: send.prompt, ...data }, ...extra,
    }) + '\n');
    append({ requestId: 'another' });
    append({ content: send.prompt.replace(/<!--.*?-->/, '') });
    append({ requestId: first.request_id }, { agentId: 'child' });
    append({ requestId: first.request_id, messageId: 'wrong' });
    append({ requestId: first.request_id, content: 'Different' });
    append({ requestId: first.request_id }, { timestamp: '2000-01-01T00:00:00Z' });
    pending.shift();
    assert.equal((await check()).ahead, 0);
    pending.length = 0;
    assert.equal((await check()).receipt_state, 'not_observed');
    append({ message_id: first.message_id });
    const final = await check();
    assert.equal(final.receipt_state, 'received');
    assert.equal(final.ahead, undefined);
    const wrong = await cli(['messages', IDLE, '--request-id', first.request_id, ...flags], { home });
    assert.equal(wrong.status, 1);
    assert.doesNotMatch(wrong.stdout, /Private|messages":/);
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
  }, { reply: (m) => {
    const ids = { request_id: m.request_id, session_id: m.session_id };
    if (m.type === 'get_session_queue') return [{ type: 'session_queue', ...ids, data: { items: pending } }];
    if (m.type !== 'send_message') return;
    send = m;
    pending = [{ kind: 'message', id: 'mine', display_text: 'Private question' }, { kind: 'message', id: 'queue-item', display_text: m.prompt }];
    return [{ type: 'session_message_queued', ...ids, message_id: 'mine' }];
  } });
});

test('a fresh CLI retries a queued send by key without suppressing intentional repeats', async () => {
  await withApp(async ({ appHome, home, app }) => {
    const args = ['--json', '--copilot-home', appHome];
    const input = { session_id: WORKING, message: 'The brief', delivery_mode: 'enqueue', idempotency_key: 'brief/1' };
    const first = await cli(['send', '--input', '-', ...args], { home, stdin: JSON.stringify(input) });
    assert.equal(first.status, 0, first.stderr);
    const original = json(first);
    const sends = () => app.received.filter((m) => m.type === 'send_message');
    assert.equal(original.status, 'queued');
    assert.equal(original.request_id, sends()[0].request_id);
    const again = (key) => cli(['send', WORKING, '--message', input.message, '--delivery', 'enqueue', ...(key ? ['--idempotency-key', key] : []), ...args], { home });
    const other = json(await again('brief/2'));
    assert.equal(other.status, 'queued');
    assert.notEqual(other.request_id, original.request_id);
    const retry = json(await again(input.idempotency_key));
    assert.equal(retry.request_id, original.request_id);
    assert.equal(retry.message_id, original.message_id);
    assert.equal(retry.status, 'queued');
    assert.equal(retry.reused, true);
    assert.equal(sends().length, 2);
    await again();
    await again();
    assert.equal(new Set(sends().map((m) => m.request_id)).size, 4);
  }, { reply: (m) => m.type === 'send_message' ? [{ type: 'session_message_queued', session_id: m.session_id, request_id: m.request_id, message_id: `msg-${m.request_id}` }] : null });
});

test('send reports a permission that appeared during dispatch without exposing it or sending twice', async () => {
  const requestId = 'private-request';
  await withApp(async ({ appHome, home, app, state }) => {
    const args = ['send', IDLE, '--message', 'The brief', '--idempotency-key', 'brief', '--wait', '--timeout', '500ms', '--json', '--copilot-home', appHome];
    const first = await cli(args, { home });
    assert.equal(first.status, 1, first.stderr);
    const result = json(first);
    assert.deepEqual([result.ok, result.status, result.delivery_state], [false, 'failed', 'unknown']);
    assert.equal(result.awaiting_permission, true);
    assert.match(result.error, /delivery is unknown/);
    assert.match(result.error, /after the timeout.*waiting for permission/i);
    assert.match(result.error, /Copilot app/);
    assert.ok(result.error.includes(`shepherd messages ${IDLE}`));
    assert.match(result.error, /do not resend.*may still arrive/i);
    assert.doesNotMatch(first.stdout + first.stderr, /private-/);
    const receipts = path.join(state, 'send-receipts');
    const [receipt] = fs.readdirSync(receipts);
    assert.doesNotMatch(fs.readFileSync(path.join(receipts, receipt), 'utf8'), /private-/);

    const sent = app.received.at(-1);
    const file = path.join(appHome, 'session-state', IDLE, 'events.jsonl');
    for (const [type, data] of [['permission.completed', { requestId }], ['user.message', { content: sent.prompt, requestId: sent.request_id }]]) {
      fs.appendFileSync(file, JSON.stringify({ type, data, timestamp: new Date().toISOString() }) + '\n');
    }
    const again = await cli(args, { home });
    assert.equal(again.status, 1, again.stderr);
    assert.deepEqual(json(again), { ...result, reused: true });
    assert.deepEqual(app.received.map((m) => m.type), ['list_workspaces', 'list_general_chat_sessions', 'send_message']);
    assert.equal(result.request_id, sent.request_id);
    const later = await cli(['messages', IDLE, '--json', '--copilot-home', appHome], { home });
    assert.equal(later.status, 0, later.stderr);
    assert.equal(json(later).messages.at(-1).text, sent.prompt);
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
  }, { reply: (m, home) => {
    if (m.type !== 'send_message') return null;
    const permissionRequest = { kind: 'extension-permission-access', extensionName: 'private-extension', capabilities: ['private-access'] };
    const file = path.join(home, 'session-state', m.session_id, 'events.jsonl');
    fs.appendFileSync(file, JSON.stringify({ type: 'permission.requested', data: { requestId, permissionRequest }, timestamp: new Date().toISOString() }) + '\n');
    return [];
  } });
});

test('shepherd send --wait returns one JSON reply and timeout preserves accepted delivery with exit 1', async () => {
  await withApp(async ({ appHome, home }) => {
    const r = await cli(['send', IDLE, '--message', 'Question', '--wait', '--timeout', '1s', '--as-user', '--json', '--copilot-home', appHome], { home });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(json(r).reply.text, 'New answer');
    assert.equal(json(r).reply_state, 'replied');
  }, { reply: (m, home) => {
    if (m.type === 'send_message') {
      const file = path.join(home, 'session-state', m.session_id, 'events.jsonl');
      for (const [type, content] of [['user.message', m.prompt], ['assistant.message', 'New answer'], ['assistant.turn_end']]) fs.appendFileSync(file, JSON.stringify({ type, timestamp: new Date().toISOString(), data: { content } }) + '\n');
    }
    return null;
  } });
  await withApp(async ({ appHome, home, app }) => {
    const r = await cli(['send', IDLE, '--message', 'Question', '--wait', '--timeout', '20ms', '--as-user', '--json', '--copilot-home', appHome], { home });
    assert.equal(r.status, 1, r.stderr);
    assert.equal(json(r).delivery_state, 'accepted');
    assert.equal(json(r).reply_state, 'timed_out');
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
    const invalid = await cli(['send', IDLE, '--message', 'Question', '--timeout', '1s', '--as-user', '--json', '--copilot-home', appHome], { home });
    assert.equal(invalid.status, 1);
    assert.equal(json(invalid).code, 'bad-wait');
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
  });
});

test('shepherd sessions --json lists the sidebar with its summary, and --state keeps one state', async () => {
  await withApp(async ({ appHome, home }) => {
    const all = await cli(['sessions', '--json', '--copilot-home', appHome], { home });
    assert.equal(all.status, 0, all.stderr);
    const r = json(all);
    assert.equal(r.summary.total, 4);
    assert.ok(r.sessions.some((s) => s.id === IDLE && s.activity.status === 'idle'));
    const busy = json(await cli(['sessions', '--state', 'busy', '--json', '--copilot-home', appHome], { home }));
    assert.deepEqual(busy.sessions.map((s) => s.id), [WORKING]);
  });
});

test('shepherd session <id> --json shows one session and what it waits on', async () => {
  await withApp(async ({ appHome, home }) => {
    const r = await cli(['session', WAITING.slice(0, 8), '--json', '--copilot-home', appHome], { home });
    assert.equal(r.status, 0, r.stderr);
    const s = json(r);
    assert.equal(s.id, WAITING);
    assert.equal(s.awaiting_input.request_id, 'q1');
  });
});

test('shepherd messages <id> --json returns the last messages, oldest first', async () => {
  await withApp(async ({ appHome, home }) => {
    const r = json(await cli(['messages', IDLE, '--count', '1', '--json', '--copilot-home', appHome], { home }));
    assert.deepEqual(r.messages.map((m) => [m.role, m.text]), [['assistant', 'Done.']]);
    assert.equal(r.coverage, 'local');
  });
});

test('shepherd send <id> --message --json delivers, and a refused send exits 1 with ok false', async () => {
  await withApp(async ({ appHome, home, app }) => {
    const r = await cli(['send', WORKING, '--message', 'carry on', '--delivery', 'enqueue', '--as-user', '--json', '--copilot-home', appHome], { home });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(json(r).status, 'accepted');
    assert.equal(app.received.find((m) => m.type === 'send_message').delivery_mode, 'enqueue');
  }, { refuse: [IDLE] });
  await withApp(async ({ appHome, home }) => {
    const r = await cli(['send', IDLE, '--json', '--copilot-home', appHome], { home });
    assert.equal(r.status, 1);
    assert.equal(json(r).code, 'no-message');
    assert.match(r.stderr, /^shepherd: no-message: the message is empty\. Fix: pass --message <text>\.$/m);
  });
  await withApp(async ({ appHome, home }) => {
    const r = await cli(['send', '--input', '-', '--json', '--copilot-home', appHome], { home, stdin: JSON.stringify({ session_id: IDLE, message: 'hi', as_user: true }) });
    assert.equal(r.status, 1);
    assert.equal(json(r).ok, false);
    assert.match(json(r).error, /is archived/);
  }, { refuse: [IDLE] });
});

test('shepherd create --json makes a project session on the project and prints its id', async () => {
  await withApp(async ({ appHome, home }) => {
    const r = await cli(['create', '--project', 'Shepherd', '--name', 'Lane', '--prompt', 'Go', '--as-user', '--json', '--copilot-home', appHome], { home });
    assert.equal(r.status, 0, r.stderr);
    const c = json(r);
    assert.equal(c.ok, true);
    assert.equal(c.session_id, WORKSPACE_SESSION);
    assert.equal(c.kind, 'session');
  });
});

test('shepherd create --project owner/repo asks before cloning, then starts work in the confirmed repository and reuses it', async () => {
  const repository = { id: 'orchard-root', name: 'orchard', githubOwner: 'Example', githubRepo: 'Orchard', mainRepoPath: '/work/orchard', containerKind: 'repository' };
  const repositories = [
    { ...repository, id: 'other-host', githubHost: 'git.example.org' },
    { ...repository, id: 'package', workingDirectory: 'lib' },
    { ...repository, id: 'other-owner', githubOwner: 'another', name: 'example/orchard' },
  ];
  await withApp(async ({ appHome, home, app }) => {
    const args = ['create', '--project', 'example/orchard', '--json', '--copilot-home', appHome];
    const missing = await cli(args, { home });
    assert.equal(missing.status, 1);
    assert.match(json(missing).error, /clone.*--add/i);
    assert.ok(app.received.every((m) => m.type === 'list_repositories'));
    app.received.length = 0;
    assert.equal((await cli([...args, '--add'], { home, why: false })).status, 2);
    const blank = await cli([...args, '--add', '--why', '   '], { home, why: false });
    assert.equal(blank.status, 2);
    assert.match(blank.stderr, /--why/);
    const plan = await cli([...args, '--add', '--dry-run'], { home });
    assert.equal(plan.status, 0, plan.stderr);
    assert.match(plan.stdout, /clone/i);
    assert.deepEqual(app.received, []);

    const made = await cli([...args, '--add', '--prompt', 'Inspect the fruit', '--as-user'], { home });
    assert.equal(made.status, 0, made.stderr);
    const result = json(made);
    assert.equal(result.session_id, WORKSPACE_SESSION);
    assert.equal(result.repository_id, 'orchard-root');
    assert.equal(result.registration, 'registered');
    assert.equal(result.delivery_state, 'accepted');
    const again = await cli(args, { home });
    assert.equal(again.status, 0, again.stderr);
    assert.equal(json(again).registration, 'reused');
    const clones = app.received.filter((m) => m.type === 'create_repository_from_clone');
    assert.equal(clones.length, 1);
    assert.deepEqual(clones[0], { type: 'create_repository_from_clone', github_owner: 'example', github_repo: 'orchard', url: 'https://github.com/example/orchard.git', open_session: false, request_id: clones[0].request_id });
    assert.deepEqual(app.received.filter((m) => m.type === 'create_worktree_workspace').map((m) => m.repository_id), ['orchard-root', 'orchard-root']);
    assert.equal(app.received.find((m) => m.type === 'send_message').session_id, WORKSPACE_SESSION);
  }, { reply(m) {
    if (m.type === 'list_repositories') return [{ type: 'repository_list', repositories: m.prefer_hydrated ? repositories : [], hydration_complete: !!m.prefer_hydrated, request_id: m.request_id }];
    if (m.type !== 'create_repository_from_clone') return null;
    repositories.push(repository);
    return [
      { type: 'repository_created', request_id: 'another-request', repository: repositories[0] },
      { type: 'repository_create_progress', request_id: m.request_id, percent: 50 },
      { type: 'repository_created', request_id: m.request_id, repository, open_session: false },
    ];
  } });
});

test('a fresh CLI can finish a late empty worktree by key, even with two concurrent retries', async () => {
  const workspaces = [];
  await withApp(async ({ appHome, home, app }) => {
    const flags = ['--json', '--copilot-home', appHome];
    const input = { project_id: 'proj-1', name: 'Review', kickoff: { prompt: 'Read the brief' }, idempotency_key: 'review/1' };
    const first = await cli(['create', '--input', '-', ...flags], { home, stdin: JSON.stringify(input) });
    assert.equal(first.status, 1, first.stderr);
    const unknown = json(first);
    const request = app.received.find((m) => m.type === 'create_worktree_workspace');
    assert.equal(unknown.created, 'unknown');
    assert.equal(unknown.branch_name, request.branch_name);
    assert.equal(unknown.request_id, request.request_id);
    assert.match(unknown.error, /do not create another session/);

    const retry = () => cli(['create', '--name', input.name, '--project', input.project_id, '--prompt', input.kickoff.prompt, '--idempotency-key', input.idempotency_key, ...flags], { home });
    const late = { id: 'w-late', projectId: 'proj-1', workspaceType: 'worktree', branch: request.branch_name, displayPath: '/work/late', session: null };
    workspaces.push({ ...late, id: 'w-other', projectId: 'other', sessionId: IDLE }, late, { ...late, id: 'w-ambiguous', sessionId: WORKING });
    assert.equal(json(await retry()).created, 'unknown');
    assert.equal(app.received.some((m) => m.type === 'create_session' || m.type === 'send_message'), false);
    workspaces.pop();
    const attempts = await Promise.all([retry(), retry()]);
    assert.ok(attempts.some((r) => r.status === 0), JSON.stringify(attempts));
    const result = json(await retry());
    assert.equal(result.reused, true);
    assert.equal(result.workspace_id, late.id);
    assert.equal(result.session_id, WORKSPACE_SESSION);
    assert.equal(result.delivery_state, 'accepted');
    assert.deepEqual(app.received.filter((m) => m.type.startsWith('create_')).map((m) => m.type), ['create_worktree_workspace', 'create_session']);
    assert.deepEqual(app.received.filter((m) => m.type === 'send_message').map((m) => m.session_id), [WORKSPACE_SESSION]);
  }, { reply(m) {
    if (m.type === 'create_worktree_workspace') return [
      { type: 'session_creation_failed', request_id: 'unrelated' },
      { type: 'socket_error', message: 'connection closed' },
    ];
    if (m.type === 'list_workspaces') return [{ type: 'workspace_list', workspaces }];
    if (m.type === 'create_session') workspaces.find((w) => w.id === m.workspace_id).session = { sessionId: WORKSPACE_SESSION };
  } });
});

test('a killed create can be retried during startup, then finishes the late session once despite a lost acknowledgement', async () => {
  let caller;
  const workspaces = [lane('other', IDLE, { name: 'Review' })];
  await withApp(async ({ appHome, home, app }) => {
    const run = () => cli(['create', '--project', 'proj-1', '--name', 'Review', '--mode', 'plan', '--prompt', 'Inspect the change',
      '--idempotency-key', 'review/late', '--json', '--copilot-home', appHome], { home, started: (child) => { caller = child; } });
    assert.equal((await run()).signal, 'SIGTERM');
    const pending = app.received.at(-1);
    assert.equal(pending.type, 'create_session');
    workspaces.push({ id: pending.workspace_id, session: null, displayPath: pending.cwd });
    const early = await run();
    assert.equal(early.status, 1);
    assert.equal(json(early).created, 'unknown');
    assert.equal(json(early).request_id, pending.request_id);
    assert.deepEqual(app.received.map((m) => m.type), ['list_repositories', 'create_worktree_workspace', 'create_session', 'list_workspaces']);

    workspaces[1] = lane(pending.workspace_id, WORKSPACE_SESSION);
    const late = await run();
    assert.equal(late.status, 1);
    assert.deepEqual([json(late).created, json(late).session_id, json(late).delivery_state], [true, WORKSPACE_SESSION, 'unknown']);
    const count = app.received.length;
    const replay = await run();
    assert.equal(replay.status, 1);
    assert.equal(json(replay).delivery_state, 'unknown');
    assert.equal(app.received.length, count);
    assert.deepEqual(app.received.filter((m) => m.type.startsWith('create_')).map((m) => m.type), ['create_worktree_workspace', 'create_session']);
    assert.deepEqual(app.received.filter((m) => m.session_id).map((m) => [m.type, m.session_id, m.title ?? m.mode ?? m.prompt?.split('\n').at(-1)]), [
      ['rename_session', WORKSPACE_SESSION, 'Review'], ['set_session_mode', WORKSPACE_SESSION, 'plan'], ['send_message', WORKSPACE_SESSION, 'Inspect the change'],
    ]);
  }, { reply(m) {
    if (m.type === 'create_session') { caller.kill('SIGTERM'); return []; }
    if (m.type === 'list_workspaces') return [{ type: 'workspace_list', workspaces }];
    if (m.type === 'send_message') return [{ type: 'socket_error', message: 'lost acknowledgement' }];
  } });
});

test('a stopped create resumes before or after session confirmation but never replays an unacknowledged kickoff', async () => {
  let caller;
  let stopAt = 'create_session';
  const workspaces = [];
  await withApp(async ({ appHome, home, app }) => {
    const run = () => cli(['create', '--project', 'proj-1', '--name', 'Review', '--prompt', 'A private brief', '--idempotency-key', 'review/2', '--json', '--copilot-home', appHome], { home, started: (child) => { caller = child; } });
    assert.equal((await run()).signal, 'SIGTERM');
    const pending = app.received.at(-1);
    assert.equal(pending.type, 'create_session');
    workspaces.push(lane(pending.workspace_id, WORKSPACE_SESSION));
    stopAt = 'rename_session';
    assert.equal((await run()).signal, 'SIGTERM');
    workspaces.push(lane('other', WORKSPACE_SESSION));
    const blocked = await run();
    assert.equal(blocked.status, 1);
    assert.equal(json(blocked).delivery_state, 'not_sent');
    assert.equal(app.received.at(-1).type, 'list_workspaces');
    workspaces.pop();
    stopAt = 'send_message';
    assert.equal((await run()).signal, 'SIGTERM');
    stopAt = null;
    const again = await run();
    assert.equal(again.status, 1);
    const result = json(again);
    assert.equal(result.created, true);
    assert.equal(result.session_id, WORKSPACE_SESSION);
    assert.equal(result.delivery_state, 'unknown');
    assert.match(result.error, /shepherd messages/);
    assert.deepEqual(app.received.filter((m) => m.type.startsWith('create_') || m.type === 'send_message').map((m) => m.type), ['create_worktree_workspace', 'create_session', 'send_message']);
    const receipts = path.join(home, 'Library', 'Caches', 'shepherd', 'create-receipts');
    for (const file of fs.readdirSync(receipts, { recursive: true, withFileTypes: true })) {
      if (file.isFile()) assert.doesNotMatch(fs.readFileSync(path.join(file.parentPath, file.name), 'utf8'), /A private brief|review\/2/);
    }
  }, { reply(m) {
    if (m.type === 'list_workspaces') return [{ type: 'workspace_list', workspaces }];
    if (m.type === stopAt) {
      caller.kill('SIGTERM');
      return [];
    }
  } });
});

test('shepherd create --session-kind chat --json makes a chat', async () => {
  await withApp(async ({ appHome, home }) => {
    const c = json(await cli(['create', '--session-kind', 'chat', '--name', 'Notes', '--json', '--copilot-home', appHome], { home }));
    assert.equal(c.session_id, CHAT_SESSION);
    assert.equal(c.kind, 'chat');
  });
});

test('shepherd answer <id> --answer --json answers the question the tracker heard', async () => {
  await withApp(async ({ appHome, home, app }) => {
    const r = await cli(['answer', WAITING, '--answer', 'main', '--json', '--copilot-home', appHome], { home });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(json(r), { ok: true, session_id: WAITING });
    assert.equal(app.received.find((m) => m.type === 'respond_to_user_input').request_id, 'q1');
  });
});

test('shepherd plan <id> --approved --json approves the plan and sends its feedback', async () => {
  await withApp(async ({ appHome, home, app }) => {
    const r = await cli(['plan', PLANNING, '--approved', 'true', '--action', 'go', '--feedback', 'Thanks', '--as-user', '--json', '--copilot-home', appHome], { home });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(json(r), { ok: true, approved: true, session_id: PLANNING, feedback_sent: true });
    assert.equal(app.received.find((m) => m.type === 'respond_to_exit_plan_mode').approved, true);
  });
});

test('shepherd archive --json reports the worktree check and can archive while keeping the worktree', async () => {
  await withApp(async ({ appHome, home, app }) => {
    const refused = await cli(['archive', IDLE, '--json', '--copilot-home', appHome], { home });
    assert.equal(refused.status, 1);
    assert.equal(json(refused).ok, false);
    assert.equal(json(refused).code, 'worktree-not-safe');
    assert.match(refused.stderr, /--keep-worktree/);
    const asked = await cli(['archive', IDLE, '--keep-worktree', '--json', '--copilot-home', appHome], { home });
    assert.equal(asked.status, 0, asked.stderr);
    assert.deepEqual(json(asked), { ok: true, session_id: IDLE });
    assert.equal(app.received.find((m) => m.type === 'archive_workspace').delete_worktree, false);
  });
});

test('shepherd automation <id> --json saves, reads and clears a session\'s automation', async () => {
  await withApp(async ({ appHome, home }) => {
    const save = json(await cli(['automation', WORKING, '--prompt', 'Check the build', '--interval', 'minutes', '--every-minutes', '30', '--json', '--copilot-home', appHome], { home }));
    assert.equal(save.ok, true);
    assert.equal(save.automation.id, 'auto-1');
    const read = json(await cli(['automation', WORKING, '--json', '--copilot-home', appHome], { home }));
    assert.deepEqual(read.automations, [{ id: 'auto-1' }]);
    const clear = json(await cli(['automation', WORKING, '--clear', '--json', '--copilot-home', appHome], { home }));
    assert.deepEqual(clear, { ok: true, session_id: WORKING, cleared: true });
  });
});

test('shepherd workflows --json lists the app\'s workflows', async () => {
  await withApp(async ({ appHome, home }) => {
    assert.deepEqual(json(await cli(['workflows', '--json', '--copilot-home', appHome], { home })), { ok: true, workflows: [{ id: 'wf-1', name: 'Nightly' }] });
  });
});

test('shepherd run-workflow <id> --json starts one', async () => {
  await withApp(async ({ appHome, home }) => {
    assert.deepEqual(json(await cli(['run-workflow', 'wf-1', '--json', '--copilot-home', appHome], { home })), { ok: true, run: { id: 'run-1' } });
  });
});

test('shepherd open <id> --json shows the session in the app', async () => {
  await withApp(async ({ appHome, home }) => {
    assert.deepEqual(json(await cli(['open', IDLE, '--json', '--copilot-home', appHome], { home })), { ok: true, session_id: IDLE, app_url: `ghapp://sessions/${IDLE}` });
  });
});

test('a bad agent verb is a usage error with the fix, and an app that is not running says so', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-agent-none-'));
  try {
    const bad = await cli(['send', IDLE, '--delivery', 'sometimes'], { home });
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /^shepherd: send: --delivery is one of immediate, enqueue, not "sometimes"\. Fix: shepherd send /);
    const down = await cli(['sessions', '--json', '--copilot-home', path.join(home, 'nothing')], { home });
    assert.equal(down.status, 1);
    assert.match(down.stderr, /^shepherd: sidebar-unlisted: .*no ws\.port/m);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('an action refuses without --why before it looks for the id, and a missing id says where to get one', async () => {
  await withApp(async ({ appHome, home }) => {
    const noWhy = await cli(['send', '--json', '--copilot-home', appHome], { home, why: false });
    assert.equal(noWhy.status, 2);
    assert.match(noWhy.stderr, /needs --why/);
    const noId = await cli(['send', '--json', '--copilot-home', appHome], { home });
    assert.equal(noId.status, 2);
    assert.match(noId.stderr, /needs <id>.*Fix: shepherd sessions, then shepherd send <id>/);
    const empty = await cli(['create', '--json', '--copilot-home', appHome], { home });
    assert.equal(empty.status, 2, 'a create naming nothing makes nothing');
    assert.match(empty.stderr, /needs --project, --name or --prompt.*Fix: shepherd sessions/);
    const noTarget = await cli(['create', '--name', 'Notes', '--json', '--copilot-home', appHome], { home });
    assert.equal(noTarget.status, 0, noTarget.stderr);
    assert.equal(json(noTarget).kind, 'chat', 'no project is a standalone chat, as the usage says');
    const projectless = await cli(['create', '--session-kind', 'project', '--json', '--copilot-home', appHome], { home });
    assert.equal(projectless.status, 1);
    assert.match(projectless.stderr, /needs a project.*--session-kind chat/);
  });
});

test('shepherd watch <id> waits on a session and, when nothing happens in time, exits 3 with the command that resumes', async () => {
  await withApp(async ({ appHome, home }) => {
    const r = await cli(['watch', IDLE, '--timeout', '100ms', '--json', '--copilot-home', appHome], { home });
    assert.equal(r.status, 3, r.stdout + r.stderr);
    const w = json(r);
    assert.equal(w.ax, 'wait/1');
    assert.equal(w.state, 'timed-out');
    assert.match(w.resume.command, new RegExp(`^shepherd watch ${IDLE} --timeout 100ms --cursor`));
  });
});

test('shepherd send addressed by project-session id (full or 8-char prefix) delivers to the Copilot session id, and an archived one names the matching session', async () => {
  const COPILOT_ID = 'aa100000-0000-4000-8000-000000000001';
  const PROJECT_SESS = 'bb200000-0000-4000-8000-000000000002';
  const ARCHIVED_ID = '11111111-0000-4000-8000-000000000011';
  const ARCHIVED_PS = '22222222-0000-4000-8000-000000000022';
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-ps-cli-'));
  const home = path.join(root, 'home');
  const appHome = path.join(root, 'app');
  const workspaces = [
    lane(PROJECT_SESS, COPILOT_ID, { name: 'Widget issue drain 4' }),
    lane(ARCHIVED_PS, ARCHIVED_ID, { name: 'Widget issue drain 3', archivedAt: '2026-11-20T00:00:00Z' }),
  ];
  const base = copilotReplies({ workspaces });
  const app = await startFakeApp(appHome, {
    reply: (m) => {
      if (m.type === 'send_message' && m.session_id !== COPILOT_ID) {
        return [{ type: 'error', request_id: m.request_id, message: `Failed to send message: not found: session ${m.session_id}` }];
      }
      return base(m);
    },
  });
  try {
    for (const target of [PROJECT_SESS, PROJECT_SESS.slice(0, 8)]) {
      const r = await cli(['send', target, '--message', 'issue arrived', '--as-user', '--json', '--copilot-home', appHome], { home });
      assert.equal(r.status, 0, r.stderr);
      const out = json(r);
      assert.equal(out.ok, true);
      assert.equal(out.session_id, COPILOT_ID);
      assert.equal(app.received.filter((m) => m.type === 'send_message').at(-1).session_id, COPILOT_ID);
    }
    const archived = await cli(['send', ARCHIVED_PS, '--message', 'issue arrived', '--as-user', '--json', '--copilot-home', appHome], { home });
    assert.equal(archived.status, 1);
    const err = json(archived);
    assert.equal(err.ok, false);
    assert.equal(err.code, 'no-session');
    assert.match(err.error, /project-session id of archived session "Widget issue drain 3"/);
    assert.match(err.error, new RegExp(ARCHIVED_ID));
  } finally {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
