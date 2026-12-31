// A synthetic authoritative receiver for the proposed conformance contract only.
// It is deliberately NOT exported by Shepherd or installed into any production path.
// Synchronous transitions model one host's atomic boundary; restart tests exercise
// persisted records, not a claim of fsync/power-loss durability on a real cloud host.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { deps } from '../src/index.mjs';
import { send } from '../src/operate.mjs';
import { startFakeApp } from './fake-app.mjs';
import { copilotReplies } from './fake-copilot.mjs';
import { sandbox } from './setup.mjs';

const WORKER = 'a3000000-0000-4000-8000-000000000003';
const CORRECTION = 'a4000000-0000-4000-8000-000000000004';
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const git = (cwd, ...args) => execFileSync('git', args, {
  cwd, encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(cwd, '.absent-global-gitconfig') },
}).trim();

function gitState(cwd) {
  const untracked = git(cwd, 'ls-files', '--others', '-z').split('\0').filter(Boolean);
  const tracked = git(cwd, 'ls-files', '-z').split('\0').filter(Boolean);
  const bytes = name => {
    const file = path.join(cwd, name);
    if (!fs.existsSync(file)) return null;
    return fs.lstatSync(file).isSymbolicLink() ? { link: fs.readlinkSync(file) }
      : { bytes: fs.readFileSync(file).toString('base64') };
  };
  return {
    head: git(cwd, 'rev-parse', 'HEAD'),
    refs: git(cwd, 'for-each-ref', '--format=%(refname) %(objectname)'),
    status: git(cwd, 'status', '--porcelain=v1', '-z'),
    index: git(cwd, 'diff', '--cached', '--binary', '--no-ext-diff'),
    indexEntries: git(cwd, 'ls-files', '--stage'),
    worktree: git(cwd, 'diff', '--binary', '--no-ext-diff'),
    tracked: tracked.map(name => [name, bytes(name)]),
    flags: git(cwd, 'ls-files', '-v'),
    untracked: untracked.map(name => [name, bytes(name)]),
    stashes: git(cwd, 'stash', 'list', '--format=%H'),
    stashPatch: git(cwd, 'stash', 'list', '--format=%H').split('\n').filter(Boolean)
      .map(id => git(cwd, 'stash', 'show', '--include-untracked', '--binary', '--patch', id)),
  };
}

export async function createFakeWorkerHost(t) {
  const root = fs.mkdtempSync(path.join(sandbox, 'tmp', 'shepherd-handover-'));
  let app, clientNumber = 0, enabled = true;
  t.after(async () => {
    try {
      if (app) { await app.close(); assert.equal(app.active, 0); }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  const home = path.join(root, 'app'), checkout = path.join(root, 'checkout');
  const remote = path.join(root, 'published.git'), retained = path.join(root, 'retained');
  const correction = path.join(root, 'correction'), next = path.join(root, 'next');
  const file = path.join(root, 'authority.json'), effects = path.join(root, 'effects');
  for (const dir of [checkout, next, effects]) fs.mkdirSync(dir);
  git(root, 'init', '--bare', remote);
  git(checkout, 'init', '--initial-branch=main');
  git(checkout, 'config', 'user.name', 'Synthetic Worker');
  git(checkout, 'config', 'user.email', 'worker@example.invalid');
  git(checkout, 'config', 'commit.gpgsign', 'false');
  git(checkout, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(checkout, 'tracked.txt'), 'original\n');
  git(checkout, 'add', '.');
  git(checkout, 'commit', '-m', 'Original synthetic work');
  git(checkout, 'remote', 'add', 'origin', remote);
  git(checkout, 'push', 'origin', 'HEAD:refs/heads/main');
  fs.writeFileSync(path.join(next, 'work.txt'), 'next job in progress\n');
  const save = state => {
    const staged = `${file}.tmp`;
    fs.writeFileSync(staged, JSON.stringify(state), { flush: true });
    fs.renameSync(staged, file);
  };
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  save({ generation: 0, owner: 'original-coordinator', work: 'original', offers: {}, grants: {}, requests: {}, operations: {} });
  const lost = new Set(), credentials = new Map(), clientHomes = [];
  const base = copilotReplies({ workspaces: [WORKER, CORRECTION].map((id, i) => ({
    id: `workspace-${i}`, name: 'Synthetic worker', branch: 'main', workspaceType: 'branch',
    checkoutBindings: [{ repoFullName: 'example/project' }],
    session: { sessionId: id, isRunning: false, updatedAt: new Date().toISOString(), executionLocation: 'remote' },
  })) });
  const deny = (m, reason) => [{ type: 'error', request_id: m.request_id, session_id: m.session_id,
    message: `handover authority refused: ${reason}` }];
  const reply = (m, _say, principal) => {
    if (m.type !== 'send_message') return base(m);
    const state = read(), intent = state.requests[m.request_id];
    if (!enabled || !intent) return deny(m, 'no authenticated host intent');
    if (principal !== intent.principal) return deny(m, 'connection principal does not own the intent');
    if (typeof intent.operation !== 'string' || !intent.operation.trim()) return deny(m, 'a durable operation identity is required');
    const grant = state.grants[intent.grant.token];
    if (!grant || hash(grant) !== hash(intent.grant) || grant.owner !== intent.principal) return deny(m, 'invalid grant or principal');
    if (m.session_id !== grant.session || hash(m.prompt) !== intent.prompt) return deny(m, 'route or payload mismatch');
    if (grant.kind === 'job' && (grant.generation !== state.generation || grant.owner !== state.owner || grant.work !== state.work)) {
      return deny(m, 'stale generation');
    }
    if (grant.kind === 'correction' && (!state.retention || hash(gitState(retained)) !== state.retention.digest)) {
      return deny(m, 'original retention no longer verifies');
    }
    const fingerprint = hash([grant.work, grant.session, grant.owner, m.prompt, m.delivery_mode]);
    const previous = state.operations[hash(intent.operation)];
    if (previous && previous.fingerprint !== fingerprint) return deny(m, 'operation belongs to another payload');
    if (!previous && Object.values(state.operations).some(op => op.work === grant.work && op.code !== 'completed')) {
      return deny(m, 'reconcile the outstanding operation before sending another');
    }
    if (!previous) {
      state.operations[hash(intent.operation)] = {
        code: 'accepted', operation: intent.operation, work: grant.work, session: grant.session,
        fingerprint, kind: grant.kind, message: m.prompt,
      };
      save(state);
    }
    if (lost.delete(intent.operation)) return []; // Suppress the fake's default acknowledgement, not admission.
    return [{ type: 'session_message_sent', request_id: m.request_id, session_id: m.session_id, message_id: intent.operation }];
  };
  const start = async () => {
    app = await startFakeApp(home, { reply, authenticate: credential => credentials.get(credential) });
    for (const clientHome of clientHomes) fs.copyFileSync(path.join(home, 'run', 'ws.port'), path.join(clientHome, 'run', 'ws.port'));
  };
  await start();

  const published = () => {
    const snapshot = gitState(checkout);
    const remoteRefs = new Set(git(root, '--git-dir', remote, 'for-each-ref', '--format=%(refname) %(objectname)').split('\n'));
    const localRefs = snapshot.refs.split('\n').filter(ref => /^refs\/(heads|tags)\//.test(ref));
    return !snapshot.status && !snapshot.stashes && snapshot.untracked.length === 0
      && localRefs.every(ref => remoteRefs.has(ref)) && snapshot.tracked.every(([name, actual]) => {
      const committed = execFileSync('git', ['show', `HEAD:${name}`], { cwd: checkout, timeout: 10_000 });
      return actual?.bytes === committed.toString('base64');
    }) && snapshot.head === git(root, '--git-dir', remote, 'rev-parse', 'refs/heads/main');
  };
  const hold = reason => ({ ok: false, code: 'held', reason, next: 'inspect original work and verify publication or retain its exact Git state' });
  const issueGrant = (state, fields) => {
    const grant = { ...fields, token: randomUUID() };
    state.grants[grant.token] = grant;
    return { ok: true, code: 'granted', grant };
  };

  const host = {
    client(principal) {
      assert.ok(['coordinator-a', 'coordinator-b'].includes(principal), 'synthetic authenticated principal');
      const localState = path.join(root, `client-${++clientNumber}`);
      const clientHome = path.join(root, `client-home-${clientNumber}`), credential = randomUUID();
      credentials.set(credential, principal);
      clientHomes.push(clientHome);
      fs.mkdirSync(path.join(clientHome, 'run'), { recursive: true });
      fs.copyFileSync(path.join(home, 'run', 'ws.port'), path.join(clientHome, 'run', 'ws.port'));
      fs.writeFileSync(path.join(clientHome, 'run', 'ws.token'), credential);
      const d = { ...deps({ copilotHome: clientHome, state: localState }), sendWaitMs: 2500, deliveryObserveMs: 0 };
      return {
        state: localState,
        async offer(request) {
          if (!enabled) return { ok: false, code: 'unsupported', reason: 'supported worker-wide authority is absent', next: 'obtain a supported host authority and run the conformance contract' };
          const state = read(), fingerprint = hash([principal, request]), previous = state.offers[hash(request.key)];
          if (previous) return previous.fingerprint === fingerprint ? previous.result : { ok: false, code: 'conflict', reason: 'offer key belongs to another request' };
          if (request.worker !== 'worker' || request.repo !== 'example/project') return hold('host worker/repository identity does not match');
          if (request.generation !== state.generation || state.generation !== 0) return { ok: false, code: 'conflict', reason: 'worker-wide generation already changed', next: 'inspect the authoritative worker outcome' };
          if (!published() && (!state.retention || hash(gitState(checkout)) !== state.retention.digest
            || hash(gitState(retained)) !== state.retention.digest)) return hold('exact publication or retention evidence is missing or changed');
          // The synthetic old writer is frozen at this synchronous boundary. A real
          // adapter must fence writes and verify a host snapshot here, not poll idle.
          state.generation += 1;
          state.owner = principal;
          state.work = request.work;
          const result = issueGrant(state, { kind: 'job', owner: principal, work: request.work,
            worker: 'worker', repo: 'example/project', generation: state.generation, session: WORKER });
          state.offers[hash(request.key)] = { fingerprint, result };
          save(state);
          return result;
        },
        async correct(work, key) {
          if (!enabled) return { ok: false, code: 'unsupported', reason: 'supported worker-wide authority is absent' };
          const state = read(), fingerprint = hash([principal, work]), offerKey = hash(['correction', key]), previous = state.offers[offerKey];
          if (previous) return previous.fingerprint === fingerprint ? previous.result : { ok: false, code: 'conflict' };
          if (work !== 'original' || !state.retention || hash(gitState(retained)) !== state.retention.digest) return hold('original correction route or retained state is missing');
          const result = issueGrant(state, { kind: 'correction', owner: principal, work, worker: 'worker',
            repo: 'example/project', generation: state.generation, session: CORRECTION });
          state.offers[offerKey] = { fingerprint, result };
          save(state);
          return result;
        },
        async deliver(grant, operation, message) {
          const guarded = { ...d, exchange: async (frames, options) => {
            for (const frame of frames) {
              if (frame.type !== 'send_message') continue;
              const state = read();
              state.requests[frame.request_id] = { principal, grant, operation, prompt: hash(frame.prompt) };
              save(state);
            }
            // This out-of-band fake authorization models a FUTURE authenticated host
            // adapter. The app wire remains send_message; no new app command is claimed.
            return d.exchange(frames, options);
          } };
          return send(guarded, { session_id: grant.session, message });
        },
        bypass: message => send(d, { session_id: WORKER, message }),
        replayLast: () => d.exchange([app.received.filter(m => m.type === 'send_message').at(-1)], {
          keep: m => m.type === 'error' || m.type === 'session_message_sent', done: () => true, waitMs: 2500,
        }),
        read: operation => read().operations[hash(operation)] ?? { ok: false, code: 'unknown', operation,
          next: 'inspect the authoritative operation; do not resend' },
      };
    },
    admitted: () => Object.values(read().operations),
    owner: () => { const { owner, work, generation } = read(); return { owner, work, generation }; },
    sentFrames: () => app.received.filter(m => m.type === 'send_message'),
    loseAcknowledgement: operation => lost.add(operation),
    async restart() { await app.close(); assert.equal(app.active, 0); await start(); },
    advanceGeneration() { const state = read(); state.generation += 1; save(state); },
    disableAuthority() { enabled = false; },
    makeUnpublishedWork() {
      fs.writeFileSync(path.join(checkout, 'tracked.txt'), 'unpublished commit\n');
      git(checkout, 'add', '.');
      git(checkout, 'commit', '-m', 'Unpublished synthetic work');
      fs.writeFileSync(path.join(checkout, 'tracked.txt'), 'stashed change\n');
      git(checkout, 'stash', 'push', '-m', 'Retained synthetic stash');
      fs.writeFileSync(path.join(checkout, 'tracked.txt'), 'staged change\n');
      git(checkout, 'add', '.');
      fs.appendFileSync(path.join(checkout, 'tracked.txt'), 'unstaged change\n');
      fs.writeFileSync(path.join(checkout, 'untracked.txt'), 'untracked bytes\n');
    },
    gitState: () => gitState(checkout),
    retainedGitState: () => gitState(retained),
    isPublished: published,
    retain() {
      const before = gitState(checkout);
      fs.cpSync(checkout, retained, { recursive: true });
      assert.deepEqual(gitState(retained), before);
      const state = read();
      state.retention = { work: 'original', digest: hash(before) };
      save(state);
    },
    corrupt(which) { fs.appendFileSync(path.join(which === 'source' ? checkout : retained, 'tracked.txt'), 'late mutation\n'); },
    hideTrackedChanges() { git(checkout, 'update-index', '--skip-worktree', 'tracked.txt'); },
    makeIgnoredWork() {
      fs.appendFileSync(path.join(checkout, '.git', 'info', 'exclude'), '\nignored-work.txt\n');
      fs.writeFileSync(path.join(checkout, 'ignored-work.txt'), 'unpublished ignored bytes\n');
    },
    makeOtherBranch() {
      git(checkout, 'checkout', '-b', 'retained-branch');
      fs.writeFileSync(path.join(checkout, 'branch-work.txt'), 'unpublished branch work\n');
      git(checkout, 'add', '.');
      git(checkout, 'commit', '-m', 'Unpublished synthetic branch');
      git(checkout, 'checkout', 'main');
    },
    nextState: () => fs.readFileSync(path.join(next, 'work.txt'), 'utf8'),
    complete(operation, { crashAfterEffect = false, crashAfterPublication = false } = {}) {
      const state = read(), op = state.operations[hash(operation)];
      assert.ok(op, 'only an admitted operation can execute');
      const effect = path.join(effects, `${hash(operation)}.json`);
      if (!fs.existsSync(effect)) {
        if (op.kind === 'correction') {
          if (!fs.existsSync(correction)) fs.cpSync(retained, correction, { recursive: true });
          const marker = `Synthetic-Operation: ${hash(operation)}\nSynthetic-Fingerprint: ${op.fingerprint}`;
          if (!git(correction, 'log', '-1', '--format=%B').includes(marker)) {
            fs.writeFileSync(path.join(correction, 'correction.txt'), `original job corrected: ${operation}\n`);
            git(correction, 'add', '--all');
            git(correction, 'commit', '-m', `Complete synthetic late correction\n\n${marker}`);
            git(correction, 'push', 'origin', 'HEAD:refs/heads/correction');
          }
          assert.equal(git(correction, 'rev-parse', 'HEAD'), git(root, '--git-dir', remote, 'rev-parse', 'refs/heads/correction'));
          if (crashAfterPublication) return;
        }
        fs.writeFileSync(effect, JSON.stringify({ operation, work: op.work, fingerprint: op.fingerprint,
          result: 'Synthetic work completed' }), { flag: 'wx', flush: true });
      }
      if (crashAfterEffect) return;
      const result = JSON.parse(fs.readFileSync(effect, 'utf8'));
      assert.equal(result.fingerprint, op.fingerprint);
      state.operations[hash(operation)] = { ...op, ...result, code: 'completed' };
      save(state);
    },
    effects: operation => fs.existsSync(path.join(effects, `${hash(operation)}.json`)) ? 1 : 0,
    correctionHead: () => git(correction, 'rev-parse', 'HEAD'),
    correctionIncludes: head => git(correction, 'merge-base', head, 'HEAD') === head,
    correctionPublished: () => git(correction, 'rev-parse', 'HEAD') === git(root, '--git-dir', remote, 'rev-parse', 'refs/heads/correction'),
  };
  return host;
}
