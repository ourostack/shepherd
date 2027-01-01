// A session id that names an archived session follows the hand-off chain (`Succeeds: <id>`) to the newest live successor.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { refreshSuccessions } from '../src/handoff.mjs';
import { followSession, send, session } from '../src/operate.mjs';
import { drainTargets, statePath, writeJson } from '../src/store.mjs';
import { wakeDelivered, wakeSender } from '../src/wakes.mjs';
import { fakeApp, sessionHistory, sparseHistory, testDeps, writeHistory, NOW } from './fake-sidebar.mjs';

const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
const C = 'cccccccc-0000-4000-8000-000000000003';
const D = 'dddddddd-0000-4000-8000-000000000004';
const lane = (sessionId, name) => ({
  id: `w-${sessionId.slice(0, 4)}`, name, branch: 'b', workspaceType: 'worktree', checkoutBindings: [{ repoFullName: 'example/project' }],
  session: { sessionId, isRunning: false, updatedAt: new Date(NOW - 60_000).toISOString(), executionLocation: 'local' },
});
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'follow-'));

function setup(live) {
  const home = tmp();
  const workspaces = live.map(([id, name]) => lane(id, name));
  const app = fakeApp({ workspaces });
  return { home, workspaces, app, d: testDeps(home, { app }) };
}
const sendTo = (ctx, id) => send(ctx.d, { session_id: id, message: 'wake', as_user: true });

test('a message to an archived session goes to the session that succeeds it, and says so', async () => {
  const ctx = setup([[B, 'New desk']]);
  sessionHistory(ctx.home, A, 'Original.');
  sessionHistory(ctx.home, B, `Succeeds: ${A}\n\nCarry on.`);
  const out = await sendTo(ctx, A);
  assert.equal(out.ok, true);
  assert.equal(out.session_id, B);
  assert.equal(out.followed_from, A);
  assert.match(out.note, /^aaaaaaaa has been handed off: delivered to its successor New desk \(bbbbbbbb\)$/);
  assert.equal(ctx.app.sent.at(-1).id, B);
});

test('a chain of two hand-offs reaches the live end, from whole ids and from 8-character prefixes', async () => {
  const ctx = setup([[B, 'Middle'], [C, 'Newest']]);
  sessionHistory(ctx.home, A, 'Original.');
  sessionHistory(ctx.home, B, `Succeeds: ${A}`);
  sessionHistory(ctx.home, C, `Succeeds: ${B}`);
  refreshSuccessions(ctx.d, [B, C]); // the watch sees both while they are listed
  ctx.workspaces.length = 0;
  ctx.workspaces.push(lane(C, 'Newest'));
  for (const id of [A, A.slice(0, 8), B.slice(0, 8)]) {
    const out = await sendTo(ctx, id);
    assert.equal(out.session_id, C, id);
    assert.equal(out.followed_from, id.length === 8 && id === B.slice(0, 8) ? B : A);
  }
  assert.equal((await session(ctx.d, A.slice(0, 8))).id, C, 'reads follow too');
});

test('no successor fails as before, and a live session is never redirected', async () => {
  const ctx = setup([[B, 'Other'], [C, 'Live']]);
  sessionHistory(ctx.home, B, 'Unrelated.');
  sessionHistory(ctx.home, C, `Succeeds: ${B}`);
  await assert.rejects(sendTo(ctx, A), (e) => e.code === 'no-session');
  await assert.rejects(sendTo(ctx, A.slice(0, 8)), (e) => e.code === 'no-session');
  await assert.rejects(sendTo(ctx, 'aaaaaa'), (e) => e.code === 'short-id');
  assert.equal((await sendTo(ctx, B)).session_id, B, 'B is listed, so it is not followed');
  assert.equal(ctx.app.sent.length, 1);
});

test('two sessions claiming the same predecessor: the newest gets the message, and the note says there were two', async () => {
  const ctx = setup([[B, 'Older claim'], [C, 'Newer claim']]);
  sessionHistory(ctx.home, A, 'Original.');
  sessionHistory(ctx.home, B, `Succeeds: ${A}`, { at: NOW - 7200_000 });
  sessionHistory(ctx.home, C, `Succeeds: ${A}`, { at: NOW - 3600_000 });
  const out = await sendTo(ctx, A);
  assert.equal(out.session_id, C);
  assert.match(out.note, /the newest of 2 sessions that claim to succeed it/);
});

test('an unarchived oversize drain target with a verified live successor routes wakes and sends to the successor immediately', async () => {
  const ctx = setup([[A, 'Drain (1)'], [B, 'Drain (2)']]);
  const drainsDir = tmp();
  fs.writeFileSync(path.join(drainsDir, 'config.json'), JSON.stringify({ drains: [{ repo: 'example/project', session: A }] }));
  ctx.d.drainTargets = () => drainTargets(drainsDir);
  sparseHistory(ctx.home, A, 520 * 1024 * 1024);
  writeJson(statePath(ctx.d, 'lineage'), { sessions: { [B]: { predecessor: A, at: new Date(NOW).toISOString() } } });
  writeJson(statePath(ctx.d, 'successions'), { sessions: { [B]: { predecessor: A, marker: 'structured', offset: 0, at: new Date(NOW).toISOString() } } });

  const sent = await wakeSender(ctx.d)(A, 'Drain wake: new issue', 'immediate');
  assert.equal(sent.ok, true);
  assert.match(sent.note, /delivered to its successor Drain \(2\) \(bbbbbbbb\)/);
  assert.equal(ctx.app.sent.at(-1).id, B, 'wake lands on successor while predecessor is still unarchived');

  writeHistory(ctx.home, B, [{ type: 'user.message', data: { content: 'Drain wake: new issue' }, at: NOW + 1000 }]);
  assert.equal(wakeDelivered(ctx.d, A, 'Drain wake: new issue', NOW), true, 'delivery check sees wake in successor log');

  // If the recorded successor is archived (not live), do not redirect to it.
  ctx.workspaces.splice(1, 1);
  const direct = followSession(ctx.d, [{ id: A, name: 'Drain (1)' }], A);
  assert.equal(direct.row.id, A);
  assert.equal(direct.from, undefined);
  fs.rmSync(ctx.home, { recursive: true, force: true });
  fs.rmSync(drainsDir, { recursive: true, force: true });
});

test('named sends still follow unlisted, oversize and drain predecessors', async () => {
  for (const kind of ['unlisted', 'oversize', 'drain']) {
    const ctx = setup(kind === 'unlisted' ? [[B, 'Successor']] : [[A, 'Predecessor'], [B, 'Successor']]);
    sessionHistory(ctx.home, A, 'Original.');
    sessionHistory(ctx.home, B, `Succeeds: ${A}`);
    if (kind === 'oversize') sparseHistory(ctx.home, A, 520 * 1024 * 1024);
    if (kind === 'drain') ctx.d.drainTargets = () => new Set([A]);
    const out = await send(ctx.d, { session_id: A, message: 'Answer', named: true });
    assert.equal(out.session_id, B, kind);
    assert.equal(out.followed_from, A, kind);
    assert.doesNotMatch(out.note, /--named/, kind);
    assert.equal(ctx.app.sent.at(-1).id, B, kind);
    fs.rmSync(ctx.home, { recursive: true, force: true });
  }
});

test('a multi-hop drain chain (A -> B -> C) follows cleanly to C whether predecessors are still live or archived', async () => {
  const ctx = setup([[A, 'Drain (1)'], [B, 'Drain (2)'], [C, 'Drain (3)']]);
  const drainsDir = tmp();
  fs.writeFileSync(path.join(drainsDir, 'config.json'), JSON.stringify({ drains: [{ repo: 'example/project', session: A }] }));
  ctx.d.drainTargets = () => drainTargets(drainsDir);
  sessionHistory(ctx.home, A, 'Original.');
  sessionHistory(ctx.home, B, `Succeeds: ${A}`, { at: NOW - 3600_000 });
  sessionHistory(ctx.home, C, `Succeeds: ${B}`, { at: NOW - 1800_000 });

  // All three live: wakes to A or B both follow to C.
  const toA = await wakeSender(ctx.d)(A, 'wake 1', 'immediate');
  assert.equal(toA.ok, true);
  assert.equal(ctx.app.sent.at(-1).id, C);
  const toB = await sendTo(ctx, B);
  assert.equal(toB.session_id, C);
  assert.equal(toB.followed_from, B);

  // Middle hop B archived while A and C are still live: A still reaches C via durable lineage.
  ctx.workspaces.splice(1, 1);
  const skipMiddle = await wakeSender(ctx.d)(A, 'wake 2', 'immediate');
  assert.equal(skipMiddle.ok, true);
  assert.equal(ctx.app.sent.at(-1).id, C);

  // Both A and B archived: A still reaches C.
  ctx.workspaces.splice(0, 1);
  const archivedBoth = await sendTo(ctx, A);
  assert.equal(archivedBoth.session_id, C);
  assert.equal(archivedBoth.followed_from, A);
  fs.rmSync(ctx.home, { recursive: true, force: true });
  fs.rmSync(drainsDir, { recursive: true, force: true });
});

// Caught by: a standby made ahead of a hand-off stole a live drain's wakes (its kickoff said `Succeeds:` while the drain kept working).
test('a standby that claims a listed drain does not take its wakes while the drain is still at work', async () => {
  const ctx = setup([[A, 'Drain'], [B, 'Drain standby']]);
  ctx.d.drainTargets = () => new Set([A]);
  const claimAt = NOW - 600_000;
  // The drain made its standby, heard back from it and carried on working after the claim.
  writeHistory(ctx.home, A, [
    { type: 'user.message', data: { content: 'Drain the issues.' }, at: NOW - 7200_000 },
    { type: 'tool.execution_start', data: { toolName: 'create_session', arguments: { kickoff: { prompt: `Succeeds: ${A}` } } }, at: claimAt - 60_000 },
    { type: 'tool.execution_complete', data: { result: { session_id: B } }, at: claimAt - 30_000 },
    { type: 'assistant.turn_start', data: {}, at: claimAt + 2_000 },
    { type: 'user.message', data: { content: 'Another message for the drain.' }, at: claimAt + 60_000 },
    { type: 'assistant.turn_end', data: {}, at: claimAt + 90_000 },
  ]);
  sessionHistory(ctx.home, B, `Succeeds: ${A}\n\nStandby only: wait for the owner before acting.`, { at: claimAt - 1000, turned: true });
  const wake = await wakeSender(ctx.d)(A, 'wake', 'immediate');
  assert.equal(wake.ok, true);
  assert.equal(ctx.app.sent.at(-1).id, A, 'the wake stays with the working drain');
  // Once the drain is archived, the hand-off is real and the wake follows.
  ctx.workspaces.splice(0, 1);
  const after = await sendTo(ctx, A);
  assert.equal(after.session_id, B);
  assert.equal(after.followed_from, A);
  fs.rmSync(ctx.home, { recursive: true, force: true });
});

test('a listed drain whose history stopped before its successor claimed it still hands its wakes on', async () => {
  const ctx = setup([[A, 'Drain'], [B, 'Drain (2)']]);
  ctx.d.drainTargets = () => new Set([A]);
  writeHistory(ctx.home, A, [
    { type: 'user.message', data: { content: 'Drain the issues.' }, at: NOW - 7200_000 },
    { type: 'assistant.turn_end', data: {}, at: NOW - 7100_000 },
  ]);
  sessionHistory(ctx.home, B, `Succeeds: ${A}`, { at: NOW - 600_000, turned: true });
  const wake = await wakeSender(ctx.d)(A, 'wake', 'immediate');
  assert.equal(wake.ok, true);
  assert.equal(ctx.app.sent.at(-1).id, B);
  fs.rmSync(ctx.home, { recursive: true, force: true });
});
