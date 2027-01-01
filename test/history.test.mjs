import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFER, READY, continuedSince, lastReply, lastTurnAt, loopState, readTail, tookTurnSince } from '../src/index.mjs';
import { derivedFromHistory, linesUntilWindow, loopDetails, unanswered } from '../src/history.mjs';
import { parseLines, tailFacts } from '../src/rows.mjs';

const ev = (type, data = {}, at = Date.now()) => JSON.stringify({ type, data, timestamp: new Date(at).toISOString() });

test('loopState: working mid-turn, between tool turns and on a running subagent; not working when finished or stopped', () => {
  const run = (...types) => loopState(types.map((t) => (Array.isArray(t) ? ev(t[0], t[1]) : ev(t))));
  assert.equal(run('user.message', 'assistant.turn_start').working, true);
  assert.equal(run('user.message', 'assistant.turn_start', ['assistant.message', { toolRequests: [{}] }], 'assistant.turn_end').working, true, 'a turn that asked for tools is cut between turns');
  assert.equal(run('user.message', 'assistant.turn_start', ['assistant.message', { toolRequests: [] }], 'assistant.turn_end').working, false);
  assert.equal(run('user.message', 'assistant.turn_start', 'subagent.started', ['assistant.message', { toolRequests: [] }], 'assistant.turn_end').working, true);
  assert.equal(run('user.message', 'assistant.turn_start', ['abort', { reason: 'user_initiated' }]).working, false);
  assert.equal(run('user.message', 'assistant.turn_start', ['abort', { reason: 'subagent_cancelled' }]).working, true, 'only a person\'s stop counts');
  assert.equal(run().working, false);
});

test('a credit limit is not a person stopping an unanswered turn', () => {
  const lines = [ev('user.message'), ev('assistant.turn_start'), ev('abort', { reason: 'autopilot_credit_limit' })];
  assert.equal(loopState(lines).working, true);
  assert.equal(unanswered(lines), true);
  assert.equal(tailFacts(parseLines(lines)).loopCut, true);
});

test('loopState: a background shell that never reported back keeps the session working', () => {
  const lines = [
    ev('user.message'),
    ev('tool.execution_start', { toolCallId: 't1', toolName: 'bash', arguments: { mode: 'async', description: 'watch build' } }),
    ev('tool.execution_complete', { toolCallId: 't1', result: 'shellId: 7' }),
    ev('assistant.turn_start'),
    ev('assistant.message', { toolRequests: [] }),
    ev('assistant.turn_end'),
  ];
  assert.match(loopState(lines).why, /waiting on shell "watch build"/);
  assert.equal(loopState([...lines, ev('system.notification', { kind: { shellId: 7 } })]).working, false);
});

const movedForMessage = '<command with shellId: 7 moved to background for a new user message. It is still running. You will be automatically notified when it completes.>';

test('a background shell stays owed after a timeout, a new message or an async start until its own completion or stop', () => {
  const printed = '<command with shellId: 8 is still running after 30 seconds.\nordinary program output\n';
  const overrun = printed + '<command with shellId: 7 is still running after 30 seconds.';
  const newTurn = [ev('user.message'), ev('assistant.turn_start')];
  for (const [mode, result, ...activity] of [
    ['sync', overrun], [undefined, overrun], ['async', 'shellId: 7'],
    ['sync', { content: movedForMessage }, ...newTurn],
    [undefined, printed + movedForMessage, ...newTurn],
  ]) {
    const lines = [
      ev('tool.execution_start', { toolCallId: 'run', toolName: 'bash', arguments: { mode, description: 'check build', command: 'check-build --queue example' } }),
      ev('tool.execution_complete', { toolCallId: 'run', result }),
      ...activity,
      ev('assistant.message', { content: 'Done.', toolRequests: [] }),
      ev('assistant.turn_end'),
    ];
    const owed = [{ name: 'shell "check build"', command: 'check-build --queue example' }];
    assert.deepEqual(loopDetails(lines).owed, owed, activity.length ? 'shell still running after a new message' : mode);
    lines.push(ev('session.task_complete', { summary: 'Done.' }));
    assert.deepEqual(loopDetails(lines), { working: false, why: 'task complete', owed });
    assert.deepEqual(loopState(lines), { working: false, why: 'task complete' });
    for (const [toolName, shellId, result, success, open] of [
      ['read_bash', 7, '<shellId: 7 completed with exit code 0>', true, false],
      ['read_bash', 8, '<shellId: 8 completed with exit code 0>', true, true],
      ['stop_bash', 7, 'Stopped', true, false],
      ['stop_bash', 8, 'Stopped', true, true],
      ['read_bash', 7, '<command with shellId: 7 is still running after 30 seconds.', true, true],
      ...(mode === 'async' ? [] : [
        ['read_bash', 7, '<shellId: 8 completed with exit code 0>', true, true],
        ['read_bash', 7, 'command printed: not found; stopped', true, true],
        ['stop_bash', 7, 'Stop failed', false, true],
      ]),
    ]) {
      const after = [...lines,
        ev('tool.execution_start', { toolCallId: 'read', toolName, arguments: { shellId } }),
        ev('tool.execution_complete', { toolCallId: 'read', result, success }),
      ];
      assert.deepEqual(loopDetails(after).owed, open ? owed : undefined, `${mode}: ${toolName} ${shellId} ${result}`);
      assert.deepEqual(loopDetails([...after, ev('assistant.turn_end')]).owed, open ? owed : undefined);
    }
    for (const type of ['assistant.turn_start', 'assistant.message', 'user.message']) assert.deepEqual(loopDetails([...lines, ev(type)]).owed, owed);
    for (const type of ['session.start', 'session.resume']) assert.equal(loopDetails([...lines, ev(type), ev('assistant.turn_end')]).owed, undefined);
    assert.deepEqual(loopDetails([...lines, ev('abort')]), { working: false, why: 'stopped by the person' });
    assert.deepEqual(loopDetails([...lines, ev('system.notification', { kind: { type: 'shell_completed', shellId: 8 } })]).owed, owed);
    assert.equal(loopDetails([...lines, ev('system.notification', { kind: { type: 'shell_completed', shellId: '7' } })]).owed, undefined);
    const other = [...lines,
      ev('tool.execution_start', { toolCallId: 'other', toolName: 'bash', arguments: { mode: 'async', description: 'other build' } }),
      ev('tool.execution_complete', { toolCallId: 'other', result: 'shellId: 8' }),
      ev('system.notification', { kind: { type: 'shell_completed', shellId: 8 } }),
      ev('assistant.turn_end'),
    ];
    assert.deepEqual(loopDetails(other).owed, owed, 'another async shell can start and finish without closing this one');
  }
});

test('sync commands that finish within their wait or lack a background receipt are never owed', () => {
  for (const output of [
    '<shellId: 7 completed with exit code 0>', 'shellId: 7', 'command printed: still running', '',
    '<command with shellId: 7 is still running after 30 seconds.\n<shellId: 7 completed with exit code 0>',
    `${movedForMessage}\n<shellId: 7 completed with exit code 1>`,
    `program printed: ${movedForMessage}`,
    '<command with shellId: 7 moved to background for a new user message.>',
  ]) for (const result of [output, { content: output }]) {
    const lines = [
      ev('tool.execution_start', { toolCallId: 'run', toolName: 'bash', arguments: { mode: 'sync', shellId: '7' } }),
      ev('tool.execution_complete', { toolCallId: 'run', result }),
      ev('assistant.message', { content: 'Done.', toolRequests: [] }),
      ev('assistant.turn_end'),
    ];
    assert.deepEqual(loopDetails(lines), { working: false, why: 'its turn had ended' });
    assert.deepEqual(loopDetails([...lines, ev('session.task_complete')]), { working: false, why: 'task complete' });
  }
});

test('an overrun with missing argument metadata remains listed', () => {
  assert.deepEqual(loopDetails([
    ev('tool.execution_start', { toolCallId: 'run', toolName: 'bash' }),
    ev('tool.execution_complete', { toolCallId: 'run', result: '<command with shellId: 7 is still running after 30 seconds.' }),
    ev('session.task_complete'),
  ]).owed, [{ name: 'shell "shell"', command: undefined }], 'an overrun receipt still counts when argument metadata is absent');
});

test('lastReply: ready, defer (with its lanes), and only a line of its own counts', () => {
  const t0 = 1_000_000;
  const msg = (text, at) => ev('assistant.message', { content: text }, at);
  assert.deepEqual(lastReply([msg(`Pushed.\n${READY}`, t0 + 5)], t0), { kind: 'ready', at: t0 + 5 });
  assert.equal(lastReply([msg('`READY-TO-RESTART`.', t0 + 5)], t0).kind, 'ready', 'markdown around the line does not matter');
  assert.equal(lastReply([msg(`I will say ${READY} when done`, t0 + 5)], t0), null, 'only a line of its own counts');
  assert.equal(lastReply([msg(READY, t0 - 5)], t0), null, 'a message from before the ask does not count');
  assert.deepEqual(lastReply([msg(`Two lanes are mid-run.\n${DEFER}: 3 lanes running, about 45 min`, t0 + 5)], t0), { kind: 'defer', at: t0 + 5, lanes: 3, minutes: 45 });
  assert.deepEqual(lastReply([msg(`**${DEFER}: 1 lane running**`, t0 + 5)], t0), { kind: 'defer', at: t0 + 5, lanes: 1, minutes: null }, 'the estimate is optional');
  assert.equal(lastReply([msg(`${DEFER}: 3 lanes running, about 45 min`, t0 + 5), msg(READY, t0 + 9)], t0).kind, 'ready', 'the latest answer counts');
  assert.equal(lastReply([msg(READY, t0 + 5), msg(`${DEFER}: 2 lanes running, about 5 min`, t0 + 9)], t0).kind, 'defer');
});

test('lastTurnAt, continuedSince and tookTurnSince read only the agent loop, not a resume marker', () => {
  const lines = [ev('user.message', {}, 1000), ev('assistant.turn_start', {}, 2000), ev('session.resume', {}, 9000)];
  assert.equal(lastTurnAt(lines), 2000);
  assert.equal(lastTurnAt([]), null);
  assert.equal(continuedSince(lines, 1500), false, 'the only user message is before 1500');
  assert.equal(continuedSince([ev('user.message', {}, 2000)], 1500), true);
  assert.equal(tookTurnSince(lines, 1500), true);
  assert.equal(tookTurnSince(lines, 2000), false, 'strictly after');
});

test('readTail: the last lines of a file, a missing file is no lines, a partial first line is dropped', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-tail-'));
  const f = path.join(dir, 'events.jsonl');
  try {
    assert.deepEqual(readTail(path.join(dir, 'nope.jsonl')), []);
    fs.writeFileSync(f, 'aaaa\nbb\nc\n');
    assert.deepEqual(readTail(f), ['aaaa', 'bb', 'c', ''], 'a file that fits is read whole');
    assert.deepEqual(readTail(f, 5), ['c', ''], 'the first line of a cut tail is dropped');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('derivedFromHistory and linesUntilWindow: reuse unchanged history, invalidate on file change or time boundary, and isolate sessions and homes', () => {
  const t0 = Date.parse('2026-11-16T12:00:00Z');
  const sidA = 'aaaaaaaa-0000-4000-8000-000000000011';
  const sidB = 'bbbbbbbb-0000-4000-8000-000000000022';
  const linesById = {
    [sidA]: [ev('user.message', {}, t0 - 60_000), ev('assistant.turn_start', {}, t0 - 30_000), ev('assistant.turn_end', {}, t0 + 60_000)],
    [sidB]: [ev('user.message', {}, t0 - 60_000), ev('assistant.turn_start', {}, t0 - 50_000), ev('assistant.turn_end', {}, t0 - 40_000)],
  };
  const stamps = new Map([
    [sidA, { key: 'a1', mtime: t0 - 10_000 }],
    [sidB, { key: 'b1', mtime: t0 - 10_000 }],
  ]);
  const reads = new Map();
  const makeFake = (copilotHome) => ({
    copilotHome,
    historyPath: (id) => path.join(copilotHome, 'session-state', id, 'events.jsonl'),
    historyStamp: (id) => stamps.get(id) ?? null,
    history: (id) => {
      reads.set(`${copilotHome}:${id}`, (reads.get(`${copilotHome}:${id}`) ?? 0) + 1);
      return { lines: linesById[id] ?? [], mtime: stamps.get(id)?.mtime ?? 0 };
    },
  });
  const deriveLive = (at) => ({ lines }) => {
    const w = linesUntilWindow(lines, at);
    return { loop: loopState(w.lines).working, from: w.from, until: w.until };
  };
  const validLive = (v, at) => at >= v.from && at < v.until;

  const home1 = makeFake('/fake/home-1');
  const home2 = makeFake('/fake/home-2');

  // Repeated unchanged passes before the future event reuse the cache.
  assert.equal(derivedFromHistory(home1, sidA, t0, 'live', deriveLive(t0), validLive).loop, true);
  assert.equal(derivedFromHistory(home1, sidA, t0 + 30_000, 'live', deriveLive(t0 + 30_000), validLive).loop, true);
  assert.equal(reads.get(`/fake/home-1:${sidA}`), 1, 'unchanged history within the validity window is read once');

  // Crossing the future event timestamp invalidates the cache without any file change.
  assert.equal(derivedFromHistory(home1, sidA, t0 + 60_000, 'live', deriveLive(t0 + 60_000), validLive).loop, false);
  assert.equal(reads.get(`/fake/home-1:${sidA}`), 2, 'reaching the future event re-reads and updates the verdict');
  assert.equal(derivedFromHistory(home1, sidA, t0 + 120_000, 'live', deriveLive(t0 + 120_000), validLive).loop, false);
  assert.equal(reads.get(`/fake/home-1:${sidA}`), 2, 'passes after the last event stay cached');

  // Stepping `now` back earlier than `from` or earlier than `stamp.mtime` never serves a newer cached verdict.
  assert.equal(derivedFromHistory(home1, sidA, t0, 'live', deriveLive(t0), validLive).loop, true);
  assert.equal(reads.get(`/fake/home-1:${sidA}`), 3, 'an earlier clock invalidates a later window');
  assert.equal(derivedFromHistory(home1, sidA, t0 - 20_000, 'live', deriveLive(t0 - 20_000), validLive).loop, true);
  assert.equal(reads.get(`/fake/home-1:${sidA}`), 4, 'a file newer than now is never served from cache');

  // Different sessions and different homes never mix.
  assert.equal(derivedFromHistory(home1, sidB, t0, 'live', deriveLive(t0), validLive).loop, false);
  assert.equal(reads.get(`/fake/home-1:${sidB}`), 1);
  assert.equal(derivedFromHistory(home2, sidA, t0, 'live', deriveLive(t0), validLive).loop, true);
  assert.equal(reads.get(`/fake/home-2:${sidA}`), 1, 'a second home has its own cache slot');

  // Changing a session's file stamp invalidates only that session.
  linesById[sidB] = [ev('user.message', {}, t0 - 60_000), ev('assistant.turn_start', {}, t0 - 50_000)];
  stamps.set(sidB, { key: 'b2', mtime: t0 });
  assert.equal(derivedFromHistory(home1, sidB, t0, 'live', deriveLive(t0), validLive).loop, true);
  assert.equal(reads.get(`/fake/home-1:${sidB}`), 2);
});
