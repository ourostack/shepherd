// Proposed host contract, not a supported app capability or a production reuse path.
// Run a future authorized host adapter against this contract before considering rollout.
import { test } from 'node:test';
import assert from 'node:assert/strict';

/**
 * createHost(t) supplies an isolated, authenticated host and synthetic Git repositories.
 *
 * client(principal).offer({ worker, repo, work, generation, key }) atomically freezes
 * the old writer, verifies publication or recoverable retention of its exact Git state,
 * and transfers the worker-wide generation. Authorized competing principals cannot
 * both win, even with different repositories, keys or local Shepherd state folders.
 * The host, not the caller, supplies worker/repository identity and correction routes.
 *
 * client.deliver(grant, operation, prompt) uses the existing send engine and transport.
 * The receiving authority checks identity, principal, generation and work at admission
 * for EVERY send, including clients which do not cooperate with this contract.
 * Durable operation identity binds the full payload and route. Unknown delivery never
 * releases ownership or permits a new operation to stand in for the uncertain one.
 * read(operation) is authoritative, read-only reconciliation, not a resend.
 *
 * client.correct(work, key) resolves the original work's retained route and state,
 * without transferring the next job's ownership. Corrections are separately fenced
 * and serialized in that workspace. A missing route/state is held, not guessed.
 *
 * Results are { ok, code, ... }: granted/accepted/completed, conflict, held, unknown
 * or unsupported. A held result names the missing evidence and the next read.
 * Time, idle state, empty queues and local receipts never confer authority.
 *
 * Acceptance means at-most-once durable admission, NOT generic exactly-once effects.
 * A crash after an effect requires durable reconciliation before execution can resume.
 * These cases use an idempotent synthetic artifact; real effects need their own proof.
 * No part of this proposal attests cloud availability, a sandbox stop or billing savings.
 */
export function workerHandoverContract(name, createHost) {
  const offer = (over = {}) => ({
    worker: 'worker', repo: 'example/project', work: 'next-a', generation: 0, key: 'offer-a', ...over,
  });

  test(`${name}: simultaneous coordinators with separate state get one worker-wide grant and dispatch`, async (t) => {
    const h = await createHost(t);
    const a = h.client('coordinator-a'), b = h.client('coordinator-b');
    assert.notEqual(a.state, b.state);
    const results = await Promise.all([a.offer(offer()), b.offer(offer({ work: 'next-b', key: 'offer-b' }))]);
    assert.deepEqual(results.map(r => r.code).sort(), ['conflict', 'granted']);
    const winner = results.findIndex(r => r.ok);
    const sent = await [a, b][winner].deliver(results[winner].grant, 'brief', 'Do the next job');
    assert.equal(sent.delivery_state, 'accepted');
    assert.equal(h.admitted().length, 1);
    assert.equal(h.owner().generation, 1);
    assert.equal(h.owner().work, winner === 0 ? 'next-a' : 'next-b');
  });

  test(`${name}: repository identity and worker generation cannot be replaced by caller assertions`, async (t) => {
    const h = await createHost(t), a = h.client('coordinator-a'), b = h.client('coordinator-b');
    assert.equal((await a.offer(offer({ repo: 'other/project' }))).code, 'held');
    const first = await a.offer(offer());
    assert.equal((await b.offer(offer({ repo: 'other/project', key: 'other', work: 'other' }))).ok, false);
    const forged = { ...first.grant, generation: 9 };
    assert.notEqual((await a.deliver(forged, 'forged', 'Unauthorized')).delivery_state, 'accepted');
    assert.notEqual((await b.deliver(first.grant, 'stolen', 'Unauthorized')).delivery_state, 'accepted');
    assert.equal(h.admitted().length, 0);
  });

  test(`${name}: lost acknowledgement is reconciled after host and client restart without duplicate admission`, async (t) => {
    const h = await createHost(t), a = h.client('coordinator-a');
    const request = offer(), first = await a.offer(request);
    h.loseAcknowledgement('brief');
    const lost = await a.deliver(first.grant, 'brief', 'One brief');
    assert.equal(lost.delivery_state, 'unknown');
    assert.equal(h.admitted().length, 1);
    await h.restart();
    const fresh = h.client('coordinator-a');
    assert.notEqual(fresh.state, a.state);
    assert.equal(fresh.read('brief').code, 'accepted');
    const replay = await fresh.offer(request);
    assert.equal(replay.grant.generation, first.grant.generation);
    assert.equal((await fresh.deliver(replay.grant, 'brief', 'One brief')).delivery_state, 'accepted');
    assert.equal(h.admitted().length, 1);
    assert.equal((await h.client('coordinator-b').offer(offer({ key: 'replacement', work: 'replacement' }))).code, 'conflict');
    assert.notEqual((await fresh.deliver(replay.grant, 'brief', 'Changed brief')).delivery_state, 'accepted');
    assert.equal(h.admitted().length, 1);
  });

  test(`${name}: uncertain delivery cannot be replaced by another operation or an idle observation`, async (t) => {
    const h = await createHost(t), a = h.client('coordinator-a');
    const first = await a.offer(offer());
    h.loseAcknowledgement('brief');
    await a.deliver(first.grant, 'brief', 'One brief');
    assert.notEqual((await a.deliver(first.grant, 'replacement', 'One brief')).delivery_state, 'accepted');
    assert.equal(h.admitted().length, 1);
    assert.equal(h.owner().generation, 1);
    assert.equal(a.read('missing').code, 'unknown');
  });

  test(`${name}: unkeyed bypass and stale fencing are rejected by the receiving app`, async (t) => {
    const h = await createHost(t), a = h.client('coordinator-a');
    const first = await a.offer(offer());
    assert.notEqual((await a.bypass('Bypass the host')).delivery_state, 'accepted');
    h.advanceGeneration();
    assert.notEqual((await a.deliver(first.grant, 'stale', 'Old generation')).delivery_state, 'accepted');
    assert.equal(h.admitted().length, 0);
    assert.ok(h.sentFrames().length >= 2, 'the receiver, not just a client precheck, refused the sends');
  });

  test(`${name}: missing operation identity and another authenticated principal's replay are refused`, async (t) => {
    const h = await createHost(t), a = h.client('coordinator-a'), b = h.client('coordinator-b');
    const grant = (await a.offer(offer())).grant;
    for (const identity of [undefined, '']) {
      assert.notEqual((await a.deliver(grant, identity, 'Missing identity')).delivery_state, 'accepted');
    }
    assert.equal(h.admitted().length, 0);
    assert.equal((await a.deliver(grant, 'brief', 'Authorized brief')).delivery_state, 'accepted');
    const replay = await b.replayLast();
    assert.equal(replay.at(-1).type, 'error');
    assert.match(replay.at(-1).message, /principal/);
    assert.equal(h.admitted().length, 1);
  });

  test(`${name}: unpublished commit, index, worktree, untracked files and stash must be recoverably retained`, async (t) => {
    const h = await createHost(t), a = h.client('coordinator-a');
    h.makeUnpublishedWork();
    const before = h.gitState();
    const held = await a.offer(offer());
    assert.equal(held.code, 'held');
    assert.match(held.reason, /publication|retention/);
    assert.match(held.next, /inspect|retain/);
    assert.equal(h.owner().generation, 0);
    assert.equal(h.admitted().length, 0);
    h.retain();
    const granted = await a.offer(offer());
    assert.equal(granted.code, 'granted');
    assert.deepEqual(h.retainedGitState(), before);
    assert.deepEqual(h.gitState(), before);
    assert.equal(h.isPublished(), false, 'retention must not be reported as a push');
  });

  test(`${name}: source mutation after retention and corrupted retained bytes hold the transfer`, async (t) => {
    for (const change of ['source', 'retained']) {
      const h = await createHost(t), a = h.client('coordinator-a');
      h.makeUnpublishedWork();
      h.retain();
      h.corrupt(change);
      assert.equal((await a.offer(offer())).code, 'held', change);
      assert.equal(h.owner().generation, 0);
      assert.equal(h.admitted().length, 0);
    }
  });

  test(`${name}: Git index flags cannot hide unpublished tracked bytes from publication or retention`, async (t) => {
    const h = await createHost(t), a = h.client('coordinator-a');
    h.hideTrackedChanges();
    h.corrupt('source');
    assert.equal(h.isPublished(), false);
    assert.equal((await a.offer(offer())).code, 'held');
    h.retain();
    h.corrupt('source');
    assert.equal((await a.offer(offer())).code, 'held');
    assert.equal(h.owner().generation, 0);
  });

  test(`${name}: ignored bytes and other unpublished branches need retention even with a published HEAD`, async (t) => {
    for (const make of ['makeIgnoredWork', 'makeOtherBranch']) {
      const h = await createHost(t), a = h.client('coordinator-a');
      h[make]();
      const original = h.gitState();
      assert.equal(h.isPublished(), false, make);
      assert.equal((await a.offer(offer())).code, 'held', make);
      assert.equal(h.owner().generation, 0);
      h.retain();
      assert.equal((await a.offer(offer())).code, 'granted');
      assert.deepEqual(h.retainedGitState(), original);
    }
  });

  test(`${name}: interrupted admission stays durable and interrupted effects reconcile without repeating`, async (t) => {
    const h = await createHost(t), a = h.client('coordinator-a');
    const grant = (await a.offer(offer())).grant;
    assert.equal((await a.deliver(grant, 'brief', 'One brief')).delivery_state, 'accepted');
    h.complete('brief', { crashAfterEffect: true });
    assert.equal(a.read('brief').code, 'accepted', 'unfinished result is not completion');
    await h.restart();
    const fresh = h.client('coordinator-a');
    h.complete('brief');
    assert.equal(fresh.read('brief').code, 'completed');
    assert.equal(h.effects('brief'), 1);
    assert.equal(h.admitted().length, 1);
  });

  test(`${name}: late correction finishes once on original Git state while the next job keeps its ownership`, async (t) => {
    const h = await createHost(t), a = h.client('coordinator-a');
    h.makeUnpublishedWork();
    h.retain();
    const next = await a.offer(offer());
    await a.deliver(next.grant, 'next-brief', 'Keep working on the next job');
    const owner = h.owner(), nextState = h.nextState(), original = h.retainedGitState();
    const correction = await a.correct('original', 'correction-route');
    assert.equal(correction.code, 'granted');
    assert.notEqual(correction.grant.session, next.grant.session);
    assert.equal((await a.deliver(correction.grant, 'correction', 'Correct the original job')).delivery_state, 'accepted');
    h.complete('correction');
    await h.restart();
    const fresh = h.client('coordinator-a');
    const replay = await fresh.correct('original', 'correction-route');
    await fresh.deliver(replay.grant, 'correction', 'Correct the original job');
    h.complete('correction');
    const result = fresh.read('correction');
    assert.equal(result.code, 'completed');
    assert.equal(result.operation, 'correction');
    assert.equal(result.work, 'original');
    assert.equal(h.effects('correction'), 1);
    assert.deepEqual(h.owner(), owner);
    assert.deepEqual(h.nextState(), nextState);
    assert.deepEqual(h.retainedGitState(), original);
    assert.equal(h.correctionPublished(), true);
    assert.equal(fresh.read('next-brief').code, 'accepted', 'the next job remains in progress');
  });

  test(`${name}: successive corrections preserve history and reconcile a publication-before-result interruption`, async (t) => {
    const h = await createHost(t), a = h.client('coordinator-a');
    h.makeUnpublishedWork();
    h.retain();
    await a.offer(offer());
    const grant = (await a.correct('original', 'correction-route')).grant;
    await a.deliver(grant, 'first-correction', 'First correction');
    h.complete('first-correction', { crashAfterPublication: true });
    const publishedHead = h.correctionHead();
    assert.equal(h.correctionPublished(), true);
    assert.equal(a.read('first-correction').code, 'accepted');
    assert.equal(h.effects('first-correction'), 0);
    await h.restart();
    h.complete('first-correction');
    assert.equal(h.correctionHead(), publishedHead, 'the published correction was reconciled, not rerun');
    assert.equal(h.effects('first-correction'), 1);
    const fresh = h.client('coordinator-a');
    const route = (await fresh.correct('original', 'correction-route')).grant;
    await fresh.deliver(route, 'second-correction', 'Second correction');
    h.complete('second-correction');
    assert.equal(fresh.read('second-correction').code, 'completed');
    assert.equal(h.correctionIncludes(publishedHead), true);
    assert.equal(h.effects('second-correction'), 1);
  });

  test(`${name}: missing authority and missing correction state hold without sending`, async (t) => {
    const h = await createHost(t), a = h.client('coordinator-a');
    assert.equal((await a.correct('missing', 'missing')).code, 'held');
    h.disableAuthority();
    const result = await a.offer(offer());
    assert.equal(result.code, 'unsupported');
    assert.match(result.reason, /authority/);
    assert.equal(h.sentFrames().length, 0);
    assert.equal(h.owner().generation, 0);
  });
}
