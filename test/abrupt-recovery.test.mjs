// Host-verified abrupt-loss recovery tests (#1009):
// - Real disposable OS worker + surviving descendant process proofs (zero forged hostRelease)
// - Planned A -> B handoff followed by abrupt B loss -> fresh Succeeds: C without caller hints + preserved event via #1004 cutover
// - Read-only candidate vs Desk write-resumption authority boundary
// - Ed25519 receipt provenance (shepherd-ed25519-v1), anti-forgery, anti-tampering, and cross-card/leaseToken replay rejection
// - Every fail-closed hold control (unarmed, remote, unknown, live writer, live descendant, explicit stop, clean stop,
//   missing heartbeat, size/silence alone, incomplete checkpoint, unresolved effects, exhausted budget, PID reuse).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MAX_HISTORY_BYTES,
  PROVENANCE_SCHEME,
  abruptRecoveryConfig,
  abruptRecoveryPrompt,
  abruptRecoveryStateFile,
  applyAbruptRecovery,
  canonicalJson,
  captureWriterIdentity,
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
  verifyDurableCheckpoint,
  verifyEffectsReconciled,
  verifyHostReleaseReceipt,
} from '../src/index.mjs';
import { readLineage, readSuccessions } from '../src/handoff.mjs';
import { runWakeRunner } from '../src/wakes.mjs';
import { startFakeApp } from './fake-app.mjs';
import { copilotReplies } from './fake-copilot.mjs';
import { NOW, row, sessionHistory, sparseHistory, testDeps, writeHistory } from './fake-sidebar.mjs';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'shepherd.mjs');
const SESSION_A = '11111111-0000-4000-8000-00000000000a';
const SESSION_B = '22222222-0000-4000-8000-00000000000b';
const SESSION_C = '33333333-0000-4000-8000-00000000000c';
const CARD_1 = 'core/2026-12-16-abrupt-loss';
const CARD_2 = 'core/2026-12-16-other-card';
const LEASE_SHA_1 = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const LEASE_SHA_2 = 'f0e1d2c3b4a5968778695a4b3c2d1e0f87654321';
const LOCAL_HOST = 'test-host.local';
const MB = 1024 ** 2;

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

const killSafe = (pid, sig = 'SIGKILL') => {
  if (!Number.isInteger(pid) || pid === 0) return;
  try { process.kill(pid, sig); } catch { /* already gone */ }
};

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
    nextStep: 'Run step 2 verification and record final summary',
    partialWork: { summary: 'Completed step 1 migration and verified intermediate artifact' },
    artifacts: [{ path: artifact, sha256 }],
    ...extra,
  };
  fs.writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`);
  return { file, body, artifact };
}

function makeDeskAuthority(sessionId, overrides = {}) {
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

// ---------------------------------------------------------------------------
// 1. Real disposable OS worker + surviving descendant process proof
// ---------------------------------------------------------------------------

test('real OS process proof: live writer and surviving PGID descendant hold with hostRelease="incomplete", then transition to "released" once all descendants exit', async (t) => {
  const root = mkTmp(t, 'shepherd-real-os-');
  const state = path.join(root, 'state');
  const childPidFile = path.join(root, 'child.pid');
  const { file: cpFile } = makeCompleteCheckpoint(root, SESSION_B);

  // Write mid-turn history for B so abrupt loss is witnessed from durable state.
  writeHistory(root, SESSION_B, [
    { type: 'session.start', data: { sessionId: SESSION_B }, at: NOW - 30_000 },
    { type: 'user.message', data: { content: `Succeeds: ${SESSION_A}\n\nExecute assignment.` }, at: NOW - 20_000 },
    { type: 'assistant.turn_start', data: {}, at: NOW - 10_000 },
  ], NOW);

  // Spawn real disposable worker B in its own process group (`detached: true`) which spawns real child D in the same PGID.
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

  const d = { ...testDeps(root, { state, now: Date.now() }), hostname: () => writer.host };
  const realNow = () => Date.now();
  d.now = realNow;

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

  let spawns = 0;
  const liveHold = await applyAbruptRecovery(d, {
    scope: { name: 'armed-worker', armed: true, maxAttempts: 2, card: CARD_1, leaseToken: LEASE_SHA_1 },
    sessionId: SESSION_B,
    writer,
    checkpoint: cpFile,
    effects: [],
    authority: makeDeskAuthority(SESSION_B, { confirmedAt: new Date(Date.now() - 1000).toISOString() }),
    stateDir: state,
    createSession: async () => { spawns += 1; return { ok: true, session_id: SESSION_C }; },
  });
  assert.equal(liveHold.ok, false);
  assert.equal(liveHold.decision, 'held');
  assert.equal(liveHold.code, 'writer-alive');
  assert.equal(liveHold.hostRelease, 'incomplete');
  assert.equal(spawns, 0);

  // Phase B: SIGKILL ONLY worker B (NOT its process group) while child D survives (reparented to init/launchd in B's PGID).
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
    scope: { name: 'armed-worker', armed: true, maxAttempts: 2, card: CARD_1, leaseToken: LEASE_SHA_1 },
    sessionId: SESSION_B,
    writer: { ...writer, exitSignal: 'SIGKILL' },
    checkpoint: cpFile,
    effects: [],
    authority: makeDeskAuthority(SESSION_B, { confirmedAt: new Date(Date.now() - 1000).toISOString() }),
    stateDir: state,
    createSession: async () => { spawns += 1; return { ok: true, session_id: SESSION_C }; },
  });
  assert.equal(survivorHold.ok, false);
  assert.equal(survivorHold.decision, 'held');
  assert.equal(survivorHold.code, 'live-descendant');
  assert.equal(survivorHold.hostRelease, 'incomplete');
  assert.equal(spawns, 0);

  // Phase C: Kill surviving child D and confirm transition to hostRelease="released", loss="verified", and recovery admits once!
  killSafe(childPid, 'SIGKILL');
  await waitUntilProcessGone(childPid);

  const released = await inspectHostRelease(d, {
    sessionId: SESSION_B,
    kind: 'abrupt',
    writer: { ...writer, exitSignal: 'SIGKILL' },
    card: CARD_1,
    leaseToken: LEASE_SHA_1,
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
  assert.equal(released.leaseToken, LEASE_SHA_1);
  assert.equal(released.provenance?.scheme, PROVENANCE_SCHEME);
  assert.ok(released.receiptPath && fs.existsSync(released.receiptPath));

  const verified = verifyHostReleaseReceipt(released.receiptPath, {
    stateDir: state,
    expectedSessionId: SESSION_B,
    expectedHost: writer.host,
    expectedCard: CARD_1,
    expectedLeaseToken: LEASE_SHA_1,
    requireAdmissible: true,
  });
  assert.equal(verified.ok, true);
  assert.equal(verified.valid, true);

  const recovered = await applyAbruptRecovery(d, {
    scope: { name: 'armed-worker', armed: true, maxAttempts: 2, card: CARD_1, leaseToken: LEASE_SHA_1 },
    sessionId: SESSION_B,
    receipt: released.receiptPath,
    checkpoint: cpFile,
    effects: [],
    authority: makeDeskAuthority(SESSION_B, { confirmedAt: new Date(Date.now() - 1000).toISOString() }),
    stateDir: state,
    listed: [row(SESSION_B, { name: 'Worker (2)', state: 'stuck', isRunning: false })],
    createSession: async () => { spawns += 1; return { ok: true, session_id: SESSION_C }; },
  });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.admitted, true);
  assert.equal(recovered.decision, 'recovered');
  assert.equal(recovered.successor_id, SESSION_C);
  assert.equal(recovered.writeAuthorized, true);
  assert.equal(spawns, 1);
});

// ---------------------------------------------------------------------------
// 2. Real OS detached grandchild (new PGID) + inuse.<pid>.lock + open-handle holds
// ---------------------------------------------------------------------------

test('real OS proof: detached grandchild in its own PGID, live inuse.<pid>.lock, and open file handles all hold as incomplete', async (t) => {
  const root = mkTmp(t, 'shepherd-detached-');
  const state = path.join(root, 'state');
  const marker = `shepherd-proof-marker-${crypto.randomUUID().slice(0, 8)}`;
  const grandchildPidFile = path.join(root, 'grandchild.pid');

  // Spawn real worker B which spawns a DETACHED grandchild G (G.pgid === G.pid !== B.pgid) tagged with marker.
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

  // Caught via marker even though grandchild detached into a different PGID and B is dead.
  const byMarker = await inspectHostRelease(d, {
    sessionId: SESSION_B,
    writer: { ...writer, exitSignal: 'SIGKILL' },
    stateDir: state,
  });
  assert.equal(byMarker.hostRelease, 'incomplete');
  assert.equal(byMarker.reasonCode, 'live-descendant');
  assert.ok(byMarker.livePids.includes(grandchildPid));

  // Caught via explicit `descendants` record even without marker.
  const byDesc = await inspectHostRelease(d, {
    sessionId: SESSION_B,
    writer: { pid: writer.pid, processGroup: writer.processGroup, processStartedAt: writer.processStartedAt, exitSignal: 'SIGKILL', descendants: [grandchildIdentity] },
    stateDir: state,
  });
  assert.equal(byDesc.hostRelease, 'incomplete');
  assert.equal(byDesc.reasonCode, 'live-descendant');
  assert.ok(byDesc.livePids.includes(grandchildPid));

  // Caught via `inuse.<grandchildPid>.lock` in session-state directory.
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

  // Caught via open file handle (`openBy`) on events.jsonl, and openBy error fails closed as unknown.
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

  // Once detached grandchild exits, release transitions cleanly to released.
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
// 3. End-to-end planned A -> B followed by abrupt B loss -> fresh C (fake-app + real killed OS worker + #1004 wake cutover)
// ---------------------------------------------------------------------------

test('end-to-end planned A -> B followed by abrupt B loss -> fresh Succeeds: C resumes next step with zero caller hints and receives preserved outstanding event once via #1004 cutover', async (t) => {
  const home = mkTmp(t, 'shepherd-e2e-');
  const state = path.join(home, 'state');
  const cpDir = path.join(home, 'durable');
  fs.mkdirSync(cpDir, { recursive: true });
  const now = Date.now();

  // Planned handoff A -> B: A finished step 0 and handed off to B.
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

  // B preserves partial work + reconciled effects + an outstanding event in durable checkpoint before abrupt crash.
  const { file: cpFile } = makeCompleteCheckpoint(cpDir, SESSION_B, {
    effects: [
      { id: 'effect-1', status: 'applied', ref: 'pr:42' },
      { id: 'effect-2', status: 'absent' },
    ],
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

  // Wire up real fake-app WebSocket server supporting create_worktree_workspace, create_session, send_message, list_workspaces.
  const workspaces = [
    { id: 'w-a', name: 'Worker (1)', branch: 'main', workspaceType: 'branch', projectId: 'proj-1', session: { sessionId: SESSION_A, isRunning: false, updatedAt: new Date(now - 100_000).toISOString(), executionLocation: 'local' } },
    { id: 'w-b', name: 'Worker (2)', branch: 'main', workspaceType: 'branch', projectId: 'proj-1', session: { sessionId: SESSION_B, isRunning: false, wasInterrupted: true, updatedAt: new Date(now - 15_000).toISOString(), executionLocation: 'local' } },
  ];
  const sentMessages = [];
  const baseReply = copilotReplies({ workspaces, projects: [{ id: 'proj-1', name: 'Project' }] });
  const app = await startFakeApp(home, {
    reply: (m) => {
      if (m.type === 'create_session') {
        workspaces.push({
          id: 'w-c', name: 'Worker (3)', branch: 'main', workspaceType: 'branch', projectId: 'proj-1',
          session: { sessionId: SESSION_C, isRunning: false, updatedAt: new Date(Date.now()).toISOString(), executionLocation: 'local' },
        });
        return [{ type: 'session_created', request_id: m.request_id, session_id: SESSION_C, workspace_id: m.workspace_id ?? 'w-c' }];
      }
      if (m.type === 'send_message') {
        sentMessages.push({ session_id: m.session_id, prompt: m.prompt });
        // Record C's kickoff prompt in C's history so handoff.mjs can read its structured Succeeds: B marker.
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
    sql: async (q) => {
      if (q.includes('FROM sessions s')) {
        return [{
          id: SESSION_B, title: 'Worker (2)', session_type: 'project', mode: 'autopilot',
          model: 'test-model', reasoning_effort: 'high', context_tier: null, agent: null,
          permission_mode: 'allow-all', auto_approve: 1, workspace_id: 'w-b', project_id: 'proj-1',
          workspace_type: 'branch', branch: 'main', workspace_name: 'Worker (2)',
        }];
      }
      return [];
    },
  };

  // Armed scope WITHOUT Desk authority refuses write-resumption (0 spawns).
  const noAuth = await applyAbruptRecovery(d, {
    scope: { name: 'armed-worker', armed: true, maxAttempts: 1, card: CARD_1, leaseToken: LEASE_SHA_1, schedule: 'worker-loop' },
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

  // Armed scope WITH verified Desk authority admits write-resumption and launches fresh C via fake-app.
  const confirmedAt = new Date(Date.now() - 1000).toISOString();
  const res = await applyAbruptRecovery(d, {
    scope: { name: 'armed-worker', armed: true, maxAttempts: 1, card: CARD_1, leaseToken: LEASE_SHA_1, schedule: 'worker-loop' },
    sessionId: SESSION_B,
    writer: { ...writerB, exitSignal: 'SIGKILL' },
    checkpoint: cpFile,
    authority: makeDeskAuthority(SESSION_B, { confirmedAt }),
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
  assert.equal(res.hostRelease, 'released');
  assert.equal(res.loss, 'verified');
  assert.equal(res.budget.attempts, 1);
  assert.equal(res.budget.remaining, 0);
  assert.ok(res.receiptPath && fs.existsSync(res.receiptPath));
  assert.equal(readLineage(d)[SESSION_C]?.predecessor, SESSION_B);
  assert.equal(readSuccessions(d)[SESSION_C]?.predecessor, SESSION_B);

  // C's kickoff carries Succeeds: B and durable checkpoint nextStep + partialWork with zero caller hints.
  const kickoff = sentMessages.find((m) => m.session_id === SESSION_C);
  assert.ok(kickoff, 'C received kickoff prompt over fake-app socket');
  assert.match(kickoff.prompt, new RegExp(`^\\[Relayed by Ouroboros.*\\]\\nSucceeds: ${SESSION_B}`, 'm'));
  assert.match(kickoff.prompt, /Run step 2 verification and record final summary/);
  assert.match(kickoff.prompt, /Completed step 1 migration/);
  assert.match(kickoff.prompt, /WRITE RESUMPTION AUTHORIZED/);

  // Idempotent re-run while C is live does NOT spawn a duplicate or fail on budget.
  const again = await applyAbruptRecovery(d, {
    scope: { name: 'armed-worker', armed: true, maxAttempts: 1, card: CARD_1, leaseToken: LEASE_SHA_1, schedule: 'worker-loop' },
    sessionId: SESSION_B,
    receipt: res.receiptPath,
    checkpoint: cpFile,
    authority: makeDeskAuthority(SESSION_B, { confirmedAt }),
    stateDir: state,
  });
  assert.equal(again.ok, true);
  assert.equal(again.alreadyRecovered, true);
  assert.equal(again.successor_id, SESSION_C);
  assert.equal(sentMessages.length, 1);

  // Now simulate C completing its first turn (assistant.turn_end) so #1004 confirmed cutover delivers preserved outstanding event ONCE to C.
  const cHist = path.join(home, 'session-state', SESSION_C, 'events.jsonl');
  fs.appendFileSync(cHist, `${JSON.stringify({ type: 'assistant.message', data: { content: 'Executing step 2.' }, timestamp: new Date().toISOString() })}\n`);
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

  // Re-run wake runner: 0 duplicates.
  const wState2 = await runWakeRunner(wakeRunner, runnerDeps(d, Date.now() + 1000, runCmd), wState1);
  assert.equal(wState2.lastDelivered, 0);
  assert.equal(sentMessages.filter((m) => m.session_id === SESSION_C && m.prompt.includes('Outstanding event #99')).length, 1);
});

// ---------------------------------------------------------------------------
// 4. Read-only candidate vs Desk write-resumption authority boundary
// ---------------------------------------------------------------------------

test('verified local hostRelease without Desk authority refuses write-resumption, permits only read-only-candidate, and rejects conflicting authority', async (t) => {
  const root = mkTmp(t, 'shepherd-auth-');
  const state = path.join(root, 'state');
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

  // Without Desk authority: write-resumption (default) holds with authority-missing.
  const noAuth = await applyAbruptRecovery(d, { ...baseOpts, createSession: async () => { throw new Error('must not spawn'); } });
  assert.equal(noAuth.ok, false);
  assert.equal(noAuth.code, 'authority-missing');
  assert.equal(noAuth.hostRelease, 'released');
  assert.equal(noAuth.loss, 'verified');
  assert.equal(noAuth.writeAuthorized, false);

  // Conflicting Desk authority cases all hold with authority-conflict.
  for (const badAuth of [
    makeDeskAuthority(SESSION_B, { conflict: true, reason: 'lease held elsewhere' }),
    makeDeskAuthority(SESSION_B, { granted: false }),
    makeDeskAuthority(SESSION_B, { source: 'shepherd' }),
    makeDeskAuthority(SESSION_A),
    makeDeskAuthority(SESSION_B, { card: CARD_2 }),
    makeDeskAuthority(SESSION_B, { leaseToken: LEASE_SHA_2 }),
    makeDeskAuthority(SESSION_B, { confirmedAt: new Date(NOW + 300_000).toISOString() }),
  ]) {
    const res = await planAbruptRecovery(d, { ...baseOpts, authority: badAuth });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'authority-conflict');
    assert.equal(res.writeAuthorized, false);
  }

  // With authorityMode="read-only-candidate" and NO Desk authority: launches C strictly in read-only manual/plan mode, no cutover!
  const createdArgs = [];
  const ro = await applyAbruptRecovery(d, {
    ...baseOpts,
    authorityMode: 'read-only-candidate',
    outstandingEvent: { message: 'Pending event must stay held in read-only mode' },
    listed: [row(SESSION_B, { name: 'Worker (2)', state: 'stuck', isRunning: false })],
    createSession: async (_d, args) => { createdArgs.push(args); return { ok: true, session_id: SESSION_C }; },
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
});

// ---------------------------------------------------------------------------
// 5. Every single fail-closed hold control (0 spawns, 0 sends)
// ---------------------------------------------------------------------------

test('fail-closed hold controls: unarmed, remote, unknown, explicit-stop, clean-stop, missing-heartbeat, size/silence, bad checkpoint, unresolved effects, and exhausted budget', async (t) => {
  const root = mkTmp(t, 'shepherd-holds-');
  const state = path.join(root, 'state');
  const { file: cpFile } = makeCompleteCheckpoint(root, SESSION_B);
  const d = { ...testDeps(root, { state, now: NOW }), hostname: () => LOCAL_HOST };
  const deadWriter = { pid: 55200, processGroup: 55200, processStartedAt: new Date(NOW - 60_000).toISOString(), host: LOCAL_HOST, exitSignal: 'SIGKILL' };
  let spawns = 0;
  const neverSpawn = async () => { spawns += 1; return { ok: true, session_id: SESSION_C }; };

  const base = {
    scope: { name: 'armed-worker', armed: true, maxAttempts: 1, card: CARD_1, leaseToken: LEASE_SHA_1 },
    sessionId: SESSION_B,
    writer: deadWriter,
    checkpoint: cpFile,
    effects: [],
    authority: makeDeskAuthority(SESSION_B),
    listProcesses: async () => [],
    openBy: async () => [],
    stateDir: state,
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
    authority: makeDeskAuthority(emptyId),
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
    authority: makeDeskAuthority(giantId),
  });
  assert.equal(silentGiant.decision, 'held');
  assert.notEqual(silentGiant.loss, 'verified');

  // Restore mid-turn history for SESSION_B for remaining gate checks.
  writeHistory(root, SESSION_B, [{ type: 'assistant.turn_start', data: {}, at: NOW - 5000 }], NOW);

  // 8) Incomplete / missing / malformed / staging / wrong-session / bad-sha256 durable checkpoint holds.
  const badJsonFile = path.join(root, 'truncated.json');
  fs.writeFileSync(badJsonFile, '{"status":"complete","nextStep":');
  const tmpCpFile = path.join(root, 'checkpoint.json.tmp');
  fs.writeFileSync(tmpCpFile, JSON.stringify({ status: 'complete', nextStep: 'x', partialWork: 'y' }));
  const badMdFile = path.join(root, 'incomplete.md');
  fs.writeFileSync(badMdFile, 'Status: in-progress\n## Next step\nStep 2\n');
  const goodMdFile = path.join(root, 'complete.md');
  fs.writeFileSync(goodMdFile, 'Status: complete\n## Partial work\nStep 1 done\n## Next step\nRun step 2\n');
  assert.equal(verifyDurableCheckpoint(goodMdFile).ok, true);

  for (const badCp of [
    null,
    path.join(root, 'does-not-exist.json'),
    badJsonFile,
    tmpCpFile,
    badMdFile,
    { status: 'in_progress', nextStep: 'step 2', partialWork: 'step 1' },
    { status: 'complete', partialWork: 'step 1' },
    { status: 'complete', nextStep: 'step 2' },
    { status: 'complete', truncated: true, nextStep: 'step 2', partialWork: 'step 1' },
    { status: 'complete', sessionId: SESSION_A, nextStep: 'step 2', partialWork: 'step 1' },
    { status: 'complete', nextStep: 'step 2', partialWork: 'step 1', artifacts: [{ path: path.join(root, 'missing.bin') }] },
  ]) {
    const r = await applyAbruptRecovery(d, { ...base, checkpoint: badCp });
    assert.equal(r.decision, 'held');
    assert.equal(r.code, 'incomplete-checkpoint');
  }

  // 9) Unresolved / missing / applied-without-ref external effects hold.
  for (const badFx of [
    undefined,
    [{ id: 'op-1', status: 'unknown' }],
    [{ id: 'op-2', status: 'pending' }],
    [{ id: 'op-3', status: 'unresolved' }],
    [{ id: 'op-4', status: 'applied' }],
  ]) {
    const r = await applyAbruptRecovery(d, { ...base, effects: badFx });
    assert.equal(r.decision, 'held');
    assert.equal(r.code, 'unresolved-effects');
  }
  assert.equal(verifyEffectsReconciled([{ id: 'op-a', status: 'confirmed_absent' }, { id: 'op-b', status: 'confirmed_applied', ref: 'gh:123' }]).ok, true);

  // Zero spawns occurred across all hold controls above.
  assert.equal(spawns, 0);

  // 10) Exhausted persisted recovery budget holds.
  const first = await applyAbruptRecovery(d, {
    ...base,
    listed: [row(SESSION_B, { name: 'Worker (2)', state: 'stuck', isRunning: false })],
    createSession: async () => { spawns += 1; return { ok: true, session_id: SESSION_C }; },
  });
  assert.equal(first.ok, true);
  assert.equal(first.budget.attempts, 1);
  assert.equal(first.budget.remaining, 0);
  assert.equal(readAbruptRecoveryState(state).scopes['armed-worker'].attempts, 1);

  // Even when no live successor exists anymore, second recovery on the exhausted 1/1 budget holds!
  const second = await applyAbruptRecovery(d, {
    ...base,
    listed: [row(SESSION_B, { name: 'Worker (2)', state: 'stuck', isRunning: false })],
    createSession: neverSpawn,
  });
  assert.equal(second.decision, 'held');
  assert.equal(second.code, 'budget-exhausted');
  assert.equal(second.budget.attempts, 1);
  assert.equal(second.budget.remaining, 0);
  assert.equal(spawns, 1, 'exhausted budget did not spawn a second successor');
});

// ---------------------------------------------------------------------------
// 6. PID reuse safety proof
// ---------------------------------------------------------------------------

test('PID reuse safety: unrelated newer process reusing the old PID is not misclassified, while surviving old-generation descendants are still caught', async (t) => {
  const root = mkTmp(t, 'shepherd-pid-reuse-');
  const state = path.join(root, 'state');
  const d = { ...testDeps(root, { state, now: NOW }), hostname: () => LOCAL_HOST };
  const oldStart = new Date(NOW - 3_600_000).toISOString();
  const newStart = new Date(NOW - 10_000).toISOString();
  const writer = { pid: 42420, processGroup: 42420, processStartedAt: oldStart, host: LOCAL_HOST, exitSignal: 'SIGKILL' };

  // Case A: Reused PID belongs to a brand-new unrelated process (started 1 hour later) with its own child -> old generation IS released.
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

  // Case B: PID was reused, AND an old-generation descendant from the dead worker is STILL alive -> held as incomplete!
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
// 7. Ed25519 anti-forgery provenance, tampering, replay rejection, and CLI integration
// ---------------------------------------------------------------------------

test('Ed25519 provenance rejects caller-forged JSON, foreign keys, any tampered field, future timestamps, and cross-card/leaseToken/session/host replays (library + CLI)', async (t) => {
  const root = mkTmp(t, 'shepherd-prov-');
  const state = path.join(root, 'state');
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const now = Date.now();

  // Issue a genuine signed receipt over a real killed OS worker via the CLI (`shepherd recover release`).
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

  // Private key permissions are restricted to 0600 on POSIX.
  const privMode = fs.statSync(path.join(recoveryIdentityDir(state), 'private.pem')).mode & 0o777;
  assert.equal(privMode, 0o600);

  // CLI `shepherd recover verify` succeeds on the genuine receipt with matching bindings.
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
    // Also test with recomputed digest (signature still invalid).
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

  // Replay into applyAbruptRecovery with mismatched card or leaseToken holds with receipt-mismatch and 0 spawns!
  const { file: cpFile } = makeCompleteCheckpoint(root, SESSION_B);
  const d = { ...testDeps(home, { state, now: Date.now() }), hostname: () => issued.host, now: () => Date.now() };
  let spawns = 0;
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
      effects: [],
      authority: makeDeskAuthority(SESSION_B, { card: mismatchedScope.card, leaseToken: mismatchedScope.leaseToken, confirmedAt: new Date(Date.now() - 1000).toISOString() }),
      stateDir: state,
      createSession: async () => { spawns += 1; return { ok: true, session_id: SESSION_C }; },
    });
    assert.equal(res.decision, 'held');
    assert.equal(res.code, 'receipt-mismatch');
  }
  assert.equal(spawns, 0);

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

test('abruptRecoveryConfig validates armed scopes, rejects malformed card/leaseToken, and defaults off when missing', (t) => {
  const root = mkTmp(t, 'shepherd-cfg-');
  assert.deepEqual(abruptRecoveryConfig(path.join(root, 'missing.json')), { enabled: false, scopes: {} });

  const validFile = path.join(root, 'recovery.json');
  fs.writeFileSync(validFile, JSON.stringify({
    enabled: true,
    scopes: {
      worker: { armed: true, session: SESSION_B, maxAttempts: 2, card: CARD_1, leaseToken: LEASE_SHA_1, schedule: 'worker-loop' },
    },
  }));
  const cfg = abruptRecoveryConfig(validFile);
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.scopes.worker.armed, true);
  assert.equal(cfg.scopes.worker.maxAttempts, 2);
  assert.equal(cfg.scopes.worker.card, CARD_1);
  assert.equal(cfg.scopes.worker.leaseToken, LEASE_SHA_1);

  const badCard = path.join(root, 'bad-card.json');
  fs.writeFileSync(badCard, JSON.stringify({ enabled: true, scopes: { w: { armed: true, card: 'not-a-card' } } }));
  assert.throws(() => abruptRecoveryConfig(badCard), /<track>\/<task>/);

  const badLease = path.join(root, 'bad-lease.json');
  fs.writeFileSync(badLease, JSON.stringify({ enabled: true, scopes: { w: { armed: true, leaseToken: 'short' } } }));
  assert.throws(() => abruptRecoveryConfig(badLease), /40-hex/);
});

test('abruptRecoveryPrompt embeds only durable checkpoint state and switches authority instructions by mode', () => {
  const cp = { path: '/durable/cp.json', generation: 2, partialWork: 'step 1 done', nextStep: 'run step 2', artifacts: ['/durable/a.txt'] };
  const wr = abruptRecoveryPrompt({ predecessorId: SESSION_B, name: 'Worker (2)', nextName: 'Worker (3)', checkpoint: cp, authorityMode: 'write-resumption' });
  assert.match(wr, new RegExp(`^Succeeds: ${SESSION_B}\n`));
  assert.match(wr, /WRITE RESUMPTION AUTHORIZED/);
  assert.match(wr, /run step 2/);

  const ro = abruptRecoveryPrompt({ predecessorId: SESSION_B, name: 'Worker (2)', nextName: 'Worker (3)', checkpoint: cp, authorityMode: 'read-only-candidate', outstandingEvent: { message: 'ev' } });
  assert.match(ro, /READ-ONLY CANDIDATE/);
  assert.match(ro, /Do NOT perform external writes/);
  assert.match(ro, /remains held until Desk grants write-resumption authority/);
  assert.equal(abruptRecoveryStateFile('/state'), '/state/abrupt-recovery.json');
});

test('parseProcessTable parses single-digit lstart dates into strict ISO UTC, marks zombies dead, and keeps stopped (T) processes alive', async (t) => {
  const root = mkTmp(t, 'shepherd-ps-parse-');
  const state = path.join(root, 'state');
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
  // A SIGSTOP'd (T) writer process is STILL live (incomplete), while a zombie (Z) writer has exited (released).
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

  // Armed config scope rejects caller card/leaseToken mismatch cleanly as unarmed, and loadRecoveryPublicKey returns null on empty state.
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

test('applyAbruptRecovery outstandingEvent.wake delivers once to C through resolveWakeTarget and runWakeRunner when unarchived B stays in sidebar as state="stopped", detail="killed", and holds on explicit stops or killed C', async (t) => {
  const root = mkTmp(t, 'shepherd-1009-1004-');
  const state = path.join(root, 'state');
  const { file: cpFile } = makeCompleteCheckpoint(root, SESSION_B, {
    effects: [],
    outstandingEvent: {
      name: 'worker-loop',
      repo: 'example/project',
      message: 'Preserved event #1009: continue step 2',
      seenAt: new Date(NOW - 5000).toISOString(),
    },
  });

  // B's history ends mid-turn (no user_initiated abort).
  writeHistory(root, SESSION_B, [
    { type: 'user.message', data: { content: 'Execute step 1.' }, at: NOW - 30_000 },
    { type: 'assistant.turn_start', data: {}, at: NOW - 15_000 },
  ], NOW);

  const predKilledRow = row(SESSION_B, { name: 'Worker (2)', state: 'stopped', detail: 'killed', isRunning: false });
  const d = { ...testDeps(root, { state, now: NOW }), hostname: () => LOCAL_HOST };
  const deadWriter = { pid: 61234, processGroup: 61234, processStartedAt: new Date(NOW - 60_000).toISOString(), host: LOCAL_HOST, exitSignal: 'SIGKILL' };

  const recovered = await applyAbruptRecovery(d, {
    scope: { name: 'armed-worker', armed: true, maxAttempts: 1, card: CARD_1, leaseToken: LEASE_SHA_1, schedule: 'worker-loop' },
    sessionId: SESSION_B,
    row: predKilledRow,
    writer: deadWriter,
    checkpoint: cpFile,
    authority: makeDeskAuthority(SESSION_B),
    listProcesses: async () => [],
    openBy: async () => [],
    listed: [predKilledRow],
    stateDir: state,
    createSession: async () => {
      sessionHistory(root, SESSION_C, `Succeeds: ${SESSION_B}\n\nResume step 2.`, { turned: true, at: NOW - 1000 });
      return { ok: true, session_id: SESSION_C };
    },
  });

  assert.equal(recovered.ok, true);
  assert.equal(recovered.decision, 'recovered');
  assert.equal(recovered.writeAuthorized, true);
  assert.equal(recovered.successor_id, SESSION_C);
  const wake = recovered.outstandingEvent?.wake;
  assert.ok(wake, 'recovery emits outstandingEvent.wake');

  const succLiveRow = row(SESSION_C, { name: 'Worker (3)', state: 'idle', detail: 'its turn ended', isRunning: false });

  // Direct resolveWakeTarget with unarchived B as { state: "stopped", detail: "killed" } routes cleanly to C.
  const resolved = resolveWakeTarget(d, [predKilledRow, succLiveRow], wake, { now: NOW });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.session, SESSION_C);
  assert.equal(resolved.cutover, true);

  // Full runWakeRunner with unarchived B as { state: "stopped", detail: "killed" } delivers ONCE to C (0 sends to B).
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

  // Negative control 1: Target C in state="stopped", detail="killed" holds closed (0 sends).
  const succKilledRow = row(SESSION_C, { name: 'Worker (3)', state: 'stopped', detail: 'killed', isRunning: false });
  const deadTarget = resolveWakeTarget(d, [predKilledRow, succKilledRow], wake, { now: NOW });
  assert.equal(deadTarget.ok, false);
  assert.equal(deadTarget.hold, true);
  assert.equal(deadTarget.code, 'cutover-stopped');

  // Negative control 2: Predecessor B with detail="stopped by the person" holds closed (0 sends).
  const personStoppedB = row(SESSION_B, { name: 'Worker (2)', state: 'stopped', detail: 'stopped by the person', isRunning: false });
  const heldPerson = resolveWakeTarget(d, [personStoppedB, succLiveRow], wake, { now: NOW });
  assert.equal(heldPerson.ok, false);
  assert.equal(heldPerson.hold, true);
  assert.equal(heldPerson.code, 'cutover-stopped');

  // Negative control 3: Predecessor B with user_initiated abort in events.jsonl holds closed EVEN when row detail is "killed" or empty (0 sends).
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
