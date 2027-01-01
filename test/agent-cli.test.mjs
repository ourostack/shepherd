// The agent verbs of `shepherd`: their arguments (flags, or one JSON object on stdin), and one run per verb through the real CLI
// against the pretend app, checking that --json prints one JSON result.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { RETURN_ROUTE, toolArgs } from '../src/agent-cli.mjs';
import { farCommand, refusal, remoteShepherd } from '../src/far.mjs';
import { formatForApp } from '../src/format.mjs';
import { promptHash } from '../src/history.mjs';
import { cliShim } from '../src/install.mjs';
import { agentLabel } from '../src/sender.mjs';
import { startFakeApp } from './fake-app.mjs';
import { CHAT_SESSION, WORKSPACE_SESSION, copilotReplies } from './fake-copilot.mjs';
import { sparseHistory, writeHistory } from './fake-sidebar.mjs';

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
function cli(args, { home, stdin = null, why = true, env = {}, started, timeout }) {
  const argv = why && ACTIONS.includes(args[0]) ? [...args, '--why', 'a test asked for it'] : args;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, ...argv], { env: { ...process.env, HOME: home, ...env }, timeout });
    started?.(child);
    let stdout = '', stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('close', (status, signal) => resolve({ status, signal, stdout, stderr }));
    child.stdin.end(stdin ?? '');
  });
}

// An app with a sidebar of four sessions and their histories, a project, and a question and a plan the tracker heard.
async function withApp(fn, { refuse = [], reply = null, ignoreClose = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-agent-cli-'));
  const home = path.join(root, 'home');
  const appHome = path.join(root, 'app');
  const workspaces = [lane('w-idle', IDLE, { coordinatingCreatorSessionId: WORKING }), lane('w-work', WORKING, { session: { sessionId: WORKING, isRunning: true, updatedAt: new Date(at(1000)).toISOString(), executionLocation: 'local' } }), lane('w-wait', WAITING), lane('w-plan', PLANNING)];
  const base = copilotReplies({ workspaces, projects: [{ id: 'proj-1', name: 'Shepherd' }], refuse });
  const app = await startFakeApp(appHome, { reply: (m) => reply?.(m, appHome) ?? base(m), ignoreClose });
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
const localEnv = { SSH_CONNECTION: '', SSH_CLIENT: '', SSH_TTY: '' };
const sshEnv = { SSH_CONNECTION: '192.0.2.1 12345 192.0.2.2 22' };

test('toolArgs reads flags into the tool argument names, and kickoff flags into kickoff', () => {
  const p = toolArgs('send', { id: IDLE, message: 'hi', delivery: 'enqueue' });
  assert.deepEqual(p, { session_id: IDLE, message: 'hi', delivery_mode: 'enqueue' });
  assert.equal(toolArgs('send', { id: IDLE, named: true }).named, true);
  const c = toolArgs('create', { project: 'Shepherd', prompt: 'go', mode: 'plan', branch: 'feature-x', 'context-tier': 'long_context' });
  assert.deepEqual(c, { project_id: 'Shepherd', branch_name: 'feature-x', kickoff: { prompt: 'go', mode: 'plan', context_tier: 'long_context' } });
  assert.equal(toolArgs('plan', { id: IDLE, approved: 'false' }).approved, false);
});

test('toolArgs reads one JSON object from --input, and a flag wins over the input', () => {
  const input = JSON.stringify({ session_id: IDLE, message: 'from input', delivery_mode: 'immediate' });
  assert.deepEqual(toolArgs('send', { input, delivery: 'enqueue' }), { session_id: IDLE, message: 'from input', delivery_mode: 'enqueue' });
  assert.deepEqual(toolArgs('send', { input: JSON.stringify({ session_id: IDLE, message: 'm', delivery: 'enqueue', 'as-user': true }) }), { session_id: IDLE, message: 'm', delivery_mode: 'enqueue', as_user: true }, 'a flag\'s own name is taken for its key');
  assert.equal(toolArgs('send', { input: JSON.stringify({ named: true }) }).named, true);
  const c = toolArgs('create', { input: JSON.stringify({ project_id: 'Shepherd', kickoff: { prompt: 'go', permission_mode: 'manual' } }) });
  assert.deepEqual(c, { project_id: 'Shepherd', kickoff: { prompt: 'go', permission_mode: 'manual' } });
});

test('send --named delivers retained work to the listed working predecessor', async () => {
  await withApp(async ({ appHome, home, app, state }) => {
    fs.writeFileSync(path.join(state, 'lineage.json'), JSON.stringify({ sessions: { [IDLE]: { predecessor: WORKING, marker: 'structured', at: new Date().toISOString() } } }));
    const args = ['send', WORKING, '--message', 'Answer to your retained work', '--json', '--copilot-home', appHome];
    const ordinary = await cli(args, { home });
    assert.equal(ordinary.status, 0, ordinary.stderr);
    assert.equal(json(ordinary).session_id, IDLE);
    assert.match(json(ordinary).note, /--named/);
    const named = await cli([...args, '--named'], { home });
    assert.equal(named.status, 0, named.stderr);
    assert.equal(json(named).session_id, WORKING);
    assert.equal(app.received.filter((m) => m.type === 'send_message').at(-1).session_id, WORKING);
  });
});

test('toolArgs refuses what it cannot read, with the verb\'s help as the fix', () => {
  const bad = (verb, input, problem) => assert.throws(() => toolArgs(verb, input), (e) => e.exit === 2 && e.shape.problem === problem && e.shape.fix === `shepherd ${verb} --help`);
  bad('send', { id: IDLE, delivery: 'sometimes' }, '--delivery takes immediate|enqueue');
  bad('send', { input: JSON.stringify({ bogus: 1 }) }, 'unknown input key "bogus" for send; it takes session_id, message, delivery_mode, timeout_ms, idempotency_key, via, as_user, named, wait');
  bad('send', { input: JSON.stringify({ delivery: 'enqueue', delivery_mode: 'immediate' }) }, '"delivery" and "delivery_mode" are the same input; give one');
  bad('send', { input: '[1]' }, '--input needs one JSON object on stdin');
  bad('messages', { id: IDLE, 'request-id': 'check', sent: 'source' }, '--request-id checks one delivery; omit --count and --sent');
  bad('messages', { input: JSON.stringify({ session_id: IDLE, request_id: 'check', count: 3 }) }, '--request-id checks one delivery; omit --count and --sent');
});

test('send help shows how a calling session can be named', async () => {
  const help = await cli(['send', '--help'], { home: os.tmpdir() });
  assert.equal(help.status, 0, help.stderr);
  const text = help.stdout.replace(/\s+/g, ' ');
  assert.match(text, /one live calling session/i);
  assert.match(text, /shepherd send by itself.*literal message.*no PATH prefix, pipe or full path/i);
  assert.match(text, /Examples shepherd send [a-z0-9-]+ --message '[^']+' --why '[^']+' --json/i);
});

test('a local caller without app evidence gets guidance, and sender text cannot become an app identity', async () => {
  await withApp(async ({ appHome, home, app }) => {
    const flags = ['--json', '--copilot-home', appHome];
    const claimed = { session_id: WORKING, name: 'Reviewer', machine: 'source.invalid' };
    const sent = await cli(['send', IDLE, '--message', 'From Reviewer', ...flags], { home, env: { ...localEnv, COPILOT_SESSION_ID: WORKING, SHEPHERD_AGENT: 'reviewer' } });
    assert.equal(sent.status, 0, sent.stderr);
    const { sender, sender_note, next } = json(sent);
    assert.equal(sender, undefined);
    assert.equal(next, `shepherd messages ${IDLE}`);
    assert.match(sender_note, /recipient.*an unknown agent.*next message.*shepherd send by itself.*literal message.*no PATH prefix, pipe or full path/i);
    assert.doesNotMatch(sender_note, /retry|resend|send again|--via|Reviewer/i);
    assert.equal(sent.stderr, `shepherd: ${sender_note}\n`);
    assert.equal(sent.stdout.trim().split('\n').length, 1);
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

test('an Ouro name, reason and environment cannot supply a source or open its conversation', async () => {
  await withApp(async ({ appHome, home, app }) => {
    const flags = ['--json', '--copilot-home', appHome];
    const pretend = await cli(['send', IDLE, '--message', 'From Ouroboros', '--why', 'Ouroboros', ...flags], {
      home, why: false, env: { ...localEnv, OURO_SESSION_ID: 'lane_one', OURO_AGENT_HOME: home, OURO_AGENT: 'Ouroboros' },
    });
    assert.equal(pretend.status, 0, pretend.stderr);
    assert.equal(json(pretend).sender, undefined);
    assert.match(app.received.at(-1).prompt, /^\[From an unknown agent/);
    const plain = await cli(['messages', 'ouro:Example:lane_one', ...flags], { home });
    assert.match(plain.stderr, /--sent/);
    const missing = await cli(['messages', 'ouro:Example:lane_one', '--sent', 'call_abc', ...flags], { home });
    assert.equal(json(missing).evidence, 'unverifiable');
    assert.equal(json(missing).messages, undefined);
  });
});

test('a jq filter keeps the queued receipt on stdout and the local sender warning on stderr', async (t) => {
  if (spawnSync('jq', ['--version']).error?.code === 'ENOENT') return t.skip('jq is not installed');
  await withApp(async ({ appHome, home, app }) => {
    const args = ['send', WORKING, '--why', 'handoff', '--delivery', 'enqueue', '--idempotency-key', 'review', '--json', '--message', 'Review the results', '--copilot-home', appHome];
    const { stdout, stderr } = await promisify(execFile)('/bin/sh', ['-c', `"$@" | jq '{ok,status,request_id}'`, 'sh', process.execPath, bin, ...args],
      { env: { ...process.env, ...localEnv, HOME: home } });
    const sends = app.received.filter((m) => m.type === 'send_message');
    assert.equal(sends.length, 1);
    assert.deepEqual(JSON.parse(stdout), { ok: true, status: 'queued', request_id: sends[0].request_id });
    assert.match(stderr, /^shepherd: .*an unknown agent.*next message.*shepherd send by itself.*\n$/i);
  }, { reply: (m) => m.type === 'send_message' ? [{ type: 'session_message_queued', session_id: m.session_id, request_id: m.request_id, message_id: 'queued' }] : null });
});

test('local text sends warn once and keep the delivery check; previews, owner relays and refusals stay quiet', async () => {
  await withApp(async ({ appHome, home }) => {
    const run = (id, ...flags) => cli(['send', id, '--message', 'Review the results', '--copilot-home', appHome, ...flags], { home, env: localEnv });
    const text = await run(IDLE);
    assert.equal(json(text).next, `shepherd messages ${IDLE}`);
    assert.match(text.stderr, /^shepherd: .*an unknown agent.*next message.*\n$/i);
    assert.doesNotMatch(text.stdout, /unknown agent/i);
    for (const [id, flags, status] of [[IDLE, ['--dry-run'], 0], [IDLE, ['--as-user'], 0], [WORKING, [], 1]]) {
      const r = await run(id, ...flags, '--json');
      assert.equal(r.status, status);
      assert.equal(json(r).sender_note, undefined);
      assert.equal(r.stderr, '');
    }
  }, { refuse: [WORKING] });
});

for (const format of ['text', 'json']) {
  test(`raw SSH send (${format}) labels the message once and tells only the caller how to send the next one`, async () => {
    await withApp(async ({ appHome, home, app }) => {
      const flags = format === 'json' ? ['--json'] : [];
      const sent = await cli(['send', IDLE, '--message', 'Brief', '--copilot-home', appHome, ...flags], { home, env: sshEnv });
      assert.equal(sent.status, 0, sent.stderr);
      assert.equal(sent.stderr, '');
      const r = json(sent); // The text result is indented JSON.
      const sends = app.received.filter((m) => m.type === 'send_message');
      assert.deepEqual(sends.map((m) => [m.session_id, m.prompt]), [[IDLE, `${agentLabel(null)}\nBrief`]]);
      assert.deepEqual([r.ok, r.status, r.delivery_state, r.sender, r.request_id, r.next],
        [true, 'accepted', 'accepted', undefined, sends[0].request_id, `shepherd messages ${IDLE}`]);
      assert.match(r.sender_note, /recipient.*unknown agent/i);
      assert.match(r.sender_note, /next message.*source machine.*shepherd send <id> --via <ssh-host> --message .* --why /i);
      assert.doesNotMatch(r.sender_note, /resend|retry|send again|192\.0\.2\.|Brief/i);
    });
  });
}

// A far host for --via, offline: the pretend ssh (fake-ssh.mjs) runs the far line under a real login shell (`shell`, zsh by
// default) in a fake far home, with `farPath` as its whole PATH, as a short non-interactive SSH PATH can be. Stub Shepherds
// there log their arguments and stdin, then answer with the far home's stub.json; the real one is this checkout's bin.
// Printed commands run through the same pretend ssh, from /bin/sh as a person would paste them.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE_SSH = path.join(HERE, 'fake-ssh.mjs');
const CHECKOUT = path.join(HERE, '..');
const FAR = 'far.invalid';
const STRICT = { flags: ['-T'], options: ['BatchMode=yes', 'StrictHostKeyChecking=yes', 'ForwardAgent=no'] };
const FORWARD = ['send', '--json', '--input', '-', '--why', 'Forward a Shepherd send from the calling session'];
const RELEASE = ['Library', 'Application Support', 'housesitter', 'releases', 'shepherd', 'current'];
const STUB = `#!/usr/bin/env node
import fs from 'node:fs';
const input = fs.readFileSync(0, 'utf8');
fs.appendFileSync(process.env.HOME + '/stub.log', JSON.stringify({ stub: process.argv[1], args: process.argv.slice(2), input }) + '\\n');
const { exit = 0, stdout = '' } = JSON.parse(fs.readFileSync(process.env.HOME + '/stub.json', 'utf8'));
process.stdout.write(stdout, () => process.exit(exit));
`;
// Every login shell installed here, one per real binary. CI installs all but fish, and fails if one is missing there; fish
// runs only where it is installed.
const INSTALLED = ['/bin/zsh', '/usr/bin/zsh', '/bin/bash', '/bin/sh', '/bin/dash', '/usr/bin/dash', '/bin/ksh', '/usr/bin/ksh', '/bin/csh', '/usr/bin/csh', '/bin/tcsh', '/usr/bin/tcsh', '/usr/bin/fish', '/usr/local/bin/fish', '/opt/homebrew/bin/fish']
  .filter((p) => fs.existsSync(p));
const SHELLS = [...new Map(INSTALLED.map((p) => [fs.realpathSync(p), p])).values()];
const missingShells = () => ['zsh', 'bash', 'dash', 'ksh', 'csh', 'tcsh'].filter((name) => !INSTALLED.some((p) => path.basename(p) === name)).filter(() => process.env.CI);
const quote = (v) => `'${v.replace(/'/g, `'\\''`)}'`;
function farHost(home, farPath, { shell, mode = 'up' } = {}) {
  const root = path.join(home, 'hosts');
  const far = path.join(root, 'far');
  const local = path.join(root, 'local-bin');
  fs.mkdirSync(far, { recursive: true });
  fs.mkdirSync(local, { recursive: true });
  const config = path.join(root, 'ssh.json');
  const sshLog = path.join(root, 'ssh.log');
  fs.writeFileSync(path.join(local, 'ssh'), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(FAKE_SSH)} ${quote(config)} "$@"\n`, { mode: 0o755 });
  const lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const h = {
    far,
    env: { PATH: local },
    host: (over) => fs.writeFileSync(config, JSON.stringify({ log: sshLog, hosts: { [FAR]: { home: far, mode, path: farPath.replaceAll('<far>', far), ...(shell ? { shell } : {}), ...over } } })),
    answer: (stdout, exit = 0) => fs.writeFileSync(path.join(far, 'stub.json'), JSON.stringify({ stdout: typeof stdout === 'string' ? stdout : JSON.stringify(stdout), exit })),
    // A stub Shepherd at `file`; `shim` puts it behind a shim like the one `install --cli` writes, which pins node by path.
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
    // A `node` in <far>/<dir> that notes its name, then runs this node.
    node: (dir) => {
      fs.mkdirSync(path.join(far, dir), { recursive: true });
      fs.writeFileSync(path.join(far, dir, 'node'), `#!/bin/sh\necho ${dir} >> "$HOME/node.log"\nexec ${quote(process.execPath)} "$@"\n`, { mode: 0o755 });
      return path.join(far, dir, 'node');
    },
    nodes: () => (fs.existsSync(path.join(far, 'node.log')) ? fs.readFileSync(path.join(far, 'node.log'), 'utf8').trim().split('\n') : []),
    ssh: () => lines(sshLog),
    runs: () => lines(path.join(far, 'stub.log')),
    // A printed command, run as a person would paste it, through the same pretend ssh.
    run: (command) => new Promise((resolve) => {
      const child = spawn('/bin/sh', ['-c', command], { env: { PATH: local } });
      let stdout = '';
      child.stdout.on('data', (c) => { stdout += c; });
      child.on('close', (status) => resolve({ status, stdout }));
      child.stdin.end();
    }),
  };
  h.host();
  h.answer({ ok: true, status: 'accepted', delivery_state: 'accepted', session_id: IDLE, request_id: 'request', next: `shepherd messages ${IDLE}` });
  return h;
}
const MESSAGE = 'A "private" brief\nSecond line';
const viaSend = (appHome, extra = []) => ['send', IDLE, '--via', FAR, '--message', MESSAGE, ...extra, '--json', '--copilot-home', appHome];
// The far Shepherd reads the same pretend app as this one, through its own ~/.copilot.
const shareApp = (h, appHome) => fs.symlinkSync(appHome, path.join(h.far, '.copilot'));

test('the far line runs a ~/.local/bin install under a bare SSH PATH in every login shell here, writes the payload once, and its receipt command keeps the strict SSH options', async () => {
  assert.deepEqual(missingShells(), [], 'CI runs every login shell the README names');
  assert.ok(SHELLS.length >= 2, `shells here: ${SHELLS}`);
  for (const shell of SHELLS) {
    await withApp(async ({ appHome, home, app }) => {
      const h = farHost(home, '/usr/bin:/bin', { shell });
      const stub = h.install(path.join(h.far, '.local', 'bin', 'shepherd'));
      const sent = await cli(viaSend(appHome), { home, env: h.env });
      assert.equal(sent.status, 0, `${shell}: ${sent.stderr}`);
      assert.equal(json(sent).delivery_state, 'accepted', shell);
      const [call, ...again] = h.ssh();
      assert.deepEqual(again, [], `${shell}: one ssh call`);
      assert.deepEqual([call.flags, call.options], [STRICT.flags, STRICT.options]);
      assert.doesNotMatch(call.command, /private|Second line|PATH=|export|profile|rc\b/);
      const input = JSON.parse(call.input);
      assert.deepEqual([input.handoff.request.message, input.handoff.source], [MESSAGE, null]);
      assert.deepEqual(h.runs(), [{ stub, args: FORWARD, input: call.input }], `${shell}: the far Shepherd ran once and read the payload whole`);
      assert.equal(app.received.some((m) => m.type === 'send_message'), false);
      const { next } = json(sent);
      assert.equal(next, `${farCommand(FAR)} messages ${IDLE} --json`);
      assert.equal((await h.run(next)).status, 0);
      assert.deepEqual(h.runs().at(-1).args, ['messages', IDLE, '--json'], `${shell}: the printed check finds the same Shepherd`);
      const read = h.ssh().at(-1);
      assert.deepEqual([read.flags, read.options, h.ssh().length], [STRICT.flags, STRICT.options, 2], 'the printed check keeps the strict SSH options');
    });
  }
});

test('the far script runs under each POSIX /bin/sh here, dash included, and skips a Shepherd or node found only by a relative PATH entry', () => {
  const script = /^exec \/bin\/sh -c '(.*)' shepherd$/.exec(remoteShepherd())[1];
  const inner = [...new Map(['/bin/sh', '/bin/dash', '/usr/bin/dash', '/bin/bash', '/bin/ksh'].filter((p) => fs.existsSync(p)).map((p) => [fs.realpathSync(p), p])).values()];
  for (const sh of inner) {
    const far = fs.mkdtempSync(path.join(os.tmpdir(), 'far-sh-'));
    const run = (env = {}) => spawnSync(sh, ['-c', script, 'shepherd', 'messages', IDLE, '--json'], { cwd: far, env: { HOME: far, PATH: 'bin:/usr/bin:/bin', ...env }, encoding: 'utf8' });
    assert.equal(run().status, 127, `${sh}: nothing installed`);
    fs.mkdirSync(path.join(far, 'bin'));
    fs.writeFileSync(path.join(far, 'bin', 'shepherd'), '#!/bin/sh\necho relative "$@"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(far, 'bin', 'node'), '#!/bin/sh\necho relative-node "$@"\n', { mode: 0o755 });
    fs.mkdirSync(path.join(far, '.local', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(far, 'script.mjs'), '#!/usr/bin/env node\nconsole.log("absolute node");\n');
    fs.symlinkSync(path.join(far, 'script.mjs'), path.join(far, '.local', 'bin', 'shepherd'));
    // Only a fixed absolute node, if this machine has one, may run the script; the relative ones never run.
    const skipped = run();
    assert.ok([0, 127].includes(skipped.status), `${sh}: ${skipped.stdout}${skipped.stderr}`);
    assert.doesNotMatch(skipped.stdout, /relative/, `${sh}: a relative shepherd and a relative node are both skipped`);
    fs.unlinkSync(path.join(far, '.local', 'bin', 'shepherd'));
    fs.writeFileSync(path.join(far, '.local', 'bin', 'shepherd'), '#!/bin/sh\necho shim "$@"\n', { mode: 0o755 });
    assert.equal(run().stdout, `shim messages ${IDLE} --json\n`, sh);
    // A node script with no node to run it is its own refusal, before any payload.
    fs.unlinkSync(path.join(far, '.local', 'bin', 'shepherd'));
    fs.symlinkSync(path.join(far, 'script.mjs'), path.join(far, '.local', 'bin', 'shepherd'));
    fs.mkdirSync(path.join(far, 'empty'));
    const gated = /^exec \/bin\/sh -c '(.*)' shepherd$/.exec(remoteShepherd({ gate: true, nodes: [] }))[1];
    const noNode = spawnSync(sh, ['-c', gated, 'shepherd', 'messages'], { cwd: far, env: { HOME: far, PATH: path.join(far, 'empty') }, encoding: 'utf8' });
    assert.deepEqual([noNode.status, noNode.stdout, refusal(null, noNode.status, noNode.stdout)], [127, 'shepherd-via:no-node\n', null], sh);
    assert.equal(refusal('shepherd-via:no-node', noNode.status, noNode.stdout), 'node');
    assert.match(noNode.stderr, /no node to run .*\.local\/bin\/shepherd: /);
    fs.rmSync(far, { recursive: true, force: true });
  }
});

test('send --via delivers through a real far Shepherd from the install --cli shim, an older symlink and the release folder, on Node 22.18 or later', async () => {
  const [major, minor] = process.versions.node.split('.').map(Number);
  assert.ok(major > 22 || (major === 22 && minor >= 18), `Node ${process.versions.node}`);
  const layouts = {
    shim: (h) => {
      const r = spawnSync(process.execPath, [path.join(CHECKOUT, 'bin', 'shepherd.mjs'), 'install', '--cli', '--bin-dir', path.join(h.far, '.local', 'bin'), '--json'], { env: { ...process.env, HOME: h.far }, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
    },
    symlink: (h) => {
      fs.mkdirSync(path.join(h.far, '.local', 'bin'), { recursive: true });
      fs.symlinkSync(path.join(CHECKOUT, 'bin', 'shepherd.mjs'), path.join(h.far, '.local', 'bin', 'shepherd'));
    },
    release: (h) => {
      fs.mkdirSync(path.join(h.far, ...RELEASE.slice(0, -1)), { recursive: true });
      fs.symlinkSync(CHECKOUT, path.join(h.far, ...RELEASE));
    },
  };
  for (const [layout, install] of Object.entries(layouts)) {
    await withApp(async ({ appHome, home, app }) => {
      const h = farHost(home, '<far>/node-bin:/usr/bin:/bin');
      h.node('node-bin');
      shareApp(h, appHome);
      install(h);
      const sent = await cli(viaSend(appHome), { home, env: { ...h.env, ...sshEnv } });
      assert.equal(sent.status, 0, `${layout}: ${sent.stdout}${sent.stderr}`);
      assert.equal(sent.stderr, '', layout);
      const r = json(sent);
      assert.deepEqual([r.delivery_state, r.via, r.session_id], ['accepted', FAR, IDLE], layout);
      assert.equal(r.sender_note, undefined, 'a handoff with no source is still a --via send');
      const sends = app.received.filter((m) => m.type === 'send_message');
      assert.equal(sends.length, 1, `${layout}: delivered once`);
      assert.ok(sends[0].prompt.includes('Second line'), layout);
      assert.equal(h.ssh().length, 1);
      if (layout !== 'shim') assert.deepEqual(h.nodes(), ['node-bin'], `${layout}: the PATH node ran it, not a fixed one`);
      const read = await h.run(r.next);
      assert.equal(read.status, 0, layout);
      assert.equal(JSON.parse(read.stdout).session_id, IDLE, `${layout}: the printed check ran the real far Shepherd`);
    });
  }
});

test('a node-script Shepherd runs with the node its first line names, else the PATH node, never a fixed node ahead of them', async () => {
  await withApp(async ({ appHome, home }) => {
    const h = farHost(home, '<far>/path-node:/usr/bin:/bin');
    h.node('path-node');
    const named = h.node('named-node');
    const script = path.join(h.far, 'checkout', 'bin', 'shepherd.mjs');
    h.install(script, { shim: false });
    fs.mkdirSync(path.join(h.far, '.local', 'bin'), { recursive: true });
    fs.symlinkSync(script, path.join(h.far, '.local', 'bin', 'shepherd'));
    const shebang = (line) => fs.writeFileSync(script, fs.readFileSync(script, 'utf8').replace(/^#!.*/, line), { mode: 0o755 });
    for (const [line, used] of [[`#!${named}`, 'named-node'], ['#!/usr/bin/env node', 'path-node'], ['#!/no/such/node', 'path-node']]) {
      shebang(line);
      const sent = await cli(viaSend(appHome), { home, env: h.env });
      assert.equal(sent.status, 0, `${line}: ${sent.stderr}`);
      assert.equal(h.nodes().at(-1), used, line);
    }
    assert.deepEqual(h.runs().map((r) => r.args), [FORWARD, FORWARD, FORWARD]);
  });
});

test('send --via prefers Shepherd on the SSH PATH, and its enqueue receipt command runs that one with --json', async () => {
  await withApp(async ({ appHome, home }) => {
    const h = farHost(home, '<far>/bin:/usr/bin:/bin');
    const onPath = h.install(path.join(h.far, 'bin', 'shepherd'));
    h.install(path.join(h.far, '.local', 'bin', 'shepherd'));
    h.answer({ ok: true, status: 'queued', delivery_state: 'accepted', session_id: IDLE, request_id: 'request', receipt_state: 'queued', next: 'read it later' });
    const plan = await cli([...viaSend(appHome, ['--delivery', 'enqueue']), '--dry-run'], { home, env: h.env });
    assert.equal(plan.status, 0, plan.stderr);
    assert.match(plan.stdout, /far\.invalid/, 'a dry run names the host');
    assert.deepEqual([h.ssh(), h.runs()], [[], []], 'a dry run never runs ssh or the far Shepherd');
    const sent = await cli(viaSend(appHome, ['--delivery', 'enqueue']), { home, env: h.env });
    assert.equal(sent.status, 0, sent.stdout + sent.stderr);
    assert.deepEqual(h.runs().map((r) => [r.stub, r.args]), [[onPath, FORWARD]]);
    const { next } = json(sent);
    assert.equal(next, `${farCommand(FAR)} messages ${IDLE} --request-id request --json`);
    assert.equal((await h.run(next)).status, 0);
    assert.deepEqual(h.runs().map((r) => [r.stub, r.args]), [[onPath, FORWARD], [onPath, ['messages', IDLE, '--request-id', 'request', '--json']]]);
  });
});

test('the README and --sent help show one return route to the source, and it reads the real send record there under a bare SSH PATH', async () => {
  const readme = fs.readFileSync(path.join(CHECKOUT, 'README.md'), 'utf8');
  assert.equal(RETURN_ROUTE, `${farCommand('<trusted-source-alias>')} messages <full-source-session-id> --sent <send-id> --json`);
  assert.ok(readme.includes(`\n${RETURN_ROUTE}\n`), 'the README shows it whole, on its own line');
  const help = await cli(['messages', '--help', '--json'], { home: os.tmpdir() });
  assert.ok(JSON.parse(help.stdout).inputSchema.properties.sent.description.includes(RETURN_ROUTE), 'the --sent help shows it whole');
  await withApp(async ({ appHome, home }) => {
    // The far host is the source machine here: its session WORKING ran two literal sends to IDLE over --via.
    const h = farHost(home, '<far>/node-bin:/usr/bin:/bin');
    h.node('node-bin');
    shareApp(h, appHome);
    fs.mkdirSync(path.join(h.far, '.local', 'bin'), { recursive: true });
    fs.symlinkSync(path.join(CHECKOUT, 'bin', 'shepherd.mjs'), path.join(h.far, '.local', 'bin', 'shepherd'));
    const RESOLVED = 'a6000000-0000-4000-8000-000000000006';
    const command = () => `shepherd send ${IDLE} --message 'Brief' --why 'handoff' --via ${FAR} --json`;
    // The full labelled text the destination got, as the source computes it for that send ID.
    const digestOf = (ref) => promptHash(`${agentLabel({ session_id: WORKING, name: 'Lane w-work', machine: os.hostname(), send_id: ref, unverified: true })}\n${formatForApp('Brief')}`);
    const digest = digestOf('toolu_sent');
    const result = { ok: true, status: 'accepted', delivery_state: 'accepted', session_id: RESOLVED, requested_session_id: IDLE, resolved_session_id: RESOLVED,
      request_id: 'req-1', message_id: 'msg-1', sender: { session_id: WORKING, name: 'Lane w-work', machine: os.hostname(), send_id: 'toolu_sent', unverified: true }, via: FAR, prompt_sha256: digest };
    writeHistory(appHome, WORKING, [
      { type: 'session.start', data: { sessionId: WORKING }, at: at(60_000) },
      { type: 'tool.execution_start', data: { toolName: 'bash', toolCallId: 'toolu_sent', arguments: { command: command() } }, at: at(50_000) },
      { type: 'tool.execution_complete', data: { toolCallId: 'toolu_sent', success: true, result: { content: JSON.stringify(result) } }, at: at(40_000) },
      { type: 'tool.execution_start', data: { toolName: 'bash', toolCallId: 'toolu_intent', arguments: { command: command() } }, at: at(30_000) },
    ]);
    const check = async (ref) => {
      const pasted = RETURN_ROUTE.replace('<trusted-source-alias>', FAR).replace('<full-source-session-id>', WORKING).replace('<send-id>', ref);
      const r = await h.run(pasted);
      assert.equal(r.status, 0, r.stdout);
      return JSON.parse(r.stdout);
    };
    const intent = await check('toolu_intent');
    assert.deepEqual([intent.evidence, intent.delivery_state, intent.session_id, intent.send_id, intent.requested_session_id, intent.via, intent.prompt_sha256, intent.request_id],
      ['recorded_intent', 'unknown', WORKING, 'toolu_intent', IDLE, FAR, digestOf('toolu_intent'), undefined], 'a recorded intent is not an arrival');
    const sent = await check('toolu_sent');
    assert.deepEqual([sent.evidence, sent.delivery_state, sent.session_id, sent.send_id, sent.requested_session_id, sent.to, sent.prompt_sha256, sent.request_id, sent.message_id],
      ['recorded_send', 'accepted', WORKING, 'toolu_sent', IDLE, RESOLVED, digest, 'req-1', 'msg-1']);
    for (const call of h.ssh()) assert.deepEqual([call.flags, call.options], [STRICT.flags, STRICT.options]);
  });
});

test('send --via refuses before the payload leaves when the host has no Shepherd to run, in every login shell here', async () => {
  for (const shell of SHELLS) {
    await withApp(async ({ appHome, home, app }) => {
      const h = farHost(home, '/usr/bin:/bin', { shell });
      const sent = await cli(viaSend(appHome), { home, env: h.env });
      assert.equal(sent.status, 1, `${shell}: ${sent.stderr}`);
      assert.equal(json(sent).code, 'no-remote-shepherd', shell);
      assert.match(sent.stderr, /^shepherd: no-remote-shepherd: .*far\.invalid.*nothing was sent\. Fix: .*install --cli.*housesitter deploy shepherd/m);
      const calls = h.ssh();
      assert.equal(calls.length, 1, 'one ssh call, never repeated');
      assert.equal(calls[0].input, '', `${shell}: not one byte of the payload was written`);
      assert.deepEqual(h.runs(), []);
      assert.equal(app.received.some((m) => m.type === 'send_message'), false);
    });
  }
});

test('send --via reports unknown, never not sent, when the far Shepherd fails, answers incompletely or loses the connection after the payload, and never sends again', async () => {
  await withApp(async ({ appHome, home }) => {
    const h = farHost(home, '/usr/bin:/bin');
    h.install(path.join(h.far, '.local', 'bin', 'shepherd'));
    const cases = [
      ['not json', 1], ['', 127], ['{"ok":true', 0],
      [{ ok: false, code: 'no-session', error: 'no session matches. Fix: list the sessions with shepherd sessions.' }, 1, undefined, `Shepherd on ${FAR} answered without a delivery state (no-session: no session matches); `],
      [{ error: { code: 'needs-why', exit: 2, thing: 'send', problem: 'needs --why', fix: 'run shepherd send --help' } }, 2, undefined, `Shepherd on ${FAR} answered without a delivery state (needs-why: needs --why); `],
      [{ ok: false, code: 'odd', error: 'try shepherd send again' }, 1, undefined, `Shepherd on ${FAR} answered without a delivery state (odd: try (a step for that machine, left out) again); `],
      // Valid IDs, but not an acknowledgement send gives: a contradictory, missing or unknown status, or a not-sent that is not failed.
      [{ ok: true, status: 'failed', delivery_state: 'accepted', session_id: IDLE, request_id: 'request' }, 0, undefined, `Shepherd on ${FAR} answered in a shape send does not give (ok true, status failed, delivery_state accepted, exit 0); `],
      [{ ok: true, delivery_state: 'accepted', session_id: IDLE, request_id: 'request' }, 0, undefined, `Shepherd on ${FAR} answered in a shape send does not give (ok true, status missing, delivery_state accepted, exit 0); `],
      [{ ok: true, status: 'delivered', delivery_state: 'accepted', session_id: IDLE, request_id: 'request' }, 0, undefined, `Shepherd on ${FAR} answered in a shape send does not give (ok true, status delivered, delivery_state accepted, exit 0); `],
      [{ ok: false, status: 'accepted', delivery_state: 'accepted', session_id: IDLE, request_id: 'request', reply_state: 'replied' }, 1, undefined, `Shepherd on ${FAR} answered in a shape send does not give (ok false, status accepted, delivery_state accepted, exit 1); `],
      [{ ok: false, delivery_state: 'not_sent', session_id: IDLE, error: 'Not sent' }, 1, undefined, `Shepherd on ${FAR} answered in a shape send does not give (ok false, status missing, delivery_state not_sent, exit 1); `],
      [{ ok: false, status: 'failed', delivery_state: 'not_sent', session_id: IDLE, request_id: 'request', error: 'Not sent' }, 1, undefined, `Shepherd on ${FAR} answered in a shape send does not give (ok false, status failed, delivery_state not_sent, exit 1); `],
      [{ ok: false, status: 'failed', session_id: IDLE, error: 'failed' }, 1, undefined, `Shepherd on ${FAR} answered without a delivery state; `],
      [{ ok: true, status: 'accepted', delivery_state: 'accepted', session_id: IDLE, request_id: 'request' }, 0, 'cut'],
    ];
    for (const [n, [stdout, exit, mode, why]] of cases.entries()) {
      h.host(mode ? { mode } : {});
      h.answer(stdout, exit);
      const sent = await cli(viaSend(appHome), { home, env: h.env });
      assert.equal(sent.status, 1, sent.stderr);
      const r = json(sent);
      assert.equal(r.delivery_state, 'unknown', `${JSON.stringify(stdout)} exit ${exit} ${mode ?? ''}: not a refusal`);
      assert.equal(r.code, undefined);
      const call = h.ssh().at(-1);
      assert.equal(h.ssh().length, n + 1, 'no second ssh call');
      assert.equal(JSON.parse(call.input).handoff.request.message, MESSAGE, 'the payload went once');
      assert.deepEqual(h.runs().map((x) => x.args), Array(n + 1).fill(FORWARD), 'the far Shepherd ran once per send');
      assert.equal(h.runs().at(-1).input, call.input);
      assert.match(r.error, /Do not resend.*Nothing was resent/);
      if (why !== undefined) assert.ok(r.error.startsWith(why), r.error);
      assert.doesNotMatch(r.error.replaceAll(farCommand(FAR), '<far>'), /Fix:|\bshepherd [a-z]/, 'no step points at this machine');
      assert.equal(r.next, `${farCommand(FAR)} sessions --json`);
      assert.ok(r.error.includes(`then ${farCommand(FAR)} messages <candidate-id> --json`), r.error);
    }
    h.host();
    h.answer('');
    assert.equal((await h.run(`${farCommand(FAR)} sessions --json`)).status, 0);
    assert.deepEqual(h.runs().at(-1).args, ['sessions', '--json'], 'the printed recovery command runs under the bare PATH');
  });
});

test('a real far Shepherd\'s refusal names only far reads, and its real accepted timeout is kept as accepted', async () => {
  await withApp(async ({ appHome, home, app }) => {
    const h = farHost(home, '<far>/node-bin:/usr/bin:/bin');
    h.node('node-bin');
    shareApp(h, appHome);
    fs.mkdirSync(path.join(h.far, '.local', 'bin'), { recursive: true });
    fs.symlinkSync(path.join(CHECKOUT, 'bin', 'shepherd.mjs'), path.join(h.far, '.local', 'bin', 'shepherd'));
    const GONE = 'a9000000-0000-4000-8000-000000000009';
    const missing = await cli(['send', GONE, '--via', FAR, '--message', MESSAGE, '--json', '--copilot-home', appHome], { home, env: h.env });
    assert.equal(missing.status, 1, missing.stderr);
    const r = json(missing);
    assert.equal(r.delivery_state, 'unknown');
    assert.ok(r.error.startsWith(`Shepherd on ${FAR} answered without a delivery state (no-session: no session '${GONE}' in the Copilot app); `), r.error);
    assert.doesNotMatch(r.error.replaceAll(farCommand(FAR), '<far>'), /Fix:|\bshepherd [a-z]/, 'the far side\'s local Fix is dropped');
    assert.equal(r.next, `${farCommand(FAR)} sessions --json`);
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 0);

    const timedOut = await cli(viaSend(appHome, ['--wait', '--timeout', '1s']), { home, env: h.env });
    assert.equal(timedOut.status, 1, timedOut.stderr);
    const t = json(timedOut);
    assert.deepEqual([t.ok, t.status, t.delivery_state, t.reply_state, t.session_id], [false, 'accepted', 'accepted', 'timed_out', IDLE], JSON.stringify(t));
    assert.equal(t.next, `${farCommand(FAR)} messages ${IDLE} --json`);
    assert.doesNotMatch(t.error.replaceAll(farCommand(FAR), '<far>'), /\bshepherd [a-z]/);
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1, 'delivered once, never again');
    assert.equal(h.ssh().length, 2);
  });
});

test('far text in every real result shape keeps its diagnosis, drops the far Fix and names only far reads', async () => {
  await withApp(async ({ appHome, home }) => {
    const h = farHost(home, '/usr/bin:/bin');
    h.install(path.join(h.far, '.local', 'bin', 'shepherd'));
    const local = (text) => text.replaceAll(farCommand(FAR), '<far>');
    // The texts src/model-fallback.mjs, operate's sidebar-unlisted refusal and deliver's history_preserved give.
    const cases = [
      [{ ok: false, status: 'failed', session_id: IDLE, delivery_state: 'not_sent', error: `not sent: model fallback for ${IDLE}: no model fits (check: shepherd session ${IDLE})` },
        'not_sent', `not sent: model fallback for ${IDLE}: no model fits (check: <far> session ${IDLE} --json)`],
      [{ ok: false, status: 'failed', session_id: IDLE, delivery_state: 'not_sent', error: 'not sent: sidebar-unlisted: the app did not list its sessions in time. Fix: leave the app down until its hold is lifted.' },
        'not_sent', 'not sent: sidebar-unlisted: the app did not list its sessions in time'],
      [{ ok: false, status: 'failed', session_id: IDLE, request_id: 'request', delivery_state: 'unknown', error: `the app reported history_preserved for session ${IDLE}; delivery is unknown. Run shepherd messages ${IDLE}, then shepherd open ${IDLE} to inspect the conversation` },
        'unknown', `the app reported history_preserved for session ${IDLE}; delivery is unknown. Run <far> messages ${IDLE} --json, then (a step for that machine, left out) to inspect the conversation`],
    ];
    for (const [stdout, state, error] of cases) {
      h.answer(stdout, 1);
      const r = json(await cli(viaSend(appHome), { home, env: h.env }));
      assert.deepEqual([r.delivery_state, local(r.error)], [state, error]);
      assert.doesNotMatch(local(r.error), /Fix:|\bshepherd [a-z]/);
    }
    assert.equal(h.ssh().length, cases.length);
  });
  // The real far Shepherd, with no app serving there: its sidebar-unlisted refusal, without the Fix meant for that machine.
  await withApp(async ({ appHome, home, app }) => {
    const h = farHost(home, '<far>/node-bin:/usr/bin:/bin');
    h.node('node-bin');
    fs.mkdirSync(path.join(h.far, '.local', 'bin'), { recursive: true });
    fs.symlinkSync(path.join(CHECKOUT, 'bin', 'shepherd.mjs'), path.join(h.far, '.local', 'bin', 'shepherd'));
    const r = json(await cli(viaSend(appHome), { home, env: h.env }));
    assert.equal(r.delivery_state, 'not_sent', JSON.stringify(r));
    assert.match(r.error, /^not sent: sidebar-unlisted: no ws\.port or ws\.token in .*: the app is not serving$/);
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 0);
  });
});

test('a --wait answer counts only with a whole reply, and a reply where none belongs makes it unknown', async () => {
  await withApp(async ({ appHome, home }) => {
    const h = farHost(home, '/usr/bin:/bin');
    h.install(path.join(h.far, '.local', 'bin', 'shepherd'));
    const ack = { status: 'accepted', delivery_state: 'accepted', session_id: IDLE, request_id: 'request' };
    const reply = { at: new Date().toISOString(), role: 'assistant', text: 'Done.' };
    const cases = [
      // Kept: the shapes send gives.
      [['--wait'], { ok: true, ...ack, reply_state: 'replied', reply }, 0, 'accepted'],
      [['--wait'], { ok: false, ...ack, reply_state: 'timed_out', error: 'no reply' }, 1, 'accepted'],
      [['--wait'], { ok: false, ...ack, error: 'could not save the receipt' }, 1, 'accepted'],
      [['--wait'], { ok: false, status: 'failed', session_id: IDLE, delivery_state: 'not_sent', reply_state: 'unavailable', error: 'not sent' }, 1, 'not_sent'],
      [[], { ok: true, ...ack }, 0, 'accepted'],
      // Unknown: a wait that succeeds without a whole reply, or a reply or reply state that does not belong.
      [['--wait'], { ok: true, ...ack }, 0, 'unknown'],
      [['--wait'], { ok: true, ...ack, reply_state: 'replied' }, 0, 'unknown'],
      [['--wait'], { ok: true, ...ack, reply_state: 'replied', reply: { at: reply.at, role: 'assistant' } }, 0, 'unknown'],
      [['--wait'], { ok: true, ...ack, reply_state: 'timed_out' }, 0, 'unknown'],
      [['--wait'], { ok: false, ...ack, reply_state: 'timed_out', reply }, 1, 'unknown'],
      [[], { ok: true, ...ack, reply_state: 'replied', reply }, 0, 'unknown'],
      [[], { ok: false, ...ack, reply_state: 'timed_out' }, 1, 'unknown'],
      [[], { ok: false, status: 'failed', session_id: IDLE, delivery_state: 'not_sent', reply, error: 'not sent' }, 1, 'unknown'],
      [['--wait'], { ok: false, status: 'failed', session_id: IDLE, delivery_state: 'not_sent', reply_state: 'replied', reply, error: 'not sent' }, 1, 'unknown'],
      // A whole reply is nonblank text at a time that parses, as send builds it; its text is passed on as it came.
      [['--wait'], { ok: true, ...ack, reply_state: 'replied', reply: { ...reply, text: '  Done.\n' } }, 0, 'accepted'],
      [['--wait'], { ok: true, ...ack, reply_state: 'replied', reply: { ...reply, text: ' \n\t ' } }, 0, 'unknown'],
      [['--wait'], { ok: true, ...ack, reply_state: 'replied', reply: { ...reply, text: '' } }, 0, 'unknown'],
      [['--wait'], { ok: true, ...ack, reply_state: 'replied', reply: { ...reply, at: 'soon' } }, 0, 'unknown'],
      [['--wait'], { ok: true, ...ack, reply_state: 'replied', reply: { ...reply, at: '' } }, 0, 'unknown'],
      // Kept: an enqueue whose deadline passed before dispatch (mode and time noted, nothing sent), and an accepted enqueue
      // with its receipt fields and a separate receipt_error.
      [['--wait', '--delivery', 'enqueue'], { ok: false, status: 'failed', session_id: IDLE, name: 'Lane', delivery_state: 'not_sent', effective_delivery_mode: 'enqueue', sent_at: reply.at, busy_at_send: false, reply_state: 'timed_out', error: 'reply-timeout; no automatic resend was made' }, 1, 'not_sent'],
      [['--delivery', 'enqueue'], { ok: true, ...ack, status: 'queued', effective_delivery_mode: 'enqueue', receipt_state: 'queued', ahead: 0, checked_at: reply.at, history_activity: 'work_in_progress', receipt_error: 'Could not save the delivery check. Do not resend.' }, 0, 'accepted'],
      // Unknown: a not_sent with any sign the message went out, and a success that carries an error.
      [[], { ok: false, status: 'failed', session_id: IDLE, delivery_state: 'not_sent', receipt_state: 'received', checked_at: reply.at, error: 'not sent' }, 1, 'unknown'],
      [[], { ok: false, status: 'failed', session_id: IDLE, delivery_state: 'not_sent', receipt_state: 'queued', ahead: 0, error: 'not sent' }, 1, 'unknown'],
      [[], { ok: false, status: 'failed', session_id: IDLE, delivery_state: 'not_sent', awaiting_permission: true, error: 'not sent' }, 1, 'unknown'],
      [[], { ok: false, status: 'failed', session_id: IDLE, delivery_state: 'not_sent', receipt_note: 'Do not resend.', error: 'not sent' }, 1, 'unknown'],
      [[], { ok: false, status: 'failed', session_id: IDLE, delivery_state: 'not_sent', reused: true, error: 'not sent' }, 1, 'unknown'],
      [[], { ok: false, status: 'failed', session_id: IDLE, delivery_state: 'not_sent', message_id: 'm1', error: 'not sent' }, 1, 'unknown'],
      [[], { ok: true, ...ack, error: 'something went wrong' }, 0, 'unknown'],
      [['--wait'], { ok: true, ...ack, reply_state: 'replied', reply, error: 'something went wrong' }, 0, 'unknown'],
      [[], { ok: true, ...ack, error: '' }, 0, 'unknown'],
      // Kept: each pre-dispatch refusal as send gives it, addressed and with a reason, the requested or the resolved session.
      [[], { ok: false, status: 'failed', session_id: IDLE, delivery_state: 'not_sent', error: 'not sent: sidebar-unlisted: the app did not list its sessions' }, 1, 'not_sent'],
      [['--wait'], { ok: false, status: 'failed', session_id: WAITING, name: 'Lane', delivery_state: 'not_sent', reply_state: 'unavailable', error: 'not sent: could not open the target history (EACCES)' }, 1, 'not_sent'],
      [[], { ok: false, status: 'failed', session_id: WAITING, name: 'Lane', delivery_state: 'not_sent', busy_at_send: false, requested_session_id: IDLE, resolved_session_id: WAITING, error: 'not sent: model fallback failed' }, 1, 'not_sent'],
      // Kept: a dispatch the app did not confirm, with the permission it saw afterwards.
      [[], { ok: false, status: 'failed', session_id: IDLE, name: 'Lane', delivery_state: 'unknown', request_id: 'request', awaiting_permission: true, error: 'no answer in time. After the timeout, Shepherd saw the session waiting for permission.' }, 1, 'unknown', 'kept'],
      // Unknown: a not_sent without its session or its reason, or with a session that is not an ID.
      [[], { ok: false, status: 'failed', delivery_state: 'not_sent', error: 'not sent' }, 1, 'unknown'],
      [[], { ok: false, status: 'failed', session_id: IDLE, delivery_state: 'not_sent' }, 1, 'unknown'],
      [[], { ok: false, status: 'failed', delivery_state: 'not_sent' }, 1, 'unknown'],
      [[], { ok: false, status: 'failed', session_id: IDLE, delivery_state: 'not_sent', error: '  ' }, 1, 'unknown'],
      [[], { ok: false, status: 'failed', session_id: '', delivery_state: 'not_sent', error: 'not sent' }, 1, 'unknown'],
      [[], { ok: false, status: 'failed', session_id: null, delivery_state: 'not_sent', error: 'not sent' }, 1, 'unknown'],
      // Unknown: an accepted failure that does not say why.
      [['--wait'], { ok: false, ...ack, reply_state: 'timed_out' }, 1, 'unknown'],
      [['--wait'], { ok: false, ...ack }, 1, 'unknown'],
      // Unknown: awaiting_permission on an acknowledgement, a refusal, or not as true.
      [[], { ok: true, ...ack, awaiting_permission: true }, 0, 'unknown'],
      [[], { ok: true, ...ack, status: 'queued', awaiting_permission: true }, 0, 'unknown'],
      [['--wait'], { ok: false, ...ack, reply_state: 'timed_out', awaiting_permission: true, error: 'no reply' }, 1, 'unknown'],
      [[], { ok: false, status: 'failed', session_id: IDLE, delivery_state: 'not_sent', awaiting_permission: true, error: 'not sent' }, 1, 'unknown'],
      [[], { ok: false, status: 'failed', session_id: IDLE, delivery_state: 'unknown', request_id: 'request', awaiting_permission: false, error: 'no answer' }, 1, 'unknown'],
    ];
    for (const [n, [flags, stdout, exit, state, kept]] of cases.entries()) {
      h.answer(stdout, exit);
      const r = json(await cli(viaSend(appHome, flags), { home, env: h.env }));
      assert.equal(r.delivery_state, state, `${flags} ${JSON.stringify(stdout)}`);
      if (kept) {
        assert.deepEqual([r.awaiting_permission, r.request_id, r.next], [true, 'request', `${farCommand(FAR)} messages ${IDLE} --json`], 'the far unknown is passed on, with only a far read');
        assert.doesNotMatch(r.error, /send again|update Shepherd/);
      } else if (state === 'unknown') {
        assert.match(r.error, /^Shepherd on far\.invalid answered in a shape send does not give .*Do not resend.*Nothing was resent$/);
        assert.doesNotMatch(r.error, /send again|update Shepherd/, 'no advice to send again');
      }
      if (stdout.reply && state === 'accepted') assert.deepEqual(r.reply, stdout.reply, 'the reply is passed on as it came');
      assert.equal(h.ssh().length, n + 1, 'one ssh call per send, never repeated');
      assert.equal(h.runs().length, n + 1);
    }
  });
});

test('only an older Shepherd\'s standalone handoff refusal is not sent; the same refusal with any delivery evidence is unknown', async () => {
  await withApp(async ({ appHome, home }) => {
    const h = farHost(home, '/usr/bin:/bin');
    h.install(path.join(h.far, '.local', 'bin', 'shepherd'));
    // As an older Shepherd's CLI prints it (src/cli.mjs's AxError JSON), before it dispatches anything.
    const problem = 'unknown input key "handoff" for send; it takes session_id, message, delivery_mode, timeout_ms, idempotency_key, as_user, wait';
    const old = { code: 'bad-input', exit: 2, thing: 'send', problem, fix: 'shepherd send --help', message: `send: ${problem}. Fix: shepherd send --help.` };
    const cases = [
      [{ error: old }, 2, 'not_sent'],
      [{ error: { code: 'bad-input', exit: 2, thing: 'send', problem } }, 2, 'not_sent'],
      [{ error: old, delivery_state: 'accepted', request_id: 'request' }, 2, 'unknown'],
      [{ error: old, ok: false, status: 'failed', delivery_state: 'not_sent', session_id: IDLE }, 2, 'unknown'],
      [{ error: old, reply_state: 'replied', reply: { at: new Date().toISOString(), role: 'assistant', text: 'Done.' } }, 2, 'unknown'],
      [{ error: old, request_id: 'request' }, 2, 'unknown'],
      [{ error: { ...old, request_id: 'request' } }, 2, 'unknown'],
      [{ error: { ...old, delivery_state: 'accepted' } }, 2, 'unknown'],
      [{ error: old }, 1, 'unknown'],
      [{ error: { ...old, exit: 1 } }, 2, 'unknown'],
      [{ error: { ...old, thing: 'messages' } }, 2, 'unknown'],
      [{ error: { ...old, problem: 'unknown input key "handoff" for sender; it takes session_id' } }, 2, 'unknown'],
      [{ error: { ...old, problem: 'unknown input key "handoff" for send-wake' } }, 2, 'unknown'],
      [{ error: { ...old, problem: 'unknown input key "handoff" for send; it takes ' } }, 2, 'unknown'],
      [{ error: { ...old, problem: 'unknown input key "handoff" for send; it takes session_id. Sent anyway' } }, 2, 'unknown'],
      [{ error: { ...old, problem: 'unknown input key "handoff" for send (and request abc)' } }, 2, 'unknown'],
      [{ ok: false, status: 'failed', delivery_state: 'not_sent', session_id: IDLE, error: 'not sent' }, 2, 'unknown'],
      [{ ok: false, status: 'failed', delivery_state: 'not_sent', session_id: IDLE, error: { code: 'x' } }, 1, 'unknown'],
    ];
    for (const [n, [stdout, exit, state]] of cases.entries()) {
      h.answer(stdout, exit);
      const r = json(await cli(viaSend(appHome, ['--wait']), { home, env: h.env }));
      assert.equal(r.delivery_state, state, `exit ${exit} ${JSON.stringify(stdout)}`);
      if (state === 'not_sent') assert.equal(r.error, `Not sent: update Shepherd on ${FAR} to a version with send --via`);
      else {
        assert.match(r.error, /Do not resend.*Nothing was resent$/);
        assert.doesNotMatch(r.error, /update Shepherd|send again/, 'no advice to send again');
      }
      assert.equal(h.ssh().length, n + 1, 'one ssh call per send, never repeated');
      assert.equal(h.runs().length, n + 1);
    }
  });
});

test('send --via keeps the far side\'s not-sent refusals and accepted timeouts, and rewrites its follow-up commands to run that same Shepherd', async () => {
  await withApp(async ({ appHome, home }) => {
    const h = farHost(home, '/usr/bin:/bin');
    h.install(path.join(h.far, '.local', 'bin', 'shepherd'));
    h.answer({ ok: false, status: 'failed', session_id: IDLE, delivery_state: 'not_sent', error: 'Not sent: the session is archived' }, 1);
    const refused = json(await cli(viaSend(appHome), { home, env: h.env }));
    assert.deepEqual([refused.delivery_state, refused.error], ['not_sent', 'Not sent: the session is archived']);
    h.answer({ ok: false, status: 'accepted', session_id: IDLE, request_id: 'request', delivery_state: 'accepted', reply_state: 'timed_out', error: `No reply yet. Check shepherd messages ${IDLE} later; nothing was resent` }, 1);
    const sent = await cli(viaSend(appHome, ['--wait']), { home, env: h.env });
    assert.equal(sent.status, 1, sent.stderr);
    const r = json(sent);
    assert.deepEqual([r.delivery_state, r.reply_state], ['accepted', 'timed_out']);
    const check = /Check (ssh .*) later;/.exec(r.error)?.[1];
    assert.equal(check, `${farCommand(FAR)} messages ${IDLE} --json`);
    h.answer('');
    assert.equal((await h.run(check)).status, 0);
    assert.deepEqual(h.runs().at(-1).args, ['messages', IDLE, '--json']);
    assert.equal(h.ssh().length, 3);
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
    const check = async (exit = 0) => {
      const read = await cli([...first.next.split(' ').slice(1), ...flags], { home });
      assert.equal(read.status, exit, read.stderr);
      assert.doesNotMatch(read.stdout, /Private|messages":/);
      const result = json(read);
      assert.equal(result.delivery_state, 'accepted');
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
    const queued = await check();
    assert.equal(queued.receipt_state, 'queued');
    assert.equal(queued.ahead, 0);
    assert.equal(queued.receipt_note, undefined);
    pending = null;
    const unavailable = await check(1);
    assert.equal(unavailable.receipt_state, 'unavailable');
    assert.equal(unavailable.receipt_note, 'Shepherd could not check both the history and the queue for this request. Do not resend.');
    pending = [];
    const missing = await check();
    assert.equal(missing.receipt_state, 'not_observed');
    assert.equal(missing.receipt_note, 'Neither the history nor the queue showed an exact match for this request. Do not resend.');
    append({ message_id: first.message_id });
    const final = await check();
    assert.equal(final.receipt_state, 'received');
    assert.equal(final.ahead, undefined);
    assert.equal(final.receipt_note, undefined);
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
    const first = await cli(['send', '--input', '-', ...args], { home, env: sshEnv, stdin: JSON.stringify(input) });
    assert.equal(first.status, 0, first.stderr);
    const original = json(first);
    const sends = () => app.received.filter((m) => m.type === 'send_message');
    assert.equal(original.status, 'queued');
    assert.match(original.sender_note, /unknown agent/i);
    assert.equal(original.next, `shepherd messages ${WORKING} --request-id ${original.request_id}`);
    assert.equal(original.request_id, sends()[0].request_id);
    const again = (key) => cli(['send', WORKING, '--message', input.message, '--delivery', 'enqueue', ...(key ? ['--idempotency-key', key] : []), ...args], { home, env: localEnv });
    const local = await again('brief/2');
    const other = json(local);
    assert.equal(other.status, 'queued');
    assert.match(other.sender_note, /unknown agent.*no PATH prefix/i);
    assert.equal(local.stderr, `shepherd: ${other.sender_note}\n`);
    assert.notEqual(other.request_id, original.request_id);
    const replay = await again('brief/2');
    assert.equal(json(replay).reused, true);
    assert.equal(json(replay).sender_note, undefined);
    assert.equal(replay.stderr, '');
    const retry = json(await again(input.idempotency_key));
    assert.equal(retry.request_id, original.request_id);
    assert.equal(retry.message_id, original.message_id);
    assert.equal(retry.status, 'queued');
    assert.equal(retry.reused, true);
    assert.equal(retry.sender_note, undefined, 'caller guidance is not part of the stored receipt');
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

test('messages prints local history and exits within five seconds when the app ignores both listing and close', async () => {
  await withApp(async ({ appHome, home, app }) => {
    const replies = Array.from({ length: 180 }, (_, i) => `${i}: ${'x'.repeat(2048)}`);
    const tail = replies.map((content) => JSON.stringify({ type: 'assistant.message', data: { content } })).join('\n');
    sparseHistory(appHome, IDLE, 96 * 1024 * 1024, `\n${tail}\n`);
    const read = await cli(['messages', IDLE, '--count', '180', '--json', '--copilot-home', appHome], { home, timeout: 5000 });
    assert.equal(read.signal, null, 'the CLI was still running at the deadline');
    assert.equal(read.status, 0, read.stderr);
    const r = json(read);
    assert.equal(r.session_id, IDLE);
    assert.equal(r.unlisted, true);
    assert.match(r.note, /session list.*unavailable/i);
    assert.match(r.note, /check.*successor/i);
    for (const key of ['state', 'name', 'last_activity', 'is_running', 'followed_from']) assert.ok(!(key in r), key);
    assert.equal(r.source, 'local_event_log');
    assert.equal(r.requestedCount, 180);
    assert.deepEqual(r.messages.map((m) => m.text), replies);
    assert.equal(r.beginningReached, false);
    assert.deepEqual(app.received.map((m) => m.type), ['list_workspaces', 'list_general_chat_sessions']);
  }, { reply: () => [], ignoreClose: true });
});

test('a one-shot command exits when the app answers but ignores the close', async () => {
  await withApp(async ({ appHome, home }) => {
    const flags = ['--json', '--copilot-home', appHome];
    const read = await cli(['session', IDLE, ...flags], { home, timeout: 20_000 });
    assert.equal(read.signal, null, 'session was still running at the deadline');
    assert.equal(json(read).id, IDLE);
    const sent = await cli(['send', IDLE, '--message', 'hello', ...flags], { home, timeout: 20_000 });
    assert.equal(sent.signal, null, 'send was still running at the deadline');
    assert.equal(json(sent).ok, true, sent.stdout);
  }, { ignoreClose: true });
});

test('messages warns about unchecked successors in text, without substituting history for a receipt', async () => {
  await withApp(async ({ appHome, home }) => {
    const args = ['messages', IDLE, '--copilot-home', appHome];
    const read = await cli([...args, '--count', '1'], { home });
    assert.equal(read.status, 0, read.stderr);
    assert.match(read.stdout, /session list.*unavailable.*check.*successor/i);
    assert.match(read.stdout, /assistant: Done\./);
    assert.doesNotMatch(read.stdout, /Carry on/);
    for (const flag of ['--request-id', '--sent']) {
      const check = await cli([...args, flag, 'unknown', '--json'], { home });
      assert.equal(check.status, 1);
      assert.equal(json(check).messages, undefined);
    }
  }, { reply: () => [{ type: 'socket_error' }] });
});

test('shepherd send <id> --message --json delivers, and a refused send exits 1 with ok false', async () => {
  await withApp(async ({ appHome, home, app }) => {
    const r = await cli(['send', WORKING, '--message', 'carry on', '--delivery', 'enqueue', '--as-user', '--json', '--copilot-home', appHome], { home, env: sshEnv });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(json(r).status, 'accepted');
    assert.equal(json(r).sender_note, undefined);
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

test('create explains a malformed match in text and JSON and accepts the exact repository id without --add', async () => {
  const repository = { id: 'orchard-root', name: 'Orchard', githubOwner: 'example', githubRepo: 'orchard' };
  await withApp(async ({ appHome, home, app }) => {
    const args = ['create', '--copilot-home', appHome, '--prompt', 'Inspect the fruit', '--as-user', '--branch', 'harvest'];
    for (const flags of [[], ['--json']]) {
      const failed = await cli([...args, '--project', 'example/orchard', '--add', ...flags], { home });
      assert.equal(failed.status, 1);
      assert.match(failed.stderr, /projects-unlisted: .*Orchard.*mainRepoPath/);
      assert.match(failed.stderr, /Fix: .*--project.*orchard-root.*--add/);
      assert.doesNotMatch(failed.stderr, /Inspect the fruit|unrelated/);
      if (flags.length) {
        assert.equal(json(failed).code, 'projects-unlisted');
        assert.ok(failed.stderr.includes(json(failed).error));
      }
    }
    assert.deepEqual(app.received.map((m) => m.type), ['list_repositories', 'list_repositories']);
    const made = await cli([...args, '--project', repository.id, '--json'], { home });
    assert.equal(made.status, 0, made.stderr);
    assert.equal(json(made).session_id, WORKSPACE_SESSION);
    assert.equal(app.received[2].prefer_hydrated, undefined);
    assert.equal(app.received[3].repository_id, repository.id);
    assert.equal(app.received[3].branch_name, 'harvest');
    assert.match(app.received.find((m) => m.type === 'send_message').prompt, /Inspect the fruit$/);
  }, { reply(m) {
    if (m.type === 'list_repositories') return [{ type: 'repository_list', request_id: m.request_id, repositories: [{ id: 'unrelated' }, repository] }];
  } });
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
    repositories.push({ id: 'unrelated' }, repository);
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

test('archive names every Desk schedule before sending, then leaves only the reviewed set behind', async () => {
  await withApp(async ({ appHome, home, app }) => {
    const dir = path.join(home, 'drains');
    fs.mkdirSync(path.join(dir, 'schedules.d'), { recursive: true });
    const save = (file, schedules) => fs.writeFileSync(path.join(dir, file), JSON.stringify({ schedules }));
    const job = { session: IDLE, prompt: 'Private instructions', everyMinutes: 30 };
    save('schedules.json', [{ ...job, name: 'Build monitor' }, { ...job, name: 'Other job', session: WORKING, alertSession: IDLE }]);
    const owner = 'schedules.d/checks.json';
    const checks = [{ ...job, name: 'Daily summary', session: 'w-idle' }, { ...job, session: IDLE.slice(0, 8) }];
    save(owner, checks);
    save('schedules.d/.draft.json', [{ ...job, name: 'Draft' }]);
    writeHistory(appHome, WORKING, [{ type: 'user.message', data: { content: `Succeeds: ${IDLE}` } }, { type: 'assistant.turn_end' }]);
    const options = { home, env: { DESK_DRAINS_DIR: dir } };
    const args = ['archive', IDLE.slice(0, 8), '--keep-worktree', '--copilot-home', appHome];
    const archives = () => app.received.filter(m => m.type.startsWith('archive_'));
    const refused = await cli([...args, '--json'], options);
    assert.deepEqual(archives(), [], 'the first warning must come before the archive frame');
    assert.equal(refused.status, 1);
    const warning = json(refused);
    assert.equal(warning.code, 'desk-schedules');
    assert.deepEqual(warning.desk_schedules.map(s => s.name), ['Build monitor', 'Daily summary', IDLE.slice(0, 8)]);
    assert.equal(warning.successor_id, WORKING);
    for (const text of [refused.stderr, warning.error]) {
      for (const name of ['Build monitor', 'Daily summary', IDLE.slice(0, 8), owner, WORKING, '--keep-worktree', '--leave-schedules']) assert.ok(text.includes(name), text);
      assert.match(text, /name.*old session/i);
      assert.doesNotMatch(text, /Private instructions|Other job|Draft/);
    }
    assert.ok(warning.leave_schedules);
    const preview = await cli([...args, '--dry-run'], options);
    assert.match(preview.stdout, /Build monitor.*Daily summary/);
    save(owner, [...checks, { ...job, name: 'New check' }]);
    const stale = await cli([...args, '--leave-schedules', warning.leave_schedules, '--json'], options);
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /New check/);
    assert.deepEqual(archives(), []);
    const before = fs.readFileSync(path.join(dir, owner));
    const result = await cli(['archive', '--input', '-', '--json', '--copilot-home', appHome], {
      ...options, stdin: JSON.stringify({ session_id: IDLE, keep_worktree: true, leave_schedules: json(stale).leave_schedules }),
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(json(result).desk_schedules, json(stale).desk_schedules);
    assert.match(json(result).note, /Build monitor.*Daily summary.*New check.*stop/i);
    assert.deepEqual(archives().map(m => m.delete_worktree), [false]);
    assert.deepEqual(fs.readFileSync(path.join(dir, owner)), before);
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

for (const type of ['error', 'socket_error']) test(`a hold reported by ${type} survives the sidebar error, without advice to send again`, async () => {
  await withApp(async ({ appHome, home, app }) => {
    const flags = ['--json', '--copilot-home', appHome];
    const read = await cli(['session', IDLE, ...flags], { home });
    assert.equal(read.status, 1);
    assert.equal(json(read).code, 'sidebar-unlisted');
    assert.match(read.stderr, /held down for maintenance/);
    const sent = await cli(['send', IDLE, '--message', 'hello', ...flags], { home });
    assert.equal(json(sent).delivery_state, 'not_sent');
    assert.match(json(sent).error, /held down for maintenance/);
    assert.doesNotMatch(json(sent).error, /running|try again|retry|restart|relaunch/i);
    assert.ok(!app.received.some((m) => m.type === 'send_message'));
  }, { reply: () => [{ type, message: 'the app is held down for maintenance' }] });
});

test('a refusal for another request cannot stop the sidebar lookup', async () => {
  await withApp(async ({ appHome, home }) => {
    const read = await cli(['session', IDLE, '--json', '--copilot-home', appHome], { home });
    assert.equal(read.status, 0, read.stderr);
    assert.equal(json(read).id, IDLE);
  }, { reply: (m) => m.type === 'list_general_chat_sessions' ? [
    { type: 'error', request_id: 'other', message: 'unrelated refusal' },
    { type: 'general_chat_sessions_list', sessions: [] },
  ] : null });
});

test('losing the send acknowledgement leaves delivery unknown and calls for checking the session', async () => {
  await withApp(async ({ appHome, home, app }) => {
    const sent = await cli(['send', IDLE, '--message', 'hello', '--json', '--copilot-home', appHome], { home, env: sshEnv });
    assert.equal(json(sent).delivery_state, 'unknown');
    assert.equal(json(sent).sender_note, undefined);
    assert.match(json(sent).error, /shepherd messages/);
    assert.doesNotMatch(json(sent).error, /safe to (retry|try again)|held down/i);
    assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
  }, { reply: (m) => m.type === 'send_message' ? [{ type: 'socket_error', message: 'lost acknowledgement' }] : null });
});

test('a bad agent verb is a usage error with the fix, and a missing socket does not prove a hold', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-agent-none-'));
  try {
    const bad = await cli(['send', IDLE, '--delivery', 'sometimes'], { home });
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /^shepherd: send: --delivery is one of immediate, enqueue, not "sometimes"\. Fix: shepherd send /);
    const down = await cli(['sessions', '--json', '--copilot-home', path.join(home, 'nothing')], { home });
    assert.equal(down.status, 1);
    assert.match(down.stderr, /^shepherd: sidebar-unlisted: .*no ws\.port/m);
    assert.doesNotMatch(down.stderr, /running|held down|hold is lifted/i);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('an action runs without --why, and a missing id says where to get one', async () => {
  await withApp(async ({ appHome, home }) => {
    const noWhy = await cli(['create', '--name', 'Plans', '--json', '--copilot-home', appHome], { home, why: false });
    assert.equal(noWhy.status, 0, noWhy.stderr);
    assert.equal(json(noWhy).ok, true);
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
