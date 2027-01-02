// Host-verified abrupt-loss recovery tests (#1009, #1030):
// - Real bare Git lease-authority fixtures (`refs/leases/<sha256(card)>`, `T_B -> T_freeze -> T_C`) matching Desk 3.2.1281
// - Rejection of caller-asserted grant JSON (`authority-unverified`)
// - Strict binding to Desk's live non-read-only selected worker (`claim.owner`) with zero session minting and zero permission changes
// - Retained per-operation destination outcomes (applied/absent contrast + unknown/unfenced/mismatch holds) without scripted nextStep
// - Uncertain delivery hold (`delivery-uncertain`), local-history reconciliation (`already-delivered`), and idempotent delivery via fake-app
// - Real disposable OS worker + surviving descendant process proofs (zero forged hostRelease)
// - Planned A -> B handoff followed by abrupt B loss -> Desk-selected live C + preserved event via #1004 cutover
// - Read-only candidate vs Desk write-resumption authority boundary (and no promotion of read-only sessions)
// - Ed25519 receipt provenance (shepherd-ed25519-v1), anti-forgery, anti-tampering, and cross-card/leaseToken replay rejection
// - Every fail-closed hold control (unarmed, remote, unknown, live writer, live descendant, explicit stop, clean stop,
//   missing heartbeat, size/silence alone, incomplete checkpoint, unresolved effects, exhausted budget, PID reuse).
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LEASE_REF_PREFIX,
  MAX_HISTORY_BYTES,
  PROVENANCE_SCHEME,
  abruptRecoveryConfig,
  abruptRecoveryPrompt,
  abruptRecoveryStateFile,
  applyAbruptRecovery,
  canonicalJson,
  captureWriterIdentity,
  deskLeaseRef,
  ensureRecoveryIdentity,
  inspectHostRelease,
  inspectProcess,
  loadRecoveryPublicKey,
  parseProcessStart,
  parseProcessTable,
  planAbruptRecovery,
  readAbruptRecoveryState,
  recoveryIdentityDir,
  resolveWakeTarget,
  runnerDeps,
  verifyDeskAuthority,
  verifyDurableCheckpoint,
  verifyEffectsReconciled,
  verifyHostReleaseReceipt,
} from '../src/index.mjs';
import { readLineage, readSuccessions } from '../src/handoff.mjs';
import { AGENT_LABEL, RELAYED_LABEL } from '../src/operate.mjs';
import { markerLine } from '../src/remote-wakes.mjs';
import { resumePrompt } from '../src/quota.mjs';
import { resumeText } from '../src/resume.mjs';
import { agentLabel } from '../src/sender.mjs';
import { sendTo } from '../src/socket.mjs';
import { INTERRUPTED_TEXT, RESUME_TEXT } from '../src/stuck-resume.mjs';
import { formatFallbackMessage, runWakeRunner } from '../src/wakes.mjs';
import { startFakeApp } from './fake-app.mjs';
import { copilotReplies } from './fake-copilot.mjs';
import { NOW, row, sessionHistory, sparseHistory, testDeps as sidebarDeps, writeHistory } from './fake-sidebar.mjs';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'shepherd.mjs');
const SESSION_A = '11111111-0000-4000-8000-00000000000a';
const SESSION_B = '22222222-0000-4000-8000-00000000000b';
const SESSION_C = '33333333-0000-4000-8000-00000000000c';
const SESSION_D = '44444444-0000-4000-8000-00000000000d';
const CARD_1 = 'core/2026-12-16-abrupt-loss';
const CARD_2 = 'core/2026-12-16-other-card';
const LEASE_SHA_1 = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const LEASE_SHA_2 = 'f0e1d2c3b4a5968778695a4b3c2d1e0f87654321';
const LOCAL_HOST = 'test-host.local';
const DEST_REPO = '/work/fenced-destination.git';
const MB = 1024 ** 2;

// The app's own record says the workers Desk may choose (C and D) may write, unless a test says otherwise. Recovery takes
// nobody else's word for it.
const MAY_WRITE = { mode: 'autopilot', permission_mode: 'allow-all', auto_approve: 1 };
const testDeps = (home, over) => ({
  ...sidebarDeps(home, over),
  sql: async (query) => (query.includes('FROM sessions s') && [SESSION_C, SESSION_D].some((id) => query.includes(id)) ? [MAY_WRITE] : []),
});

const mkTmp = (t, prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const runCli = (args, env = {}, input = undefined) => spawnSync(process.execPath, [BIN, ...args], {
  encoding: 'utf8',
  env: { ...process.env, ...env },
  ...(input !== undefined ? { input } : {}),
});

const runCliAsync = (args, env = {}, input = undefined) => new Promise((resolve, reject) => {
  const mergedEnv = Object.fromEntries(Object.entries({ ...process.env, ...env }).filter(([, v]) => v !== undefined));
  const child = spawn(process.execPath, [BIN, ...args], {
    env: mergedEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += String(chunk); });
  child.stderr.on('data', (chunk) => { stderr += String(chunk); });
  child.on('error', reject);
  child.on('close', (status) => resolve({ status, stdout, stderr }));
  if (input !== undefined) child.stdin.write(input);
  child.stdin.end();
});

const killSafe = (pid, sig = 'SIGKILL') => {
  if (!Number.isInteger(pid) || pid === 0) return;
  try { process.kill(pid, sig); } catch { /* already gone */ }
};

function cleanGitEnv() {
  const out = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith('GIT_') && v !== undefined) out[k] = v;
  }
  out.LC_ALL = 'C';
  out.TZ = 'UTC';
  return out;
}

function gitBare(repoDir, args, input = undefined) {
  const gitArgs = args[0] === 'init'
    ? ['init', ...args.slice(1), repoDir]
    : ['--git-dir', repoDir, ...args];
  const run = spawnSync('git', gitArgs, {
    encoding: 'utf8',
    env: cleanGitEnv(),
    ...(input !== undefined ? { input } : {}),
  });
  assert.equal(run.status, 0, `git ${args.join(' ')} failed: ${run.stderr}`);
  return run.stdout.trim();
}

function initBareAuthorityRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  gitBare(dir, ['init', '--bare', '--quiet']);
  return dir;
}

function commitLeaseClaim(repoDir, { card, parent = null, parents = null, claim, message = `claim ${card}`, updateRef = true }) {
  const body = `${JSON.stringify(claim, null, 1)}\n`;
  const blob = gitBare(repoDir, ['hash-object', '-w', '--stdin'], body);
  const tree = gitBare(repoDir, ['mktree'], `100644 blob ${blob}\tclaim.json\n`);
  const parentArgs = Array.isArray(parents)
    ? parents.flatMap((p) => ['-p', p])
    : (parent ? ['-p', parent] : []);
  const oid = gitBare(repoDir, [
    '-c', 'user.name=desk-leases',
    '-c', 'user.email=desk-leases@localhost',
    'commit-tree', tree, ...parentArgs, '-m', message,
  ]);
  if (updateRef) {
    gitBare(repoDir, ['update-ref', deskLeaseRef(card), oid]);
  }
  return oid;
}

function buildFencingCoverageFor(effects) {
  const fenced = new Set();
  const unfenced = new Set();
  const unknown = new Set();
  for (const fx of effects) {
    if (fx.fencing === 'fenced') fenced.add(fx.destination);
    else if (fx.fencing === 'unfenced') unfenced.add(fx.destination);
    else unknown.add(fx.destination);
  }
  for (const d of [...unfenced, ...unknown]) fenced.delete(d);
  return {
    leaseAuthorityFenced: true,
    readbackRecorded: true,
    reportedFencedDestinations: [...fenced].sort(),
    unfencedDestinations: [...unfenced].sort(),
    unknownFencingDestinations: [...unknown].sort(),
    allReportedDestinationsFenced: unfenced.size === 0 && unknown.size === 0,
    note: 'Lease fencing covers only destinations with verified opt-in fenced-destination proof enforcing the live leaseToken.',
  };
}

function buildReconciledEffects(effects) {
  return effects.map((fx) => ({
    key: fx.key,
    destination: fx.destination,
    fencing: fx.fencing,
    state: fx.state,
    ...(fx.ref !== undefined ? { ref: fx.ref } : {}),
    disposition: fx.state === 'applied' ? 'already_applied_do_not_replay' : 'confirmed_absent_safe_to_apply',
  }));
}

function signTestReceipt(stateDir, payload) {
  const identity = ensureRecoveryIdentity(stateDir);
  const canonical = canonicalJson(payload);
  const digest = crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
  const signature = crypto.sign(null, Buffer.from(canonical, 'utf8'), identity.privateKeyPem).toString('base64url');
  return {
    ...payload,
    provenance: {
      scheme: PROVENANCE_SCHEME,
      keyId: identity.keyId,
      digest,
      signature,
    },
  };
}

// A lost worker leaves a history behind, cut off mid-turn. Recovery reads it for the person's latest stop.
function lostMidTurn(home, id, nowMs) {
  if (fs.existsSync(path.join(home, 'session-state', id))) return;
  writeHistory(home, id, [{ type: 'user.message', data: { content: 'Work' }, at: nowMs - 60_000 }, { type: 'assistant.turn_start', at: nowMs - 60_000 }]);
}

// Builds a real bare Git lease-authority commit chain `T_B -> T_freeze -> T_C` matching Desk 3.2.1281.
function buildDeskLeaseChain(repoDir, {
  stateDir,
  card = CARD_1,
  fromOwner = SESSION_B,
  fromHost = LOCAL_HOST,
  selectedOwner = SESSION_C,
  selectedHost = LOCAL_HOST,
  schedule = null,
  nowMs = NOW,
  effects = [],
  reconciledEffects = null,
  fencingCoverage = null,
  pid = 55200,
  processGroup = 55200,
  receiptOverride = null,
  buildReceipt = null,
} = {}) {
  initBareAuthorityRepo(repoDir);
  const t0 = new Date(nowMs - 60_000).toISOString();
  const tReceipt = new Date(nowMs - 20_000).toISOString();
  const tFreeze = new Date(nowMs - 15_000).toISOString();
  const tFinal = new Date(nowMs - 5_000).toISOString();

  const fromClaim = {
    card,
    owner: fromOwner,
    host: fromHost,
    claimedAt: t0,
    revision: 1,
  };
  const fromToken = commitLeaseClaim(repoDir, { card, claim: fromClaim, message: `claim ${card}` });
  lostMidTurn(path.dirname(stateDir), fromOwner, nowMs);

  const receipt = receiptOverride
    ?? (typeof buildReceipt === 'function' ? buildReceipt(fromToken, tReceipt) : signTestReceipt(stateDir, {
      schemaVersion: 1,
      kind: 'abrupt',
      sessionId: fromOwner,
      host: fromHost,
      pid,
      processGroup,
      processStartedAt: new Date(nowMs - 120_000).toISOString(),
      descendantsChecked: true,
      descendantsGone: true,
      livePids: [],
      hostRelease: 'released',
      loss: 'verified',
      observedAt: tReceipt,
      reasonCode: 'host-released',
      reason: `writer generation ${pid} and all descendants exited after verified abrupt loss`,
      card,
      leaseToken: fromToken,
      ...(schedule ? { schedule } : {}),
    }));

  const freezeClaim = {
    card,
    owner: fromOwner,
    host: fromHost,
    claimedAt: t0,
    revision: 2,
    recovery: {
      kind: 'abrupt',
      fromOwner,
      fromHost,
      fromToken,
      targetOwner: selectedOwner,
      targetHost: selectedHost,
      initiatedAt: tFreeze,
      receipt,
    },
  };
  const recoveryToken = commitLeaseClaim(repoDir, { card, parent: fromToken, claim: freezeClaim, message: `recover-freeze ${card}` });

  const recEffects = reconciledEffects ?? buildReconciledEffects(effects);
  const coverage = fencingCoverage ?? buildFencingCoverageFor(effects);
  const finalClaim = {
    card,
    owner: selectedOwner,
    host: selectedHost,
    claimedAt: tFinal,
    revision: 3,
    recoveredFrom: {
      kind: 'abrupt',
      fromOwner,
      fromHost,
      fromToken,
      recoveryToken,
      initiatedAt: tFreeze,
      recoveredAt: tFinal,
      hostRelease: 'released',
      loss: 'verified',
      receipt,
      effects,
      reconciledEffects: recEffects,
      fencingCoverage: coverage,
    },
  };
  const leaseToken = commitLeaseClaim(repoDir, { card, parent: recoveryToken, claim: finalClaim, message: `recover ${card}` });

  return { repoDir, card, ref: deskLeaseRef(card), fromToken, recoveryToken, leaseToken, receipt, fromClaim, freezeClaim, finalClaim };
}

async function waitForFile(file, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const text = fs.readFileSync(file, 'utf8').trim();
      if (text) return text;
    } catch { /* not written yet */ }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${file}`);
}

async function waitUntilProcessGone(pid, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await inspectProcess(pid)) === null) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`process ${pid} did not exit within ${timeoutMs}ms`);
}

function makeCompleteCheckpoint(dir, sessionId, extra = {}) {
  const artifact = path.join(dir, 'step1-output.txt');
  fs.writeFileSync(artifact, 'step 1 partial work bytes\n');
  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(artifact)).digest('hex');
  const file = path.join(dir, 'checkpoint.json');
  const body = {
    status: 'complete',
    generation: 1,
    sessionId,
    partialWork: { summary: 'Completed migration prep and verified intermediate artifact' },
    artifacts: [{ path: artifact, sha256 }],
    ...extra,
  };
  fs.writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`);
  return { file, body, artifact };
}

function makeCallerAssertedGrant(sessionId, overrides = {}) {
  return {
    source: 'desk',
    granted: true,
    scope: 'armed-worker',
    card: CARD_1,
    from: sessionId,
    leaseToken: LEASE_SHA_1,
    confirmedAt: new Date(NOW - 5000).toISOString(),
    mode: 'write-resumption',
    ...overrides,
  };
}

const SQLITE_BIN = ['/usr/bin/sqlite3', 'sqlite3'].find((bin) => spawnSync(bin, ['-version']).status === 0) ?? null;

function writeSessionsDb(copilotHome, rowsList) {
  fs.mkdirSync(copilotHome, { recursive: true });
  if (!SQLITE_BIN) return null;
  const dbPath = path.join(copilotHome, 'data.db');
  const stmts = [
    'CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, title TEXT, session_type TEXT, mode TEXT, model TEXT, reasoning_effort TEXT, context_tier TEXT, agent TEXT, permission_mode TEXT, auto_approve INTEGER, is_running INTEGER, was_interrupted INTEGER, execution_location TEXT, archived_at TEXT);',
    'CREATE TABLE IF NOT EXISTS workspaces (id TEXT PRIMARY KEY, session_id TEXT, project_id TEXT, workspace_type TEXT, branch TEXT, name TEXT, archived_at TEXT);',
    'CREATE TABLE IF NOT EXISTS workspace_session_aliases (workspace_id TEXT, session_id TEXT);',
    'CREATE TABLE IF NOT EXISTS session_automations (id TEXT, session_id TEXT, name TEXT, prompt TEXT, interval TEXT, every_minutes INTEGER, cron_expression TEXT, schedule_hour INTEGER, schedule_minute INTEGER, schedule_day INTEGER, paused_at TEXT);',
  ];
  for (const r of rowsList) {
    const q = (v) => (v === null || v === undefined ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);
    stmts.push(`INSERT OR REPLACE INTO sessions VALUES (${q(r.id)}, ${q(r.title ?? r.name ?? 'Worker')}, ${q(r.sessionType ?? 'project')}, ${q(r.mode ?? 'autopilot')}, ${q(r.model ?? null)}, ${q(r.reasoningEffort ?? null)}, ${q(r.contextTier ?? null)}, ${q(r.agent ?? null)}, ${q(r.permissionMode ?? 'allow-all')}, ${r.autoApprove ?? (r.permissionMode === 'manual' ? 0 : 1)}, ${r.isRunning ? 1 : 0}, ${r.wasInterrupted ? 1 : 0}, 'local', ${q(r.archivedAt ?? null)});`);
    if (r.workspaceId) {
      stmts.push(`INSERT OR REPLACE INTO workspaces VALUES (${q(r.workspaceId)}, ${q(r.id)}, ${q(r.projectId ?? 'proj-1')}, ${q(r.workspaceType ?? 'branch')}, ${q(r.branch ?? 'main')}, ${q(r.title ?? r.name ?? 'Worker')}, ${q(r.archivedAt ?? null)});`);
    }
  }
  const res = spawnSync(SQLITE_BIN, [dbPath], { input: `${stmts.join('\n')}\n`, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  return dbPath;
}

// ---------------------------------------------------------------------------
// 1. Caller-asserted grant JSON rejected (`authority-unverified`)
// ---------------------------------------------------------------------------

test('caller-asserted Desk grant JSON is rejected as proof for write-resumption (0 sends, 0 spawns)', async (t) => {
  const root = mkTmp(t, 'shepherd-no-grant-');
  const state = path.join(root, 'state');
  const { file: cpFile } = makeCompleteCheckpoint(root, SESSION_B);
  writeHistory(root, SESSION_B, [{ type: 'assistant.turn_start', data: {}, at: NOW - 5000 }], NOW);

  const d = { ...testDeps(root, { state, now: NOW }), hostname: () => LOCAL_HOST };
  const deadWriter = { pid: 55100, processGroup: 55100, processStartedAt: new Date(NOW - 60_000).toISOString(), host: LOCAL_HOST, exitSignal: 'SIGKILL' };
  const grantObj = makeCallerAssertedGrant(SESSION_B);
  const grantFile = path.join(root, 'desk-grant.json');
  fs.writeFileSync(grantFile, JSON.stringify(grantObj));

  let sends = 0;
  let spawns = 0;
  for (const callerGrant of [grantObj, grantFile]) {
    const direct = verifyDeskAuthority(callerGrant, { authorityMode: 'write-resumption', card: CARD_1, sessionId: SESSION_B, now: NOW });
    assert.equal(direct.ok, false);
    assert.equal(direct.code, 'authority-unverified');
    assert.equal(direct.writeAuthorized, false);

    const applied = await applyAbruptRecovery(d, {
      scope: { name: 'armed-worker', armed: true, maxAttempts: 2, card: CARD_1, leaseToken: LEASE_SHA_1 },
      sessionId: SESSION_B,
      writer: deadWriter,
      checkpoint: cpFile,
      authority: callerGrant,
      listProcesses: async () => [],
      openBy: async () => [],
      listed: [row(SESSION_C, { name: 'Worker (3)', mode: 'autopilot', permissionMode: 'allow-all' })],
      deliver: async () => { sends += 1; return { ok: true, deliveryState: 'accepted' }; },
      createSession: async () => { spawns += 1; return { ok: true, session_id: SESSION_D }; },
      stateDir: state,
    });
    assert.equal(applied.ok, false);
    assert.equal(applied.decision, 'held');
    assert.equal(applied.code, 'authority-unverified');
    assert.equal(applied.writeAuthorized, false);
  }
  assert.equal(sends, 0);
  assert.equal(spawns, 0);
});

// ---------------------------------------------------------------------------
// 2. Actual Desk-selected worker binding + contrasting per-operation destination outcomes (real bare Git lease ref)
// ---------------------------------------------------------------------------

test('Desk Git lease ref binds strictly to live claim.owner and delivers contrasting per-operation destinationOutcomes without scripted nextStep (0 create_session, 0 set_session_mode)', async (t) => {
  const root = mkTmp(t, 'shepherd-outcomes-contrast-');
  const stateA = path.join(root, 'state-a');
  const stateB = path.join(root, 'state-b');
  const repoA = path.join(root, 'authority-a.git');
  const repoB = path.join(root, 'authority-b.git');
  const { file: cpFile } = makeCompleteCheckpoint(root, SESSION_B); // Neutral checkpoint: NO nextStep!
  assert.equal(verifyDurableCheckpoint(cpFile, { sessionId: SESSION_B }).nextStep, null);

  // Case A: op-1 applied (with ref), op-2 absent.
  const effectsA = [
    { key: 'op-1', destination: DEST_REPO, fencing: 'fenced', state: 'applied', ref: 'refs/heads/work:commit-1111' },
    { key: 'op-2', destination: DEST_REPO, fencing: 'fenced', state: 'absent' },
  ];
  const chainA = buildDeskLeaseChain(repoA, { stateDir: stateA, effects: effectsA, nowMs: NOW });
  assert.equal(chainA.ref, `${LEASE_REF_PREFIX}${crypto.createHash('sha256').update(CARD_1).digest('hex')}`);

  const deliveredA = [];
  let spawnsA = 0;
  const dA = { ...testDeps(root, { state: stateA, now: NOW }), hostname: () => LOCAL_HOST };
  const liveWorkerC = row(SESSION_C, { name: 'Desk Winner C', mode: 'autopilot', permissionMode: 'allow-all', state: 'idle', isRunning: false });

  // Plan is strictly read-only and reports selectedWorker, rotated leaseToken, and individual destinationOutcomes.
  const planA = await planAbruptRecovery(dA, {
    scope: { name: 'armed-worker', armed: true, maxAttempts: 2, card: CARD_1, authorityRepo: repoA },
    sessionId: SESSION_B,
    checkpoint: cpFile,
    listed: [liveWorkerC],
    stateDir: stateA,
  });
  assert.equal(planA.ok, true, JSON.stringify(planA));
  assert.equal(planA.admitted, true);
  assert.equal(planA.applied, false);
  assert.equal(planA.decision, 'planned');
  assert.equal(planA.writeAuthorized, true);
  assert.equal(planA.leaseToken, chainA.leaseToken);
  assert.equal(planA.fromToken, chainA.fromToken);
  assert.equal(planA.selectedWorker.id, SESSION_C);
  assert.equal(planA.selectedWorker.host, LOCAL_HOST);
  assert.equal(planA.selectedWorker.mode, 'autopilot');
  assert.equal(planA.selectedWorker.permissionMode, 'allow-all');
  assert.deepEqual(planA.destinationOutcomes, [
    { key: 'op-1', destination: DEST_REPO, fencing: 'fenced', state: 'applied', ref: 'refs/heads/work:commit-1111', disposition: 'already_applied_do_not_replay' },
    { key: 'op-2', destination: DEST_REPO, fencing: 'fenced', state: 'absent', disposition: 'confirmed_absent_safe_to_apply' },
  ]);
  assert.deepEqual(planA.effects, { count: 2, reconciled: true, outcomes: planA.destinationOutcomes });
  assert.equal(fs.existsSync(abruptRecoveryStateFile(stateA)), false, 'plan writes nothing to abrupt-recovery.json');

  // Apply delivers directly to Desk's live winner C (0 spawns, 0 permission mutations).
  const applyA = await applyAbruptRecovery(dA, {
    scope: { name: 'armed-worker', armed: true, maxAttempts: 2, card: CARD_1, authorityRepo: repoA },
    sessionId: SESSION_B,
    checkpoint: cpFile,
    listed: [liveWorkerC],
    deliver: async (_d, targetId, prompt, mode) => {
      deliveredA.push({ targetId, prompt, mode });
      return { ok: true, deliveryState: 'accepted', messageId: 'msg-a-1' };
    },
    createSession: async () => { spawnsA += 1; return { ok: true, session_id: SESSION_D }; },
    stateDir: stateA,
  });
  assert.equal(applyA.ok, true, JSON.stringify(applyA));
  assert.equal(applyA.applied, true);
  assert.equal(applyA.decision, 'recovered');
  assert.equal(applyA.deliveryState, 'accepted');
  assert.equal(applyA.successor_id, SESSION_C);
  assert.equal(applyA.selectedWorker.id, SESSION_C);
  assert.equal(applyA.leaseToken, chainA.leaseToken);
  assert.deepEqual(applyA.destinationOutcomes, planA.destinationOutcomes);
  assert.deepEqual(applyA.effects.outcomes, planA.destinationOutcomes);
  assert.equal(spawnsA, 0, 'never calls createSession for write-resumption');
  assert.equal(deliveredA.length, 1);
  assert.equal(deliveredA[0].targetId, SESSION_C);
  assert.match(deliveredA[0].prompt, new RegExp(`^Succeeds: ${SESSION_B}\n`));
  assert.match(deliveredA[0].prompt, new RegExp(chainA.leaseToken));
  assert.match(deliveredA[0].prompt, /`op-1` on `\/work\/fenced-destination\.git`: state=`applied`, ref=`refs\/heads\/work:commit-1111`, fencing=`fenced`, disposition=`already_applied_do_not_replay`/);
  assert.match(deliveredA[0].prompt, /`op-2` on `\/work\/fenced-destination\.git`: state=`absent`, fencing=`fenced`, disposition=`confirmed_absent_safe_to_apply`/);
  assert.doesNotMatch(deliveredA[0].prompt, /Next concrete step:/, 'continuation must not prescribe a scripted next step');
  assert.match(deliveredA[0].prompt, /decide independently which operations were already applied/);

  // Case B (reversed contrast): SAME neutral checkpoint (no nextStep!), opposite per-operation outcomes (`op-1: absent`, `op-2: applied` with ref).
  const effectsB = [
    { key: 'op-1', destination: DEST_REPO, fencing: 'fenced', state: 'absent' },
    { key: 'op-2', destination: DEST_REPO, fencing: 'fenced', state: 'applied', ref: 'refs/heads/work:commit-2222' },
  ];
  const chainB = buildDeskLeaseChain(repoB, { stateDir: stateB, effects: effectsB, nowMs: NOW });
  const deliveredB = [];
  const dB = { ...testDeps(root, { state: stateB, now: NOW }), hostname: () => LOCAL_HOST };

  const applyB = await applyAbruptRecovery(dB, {
    scope: { name: 'armed-worker', armed: true, maxAttempts: 2, card: CARD_1, authorityRepo: repoB },
    sessionId: SESSION_B,
    checkpoint: cpFile,
    listed: [liveWorkerC],
    deliver: async (_d, targetId, prompt) => {
      deliveredB.push({ targetId, prompt });
      return { ok: true, deliveryState: 'accepted', messageId: 'msg-b-1' };
    },
    stateDir: stateB,
  });
  assert.equal(applyB.ok, true, JSON.stringify(applyB));
  assert.deepEqual(applyB.destinationOutcomes, [
    { key: 'op-1', destination: DEST_REPO, fencing: 'fenced', state: 'absent', disposition: 'confirmed_absent_safe_to_apply' },
    { key: 'op-2', destination: DEST_REPO, fencing: 'fenced', state: 'applied', ref: 'refs/heads/work:commit-2222', disposition: 'already_applied_do_not_replay' },
  ]);
  assert.equal(deliveredB.length, 1);
  assert.equal(deliveredB[0].targetId, SESSION_C);
  assert.match(deliveredB[0].prompt, /`op-1` on `\/work\/fenced-destination\.git`: state=`absent`, fencing=`fenced`, disposition=`confirmed_absent_safe_to_apply`/);
  assert.match(deliveredB[0].prompt, /`op-2` on `\/work\/fenced-destination\.git`: state=`applied`, ref=`refs\/heads\/work:commit-2222`, fencing=`fenced`, disposition=`already_applied_do_not_replay`/);
  assert.match(deliveredB[0].prompt, new RegExp(chainB.leaseToken));

  // Case C: unknown / unfenced / missing-ref / duplicate-key / effects-vs-reconciledEffects mismatch all FAIL CLOSED (`unresolved-effects`, 0 sends).
  const badEffectCases = [
    {
      label: 'unknown outcome',
      effects: [
        { key: 'op-1', destination: DEST_REPO, fencing: 'fenced', state: 'applied', ref: 'r:1' },
        { key: 'op-2', destination: DEST_REPO, fencing: 'fenced', state: 'unknown' },
      ],
    },
    {
      label: 'unfenced destination',
      effects: [
        { key: 'op-1', destination: DEST_REPO, fencing: 'unfenced', state: 'absent' },
      ],
    },
    {
      label: 'applied missing ref',
      effects: [
        { key: 'op-1', destination: DEST_REPO, fencing: 'fenced', state: 'applied' },
      ],
    },
    {
      label: 'duplicate key conflict',
      effects: [
        { key: 'op-1', destination: DEST_REPO, fencing: 'fenced', state: 'applied', ref: 'r:1' },
        { key: 'op-1', destination: DEST_REPO, fencing: 'fenced', state: 'absent' },
      ],
    },
    {
      label: 'dropped reconciledEffects entry',
      effects: [
        { key: 'op-1', destination: DEST_REPO, fencing: 'fenced', state: 'applied', ref: 'r:1' },
        { key: 'op-2', destination: DEST_REPO, fencing: 'fenced', state: 'absent' },
      ],
      reconciledEffects: [
        { key: 'op-1', destination: DEST_REPO, fencing: 'fenced', state: 'applied', ref: 'r:1', disposition: 'already_applied_do_not_replay' },
      ],
    },
    {
      label: 'conflicting state between effects and reconciledEffects',
      effects: [
        { key: 'op-1', destination: DEST_REPO, fencing: 'fenced', state: 'applied', ref: 'r:1' },
      ],
      reconciledEffects: [
        { key: 'op-1', destination: DEST_REPO, fencing: 'fenced', state: 'absent', disposition: 'confirmed_absent_safe_to_apply' },
      ],
    },
  ];

  let badSends = 0;
  for (let i = 0; i < badEffectCases.length; i += 1) {
    const c = badEffectCases[i];
    const badRepo = path.join(root, `bad-fx-${i}.git`);
    const badState = path.join(root, `bad-fx-state-${i}`);
    buildDeskLeaseChain(badRepo, {
      stateDir: badState,
      effects: c.effects,
      reconciledEffects: c.reconciledEffects ?? null,
      nowMs: NOW,
    });
    const dBad = { ...testDeps(root, { state: badState, now: NOW }), hostname: () => LOCAL_HOST };
    const r = await applyAbruptRecovery(dBad, {
      scope: { name: 'armed-worker', armed: true, maxAttempts: 2, card: CARD_1, authorityRepo: badRepo },
      sessionId: SESSION_B,
      checkpoint: cpFile,
      listed: [liveWorkerC],
      deliver: async () => { badSends += 1; return { ok: true, deliveryState: 'accepted' }; },
      stateDir: badState,
    });
    assert.equal(r.ok, false, `case "${c.label}" must fail closed`);
    assert.equal(r.decision, 'held', `case "${c.label}" must hold`);
    assert.equal(r.code, 'unresolved-effects', `case "${c.label}" code must be unresolved-effects (got ${r.code}: ${r.why})`);
  }
  assert.equal(badSends, 0);

  // Direct unit checks on verifyEffectsReconciled retaining outcomes and rejecting invalid entries.
  const okFx = verifyEffectsReconciled([
    { key: 'op-a', destination: DEST_REPO, fencing: 'fenced', state: 'absent' },
    { key: 'op-b', destination: DEST_REPO, fencing: 'fenced', state: 'applied', ref: 'gh:123' },
  ]);
  assert.equal(okFx.ok, true);
  assert.equal(okFx.count, 2);
  assert.deepEqual(okFx.outcomes, [
    { key: 'op-a', destination: DEST_REPO, fencing: 'fenced', state: 'absent', disposition: 'confirmed_absent_safe_to_apply' },
    { key: 'op-b', destination: DEST_REPO, fencing: 'fenced', state: 'applied', ref: 'gh:123', disposition: 'already_applied_do_not_replay' },
  ]);
  assert.equal(verifyEffectsReconciled([{ key: 'op-a', state: 'absent', fencing: 'fenced' }]).code, 'unresolved-effects', 'missing destination fails closed');
  assert.equal(verifyEffectsReconciled([{ destination: DEST_REPO, state: 'absent', fencing: 'fenced' }]).code, 'unresolved-effects', 'missing key fails closed');
  assert.equal(verifyEffectsReconciled([{ key: 'op-a', destination: DEST_REPO, state: 'absent' }]).code, 'unresolved-effects', 'missing fencing fails closed by default');
});

// ---------------------------------------------------------------------------
// 3. No permission mutation / no read-only promotion + missing/unavailable/stale/tampered Desk holds
// ---------------------------------------------------------------------------

test('write-resumption never promotes read-only sessions and fails closed on missing, unavailable, mismatched, stale, frozen, broken-lineage, tampered, or foreign-host Desk lease evidence', async (t) => {
  const root = mkTmp(t, 'shepherd-desk-holds-');
  const state = path.join(root, 'state');
  const repoDir = path.join(root, 'authority.git');
  const { file: cpFile } = makeCompleteCheckpoint(root, SESSION_B);
  const effects = [{ key: 'op-1', destination: DEST_REPO, fencing: 'fenced', state: 'absent' }];
  const chain = buildDeskLeaseChain(repoDir, { stateDir: state, effects, nowMs: NOW });
  const d = { ...testDeps(root, { state, now: NOW }), hostname: () => LOCAL_HOST };

  let sends = 0;
  let spawns = 0;
  const neverDeliver = async () => { sends += 1; return { ok: true, deliveryState: 'accepted' }; };
  const neverSpawn = async () => { spawns += 1; return { ok: true, session_id: SESSION_D }; };
  const base = {
    scope: { name: 'armed-worker', armed: true, maxAttempts: 3, card: CARD_1, authorityRepo: repoDir },
    sessionId: SESSION_B,
    checkpoint: cpFile,
    deliver: neverDeliver,
    createSession: neverSpawn,
    stateDir: state,
  };

  // 1) Read-only selected worker (mode: 'plan', permissionMode: 'manual', DB metadata, or READ-ONLY CANDIDATE in history) -> selected-worker-read-only!
  for (const roRow of [
    row(SESSION_C, { name: 'Plan Worker', mode: 'plan', permissionMode: 'allow-all' }),
    row(SESSION_C, { name: 'Manual Worker', mode: 'autopilot', permissionMode: 'manual' }),
  ]) {
    const r = await applyAbruptRecovery(d, { ...base, listed: [roRow] });
    assert.equal(r.decision, 'held');
    assert.equal(r.code, 'selected-worker-read-only');
  }

  // DB-backed read-only session metadata (when sidebar row itself omits mode/permissionMode) also holds!
  for (const dbRow of [
    { id: SESSION_C, title: 'DB Plan', session_type: 'project', mode: 'plan', permission_mode: 'allow-all', auto_approve: 1 },
    { id: SESSION_C, title: 'DB Manual', session_type: 'project', mode: 'autopilot', permission_mode: 'manual', auto_approve: 0 },
  ]) {
    const dSql = { ...d, sql: async (q) => (q.includes('FROM sessions s') ? [dbRow] : []) };
    const r = await applyAbruptRecovery(dSql, { ...base, listed: [row(SESSION_C, { name: 'DB Worker' })] });
    assert.equal(r.decision, 'held');
    assert.equal(r.code, 'selected-worker-read-only');
  }

  // History containing READ-ONLY CANDIDATE marker also holds even if row says autopilot/allow-all!
  sessionHistory(root, SESSION_C, `Succeeds: ${SESSION_B}\n\n### Authority boundary: READ-ONLY CANDIDATE\nInspect only.`, { turned: true, at: NOW - 10_000 });
  const roHist = await applyAbruptRecovery(d, {
    ...base,
    listed: [row(SESSION_C, { name: 'RO Candidate', mode: 'autopilot', permissionMode: 'allow-all' })],
  });
  assert.equal(roHist.decision, 'held');
  assert.equal(roHist.code, 'selected-worker-read-only');
  // Clear C's read-only history before remaining checks.
  fs.rmSync(path.join(root, 'session-state', SESSION_C), { recursive: true, force: true });

  // 2) Selected worker missing or archived -> selected-worker-missing.
  for (const listCase of [
    [],
    [row(SESSION_D, { name: 'Wrong Worker' })],
    [row(SESSION_C, { name: 'Archived C', archived: true })],
  ]) {
    const r = await applyAbruptRecovery(d, { ...base, listed: listCase });
    assert.equal(r.decision, 'held');
    assert.equal(r.code, 'selected-worker-missing');
  }

  // 3) Selected worker stopped / stuck / awaiting input / explicitly stopped -> selected-worker-unavailable.
  for (const badWorker of [
    row(SESSION_C, { state: 'stopped', detail: 'killed' }),
    row(SESSION_C, { state: 'stuck', detail: 'loop stopped' }),
    row(SESSION_C, { state: 'waiting', awaiting: 'input', detail: 'waiting for answer' }),
    row(SESSION_C, { state: 'idle', awaiting: 'plan' }),
    row(SESSION_C, { state: 'idle', detail: 'stopped by the person' }),
    row(SESSION_C, { state: 'idle', wasInterrupted: true }),
  ]) {
    const r = await applyAbruptRecovery(d, { ...base, listed: [badWorker] });
    assert.equal(r.decision, 'held');
    assert.equal(r.code, 'selected-worker-unavailable');
  }

  const healthyC = row(SESSION_C, { name: 'Healthy C', mode: 'autopilot', permissionMode: 'allow-all' });

  // 4) Caller passes wrong selectedWorkerId -> selected-worker-mismatch.
  const wrongSelected = await applyAbruptRecovery(d, { ...base, selectedWorkerId: SESSION_D, listed: [healthyC] });
  assert.equal(wrongSelected.decision, 'held');
  assert.equal(wrongSelected.code, 'selected-worker-mismatch');

  // 5) Stale lease ref / mismatched tokens -> stale-authority.
  const staleCurrent = await applyAbruptRecovery(d, { ...base, currentLeaseToken: LEASE_SHA_2, listed: [healthyC] });
  assert.equal(staleCurrent.decision, 'held');
  assert.equal(staleCurrent.code, 'stale-authority');

  const staleFrom = await applyAbruptRecovery(d, { ...base, fromToken: LEASE_SHA_2, listed: [healthyC] });
  assert.equal(staleFrom.decision, 'held');
  assert.equal(staleFrom.code, 'stale-authority');

  const staleLease = await applyAbruptRecovery(d, { ...base, leaseToken: LEASE_SHA_2, listed: [healthyC] });
  assert.equal(staleLease.decision, 'held');
  assert.equal(staleLease.code, 'stale-authority');

  // Tip moved on to a newer owner D (superseding C).
  const movedRepo = path.join(root, 'moved.git');
  buildDeskLeaseChain(movedRepo, { stateDir: state, effects, nowMs: NOW });
  commitLeaseClaim(movedRepo, {
    card: CARD_1,
    claim: { card: CARD_1, owner: SESSION_D, host: LOCAL_HOST, claimedAt: new Date(NOW - 1000).toISOString(), revision: 4 },
    message: 'take newer owner',
  });
  const moved = await applyAbruptRecovery(d, {
    ...base,
    scope: { name: 'armed-worker', armed: true, maxAttempts: 3, card: CARD_1, authorityRepo: movedRepo },
    listed: [healthyC, row(SESSION_D)],
  });
  assert.equal(moved.decision, 'held');
  assert.equal(moved.code, 'stale-authority');

  // 6) Active freeze (`claim.recovery`) or active transfer (`claim.transfer`) still on tip -> authority-conflict.
  const frozenRepo = path.join(root, 'frozen.git');
  const frozenChain = buildDeskLeaseChain(frozenRepo, { stateDir: state, effects, nowMs: NOW });
  gitBare(frozenRepo, ['update-ref', deskLeaseRef(CARD_1), frozenChain.recoveryToken]);
  const frozenRes = await applyAbruptRecovery(d, {
    ...base,
    scope: { name: 'armed-worker', armed: true, maxAttempts: 3, card: CARD_1, authorityRepo: frozenRepo },
    listed: [healthyC],
  });
  assert.equal(frozenRes.decision, 'held');
  assert.equal(frozenRes.code, 'authority-conflict');

  const transferRepo = path.join(root, 'transfer.git');
  initBareAuthorityRepo(transferRepo);
  commitLeaseClaim(transferRepo, {
    card: CARD_1,
    claim: {
      card: CARD_1,
      owner: SESSION_B,
      host: LOCAL_HOST,
      claimedAt: new Date(NOW - 10_000).toISOString(),
      transfer: { fromOwner: SESSION_B, fromHost: LOCAL_HOST, fromToken: LEASE_SHA_1, toOwners: [SESSION_C], toHosts: [LOCAL_HOST] },
    },
  });
  const transferRes = await applyAbruptRecovery(d, {
    ...base,
    scope: { name: 'armed-worker', armed: true, maxAttempts: 3, card: CARD_1, authorityRepo: transferRepo },
    listed: [healthyC],
  });
  assert.equal(transferRes.decision, 'held');
  assert.equal(transferRes.code, 'authority-conflict');

  // 7) Broken single-parent lineage (T_C points directly to T_B skipping T_freeze, or merge commit with 2 parents) -> authority-conflict.
  const brokenLineageRepo = path.join(root, 'broken-lineage.git');
  const blChain = buildDeskLeaseChain(brokenLineageRepo, { stateDir: state, effects, nowMs: NOW });
  commitLeaseClaim(brokenLineageRepo, {
    card: CARD_1,
    parents: [blChain.recoveryToken, blChain.fromToken],
    claim: blChain.finalClaim,
    message: 'merge commit breaks single-parent invariant',
  });
  const brokenRes = await applyAbruptRecovery(d, {
    ...base,
    scope: { name: 'armed-worker', armed: true, maxAttempts: 3, card: CARD_1, authorityRepo: brokenLineageRepo },
    listed: [healthyC],
  });
  assert.equal(brokenRes.decision, 'held');
  assert.equal(brokenRes.code, 'authority-conflict');

  // 8) Tampered embedded receipt inside T_C -> receipt-tampered.
  const tamperedRepo = path.join(root, 'tampered.git');
  buildDeskLeaseChain(tamperedRepo, {
    stateDir: state,
    effects,
    nowMs: NOW,
    buildReceipt: (fromToken, tReceipt) => {
      const genuine = signTestReceipt(state, {
        schemaVersion: 1, kind: 'abrupt', sessionId: SESSION_B, host: LOCAL_HOST,
        pid: 55200, processGroup: 55200, processStartedAt: new Date(NOW - 120_000).toISOString(),
        descendantsChecked: true, descendantsGone: true, livePids: [],
        hostRelease: 'released', loss: 'verified', observedAt: tReceipt,
        reasonCode: 'host-released', reason: 'exited', card: CARD_1, leaseToken: fromToken,
      });
      return { ...genuine, pid: 99999 };
    },
  });
  const tamperedRes = await applyAbruptRecovery(d, {
    ...base,
    scope: { name: 'armed-worker', armed: true, maxAttempts: 3, card: CARD_1, authorityRepo: tamperedRepo },
    listed: [healthyC],
  });
  assert.equal(tamperedRes.decision, 'held');
  assert.equal(tamperedRes.code, 'receipt-tampered');

  // 9) Foreign-host claim.host -> remote-writer.
  const remoteRepo = path.join(root, 'remote-host.git');
  buildDeskLeaseChain(remoteRepo, { stateDir: state, selectedHost: 'remote-box.example', effects, nowMs: NOW });
  const remoteRes = await applyAbruptRecovery(d, {
    ...base,
    scope: { name: 'armed-worker', armed: true, maxAttempts: 3, card: CARD_1, authorityRepo: remoteRepo },
    listed: [healthyC],
  });
  assert.equal(remoteRes.decision, 'held');
  assert.equal(remoteRes.code, 'remote-writer');

  // 10) Missing ref or non-git authorityRepo -> authority-missing / authority-unverified.
  const emptyRepo = path.join(root, 'empty.git');
  initBareAuthorityRepo(emptyRepo);
  const missingRef = await applyAbruptRecovery(d, {
    ...base,
    scope: { name: 'armed-worker', armed: true, maxAttempts: 3, card: CARD_1, authorityRepo: emptyRepo },
    listed: [healthyC],
  });
  assert.equal(missingRef.decision, 'held');
  assert.equal(missingRef.code, 'authority-missing');

  const notAGitDir = path.join(root, 'not-git');
  fs.mkdirSync(notAGitDir, { recursive: true });
  const notGitRes = await applyAbruptRecovery(d, {
    ...base,
    scope: { name: 'armed-worker', armed: true, maxAttempts: 3, card: CARD_1, authorityRepo: notAGitDir },
    listed: [healthyC],
  });
  assert.equal(notGitRes.decision, 'held');
  assert.equal(notGitRes.code, 'authority-unverified');

  // 10b) Explicit user stop on predecessor still holds even when verifying directly from Desk's embedded receipt!
  const expStopFromDesk = await applyAbruptRecovery(d, {
    ...base,
    row: row(SESSION_B, { state: 'idle', detail: 'stopped by the person' }),
    listed: [healthyC],
  });
  assert.equal(expStopFromDesk.decision, 'held');
  assert.equal(expStopFromDesk.code, 'explicit-stop');

  // 11) Superseding freeze chain (`T_B -> T_freeze_1 -> T_freeze_2 -> T_C`) verifies cleanly!
  const supRepo = path.join(root, 'superseded.git');
  initBareAuthorityRepo(supRepo);
  const t0 = new Date(NOW - 90_000).toISOString();
  const tR1 = new Date(NOW - 60_000).toISOString();
  const tF1 = new Date(NOW - 50_000).toISOString();
  const tR2 = new Date(NOW - 30_000).toISOString();
  const tF2 = new Date(NOW - 20_000).toISOString();
  const tFinal = new Date(NOW - 5_000).toISOString();
  const oidB = commitLeaseClaim(supRepo, { card: CARD_1, claim: { card: CARD_1, owner: SESSION_B, host: LOCAL_HOST, claimedAt: t0, revision: 1 } });
  const rB = signTestReceipt(state, {
    schemaVersion: 1, kind: 'abrupt', sessionId: SESSION_B, host: LOCAL_HOST, pid: 1001, processGroup: 1001,
    processStartedAt: new Date(NOW - 120_000).toISOString(), descendantsChecked: true, descendantsGone: true, livePids: [],
    hostRelease: 'released', loss: 'verified', observedAt: tR1, reasonCode: 'host-released', reason: 'B exited', card: CARD_1, leaseToken: oidB,
  });
  const oidF1 = commitLeaseClaim(supRepo, {
    card: CARD_1, parent: oidB,
    claim: { card: CARD_1, owner: SESSION_B, host: LOCAL_HOST, claimedAt: t0, revision: 2, recovery: { kind: 'abrupt', fromOwner: SESSION_B, fromHost: LOCAL_HOST, fromToken: oidB, targetOwner: SESSION_D, targetHost: LOCAL_HOST, initiatedAt: tF1, receipt: rB } },
  });
  const rD = signTestReceipt(state, {
    schemaVersion: 1, kind: 'abrupt', sessionId: SESSION_D, host: LOCAL_HOST, pid: 1002, processGroup: 1002,
    processStartedAt: new Date(NOW - 55_000).toISOString(), descendantsChecked: true, descendantsGone: true, livePids: [],
    hostRelease: 'released', loss: 'verified', observedAt: tR2, reasonCode: 'host-released', reason: 'D exited', card: CARD_1, leaseToken: oidF1,
  });
  const oidF2 = commitLeaseClaim(supRepo, {
    card: CARD_1, parent: oidF1,
    claim: { card: CARD_1, owner: SESSION_B, host: LOCAL_HOST, claimedAt: t0, revision: 3, recovery: { kind: 'abrupt', fromOwner: SESSION_B, fromHost: LOCAL_HOST, fromToken: oidB, targetOwner: SESSION_C, targetHost: LOCAL_HOST, initiatedAt: tF2, receipt: rB, supersededToken: oidF1, supersededTargetOwner: SESSION_D, supersededTargetHost: LOCAL_HOST, supersededReceipt: rD } },
  });
  const oidC = commitLeaseClaim(supRepo, {
    card: CARD_1, parent: oidF2,
    claim: { card: CARD_1, owner: SESSION_C, host: LOCAL_HOST, claimedAt: tFinal, revision: 4, recoveredFrom: { kind: 'abrupt', fromOwner: SESSION_B, fromHost: LOCAL_HOST, fromToken: oidB, recoveryToken: oidF2, initiatedAt: tF2, recoveredAt: tFinal, hostRelease: 'released', loss: 'verified', receipt: rB, effects, reconciledEffects: buildReconciledEffects(effects), fencingCoverage: buildFencingCoverageFor(effects) } },
  });
  const supOpts = {
    scope: { name: 'armed-worker', armed: true, maxAttempts: 3, card: CARD_1, authorityRepo: supRepo },
    sessionId: SESSION_B,
    checkpoint: cpFile,
    listed: [healthyC],
    stateDir: state,
  };
  // D left no history here, so nobody can tell whether the person stopped it.
  const supUnknown = await planAbruptRecovery(d, supOpts);
  assert.deepEqual([supUnknown.decision, supUnknown.code], ['held', 'stop-unverified'], supUnknown.why);
  assert.match(supUnknown.why, new RegExp(SESSION_D));
  lostMidTurn(root, SESSION_D, NOW);
  const supPlan = await planAbruptRecovery(d, supOpts);
  assert.equal(supPlan.ok, true, JSON.stringify(supPlan));
  assert.equal(supPlan.leaseToken, oidC);
  assert.equal(supPlan.selectedWorker.id, SESSION_C);

  // The same work's latest stop may be on D, the replacement that C took over from.
  fs.appendFileSync(d.historyPath(SESSION_D), `${JSON.stringify({ type: 'abort', data: { reason: 'user_initiated' }, timestamp: new Date(NOW).toISOString() })}\n`);
  const supStopped = await applyAbruptRecovery(d, { ...base, scope: { name: 'armed-worker', armed: true, maxAttempts: 3, card: CARD_1, authorityRepo: supRepo }, listed: [healthyC] });
  assert.deepEqual([supStopped.decision, supStopped.code], ['held', 'explicit-stop'], supStopped.why);
  assert.match(supStopped.why, new RegExp(`replaced worker ${SESSION_D}`));

  assert.equal(sends, 0);
  assert.equal(spawns, 0);
  assert.ok(chain.leaseToken);
});

// ---------------------------------------------------------------------------
// 4. Uncertain delivery hold + local-history reconciliation + idempotent delivery via fake-app
// ---------------------------------------------------------------------------

function deliveryCase(t) {
  const home = mkTmp(t, 'shepherd-delivery-intent-');
  const state = path.join(home, 'state');
  const repoDir = path.join(home, 'authority.git');
  const { leaseToken, receipt } = buildDeskLeaseChain(repoDir, { stateDir: state, nowMs: Date.now() });
  const { file: checkpoint } = makeCompleteCheckpoint(home, SESSION_B);
  return {
    home,
    state,
    receipt,
    key: `${CARD_1}|${leaseToken}|${SESSION_C}`,
    d: { ...testDeps(home, { state }), hostname: () => LOCAL_HOST, now: () => Date.now() },
    opts: {
      scope: { name: 'worker', armed: true, maxAttempts: 3, card: CARD_1, authorityRepo: repoDir },
      sessionId: SESSION_B,
      checkpoint,
      listed: [row(SESSION_C, { mode: 'autopilot', permissionMode: 'allow-all' })],
    },
  };
}

function candidateOptions({ opts, receipt }, maxAttempts = 1) {
  return {
    ...opts, listed: [], authorityMode: 'read-only-candidate', effects: [], receipt,
    scope: { name: 'worker', armed: true, maxAttempts, card: receipt.card, leaseToken: receipt.leaseToken },
  };
}

async function candidateCase(t) {
  const home = mkTmp(t, 'shepherd-candidate-');
  const state = path.join(home, 'configured-state');
  const d = { ...testDeps(home, { state }), hostname: () => LOCAL_HOST };
  const { file: checkpoint } = makeCompleteCheckpoint(home, SESSION_B);
  lostMidTurn(home, SESSION_B, NOW);
  const opts = { sessionId: SESSION_B, checkpoint, now: NOW };
  const { receipt } = await inspectHostRelease(d, {
    ...opts, card: CARD_1, leaseToken: LEASE_SHA_1, listProcesses: async () => [], openBy: async () => [],
    writer: { pid: 55100, processGroup: 55100, processStartedAt: new Date(NOW - 120_000).toISOString(), host: LOCAL_HOST, exitSignal: 'SIGKILL' },
  });
  return { home, state, d, opts, receipt };
}

// Pause each process at the app metadata read, after the initial budget read. A second barrier
// keeps a real reservation outstanding while the other caller runs, without sleeping.
function recoveryCaller(t, { home, state }, opts, successor) {
  const source = `
    import { once } from 'node:events';
    import { applyAbruptRecovery } from './src/index.mjs';
    import { testDeps } from './test/fake-sidebar.mjs';
    const { home, state, opts, successor, host } = JSON.parse(process.argv[1]);
    async function barrier(stage) {
      const next = once(process, 'message');
      process.send(stage);
      return (await next)[0];
    }
    let ready = false;
    const sql = async (q) => {
      if (!ready) { ready = true; await barrier('read'); }
      return q.includes('FROM sessions s') ? [${JSON.stringify(MAY_WRITE)}] : [];
    };
    const d = { ...testDeps(home, { state }), hostname: () => host, now: Date.now, sql };
    const createSession = async (_d, args) => {
      if (args.kickoff.mode !== 'plan' || args.kickoff.permission_mode !== 'manual') process.exit(81);
      const action = await barrier('create');
      if (action === 'exit') process.exit(82);
      return action === 'fail' ? { ok: false, error: 'creation refused' } : { ok: true, session_id: successor };
    };
    const deliver = async () => {
      await barrier('send');
      return { ok: true, deliveryState: 'accepted' };
    };
    const result = await applyAbruptRecovery(d, { ...opts, createSession, deliver });
    process.send({ code: result.code, budget: result.budget, why: result.why });
    process.disconnect();
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', source, JSON.stringify({ home, state, opts, successor, host: LOCAL_HOST })], {
    cwd: path.join(import.meta.dirname, '..'), stdio: ['ignore', 'ignore', 'pipe', 'ipc'], timeout: 60_000,
  });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exited = new Promise((resolve) => child.once('close', (code) => resolve({ exit: code, stderr })));
  const next = (command) => {
    const message = new Promise((resolve) => child.once('message', resolve));
    if (command) child.send(command);
    return Promise.race([message, exited]);
  };
  return { ready: next(), next, exited };
}

for (const fresh of [true, false]) {
  test(`two processes cannot create two read-only candidates on the last attempt (${fresh ? 'new' : 'existing'} store)`, async (t) => {
    const c = await candidateCase(t);
    const opts = candidateOptions(c);
    if (!fresh) {
      const { provenance, ...payload } = c.receipt;
      const other = candidateOptions({ ...c, receipt: signTestReceipt(c.state, { ...payload, card: CARD_2 }) });
      other.scope.name = 'other';
      const failed = await applyAbruptRecovery(c.d, { ...other, createSession: async () => ({ ok: false }) });
      assert.equal(failed.code, 'spawn-failed');
    }
    const a = recoveryCaller(t, c, opts, SESSION_C);
    const b = recoveryCaller(t, c, opts, SESSION_D);
    assert.deepEqual(await Promise.all([a.ready, b.ready]), ['read', 'read']);
    const events = await Promise.all([a.next('go'), b.next('go')]);
    assert.equal(events.filter((event) => event === 'create').length, 1, JSON.stringify(events));
    assert.equal(readAbruptRecoveryState(c.state).scopes.worker.attempts, 1);
    const winner = events[0] === 'create' ? a : b;
    const loser = events.find((event) => event !== 'create');
    if (!fresh || loser.code !== 'delivery-state-unavailable') {
      assert.equal(loser.code, 'budget-exhausted', JSON.stringify(loser));
      assert.deepEqual(loser.budget, { attempts: 1, maxAttempts: 1, remaining: 0 });
    }
    assert.equal((await winner.next('finish')).code, 'recovered');
    assert.equal(readAbruptRecoveryState(c.state).scopes.worker.attempts, 1);
  });
}

for (const action of ['fail', 'exit']) {
  test(`a read-only candidate keeps its debit after ${action === 'fail' ? 'creation fails' : 'the sender exits'}`, async (t) => {
    const c = await candidateCase(t);
    const opts = candidateOptions(c);
    const sender = recoveryCaller(t, c, opts, SESSION_C);
    assert.equal(await sender.ready, 'read');
    assert.equal(await sender.next('go'), 'create');
    const result = await sender.next(action);
    if (action === 'exit') assert.equal(result.exit, 82, result.stderr);
    else assert.equal(result.code, 'spawn-failed');
    let creates = 0;
    const retry = await applyAbruptRecovery(c.d, { ...opts, createSession: async () => { creates++; } });
    assert.equal(creates, 0);
    assert.equal(retry.code, 'budget-exhausted');
    assert.deepEqual(retry.budget, { attempts: 1, maxAttempts: 1, remaining: 0 });
    assert.equal(readAbruptRecoveryState(c.state).scopes.worker.attempts, 1);
  });
}

for (const mixed of [false, true]) {
  test(`two processes retain both debits and records when ${mixed ? 'a candidate and a writer' : 'different keys'} finish in reverse`, async (t) => {
    const c = deliveryCase(t);
    const otherRepo = path.join(c.home, 'other.git');
    const other = buildDeskLeaseChain(otherRepo, { stateDir: c.state, selectedOwner: SESSION_D, nowMs: Date.now() });
    const second = {
      ...c.opts, scope: { ...c.opts.scope, name: 'replacement', authorityRepo: otherRepo },
      listed: [row(SESSION_D, { mode: 'autopilot', permissionMode: 'allow-all' })],
    };
    const a = recoveryCaller(t, c, mixed ? candidateOptions(c, 3) : c.opts, SESSION_C);
    const b = recoveryCaller(t, c, second, SESSION_D);
    assert.deepEqual(await Promise.all([a.ready, b.ready]), ['read', 'read']);
    assert.equal(await a.next('go'), mixed ? 'create' : 'send');
    assert.equal(await b.next('go'), 'send');
    const later = await b.next('finish');
    assert.equal(later.code, 'recovered', JSON.stringify(later));
    const earlier = await a.next('finish');
    assert.equal(earlier.code, 'recovered', JSON.stringify(earlier));
    const { worker, replacement } = readAbruptRecoveryState(c.state).scopes;
    assert.deepEqual([worker.attempts, replacement.attempts], [1, 1]);
    assert.deepEqual([worker.records[0].successorId, replacement.records[0].successorId], [SESSION_C, SESSION_D]);
    assert.equal(replacement.deliveries[`${CARD_1}|${other.leaseToken}|${SESSION_D}`].outcome, 'delivered');
    if (!mixed) assert.equal(worker.deliveries[c.key].outcome, 'delivered');
    const replay = await applyAbruptRecovery(c.d, { ...second, deliver: async () => assert.fail('duplicate send') });
    assert.equal(replay.code, 'already-delivered');
    assert.deepEqual(replay.budget, { attempts: 2, maxAttempts: 3, remaining: 1 });
  });
}

test('a replacement scope and rotated worker share the card budget without multiplying local attempts', async (t) => {
  const c = deliveryCase(t);
  const refuse = async () => ({ deliveryState: 'not_sent', error: 'refused' });
  for (const [index, name] of ['worker', 'replacement', 'worker'].entries()) {
    const r = await applyAbruptRecovery(c.d, { ...c.opts, scope: { ...c.opts.scope, name }, deliver: refuse });
    assert.equal(r.code, 'delivery-failed', r.why);
    assert.equal(r.budget.attempts, index + 1);
  }
  const { worker, replacement } = readAbruptRecoveryState(c.state).scopes;
  assert.deepEqual([worker.attempts, replacement.attempts], [2, 1]);
  const authorityRepo = path.join(c.home, 'rotated.git');
  buildDeskLeaseChain(authorityRepo, { stateDir: c.state, selectedOwner: SESSION_D, nowMs: Date.now() });
  const r = await planAbruptRecovery(c.d, {
    ...c.opts, scope: { ...c.opts.scope, name: 'next', authorityRepo },
    listed: [row(SESSION_D, { mode: 'autopilot', permissionMode: 'allow-all' })],
  });
  assert.equal(r.code, 'budget-exhausted');
  assert.deepEqual(r.budget, { attempts: 3, maxAttempts: 3, remaining: 0 });
});

test('card moves and merges carry each attempt once, including an exhausted move, without charging unrelated work', async (t) => {
  const c = await candidateCase(t);
  const { provenance, ...payload } = c.receipt;
  const send = async (card, previousCards = [], run = applyAbruptRecovery) => {
    const receipt = signTestReceipt(c.state, { ...payload, card });
    const opts = candidateOptions({ ...c, receipt }, 2);
    return run(c.d, { ...opts, scope: { ...opts.scope, previousCards }, createSession: async () => ({ ok: false, error: 'refused' }) });
  };
  assert.equal((await send(CARD_1)).budget.attempts, 1);
  assert.equal((await send(CARD_2)).budget.attempts, 1);
  const moved = 'new-track/moved';
  assert.equal((await send(moved, [CARD_1], planAbruptRecovery)).budget.attempts, 1);
  assert.equal((await send(moved, [], planAbruptRecovery)).budget.attempts, 0);
  assert.equal((await send(moved, [CARD_1, CARD_2])).code, 'budget-exhausted');
  assert.equal((await send(moved)).code, 'budget-exhausted');
  const merged = await send('new-track/merged', [moved, CARD_2]);
  assert.deepEqual(merged.budget, { attempts: 2, maxAttempts: 2, remaining: 0 });
  assert.equal((await send(CARD_1)).code, 'budget-exhausted');
  assert.equal((await send('unrelated/work')).budget.attempts, 1);
});

test('a configured scope cannot drop an inline move or apply its moves to a different card', async (t) => {
  const c = await candidateCase(t);
  const failed = await applyAbruptRecovery(c.d, { ...candidateOptions(c), createSession: async () => ({ ok: false }) });
  assert.equal(failed.code, 'spawn-failed');
  const { provenance, ...payload } = c.receipt;
  const moved = candidateOptions({ ...c, receipt: signTestReceipt(c.state, { ...payload, card: CARD_2 }) });
  const configured = { card: CARD_2, previousCards: [] };
  const config = { enabled: true, scopes: { worker: configured } };
  const plan = await planAbruptRecovery(c.d, { ...moved, config, scope: { ...moved.scope, previousCards: [CARD_1] } });
  assert.equal(plan.code, 'budget-exhausted', plan.why);
  configured.previousCards = [CARD_1];
  configured.card = 'another/task';
  const conflict = await planAbruptRecovery(c.d, { ...moved, config });
  assert.equal(conflict.code, 'unarmed', conflict.why);
});

for (const order of [['plain', 'moved'], ['moved', 'plain']]) {
  test(`configured aliases share a former card's exhausted budget in ${order.join(' then ')} order`, async (t) => {
    const c = await candidateCase(t);
    let creates = 0;
    const createSession = async () => { creates++; return { ok: false, error: 'refused' }; };
    const first = await applyAbruptRecovery(c.d, { ...candidateOptions(c), createSession });
    assert.equal(first.code, 'spawn-failed');
    const { provenance, ...payload } = c.receipt;
    const moved = candidateOptions({ ...c, receipt: signTestReceipt(c.state, { ...payload, card: CARD_2 }) });
    const config = { enabled: true, scopes: {
      plain: { ...moved.scope },
      moved: { ...moved.scope, previousCards: [CARD_1] },
      unrelated: { card: 'unrelated/work', previousCards: ['unrelated/former'] },
    } };
    for (const name of order) {
      const opts = { ...moved, scope: { ...moved.scope, name }, config, createSession };
      const plan = await planAbruptRecovery(c.d, opts);
      const result = await applyAbruptRecovery(c.d, opts);
      assert.equal(creates, 1, `alias ${name} must not start a second creation: ${result.why}`);
      assert.equal(plan.code, 'budget-exhausted', plan.why);
      assert.equal(result.code, 'budget-exhausted', result.why);
      assert.deepEqual(result.budget, { attempts: 1, maxAttempts: 1, remaining: 0 });
    }
    assert.equal(creates, 1, 'neither alias may start a second creation');
    const unrelated = candidateOptions({ ...c, receipt: signTestReceipt(c.state, { ...payload, card: 'unrelated/work' }) });
    const result = await applyAbruptRecovery(c.d, { ...unrelated, config, createSession });
    assert.equal(result.code, 'spawn-failed', result.why);
    assert.equal(result.budget.attempts, 1, 'unrelated work retains its own allowance');
  });
}

for (const order of [['middle', 'last'], ['last', 'middle']]) {
  test(`configured transitive card moves retain the last allowance in ${order.join(' then ')} order`, async (t) => {
    const c = await candidateCase(t);
    let creates = 0;
    const createSession = async () => { creates++; return { ok: false, error: 'refused' }; };
    assert.equal((await applyAbruptRecovery(c.d, { ...candidateOptions(c), createSession })).code, 'spawn-failed');
    const lastCard = 'new-track/final-card';
    const config = { enabled: true, scopes: {
      middle: { card: CARD_2, previousCards: [CARD_1] },
      last: { card: lastCard, previousCards: [CARD_2] },
      unrelated: { card: 'unrelated/work', previousCards: ['unrelated/former'] },
    } };
    const { provenance, ...payload } = c.receipt;
    for (const name of order) {
      const card = config.scopes[name].card;
      const moved = candidateOptions({ ...c, receipt: signTestReceipt(c.state, { ...payload, card }) });
      const opts = { ...moved, config, scope: { ...moved.scope, name }, createSession };
      for (const run of [applyAbruptRecovery, planAbruptRecovery]) {
        const result = await run(c.d, opts);
        assert.equal(result.code, 'budget-exhausted', result.why);
        assert.deepEqual(result.budget, { attempts: 1, maxAttempts: 1, remaining: 0 });
      }
    }
    assert.equal(creates, 1);
    const unrelated = candidateOptions({ ...c, receipt: signTestReceipt(c.state, { ...payload, card: 'unrelated/work' }) });
    assert.equal((await applyAbruptRecovery(c.d, { ...unrelated, config, createSession })).code, 'spawn-failed');
    assert.equal(creates, 2);
  });
}

test('a completed candidate after a stale listing blocks the atomic reservation', async (t) => {
  const c = await candidateCase(t);
  const opts = candidateOptions(c, 3);
  let entered;
  let release;
  const atMetadata = new Promise((resolve) => { entered = resolve; });
  const paused = new Promise((resolve) => { release = resolve; });
  let creates = 0;
  const stale = applyAbruptRecovery({ ...c.d, sql: async () => { entered(); await paused; return []; } }, {
    ...opts, createSession: async () => { creates++; return { ok: true, session_id: SESSION_D }; },
  });
  await atMetadata;
  try {
    assert.equal((await applyAbruptRecovery(c.d, {
      ...opts, createSession: async () => { creates++; return { ok: true, session_id: SESSION_C }; },
    })).code, 'recovered');
  } finally { release(); }
  const result = await stale;
  assert.equal(creates, 1, result.why);
  assert.equal(result.code, 'delivery-uncertain');
  assert.equal(result.successor_id, SESSION_C);
  assert.equal(result.budget.attempts, 1);
});

test('a candidate completed in another process after the sidebar read cannot be treated as archived', async (t) => {
  const c = await candidateCase(t);
  const opts = candidateOptions(c, 3);
  let listed = false;
  let completed = false;
  let creates = 0;
  const exchange = async (frames) => {
    listed = true;
    return frames.map((m) => m.type === 'list_workspaces'
      ? { type: 'workspace_list', request_id: m.request_id, workspaces: [] }
      : { type: 'general_chat_sessions_list', request_id: m.request_id, sessions: [] });
  };
  const historyPath = (id) => {
    if (listed && !completed) {
      completed = true;
      const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
        import { applyAbruptRecovery } from './src/index.mjs';
        import { testDeps } from './test/fake-sidebar.mjs';
        const { home, state, opts, host, successor } = JSON.parse(process.argv[1]);
        const d = { ...testDeps(home, { state }), hostname: () => host };
        const result = await applyAbruptRecovery(d, { ...opts,
          createSession: async () => ({ ok: true, session_id: successor }) });
        console.log(JSON.stringify({ code: result.code, attempts: result.budget.attempts }));
      `, JSON.stringify({ home: c.home, state: c.state, opts, host: LOCAL_HOST, successor: SESSION_C })],
      { cwd: path.join(import.meta.dirname, '..'), encoding: 'utf8', timeout: 15_000 });
      assert.equal(child.status, 0, child.stderr);
      assert.deepEqual(JSON.parse(child.stdout), { code: 'recovered', attempts: 1 });
      creates++;
    }
    return c.d.historyPath(id);
  };
  const result = await applyAbruptRecovery({ ...c.d, exchange, historyPath }, {
    ...opts, listed: undefined, createSession: async () => { creates++; return { ok: true, session_id: SESSION_D }; },
  });
  assert.equal(completed, true);
  assert.equal(creates, 1, result.why);
  assert.equal(result.code, 'delivery-uncertain', result.why);
  assert.equal(result.successor_id, SESSION_C);
  assert.equal(result.budget.attempts, 1);
});

for (const listing of ['unavailable', 'exact alias']) {
  test(`a recorded candidate is not duplicated with an ${listing} listing`, async (t) => {
    const c = await candidateCase(t);
    const opts = candidateOptions(c, 3);
    assert.equal((await applyAbruptRecovery(c.d, {
      ...opts, createSession: async () => ({ ok: true, session_id: SESSION_C }),
    })).code, 'recovered');
    const listed = listing === 'unavailable' ? null : [row('sidebar-row', { aliases: [SESSION_C] })];
    const d = listing === 'unavailable' ? { ...c.d, exchange: async () => { throw new Error('listing unavailable'); } } : c.d;
    for (const run of [applyAbruptRecovery, planAbruptRecovery]) {
      let creates = 0;
      const result = await run(d, {
        ...opts, listed, createSession: async () => { creates++; return { ok: true, session_id: SESSION_D }; },
      });
      assert.equal(creates, 0, result.why);
      assert.equal(result.code, listing === 'unavailable' ? 'delivery-uncertain' : 'already-recovered', result.why);
      assert.equal(result.successor_id, SESSION_C);
      assert.equal(result.budget.attempts, 1);
    }
  });
}

for (const interrupted of [false, true]) {
  test(`a second candidate retains its immediate lineage ${interrupted ? 'after interruption' : 'without interruption'}`, async (t) => {
    const c = await candidateCase(t);
    const opts = candidateOptions(c, 3);
    let creates = 0;
    assert.equal((await applyAbruptRecovery(c.d, {
      ...opts, createSession: async () => { creates++; return { ok: true, session_id: SESSION_C }; },
    })).code, 'recovered');
    const checkpointHome = path.join(c.home, 'second-checkpoint');
    fs.mkdirSync(checkpointHome);
    const { file: checkpoint } = makeCompleteCheckpoint(checkpointHome, SESSION_C);
    lostMidTurn(c.home, SESSION_C, NOW);
    const { receipt } = await inspectHostRelease(c.d, {
      sessionId: SESSION_C, card: CARD_1, leaseToken: LEASE_SHA_1, now: NOW,
      listProcesses: async () => [], openBy: async () => [],
      writer: { pid: 55100, processGroup: 55100, processStartedAt: new Date(NOW - 120_000).toISOString(),
        host: LOCAL_HOST, exitSignal: 'SIGKILL' },
    });
    const next = { ...opts, sessionId: SESSION_C, checkpoint, receipt,
      createSession: async () => { creates++; return { ok: true, session_id: SESSION_D }; } };
    const lineage = path.join(c.state, 'lineage.json');
    const saved = fs.readFileSync(lineage);
    if (interrupted) {
      fs.unlinkSync(lineage);
      fs.mkdirSync(lineage);
      await assert.rejects(applyAbruptRecovery(c.d, next), /lineage|EISDIR|EPERM/);
      fs.rmdirSync(lineage);
      fs.writeFileSync(lineage, saved);
    } else assert.equal((await applyAbruptRecovery(c.d, next)).code, 'recovered');
    assert.equal(creates, 2);
    assert.equal(fs.existsSync(c.d.historyPath(SESSION_D)), false);
    for (const cached of [true, false]) {
      if (!cached) {
        fs.unlinkSync(lineage);
        fs.unlinkSync(path.join(c.state, 'successions.json'));
      }
      for (const run of [applyAbruptRecovery, planAbruptRecovery]) {
        const result = await run(c.d, { ...opts, listed: [row(SESSION_D)],
          createSession: async () => { creates++; return { ok: true, session_id: SESSION_A }; } });
        assert.equal(creates, 2, result.why);
        assert.equal(result.code, 'already-recovered', result.why);
        assert.equal(result.successor_id, SESSION_D);
        assert.equal(result.budget.attempts, 2);
        const bothLive = await run(c.d, { ...opts, listed: [row(SESSION_C), row(SESSION_D)],
          createSession: async () => { creates++; return { ok: true, session_id: SESSION_A }; } });
        assert.equal(bothLive.code, 'already-recovered', bothLive.why);
        assert.equal(bothLive.successor_id, SESSION_D);
        assert.equal(bothLive.budget.attempts, 2);
        assert.equal(creates, 2);
      }
      assert.equal(readLineage(c.d)[SESSION_C].predecessor, SESSION_B);
      assert.equal(readLineage(c.d)[SESSION_D].predecessor, SESSION_C);
      assert.equal(readSuccessions(c.d)[SESSION_D].predecessor, SESSION_C);
    }
  });
}

test('legacy journal refusal returns known inspection identity without changing evidence or sending', async (t) => {
  const c = deliveryCase(t);
  const journalDir = path.join(c.state, 'recovery-deliveries');
  fs.mkdirSync(journalDir, { recursive: true });
  const journal = path.join(journalDir, `${crypto.createHash('sha256').update(c.key).digest('hex')}.json`);
  const evidence = JSON.stringify({ outcome: 'uncertain', deliveryState: 'unknown', card: CARD_1 });
  fs.writeFileSync(journal, evidence);
  const old = { scopes: { worker: { attempts: 4, records: [], deliveries: {
    [c.key]: { outcome: 'uncertain', deliveryState: 'unknown' },
  } } } };
  const oldFile = abruptRecoveryStateFile(c.state);
  const oldBytes = JSON.stringify(old);
  fs.writeFileSync(oldFile, oldBytes);
  const opts = { ...c.opts, leaseToken: c.receipt.leaseToken };
  for (const run of [planAbruptRecovery, applyAbruptRecovery]) {
    const result = await run(c.d, { ...opts, deliver: async () => assert.fail('inspection must not send') });
    assert.equal(result.code, 'delivery-state-unavailable', result.why);
    assert.equal(result.card, CARD_1);
    assert.equal(result.leaseToken, c.key.split('|')[1]);
    assert.equal(result.selectedWorker.id, SESSION_C);
    assert.equal(result.identitySource, 'verified-lease');
    assert.equal(result.writeAuthorized, false);
    assert.equal(result.budget, null);
    assert.equal(fs.readFileSync(journal, 'utf8'), evidence);
    assert.equal(fs.readFileSync(oldFile, 'utf8'), oldBytes);
    assert.deepEqual(readAbruptRecoveryState(c.state), old);
    assert.equal(fs.existsSync(path.join(c.state, 'recovery.sqlite')), false);
  }
  const config = path.join(c.home, 'inspection-config.json');
  fs.writeFileSync(config, JSON.stringify({ enabled: true, scopes: { worker: {
    ...opts.scope, session: SESSION_B, leaseToken: c.receipt.leaseToken,
  } } }));
  const cli = await runCliAsync(['recover', 'plan', '--scope', 'worker', '--config', config,
    '--state', c.state, '--checkpoint', opts.checkpoint, '--copilot-home', c.home, '--json'],
  { SHEPHERD_NO_SERVE: '1' });
  assert.equal(cli.status, 0, cli.stderr);
  const result = JSON.parse(cli.stdout);
  assert.equal(result.code, 'delivery-state-unavailable', result.why);
  assert.equal(`${result.card}|${result.leaseToken}|${result.selectedWorker.id}`, c.key);
  assert.equal(result.identitySource, 'verified-lease');
  assert.equal(result.writeAuthorized, false);
  assert.deepEqual(readAbruptRecoveryState(c.state), old);
  assert.equal(fs.readFileSync(journal, 'utf8'), evidence);
  assert.equal(fs.readFileSync(oldFile, 'utf8'), oldBytes);
  assert.equal(fs.existsSync(path.join(c.state, 'recovery.sqlite')), false);
  t.diagnostic(JSON.stringify({ command: 'recover plan --json', code: result.code,
    identitySource: result.identitySource, key: c.key, writeAuthorized: result.writeAuthorized,
    attempts: old.scopes.worker.attempts, evidenceUnchanged: true, ledgerCreated: false }));
});

for (const interrupted of [false, true]) {
  test(`a live recorded candidate with unreadable history is retained ${interrupted ? 'after a lineage interruption' : 'without interruption'}`, async (t) => {
    const c = await candidateCase(t);
    const opts = candidateOptions(c, 2);
    let creates = 0;
    const createSession = async () => { creates++; return { ok: true, session_id: SESSION_C }; };
    const lineage = path.join(c.state, 'lineage.json');
    if (interrupted) fs.mkdirSync(lineage);
    if (interrupted) {
      await assert.rejects(applyAbruptRecovery(c.d, { ...opts, createSession }), /lineage|EISDIR|EPERM/);
      fs.rmdirSync(lineage);
    } else {
      assert.equal((await applyAbruptRecovery(c.d, { ...opts, createSession })).code, 'recovered');
    }
    const saved = readAbruptRecoveryState(c.state).scopes.worker;
    assert.equal(saved.records[0].successorId, SESSION_C);
    assert.equal(saved.records[0].outcome, 'recovered');
    assert.equal(fs.existsSync(c.d.historyPath(SESSION_C)), false);
    const retryOpts = { ...opts, scope: { ...opts.scope, name: 'replacement' }, listed: [row(SESSION_C)],
      createSession: async () => { creates++; return { ok: true, session_id: SESSION_D }; } };
    const before = fs.readFileSync(path.join(c.state, 'recovery.sqlite'));
    const plan = await planAbruptRecovery(c.d, retryOpts);
    assert.deepEqual(fs.readFileSync(path.join(c.state, 'recovery.sqlite')), before, 'plan does not change the ledger');
    const retry = await applyAbruptRecovery(c.d, retryOpts);
    assert.equal(creates, 1, `must retain C instead of creating D: ${retry.why}`);
    assert.equal(plan.code, 'already-recovered', plan.why);
    assert.equal(plan.successor_id, SESSION_C);
    assert.equal(retry.code, 'already-recovered', retry.why);
    assert.equal(retry.successor_id, SESSION_C);
    assert.equal(retry.applied, false);
    assert.equal(creates, 1);
    assert.equal(retry.budget.attempts, 1);
    assert.equal(readLineage(c.d)[SESSION_C].predecessor, SESSION_B);
    assert.equal(readSuccessions(c.d)[SESSION_C].predecessor, SESSION_B);
  });
}

test('a definite candidate creation failure permits only the remaining bounded retry', async (t) => {
  const c = await candidateCase(t);
  const opts = candidateOptions(c, 2);
  let creates = 0;
  const createSession = async () => { creates++; return { ok: false, error: 'creation refused' }; };
  for (const attempts of [1, 2]) {
    const result = await applyAbruptRecovery(c.d, { ...opts, createSession });
    assert.equal(result.code, 'spawn-failed');
    assert.equal(result.budget.attempts, attempts);
  }
  assert.equal((await applyAbruptRecovery(c.d, { ...opts, createSession })).code, 'budget-exhausted');
  assert.equal(creates, 2);
});

test('competing live candidate branches remain held rather than choosing an arbitrary worker', async (t) => {
  const c = await candidateCase(t);
  const opts = candidateOptions(c, 3);
  for (const id of [SESSION_C, SESSION_D]) {
    const result = await applyAbruptRecovery(c.d, { ...opts,
      createSession: async () => ({ ok: true, session_id: id }) });
    assert.equal(result.code, 'recovered', result.why);
  }
  for (const run of [planAbruptRecovery, applyAbruptRecovery]) {
    const result = await run(c.d, { ...opts, listed: [row(SESSION_C), row(SESSION_D)],
      createSession: async () => assert.fail('competing branches must not create another worker') });
    assert.equal(result.code, 'authority-conflict', result.why);
    assert.equal(result.successor_id, null);
    assert.equal(result.budget.attempts, 2);
  }
});

test('retaining a recorded candidate refuses conflicting lineage and failed repair without another creation', async (t) => {
  const c = await candidateCase(t);
  const opts = candidateOptions(c, 2);
  const first = await applyAbruptRecovery(c.d, { ...opts, createSession: async () => ({ ok: true, session_id: SESSION_C }) });
  assert.equal(first.code, 'recovered');
  const lineage = path.join(c.state, 'lineage.json');
  const saved = fs.readFileSync(lineage);
  fs.writeFileSync(lineage, JSON.stringify({ sessions: { [SESSION_C]: { predecessor: SESSION_A } } }));
  const retryOpts = { ...opts, listed: [row(SESSION_C)], createSession: async () => assert.fail('duplicate creation') };
  const conflict = await applyAbruptRecovery(c.d, retryOpts);
  assert.equal(conflict.code, 'delivery-state-unavailable', conflict.why);
  assert.match(conflict.why, /different predecessor/);
  assert.deepEqual(readLineage(c.d)[SESSION_C], { predecessor: SESSION_A });
  fs.writeFileSync(lineage, saved);
  const successions = path.join(c.state, 'successions.json');
  fs.unlinkSync(successions);
  fs.mkdirSync(successions);
  const unavailable = await applyAbruptRecovery(c.d, retryOpts);
  assert.equal(unavailable.code, 'delivery-state-unavailable', unavailable.why);
  assert.equal(unavailable.successor_id, SESSION_C);
  assert.equal(unavailable.budget.attempts, 1);
});

test('a recorded candidate that is no longer live permits only the remaining bounded retry', async (t) => {
  const c = await candidateCase(t);
  const opts = candidateOptions(c, 2);
  const first = await applyAbruptRecovery(c.d, { ...opts, createSession: async () => ({ ok: true, session_id: SESSION_C }) });
  assert.equal(first.code, 'recovered');
  const retry = await applyAbruptRecovery(c.d, { ...opts, listed: [],
    createSession: async () => ({ ok: true, session_id: SESSION_D }) });
  assert.equal(retry.code, 'recovered', retry.why);
  assert.equal(retry.successor_id, SESSION_D);
  assert.equal(retry.budget.attempts, 2);
});

test('an unresolved candidate creation holds with attempts remaining instead of creating another live worker', async (t) => {
  const c = await candidateCase(t);
  const opts = candidateOptions(c, 2);
  const sender = recoveryCaller(t, c, opts, SESSION_C);
  assert.equal(await sender.ready, 'read');
  assert.equal(await sender.next('go'), 'create');
  const exited = await sender.next('exit');
  assert.equal(exited.exit, 82, exited.stderr);
  const retryOpts = { ...opts, listed: [row(SESSION_C)],
    createSession: async () => assert.fail('must not create D after an unresolved creation') };
  for (const run of [planAbruptRecovery, applyAbruptRecovery]) {
    const result = await run(c.d, retryOpts);
    assert.equal(result.code, 'delivery-uncertain', result.why);
    assert.equal(result.deliveryState, 'unknown');
    assert.match(result.why, /check shepherd sessions/);
    assert.deepEqual(result.budget, { attempts: 1, maxAttempts: 2, remaining: 1 });
  }
  assert.equal(readAbruptRecoveryState(c.state).scopes.worker.attempts, 1);
});

for (const result of [
  { ok: false, created: 'unknown', delivery_state: 'unknown', error: 'creation reply lost' },
  { ok: false, created: true, session_id: SESSION_C, delivery_state: 'unknown', error: 'kickoff reply lost' },
  { ok: false, created: true, session_id: SESSION_C, delivery_state: 'not_sent', error: 'kickoff refused' },
]) {
  test(`an unconfirmed candidate result retains its debit and cannot create D (${result.error})`, async (t) => {
    const c = await candidateCase(t);
    const opts = candidateOptions(c, 2);
    const first = await applyAbruptRecovery(c.d, { ...opts, createSession: async () => result });
    assert.equal(first.code, 'delivery-uncertain', first.why);
    assert.equal(first.error, result.error);
    assert.equal(first.successor_id, result.session_id ?? null);
    const record = readAbruptRecoveryState(c.state).scopes.worker.records[0];
    assert.equal(record.outcome, 'uncertain');
    assert.equal(record.successorId, result.session_id ?? null);
    for (const run of [planAbruptRecovery, applyAbruptRecovery]) {
      const held = await run(c.d, { ...opts, listed: [row(SESSION_C)],
        createSession: async () => assert.fail('must not create another candidate') });
      assert.equal(held.code, 'delivery-uncertain', held.why);
      assert.equal(held.successor_id, result.session_id ?? null);
      assert.deepEqual(held.budget, { attempts: 1, maxAttempts: 2, remaining: 1 });
    }
    assert.equal(readAbruptRecoveryState(c.state).scopes.worker.attempts, 1);
  });
}

test('two candidate callers cannot reserve a second creation while the first result is unresolved', async (t) => {
  const c = await candidateCase(t);
  const opts = candidateOptions(c, 2);
  const a = recoveryCaller(t, c, opts, SESSION_C);
  const b = recoveryCaller(t, c, { ...opts, scope: { ...opts.scope, name: 'replacement' } }, SESSION_D);
  assert.deepEqual(await Promise.all([a.ready, b.ready]), ['read', 'read']);
  assert.equal(await a.next('go'), 'create');
  const held = await b.next('go');
  assert.equal(held.code, 'delivery-uncertain', JSON.stringify(held));
  assert.deepEqual(held.budget, { attempts: 1, maxAttempts: 2, remaining: 1 });
  assert.equal((await a.next('finish')).code, 'recovered');
  assert.equal(readAbruptRecoveryState(c.state).scopes.worker.attempts, 1);
});

for (const seal of ['missing', 'malformed', 'mismatched']) {
  test(`a ${seal} authority refuses a crashed transaction without resetting committed attempts`, async (t) => {
    const c = await candidateCase(t);
    const opts = candidateOptions(c);
    assert.equal((await applyAbruptRecovery(c.d, { ...opts, createSession: async () => ({ ok: false }) })).code, 'spawn-failed');
    const file = path.join(c.state, 'recovery.sqlite');
    const authority = path.join(c.state, 'abrupt-recovery.json', 'authority');
    const original = fs.readFileSync(authority);
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { DatabaseSync } from 'node:sqlite';
      const db = new DatabaseSync(process.argv[1]);
      db.exec("PRAGMA cache_size=1; BEGIN IMMEDIATE; UPDATE attempts SET record=json_set(record,'$.error',hex(zeroblob(65536)))");
      process.exit(75);
    `, file], { encoding: 'utf8', timeout: 10_000 });
    assert.equal(child.status, 75, child.stderr);
    if (seal === 'missing') fs.unlinkSync(authority);
    else fs.writeFileSync(authority, seal === 'malformed' ? 'damaged-authority' : `shepherd-recovery-v1:${crypto.randomUUID()}`);
    const ledger = fs.readFileSync(file);
    const journal = fs.readFileSync(`${file}-journal`);
    const plan = await planAbruptRecovery(c.d, opts);
    assert.equal(plan.code, 'delivery-state-unavailable', plan.why);
    assert.deepEqual(fs.readFileSync(file), ledger);
    assert.deepEqual(fs.readFileSync(`${file}-journal`), journal);
    const result = await applyAbruptRecovery(c.d, { ...opts, createSession: async () => assert.fail('invalid authority must not create') });
    assert.equal(result.code, 'delivery-state-unavailable', result.why);
    assert.equal(result.budget, null);
    if (seal !== 'mismatched') {
      assert.deepEqual(fs.readFileSync(file), ledger, 'invalid seal refuses before SQLite recovery');
      assert.deepEqual(fs.readFileSync(`${file}-journal`), journal);
    }
    fs.writeFileSync(authority, original);
    const verified = await applyAbruptRecovery(c.d, { ...opts, createSession: async () => assert.fail('committed allowance is exhausted') });
    assert.equal(verified.code, 'budget-exhausted', verified.why);
    assert.equal(readAbruptRecoveryState(c.state).scopes.worker.attempts, 1);
  });
}

test('lossy card identifiers never give back a recovery attempt', async (t) => {
  const c = await candidateCase(t);
  for (const name of ['track/\ud800', 'track/\0task']) {
    const opts = candidateOptions(c);
    for (const scope of [{ ...opts.scope, card: name }, { ...opts.scope, previousCards: [name] }]) {
      assert.equal((await planAbruptRecovery(c.d, { ...opts, scope })).code, 'invalid-card');
    }
  }
});

test('scope names that cannot round-trip through the ledger are refused before creation', async (t) => {
  const c = await candidateCase(t);
  const opts = candidateOptions(c);
  const config = path.join(c.home, 'config.json');
  let creates = 0;
  for (const name of ['worker\0a', 'worker\0b', 'worker\ud800']) {
    const scope = { ...opts.scope, name };
    for (const run of [planAbruptRecovery, applyAbruptRecovery]) {
      const result = await run(c.d, { ...opts, scope, createSession: async () => { creates++; } });
      assert.equal(result.code, 'invalid-scope', result.why);
    }
    fs.writeFileSync(config, JSON.stringify({ scopes: { [name]: scope } }));
    assert.throws(() => abruptRecoveryConfig(config), /scope name/);
  }
  assert.equal(creates, 0);
  assert.deepEqual(readAbruptRecoveryState(c.state), { scopes: {} });
});

const authorityPath = (state) => path.join(abruptRecoveryStateFile(state), 'authority');
const ledgerPath = (state) => path.join(state, 'recovery.sqlite');

test('a failed parent directory sync prevents creation in a new recovery location', async (t) => {
  const c = await candidateCase(t);
  const parent = fs.statSync(c.home);
  const { fsyncSync } = fs;
  t.mock.method(fs, 'fsyncSync', (fd) => {
    const info = fs.fstatSync(fd);
    if (info.dev === parent.dev && info.ino === parent.ino) throw new Error('parent sync failed');
    fsyncSync(fd);
  });
  let creates = 0;
  const opts = {
    ...candidateOptions(c), stateDir: path.join(c.home, 'new', 'state'),
    publicKeyPem: loadRecoveryPublicKey(c.state).publicKeyPem,
    createSession: async () => { creates++; },
  };
  const result = await applyAbruptRecovery(c.d, opts);
  assert.equal(result.code, 'delivery-state-unavailable', result.why);
  assert.match(result.why, /parent sync failed/);
  const retry = await applyAbruptRecovery(c.d, opts);
  assert.equal(retry.code, 'delivery-state-unavailable', retry.why);
  assert.equal(creates, 0);
});

test('retrying a fresh writer check cannot bypass a failed sync while creating the identity', async (t) => {
  const c = await candidateCase(t);
  const parent = fs.statSync(c.home);
  const { fsyncSync } = fs;
  t.mock.method(fs, 'fsyncSync', (fd) => {
    const info = fs.fstatSync(fd);
    if (info.dev === parent.dev && info.ino === parent.ino) throw new Error('identity parent sync failed');
    fsyncSync(fd);
  });
  let creates = 0;
  const opts = {
    ...candidateOptions(c), receipt: undefined, stateDir: path.join(c.home, 'new', 'state'),
    writer: { pid: 55100, processGroup: 55100, processStartedAt: new Date(NOW - 120_000).toISOString(), host: LOCAL_HOST, exitSignal: 'SIGKILL' },
    listProcesses: async () => [], openBy: async () => [],
    createSession: async () => { creates++; },
  };
  await assert.rejects(applyAbruptRecovery(c.d, opts), /identity parent sync failed/);
  await assert.rejects(applyAbruptRecovery(c.d, opts), /identity parent sync failed/);
  assert.equal(creates, 0);
});

for (const [fault, sql] of [
  ['truncated authority', "UPDATE authority SET id = id || char(0) || 'extra'"],
  ['misfiled debit', "UPDATE attempts SET card = 'different/card'"],
  ['false cancellation', "UPDATE attempts SET record = json_set(record, '$.outcome', 'not-attempted')"],
]) {
  test(`a ${fault} cannot restore a spent attempt`, async (t) => {
    const c = await candidateCase(t);
    let creates = 0;
    const opts = { ...candidateOptions(c), createSession: async () => { creates++; return { ok: false }; } };
    assert.equal((await applyAbruptRecovery(c.d, opts)).code, 'spawn-failed');
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    const db = new DatabaseSync(ledgerPath(c.state));
    try { db.exec(sql); } finally { db.close(); }
    const result = await applyAbruptRecovery(c.d, opts);
    assert.equal(result.code, 'delivery-state-unavailable', result.why);
    assert.equal(creates, 1);
  });
}

for (const [outcome, field] of [
  ['recovered', 'predecessorId'], ['uncertain', 'predecessorId'],
  ['recovered', 'successorId'], ['uncertain', 'successorId'],
]) {
  test(`an incomplete ${outcome} candidate ${field} refuses rather than authorizing another worker`, async (t) => {
    const c = await candidateCase(t);
    const opts = candidateOptions(c, 3);
    const first = await applyAbruptRecovery(c.d, { ...opts, createSession: async () => outcome === 'recovered'
      ? { ok: true, session_id: SESSION_C }
      : { ok: false, created: true, session_id: SESSION_C, delivery_state: 'unknown', error: 'kickoff unconfirmed' } });
    assert.equal(first.code, outcome === 'recovered' ? 'recovered' : 'delivery-uncertain', first.why);
    for (const name of ['lineage', 'successions']) {
      const file = path.join(c.state, `${name}.json`);
      if (fs.existsSync(file)) fs.unlinkSync(file);
    }
    let creates = 0;
    const retryOpts = { ...opts, listed: [row(SESSION_C)],
      createSession: async () => { creates++; return { ok: true, session_id: SESSION_D }; } };
    const control = await planAbruptRecovery(c.d, retryOpts);
    assert.equal(control.code, outcome === 'recovered' ? 'already-recovered' : 'delivery-uncertain', control.why);
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    const db = new DatabaseSync(ledgerPath(c.state));
    try { db.prepare("UPDATE attempts SET record = json_remove(record, ?)").run(`$.${field}`); }
    finally { db.close(); }
    const bytes = fs.readFileSync(ledgerPath(c.state));
    for (const run of [applyAbruptRecovery, planAbruptRecovery]) {
      const result = await run(c.d, retryOpts);
      assert.equal(creates, 0, result.why);
      assert.equal(result.code, 'delivery-state-unavailable', result.why);
      assert.deepEqual(fs.readFileSync(ledgerPath(c.state)), bytes);
    }
    assert.throws(() => readAbruptRecoveryState(c.state), /recovery attempt/);
  });
}

test('a changed delivery key or false cancellation cannot hide a send', async (t) => {
  const c = deliveryCase(t);
  let sends = 0;
  const opts = { ...c.opts, deliver: async () => { sends++; return { deliveryState: 'unknown' }; } };
  assert.equal((await applyAbruptRecovery(c.d, opts)).code, 'delivery-uncertain');
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(ledgerPath(c.state));
  try {
    db.exec("UPDATE attempts SET record = json_set(record, '$.outcome', 'not-attempted')");
    assert.throws(() => readAbruptRecoveryState(c.state), /recovery attempt/);
    db.exec("UPDATE attempts SET record = json_set(record, '$.outcome', 'uncertain'), deliveryKey = 'different'");
  } finally { db.close(); }
  const retry = await applyAbruptRecovery(c.d, opts);
  assert.equal(retry.code, 'delivery-state-unavailable', retry.why);
  assert.equal(sends, 1);
});

test('a plan refuses a closed WAL ledger without creating sidecar files', async (t) => {
  const c = await candidateCase(t);
  const opts = candidateOptions(c);
  const first = await applyAbruptRecovery(c.d, { ...opts, createSession: async () => ({ ok: false }) });
  assert.equal(first.code, 'spawn-failed');
  const file = ledgerPath(c.state);
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(file);
  try { assert.equal(db.prepare('PRAGMA journal_mode=WAL').get().journal_mode, 'wal'); }
  finally { db.close(); }
  const before = fs.readFileSync(file);
  const files = fs.readdirSync(c.state).sort();
  assert.equal(files.some((name) => /-(wal|shm)$/.test(name)), false);
  const result = await planAbruptRecovery(c.d, opts);
  assert.equal(result.code, 'delivery-state-unavailable', result.why);
  assert.throws(() => readAbruptRecoveryState(c.state), /journal mode|WAL/);
  assert.deepEqual(fs.readdirSync(c.state).sort(), files);
  assert.deepEqual(fs.readFileSync(file), before);
});

test('only apply rolls back a crashed ledger transaction, without losing the last debit', async (t) => {
  const c = await candidateCase(t);
  const opts = candidateOptions(c);
  const first = await applyAbruptRecovery(c.d, { ...opts, createSession: async () => ({ ok: false }) });
  assert.equal(first.code, 'spawn-failed');
  const file = ledgerPath(c.state);
  const aborted = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.argv[1]);
    db.exec("PRAGMA cache_size=1; BEGIN IMMEDIATE; UPDATE attempts SET record=json_set(record, '$.error', hex(zeroblob(65536)))");
    process.exit(75);
  `, file], { encoding: 'utf8' });
  assert.equal(aborted.status, 75, aborted.stderr);
  const journal = fs.readFileSync(`${file}-journal`);
  const plan = await planAbruptRecovery(c.d, opts);
  assert.equal(plan.code, 'delivery-state-unavailable', plan.why);
  assert.deepEqual(fs.readFileSync(`${file}-journal`), journal);
  let creates = 0;
  const retry = await applyAbruptRecovery(c.d, { ...opts, createSession: async () => { creates++; } });
  assert.equal(retry.code, 'budget-exhausted', retry.why);
  assert.equal(creates, 0);
  assert.equal(readAbruptRecoveryState(c.state).scopes.worker.attempts, 1);
  assert.equal(fs.existsSync(`${file}-journal`), false);
});

function exitDuringRecovery({ home, state, opts, key }, point) {
  // Interrupt the real writes in a disposable sender, never the test runner.
  const source = `
    import fs from 'node:fs';
    import { DatabaseSync } from 'node:sqlite';
    import { applyAbruptRecovery } from './src/index.mjs';
    import { testDeps } from './test/fake-sidebar.mjs';
    const { home, state, opts, host, marker, key, point } = JSON.parse(process.argv[1]);
    const { fsyncSync, openSync } = fs;
    let authority;
    fs.openSync = (file, ...args) => {
      if (file === marker && point === 'before-marker') process.exit(71);
      const fd = openSync(file, ...args);
      if (file === marker) authority = fd;
      return fd;
    };
    fs.fsyncSync = (fd) => {
      if (fd === authority && point === 'before-sync') process.exit(71);
      return fsyncSync(fd);
    };
    const exec = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function (sql) {
      const result = exec.call(this, sql);
      if (sql === 'COMMIT') {
        const row = this.prepare('SELECT delivery FROM attempts WHERE deliveryKey = ?').get(key);
        if (row && JSON.parse(row.delivery).outcome === point) process.exit(71);
      }
      return result;
    };
    const deliver = async () => {
      if (point !== 'failed') process.exit(73);
      return { deliveryState: 'not_sent', error: 'refused before dispatch' };
    };
    const d = { ...testDeps(home, { state }), now: Date.now, sql: async (q) => (q.includes('FROM sessions s') ? [${JSON.stringify(MAY_WRITE)}] : []), hostname: () => host };
    await applyAbruptRecovery(d, { ...opts, deliver });
  `;
  const input = { home, state, opts, host: LOCAL_HOST, marker: authorityPath(state), key, point };
  const sender = spawnSync(process.execPath, ['--input-type=module', '-e', source, JSON.stringify(input)], {
    cwd: path.join(import.meta.dirname, '..'), encoding: 'utf8', timeout: 60_000,
  });
  assert.equal(sender.status, 71, sender.error?.message ?? sender.stderr);
}

for (const point of ['before-marker', 'before-sync']) {
  test(`an interrupted recovery store refuses to restart (${point})`, async (t) => {
    const c = deliveryCase(t);
    exitDuringRecovery(c, point);
    const ledger = fs.readFileSync(ledgerPath(c.state));
    assert.equal(fs.existsSync(authorityPath(c.state)), point === 'before-sync');
    for (const run of [planAbruptRecovery, applyAbruptRecovery]) {
      const result = await run(c.d, { ...c.opts, deliver: async () => assert.fail('unsealed store sent') });
      assert.equal(result.code, 'delivery-state-unavailable', result.why);
    }
    assert.deepEqual(fs.readFileSync(ledgerPath(c.state)), ledger);
    assert.equal(fs.existsSync(authorityPath(c.state)), point === 'before-sync');
  });
}

for (const point of ['uncertain', 'failed']) {
  test(`recovery exit after committing ${point} leaves the debit and the matching retry decision together`, async (t) => {
    const fixture = deliveryCase(t);
    const { home, state, opts, key, d } = fixture;
    const other = { ...opts, scope: { ...opts.scope, card: CARD_2 } };
    buildDeskLeaseChain(other.scope.authorityRepo, { card: CARD_2, stateDir: state, nowMs: Date.now() });
    const held = await applyAbruptRecovery(d, { ...other, deliver: async () => ({ deliveryState: 'unknown' }) });
    assert.equal(held.code, 'delivery-uncertain');
    const [otherKey, otherEntry] = Object.entries(readAbruptRecoveryState(state).scopes.worker.deliveries)[0];
    exitDuringRecovery(fixture, point);
    writeSessionsDb(home, [{ id: SESSION_C, mode: 'autopilot', permissionMode: 'allow-all' }]);
    const before = fs.readFileSync(ledgerPath(state));
    const worker = readAbruptRecoveryState(state).scopes.worker;
    assert.equal(worker.attempts, 2);
    assert.equal(worker.deliveries[key].outcome, point);
    assert.equal(worker.deliveries[key].deliveryState, point === 'failed' ? 'not_sent' : 'unknown');

    const plan = runCli(['recover', 'plan', '--json', '--state', state, '--copilot-home', home,
      '--input', JSON.stringify({ ...opts, localHost: LOCAL_HOST })], { SHEPHERD_NO_SERVE: '1' });
    assert.equal(plan.status, 0, plan.stderr);
    const report = JSON.parse(plan.stdout);
    assert.equal(report.code, point === 'failed' ? 'admitted' : 'delivery-uncertain', report.why);
    assert.deepEqual(report.budget, { attempts: 1, maxAttempts: 3, remaining: 2 });
    assert.equal(`${report.card}|${report.leaseToken}|${report.selectedWorker.id}`, key);
    assert.deepEqual(fs.readFileSync(ledgerPath(state)), before);
    assert.equal(fs.existsSync(`${ledgerPath(state)}-wal`), false);
    assert.equal(fs.existsSync(`${ledgerPath(state)}-shm`), false);
    let sends = 0;
    const deliver = async () => { sends++; return { ok: true }; };
    const retry = await applyAbruptRecovery(d, { ...opts, deliver });
    assert.equal(retry.code, point === 'failed' ? 'recovered' : 'delivery-uncertain');
    assert.equal((await applyAbruptRecovery(d, { ...other, deliver })).code, 'delivery-uncertain');
    assert.equal(sends, point === 'failed' ? 1 : 0);
    const final = readAbruptRecoveryState(state).scopes.worker;
    assert.equal(final.attempts, 2 + sends);
    assert.deepEqual(final.deliveries[otherKey], otherEntry);
  });
}

test('recovery sender killed after dispatch cannot replay the continuation, even through another scope', async (t) => {
  const { home, state, d, opts, receipt } = deliveryCase(t);
  const receiptPath = path.join(home, 'original-receipt.json');
  fs.writeFileSync(receiptPath, JSON.stringify(receipt));
  let sender;
  const app = await startFakeApp(home, {
    reply: (m) => {
      if (m.type !== 'send_message') return null;
      sender.kill('SIGKILL');
      return [];
    },
  });
  t.after(() => app.close());
  const source = `
    import { deps, applyAbruptRecovery } from './src/index.mjs';
    const { home, state, opts, host } = JSON.parse(process.argv[1]);
    await applyAbruptRecovery({ ...deps({ copilotHome: home, state }), sql: async (q) => (q.includes('FROM sessions s') ? [${JSON.stringify(MAY_WRITE)}] : []), hostname: () => host }, opts);
  `;
  sender = spawn(process.execPath, ['--input-type=module', '-e', source, JSON.stringify({ home, state, opts: { ...opts, receipt: receiptPath }, host: LOCAL_HOST })], {
    cwd: path.join(import.meta.dirname, '..'),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { if (sender.exitCode === null && sender.signalCode === null) sender.kill('SIGKILL'); });
  let stderr = '';
  sender.stderr.on('data', (chunk) => { stderr += String(chunk); });
  const exited = await new Promise((resolve, reject) => {
    sender.on('error', reject);
    sender.on('close', (code, signal) => resolve({ code, signal }));
  });
  assert.equal(exited.signal, 'SIGKILL', stderr);
  assert.equal(app.received.filter((m) => m.type === 'send_message').length, 1);
  let retries = 0;
  const retryOpts = {
    ...opts,
    scope: { ...opts.scope, name: 'another-scope' },
    deliver: async () => { retries++; return { ok: true }; },
  };
  const retry = await applyAbruptRecovery(d, retryOpts);
  assert.equal(retry.code, 'delivery-uncertain', JSON.stringify(retry));
  assert.equal(retries, 0);

  const prompt = app.received.find((m) => m.type === 'send_message').prompt;
  writeHistory(home, SESSION_C, [{ type: 'user.message', data: { content: prompt }, at: Date.now() }]);
  assert.equal((await planAbruptRecovery(d, retryOpts)).code, 'already-delivered');
  assert.equal(readLineage(d)[SESSION_C], undefined);
  assert.equal(readSuccessions(d)[SESSION_C], undefined);
  const reconciled = await applyAbruptRecovery(d, retryOpts);
  assert.equal(reconciled.code, 'already-delivered', JSON.stringify(reconciled));
  assert.equal(reconciled.budget.attempts, 1);
  assert.equal(readAbruptRecoveryState(state).scopes.worker.records[0].receiptPath, receiptPath);
  assert.equal(readLineage(d)[SESSION_C]?.predecessor, SESSION_B);
  assert.equal(readSuccessions(d)[SESSION_C]?.predecessor, SESSION_B);
  assert.equal(retries, 0);
});

test('concurrent recovery scopes reserve one continuation before dispatch', async (t) => {
  const { d, opts } = deliveryCase(t);
  let release, entered;
  const blocked = new Promise((resolve) => { release = resolve; });
  const sending = new Promise((resolve) => { entered = resolve; });
  let sends = 0;
  const deliver = async () => {
    sends++;
    entered();
    if (sends === 1) await blocked;
    return { ok: true };
  };
  const first = applyAbruptRecovery(d, { ...opts, deliver });
  await sending;
  try {
    assert.equal(readAbruptRecoveryState(d.state).scopes.worker?.attempts, 1, 'reserve the recovery budget before dispatch');
    const second = await applyAbruptRecovery(d, { ...opts, scope: { ...opts.scope, name: 'another-scope' }, deliver });
    assert.equal(second.code, 'delivery-uncertain', JSON.stringify(second));
    assert.equal(sends, 1);
  } finally {
    release();
    await first;
  }
  const repeated = await applyAbruptRecovery(d, { ...opts, deliver });
  assert.equal(repeated.code, 'already-delivered');
  assert.equal(sends, 1);
});

test('recovery refuses old facts in the configured directory but the public reader still sees them', async (t) => {
  const c = await candidateCase(t);
  const state = path.join(c.home, 'other-state');
  fs.mkdirSync(state);
  let creates = 0;
  const opts = { ...candidateOptions(c), stateDir: state, createSession: async () => { creates++; } };
  const old = { scopes: { old: { attempts: 7, records: [], deliveries: { a: { outcome: 'delivered' }, b: { outcome: 'uncertain' } } } } };
  fs.writeFileSync(abruptRecoveryStateFile(state), JSON.stringify(old));
  for (const run of [planAbruptRecovery, applyAbruptRecovery]) {
    assert.equal((await run(c.d, opts)).code, 'delivery-state-unavailable');
    assert.deepEqual(readAbruptRecoveryState(state), old);
  }
  const journalOnly = path.join(c.home, 'journal-only');
  fs.mkdirSync(path.join(journalOnly, 'recovery-deliveries'), { recursive: true });
  assert.equal((await applyAbruptRecovery(c.d, { ...opts, stateDir: journalOnly })).code, 'delivery-state-unavailable');
  assert.equal(creates, 0);
  for (const dir of [c.state, state, journalOnly]) assert.equal(fs.existsSync(ledgerPath(dir)), false);
});

test('an interrupted legacy JSON replacement holds recovery before and after initialization', async (t) => {
  for (const initialized of [false, true]) {
    const c = await candidateCase(t);
    let creates = 0;
    const opts = { ...candidateOptions(c, 2), createSession: async () => { creates++; return { ok: false }; } };
    if (initialized) assert.equal((await applyAbruptRecovery(c.d, opts)).code, 'spawn-failed');
    const file = path.join(c.state, '.abrupt-recovery.json.12345.89abcdef.tmp');
    const staged = JSON.stringify({ scopes: { worker: { attempts: 1, records: [{ card: CARD_1, outcome: 'recovered' }] } } });
    fs.writeFileSync(file, staged);
    for (const run of [planAbruptRecovery, applyAbruptRecovery]) {
      const result = await run(c.d, opts);
      assert.equal(result.code, 'delivery-state-unavailable', result.why);
    }
    assert.equal(creates, initialized ? 1 : 0);
    assert.equal(fs.existsSync(ledgerPath(c.state)), initialized);
    assert.equal(fs.readFileSync(file, 'utf8'), staged);
  }
});

test('a legacy writer cannot replace the ledger, but its create before accounting makes mixed versions unsupported', async (t) => {
  const c = await candidateCase(t);
  const opts = candidateOptions(c);
  const current = recoveryCaller(t, c, opts, SESSION_C);
  assert.equal(await current.ready, 'read');
  assert.equal(await current.next('go'), 'create');
  // Replay the old protocol in a separate process: tolerant initial read,
  // fake creation, strict read for update, and a stale blind rename.
  const old = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    import { readJson } from './src/store.mjs';
    const file = process.argv[1];
    const snapshot = readJson(file, { scopes: {} });
    const creates = (snapshot.scopes.worker?.attempts ?? 0) < 1 ? 1 : 0;
    let refused = false, replaced = false;
    try { fs.readFileSync(file, 'utf8'); } catch (error) { refused = error.code === 'EISDIR'; }
    fs.writeFileSync(file + '.old', JSON.stringify(snapshot), { flag: 'wx' });
    try { fs.renameSync(file + '.old', file); replaced = true; } catch (error) {
      if (!['EISDIR', 'ENOTDIR', 'EPERM'].includes(error.code)) throw error;
    }
    console.log(JSON.stringify({ creates, refused, replaced }));
  `, abruptRecoveryStateFile(c.state)], { cwd: path.join(import.meta.dirname, '..'), encoding: 'utf8' });
  assert.equal(old.status, 0, old.stderr);
  assert.deepEqual(JSON.parse(old.stdout), { creates: 1, refused: true, replaced: false });
  assert.equal((await current.next('finish')).code, 'recovered');
  assert.equal((await planAbruptRecovery(c.d, opts)).code, 'budget-exhausted');
  assert.equal(readAbruptRecoveryState(c.state).scopes.worker.attempts, 1);
});

test('a missing card cannot use a scope as a fallback budget', async (t) => {
  const c = await candidateCase(t);
  const { provenance, card, ...payload } = c.receipt;
  const opts = candidateOptions({ ...c, receipt: signTestReceipt(c.state, payload) });
  const r = await applyAbruptRecovery(c.d, { ...opts, createSession: async () => assert.fail('created without a card') });
  assert.equal(r.code, 'invalid-card');
  assert.equal(fs.existsSync(ledgerPath(c.state)), false);
});

test('a stop before any candidate request spends nothing and cannot start a session', async (t) => {
  const c = await candidateCase(t);
  let sends = 0;
  const exchange = async (frames, { beforeSend }) => {
    appendHistory(c.d, SESSION_B, PERSON_STOP);
    if (await beforeSend()) sends += frames.length;
    return [];
  };
  exchange.supportsBeforeSend = true;
  const result = await applyAbruptRecovery({ ...c.d, exchange }, candidateOptions(c));
  assert.equal(result.code, 'explicit-stop', result.why);
  assert.equal(result.budget.attempts, 0);
  assert.equal(sends, 0);
  assert.deepEqual(readAbruptRecoveryState(c.state), { scopes: {} });
});

for (const fault of ['missing marker', 'damaged marker', 'missing ledger', 'damaged ledger', 'legacy journal']) {
  test(`recovery refuses to reopen a store with a ${fault}`, async (t) => {
    const c = await candidateCase(t);
    let creates = 0;
    const opts = { ...candidateOptions(c, 2), createSession: async () => { creates++; return { ok: false }; } };
    assert.equal((await applyAbruptRecovery(c.d, opts)).code, 'spawn-failed');
    const file = fault.endsWith('marker') ? authorityPath(c.state) : ledgerPath(c.state);
    if (fault.startsWith('missing')) fs.renameSync(file, `${file}.saved`);
    else if (fault.startsWith('damaged')) fs.writeFileSync(file, 'incomplete');
    else fs.mkdirSync(path.join(c.state, 'recovery-deliveries'));
    for (const run of [planAbruptRecovery, applyAbruptRecovery]) {
      assert.equal((await run(c.d, opts)).code, 'delivery-state-unavailable');
    }
    assert.equal(creates, 1);
    if (fault.startsWith('missing')) assert.equal(fs.existsSync(file), false);
    if (fault.startsWith('damaged')) assert.equal(fs.readFileSync(file, 'utf8'), 'incomplete');
  });
}

test('another recovery probe cannot reconcile an uncertain delivery', async (t) => {
  const { home, state, d, opts, key } = deliveryCase(t);
  let sends = 0;
  const deliver = async () => { sends++; return { deliveryState: 'unknown' }; };
  const first = await applyAbruptRecovery(d, { ...opts, deliver });
  assert.equal(first.code, 'delivery-uncertain', JSON.stringify(first));
  const entry = readAbruptRecoveryState(state).scopes.worker.deliveries[key];
  const crossedProbe = `shepherd-recovery:${CARD_2}:${entry.leaseToken.slice(0, 12)}:${entry.selectedWorkerId.slice(0, 8)}`;
  assert.notEqual(crossedProbe, entry.probe);
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(ledgerPath(state));
  try {
    db.prepare('UPDATE attempts SET delivery = ? WHERE deliveryKey = ?').run(JSON.stringify({ ...entry, probe: crossedProbe }), key);
  } finally { db.close(); }
  writeHistory(home, SESSION_C, [{
    type: 'user.message', data: { content: `A different continuation: ${crossedProbe}` }, at: entry.sentAtMs + 1000,
  }]);
  const before = fs.readFileSync(ledgerPath(state));
  const retry = await applyAbruptRecovery(d, { ...opts, deliver });
  assert.equal(retry.code, 'delivery-state-unavailable', JSON.stringify(retry));
  assert.equal(sends, 1, 'crossed evidence must neither confirm delivery nor authorize replay');
  assert.deepEqual(fs.readFileSync(ledgerPath(state)), before);
});

test('fake-app delivery: uncertain delivery holds without duplicate sends until observed in C history, confirmed delivery is idempotent, and definite refusal returns delivery-failed (0 create_session, 0 set_session_mode)', async (t) => {
  const home = mkTmp(t, 'shepherd-delivery-');
  const state = path.join(home, 'state');
  const repoDir = path.join(home, 'authority.git');
  const now = Date.now();
  const { file: cpFile } = makeCompleteCheckpoint(home, SESSION_B);
  const effects = [
    { key: 'op-1', destination: DEST_REPO, fencing: 'fenced', state: 'applied', ref: 'refs/heads/work:abc111' },
    { key: 'op-2', destination: DEST_REPO, fencing: 'fenced', state: 'absent' },
  ];
  const chain = buildDeskLeaseChain(repoDir, { stateDir: state, effects, nowMs: now });

  const workspaces = [
    { id: 'w-b', name: 'Worker (2)', branch: 'main', workspaceType: 'branch', projectId: 'proj-1', session: { sessionId: SESSION_B, isRunning: false, wasInterrupted: true, updatedAt: new Date(now - 30_000).toISOString(), executionLocation: 'local' } },
    { id: 'w-c', name: 'Worker (3)', branch: 'main', workspaceType: 'branch', projectId: 'proj-1', session: { sessionId: SESSION_C, isRunning: false, updatedAt: new Date(now - 5_000).toISOString(), executionLocation: 'local' } },
  ];
  writeSessionsDb(home, [
    { id: SESSION_B, name: 'Worker (2)', workspaceId: 'w-b', mode: 'autopilot', permissionMode: 'allow-all' },
    { id: SESSION_C, name: 'Worker (3)', workspaceId: 'w-c', mode: 'autopilot', permissionMode: 'allow-all' },
  ]);

  let mode = 'unknown';
  const sendPrompts = [];
  const baseReply = copilotReplies({ workspaces, projects: [{ id: 'proj-1', name: 'Project' }] });
  const app = await startFakeApp(home, {
    reply: (m) => {
      if (m.type === 'send_message') {
        sendPrompts.push(m);
        if (mode === 'unknown') return [{ type: 'session_message_delivery_unknown', request_id: m.request_id, session_id: m.session_id, message: 'socket closed mid-dispatch' }];
        if (mode === 'refuse') return [{ type: 'error', request_id: m.request_id, message: 'session rejected before dispatch' }];
        return [{ type: 'session_message_sent', request_id: m.request_id, session_id: m.session_id, message_id: `m-${sendPrompts.length}` }];
      }
      return baseReply(m);
    },
  });
  t.after(() => app.close());

  const d = {
    ...testDeps(home, { state, now }),
    exchange: (msgs, opts) => import('../src/socket.mjs').then((s) => s.exchange(home, msgs, opts)),
    hostname: () => LOCAL_HOST,
    now: () => Date.now(),
  };

  // Phase 1: Uncertain delivery (`session_message_delivery_unknown`) -> holds (`delivery-uncertain`) and persists state.
  const firstUncertain = await applyAbruptRecovery(d, {
    scope: { name: 'armed-worker', armed: true, maxAttempts: 3, card: CARD_1, authorityRepo: repoDir },
    sessionId: SESSION_B,
    checkpoint: cpFile,
    stateDir: state,
  });
  assert.equal(firstUncertain.ok, false);
  assert.equal(firstUncertain.admitted, true);
  assert.equal(firstUncertain.applied, false);
  assert.equal(firstUncertain.decision, 'held');
  assert.equal(firstUncertain.code, 'delivery-uncertain');
  assert.equal(firstUncertain.deliveryState, 'unknown');
  assert.equal(firstUncertain.budget.attempts, 1);
  assert.equal(sendPrompts.length, 1);

  // Phase 2: Immediate repeat plan AND apply STILL hold with `delivery-uncertain` and 0 duplicate sends!
  const planStillUncertain = await planAbruptRecovery(d, {
    scope: { name: 'armed-worker', armed: true, maxAttempts: 3, card: CARD_1, authorityRepo: repoDir },
    sessionId: SESSION_B,
    checkpoint: cpFile,
    stateDir: state,
  });
  assert.equal(planStillUncertain.ok, false);
  assert.equal(planStillUncertain.code, 'delivery-uncertain');
  assert.equal(planStillUncertain.deliveryState, 'unknown');

  const repeatUncertain = await applyAbruptRecovery(d, {
    scope: { name: 'armed-worker', armed: true, maxAttempts: 3, card: CARD_1, authorityRepo: repoDir },
    sessionId: SESSION_B,
    checkpoint: cpFile,
    stateDir: state,
  });
  assert.equal(repeatUncertain.ok, false);
  assert.equal(repeatUncertain.decision, 'held');
  assert.equal(repeatUncertain.code, 'delivery-uncertain');
  assert.equal(repeatUncertain.deliveryState, 'unknown');
  assert.equal(sendPrompts.length, 1, '0 duplicate sends while delivery remains uncertain');

  // Phase 3: Message appears in C's local events.jsonl -> reconciles cleanly to `already-delivered` with 0 duplicate sends!
  writeHistory(home, SESSION_C, [
    { type: 'session.start', data: { sessionId: SESSION_C }, at: now - 5000 },
    { type: 'user.message', data: { content: sendPrompts[0].prompt }, at: Date.now() },
  ], Date.now());
  const reconciled = await applyAbruptRecovery(d, {
    scope: { name: 'armed-worker', armed: true, maxAttempts: 3, card: CARD_1, authorityRepo: repoDir },
    sessionId: SESSION_B,
    checkpoint: cpFile,
    stateDir: state,
  });
  assert.equal(reconciled.ok, true);
  assert.equal(reconciled.alreadyRecovered, true);
  assert.equal(reconciled.decision, 'already-delivered');
  assert.equal(reconciled.code, 'already-delivered');
  assert.equal(reconciled.deliveryState, 'accepted');
  assert.equal(sendPrompts.length, 1, '0 duplicate sends upon reconciliation');

  // Phase 4: Normal confirmed delivery on a fresh state, then repeat apply returns idempotent `already-delivered` (0 duplicate sends).
  const state2 = path.join(home, 'state-confirmed');
  const repo2 = path.join(home, 'authority-2.git');
  buildDeskLeaseChain(repo2, { stateDir: state2, effects, nowMs: Date.now() });
  const d2 = { ...d, state: state2 };
  mode = 'accept';
  const confirmed = await applyAbruptRecovery(d2, {
    scope: { name: 'armed-worker', armed: true, maxAttempts: 1, card: CARD_1, authorityRepo: repo2 },
    sessionId: SESSION_B,
    checkpoint: cpFile,
    stateDir: state2,
  });
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.applied, true);
  assert.equal(confirmed.decision, 'recovered');
  assert.equal(confirmed.deliveryState, 'accepted');
  assert.equal(sendPrompts.length, 2);

  const idempotent = await applyAbruptRecovery(d2, {
    scope: { name: 'armed-worker', armed: true, maxAttempts: 1, card: CARD_1, authorityRepo: repo2 },
    sessionId: SESSION_B,
    checkpoint: cpFile,
    stateDir: state2,
  });
  assert.equal(idempotent.ok, true);
  assert.equal(idempotent.alreadyRecovered, true);
  assert.equal(idempotent.decision, 'already-delivered');
  assert.equal(idempotent.code, 'already-delivered');
  assert.equal(idempotent.deliveryState, 'accepted');
  assert.equal(sendPrompts.length, 2, '0 duplicate sends on repeat apply');

  // Phase 5: Definite pre-dispatch refusal (`error`) returns `delivery-failed` with `deliveryState: 'not_sent'`.
  const state3 = path.join(home, 'state-refused');
  const repo3 = path.join(home, 'authority-3.git');
  buildDeskLeaseChain(repo3, { stateDir: state3, effects, nowMs: Date.now() });
  const d3 = { ...d, state: state3 };
  mode = 'refuse';
  const refused = await applyAbruptRecovery(d3, {
    scope: { name: 'armed-worker', armed: true, maxAttempts: 2, card: CARD_1, authorityRepo: repo3 },
    sessionId: SESSION_B,
    checkpoint: cpFile,
    stateDir: state3,
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.decision, 'held');
  assert.equal(refused.code, 'delivery-failed');
  assert.equal(refused.deliveryState, 'not_sent');
  assert.equal(refused.budget.attempts, 1);
  mode = 'accept';
  const retryRefused = await applyAbruptRecovery(d3, {
    scope: { name: 'armed-worker', armed: true, maxAttempts: 2, card: CARD_1, authorityRepo: repo3 },
    sessionId: SESSION_B, checkpoint: cpFile, stateDir: state3,
  });
  assert.equal(retryRefused.code, 'recovered', JSON.stringify(retryRefused));
  assert.equal(retryRefused.budget.attempts, 2);

  // Phase 6: Silent timeout (no reply before sendWaitMs) ALSO holds as `delivery-uncertain` without duplicate sends!
  const state4 = path.join(home, 'state-timeout');
  const repo4 = path.join(home, 'authority-4.git');
  buildDeskLeaseChain(repo4, { stateDir: state4, effects, nowMs: Date.now() });
  const silentHome = path.join(home, 'silent-home');
  writeSessionsDb(silentHome, [{ id: SESSION_C, name: 'Worker (3)', workspaceId: 'w-c', mode: 'autopilot', permissionMode: 'allow-all' }]);
  lostMidTurn(silentHome, SESSION_B, Date.now());
  const silentSent = [];
  const silentApp = await startFakeApp(silentHome, {
    silent: [SESSION_C],
    reply: (m) => {
      if (m.type === 'send_message') { silentSent.push(m); return null; }
      return baseReply(m);
    },
  });
  t.after(() => silentApp.close());
  const dSilent = {
    ...testDeps(silentHome, { state: state4, now: Date.now() }),
    exchange: (msgs, opts) => import('../src/socket.mjs').then((s) => s.exchange(silentHome, msgs, opts)),
    hostname: () => LOCAL_HOST,
    now: () => Date.now(),
  };
  const timedOut = await applyAbruptRecovery(dSilent, {
    scope: { name: 'armed-worker', armed: true, maxAttempts: 3, card: CARD_1, authorityRepo: repo4 },
    sessionId: SESSION_B,
    checkpoint: cpFile,
    sendWaitMs: 120,
    stateDir: state4,
  });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.decision, 'held');
  assert.equal(timedOut.code, 'delivery-uncertain');
  assert.equal(timedOut.deliveryState, 'unknown');
  assert.equal(silentSent.length, 1);
  const timedOutRepeat = await applyAbruptRecovery(dSilent, {
    scope: { name: 'armed-worker', armed: true, maxAttempts: 3, card: CARD_1, authorityRepo: repo4 },
    sessionId: SESSION_B,
    checkpoint: cpFile,
    sendWaitMs: 120,
    stateDir: state4,
  });
  assert.equal(timedOutRepeat.code, 'delivery-uncertain');
  assert.equal(silentSent.length, 1, '0 duplicate sends after silent timeout');

  // Verify fake-app received ZERO create_session and ZERO set_session_mode frames across the entire test!
  assert.equal(app.received.filter((m) => m.type === 'create_session').length, 0);
  assert.equal(app.received.filter((m) => m.type === 'set_session_mode').length, 0);
  assert.equal(silentApp.received.filter((m) => m.type === 'create_session').length, 0);
  assert.equal(silentApp.received.filter((m) => m.type === 'set_session_mode').length, 0);
  assert.ok(chain.leaseToken);
});

// ---------------------------------------------------------------------------
// 5. Real disposable OS worker + surviving descendant process proof
// ---------------------------------------------------------------------------

test('real OS process proof: live writer and surviving PGID descendant hold with hostRelease="incomplete", then transition to "released" once all descendants exit and deliver to Desk winner C', async (t) => {
  const root = mkTmp(t, 'shepherd-real-os-');
  const state = path.join(root, 'state');
  const repoDir = path.join(root, 'authority.git');
  const childPidFile = path.join(root, 'child.pid');
  const { file: cpFile } = makeCompleteCheckpoint(root, SESSION_B);

  writeHistory(root, SESSION_B, [
    { type: 'session.start', data: { sessionId: SESSION_B }, at: NOW - 30_000 },
    { type: 'user.message', data: { content: `Succeeds: ${SESSION_A}\n\nExecute assignment.` }, at: NOW - 20_000 },
    { type: 'assistant.turn_start', data: {}, at: NOW - 10_000 },
  ], NOW);

  const workerScript = `
    const fs = require('node:fs');
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    fs.writeFileSync(${JSON.stringify(childPidFile)}, String(child.pid));
    setInterval(() => {}, 1000);
  `;
  const worker = spawn(process.execPath, ['-e', workerScript], { detached: true, stdio: 'ignore' });
  const workerPid = worker.pid;
  let childPid = null;

  t.after(() => {
    if (childPid) killSafe(childPid, 'SIGKILL');
    killSafe(-workerPid, 'SIGKILL');
    killSafe(workerPid, 'SIGKILL');
  });

  childPid = Number(await waitForFile(childPidFile));
  assert.ok(Number.isInteger(childPid) && childPid > 1);

  const writer = await captureWriterIdentity(workerPid, { sessionId: SESSION_B });
  assert.ok(writer, 'captured real OS identity of live disposable worker');
  assert.equal(writer.pid, workerPid);
  assert.equal(writer.processGroup, workerPid);
  assert.match(writer.processStartedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/);

  const d = { ...testDeps(root, { state, now: Date.now() }), hostname: () => writer.host, now: () => Date.now() };
  const liveWorkerC = row(SESSION_C, { name: 'Worker (3)', mode: 'autopilot', permissionMode: 'allow-all' });

  // Phase A: Both worker B and child D are alive -> hostRelease: "incomplete", loss: "alive", reasonCode: "writer-alive".
  const liveCheck = await inspectHostRelease(d, {
    sessionId: SESSION_B,
    kind: 'abrupt',
    writer,
    card: CARD_1,
    leaseToken: LEASE_SHA_1,
    stateDir: state,
  });
  assert.equal(liveCheck.hostRelease, 'incomplete');
  assert.equal(liveCheck.loss, 'alive');
  assert.equal(liveCheck.reasonCode, 'writer-alive');
  assert.equal(liveCheck.descendantsChecked, true);
  assert.equal(liveCheck.descendantsGone, false);
  assert.ok(liveCheck.livePids.includes(workerPid));
  assert.ok(liveCheck.livePids.includes(childPid));
  assert.ok(liveCheck.receiptPath && fs.existsSync(liveCheck.receiptPath));

  let sends = 0;
  const liveHold = await applyAbruptRecovery(d, {
    scope: { name: 'armed-worker', armed: true, maxAttempts: 2, card: CARD_1, authorityRepo: repoDir },
    sessionId: SESSION_B,
    writer,
    checkpoint: cpFile,
    listed: [liveWorkerC],
    stateDir: state,
    deliver: async () => { sends += 1; return { ok: true, deliveryState: 'accepted' }; },
  });
  assert.equal(liveHold.ok, false);
  assert.equal(liveHold.decision, 'held');
  assert.equal(liveHold.code, 'writer-alive');
  assert.equal(liveHold.hostRelease, 'incomplete');
  assert.equal(sends, 0);

  // Phase B: SIGKILL ONLY worker B while child D survives in B's PGID.
  const workerExited = new Promise((resolve) => worker.once('exit', resolve));
  killSafe(workerPid, 'SIGKILL');
  await workerExited;
  await waitUntilProcessGone(workerPid);

  const survivorCheck = await inspectHostRelease(d, {
    sessionId: SESSION_B,
    kind: 'abrupt',
    writer: { ...writer, exitSignal: 'SIGKILL' },
    card: CARD_1,
    leaseToken: LEASE_SHA_1,
    stateDir: state,
  });
  assert.equal(survivorCheck.hostRelease, 'incomplete', 'surviving descendant keeps hostRelease incomplete');
  assert.equal(survivorCheck.loss, 'alive');
  assert.equal(survivorCheck.reasonCode, 'live-descendant');
  assert.equal(survivorCheck.descendantsChecked, true);
  assert.equal(survivorCheck.descendantsGone, false);
  assert.deepEqual(survivorCheck.livePids, [childPid]);

  const survivorHold = await applyAbruptRecovery(d, {
    scope: { name: 'armed-worker', armed: true, maxAttempts: 2, card: CARD_1, authorityRepo: repoDir },
    sessionId: SESSION_B,
    writer: { ...writer, exitSignal: 'SIGKILL' },
    checkpoint: cpFile,
    listed: [liveWorkerC],
    stateDir: state,
    deliver: async () => { sends += 1; return { ok: true, deliveryState: 'accepted' }; },
  });
  assert.equal(survivorHold.ok, false);
  assert.equal(survivorHold.decision, 'held');
  assert.equal(survivorHold.code, 'live-descendant');
  assert.equal(survivorHold.hostRelease, 'incomplete');
  assert.equal(sends, 0);

  // Phase C: Kill surviving child D, issue real host-release receipt for B's Git lease commit T_B, finalize Desk's Git ref to C, and deliver once!
  killSafe(childPid, 'SIGKILL');
  await waitUntilProcessGone(childPid);

  initBareAuthorityRepo(repoDir);
  const t0 = new Date(Date.now() - 60_000).toISOString();
  const oidB = commitLeaseClaim(repoDir, { card: CARD_1, claim: { card: CARD_1, owner: SESSION_B, host: writer.host, claimedAt: t0, revision: 1 } });

  const released = await inspectHostRelease(d, {
    sessionId: SESSION_B,
    kind: 'abrupt',
    writer: { ...writer, exitSignal: 'SIGKILL' },
    card: CARD_1,
    leaseToken: oidB,
    stateDir: state,
  });
  assert.equal(released.schemaVersion, 1);
  assert.equal(released.kind, 'abrupt');
  assert.equal(released.sessionId, SESSION_B);
  assert.equal(released.host, writer.host);
  assert.equal(released.pid, workerPid);
  assert.equal(released.processGroup, workerPid);
  assert.equal(released.descendantsChecked, true);
  assert.equal(released.descendantsGone, true);
  assert.deepEqual(released.livePids, []);
  assert.equal(released.hostRelease, 'released');
  assert.equal(released.loss, 'verified');
  assert.equal(released.reasonCode, 'host-released');
  assert.equal(released.card, CARD_1);
  assert.equal(released.leaseToken, oidB);
  assert.equal(released.provenance?.scheme, PROVENANCE_SCHEME);
  assert.ok(released.receiptPath && fs.existsSync(released.receiptPath));

  const verified = verifyHostReleaseReceipt(released.receiptPath, {
    stateDir: state,
    expectedSessionId: SESSION_B,
    expectedHost: writer.host,
    expectedCard: CARD_1,
    expectedLeaseToken: oidB,
    requireAdmissible: true,
  });
  assert.equal(verified.ok, true);
  assert.equal(verified.valid, true);

  const tFreeze = new Date(Date.now()).toISOString();
  const oidFreeze = commitLeaseClaim(repoDir, {
    card: CARD_1, parent: oidB,
    claim: { card: CARD_1, owner: SESSION_B, host: writer.host, claimedAt: t0, revision: 2, recovery: { kind: 'abrupt', fromOwner: SESSION_B, fromHost: writer.host, fromToken: oidB, targetOwner: SESSION_C, targetHost: writer.host, initiatedAt: tFreeze, receipt: released.receipt } },
  });
  const tFinal = new Date(Date.now()).toISOString();
  const oidC = commitLeaseClaim(repoDir, {
    card: CARD_1, parent: oidFreeze,
    claim: { card: CARD_1, owner: SESSION_C, host: writer.host, claimedAt: tFinal, revision: 3, recoveredFrom: { kind: 'abrupt', fromOwner: SESSION_B, fromHost: writer.host, fromToken: oidB, recoveryToken: oidFreeze, initiatedAt: tFreeze, recoveredAt: tFinal, hostRelease: 'released', loss: 'verified', receipt: released.receipt, effects: [], reconciledEffects: [], fencingCoverage: buildFencingCoverageFor([]) } },
  });

  const recovered = await applyAbruptRecovery(d, {
    scope: { name: 'armed-worker', armed: true, maxAttempts: 2, card: CARD_1, authorityRepo: repoDir },
    sessionId: SESSION_B,
    receipt: released.receiptPath,
    checkpoint: cpFile,
    stateDir: state,
    listed: [row(SESSION_B, { name: 'Worker (2)', state: 'stuck', isRunning: false }), liveWorkerC],
    deliver: async () => { sends += 1; return { ok: true, deliveryState: 'accepted' }; },
  });
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(recovered.admitted, true);
  assert.equal(recovered.decision, 'recovered');
  assert.equal(recovered.successor_id, SESSION_C);
  assert.equal(recovered.leaseToken, oidC);
  assert.equal(recovered.writeAuthorized, true);
  assert.equal(sends, 1);
});

// ---------------------------------------------------------------------------
// 6. Real OS detached grandchild (new PGID) + inuse.<pid>.lock + open-handle holds
// ---------------------------------------------------------------------------

test('real OS proof: detached grandchild in its own PGID, live inuse.<pid>.lock, and open file handles all hold as incomplete', async (t) => {
  const root = mkTmp(t, 'shepherd-detached-');
  const state = path.join(root, 'state');
  const marker = `shepherd-proof-marker-${crypto.randomUUID().slice(0, 8)}`;
  const grandchildPidFile = path.join(root, 'grandchild.pid');

  const script = `
    const fs = require('node:fs');
    const { spawn } = require('node:child_process');
    const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', ${JSON.stringify(marker)}], { detached: true, stdio: 'ignore' });
    g.unref();
    fs.writeFileSync(${JSON.stringify(grandchildPidFile)}, String(g.pid));
    setInterval(() => {}, 1000);
  `;
  const worker = spawn(process.execPath, ['-e', script], { detached: true, stdio: 'ignore' });
  let grandchildPid = null;
  t.after(() => {
    if (grandchildPid) killSafe(grandchildPid, 'SIGKILL');
    killSafe(-worker.pid, 'SIGKILL');
    killSafe(worker.pid, 'SIGKILL');
  });

  grandchildPid = Number(await waitForFile(grandchildPidFile));
  const writer = await captureWriterIdentity(worker.pid, { sessionId: SESSION_B, marker });
  const grandchildIdentity = await captureWriterIdentity(grandchildPid);
  assert.notEqual(grandchildIdentity.processGroup, writer.processGroup, 'grandchild runs in its own detached PGID');

  const exited = new Promise((r) => worker.once('exit', r));
  killSafe(worker.pid, 'SIGKILL');
  await exited;
  await waitUntilProcessGone(worker.pid);

  const d = { ...testDeps(root, { state, now: Date.now() }), hostname: () => writer.host, now: () => Date.now() };

  const byMarker = await inspectHostRelease(d, {
    sessionId: SESSION_B,
    writer: { ...writer, exitSignal: 'SIGKILL' },
    stateDir: state,
  });
  assert.equal(byMarker.hostRelease, 'incomplete');
  assert.equal(byMarker.reasonCode, 'live-descendant');
  assert.ok(byMarker.livePids.includes(grandchildPid));

  const byDesc = await inspectHostRelease(d, {
    sessionId: SESSION_B,
    writer: { pid: writer.pid, processGroup: writer.processGroup, processStartedAt: writer.processStartedAt, exitSignal: 'SIGKILL', descendants: [grandchildIdentity] },
    stateDir: state,
  });
  assert.equal(byDesc.hostRelease, 'incomplete');
  assert.equal(byDesc.reasonCode, 'live-descendant');
  assert.ok(byDesc.livePids.includes(grandchildPid));

  const sessDir = path.join(root, 'session-state', SESSION_B);
  fs.mkdirSync(sessDir, { recursive: true });
  fs.writeFileSync(path.join(sessDir, `inuse.${grandchildPid}.lock`), '');
  const byLock = await inspectHostRelease(d, {
    sessionId: SESSION_B,
    writer: { pid: writer.pid, processGroup: writer.processGroup, processStartedAt: writer.processStartedAt, exitSignal: 'SIGKILL' },
    stateDir: state,
  });
  assert.equal(byLock.hostRelease, 'incomplete');
  assert.equal(byLock.reasonCode, 'lock-held');
  assert.ok(byLock.livePids.includes(grandchildPid));
  fs.unlinkSync(path.join(sessDir, `inuse.${grandchildPid}.lock`));

  writeHistory(root, SESSION_B, [{ type: 'assistant.turn_start', data: {}, at: Date.now() - 1000 }], Date.now());
  const byHandle = await inspectHostRelease(d, {
    sessionId: SESSION_B,
    writer: { pid: writer.pid, processGroup: writer.processGroup, processStartedAt: writer.processStartedAt, exitSignal: 'SIGKILL' },
    openBy: async () => [String(grandchildPid)],
    stateDir: state,
  });
  assert.equal(byHandle.hostRelease, 'incomplete');
  assert.equal(byHandle.reasonCode, 'open-handle');
  assert.ok(byHandle.livePids.includes(grandchildPid));

  const byHandleErr = await inspectHostRelease(d, {
    sessionId: SESSION_B,
    writer: { pid: writer.pid, processGroup: writer.processGroup, processStartedAt: writer.processStartedAt, exitSignal: 'SIGKILL' },
    openBy: async () => { throw new Error('lsof denied'); },
    stateDir: state,
  });
  assert.equal(byHandleErr.hostRelease, 'unknown');
  assert.equal(byHandleErr.reasonCode, 'host-unverified');

  killSafe(grandchildPid, 'SIGKILL');
  await waitUntilProcessGone(grandchildPid);
  const clear = await inspectHostRelease(d, {
    sessionId: SESSION_B,
    writer: { ...writer, exitSignal: 'SIGKILL', descendants: [grandchildIdentity] },
    stateDir: state,
  });
  assert.equal(clear.hostRelease, 'released');
  assert.equal(clear.loss, 'verified');
  assert.deepEqual(clear.livePids, []);
});

// ---------------------------------------------------------------------------
// 7. End-to-end planned A -> B followed by abrupt B loss -> Desk-selected live C (fake-app + real killed OS worker + #1004 wake cutover)
// ---------------------------------------------------------------------------

test('end-to-end planned A -> B followed by abrupt B loss -> Desk-selected live C receives verified continuation and preserved outstanding event once via #1004 cutover', async (t) => {
  const home = mkTmp(t, 'shepherd-e2e-');
  const state = path.join(home, 'state');
  const repoDir = path.join(home, 'authority.git');
  const cpDir = path.join(home, 'durable');
  fs.mkdirSync(cpDir, { recursive: true });
  const now = Date.now();

  sessionHistory(home, SESSION_A, 'Start multi-step workflow.', { turned: true, at: now - 120_000 });
  writeHistory(home, SESSION_B, [
    { type: 'session.start', data: { sessionId: SESSION_B }, at: now - 60_000 },
    { type: 'user.message', data: { content: `Succeeds: ${SESSION_A}\n\nContinue step 1.` }, at: now - 55_000 },
    { type: 'assistant.message', data: { content: 'Step 1 done; starting step 2.' }, at: now - 40_000 },
    { type: 'assistant.turn_start', data: {}, at: now - 15_000 },
  ], now);

  // Planned release receipt for A: kind="planned" MUST emit loss="stopped" (never "verified").
  const deadA = { pid: 90001, processGroup: 90001, processStartedAt: new Date(now - 300_000).toISOString(), host: LOCAL_HOST };
  const plannedA = await inspectHostRelease({ copilotHome: home, state, now: () => now, hostname: () => LOCAL_HOST, historyPath: (id) => path.join(home, 'session-state', id, 'events.jsonl') }, {
    sessionId: SESSION_A,
    kind: 'planned',
    writer: deadA,
    card: CARD_1,
    leaseToken: LEASE_SHA_1,
    listProcesses: async () => [],
    openBy: async () => [],
  });
  assert.equal(plannedA.kind, 'planned');
  assert.equal(plannedA.hostRelease, 'released');
  assert.equal(plannedA.loss, 'stopped');
  assert.equal(verifyHostReleaseReceipt(plannedA.receiptPath, { stateDir: state, now, expectedKind: 'planned', expectedCard: CARD_1, expectedLeaseToken: LEASE_SHA_1, requireAdmissible: true }).ok, true);

  const { file: cpFile } = makeCompleteCheckpoint(cpDir, SESSION_B, {
    outstandingEvent: {
      name: 'worker-loop',
      repo: 'example/project',
      message: 'Outstanding event #99: finalize step 2 after crash',
      replaces: 'Outstanding event #99:',
      seenAt: new Date(now - 5000).toISOString(),
    },
  });

  // Real disposable OS worker for B is abruptly SIGKILLed.
  const workerB = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  t.after(() => { killSafe(-workerB.pid, 'SIGKILL'); killSafe(workerB.pid, 'SIGKILL'); });
  const writerB = await captureWriterIdentity(workerB.pid, { sessionId: SESSION_B });
  const exitedB = new Promise((r) => workerB.once('exit', r));
  killSafe(workerB.pid, 'SIGKILL');
  await exitedB;
  await waitUntilProcessGone(workerB.pid);

  // Live sidebar already holds A, crashed B, and Desk's pre-elected cold live worker C.
  const workspaces = [
    { id: 'w-a', name: 'Worker (1)', branch: 'main', workspaceType: 'branch', projectId: 'proj-1', session: { sessionId: SESSION_A, isRunning: false, updatedAt: new Date(now - 100_000).toISOString(), executionLocation: 'local' } },
    { id: 'w-b', name: 'Worker (2)', branch: 'main', workspaceType: 'branch', projectId: 'proj-1', session: { sessionId: SESSION_B, isRunning: false, wasInterrupted: true, updatedAt: new Date(now - 15_000).toISOString(), executionLocation: 'local' } },
    { id: 'w-c', name: 'Worker (3)', branch: 'main', workspaceType: 'branch', projectId: 'proj-1', session: { sessionId: SESSION_C, isRunning: false, updatedAt: new Date(now - 5_000).toISOString(), executionLocation: 'local' } },
  ];
  writeSessionsDb(home, [
    { id: SESSION_A, name: 'Worker (1)', workspaceId: 'w-a', mode: 'autopilot', permissionMode: 'allow-all' },
    { id: SESSION_B, name: 'Worker (2)', workspaceId: 'w-b', mode: 'autopilot', permissionMode: 'allow-all' },
    { id: SESSION_C, name: 'Worker (3)', workspaceId: 'w-c', mode: 'autopilot', permissionMode: 'allow-all' },
  ]);

  const sentMessages = [];
  const baseReply = copilotReplies({ workspaces, projects: [{ id: 'proj-1', name: 'Project' }] });
  const app = await startFakeApp(home, {
    reply: (m) => {
      if (m.type === 'send_message') {
        sentMessages.push({ session_id: m.session_id, prompt: m.prompt });
        const histFile = path.join(home, 'session-state', m.session_id, 'events.jsonl');
        fs.mkdirSync(path.dirname(histFile), { recursive: true });
        fs.appendFileSync(histFile, `${JSON.stringify({ type: 'user.message', data: { content: m.prompt }, timestamp: new Date().toISOString() })}\n`);
        return [{ type: 'session_message_sent', request_id: m.request_id, session_id: m.session_id, message_id: `msg-${sentMessages.length}` }];
      }
      if (m.type === 'get_session_queue') return [{ type: 'session_queue', request_id: m.request_id, data: { items: [] } }];
      return baseReply(m);
    },
  });
  t.after(() => app.close());

  const d = {
    ...testDeps(home, { state, now: Date.now() }),
    exchange: (msgs, opts) => import('../src/socket.mjs').then((s) => s.exchange(home, msgs, opts)),
    hostname: () => writerB.host,
    now: () => Date.now(),
  };

  // Armed scope WITHOUT Desk Git lease authority refuses write-resumption (0 sends).
  const noAuth = await applyAbruptRecovery(d, {
    scope: { name: 'armed-worker', armed: true, maxAttempts: 1, card: CARD_1, schedule: 'worker-loop' },
    sessionId: SESSION_B,
    writer: { ...writerB, exitSignal: 'SIGKILL' },
    checkpoint: cpFile,
    authorityMode: 'write-resumption',
    stateDir: state,
  });
  assert.equal(noAuth.ok, false);
  assert.equal(noAuth.decision, 'held');
  assert.equal(noAuth.code, 'authority-missing');
  assert.equal(noAuth.writeAuthorized, false);
  assert.equal(sentMessages.length, 0);

  // Build real Desk Git lease ref electing live worker C with verified host-release receipt for B and two per-operation outcomes.
  initBareAuthorityRepo(repoDir);
  const t0 = new Date(Date.now() - 60_000).toISOString();
  const oidB = commitLeaseClaim(repoDir, { card: CARD_1, claim: { card: CARD_1, owner: SESSION_B, host: writerB.host, claimedAt: t0, revision: 1 } });
  const releasedB = await inspectHostRelease(d, {
    sessionId: SESSION_B,
    kind: 'abrupt',
    writer: { ...writerB, exitSignal: 'SIGKILL' },
    card: CARD_1,
    leaseToken: oidB,
    schedule: 'worker-loop',
    stateDir: state,
  });
  assert.equal(releasedB.hostRelease, 'released');
  assert.equal(releasedB.loss, 'verified');

  const fxList = [
    { key: 'effect-1', destination: DEST_REPO, fencing: 'fenced', state: 'applied', ref: 'pr:42' },
    { key: 'effect-2', destination: DEST_REPO, fencing: 'fenced', state: 'absent' },
  ];
  const tFreeze = new Date(Date.now()).toISOString();
  const oidFreeze = commitLeaseClaim(repoDir, {
    card: CARD_1, parent: oidB,
    claim: { card: CARD_1, owner: SESSION_B, host: writerB.host, claimedAt: t0, revision: 2, recovery: { kind: 'abrupt', fromOwner: SESSION_B, fromHost: writerB.host, fromToken: oidB, targetOwner: SESSION_C, targetHost: writerB.host, initiatedAt: tFreeze, receipt: releasedB.receipt } },
  });
  const tFinal = new Date(Date.now()).toISOString();
  const oidC = commitLeaseClaim(repoDir, {
    card: CARD_1, parent: oidFreeze,
    claim: { card: CARD_1, owner: SESSION_C, host: writerB.host, claimedAt: tFinal, revision: 3, recoveredFrom: { kind: 'abrupt', fromOwner: SESSION_B, fromHost: writerB.host, fromToken: oidB, recoveryToken: oidFreeze, initiatedAt: tFreeze, recoveredAt: tFinal, hostRelease: 'released', loss: 'verified', receipt: releasedB.receipt, effects: fxList, reconciledEffects: buildReconciledEffects(fxList), fencingCoverage: buildFencingCoverageFor(fxList) } },
  });

  // Armed scope WITH Desk Git lease authority delivers verified continuation directly to live C via fake-app.
  const res = await applyAbruptRecovery(d, {
    scope: { name: 'armed-worker', armed: true, maxAttempts: 1, card: CARD_1, schedule: 'worker-loop', authorityRepo: repoDir },
    sessionId: SESSION_B,
    receipt: releasedB.receiptPath,
    checkpoint: cpFile,
    authorityMode: 'write-resumption',
    stateDir: state,
  });

  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.admitted, true);
  assert.equal(res.applied, true);
  assert.equal(res.decision, 'recovered');
  assert.equal(res.writeAuthorized, true);
  assert.equal(res.predecessor_id, SESSION_B);
  assert.equal(res.successor_id, SESSION_C);
  assert.equal(res.selectedWorker.id, SESSION_C);
  assert.equal(res.leaseToken, oidC);
  assert.equal(res.hostRelease, 'released');
  assert.equal(res.loss, 'verified');
  assert.equal(res.budget.attempts, 1);
  assert.equal(res.budget.remaining, 0);
  assert.equal(readLineage(d)[SESSION_C]?.predecessor, SESSION_B);
  assert.equal(readSuccessions(d)[SESSION_C]?.predecessor, SESSION_B);
  assert.equal(app.received.filter((m) => m.type === 'create_session').length, 0);
  assert.equal(app.received.filter((m) => m.type === 'set_session_mode').length, 0);

  // C's continuation carries Succeeds: B, rotated lease token, durable checkpoint, and BOTH destination outcomes (no scripted nextStep).
  const continuation = sentMessages.find((m) => m.session_id === SESSION_C);
  assert.ok(continuation, 'C received continuation prompt over fake-app socket');
  assert.match(continuation.prompt, new RegExp(`^Succeeds: ${SESSION_B}\n`));
  assert.match(continuation.prompt, new RegExp(oidC));
  assert.match(continuation.prompt, /Completed migration prep/);
  assert.match(continuation.prompt, /effect-1.*applied.*pr:42.*already_applied_do_not_replay/);
  assert.match(continuation.prompt, /effect-2.*absent.*confirmed_absent_safe_to_apply/);
  assert.match(continuation.prompt, /WRITE RESUMPTION AUTHORIZED/);

  // Idempotent re-run returns already-delivered with 0 duplicate sends even on exhausted 1/1 budget.
  const again = await applyAbruptRecovery(d, {
    scope: { name: 'armed-worker', armed: true, maxAttempts: 1, card: CARD_1, schedule: 'worker-loop', authorityRepo: repoDir },
    sessionId: SESSION_B,
    receipt: releasedB.receiptPath,
    checkpoint: cpFile,
    stateDir: state,
  });
  assert.equal(again.ok, true);
  assert.equal(again.alreadyRecovered, true);
  assert.equal(again.decision, 'already-delivered');
  assert.equal(again.successor_id, SESSION_C);
  assert.equal(sentMessages.length, 1);

  // Simulate C completing its first turn (assistant.turn_end) so #1004 confirmed cutover delivers preserved outstanding event ONCE to C.
  const cHist = path.join(home, 'session-state', SESSION_C, 'events.jsonl');
  fs.appendFileSync(cHist, `${JSON.stringify({ type: 'assistant.message', data: { content: 'Finishing unfinished op.' }, timestamp: new Date().toISOString() })}\n`);
  fs.appendFileSync(cHist, `${JSON.stringify({ type: 'assistant.turn_end', data: {}, timestamp: new Date().toISOString() })}\n`);

  const preservedWake = res.outstandingEvent.wake;
  assert.ok(preservedWake);
  assert.equal(preservedWake.session, SESSION_B);
  assert.equal(preservedWake.cutover.from, SESSION_B);
  assert.equal(preservedWake.cutover.to, SESSION_C);

  let eventDelivered = false;
  const wakeRunner = { name: 'worker-loop', command: ['fake-poll'], everySeconds: 60, delivery: 'immediate' };
  const ackCalls = [];
  const runCmd = async (argv) => {
    if (argv[0] === 'fake-poll') {
      return {
        ok: true,
        stdout: JSON.stringify({
          wakes: eventDelivered ? [] : [{ ...preservedWake, done: ['fake-ack'] }],
          status: [],
        }),
      };
    }
    ackCalls.push(argv);
    if (!argv.includes('--error')) eventDelivered = true;
    return { ok: true, stdout: '' };
  };

  const wState1 = await runWakeRunner(wakeRunner, runnerDeps(d, Date.now(), runCmd), {});
  assert.equal(wState1.lastDelivered, 1, 'preserved outstanding event delivered once to C');
  assert.deepEqual(ackCalls, [['fake-ack']]);
  assert.equal(sentMessages.filter((m) => m.session_id === SESSION_A).length, 0, '0 sends to A');
  assert.equal(sentMessages.filter((m) => m.session_id === SESSION_B).length, 0, '0 sends to B');
  assert.equal(sentMessages.filter((m) => m.session_id === SESSION_C && m.prompt.includes('Outstanding event #99')).length, 1, '1 send to C');

  const wState2 = await runWakeRunner(wakeRunner, runnerDeps(d, Date.now() + 1000, runCmd), wState1);
  assert.equal(wState2.lastDelivered, 0);
  assert.equal(sentMessages.filter((m) => m.session_id === SESSION_C && m.prompt.includes('Outstanding event #99')).length, 1);
});

// ---------------------------------------------------------------------------
// 8. Read-only candidate boundary & refusal to promote a read-only candidate
// ---------------------------------------------------------------------------

test('verified local hostRelease without Desk authority refuses write-resumption, permits only read-only-candidate, and never promotes a read-only candidate', async (t) => {
  const root = mkTmp(t, 'shepherd-auth-');
  const state = path.join(root, 'state');
  const repoDir = path.join(root, 'authority.git');
  const { file: cpFile } = makeCompleteCheckpoint(root, SESSION_B);
  writeHistory(root, SESSION_B, [{ type: 'assistant.turn_start', data: {}, at: NOW - 5000 }], NOW);

  const d = { ...testDeps(root, { state, now: NOW }), hostname: () => LOCAL_HOST };
  const deadWriter = { pid: 55100, processGroup: 55100, processStartedAt: new Date(NOW - 60_000).toISOString(), host: LOCAL_HOST, exitSignal: 'SIGKILL' };
  const baseOpts = {
    scope: { name: 'armed-worker', armed: true, maxAttempts: 2, card: CARD_1, leaseToken: LEASE_SHA_1 },
    sessionId: SESSION_B,
    writer: deadWriter,
    checkpoint: cpFile,
    effects: [],
    listProcesses: async () => [],
    openBy: async () => [],
    stateDir: state,
  };

  // Without Desk authorityRepo: write-resumption (default) holds with authority-missing.
  const noAuth = await applyAbruptRecovery(d, { ...baseOpts, createSession: async () => { throw new Error('must not spawn'); } });
  assert.equal(noAuth.ok, false);
  assert.equal(noAuth.code, 'authority-missing');
  assert.equal(noAuth.hostRelease, 'released');
  assert.equal(noAuth.loss, 'verified');
  assert.equal(noAuth.writeAuthorized, false);

  // With authorityMode="read-only-candidate" and NO Desk authority: launches C strictly in read-only manual/plan mode, no cutover!
  const createdArgs = [];
  const ro = await applyAbruptRecovery(d, {
    ...baseOpts,
    authorityMode: 'read-only-candidate',
    outstandingEvent: { message: 'Pending event must stay held in read-only mode' },
    listed: [row(SESSION_B, { name: 'Worker (2)', state: 'stuck', isRunning: false })],
    createSession: async (_d, args) => {
      createdArgs.push(args);
      sessionHistory(root, SESSION_C, args.kickoff.prompt, { turned: true, at: NOW - 1000 });
      return { ok: true, session_id: SESSION_C };
    },
  });
  assert.equal(ro.ok, true);
  assert.equal(ro.decision, 'recovered');
  assert.equal(ro.authorityMode, 'read-only-candidate');
  assert.equal(ro.writeAuthorized, false);
  assert.equal(ro.cutover, null);
  assert.equal(ro.outstandingEvent?.preserved, true);
  assert.equal(ro.outstandingEvent?.delivered, false);
  assert.equal(ro.outstandingEvent?.wake, undefined);
  assert.equal(createdArgs.length, 1);
  assert.equal(createdArgs[0].kickoff.permission_mode, 'manual');
  assert.equal(createdArgs[0].kickoff.mode, 'plan');
  assert.match(createdArgs[0].kickoff.prompt, /READ-ONLY CANDIDATE/);
  assert.match(createdArgs[0].kickoff.prompt, /Do NOT perform external writes/);

  // Even if Desk's Git lease ref later names that read-only candidate C, write-resumption REFUSES to promote or send to it!
  buildDeskLeaseChain(repoDir, { stateDir: state, selectedOwner: SESSION_C, effects: [], nowMs: NOW });
  let promoSends = 0;
  const promoAttempt = await applyAbruptRecovery(d, {
    scope: { name: 'armed-write', armed: true, maxAttempts: 2, card: CARD_1, authorityRepo: repoDir },
    sessionId: SESSION_B,
    checkpoint: cpFile,
    listed: [row(SESSION_C, { name: 'Worker (3)', mode: 'plan', permissionMode: 'manual' })],
    deliver: async () => { promoSends += 1; return { ok: true, deliveryState: 'accepted' }; },
    stateDir: state,
  });
  assert.equal(promoAttempt.ok, false);
  assert.equal(promoAttempt.decision, 'held');
  assert.equal(promoAttempt.code, 'selected-worker-read-only');
  assert.equal(promoSends, 0);
});

test('read-only recovery preserves the later attempt timestamp on independent reversed completions', async (t) => {
  for (const outcome of ['success', 'failure']) {
    await t.test(`earlier ${outcome} completes last`, async (t) => {
      const home = mkTmp(t, 'shepherd-candidate-order-');
      const state = path.join(home, 'state');
      const { file: checkpoint } = makeCompleteCheckpoint(home, SESSION_B);
      const other = path.join(home, 'other-checkpoint');
      fs.mkdirSync(other);
      const { file: otherCheckpoint } = makeCompleteCheckpoint(other, SESSION_A);
      writeHistory(home, SESSION_B, [{ type: 'assistant.turn_start', data: {}, at: NOW - 5000 }], NOW);
      writeHistory(home, SESSION_A, [{ type: 'assistant.turn_start', data: {}, at: NOW - 5000 }], NOW);
      const d = { ...testDeps(home, { state, now: NOW }), hostname: () => LOCAL_HOST };
      const opts = {
        scope: { name: 'worker', armed: true, maxAttempts: 2, card: CARD_1, leaseToken: LEASE_SHA_1 },
        sessionId: SESSION_B,
        writer: { pid: 55100, processGroup: 55100, processStartedAt: new Date(NOW - 60_000).toISOString(), host: LOCAL_HOST, exitSignal: 'SIGKILL' },
        checkpoint,
        effects: [],
        listProcesses: async () => [],
        openBy: async () => [],
        listed: [],
        authorityMode: 'read-only-candidate',
      };
      let release, entered;
      const pending = new Promise((resolve) => { release = resolve; });
      const creating = new Promise((resolve) => { entered = resolve; });
      const older = applyAbruptRecovery(d, {
        ...opts,
        now: NOW,
        createSession: async () => { entered(); return pending; },
      });
      let completed;
      try {
        await Promise.race([creating, older.then((result) => assert.fail(`earlier creation did not start: ${JSON.stringify(result)}`))]);
        const newer = await applyAbruptRecovery(d, {
          ...opts,
          scope: { ...opts.scope, card: CARD_2 },
          sessionId: SESSION_A,
          checkpoint: otherCheckpoint,
          now: NOW + 1000,
          createSession: async () => ({ ok: true, session_id: SESSION_D }),
        });
        assert.equal(newer.code, 'recovered', JSON.stringify(newer));
      } finally {
        release(outcome === 'success'
          ? { ok: true, session_id: SESSION_C }
          : { ok: false, error: 'creation refused' });
        completed = await older;
      }
      assert.equal(completed.code, outcome === 'success' ? 'recovered' : 'spawn-failed', JSON.stringify(completed));
      const current = readAbruptRecoveryState(state).scopes.worker;
      assert.equal(current.attempts, 2);
      assert.equal(current.lastAttemptAt, new Date(NOW + 1000).toISOString());
      assert.equal(current.records.length, 2);
      assert.deepEqual(new Set(current.records.map((record) => record.card)), new Set([CARD_1, CARD_2]));
    });
  }
});

// ---------------------------------------------------------------------------
// 9. Every single fail-closed hold control (0 sends, 0 spawns)
// ---------------------------------------------------------------------------

test('fail-closed hold controls: unarmed, remote, unknown, explicit-stop, clean-stop, missing-heartbeat, size/silence, bad checkpoint, unresolved effects, and exhausted budget', async (t) => {
  const root = mkTmp(t, 'shepherd-holds-');
  const state = path.join(root, 'state');
  const repoDir = path.join(root, 'authority.git');
  const { file: cpFile } = makeCompleteCheckpoint(root, SESSION_B);
  const chain = buildDeskLeaseChain(repoDir, { stateDir: state, effects: [], nowMs: NOW });
  const d = { ...testDeps(root, { state, now: NOW }), hostname: () => LOCAL_HOST };
  const deadWriter = { pid: 55200, processGroup: 55200, processStartedAt: new Date(NOW - 60_000).toISOString(), host: LOCAL_HOST, exitSignal: 'SIGKILL' };
  const healthyC = row(SESSION_C, { name: 'Worker (3)', mode: 'autopilot', permissionMode: 'allow-all' });

  let sends = 0;
  let spawns = 0;
  const neverDeliver = async () => { sends += 1; return { ok: true, deliveryState: 'accepted' }; };
  const neverSpawn = async () => { spawns += 1; return { ok: true, session_id: SESSION_D }; };

  const base = {
    scope: { name: 'armed-worker', armed: true, maxAttempts: 1, card: CARD_1, authorityRepo: repoDir },
    sessionId: SESSION_B,
    writer: deadWriter,
    checkpoint: cpFile,
    listProcesses: async () => [],
    openBy: async () => [],
    listed: [healthyC],
    stateDir: state,
    deliver: neverDeliver,
    createSession: neverSpawn,
  };

  // 1) Unarmed & explicitly disarmed scopes hold.
  for (const scopeOverride of [
    { name: 'armed-worker', armed: false },
    { name: 'armed-worker', armed: true, disarmed: true },
  ]) {
    const r = await applyAbruptRecovery(d, { ...base, scope: scopeOverride });
    assert.equal(r.decision, 'held');
    assert.equal(r.code, 'unarmed');
  }

  // 2) Remote writer holds as hostRelease="unknown".
  for (const remoteCase of [
    { remote: true },
    { writer: { ...deadWriter, remote: true } },
    { writer: { ...deadWriter, host: 'other-host.example' } },
    { row: row(SESSION_B, { remote: true }) },
  ]) {
    const r = await applyAbruptRecovery(d, { ...base, ...remoteCase });
    assert.equal(r.decision, 'held');
    assert.equal(r.code, 'remote-writer');
    assert.equal(r.hostRelease, 'unknown');
    assert.equal(r.loss, 'unknown');
  }

  // 3) Unknown writer (missing pid or processStartedAt) & failed process inspection hold as hostRelease="unknown".
  for (const badWriter of [
    {},
    { pid: 55200 },
    { processStartedAt: new Date(NOW - 60_000).toISOString() },
    { pid: 55200, processStartedAt: 'not-a-timestamp' },
  ]) {
    const r = await applyAbruptRecovery(d, { ...base, writer: badWriter });
    assert.equal(r.decision, 'held');
    assert.equal(r.code, 'unknown-writer');
    assert.equal(r.hostRelease, 'unknown');
  }

  const psFail = await applyAbruptRecovery(d, { ...base, listProcesses: async () => { throw new Error('ps EPERM'); } });
  assert.equal(psFail.decision, 'held');
  assert.equal(psFail.code, 'host-unverified');
  assert.equal(psFail.hostRelease, 'unknown');

  // 4) Explicit user stop holds as loss="explicit-stop".
  writeHistory(root, SESSION_B, [
    { type: 'user.message', data: { content: 'Work' }, at: NOW - 10_000 },
    { type: 'abort', data: { reason: 'user_initiated' }, at: NOW - 5000 },
  ], NOW);
  const expStopHist = await applyAbruptRecovery(d, base);
  assert.equal(expStopHist.decision, 'held');
  assert.equal(expStopHist.code, 'explicit-stop');
  assert.equal(expStopHist.loss, 'explicit-stop');

  writeHistory(root, SESSION_B, [{ type: 'assistant.turn_start', data: {}, at: NOW - 5000 }], NOW);
  const expStopRow = await applyAbruptRecovery(d, { ...base, row: row(SESSION_B, { state: 'idle', detail: 'stopped by the person' }) });
  assert.equal(expStopRow.decision, 'held');
  assert.equal(expStopRow.code, 'explicit-stop');
  assert.equal(expStopRow.loss, 'explicit-stop');

  // 5) Cleanly stopped / paused / idle session holds as loss="stopped" (never "verified").
  writeHistory(root, SESSION_B, [
    { type: 'user.message', data: { content: 'Work' }, at: NOW - 60_000 },
    { type: 'assistant.message', data: { content: 'All done.' }, at: NOW - 50_000 },
    { type: 'assistant.turn_end', data: {}, at: NOW - 45_000 },
  ], NOW);
  const cleanWriter = { pid: 55200, processGroup: 55200, processStartedAt: new Date(NOW - 60_000).toISOString(), host: LOCAL_HOST };
  const cleanStop = await applyAbruptRecovery(d, { ...base, writer: cleanWriter });
  assert.equal(cleanStop.decision, 'held');
  assert.equal(cleanStop.code, 'session-stopped');
  assert.equal(cleanStop.loss, 'stopped');

  // 6) Missing / stale heartbeat without host-confirmed abrupt loss holds as loss="missing-heartbeat".
  const hbNoWriter = await applyAbruptRecovery(d, { ...base, writer: {}, heartbeat: { status: 'missing' } });
  assert.equal(hbNoWriter.decision, 'held');
  assert.equal(hbNoWriter.code, 'missing-heartbeat');
  assert.equal(hbNoWriter.loss, 'missing-heartbeat');
  assert.equal(hbNoWriter.hostRelease, 'unknown');

  const emptyId = '44444444-0000-4000-8000-000000000004';
  const hbNoCrash = await applyAbruptRecovery(d, {
    ...base,
    sessionId: emptyId,
    writer: cleanWriter,
    heartbeat: { lastAt: new Date(NOW - 3_600_000).toISOString(), maxAgeMs: 60_000 },
  });
  assert.equal(hbNoCrash.decision, 'held');
  assert.equal(hbNoCrash.code, 'missing-heartbeat');
  assert.equal(hbNoCrash.loss, 'missing-heartbeat');

  // 7) History size (>500 MB) and 48h silence alone NEVER infer death!
  const giantId = '55555555-0000-4000-8000-000000000005';
  sparseHistory(root, giantId, MAX_HISTORY_BYTES + 20 * MB, `${JSON.stringify({ type: 'assistant.turn_end', data: {}, timestamp: new Date(NOW - 48 * 3_600_000).toISOString() })}\n`);
  const silentGiant = await applyAbruptRecovery(d, {
    ...base,
    sessionId: giantId,
    writer: cleanWriter,
    row: row(giantId, { state: 'idle', isRunning: false, lastActivity: new Date(NOW - 48 * 3_600_000).toISOString() }),
  });
  assert.equal(silentGiant.decision, 'held');
  assert.notEqual(silentGiant.loss, 'verified');

  // Restore mid-turn history for SESSION_B for remaining gate checks.
  writeHistory(root, SESSION_B, [{ type: 'assistant.turn_start', data: {}, at: NOW - 5000 }], NOW);

  // 8) Incomplete / missing / malformed / staging / wrong-session / bad-sha256 durable checkpoint holds; neutral checkpoint without nextStep passes.
  const badJsonFile = path.join(root, 'truncated.json');
  fs.writeFileSync(badJsonFile, '{"status":"complete","partialWork":');
  const tmpCpFile = path.join(root, 'checkpoint.json.tmp');
  fs.writeFileSync(tmpCpFile, JSON.stringify({ status: 'complete', partialWork: 'y' }));
  const badMdFile = path.join(root, 'incomplete.md');
  fs.writeFileSync(badMdFile, 'Status: in-progress\n## Partial work\nStep 1\n');
  const goodMdFile = path.join(root, 'complete.md');
  fs.writeFileSync(goodMdFile, 'Status: complete\n## Partial work\nStep 1 done\n');
  assert.equal(verifyDurableCheckpoint(goodMdFile).ok, true);
  assert.equal(verifyDurableCheckpoint({ complete: true, partialWork: 'step 1 done' }).ok, true);

  for (const badCp of [
    null,
    path.join(root, 'does-not-exist.json'),
    badJsonFile,
    tmpCpFile,
    badMdFile,
    { status: 'in_progress', partialWork: 'step 1' },
    { status: 'complete', nextStep: 'step 2' },
    { status: 'complete', truncated: true, partialWork: 'step 1' },
    { status: 'complete', sessionId: SESSION_A, partialWork: 'step 1' },
    { status: 'complete', partialWork: 'step 1', artifacts: [{ path: path.join(root, 'missing.bin') }] },
  ]) {
    const r = await applyAbruptRecovery(d, { ...base, checkpoint: badCp });
    assert.equal(r.decision, 'held');
    assert.equal(r.code, 'incomplete-checkpoint');
  }

  // 9) Unresolved / missing / applied-without-ref external effects hold when supplied.
  for (const badFx of [
    [{ key: 'op-1', destination: DEST_REPO, fencing: 'fenced', state: 'unknown' }],
    [{ key: 'op-2', destination: DEST_REPO, fencing: 'fenced', state: 'pending' }],
    [{ key: 'op-3', destination: DEST_REPO, fencing: 'unfenced', state: 'absent' }],
    [{ key: 'op-4', destination: DEST_REPO, fencing: 'fenced', state: 'applied' }],
  ]) {
    const r = await applyAbruptRecovery(d, { ...base, effects: badFx });
    assert.equal(r.decision, 'held');
    assert.equal(r.code, 'unresolved-effects');
  }
  assert.equal(verifyEffectsReconciled(undefined).code, 'unresolved-effects');

  // Zero sends and zero spawns occurred across all hold controls above.
  assert.equal(sends, 0);
  assert.equal(spawns, 0);

  // 10) Exhausted persisted recovery budget holds on a second distinct lease rotation (`1/1` used).
  const first = await applyAbruptRecovery(d, {
    ...base,
    deliver: async () => { sends += 1; return { ok: true, deliveryState: 'accepted' }; },
  });
  assert.equal(first.ok, true);
  assert.equal(first.budget.attempts, 1);
  assert.equal(first.budget.remaining, 0);
  assert.equal(readAbruptRecoveryState(state).scopes['armed-worker'].attempts, 1);

  const repo2 = path.join(root, 'authority-second-rotation.git');
  buildDeskLeaseChain(repo2, { stateDir: state, selectedOwner: SESSION_D, effects: [], nowMs: NOW });
  const second = await applyAbruptRecovery(d, {
    ...base,
    scope: { name: 'armed-worker', armed: true, maxAttempts: 1, card: CARD_1, authorityRepo: repo2 },
    listed: [row(SESSION_D, { name: 'Worker (4)', mode: 'autopilot', permissionMode: 'allow-all' })],
    deliver: neverDeliver,
  });
  assert.equal(second.decision, 'held');
  assert.equal(second.code, 'budget-exhausted');
  assert.equal(second.budget.attempts, 1);
  assert.equal(second.budget.remaining, 0);
  assert.equal(sends, 1, 'exhausted budget did not deliver a second time');
  assert.ok(chain.leaseToken);
});

// ---------------------------------------------------------------------------
// 10. PID reuse safety proof
// ---------------------------------------------------------------------------

test('PID reuse safety: unrelated newer process reusing the old PID is not misclassified, while surviving old-generation descendants are still caught', async (t) => {
  const root = mkTmp(t, 'shepherd-pid-reuse-');
  const state = path.join(root, 'state');
  const d = { ...testDeps(root, { state, now: NOW }), hostname: () => LOCAL_HOST };
  lostMidTurn(root, SESSION_B, NOW);
  const oldStart = new Date(NOW - 3_600_000).toISOString();
  const newStart = new Date(NOW - 10_000).toISOString();
  const writer = { pid: 42420, processGroup: 42420, processStartedAt: oldStart, host: LOCAL_HOST, exitSignal: 'SIGKILL' };

  const reusedOnly = await inspectHostRelease(d, {
    sessionId: SESSION_B,
    writer,
    listProcesses: async () => [
      { pid: 42420, ppid: 1, pgid: 42420, stat: 'S', processStartedAt: newStart, command: 'unrelated-daemon' },
      { pid: 42421, ppid: 42420, pgid: 42420, stat: 'S', processStartedAt: new Date(NOW - 8000).toISOString(), command: 'unrelated-child' },
    ],
    openBy: async () => [],
    stateDir: state,
  });
  assert.equal(reusedOnly.hostRelease, 'released');
  assert.equal(reusedOnly.loss, 'verified');
  assert.equal(reusedOnly.diagnostics.pidReused, true);
  assert.equal(reusedOnly.diagnostics.writerAlive, false);
  assert.deepEqual(reusedOnly.livePids, []);

  const reusedWithOldChild = await inspectHostRelease(d, {
    sessionId: SESSION_B,
    writer: { ...writer, marker: 'old-gen-token' },
    listProcesses: async () => [
      { pid: 42420, ppid: 1, pgid: 99999, stat: 'S', processStartedAt: newStart, command: 'unrelated-daemon' },
      { pid: 43000, ppid: 1, pgid: 42420, stat: 'S', processStartedAt: new Date(NOW - 3_500_000).toISOString(), command: 'node child.js old-gen-token' },
    ],
    openBy: async () => [],
    stateDir: state,
  });
  assert.equal(reusedWithOldChild.hostRelease, 'incomplete');
  assert.equal(reusedWithOldChild.loss, 'alive');
  assert.equal(reusedWithOldChild.reasonCode, 'live-descendant');
  assert.equal(reusedWithOldChild.diagnostics.pidReused, true);
  assert.deepEqual(reusedWithOldChild.livePids, [43000]);
});

// ---------------------------------------------------------------------------
// 11. Ed25519 anti-forgery provenance, tampering, replay rejection, and CLI integration
// ---------------------------------------------------------------------------

test('Ed25519 provenance rejects caller-forged JSON, foreign keys, any tampered field, future timestamps, and cross-card/leaseToken/session/host replays (library + CLI)', async (t) => {
  const root = mkTmp(t, 'shepherd-prov-');
  const state = path.join(root, 'state');
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const now = Date.now();
  lostMidTurn(home, SESSION_B, now);

  const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  t.after(() => { killSafe(-worker.pid, 'SIGKILL'); killSafe(worker.pid, 'SIGKILL'); });
  const writer = await captureWriterIdentity(worker.pid, { sessionId: SESSION_B });
  const exited = new Promise((r) => worker.once('exit', r));
  killSafe(worker.pid, 'SIGKILL');
  await exited;
  await waitUntilProcessGone(worker.pid);

  const rel = runCli([
    'recover', 'release',
    '--session', SESSION_B,
    '--kind', 'abrupt',
    '--pid', String(writer.pid),
    '--started-at', writer.processStartedAt,
    '--pgid', String(writer.processGroup),
    '--exit-signal', 'SIGKILL',
    '--card', CARD_1,
    '--lease-token', LEASE_SHA_1,
    '--schedule', 'worker-loop',
    '--state', state,
    '--copilot-home', home,
    '--json',
  ]);
  assert.equal(rel.status, 0, rel.stderr);
  const issued = JSON.parse(rel.stdout);
  assert.equal(issued.schemaVersion, 1);
  assert.equal(issued.kind, 'abrupt');
  assert.equal(issued.hostRelease, 'released');
  assert.equal(issued.loss, 'verified');
  assert.equal(issued.card, CARD_1);
  assert.equal(issued.leaseToken, LEASE_SHA_1);
  assert.equal(issued.schedule, 'worker-loop');
  assert.equal(issued.provenance.scheme, PROVENANCE_SCHEME);
  assert.ok(fs.existsSync(issued.receiptPath));

  const privMode = fs.statSync(path.join(recoveryIdentityDir(state), 'private.pem')).mode & 0o777;
  assert.equal(privMode, 0o600);

  const okCli = runCli([
    'recover', 'verify',
    '--receipt', issued.receiptPath,
    '--state', state,
    '--session', SESSION_B,
    '--host', issued.host,
    '--card', CARD_1,
    '--lease-token', LEASE_SHA_1,
    '--schedule', 'worker-loop',
    '--json',
  ]);
  assert.equal(okCli.status, 0, okCli.stderr);
  assert.equal(JSON.parse(okCli.stdout).valid, true);

  // 1) Caller-typed forged JSON without provenance is rejected (`receipt-untrusted`).
  const { provenance: _p, ...unsignedPayload } = issued.receipt;
  const forgedFile = path.join(root, 'forged-unsigned.json');
  fs.writeFileSync(forgedFile, JSON.stringify(unsignedPayload));
  const vUnsigned = verifyHostReleaseReceipt(forgedFile, { stateDir: state });
  assert.equal(vUnsigned.ok, false);
  assert.equal(vUnsigned.code, 'receipt-untrusted');
  const cliUnsigned = runCli(['recover', 'verify', '--receipt', forgedFile, '--state', state, '--json']);
  assert.equal(cliUnsigned.status, 1);
  assert.equal(JSON.parse(cliUnsigned.stdout).code, 'receipt-untrusted');

  // 2) Forged JSON signed by a rogue/foreign Ed25519 keypair is rejected (`receipt-untrusted`).
  const rogue = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const rogueCanonical = canonicalJson(unsignedPayload);
  const rogueReceipt = {
    ...unsignedPayload,
    provenance: {
      scheme: PROVENANCE_SCHEME,
      keyId: crypto.createHash('sha256').update(rogue.publicKey, 'utf8').digest('hex'),
      digest: crypto.createHash('sha256').update(rogueCanonical, 'utf8').digest('hex'),
      signature: crypto.sign(null, Buffer.from(rogueCanonical, 'utf8'), rogue.privateKey).toString('base64url'),
    },
  };
  const vRogue = verifyHostReleaseReceipt(rogueReceipt, { stateDir: state });
  assert.equal(vRogue.ok, false);
  assert.equal(vRogue.code, 'receipt-untrusted');

  // 3) Tampering with ANY field after issuance is rejected (`receipt-tampered`), even if digest is recomputed.
  const mutations = [
    { hostRelease: 'incomplete' },
    { loss: 'stopped' },
    { card: CARD_2 },
    { leaseToken: LEASE_SHA_2 },
    { pid: issued.pid + 1 },
    { livePids: [99999] },
    { observedAt: new Date(now - 5000).toISOString() },
  ];
  for (const patch of mutations) {
    const mutated = { ...issued.receipt, ...patch };
    assert.equal(verifyHostReleaseReceipt(mutated, { stateDir: state }).code, 'receipt-tampered');
    const { provenance, ...mutPayload } = mutated;
    const recomputed = {
      ...mutated,
      provenance: { ...provenance, digest: crypto.createHash('sha256').update(canonicalJson(mutPayload), 'utf8').digest('hex') },
    };
    assert.equal(verifyHostReleaseReceipt(recomputed, { stateDir: state }).code, 'receipt-tampered');
  }
  const tamperedFile = path.join(root, 'tampered.json');
  fs.writeFileSync(tamperedFile, JSON.stringify({ ...issued.receipt, card: CARD_2 }));
  const cliTampered = runCli(['recover', 'verify', '--receipt', tamperedFile, '--state', state, '--json']);
  assert.equal(cliTampered.status, 1);
  assert.equal(JSON.parse(cliTampered.stdout).code, 'receipt-tampered');

  // 4) Replay against different card, leaseToken, sessionId, host, or unbound scope is rejected (`receipt-mismatch`).
  assert.equal(verifyHostReleaseReceipt(issued.receiptPath, { stateDir: state, expectedCard: CARD_2 }).code, 'receipt-mismatch');
  assert.equal(verifyHostReleaseReceipt(issued.receiptPath, { stateDir: state, expectedLeaseToken: LEASE_SHA_2 }).code, 'receipt-mismatch');
  assert.equal(verifyHostReleaseReceipt(issued.receiptPath, { stateDir: state, expectedSessionId: SESSION_A }).code, 'receipt-mismatch');
  assert.equal(verifyHostReleaseReceipt(issued.receiptPath, { stateDir: state, expectedHost: 'other-host.local' }).code, 'receipt-mismatch');
  assert.equal(verifyHostReleaseReceipt(issued.receiptPath, { stateDir: state, strictBindings: true }).code, 'receipt-mismatch');

  const cliReplay = runCli(['recover', 'verify', '--receipt', issued.receiptPath, '--state', state, '--card', CARD_2, '--json']);
  assert.equal(cliReplay.status, 1);
  assert.equal(JSON.parse(cliReplay.stdout).code, 'receipt-mismatch');

  const { file: cpFile } = makeCompleteCheckpoint(root, SESSION_B);
  const d = { ...testDeps(home, { state, now: Date.now() }), hostname: () => issued.host, now: () => Date.now() };
  let sends = 0;
  for (const mismatchedScope of [
    { name: 'armed-worker', armed: true, maxAttempts: 2, card: CARD_2, leaseToken: LEASE_SHA_1 },
    { name: 'armed-worker', armed: true, maxAttempts: 2, card: CARD_1, leaseToken: LEASE_SHA_2 },
    { name: 'armed-worker', armed: true, maxAttempts: 2 },
  ]) {
    const res = await applyAbruptRecovery(d, {
      scope: mismatchedScope,
      sessionId: SESSION_B,
      receipt: issued.receiptPath,
      checkpoint: cpFile,
      stateDir: state,
      deliver: async () => { sends += 1; return { ok: true, deliveryState: 'accepted' }; },
    });
    assert.equal(res.decision, 'held');
    assert.equal(res.code, 'receipt-mismatch');
  }
  assert.equal(sends, 0);

  // 5) Future-dated observedAt is rejected (`receipt-invalid`) even with valid signature.
  const id = ensureRecoveryIdentity(state);
  const futurePayload = { ...unsignedPayload, observedAt: new Date(Date.now() + 3_600_000).toISOString() };
  const futureCanonical = canonicalJson(futurePayload);
  const futureSigned = {
    ...futurePayload,
    provenance: {
      scheme: PROVENANCE_SCHEME,
      keyId: id.keyId,
      digest: crypto.createHash('sha256').update(futureCanonical, 'utf8').digest('hex'),
      signature: crypto.sign(null, Buffer.from(futureCanonical, 'utf8'), id.privateKeyPem).toString('base64url'),
    },
  };
  assert.equal(verifyHostReleaseReceipt(futureSigned, { stateDir: state, now: Date.now() }).code, 'receipt-invalid');

  // 6) CLI `shepherd recover plan` on an empty state dir writes NOTHING (strictly read-only) and exits 0.
  const freshState = path.join(root, 'fresh-state');
  const planCli = runCli(['recover', 'plan', '--state', freshState, '--config', path.join(root, 'no-recovery.json'), '--json']);
  assert.equal(planCli.status, 0, planCli.stderr);
  assert.equal(JSON.parse(planCli.stdout).enabled, false);
  assert.equal(fs.existsSync(freshState), false, 'plan writes nothing to disk');

  // 7) CLI `shepherd recover apply` when held exits 1 with structured JSON.
  const applyHeld = runCli(['recover', 'apply', '--session', SESSION_B, '--scope', 'unarmed-scope', '--config', path.join(root, 'no-recovery.json'), '--state', freshState, '--json']);
  assert.equal(applyHeld.status, 1);
  const heldOut = JSON.parse(applyHeld.stdout);
  assert.equal(heldOut.ok, false);
  assert.equal(heldOut.decision, 'held');
  assert.equal(heldOut.code, 'unarmed');
});

// ---------------------------------------------------------------------------
// 12. CLI integration (`shepherd recover plan/apply --authority-repo ... --json`)
// ---------------------------------------------------------------------------

test('CLI recover plan and apply with --authority-repo bind to Desk-selected worker C, deliver per-operation outcomes, reject caller-asserted --authority JSON, and enforce --selected-worker', async (t) => {
  const root = mkTmp(t, 'shepherd-cli-recover-');
  const home = path.join(root, 'copilot-home');
  const state = path.join(root, 'state');
  const repoDir = path.join(root, 'authority.git');
  const now = Date.now();
  const localHost = os.hostname();
  const { file: cpFile } = makeCompleteCheckpoint(root, SESSION_B);

  const effects = [
    { key: 'op-1', destination: DEST_REPO, fencing: 'fenced', state: 'applied', ref: 'refs/heads/work:cli-111' },
    { key: 'op-2', destination: DEST_REPO, fencing: 'fenced', state: 'absent' },
  ];
  const chain = buildDeskLeaseChain(repoDir, {
    stateDir: state,
    fromHost: localHost,
    selectedHost: localHost,
    effects,
    nowMs: now,
  });

  const cfgFile = path.join(root, 'recovery.json');
  fs.writeFileSync(cfgFile, JSON.stringify({
    enabled: true,
    scopes: {
      worker: { armed: true, session: SESSION_B, card: CARD_1, authorityRepo: repoDir, maxAttempts: 2 },
    },
  }));

  const workspaces = [
    { id: 'w-c', name: 'CLI Winner C', branch: 'main', workspaceType: 'branch', projectId: 'proj-1', session: { sessionId: SESSION_C, isRunning: false, updatedAt: new Date(now - 5000).toISOString(), executionLocation: 'local' } },
  ];
  writeSessionsDb(home, [
    { id: SESSION_C, name: 'CLI Winner C', workspaceId: 'w-c', mode: 'autopilot', permissionMode: 'allow-all' },
  ]);
  lostMidTurn(home, SESSION_B, now);

  const sent = [];
  const baseReply = copilotReplies({ workspaces, projects: [{ id: 'proj-1', name: 'Project' }] });
  const app = await startFakeApp(home, {
    reply: (m) => {
      if (m.type === 'send_message') {
        sent.push(m);
        return [{ type: 'session_message_sent', request_id: m.request_id, session_id: m.session_id, message_id: `cli-msg-${sent.length}` }];
      }
      return baseReply(m);
    },
  });
  t.after(() => app.close());

  // 1) CLI `recover plan --authority-repo` succeeds read-only and reports selectedWorker + destinationOutcomes.
  const planCli = await runCliAsync([
    'recover', 'plan',
    '--scope', 'worker',
    '--authority-repo', repoDir,
    '--checkpoint', cpFile,
    '--config', cfgFile,
    '--state', state,
    '--copilot-home', home,
    '--json',
  ], { SHEPHERD_NO_SERVE: '1' });
  assert.equal(planCli.status, 0, planCli.stderr);
  const planOut = JSON.parse(planCli.stdout);
  assert.equal(planOut.ok, true, JSON.stringify(planOut));
  assert.equal(planOut.decision, 'planned');
  assert.equal(planOut.selectedWorker.id, SESSION_C);
  assert.equal(planOut.leaseToken, chain.leaseToken);
  assert.equal(planOut.destinationOutcomes.length, 2);
  assert.equal(sent.length, 0);
  assert.equal(fs.existsSync(abruptRecoveryStateFile(state)), false);

  // 2) CLI `--selected-worker` mismatch holds with selected-worker-mismatch and exit 1.
  const mismatchCli = await runCliAsync([
    'recover', 'apply',
    '--scope', 'worker',
    '--authority-repo', repoDir,
    '--selected-worker', SESSION_D,
    '--checkpoint', cpFile,
    '--config', cfgFile,
    '--state', state,
    '--copilot-home', home,
    '--json',
  ], { SHEPHERD_NO_SERVE: '1' });
  assert.equal(mismatchCli.status, 1);
  assert.equal(JSON.parse(mismatchCli.stdout).code, 'selected-worker-mismatch');
  assert.equal(sent.length, 0);

  // 3) CLI `--authority <grant.json>` without `--authority-repo` fails closed with `authority-unverified`.
  const noRepoCfg = path.join(root, 'recovery-no-repo.json');
  fs.writeFileSync(noRepoCfg, JSON.stringify({
    enabled: true,
    scopes: { worker: { armed: true, session: SESSION_B, card: CARD_1, leaseToken: chain.fromToken, maxAttempts: 2 } },
  }));
  const grantPath = path.join(root, 'caller-grant.json');
  fs.writeFileSync(grantPath, JSON.stringify(makeCallerAssertedGrant(SESSION_B, { leaseToken: chain.fromToken })));
  const recPath = path.join(root, 'b-receipt.json');
  fs.writeFileSync(recPath, JSON.stringify(chain.receipt));
  const forgedCli = await runCliAsync([
    'recover', 'apply',
    '--scope', 'worker',
    '--receipt', recPath,
    '--authority', grantPath,
    '--checkpoint', cpFile,
    '--config', noRepoCfg,
    '--state', state,
    '--copilot-home', home,
    '--json',
  ], { SHEPHERD_NO_SERVE: '1' });
  assert.equal(forgedCli.status, 1);
  assert.equal(JSON.parse(forgedCli.stdout).code, 'authority-unverified');
  assert.equal(sent.length, 0);

  // 4) CLI `recover apply --authority-repo` delivers verified continuation directly to C (0 create_session, 0 set_session_mode).
  const applyCli = await runCliAsync([
    'recover', 'apply',
    '--scope', 'worker',
    '--authority-repo', repoDir,
    '--selected-worker', SESSION_C,
    '--checkpoint', cpFile,
    '--config', cfgFile,
    '--state', state,
    '--copilot-home', home,
    '--json',
  ], { SHEPHERD_NO_SERVE: '1' });
  assert.equal(applyCli.status, 0, applyCli.stderr);
  const applyOut = JSON.parse(applyCli.stdout);
  assert.equal(applyOut.ok, true);
  assert.equal(applyOut.decision, 'recovered');
  assert.equal(applyOut.deliveryState, 'accepted');
  assert.equal(applyOut.successor_id, SESSION_C);
  assert.equal(applyOut.destinationOutcomes.length, 2);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].session_id, SESSION_C);
  assert.match(sent[0].prompt, /refs\/heads\/work:cli-111/);
  assert.match(sent[0].prompt, /confirmed_absent_safe_to_apply/);

  // 5) Repeat CLI `recover apply` returns `already-delivered` with 0 duplicate sends.
  const repeatCli = await runCliAsync([
    'recover', 'apply',
    '--scope', 'worker',
    '--authority-repo', repoDir,
    '--checkpoint', cpFile,
    '--config', cfgFile,
    '--state', state,
    '--copilot-home', home,
    '--json',
  ], { SHEPHERD_NO_SERVE: '1' });
  assert.equal(repeatCli.status, 0, repeatCli.stderr);
  assert.equal(JSON.parse(repeatCli.stdout).decision, 'already-delivered');
  assert.equal(sent.length, 1);
  assert.equal(app.received.filter((m) => m.type === 'create_session').length, 0);
  assert.equal(app.received.filter((m) => m.type === 'set_session_mode').length, 0);
});

test('abruptRecoveryConfig validates armed scopes, authorityRepo, rejects malformed card/leaseToken, and defaults off when missing', (t) => {
  const root = mkTmp(t, 'shepherd-cfg-');
  assert.deepEqual(abruptRecoveryConfig(path.join(root, 'missing.json')), { enabled: false, scopes: {} });

  const validFile = path.join(root, 'recovery.json');
  fs.writeFileSync(validFile, JSON.stringify({
    enabled: true,
    scopes: {
      worker: { armed: true, session: SESSION_B, maxAttempts: 2, card: CARD_1, previousCards: [CARD_2], leaseToken: LEASE_SHA_1, schedule: 'worker-loop', authorityRepo: '/work/leases.git', selectedWorkerId: SESSION_C },
    },
  }));
  const cfg = abruptRecoveryConfig(validFile);
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.scopes.worker.armed, true);
  assert.equal(cfg.scopes.worker.maxAttempts, 2);
  assert.equal(cfg.scopes.worker.card, CARD_1);
  assert.deepEqual(cfg.scopes.worker.previousCards, [CARD_2]);
  assert.equal(cfg.scopes.worker.leaseToken, LEASE_SHA_1);
  assert.equal(cfg.scopes.worker.authorityRepo, '/work/leases.git');
  assert.equal(cfg.scopes.worker.selectedWorkerId, SESSION_C);

  const badCard = path.join(root, 'bad-card.json');
  fs.writeFileSync(badCard, JSON.stringify({ enabled: true, scopes: { w: { armed: true, card: 'not-a-card' } } }));
  assert.throws(() => abruptRecoveryConfig(badCard), /<track>\/<task>/);
  for (const previousCards of [[CARD_1], [CARD_2, CARD_2], ['unknown'], CARD_2]) {
    fs.writeFileSync(badCard, JSON.stringify({ scopes: { w: { card: CARD_1, previousCards } } }));
    assert.throws(() => abruptRecoveryConfig(badCard), /previousCards/);
  }

  const badLease = path.join(root, 'bad-lease.json');
  fs.writeFileSync(badLease, JSON.stringify({ enabled: true, scopes: { w: { armed: true, leaseToken: 'short' } } }));
  assert.throws(() => abruptRecoveryConfig(badLease), /40-hex/);
});

test('abruptRecoveryPrompt embeds durable checkpoint and per-operation destination outcomes without scripted next steps', () => {
  const cp = { path: '/durable/cp.json', generation: 2, partialWork: 'step 1 done', artifacts: ['/durable/a.txt'] };
  const outcomes = [
    { key: 'op-1', destination: DEST_REPO, fencing: 'fenced', state: 'applied', ref: 'commit:aaa', disposition: 'already_applied_do_not_replay' },
    { key: 'op-2', destination: DEST_REPO, fencing: 'fenced', state: 'absent', disposition: 'confirmed_absent_safe_to_apply' },
  ];
  const wr = abruptRecoveryPrompt({
    predecessorId: SESSION_B,
    selectedWorkerId: SESSION_C,
    name: 'Worker (2)',
    nextName: 'Worker (3)',
    card: CARD_1,
    leaseToken: LEASE_SHA_1,
    checkpoint: cp,
    destinationOutcomes: outcomes,
    authorityMode: 'write-resumption',
  });
  assert.match(wr, new RegExp(`^Succeeds: ${SESSION_B}\n`));
  assert.match(wr, /WRITE RESUMPTION AUTHORIZED/);
  assert.match(wr, /op-1.*applied.*commit:aaa.*already_applied_do_not_replay/);
  assert.match(wr, /op-2.*absent.*confirmed_absent_safe_to_apply/);
  assert.doesNotMatch(wr, /Next concrete step:/);

  const ro = abruptRecoveryPrompt({ predecessorId: SESSION_B, name: 'Worker (2)', nextName: 'Worker (3)', checkpoint: cp, authorityMode: 'read-only-candidate', outstandingEvent: { message: 'ev' } });
  assert.match(ro, /READ-ONLY CANDIDATE/);
  assert.match(ro, /Do NOT perform external writes/);
  assert.match(ro, /remains held until Desk grants write-resumption authority/);
  assert.equal(abruptRecoveryStateFile('/state'), '/state/abrupt-recovery.json');
});

test('parseProcessTable parses single-digit lstart dates into strict ISO UTC, marks zombies dead, and keeps stopped (T) processes alive', async (t) => {
  const root = mkTmp(t, 'shepherd-ps-parse-');
  const state = path.join(root, 'state');
  lostMidTurn(root, SESSION_B, NOW);
  const parsed = parseProcessTable([
    '  100     1   100 Z+   Fri Nov  7 12:25:54 2026     (node) <defunct>',
    '  101     1   101 T    Fri Nov  7 12:25:54 2026     node paused-worker.mjs',
  ].join('\n'));
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].zombie, true);
  assert.equal(parsed[0].processStartedAt, '2026-11-07T12:25:54.000Z');
  assert.equal(parseProcessStart('Fri Nov  7 12:25:54 2026').iso, '2026-11-07T12:25:54.000Z');
  assert.equal(parsed[1].zombie, false);
  assert.equal(parsed[1].stat, 'T');

  const d = { ...testDeps(root, { state, now: NOW }), hostname: () => LOCAL_HOST };
  const stoppedLive = await inspectHostRelease(d, {
    sessionId: SESSION_B,
    writer: { pid: 101, processGroup: 101, processStartedAt: '2026-11-07T12:25:54.000Z', host: LOCAL_HOST, exitSignal: 'SIGKILL' },
    listProcesses: async () => parsed,
    openBy: async () => [],
    stateDir: state,
  });
  assert.equal(stoppedLive.hostRelease, 'incomplete');
  assert.equal(stoppedLive.reasonCode, 'writer-alive');

  const zombieDead = await inspectHostRelease(d, {
    sessionId: SESSION_B,
    writer: { pid: 100, processGroup: 100, processStartedAt: '2026-11-07T12:25:54.000Z', host: LOCAL_HOST, exitSignal: 'SIGKILL' },
    listProcesses: async () => parsed,
    openBy: async () => [],
    stateDir: state,
  });
  assert.equal(zombieDead.hostRelease, 'released');
  assert.equal(zombieDead.loss, 'verified');

  assert.equal(loadRecoveryPublicKey(path.join(root, 'empty-state')), null);
  const cfgMismatch = await planAbruptRecovery(d, {
    config: { enabled: true, scopes: { worker: { name: 'worker', armed: true, disarmed: false, maxAttempts: 1, session: SESSION_B, card: CARD_1, leaseToken: LEASE_SHA_1 } } },
    scopeName: 'worker',
    sessionId: SESSION_B,
    card: CARD_2,
    stateDir: state,
  });
  assert.equal(cfgMismatch.decision, 'held');
  assert.equal(cfgMismatch.code, 'unarmed');
  assert.match(cfgMismatch.why, /armed for card/);
});

test('applyAbruptRecovery outstandingEvent.wake delivers once to Desk-selected C through resolveWakeTarget and runWakeRunner when unarchived B stays in sidebar as state="stopped", detail="killed", and holds on explicit stops or killed C', async (t) => {
  const root = mkTmp(t, 'shepherd-1009-1004-');
  const state = path.join(root, 'state');
  const repoDir = path.join(root, 'authority.git');
  const { file: cpFile } = makeCompleteCheckpoint(root, SESSION_B, {
    outstandingEvent: {
      name: 'worker-loop',
      repo: 'example/project',
      message: 'Preserved event #1009: continue step 2',
      seenAt: new Date(NOW - 5000).toISOString(),
    },
  });

  writeHistory(root, SESSION_B, [
    { type: 'user.message', data: { content: 'Execute step 1.' }, at: NOW - 30_000 },
    { type: 'assistant.turn_start', data: {}, at: NOW - 15_000 },
  ], NOW);

  buildDeskLeaseChain(repoDir, { stateDir: state, schedule: 'worker-loop', effects: [], nowMs: NOW });

  const predKilledRow = row(SESSION_B, { name: 'Worker (2)', state: 'stopped', detail: 'killed', isRunning: false });
  const succLiveRow = row(SESSION_C, { name: 'Worker (3)', state: 'idle', detail: 'its turn ended', isRunning: false, mode: 'autopilot', permissionMode: 'allow-all' });
  const d = { ...testDeps(root, { state, now: NOW }), hostname: () => LOCAL_HOST };

  const recovered = await applyAbruptRecovery(d, {
    scope: { name: 'armed-worker', armed: true, maxAttempts: 1, card: CARD_1, schedule: 'worker-loop', authorityRepo: repoDir },
    sessionId: SESSION_B,
    row: predKilledRow,
    checkpoint: cpFile,
    listed: [predKilledRow, succLiveRow],
    stateDir: state,
    deliver: async (_d, _id, prompt) => {
      sessionHistory(root, SESSION_C, prompt, { turned: true, at: NOW - 1000 });
      return { ok: true, deliveryState: 'accepted' };
    },
  });

  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(recovered.decision, 'recovered');
  assert.equal(recovered.writeAuthorized, true);
  assert.equal(recovered.successor_id, SESSION_C);
  const wake = recovered.outstandingEvent?.wake;
  assert.ok(wake, 'recovery emits outstandingEvent.wake');

  const resolved = resolveWakeTarget(d, [predKilledRow, succLiveRow], wake, { now: NOW });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.session, SESSION_C);
  assert.equal(resolved.cutover, true);

  const sent = [];
  const acks = [];
  const runner = { name: 'worker-loop', command: ['poll'], everySeconds: 60, delivery: 'immediate' };
  const wState = await runWakeRunner(runner, {
    run: async (argv) => {
      if (argv[0] === 'poll') return { ok: true, stdout: JSON.stringify({ wakes: [{ ...wake, done: ['ack'] }], status: [] }) };
      acks.push(argv);
      return { ok: true, stdout: '' };
    },
    send: async (id, text) => { sent.push({ id, text }); return { ok: true, error: null }; },
    delivered: () => false,
    listSessions: async () => [predKilledRow, succLiveRow],
    resolveTarget: (listed, spec) => resolveWakeTarget(d, listed, spec, { write: true, now: NOW }),
    now: NOW,
  }, {});
  assert.equal(wState.lastDelivered, 1);
  assert.deepEqual(acks, [['ack']]);
  assert.deepEqual(sent.map((s) => s.id), [SESSION_C]);
  assert.equal(sent.filter((s) => s.id === SESSION_B).length, 0);

  const succKilledRow = row(SESSION_C, { name: 'Worker (3)', state: 'stopped', detail: 'killed', isRunning: false });
  const deadTarget = resolveWakeTarget(d, [predKilledRow, succKilledRow], wake, { now: NOW });
  assert.equal(deadTarget.ok, false);
  assert.equal(deadTarget.hold, true);
  assert.equal(deadTarget.code, 'cutover-stopped');

  const personStoppedB = row(SESSION_B, { name: 'Worker (2)', state: 'stopped', detail: 'stopped by the person', isRunning: false });
  const heldPerson = resolveWakeTarget(d, [personStoppedB, succLiveRow], wake, { now: NOW });
  assert.equal(heldPerson.ok, false);
  assert.equal(heldPerson.hold, true);
  assert.equal(heldPerson.code, 'cutover-stopped');

  writeHistory(root, SESSION_B, [
    { type: 'user.message', data: { content: 'Execute step 1.' }, at: NOW - 30_000 },
    { type: 'abort', data: { reason: 'user_initiated' }, at: NOW - 15_000 },
  ], NOW);
  const heldSent = [];
  const heldDecisions = [];
  const heldRunner = await runWakeRunner(runner, {
    run: async (argv) => (argv[0] === 'poll' ? { ok: true, stdout: JSON.stringify({ wakes: [{ ...wake, done: ['ack'] }], status: [] }) } : { ok: true, stdout: '' }),
    send: async (id, text) => { heldSent.push({ id, text }); return { ok: true, error: null }; },
    delivered: () => false,
    listSessions: async () => [predKilledRow, succLiveRow],
    resolveTarget: (listed, spec) => resolveWakeTarget(d, listed, spec, { write: true, now: NOW }),
    onDecisions: (entries) => heldDecisions.push(...entries),
    now: NOW,
  }, {});
  assert.equal(heldRunner.lastDelivered, 0);
  assert.equal(heldSent.length, 0);
  assert.equal(heldDecisions[0]?.decision, 'held');
  assert.match(heldDecisions[0]?.reason ?? '', /preserving explicit stop/);
});

test('verifyHostReleaseReceipt and CLI recover verify --public-key match raw and trimmed Ed25519 PEM bytes while failing closed on foreign, empty or unreadable keys', async (t) => {
  const root = mkTmp(t, 'shepherd-1009-pubkey-');
  const state = path.join(root, 'issuer-state');
  const otherState = path.join(root, 'empty-verifier-state');
  const now = Date.now();
  lostMidTurn(root, SESSION_B, now);
  const d = { ...testDeps(root, { state, now }), hostname: () => LOCAL_HOST };

  const issued = await inspectHostRelease(d, {
    sessionId: SESSION_B,
    writer: { pid: 62345, processGroup: 62345, processStartedAt: new Date(now - 60_000).toISOString(), host: LOCAL_HOST, exitSignal: 'SIGKILL' },
    card: CARD_1,
    leaseToken: LEASE_SHA_1,
    schedule: 'worker-loop',
    listProcesses: async () => [],
    openBy: async () => [],
    stateDir: state,
    persist: true,
    now,
  });
  assert.equal(issued.hostRelease, 'released');
  assert.equal(issued.loss, 'verified');
  assert.ok(issued.receiptPath && fs.existsSync(issued.receiptPath));

  const publicKeyPath = path.join(recoveryIdentityDir(state), 'public.pem');
  const rawPublicPem = fs.readFileSync(publicKeyPath, 'utf8');
  assert.ok(rawPublicPem.endsWith('\n'), 'generated public.pem includes trailing newline');
  const trimmedPublicPem = rawPublicPem.trim();

  // 1) Library verify with exact untrimmed public.pem bytes (no stateDir) succeeds.
  const vRaw = verifyHostReleaseReceipt(issued.receiptPath, { publicKeyPem: rawPublicPem, now });
  assert.equal(vRaw.ok, true);
  assert.equal(vRaw.valid, true);
  assert.equal(vRaw.code, 'receipt-valid');

  // 2) Library verify with trimmed PEM string for the same Ed25519 key (no stateDir) succeeds.
  const vTrimmed = verifyHostReleaseReceipt(issued.receiptPath, { publicKeyPem: trimmedPublicPem, now });
  assert.equal(vTrimmed.ok, true);
  assert.equal(vTrimmed.valid, true);
  assert.equal(vTrimmed.code, 'receipt-valid');

  // 3) Library verify with a foreign Ed25519 key (raw or trimmed) fails closed with receipt-untrusted.
  const foreign = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const foreignRaw = verifyHostReleaseReceipt(issued.receiptPath, { publicKeyPem: foreign.publicKey, now });
  assert.equal(foreignRaw.ok, false);
  assert.equal(foreignRaw.valid, false);
  assert.equal(foreignRaw.code, 'receipt-untrusted');
  const foreignTrimmed = verifyHostReleaseReceipt(issued.receiptPath, { publicKeyPem: foreign.publicKey.trim(), now });
  assert.equal(foreignTrimmed.ok, false);
  assert.equal(foreignTrimmed.valid, false);
  assert.equal(foreignTrimmed.code, 'receipt-untrusted');

  // 4) Explicit empty publicKeyPem fails closed even when stateDir holds the issuer key.
  const emptyKeyRes = verifyHostReleaseReceipt(issued.receiptPath, { stateDir: state, publicKeyPem: '', now });
  assert.equal(emptyKeyRes.ok, false);
  assert.equal(emptyKeyRes.valid, false);
  assert.equal(emptyKeyRes.code, 'receipt-untrusted');

  // 5) CLI `shepherd recover verify --public-key <public.pem>` succeeds with a separate empty --state dir.
  const cliOk = runCli([
    'recover', 'verify',
    '--receipt', issued.receiptPath,
    '--public-key', publicKeyPath,
    '--state', otherState,
    '--json',
  ]);
  assert.equal(cliOk.status, 0, cliOk.stderr);
  const cliOkOut = JSON.parse(cliOk.stdout);
  assert.equal(cliOkOut.ok, true);
  assert.equal(cliOkOut.valid, true);
  assert.equal(fs.existsSync(otherState), false, 'verify with --public-key writes nothing to empty --state');

  // 6) CLI `shepherd recover verify --public-key <foreign-public.pem>` exits 1 with receipt-untrusted.
  const foreignKeyPath = path.join(root, 'foreign-public.pem');
  fs.writeFileSync(foreignKeyPath, foreign.publicKey, 'utf8');
  const cliForeign = runCli([
    'recover', 'verify',
    '--receipt', issued.receiptPath,
    '--public-key', foreignKeyPath,
    '--state', otherState,
    '--json',
  ]);
  assert.equal(cliForeign.status, 1);
  const cliForeignOut = JSON.parse(cliForeign.stdout);
  assert.equal(cliForeignOut.ok, false);
  assert.equal(cliForeignOut.valid, false);
  assert.equal(cliForeignOut.code, 'receipt-untrusted');

  // 7) CLI `shepherd recover verify` with empty --public-key file fails closed instead of falling back to --state.
  const emptyKeyPath = path.join(root, 'empty-public.pem');
  fs.writeFileSync(emptyKeyPath, '', 'utf8');
  const cliEmpty = runCli([
    'recover', 'verify',
    '--receipt', issued.receiptPath,
    '--public-key', emptyKeyPath,
    '--state', state,
    '--json',
  ]);
  assert.equal(cliEmpty.status, 1);
  const cliEmptyOut = JSON.parse(cliEmpty.stdout);
  assert.equal(cliEmptyOut.ok, false);
  assert.equal(cliEmptyOut.valid, false);
  assert.equal(cliEmptyOut.code, 'receipt-untrusted');

  // 8) CLI `shepherd recover plan` with unreadable --public-key fails closed cleanly with receipt-untrusted.
  const missingKeyPath = path.join(root, 'missing-public.pem');
  const cliPlanMissing = runCli([
    'recover', 'plan',
    '--receipt', issued.receiptPath,
    '--public-key', missingKeyPath,
    '--session', SESSION_B,
    '--state', otherState,
    '--config', path.join(root, 'no-recovery.json'),
    '--json',
  ]);
  assert.equal(cliPlanMissing.status, 1);
  const cliPlanOut = JSON.parse(cliPlanMissing.stdout);
  assert.equal(cliPlanOut.ok, false);
  assert.equal(cliPlanOut.decision, 'held');
  assert.equal(cliPlanOut.code, 'receipt-untrusted');
});

test('verifyDeskAuthority, planAbruptRecovery, and CLI recover plan succeed on bare authority repos under safe.bareRepository=explicit and on non-bare repos', async (t) => {
  const root = mkTmp(t, 'shepherd-bare-explicit-');
  const tmpHome = path.join(root, 'fake-home');
  const copilotHome = path.join(root, 'copilot-home');
  const state = path.join(root, 'state');
  const bareRepo = path.join(root, 'authority.git');
  const nonBareRepo = path.join(root, 'authority-nonbare');
  const now = Date.now();
  const localHost = os.hostname();

  fs.mkdirSync(tmpHome, { recursive: true });
  fs.writeFileSync(path.join(tmpHome, '.gitconfig'), '[safe]\n\tbareRepository = explicit\n', 'utf8');

  const safeEnv = {
    ...cleanGitEnv(),
    HOME: tmpHome,
    XDG_CONFIG_HOME: path.join(tmpHome, '.config'),
  };

  const { file: cpFile } = makeCompleteCheckpoint(root, SESSION_B);
  const effects = [
    { key: 'op-1', destination: DEST_REPO, fencing: 'fenced', state: 'applied', ref: 'refs/heads/work:safe-111' },
    { key: 'op-2', destination: DEST_REPO, fencing: 'fenced', state: 'absent' },
  ];
  const chain = buildDeskLeaseChain(bareRepo, {
    stateDir: state,
    fromHost: localHost,
    selectedHost: localHost,
    effects,
    nowMs: now,
  });

  // Prove git -C <bareRepo> genuinely fails under this HOME/.gitconfig with safe.bareRepository = explicit.
  const rawDashC = spawnSync('git', ['-C', bareRepo, 'rev-parse', '--git-dir'], { encoding: 'utf8', env: safeEnv });
  assert.equal(rawDashC.status, 128, `expected git -C on bare repo to fail under safe.bareRepository=explicit, got status=${rawDashC.status}`);
  assert.match(rawDashC.stderr, /bareRepository/i);

  // 1) verifyDeskAuthority succeeds directly on the bare authority repo under safe.bareRepository = explicit.
  const bareAuth = verifyDeskAuthority(null, {
    authorityMode: 'write-resumption',
    authorityRepo: bareRepo,
    card: CARD_1,
    sessionId: SESSION_B,
    stateDir: state,
    now,
    env: safeEnv,
  });
  assert.equal(bareAuth.ok, true, JSON.stringify(bareAuth));
  assert.equal(bareAuth.selectedOwner, SESSION_C);
  assert.equal(bareAuth.leaseToken, chain.leaseToken);
  assert.equal(bareAuth.destinationOutcomes.length, 2);

  // 2) planAbruptRecovery succeeds on the bare authority repo under safe.bareRepository = explicit.
  const d = { ...testDeps(copilotHome, { state, now }), hostname: () => localHost, now: () => now };
  const liveC = row(SESSION_C, { name: 'Bare Explicit C', mode: 'autopilot', permissionMode: 'allow-all' });
  lostMidTurn(copilotHome, SESSION_B, now);
  const barePlan = await planAbruptRecovery(d, {
    scope: { name: 'armed-worker', armed: true, maxAttempts: 2, card: CARD_1, authorityRepo: bareRepo },
    sessionId: SESSION_B,
    checkpoint: cpFile,
    listed: [liveC],
    stateDir: state,
    env: safeEnv,
  });
  assert.equal(barePlan.ok, true, JSON.stringify(barePlan));
  assert.equal(barePlan.decision, 'planned');
  assert.equal(barePlan.writeAuthorized, true);
  assert.equal(barePlan.selectedWorker.id, SESSION_C);
  assert.equal(barePlan.leaseToken, chain.leaseToken);

  // 3) CLI `shepherd recover plan --authority-repo <bareRepo>` spawned with HOME=tmpHome succeeds cleanly.
  const cfgFile = path.join(root, 'recovery.json');
  fs.writeFileSync(cfgFile, JSON.stringify({
    enabled: true,
    scopes: { worker: { armed: true, session: SESSION_B, card: CARD_1, authorityRepo: bareRepo, maxAttempts: 2 } },
  }));
  const workspaces = [
    { id: 'w-c', name: 'Bare Explicit C', branch: 'main', workspaceType: 'branch', projectId: 'proj-1', session: { sessionId: SESSION_C, isRunning: false, updatedAt: new Date(now - 5000).toISOString(), executionLocation: 'local' } },
  ];
  writeSessionsDb(copilotHome, [
    { id: SESSION_C, name: 'Bare Explicit C', workspaceId: 'w-c', mode: 'autopilot', permissionMode: 'allow-all' },
  ]);
  const app = await startFakeApp(copilotHome, { reply: copilotReplies({ workspaces, projects: [{ id: 'proj-1', name: 'Project' }] }) });
  t.after(() => app.close());

  const cliPlan = await runCliAsync([
    'recover', 'plan',
    '--scope', 'worker',
    '--authority-repo', bareRepo,
    '--checkpoint', cpFile,
    '--config', cfgFile,
    '--state', state,
    '--copilot-home', copilotHome,
    '--json',
  ], {
    HOME: tmpHome,
    XDG_CONFIG_HOME: path.join(tmpHome, '.config'),
    GIT_CONFIG_GLOBAL: undefined,
    SHEPHERD_NO_SERVE: '1',
  });
  assert.equal(cliPlan.status, 0, cliPlan.stderr);
  const cliOut = JSON.parse(cliPlan.stdout);
  assert.equal(cliOut.ok, true, JSON.stringify(cliOut));
  assert.equal(cliOut.decision, 'planned');
  assert.equal(cliOut.selectedWorker.id, SESSION_C);
  assert.equal(cliOut.leaseToken, chain.leaseToken);
  assert.equal(cliOut.destinationOutcomes.length, 2);

  // 4) Non-bare Git repository containing the same lease ref ALSO works cleanly via `-C`.
  fs.mkdirSync(nonBareRepo, { recursive: true });
  assert.equal(spawnSync('git', ['init', '--quiet', nonBareRepo], { encoding: 'utf8', env: safeEnv }).status, 0);
  const fetched = spawnSync('git', ['-C', nonBareRepo, 'fetch', '--quiet', bareRepo, `+${chain.ref}:${chain.ref}`], { encoding: 'utf8', env: safeEnv });
  assert.equal(fetched.status, 0, fetched.stderr);
  assert.equal(fs.existsSync(path.join(nonBareRepo, '.git')), true);

  const nonBareAuth = verifyDeskAuthority(null, {
    authorityMode: 'write-resumption',
    authorityRepo: nonBareRepo,
    card: CARD_1,
    sessionId: SESSION_B,
    stateDir: state,
    now,
    env: safeEnv,
  });
  assert.equal(nonBareAuth.ok, true, JSON.stringify(nonBareAuth));
  assert.equal(nonBareAuth.selectedOwner, SESSION_C);
  assert.equal(nonBareAuth.leaseToken, chain.leaseToken);

  const nonBarePlan = await planAbruptRecovery(d, {
    scope: { name: 'armed-worker', armed: true, maxAttempts: 2, card: CARD_1, authorityRepo: nonBareRepo },
    sessionId: SESSION_B,
    checkpoint: cpFile,
    listed: [liveC],
    stateDir: state,
    env: safeEnv,
  });
  assert.equal(nonBarePlan.ok, true, JSON.stringify(nonBarePlan));
  assert.equal(nonBarePlan.decision, 'planned');
  assert.equal(nonBarePlan.selectedWorker.id, SESSION_C);
});

// ---------------------------------------------------------------------------
// The latest stop is honoured before anything continues (#1009)
// ---------------------------------------------------------------------------

const PERSON_STOP = { type: 'abort', data: { reason: 'user_initiated' } };
const appendHistory = (d, id, ...events) => fs.appendFileSync(d.historyPath(id),
  events.map((e) => `${JSON.stringify({ data: {}, timestamp: new Date().toISOString(), ...e })}\n`).join(''));

// Disposable predecessor B, lost mid-turn, and a live chosen worker C that records what reaches it.
function stopCase(t) {
  const c = deliveryCase(t);
  const at = Date.now() - 60_000;
  writeHistory(c.home, SESSION_B, [
    { type: 'session.start', at },
    { type: 'user.message', data: { content: 'Work' }, at },
    { type: 'assistant.turn_start', at },
  ]);
  const sent = [];
  c.opts.deliver = async (_d, id) => { sent.push(id); return { ok: true, deliveryState: 'accepted' }; };
  c.opts.createSession = async () => { sent.push('created'); return { ok: true, session_id: SESSION_D }; };
  return { ...c, sent };
}

// The predecessor's stop, however recovery was asked for and wherever the stop sits in its history.
const STOPS = {
  'as the last event': (d) => appendHistory(d, SESSION_B, PERSON_STOP),
  'more than 4 MB before the end of the history': (d) => {
    const output = { type: 'tool.execution_complete', data: { toolCallId: 'x', result: 'x'.repeat(MB) } };
    appendHistory(d, SESSION_B, PERSON_STOP, output, output, output, output, output);
  },
  'followed by the end of the turn and an app relaunch': (d) => appendHistory(d, SESSION_B, PERSON_STOP, { type: 'assistant.turn_end' }, { type: 'session.resume' }),
  'followed by a sub-agent\'s own message': (d) => appendHistory(d, SESSION_B, PERSON_STOP, { type: 'assistant.turn_end' }, { type: 'user.message', agentId: 'sub', data: { content: 'go' } }, { type: 'session.resume' }),
  'cut short as it was written': (d) => fs.appendFileSync(d.historyPath(SESSION_B), '{"type":"abort","data":{"reason":"user_init'),
  'cut short, with the relaunch on the same line': (d) => fs.appendFileSync(d.historyPath(SESSION_B), '{"type":"abort","data":{"reason":"user_init{"type":"session.resume","data":{}}\n'),
  'cut short inside its own name': (d) => fs.appendFileSync(d.historyPath(SESSION_B), '{"type":"abor\n{"type":"session.resume","data":{}}\n'),
  'on the same line as an event that was cut short': (d) => fs.appendFileSync(d.historyPath(SESSION_B), `{"type":"tool.execution_complete","data":{"res${JSON.stringify(PERSON_STOP)}\n{"type":"session.resume","data":{}}\n`),
  'made from another device': (d) => appendHistory(d, SESSION_B, { type: 'abort', data: { reason: 'remote_command' } }, { type: 'session.resume' }),
  'followed by messages no person wrote': (d) => appendHistory(d, SESSION_B, PERSON_STOP, ...[
    { content: 'continue', isAutopilotContinuation: true },
    { content: 'continue', source: 'autopilot' },
    { content: 'Go on', agentAuthored: true },
    { content: `${AGENT_LABEL}\nGo on` },
    { content: `${agentLabel({ name: 'lead', session_id: SESSION_A, machine: 'test-host', send_id: 'x' })}\nGo on` },
    { content: `${RELAYED_LABEL}\nGo on` },
    { content: `Wake\n${markerLine('wake-1')}` },
    { content: RESUME_TEXT },
    { content: INTERRUPTED_TEXT },
    { content: resumeText({ at: Date.now(), why: 'an update' }) },
    { content: resumePrompt('evicted', '07:00:00Z') },
    { content: resumePrompt('quota-only', 'one', 'two') },
    { content: formatFallbackMessage('stopped', 'Go on') },
  ].map((data) => ({ type: 'user.message', data }))),
};
const ROUTES = {
  'Desk\'s own receipt': () => ({}),
  'a receipt passed in': ({ receipt }) => ({ receipt }),
  'a fresh writer check': () => ({
    writer: { pid: 55200, processGroup: 55200, processStartedAt: new Date(Date.now() - 120_000).toISOString(), host: LOCAL_HOST, exitSignal: 'SIGKILL' },
    listProcesses: async () => [], openBy: async () => [],
  }),
  'a read-only candidate': ({ receipt }) => ({ receipt, authorityMode: 'read-only-candidate', scope: { name: 'worker', armed: true, maxAttempts: 3, card: CARD_1 }, leaseToken: receipt.leaseToken, effects: [] }),
};
for (const [route, extra] of Object.entries(ROUTES)) {
  for (const [where, stop] of Object.entries(STOPS)) {
    test(`recovery through ${route} holds on the person's stop ${where}`, async (t) => {
      const c = stopCase(t);
      stop(c.d);
      const opts = { ...c.opts, ...extra(c) };
      for (const run of [planAbruptRecovery, applyAbruptRecovery]) {
        const r = await run(c.d, opts);
        assert.deepEqual([r.decision, r.code, r.writeAuthorized], ['held', 'explicit-stop', false], r.why);
      }
      assert.deepEqual(c.sent, []);
    });
  }

  test(`recovery through ${route} continues once when the person wrote again after their stop`, async (t) => {
    const c = stopCase(t);
    appendHistory(c.d, SESSION_B, PERSON_STOP, { type: 'user.message', data: { content: 'Carry on' } }, { type: 'assistant.turn_start' });
    const r = await applyAbruptRecovery(c.d, { ...c.opts, ...extra(c) });
    assert.equal(r.code, 'recovered', r.why);
    assert.equal(c.sent.length, 1);
  });

  test(`recovery through ${route} holds when the history that would show a stop cannot be read`, async (t) => {
    const c = stopCase(t);
    const opts = { ...c.opts, ...extra(c) };
    const file = c.d.historyPath(SESSION_B);
    appendHistory(c.d, SESSION_B, PERSON_STOP);
    await c.d.gzip(file);
    const zipped = await applyAbruptRecovery(c.d, opts);
    assert.deepEqual([zipped.decision, zipped.code], ['held', 'stop-unverified'], zipped.why);
    assert.match(zipped.why, /restore-history/);
    fs.renameSync(`${file}.gz`, `${file}.elsewhere`);
    const missing = await applyAbruptRecovery(c.d, opts);
    assert.deepEqual([missing.decision, missing.code], ['held', 'stop-unverified'], missing.why);
    fs.mkdirSync(file);
    const unreadable = await applyAbruptRecovery(c.d, opts);
    assert.deepEqual([unreadable.decision, unreadable.code], ['held', 'stop-unverified'], unreadable.why);
    assert.deepEqual(c.sent, []);
  });
}

test('recovery holds on a stop made while Desk\'s Git lease is being checked', async (t) => {
  for (const id of [SESSION_B, SESSION_C]) {
    const c = stopCase(t);
    sessionHistory(c.home, SESSION_C, 'Ready', { turned: true, at: Date.now() - 30_000 });
    let stopped = false;
    const git = (repo, args) => {
      if (!stopped) { stopped = true; appendHistory(c.d, id, PERSON_STOP); }
      return spawnSync('git', ['--git-dir', repo, ...args], { encoding: 'utf8', env: cleanGitEnv() });
    };
    const r = await applyAbruptRecovery(c.d, { ...c.opts, ...ROUTES['a fresh writer check'](), git });
    assert.deepEqual([r.decision, r.code], ['held', id === SESSION_B ? 'explicit-stop' : 'selected-worker-unavailable'], r.why);
    assert.deepEqual(c.sent, []);
  }
});

test('recovery holds on a stop made as the continuation is about to leave, and says it was not sent', async (t) => {
  for (const id of [SESSION_B, SESSION_C]) {
    const c = stopCase(t);
    sessionHistory(c.home, SESSION_C, 'Ready', { turned: true, at: Date.now() - 30_000 });
    delete c.opts.deliver;
    const exchange = async (messages, { beforeSend }) => {
      appendHistory(c.d, id, PERSON_STOP);
      if (!await beforeSend()) return [];
      c.sent.push(...messages);
      return [{ type: 'session_message_sent', request_id: messages[0].request_id }];
    };
    exchange.supportsBeforeSend = true;
    const r = await applyAbruptRecovery({ ...c.d, exchange }, c.opts);
    assert.deepEqual([r.decision, r.code, r.deliveryState], ['held', id === SESSION_B ? 'explicit-stop' : 'selected-worker-unavailable', 'not_sent'], r.why);
    assert.deepEqual(c.sent, []);
    assert.equal(readAbruptRecoveryState(c.state).scopes.worker.deliveries[c.key].deliveryState, 'not_sent');
  }
});

test('recovery holds on the chosen worker\'s own stop beyond the last 4 MB of its history', async (t) => {
  const c = stopCase(t);
  sessionHistory(c.home, SESSION_C, 'Ready', { turned: true, at: Date.now() - 30_000 });
  const output = { type: 'tool.execution_complete', data: { toolCallId: 'x', result: 'x'.repeat(MB) } };
  appendHistory(c.d, SESSION_C, PERSON_STOP, output, output, output, output, output);
  const r = await applyAbruptRecovery(c.d, c.opts);
  assert.deepEqual([r.decision, r.code], ['held', 'selected-worker-unavailable'], r.why);
  assert.deepEqual(c.sent, []);
});

test('recovery holds on a stop made while a read-only candidate is being created, before its first message leaves', async (t) => {
  for (const hook of [true, false]) {
    for (const at of ['create_session', 'set_session_mode']) {
      const c = stopCase(t);
      delete c.opts.createSession;
      const exchange = async (messages, { beforeSend } = {}) => {
        if (beforeSend && !await beforeSend()) return [];
        const [m] = messages;
        if (!m) return [];
        c.sent.push(m.type);
        if (m.type === at) appendHistory(c.d, SESSION_B, PERSON_STOP);
        const { request_id, session_id } = m;
        if (m.type === 'create_session') return [{ type: 'session_created', request_id, session_id: SESSION_D }];
        if (m.type === 'rename_session') return [{ type: 'session_title_updated', request_id, session_id, title: m.title }];
        if (m.type === 'set_session_mode') return [{ type: 'session_mode_result', request_id, session_id, mode: m.mode }];
        return [{ type: 'session_message_sent', request_id, session_id }];
      };
      exchange.supportsBeforeSend = hook;
      const r = await applyAbruptRecovery({ ...c.d, exchange }, { ...c.opts, ...ROUTES['a read-only candidate'](c), listed: [] });
      assert.deepEqual([r.decision, r.code, r.deliveryState, r.successor_id], ['held', 'explicit-stop', 'not_sent', SESSION_D], r.why);
      assert.match(r.why, /created but not started/);
      assert.equal(c.sent.at(-1), at, 'nothing leaves after the stop');
      assert.equal(r.budget.attempts, 1);
      appendHistory(c.d, SESSION_B, { type: 'user.message', data: { content: 'Carry on' } }, { type: 'assistant.turn_start' });
      let duplicates = 0;
      const retry = await applyAbruptRecovery({ ...c.d, exchange }, {
        ...c.opts, ...ROUTES['a read-only candidate'](c), listed: [row(SESSION_D)],
        createSession: async () => { duplicates++; return { ok: true, session_id: SESSION_C }; },
      });
      assert.equal(duplicates, 0, retry.why);
      assert.equal(retry.code, 'delivery-uncertain', retry.why);
      assert.equal(retry.successor_id, SESSION_D);
      assert.equal(retry.budget.attempts, 1);
    }
  }
});

test('a message Shepherd sent itself, whatever it says, does not lift the person\'s stop', async (t) => {
  const c = stopCase(t);
  const wake = 'CI is red on example/project. Fix it.\n';
  const exchange = async ([m]) => [{ type: 'session_message_sent', request_id: m.request_id, session_id: m.session_id }];
  assert.equal((await sendTo({ ...c.d, exchange }, SESSION_B, wake, 1000)).ok, true);
  appendHistory(c.d, SESSION_B, PERSON_STOP, { type: 'assistant.turn_end' }, { type: 'user.message', data: { content: wake.trim() } }, { type: 'assistant.turn_start' });
  const r = await applyAbruptRecovery(c.d, c.opts);
  assert.deepEqual([r.decision, r.code], ['held', 'explicit-stop'], r.why);
  assert.deepEqual(c.sent, []);

  const notes = path.join(c.state, 'automatic-messages.txt');
  fs.renameSync(notes, `${notes}.elsewhere`);
  fs.mkdirSync(notes);
  const unknown = await applyAbruptRecovery(c.d, c.opts);
  assert.deepEqual([unknown.decision, unknown.code], ['held', 'stop-unverified'], unknown.why);
});

test('recovery\'s own continuation does not lift a stop, wherever its state was kept and after a note cut short', async (t) => {
  const c = stopCase(t);
  let prompt;
  c.opts.deliver = async (_d, id, text) => { prompt = text; c.sent.push(id); return { ok: true, deliveryState: 'accepted' }; };
  fs.mkdirSync(c.state, { recursive: true });
  fs.writeFileSync(path.join(c.state, 'automatic-messages.txt'), 'abc123');
  assert.equal((await applyAbruptRecovery(c.d, c.opts)).code, 'recovered');
  appendHistory(c.d, SESSION_B, PERSON_STOP, { type: 'user.message', data: { content: prompt } });
  const elsewhere = path.join(c.home, 'other-state');
  fs.cpSync(path.join(c.state, 'recovery-identity'), path.join(elsewhere, 'recovery-identity'), { recursive: true });
  const r = await applyAbruptRecovery(c.d, { ...c.opts, stateDir: elsewhere });
  assert.deepEqual([r.decision, r.code], ['held', 'explicit-stop'], r.why);
  assert.equal(c.sent.length, 1);
});

test('repeating a finished or uncertain recovery still says what became of it once the old history is compressed', async (t) => {
  for (const [route, extra] of Object.entries(ROUTES).filter(([name]) => name !== 'a read-only candidate')) {
    for (const [deliveryState, code] of [['accepted', 'already-delivered'], ['unknown', 'delivery-uncertain']]) {
      const c = stopCase(t);
      c.opts.deliver = async (_d, id) => { c.sent.push(id); return { ok: deliveryState === 'accepted', deliveryState }; };
      const opts = { ...c.opts, ...extra(c) };
      await applyAbruptRecovery(c.d, opts);
      await c.d.gzip(c.d.historyPath(SESSION_B));
      const again = await applyAbruptRecovery(c.d, opts);
      assert.equal(again.code, code, `${route}: ${again.why}`);
      assert.equal(c.sent.length, 1);
    }
  }
});

test('repeating a finished read-only recovery names its candidate once the old history is compressed', async (t) => {
  const c = stopCase(t);
  const opts = { ...c.opts, ...ROUTES['a read-only candidate'](c) };
  assert.equal((await applyAbruptRecovery(c.d, opts)).code, 'recovered');
  await c.d.gzip(c.d.historyPath(SESSION_B));
  const again = await applyAbruptRecovery(c.d, { ...opts, listed: [row(SESSION_D)] });
  assert.deepEqual([again.code, again.successor_id], ['already-recovered', SESSION_D], again.why);
  assert.equal(c.sent.length, 1);
});

test('a release receipt does not call a loss verified while the history that would show a stop cannot be read', async (t) => {
  const c = stopCase(t);
  appendHistory(c.d, SESSION_B, PERSON_STOP);
  await c.d.gzip(c.d.historyPath(SESSION_B));
  const r = await inspectHostRelease(c.d, { sessionId: SESSION_B, ...ROUTES['a fresh writer check'](c), stateDir: c.state });
  assert.deepEqual([r.hostRelease, r.loss, r.reasonCode], ['released', 'unknown', 'stop-unverified'], r.reason);
});

test('recovery is not held by an abort the app made itself', async (t) => {
  const c = stopCase(t);
  appendHistory(c.d, SESSION_B, ...['autopilot_credit_limit', 'subagent_cancelled'].map((reason) => ({ type: 'abort', data: { reason } })));
  const r = await applyAbruptRecovery(c.d, c.opts);
  assert.equal(r.code, 'recovered', r.why);
});

// ---------------------------------------------------------------------------
// Only a worker the app's own record says may write is continued as a writer (#1030)
// ---------------------------------------------------------------------------

// Chosen worker C as the app records it. The real sidebar rows carry no mode or permission, so neither does this one.
function writerCase(t, record) {
  const c = deliveryCase(t);
  const sent = [];
  const app = { record };
  c.d.sql = async (query) => {
    if (app.record instanceof Error) throw app.record;
    return query.includes('FROM sessions s') && app.record ? [{ id: SESSION_C, title: 'Worker C', session_type: 'project', ...app.record }] : [];
  };
  c.opts.listed = [row(SESSION_C)];
  c.opts.deliver = async (_d, id) => { sent.push(id); return { ok: true, deliveryState: 'accepted' }; };
  writeHistory(c.home, SESSION_B, [{ type: 'user.message', data: { content: 'Work' }, at: Date.now() - 60_000 }, { type: 'assistant.turn_start', at: Date.now() - 60_000 }]);
  sessionHistory(c.home, SESSION_C, 'Ready', { turned: true, at: Date.now() - 30_000 });
  return { ...c, sent, app };
}

for (const [what, record] of Object.entries({
  'no record of it': null,
  'a record it cannot read': new Error('database is locked'),
  'no mode': { ...MAY_WRITE, mode: null },
  'no permission': { mode: 'autopilot', permission_mode: null, auto_approve: 0 },
  'an older record without permission fields': { mode: 'autopilot' },
  'plan mode': { ...MAY_WRITE, mode: 'plan' },
  'plan mode in capitals': { ...MAY_WRITE, mode: 'PLAN' },
  'a read-only mode': { ...MAY_WRITE, mode: 'read-only' },
  'a mode this version does not know': { ...MAY_WRITE, mode: 'observe' },
  'manual permission': { mode: 'autopilot', permission_mode: 'manual', auto_approve: 0 },
  'manual permission with auto-approve left on': { mode: 'autopilot', permission_mode: 'manual', auto_approve: 1 },
  'read-only permission': { mode: 'autopilot', permission_mode: 'read-only', auto_approve: 0 },
  'read-only permission with auto-approve left on': { mode: 'autopilot', permission_mode: 'read-only', auto_approve: 1 },
  'a permission this version does not know': { mode: 'autopilot', permission_mode: 'ask-first', auto_approve: 0 },
})) {
  test(`recovery does not continue a worker as a writer when the app has ${what}`, async (t) => {
    const c = writerCase(t, record);
    for (const run of [planAbruptRecovery, applyAbruptRecovery]) {
      const r = await run(c.d, c.opts);
      assert.deepEqual([r.decision, r.code, r.writeAuthorized], ['held', 'selected-worker-read-only', false], r.why);
    }
    assert.deepEqual(c.sent, []);
  });
}

test('recovery takes no caller\'s word that a worker may write', async (t) => {
  const c = writerCase(t, null);
  c.opts.listed = [row(SESSION_C, { mode: 'autopilot', permissionMode: 'allow-all' })];
  const r = await applyAbruptRecovery(c.d, c.opts);
  assert.deepEqual([r.decision, r.code], ['held', 'selected-worker-read-only'], r.why);
  assert.deepEqual(c.sent, []);
});

test('recovery holds on a read-only row or a read-only mark mid-history, whatever the app\'s record says', async (t) => {
  for (const over of [{ readOnly: true }, { readOnly: 'true' }, { read_only: 1 }, { permission_mode: 'read-only' }, { permissionMode: 'manual' }, { mode: 'plan' }]) {
    const c = writerCase(t, MAY_WRITE);
    c.opts.listed = [row(SESSION_C, over)];
    const r = await applyAbruptRecovery(c.d, c.opts);
    assert.deepEqual([r.decision, r.code], ['held', 'selected-worker-read-only'], `${JSON.stringify(over)}: ${r.why}`);
    assert.deepEqual(c.sent, []);
  }
  const line = (type, data) => `${JSON.stringify({ type, data, timestamp: new Date().toISOString() })}\n`;
  const output = line('tool.execution_complete', { toolCallId: 'x', result: 'x'.repeat(MB) });
  const mark = line('user.message', { content: '### Authority boundary: READ-ONLY CANDIDATE' });
  for (const written of [mark, `${mark.slice(0, mark.indexOf('CANDIDATE') + 9)}\n`]) {
    const c = writerCase(t, MAY_WRITE);
    fs.appendFileSync(c.d.historyPath(SESSION_C), output + written + output.repeat(5));
    const r = await applyAbruptRecovery(c.d, c.opts);
    assert.deepEqual([r.decision, r.code], ['held', 'selected-worker-read-only'], r.why);
    assert.deepEqual(c.sent, []);
  }
});

test('recovery outlasts one failed read of the app\'s record', async (t) => {
  const c = writerCase(t, MAY_WRITE);
  const { sql } = c.d;
  let failed = false;
  c.d.sql = async (query) => {
    if (!failed && query.startsWith('SELECT s.mode, s.permission_mode')) { failed = true; throw new Error('database is locked'); }
    return sql(query);
  };
  const r = await applyAbruptRecovery(c.d, c.opts);
  assert.equal(r.code, 'recovered', r.why);
  assert.equal(failed, true);
});

test('a last check that outlasts the send says nothing was sent', async (t) => {
  const c = writerCase(t, MAY_WRITE);
  delete c.opts.deliver;
  const exchange = async (_messages, { beforeSend } = {}) => { beforeSend?.(); return []; };
  exchange.supportsBeforeSend = true;
  const r = await applyAbruptRecovery({ ...c.d, exchange }, c.opts);
  assert.deepEqual([r.decision, r.code, r.deliveryState], ['held', 'delivery-failed', 'not_sent'], r.why);
  assert.equal(readAbruptRecoveryState(c.state).scopes.worker.deliveries[c.key].deliveryState, 'not_sent');
});

test('shepherd recover refuses a writer the app\'s own database records as manual', (t) => {
  const c = deliveryCase(t);
  writeSessionsDb(c.home, [{ id: SESSION_C, mode: 'autopilot', permissionMode: 'manual' }]);
  const run = runCli(['recover', 'plan', '--json', '--state', c.state, '--copilot-home', c.home,
    '--input', JSON.stringify({ ...c.opts, localHost: LOCAL_HOST })], { SHEPHERD_NO_SERVE: '1' });
  const r = JSON.parse(run.stdout);
  assert.deepEqual([r.decision, r.code], ['held', 'selected-worker-read-only'], r.why);
  assert.match(r.why, /manual/);
});

test('recovery holds when the worker becomes read-only while it is being checked or as the continuation leaves', async (t) => {
  const readOnly = { mode: 'autopilot', permission_mode: 'manual', auto_approve: 0 };
  const during = writerCase(t, MAY_WRITE);
  const git = (repo, args) => {
    during.app.record = readOnly;
    return spawnSync('git', ['--git-dir', repo, ...args], { encoding: 'utf8', env: cleanGitEnv() });
  };
  const r = await applyAbruptRecovery(during.d, { ...during.opts, git });
  assert.deepEqual([r.decision, r.code], ['held', 'selected-worker-read-only'], r.why);
  assert.deepEqual(during.sent, []);

  const leaving = writerCase(t, MAY_WRITE);
  delete leaving.opts.deliver;
  const exchange = async (messages, { beforeSend } = {}) => {
    leaving.app.record = readOnly;
    if (beforeSend && !await beforeSend()) return [];
    leaving.sent.push(...messages);
    return [{ type: 'session_message_sent', request_id: messages[0].request_id }];
  };
  exchange.supportsBeforeSend = true;
  const late = await applyAbruptRecovery({ ...leaving.d, exchange }, leaving.opts);
  assert.deepEqual([late.decision, late.code, late.deliveryState], ['held', 'selected-worker-read-only', 'not_sent'], late.why);
  assert.deepEqual(leaving.sent, []);
  assert.equal(readAbruptRecoveryState(leaving.state).scopes.worker.deliveries[leaving.key].deliveryState, 'not_sent');
});

for (const [what, record] of Object.entries({
  'autopilot with everything allowed': MAY_WRITE,
  'interactive with everything allowed': { ...MAY_WRITE, mode: 'interactive' },
  'permission recorded as on': { mode: 'autopilot', permission_mode: 'on', auto_approve: 0 },
  'an older auto-approve record': { mode: 'autopilot', auto_approve: 1 },
})) {
  test(`recovery continues the chosen worker once with ${what}`, async (t) => {
    const c = writerCase(t, record);
    const first = await applyAbruptRecovery(c.d, c.opts);
    assert.equal(first.code, 'recovered', first.why);
    const again = await applyAbruptRecovery(c.d, c.opts);
    assert.equal(again.code, 'already-delivered', again.why);
    assert.deepEqual(c.sent, [SESSION_C]);
  });
}
