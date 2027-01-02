import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';

const release = path.resolve(process.env.PROBE_RELEASE);
const version = JSON.parse(fs.readFileSync(path.join(release, 'package.json'))).version;
const cases = [
  'mode', 'workspace', 'both', 'refusal', 'disconnect', 'unlisted', 'late-claim',
  'closed-after', 'closed-before', 'received', 'queued', 'queue-unreadable',
  'running', 'restarted', 'damaged', 'rewritten', 'missing-receipt', 'closed-claim',
];
if (!process.env.PROBE_CASE) {
  for (const name of cases) for (let repeat = 1; repeat <= 3; repeat++) {
    const root = path.resolve('probe-evidence', version, `${name}-${repeat}`);
    fs.mkdirSync(root, { recursive: true });
    console.log(`Created profile: ${root}`);
    const env = { ...process.env, PROBE_CASE: name, PROBE_ROOT: root, HOME: root, USERPROFILE: root,
      XDG_CONFIG_HOME: path.join(root, '.config'), XDG_CACHE_HOME: path.join(root, '.cache'),
      XDG_STATE_HOME: path.join(root, '.local', 'state'), XDG_DATA_HOME: path.join(root, '.local', 'share') };
    for (const key of Object.keys(env)) if (/^(SHEPHERD_|DESK_)/.test(key)) delete env[key];
    const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], { env, encoding: 'utf8', timeout: 45_000 });
    fs.writeFileSync(path.join(root, 'stdout.txt'), result.stdout ?? '');
    fs.writeFileSync(path.join(root, 'stderr.txt'), result.stderr ?? '');
    console.log(result.stdout);
    if (result.status !== 0) throw new Error(`${version} ${name}: ${result.stderr || result.error}`);
  }
  process.exit(0);
}

const load = (name) => import(pathToFileURL(path.join(release, 'src', name)).href);
const [{ deps }, { drainsDir }, { runWakeRunners, runnerDeps }, { readPickups }] = await Promise.all([
  load('sessions.mjs'), load('store.mjs'), load('wakes.mjs'), load('pickups.mjs'),
]);
const { startFakeApp } = await import('../test/fake-app.mjs');
const { copilotReplies, WORKSPACE_SESSION: session } = await import('../test/fake-copilot.mjs');
const name = process.env.PROBE_CASE, root = process.env.PROBE_ROOT;
const home = path.join(root, 'app'), state = path.join(root, 'shepherd');
const dir = drainsDir();
fs.mkdirSync(dir, { recursive: true });
const config = path.join(dir, 'config.json'), deskState = path.join(dir, 'state.json'), launcher = path.join(dir, 'run.mjs');
fs.writeFileSync(config, JSON.stringify({ drains: [{ repo: 'example/widgets', pickupJournal: {} }] }));
const id = `pickup-${'a1'.repeat(32)}`, repo = 'example/widgets';
const offer = { repo, number: 7, title: 'Repair a widget', updatedAt: '2026-11-16T15:58:00Z',
  seenAt: '2026-11-16T16:00:00.000Z', why: 'new issue', pickupId: id, code: 'drains_pickup_unconfirmed',
  message: 'Read example/widgets#7 and check who is working on it.',
  claimMarker: '<!-- ouro-drain-status -->\n<!-- ouro-pickup 00000000-0000-4000-8000-000000000007 claim -->',
  answerMarker: '<!-- ouro-drain-status -->\n<!-- ouro-pickup 00000000-0000-4000-8000-000000000007 answer -->',
  ack: [process.execPath, launcher, 'ack', '--repo', repo, '--wake', id, '--config', config, '--state', deskState] };
const entry = { number: 7, updatedAt: offer.updatedAt, offeredAt: offer.seenAt, status: 'unconfirmed', runnerSave: 'pending' };
const workspaces = [], calls = [];
const base = copilotReplies({ workspaces, projects: [{ id: 'p1', name: 'widgets', mainRepoPath: root, githubOwner: 'example', githubRepo: 'widgets' }] });
let hook = () => null, claim = false, clock = Date.now();
const start = clock;
const app = await startFakeApp(home, { reply: (m, say) => {
  if (m.type === 'create_session' && !workspaces.length)
    workspaces.push({ id: 'w-new', repositoryId: 'p1', workspaceType: 'worktree',
      session: { sessionId: session, isRunning: true, executionLocation: 'local' } });
  return hook(m, say) ?? base(m);
} });
const d = { ...deps({ copilotHome: home, state }), now: () => clock, sendWaitMs: 1500, sql: async () => [] };
const exchange = d.exchange;
let slowMode = false, slowWorkspace = false;
d.exchange = Object.assign(async (frames, options) => {
  if (slowWorkspace && frames[0].type === 'list_workspaces' && options.waitMs === 120_000) return [];
  return exchange(frames, { ...options, waitMs: Math.min(options.waitMs ?? 1500, 1500) });
}, { supportsBeforeSend: true });
const runner = { name: 'pickups', command: [process.execPath, launcher, 'poll', '--pickup-receipts', '--config', config, '--state', deskState],
  everySeconds: 300, delivery: 'immediate', pickups: {} };
const ok = (value) => ({ ok: true, stdout: JSON.stringify(value), error: null });
const run = async (argv) => {
  const kind = argv[2] === 'ack' ? 'ack' : argv.includes('--resume') ? 'resume' : 'poll';
  calls.push({ kind, at: clock });
  if (kind === 'ack') { entry.runnerSave = 'saved'; return ok({ ok: true, changed: true, reason: 'saved' }); }
  if (kind === 'resume' && claim) return ok({ errors: [{ error: 'Somebody has claimed the issue', code: 'drains_pickup_claimed' }] });
  return ok({ at: offer.seenAt, wakes: [], pickups: kind === 'poll' && entry.runnerSave === 'pending' ? [offer] : [],
    ...(kind === 'resume' ? { resumed: offer } : {}), pickupState: { [repo]: [entry] }, status: [], errors: [], calls: 1 });
};
const observations = [];
const count = (type) => app.received.filter((m) => m.type === type).length;
const append = (...events) => {
  const file = d.historyPath(session);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, events.map((e) => JSON.stringify({ timestamp: new Date(clock).toISOString(), ...e }) + '\n').join(''));
};
const go = async (ms) => {
  clock = start + ms;
  const result = (await runWakeRunners(state, [runner], runnerDeps(d, clock, run))).pickups;
  observations.push({ ms, sends: count('send_message'), creates: count('create_session'), result, pickups: readPickups(state) });
};
const mode = () => append({ type: 'session.mode_changed', data: { newMode: 'autopilot' } });
try {
  if (['mode', 'workspace', 'both', 'late-claim', 'unlisted'].includes(name)) {
    slowMode = true;
    hook = (m) => slowMode && m.type === 'set_session_mode' ? [] : null;
    await go(0);
    mode();
    if (['workspace', 'both', 'unlisted'].includes(name)) {
      slowWorkspace = true;
      d.sql = async (query) => query.includes("LOWER(w.id) = 'w-new'")
        ? [{ project_session_id: 'w-new', session_id: session, archived: 0 }] : [];
    }
    if (name === 'unlisted') workspaces.length = 0;
    if (name === 'late-claim') claim = true;
    await go(15 * 60_000);
    await go(2 * 3600_000);
    await go(3 * 3600_000);
  } else if (['refusal', 'disconnect'].includes(name)) {
    hook = (m) => {
      if (m.type !== 'set_session_mode') return null;
      mode();
      return name === 'refusal'
        ? [{ type: 'session_mode_result', session_id: m.session_id, request_id: m.request_id, ok: false, error: 'refused' }]
        : [{ type: 'socket_error', message: 'closed' }];
    };
    await go(0);
    await go(3600_000);
  } else {
    const before = ['closed-before', 'rewritten'].includes(name);
    append({ type: 'session.start', timestamp: new Date(start - 9000).toISOString(), data: { sessionId: session } },
      ...(before ? [{ type: 'session.shutdown', timestamp: new Date(start - 5000).toISOString(), data: {} }] : []));
    hook = (m) => m.type !== 'send_message' ? null : before
      ? [{ type: 'send_message_result', session_id: m.session_id, request_id: m.request_id, ok: false, error: 'history_preserved' }] : [];
    await go(0);
    hook = () => null;
    workspaces[0].session.isRunning = false;
    if (!before) append({ type: 'session.resume', timestamp: new Date(start + 500).toISOString(), data: { sessionId: session } },
      { type: 'session.shutdown', timestamp: new Date(start + 1000).toISOString(), data: {} });
    if (name === 'received') append({ type: 'user.message', data: { content: 'A received message' } });
    if (name === 'restarted') append({ type: 'session.resume', timestamp: new Date(start + 2000).toISOString(), data: { sessionId: session } });
    if (name === 'running') workspaces[0].session.isRunning = true;
    if (name === 'damaged') fs.appendFileSync(d.historyPath(session), '{"type":\n');
    if (name === 'rewritten') {
      const file = d.historyPath(session), size = fs.statSync(file).size;
      append({ type: 'user.message', data: { content: 'A received message' } });
      fs.truncateSync(file, size);
      fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
    }
    if (name === 'missing-receipt') fs.renameSync(path.join(state, 'create-receipts'), path.join(root, 'saved-receipts'));
    if (name === 'closed-claim') claim = true;
    if (['queued', 'queue-unreadable'].includes(name)) hook = (m) => m.type !== 'get_session_queue' ? null
      : name === 'queued' ? [{ type: 'command_result', request_id: m.request_id, session_id: session,
        data: { items: [{ kind: 'message', text: 'Queued message' }] } }] : [{ type: 'socket_error' }];
    await go(15 * 60_000);
    await go(59 * 60_000);
    await go(75 * 60_000);
    fs.renameSync(path.join(state, 'wake-runners.json'), path.join(root, 'before-restart.json'));
    await go(3 * 3600_000);
  }
  const sends = app.received.filter((m) => m.type === 'send_message');
  const result = { version, name, identity: { release, home, state, session, standIns: 'fake WebSocket app; synthetic Desk and SQL rows' },
    sends: sends.map((m) => ({ session: m.session_id, request: m.request_id, prompt: m.prompt })),
    creates: count('create_session'), observations, calls };
  fs.writeFileSync(path.join(root, 'observation.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify({ version, name, creates: result.creates, sends: sends.length,
    sameSession: sends.every((m) => m.session_id === session),
    samePrompt: sends.every((m) => m.prompt === sends[0]?.prompt),
    timeline: observations.map((o) => [o.ms / 60_000, o.sends, o.result.lastPickupsDelivered ?? 0, o.result.lastError ?? null]) }));
} finally {
  await app.close();
}
