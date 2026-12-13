// The morning sign-in queue, against fakes: items queue without prompting, go out as one message once each morning, and resume.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HOUSESITTER_MAX_ATTEMPTS, dropped, withdraw, RETRY_MS, batchMessage, done, due, housesitterMessage, housesitterSender, list, morning, ouroSender, personalMessage, queue, routeHousesitter, routedToHousesitter, scopeOf, signinConfig, split, status } from '../src/signin.mjs';

const MORNING = new Date(2026, 10, 17, 8, 5).getTime();
const EARLY = new Date(2026, 10, 17, 6, 0).getTime();
const world = (now) => { const state = fs.mkdtempSync(path.join(os.tmpdir(), 'signin-')); const d = { state, now: () => w.now }; const w = { state, d, now }; return w; };
const EV = { command: 'gh api user', output: 'HTTP 403: Resource protected by organization SAML enforcement' };
const EVF = ['--evidence-command', EV.command, '--evidence-output', EV.output];
const ITEM = { evidence: EV, what: 'GitHub passkey', why: 'a release is waiting', resume: 'node release.mjs --resume', tool: 'github-browser' };
const cfg = { session: 'aaaaaaaa-0000-4000-8000-0000000000a1', hour: 8 };

test('an item queues once, with what, why and the resume command; a repeat returns the open item', () => {
  const w = world(EARLY);
  const a = queue(w.d, ITEM);
  assert.equal(queue(w.d, ITEM).id, a.id);
  assert.equal(list(w.d).length, 1);
  assert.throws(() => queue(w.d, { what: 'x' }), /needs what, why and the command that resumes it/);
});

test('the morning goes out as one message, once a day, only from the hour, and only with something open', async () => {
  const w = world(EARLY);
  queue(w.d, ITEM);
  queue(w.d, { ...ITEM, what: 'device code', tool: 'mini' });
  const sent = [];
  const send = async (session, message) => { sent.push([session, message]); return { ok: true }; };
  assert.equal(due(w.d, cfg), false);
  assert.equal((await morning(w.d, cfg, send)).sent, false);
  w.now = MORNING;
  const r = await morning(w.d, cfg, send);
  assert.deepEqual([r.sent, r.count], [true, 2]);
  assert.equal(sent.length, 1);
  assert.match(sent[0][1], /2 things waiting[\s\S]*GitHub passkey[\s\S]*device code/);
  assert.equal((await morning(w.d, cfg, send)).sent, false);
  w.now = MORNING + 86400000;
  assert.equal((await morning(w.d, cfg, send)).sent, false, 'the same batch is not sent again the next day');
  queue(w.d, { ...ITEM, what: 'a new ask', tool: 'other' });
  assert.equal((await morning(w.d, cfg, send)).sent, true);
});

test('a failed send leaves the batch to go out on the next pass, and no session named means the Ouroboros chat, and with none stored no send', async () => {
  const w = world(MORNING);
  queue(w.d, ITEM);
  assert.equal((await morning(w.d, cfg, async () => ({ ok: false, error: 'down' }))).error, 'down');
  assert.equal(due(w.d, cfg), true);
  assert.equal(due(w.d, { ...cfg, session: null }), false);
  fs.writeFileSync(path.join(w.state, 'identity.json'), JSON.stringify({ session_id: 'bbbbbbbb-0000-4000-8000-0000000000b1' }));
  const sent = [];
  await morning(w.d, { ...cfg, session: null }, async (session) => { sent.push(session); return { ok: true }; });
  assert.deepEqual(sent, ['bbbbbbbb-0000-4000-8000-0000000000b1']);
});

test('done resumes the flow: status reads done, the item leaves the batch', () => {
  const w = world(MORNING);
  const a = queue(w.d, ITEM);
  assert.equal(status(w.d, a.id).doneAt, null);
  assert.equal(done(w.d, a.id).length, 1);
  assert.ok(status(w.d, a.id).doneAt);
  assert.equal(batchMessage(list(w.d)), null);
});

test('the CLI queues, previews the batch and marks done', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'signin-cli-'));
  const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'shepherd.mjs');
  const run = (args) => spawnSync(process.execPath, [bin, ...args, '--json', '--copilot-home', home], { encoding: 'utf8', env: { ...process.env, HOME: home, SHEPHERD_SIGNIN_CONFIG: path.join(home, 'none.json') } });
  try {
    const q = run(['signin', 'queue', ...EVF, '--what', 'a demo', '--why', 'just checking', '--resume', 'echo go']);
    assert.equal(q.status, 0, q.stderr);
    const { id } = JSON.parse(q.stdout);
    assert.match(JSON.parse(run(['signin', 'preview']).stdout).message, /1 thing waiting[\s\S]*a demo/);
    assert.equal(JSON.parse(run(['signin', 'status', id]).stdout).state, 'open');
    run(['signin', 'done', id]);
    assert.equal(JSON.parse(run(['signin', 'status', id]).stdout).state, 'done');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

const NASTY = 'GITHUB_BROWSER_RESEED=1 node -e \'import("/x/browser.mjs").then(async m=>{console.log(`a $HOME`)})\' && echo "q" > /dev/null\nsecond line $(date) `x`';

test('a resume command is stored and shown byte for byte, through the CLI too', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'signin-cli-'));
  const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'shepherd.mjs');
  const run = (args) => spawnSync(process.execPath, [bin, ...args, '--json', '--copilot-home', home], { encoding: 'utf8', env: { ...process.env, HOME: home, SHEPHERD_SIGNIN_CONFIG: path.join(home, 'none.json') } });
  try {
    const { id } = JSON.parse(run(['signin', 'queue', ...EVF, '--what', 'w', '--why', 'y', '--resume', NASTY]).stdout);
    const s = JSON.parse(run(['signin', 'status', id]).stdout);
    assert.equal(s.resume, NASTY);
    assert.equal(s.what, 'w');
    assert.equal(s.state, 'open');
    assert.ok(JSON.parse(run(['signin', 'preview']).stdout).message.includes(NASTY));
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('the same tool asking again for the same thing merges, even with different words; a key merges across tools', () => {
  const w = world(EARLY);
  const a = queue(w.d, ITEM);
  assert.equal(a.merged, undefined);
  const b = queue(w.d, { ...ITEM, why: 'rephrased', resume: 'other command' });
  assert.deepEqual([b.id, b.merged], [a.id, true]);
  assert.equal(list(w.d).length, 1);
  const k = queue(w.d, { ...ITEM, what: 'one', tool: 't1', key: 'k' });
  assert.equal(queue(w.d, { ...ITEM, what: 'two', tool: 't2', key: 'k' }).id, k.id);
  assert.equal(list(w.d).length, 2);
});

test('a keyed repeat corrects the open ask in place: new words, resume and evidence, same id', () => {
  const w = world(EARLY);
  const a = queue(w.d, { ...ITEM, key: 'npm', what: 'make a token', resume: 'rerun everything' });
  const b = queue(w.d, { ...ITEM, key: 'npm', what: 'sign in to read the settings', resume: 'read the settings', evidence: { command: 'open settings', output: 'redirected to the sign-in page' } });
  assert.deepEqual([b.id, b.merged, b.at], [a.id, true, a.at]);
  const [only] = list(w.d).filter((i) => i.key === 'npm');
  assert.equal(list(w.d).length, 1);
  assert.deepEqual([only.what, only.resume, only.evidence.output], ['sign in to read the settings', 'read the settings', 'redirected to the sign-in page']);
});

test('an item for someone else is recorded but never goes in the owner batch', async () => {
  const w = world(MORNING);
  const o = queue(w.d, { ...ITEM, forWhom: 'the operator' });
  assert.equal(o.for, undefined);
  const x = queue(w.d, { ...ITEM, what: 'theirs', forWhom: 'Alex' });
  assert.equal(x.for, 'Alex');
  const sent = [];
  await morning(w.d, cfg, async (s, m) => { sent.push(m); return { ok: true }; });
  assert.match(sent[0], /1 thing waiting[\s\S]*GitHub passkey/);
  assert.doesNotMatch(sent[0], /theirs/);
});

test('with SHEPHERD_HOME set, a queue call lands under it and leaves the real home untouched', () => {
  const real = fs.mkdtempSync(path.join(os.tmpdir(), 'signin-real-'));
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'signin-scratch-'));
  const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'shepherd.mjs');
  const env = { ...process.env, HOME: real, SHEPHERD_HOME: scratch };
  for (const k of ['SHEPHERD_SIGNIN_CONFIG']) delete env[k];
  try {
    const r = spawnSync(process.execPath, [bin, 'signin', 'queue', ...EVF, '--what', 'w', '--why', 'y', '--resume', 'x', '--json'], { encoding: 'utf8', env });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(fs.readdirSync(real), []);
    assert.ok(fs.existsSync(path.join(scratch, 'Library', 'Caches', 'shepherd', 'signin-queue.json')));
  } finally { fs.rmSync(real, { recursive: true, force: true }); fs.rmSync(scratch, { recursive: true, force: true }); }
});

const PERSONAL = { card: 'http://127.0.0.1:1/.well-known/agent-card.json', name: 'the personal agent', owner: 'Sam', ouro: 'ouro', identityFile: null };
const pcfg = { ...cfg, personal: PERSONAL, work: ['example-corp/'] };
const WORK = { evidence: EV, what: 'Microsoft sign-in (MFA)', why: 'the work mail sync is waiting', resume: 'node mail.mjs --resume', tool: 'mail' };

test('work is Microsoft, Teams and the configured work patterns; everything else is personal; an explicit scope wins', () => {
  assert.equal(scopeOf(WORK), 'work');
  assert.equal(scopeOf({ ...ITEM, why: 'a Teams meeting bot needs approval' }), 'work');
  assert.equal(scopeOf(ITEM), 'personal');
  assert.equal(scopeOf({ ...ITEM, why: 'add a member to the GitHub teams page' }), 'personal');
  assert.equal(scopeOf({ ...ITEM, resume: 'node ~/microsoft-notes/x.mjs' }), 'personal');
  assert.equal(scopeOf({ ...ITEM, why: 'GitHub is waiting for approval to x (work GitHub account a_b)' }), 'work');
  assert.equal(scopeOf({ ...ITEM, why: 'GitHub is waiting for approval to x (GitHub account a)' }), 'personal');
  assert.equal(scopeOf({ ...ITEM, resume: 'gh -R example-corp/tool run' }, ['Example-Corp/']), 'work');
  assert.equal(scopeOf({ ...WORK, scope: 'personal' }), 'personal');
  const w = world(EARLY);
  assert.equal(queue(w.d, { ...ITEM, scope: 'work' }).scope, 'work');
  assert.throws(() => queue(w.d, { ...ITEM, what: 'other', scope: 'home' }), /scope is work or personal/);
  assert.deepEqual(split([ITEM, WORK], cfg), { work: [ITEM, WORK], personal: [] });
});

test('signin.json names the personal agent by its card; without one the batch is unsplit', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'signin-cfg-'));
  const file = path.join(dir, 'signin.json');
  fs.writeFileSync(file, JSON.stringify({ hour: 9, personal: { card: 'http://x/card', name: 'Pip', owner: 'Sam' }, work: ['acme/', 3] }));
  assert.deepEqual(signinConfig(file), { session: null, hour: 9, personal: { card: 'http://x/card', name: 'Pip', owner: 'Sam', ouro: null, identityFile: null }, work: ['acme/'], housesitter: null });
  fs.writeFileSync(file, JSON.stringify({ personal: { name: 'Pip' } }));
  assert.equal(signinConfig(file).personal, null);
});

test('the personal items go to the personal agent as one intake item with a dated dedupe key; work items stay with the session', async () => {
  const w = world(MORNING);
  queue(w.d, ITEM);
  queue(w.d, { ...ITEM, what: 'device code', tool: 'tv' });
  queue(w.d, WORK);
  const toAgent = [];
  const toSession = [];
  const r = await morning(w.d, pcfg, async (s, m) => { toSession.push([s, m]); return { ok: true }; }, async (card, text) => { toAgent.push([card, text]); return { ok: true }; });
  assert.deepEqual([r.sent, r.count, r.personal, r.error], [true, 3, 'sent', null]);
  assert.equal(toAgent.length, 1);
  assert.equal(toAgent[0][0], PERSONAL.card);
  const m = toAgent[0][1];
  for (const line of [/^from: Shepherd/m, /^urgency: today$/m, /^ask: 2 sign-ins waiting on Sam/m, /^why only Sam: /m, /^steps:$/m, /^deadline: end of today \(2026-11-17\)/m, /^dedupe key: shepherd-signin-2026-11-17$/m]) assert.match(m, line);
  assert.match(m, /GitHub passkey[\s\S]*device code/);
  assert.doesNotMatch(m, /Microsoft/);
  assert.equal(toSession.length, 1);
  assert.match(toSession[0][1], /1 thing waiting[\s\S]*Microsoft sign-in/);
  assert.doesNotMatch(toSession[0][1], /GitHub passkey|unreachable/);
  assert.equal(due(w.d, pcfg), false);
  assert.equal((await morning(w.d, pcfg, async () => assert.fail('sent twice'), async () => assert.fail('sent twice'))).sent, false);
});

test('when the personal agent cannot be reached, its items go to the session with a note saying so', async () => {
  const w = world(MORNING);
  queue(w.d, ITEM);
  queue(w.d, WORK);
  const toSession = [];
  const r = await morning(w.d, { ...pcfg, personal: { ...PERSONAL, name: 'Pip' } }, async (s, m) => { toSession.push(m); return { ok: true }; }, async () => ({ ok: false, error: 'fetch failed' }));
  assert.deepEqual([r.sent, r.count, r.personal], [true, 2, 'fallback']);
  assert.equal(toSession.length, 1);
  assert.match(toSession[0], /^Pip unreachable, so this came here\.\n/);
  assert.equal(r.personalError, 'fetch failed');
  assert.match(toSession[0], /2 things waiting[\s\S]*Microsoft sign-in[\s\S]*GitHub passkey/);
  assert.equal(due(w.d, pcfg), false);
});

test('only personal items need no session; a failed session send retries only the work part', async () => {
  const w = world(MORNING);
  queue(w.d, ITEM);
  assert.equal(due(w.d, { ...pcfg, session: null }), true);
  const agent = [];
  const r = await morning(w.d, { ...pcfg, session: null }, async () => assert.fail('no session'), async (c, t) => { agent.push(t); return { ok: true }; });
  assert.deepEqual([r.sent, r.count, r.personal], [true, 1, 'sent']);
  const w2 = world(MORNING);
  queue(w2.d, ITEM);
  queue(w2.d, WORK);
  const first = await morning(w2.d, pcfg, async () => ({ ok: false, error: 'down' }), async () => ({ ok: true }));
  assert.deepEqual([first.personal, first.error], ['sent', 'down']);
  assert.equal(due(w2.d, pcfg), true);
  const again = [];
  await morning(w2.d, pcfg, async (s, m) => { again.push(m); return { ok: true }; }, async () => assert.fail('personal resent'));
  assert.match(again[0], /1 thing waiting[\s\S]*Microsoft/);
});

test('the personal message keeps a multi-line resume command whole, and is null with nothing to send', () => {
  assert.equal(personalMessage([]), null);
  const m = personalMessage([{ id: 'abc', ...ITEM, resume: 'a\nb' }], { now: MORNING, host: 'h' });
  assert.match(m, /^from: Shepherd, the morning sign-in queue on h$/m);
  assert.match(m, /Then run: \n```\na\nb\n```/);
  assert.match(m, /why only the owner: /);
});

test('the sender runs ouro a2a message with the card, the text, --json and --why, and reads a refusal or a failure', async () => {
  const calls = [];
  const fake = (out) => (cmd, args, opts, cb) => { calls.push([cmd, args]); out(cb); };
  const send = (out, p = PERSONAL) => ouroSender(p, fake(out))('http://c/card', 'hello');
  assert.deepEqual(await send((cb) => cb(null, '{"peerName":"pip","text":"got it","conversationId":"c"}\n', '')), { ok: true, error: null });
  const [cmd, args] = calls[0];
  assert.equal(cmd, 'ouro');
  assert.deepEqual(args.slice(0, 7), ['a2a', 'message', '--to', 'http://c/card', '--text', 'hello', '--json']);
  assert.equal(args[7], '--why');
  assert.ok(!args.includes('--identity-file'));
  await send((cb) => cb(null, '{}', ''), { ...PERSONAL, ouro: '/opt/ouro', identityFile: '/k/id.json' });
  assert.equal(calls[1][0], '/opt/ouro');
  assert.deepEqual(calls[1][1].slice(-2), ['--identity-file', '/k/id.json']);
  assert.deepEqual(await send((cb) => cb(Object.assign(new Error('exit 1')), '', 'fetch failed: ECONNREFUSED')), { ok: false, error: 'fetch failed: ECONNREFUSED' });
  assert.deepEqual(await send((cb) => cb(new Error('exit 1'), '{"ok":false,"reason":"not-a-friend"}', '')), { ok: false, error: 'not-a-friend' });
  assert.deepEqual(await send((cb) => cb(Object.assign(new Error('timed out'), { killed: true, signal: 'SIGTERM' }), '', '')), { ok: true, error: null, unconfirmed: true });
  assert.deepEqual(await ouroSender({ ...PERSONAL, ouro: null }, fake(() => assert.fail('ran')), () => null)('c', 't'), { ok: false, error: 'the ouro CLI was not found' });
});

test('a personal-only morning counts the work route as sent too, so a work item queued later waits for tomorrow, and the reverse', async () => {
  const w = world(MORNING);
  queue(w.d, ITEM);
  await morning(w.d, pcfg, async () => assert.fail('no work items yet'), async () => ({ ok: true }));
  queue(w.d, WORK);
  assert.equal(due(w.d, pcfg), false);
  const w2 = world(MORNING);
  queue(w2.d, WORK);
  await morning(w2.d, pcfg, async () => ({ ok: true }), async () => assert.fail('no personal items yet'));
  queue(w2.d, ITEM);
  assert.equal(due(w2.d, pcfg), false);
});

test('with no session to fall back to, a failed personal agent is tried again after the retry window, not every pass', async () => {
  const w = world(MORNING);
  queue(w.d, ITEM);
  const c = { ...pcfg, session: null };
  let tries = 0;
  const failing = async () => { tries++; return { ok: false, error: 'fetch failed' }; };
  const r = await morning(w.d, c, async () => assert.fail('no session'), failing);
  assert.deepEqual([r.sent, r.error], [false, 'fetch failed']);
  assert.equal(due(w.d, c), false);
  w.now = MORNING + RETRY_MS + 1;
  assert.equal(due(w.d, c), true);
  await morning(w.d, c, async () => assert.fail('no session'), failing);
  assert.equal(tries, 2);
});

test('the CLI preview shows the split when signin.json names a personal agent', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'signin-cli-'));
  const conf = path.join(home, 'signin.json');
  fs.writeFileSync(conf, JSON.stringify({ personal: { card: 'http://127.0.0.1:1/card', name: 'Pip' } }));
  const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'shepherd.mjs');
  const run = (args) => spawnSync(process.execPath, [bin, ...args, '--json', '--copilot-home', home], { encoding: 'utf8', env: { ...process.env, HOME: home, SHEPHERD_SIGNIN_CONFIG: conf } });
  try {
    assert.equal(run(['signin', 'queue', ...EVF, '--what', 'a demo', '--why', 'just checking', '--resume', 'echo go']).status, 0);
    assert.equal(run(['signin', 'queue', ...EVF, '--what', 'Teams device code', '--why', 'the bot', '--resume', 'echo work']).status, 0);
    assert.equal(run(['signin', 'queue', ...EVF, '--what', 'odd one', '--why', 'y', '--resume', 'echo x', '--scope', 'work']).status, 0);
    const p = JSON.parse(run(['signin', 'preview']).stdout);
    assert.equal(p.personal.to, 'http://127.0.0.1:1/card');
    assert.deepEqual(p.personal.items.map((i) => i.what), ['a demo']);
    assert.match(p.personal.message, /dedupe key: shepherd-signin-\d{4}-\d{2}-\d{2}/);
    assert.deepEqual(p.items.map((i) => i.what), ['Teams device code', 'odd one']);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

const bare = (o = {}) => ({ what: 'GitHub passkey', why: 'a release is waiting', resume: 'node release.mjs --resume', tool: 'gh', ...o });
const collect = () => { const sent = []; return { sent, send: async (s, m) => { sent.push(m); return { ok: true }; } }; };

test('an ask without evidence that the step fails is refused, and says what to provide', () => {
  const w = world(MORNING);
  assert.throws(() => queue(w.d, bare()), (e) => /no evidence/.test(e.problem) && /--evidence-command/.test(e.fix));
  assert.throws(() => queue(w.d, bare({ evidence: { command: 'gh api user', output: '' } })), /no evidence/);
  assert.equal(list(w.d).length, 0);
  assert.equal(queue(w.d, bare({ evidence: EV })).evidence.command, 'gh api user');
});

test('evidence older than a day is refused; evidence from the window is kept', () => {
  const w = world(MORNING);
  const at = (h) => new Date(MORNING - h * 3600000).toISOString();
  assert.throws(() => queue(w.d, bare({ evidence: { ...EV, at: at(30) } })), /more than a day old/);
  assert.ok(queue(w.d, bare({ evidence: { ...EV, at: at(3) } })).id);
});

test('a withdrawn ask is never sent', async () => {
  const w = world(MORNING);
  const a = queue(w.d, bare({ evidence: EV }));
  assert.equal(withdraw(w.d, a.id, 'resolved').reason, 'withdrawn: resolved');
  const c = collect();
  assert.equal((await morning(w.d, cfg, c.send)).sent, false);
  assert.deepEqual(c.sent, []);
  assert.equal(status(w.d, a.id).dropped, true);
});

test('incomplete asks are refused at queue and dropped from the queue: no resume body, cut-off text', async () => {
  const w = world(MORNING);
  assert.throws(() => queue(w.d, bare({ evidence: EV, resume: 'gh api -X PUT orgs/o/rulesets/1' })), /write request with no body/);
  assert.throws(() => queue(w.d, bare({ evidence: EV, resume: 'curl -X POST https://x --data' })), /request body/);
  assert.throws(() => queue(w.d, bare({ evidence: EV, why: 'x'.repeat(300) })), /cut off/);
  assert.ok(queue(w.d, bare({ evidence: EV, resume: "gh api -X PUT orgs/o/rulesets/1 --input body.json" })).id);
  const file = path.join(w.state, 'signin-queue.json');
  const q = JSON.parse(fs.readFileSync(file, 'utf8'));
  q.items.push({ id: 'legacy01', what: 'Create a token with Contents and Pull requests: read and write, and s…', why: 'y', resume: 'gh x', tool: 't', evidence: { ...EV, at: new Date(MORNING).toISOString() }, at: new Date(MORNING).toISOString(), doneAt: null });
  fs.writeFileSync(file, JSON.stringify(q));
  const c = collect();
  const r = await morning(w.d, cfg, c.send);
  assert.equal(r.count, 1);
  assert.ok(!c.sent[0].includes('legacy01'));
  assert.match(dropped(w.d).find((x) => x.id === 'legacy01').reason, /cut off/);
});

test('an ask past its expiry, a URL expiry or its evidence window is dropped and never sent', async () => {
  const w = world(MORNING);
  assert.throws(() => queue(w.d, bare({ evidence: EV, expires: new Date(MORNING - 1000).toISOString() })), /already stale/);
  assert.throws(() => queue(w.d, bare({ evidence: EV, resume: `open https://x.test/sso?expires=${Math.floor(MORNING / 1000) - 60}` })), /expired/);
  const keep = queue(w.d, bare({ evidence: EV, what: 'soon', expires: new Date(MORNING + 3600000).toISOString() }));
  const old = queue(w.d, bare({ evidence: EV, what: 'old evidence' }));
  w.now = MORNING + 3 * 3600000;
  const c = collect();
  assert.equal((await morning(w.d, cfg, c.send)).count, 1);
  assert.ok(!c.sent[0].includes(keep.id));
  assert.deepEqual(list(w.d).map((i) => i.id), [old.id]);
  assert.match(status(w.d, keep.id).reason, /expired/);
  w.now = MORNING + 50 * 3600000;
  assert.match(status(w.d, old.id).reason, /expired/);
});

test('legacy items with no evidence are dropped and never sent', async () => {
  const w = world(MORNING);
  fs.writeFileSync(path.join(w.state, 'signin-queue.json'), JSON.stringify({ items: [{ id: 'old00001', what: 'Tandem sign-in', why: 'waiting', resume: 'tandem x', tool: 't', at: new Date(MORNING).toISOString(), doneAt: null }] }));
  const c = collect();
  assert.equal((await morning(w.d, cfg, c.send)).sent, false);
  assert.deepEqual(c.sent, []);
  assert.match(dropped(w.d)[0].reason, /unverified/);
});

test('an unchanged batch is not sent again, a changed one is, and a genuine proven ask still goes out with its proof', async () => {
  const w = world(MORNING);
  queue(w.d, bare({ evidence: EV }));
  const c = collect();
  assert.equal((await morning(w.d, cfg, c.send)).sent, true);
  assert.match(c.sent[0], /GitHub passkey[\s\S]*Proof[\s\S]*gh api user[\s\S]*SAML/);
  w.now = MORNING + 86400000;
  assert.equal((await morning(w.d, cfg, c.send)).sent, false);
  queue(w.d, bare({ evidence: EV, what: 'another' }));
  assert.equal((await morning(w.d, cfg, c.send)).sent, true);
  assert.equal(c.sent.length, 2);
});

const hsCfg = { ...cfg, housesitter: { enabled: true, bin: '/opt/housesitter', as: 'shepherd' } };

test('signin.json parses housesitter shorthand, object config, and disabled states', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'signin-hs-cfg-'));
  const file = path.join(dir, 'signin.json');
  try {
    fs.writeFileSync(file, JSON.stringify({ housesitter: true }));
    assert.deepEqual(signinConfig(file).housesitter, { enabled: true, bin: null, as: 'shepherd' });
    fs.writeFileSync(file, JSON.stringify({ housesitter: { enabled: true, bin: '/opt/hs', as: 'worker' } }));
    assert.deepEqual(signinConfig(file).housesitter, { enabled: true, bin: '/opt/hs', as: 'worker' });
    fs.writeFileSync(file, JSON.stringify({ housesitter: { enabled: true } }));
    assert.deepEqual(signinConfig(file).housesitter, { enabled: true, bin: null, as: 'shepherd' });
    for (const raw of [{ housesitter: false }, { housesitter: { enabled: false, bin: '/opt/hs' } }, { housesitter: { bin: '/opt/hs' } }, {}]) {
      fs.writeFileSync(file, JSON.stringify(raw));
      assert.equal(signinConfig(file).housesitter, null);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('housesitterMessage carries id, host, key, tool, what, why, byte-for-byte resume, evidence, expires and done command', () => {
  const msg = housesitterMessage({ id: 'deadbeef', ...ITEM, key: 'mail-sync', resume: 'line1\nline2', expires: '2026-11-18T00:00:00.000Z', evidence: { ...EV, at: '2026-11-17T06:00:00.000Z' } }, { host: 'controller-host' });
  for (const line of [
    /^id: deadbeef$/m,
    /^host: controller-host$/m,
    /^key: mail-sync$/m,
    /^tool: github-browser$/m,
    /^what: GitHub passkey$/m,
    /^why: a release is waiting$/m,
    /^resume: \n```\nline1\nline2\n```$/m,
    /^evidence: \(2026-11-17T06:00:00\.000Z\) `gh api user` printed: HTTP 403:/m,
    /^expires: 2026-11-18T00:00:00\.000Z$/m,
    /^done: shepherd signin done deadbeef$/m,
  ]) assert.match(msg, line);
});

test('housesitterSender invokes housesitter peer send --op signin --as --json --why and parses sent, queued, refusal, flush error and timeout', async () => {
  const calls = [];
  const fake = (out) => (cmd, args, opts, cb) => { calls.push([cmd, args, opts]); out(cb); };
  const send = (out, h = hsCfg.housesitter) => housesitterSender(h, fake(out))('id: abc\nwhat: SSO');
  assert.deepEqual(
    await send((cb) => cb(null, '{"ok":true,"id":"f00dbabe","status":"sent","to":"housesitter"}\n', '')),
    { ok: true, messageId: 'f00dbabe', delivery: 'sent', error: null },
  );
  const [cmd, args] = calls[0];
  assert.equal(cmd, '/opt/housesitter');
  assert.deepEqual(args.slice(0, 8), ['peer', 'send', 'id: abc\nwhat: SSO', '--op', 'signin', '--as', 'shepherd', '--json']);
  assert.equal(args[8], '--why');
  assert.ok(args[9].length > 10);
  assert.deepEqual(
    await send((cb) => cb(null, '{"ok":true,"id":"11223344","status":"queued","rate_limited":true}\n', '')),
    { ok: true, messageId: '11223344', delivery: 'queued', error: null },
  );
  assert.deepEqual(
    await send((cb) => cb(null, '{"ok":true,"id":"55667788","status":"queued","error":"GitHub PATCH: HTTP 401"}\n', '')),
    { ok: false, messageId: '55667788', delivery: 'queued', error: 'GitHub PATCH: HTTP 401' },
  );
  assert.deepEqual(
    await send((cb) => cb(Object.assign(new Error('exit 2'), { code: 2 }), '', '{"ok":false,"problem":"peer send: --op needs signing key"}\n')),
    { ok: false, messageId: null, delivery: null, error: 'peer send: --op needs signing key' },
  );
  assert.deepEqual(
    await send((cb) => cb(Object.assign(new Error('timed out'), { killed: true, signal: 'SIGTERM' }), '', '')),
    { ok: false, messageId: null, delivery: null, error: 'housesitter peer send timed out' },
  );
  assert.deepEqual(
    await send((cb) => cb(new Error('spawn ENOENT'), '', 'not executable')),
    { ok: false, messageId: null, delivery: null, error: 'not executable' },
  );
  assert.deepEqual(
    await housesitterSender({ enabled: true, bin: null, as: 'shepherd' }, fake(() => assert.fail('ran')), () => null)('x'),
    { ok: false, messageId: null, delivery: null, error: 'the housesitter CLI was not found' },
  );
});

test('routeHousesitter sends eligible owner asks once, keeps them out of the morning batch, and ignores items for others', async () => {
  const w = world(EARLY);
  const a = queue(w.d, WORK);
  const other = queue(w.d, { ...ITEM, what: 'someone else', forWhom: 'Alex' });
  const sent = [];
  const fakeSend = async (text) => { sent.push(text); return { ok: true, messageId: 'aa11bb22', delivery: 'sent', error: null }; };
  const r1 = await routeHousesitter(w.d, hsCfg, fakeSend, { host: 'mac-a' });
  assert.deepEqual(r1.routed, [{ id: a.id, messageId: 'aa11bb22', delivery: 'sent' }]);
  assert.deepEqual(r1.failed, []);
  assert.equal(sent.length, 1);
  assert.match(sent[0], new RegExp(`^id: ${a.id}$`, 'm'));
  assert.match(sent[0], /what: Microsoft sign-in \(MFA\)/);
  assert.match(sent[0], /resume: node mail\.mjs --resume/);
  assert.doesNotMatch(sent[0], /someone else/);
  const cur = status(w.d, a.id);
  assert.equal(routedToHousesitter(cur), true);
  assert.equal(cur.housesitter.status, 'sent');
  assert.equal(cur.housesitter.messageId, 'aa11bb22');
  assert.equal(status(w.d, other.id).housesitter, undefined);
  // Repeating routeHousesitter or re-queuing the same unkeyed item never sends a duplicate.
  assert.deepEqual((await routeHousesitter(w.d, hsCfg, fakeSend)).skipped, [a.id]);
  queue(w.d, WORK);
  assert.deepEqual((await routeHousesitter(w.d, hsCfg, fakeSend)).skipped, [a.id]);
  assert.equal(sent.length, 1);
  // Morning batch skips routed items so the owner is not woken up.
  w.now = MORNING;
  assert.equal(due(w.d, hsCfg), false);
  const m = collect();
  assert.equal((await morning(w.d, hsCfg, m.send)).sent, false);
  assert.deepEqual(m.sent, []);
});

test('a keyed repeat with identical ask does not re-send to Housesitter, while a material update routes once', async () => {
  const w = world(EARLY);
  const a = queue(w.d, { ...WORK, key: 'mail' });
  const sent = [];
  const fakeSend = async (text) => { sent.push(text); return { ok: true, messageId: `msg${sent.length}`, delivery: 'sent', error: null }; };
  await routeHousesitter(w.d, hsCfg, fakeSend);
  assert.equal(sent.length, 1);
  // Same ask, fresher evidence.at timestamp: preserved routing state, no duplicate send.
  w.now = EARLY + 30 * 60000;
  queue(w.d, { ...WORK, key: 'mail', evidence: { ...EV, at: new Date(w.now).toISOString() } });
  const rSame = await routeHousesitter(w.d, hsCfg, fakeSend);
  assert.deepEqual(rSame.routed, []);
  assert.deepEqual(rSame.skipped, [a.id]);
  assert.equal(sent.length, 1);
  // Changed resume command on the same key: routes the corrected ask once.
  queue(w.d, { ...WORK, key: 'mail', resume: 'node mail.mjs --resume --v2' });
  assert.equal(routedToHousesitter(status(w.d, a.id)), false);
  const rChanged = await routeHousesitter(w.d, hsCfg, fakeSend);
  assert.equal(rChanged.routed.length, 1);
  assert.equal(sent.length, 2);
  assert.match(sent[1], /resume: node mail\.mjs --resume --v2/);
  assert.equal(routedToHousesitter(status(w.d, a.id)), true);
  assert.deepEqual((await routeHousesitter(w.d, hsCfg, fakeSend)).skipped, [a.id]);
  assert.equal(sent.length, 2);
});

test('failed Housesitter routing records the error, backs off retries, and falls back safely to the morning queue', async () => {
  const w = world(EARLY);
  const a = queue(w.d, WORK);
  const b = queue(w.d, ITEM);
  let calls = 0;
  const failing = async () => { calls++; return { ok: false, messageId: null, delivery: null, error: 'signing key missing' }; };
  const r1 = await routeHousesitter(w.d, hsCfg, failing, { id: a.id });
  assert.deepEqual(r1.failed, [{ id: a.id, error: 'signing key missing' }]);
  assert.equal(status(w.d, a.id).housesitter.status, 'failed');
  assert.equal(status(w.d, a.id).housesitter.attempts, 1);
  assert.equal(routedToHousesitter(status(w.d, a.id)), false);
  // Within RETRY_MS, item a is skipped while unattempted item b still routes.
  const succeedB = async () => ({ ok: true, messageId: 'bb22', delivery: 'sent', error: null });
  const r2 = await routeHousesitter(w.d, hsCfg, succeedB);
  assert.deepEqual(r2.skipped, [a.id]);
  assert.deepEqual(r2.routed, [{ id: b.id, messageId: 'bb22', delivery: 'sent' }]);
  // After RETRY_MS, item a retries up to HOUSESITTER_MAX_ATTEMPTS, then stops retrying.
  for (let attempt = 2; attempt <= HOUSESITTER_MAX_ATTEMPTS; attempt++) {
    w.now += RETRY_MS + 1;
    const rr = await routeHousesitter(w.d, hsCfg, failing, { id: a.id });
    assert.equal(rr.failed.length, 1);
    assert.equal(status(w.d, a.id).housesitter.attempts, attempt);
  }
  w.now += RETRY_MS + 1;
  assert.deepEqual((await routeHousesitter(w.d, hsCfg, failing, { id: a.id })).skipped, [a.id]);
  assert.equal(calls, HOUSESITTER_MAX_ATTEMPTS);
  // At morning hour, ONLY failed item a goes into the morning batch; routed item b stays out.
  w.now = MORNING + 86400000;
  assert.equal(due(w.d, hsCfg), true);
  const m = collect();
  const mr = await morning(w.d, hsCfg, m.send);
  assert.deepEqual([mr.sent, mr.count], [true, 1]);
  assert.match(m.sent[0], /Microsoft sign-in/);
  assert.doesNotMatch(m.sent[0], /GitHub passkey/);
});

test('a Housesitter flush failure that already wrote a messageId falls back to morning without re-sending peer duplicates', async () => {
  const w = world(EARLY);
  const a = queue(w.d, WORK);
  let calls = 0;
  const outboxedErr = async () => { calls++; return { ok: false, messageId: 'outbox01', delivery: 'queued', error: 'HTTP 500' }; };
  const r = await routeHousesitter(w.d, hsCfg, outboxedErr);
  assert.equal(r.failed.length, 1);
  assert.equal(status(w.d, a.id).housesitter.messageId, 'outbox01');
  w.now += RETRY_MS * 2;
  assert.deepEqual((await routeHousesitter(w.d, hsCfg, outboxedErr)).skipped, [a.id]);
  assert.equal(calls, 1, 'never appends a second copy to Housesitter outbox');
  w.now = MORNING;
  assert.equal(due(w.d, hsCfg), true);
});

test('disabled or unconfigured housesitter leaves routeHousesitter as a no-op and morning behavior unchanged', async () => {
  const w = world(MORNING);
  queue(w.d, ITEM);
  queue(w.d, WORK);
  const r = await routeHousesitter(w.d, pcfg, async () => assert.fail('must not run when housesitter is off'));
  assert.deepEqual(r, { routed: [], failed: [], skipped: [] });
  const toAgent = [];
  const toSession = [];
  const mr = await morning(w.d, pcfg, async (s, m) => { toSession.push(m); return { ok: true }; }, async (c, t) => { toAgent.push(t); return { ok: true }; });
  assert.deepEqual([mr.sent, mr.count, mr.personal], [true, 2, 'sent']);
  assert.equal(toAgent.length, 1);
  assert.equal(toSession.length, 1);
});

test('CLI queues and routes to Housesitter, skips duplicates, shows routing state in list/status/preview, and falls back safely on failure', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'signin-hs-cli-'));
  const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'shepherd.mjs');
  const logFile = path.join(home, 'hs-calls.jsonl');
  const fakeHs = path.join(home, 'fake-housesitter.mjs');
  const conf = path.join(home, 'signin.json');
  fs.writeFileSync(fakeHs, [
    `#!${process.execPath}`,
    "import fs from 'node:fs';",
    `const log = ${JSON.stringify(logFile)};`,
    'const args = process.argv.slice(2);',
    "fs.appendFileSync(log, JSON.stringify(args) + '\\n');",
    "if (process.env.FAKE_HS_FAIL === '1') { console.error(JSON.stringify({ ok: false, problem: 'no signing key' })); process.exit(2); }",
    "console.log(JSON.stringify({ ok: true, id: 'hs998877', status: 'sent', to: 'housesitter' }));",
  ].join('\n'), { mode: 0o755 });
  fs.writeFileSync(conf, JSON.stringify({ housesitter: { enabled: true, bin: fakeHs, as: 'shepherd' } }));
  const run = (args, extraEnv = {}) => spawnSync(process.execPath, [bin, ...args, '--copilot-home', home], {
    encoding: 'utf8',
    env: { ...process.env, HOME: home, SHEPHERD_SIGNIN_CONFIG: conf, ...extraEnv },
  });
  try {
    // 1. Happy path: routes immediately on queue, keeps item out of preview's morning batch.
    const q1 = run(['signin', 'queue', ...EVF, '--what', 'Work SSO', '--why', 'sync paused', '--resume', 'node sync.mjs --resume', '--key', 'sync', '--json']);
    assert.equal(q1.status, 0, q1.stderr);
    const j1 = JSON.parse(q1.stdout);
    assert.equal(j1.routed, 'housesitter');
    assert.equal(j1.housesitter.status, 'sent');
    assert.equal(j1.housesitter.messageId, 'hs998877');
    const calls1 = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(calls1.length, 1);
    assert.equal(calls1[0][0], 'peer');
    assert.equal(calls1[0][1], 'send');
    assert.match(calls1[0][2], new RegExp(`id: ${j1.id}[\\s\\S]*what: Work SSO[\\s\\S]*resume: node sync\\.mjs --resume`));
    assert.equal(calls1[0][3], '--op');
    assert.equal(calls1[0][4], 'signin');
    assert.equal(calls1[0][5], '--as');
    assert.equal(calls1[0][6], 'shepherd');
    // Re-queue same keyed ask: deduplicated, no second housesitter invocation.
    const qDup = run(['signin', 'queue', ...EVF, '--what', 'Work SSO', '--why', 'sync paused', '--resume', 'node sync.mjs --resume', '--key', 'sync', '--json']);
    assert.equal(qDup.status, 0, qDup.stderr);
    assert.equal(JSON.parse(qDup.stdout).merged, true);
    assert.equal(fs.readFileSync(logFile, 'utf8').trim().split('\n').length, 1);
    // list, status and preview show Housesitter routing cleanly.
    const listOut = run(['signin', 'list']);
    assert.match(listOut.stdout, /\[routed to housesitter at .* \(hs998877\)\]/);
    const statusOut = run(['signin', 'status', j1.id]);
    assert.match(statusOut.stdout, /open \(routed to housesitter at .*, message hs998877\)/);
    const prev1 = JSON.parse(run(['signin', 'preview', '--json']).stdout);
    assert.equal(prev1.due, false);
    assert.deepEqual(prev1.items, []);
    assert.equal(prev1.message, null);
    assert.equal(prev1.housesitter.items.length, 1);
    assert.equal(prev1.housesitter.items[0].id, j1.id);
    // 2. Failure path: item is still persisted and stays eligible for the morning batch.
    const qFail = run(['signin', 'queue', ...EVF, '--what', 'Fallback SSO', '--why', 'backup paused', '--resume', 'node backup.mjs --resume', '--json'], { FAKE_HS_FAIL: '1' });
    assert.equal(qFail.status, 0, qFail.stderr);
    const jFail = JSON.parse(qFail.stdout);
    assert.equal(jFail.routed, 'morning');
    assert.equal(jFail.housesitter.status, 'failed');
    assert.equal(jFail.housesitter.error, 'no signing key');
    const prev2 = JSON.parse(run(['signin', 'preview', '--json']).stdout);
    assert.deepEqual(prev2.items.map((i) => i.id), [jFail.id]);
    assert.match(prev2.message, /Fallback SSO/);
    assert.doesNotMatch(prev2.message, /Work SSO/);
    assert.match(run(['signin', 'status', jFail.id]).stdout, /housesitter failed: no signing key; queued for the morning/);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
