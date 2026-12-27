import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import * as shepherd from '../src/index.mjs';
import { checkpoint, saveCheck } from '../src/delivery.mjs';
import { promptHash } from '../src/history.mjs';
import { inspectWithReader } from '../src/retained.mjs';
import { readRetained } from '../src/retained-reader.mjs';
import { startFakeApp, writeHistory } from './fake-app.mjs';

const id = 'aaaaaaaa-0000-4000-8000-000000000001';
const other = 'bbbbbbbb-0000-4000-8000-000000000002';
const sent_at = '2026-11-01T00:00:00.000Z';
const text = 'private task';
const event = (data, extra) => `${JSON.stringify({ type: 'user.message', timestamp: sent_at, data, ...extra })}\n`;

function fixture() {
  const copilotHome = fs.mkdtempSync(path.join(os.tmpdir(), 'retained-'));
  const state = path.join(copilotHome, 'state');
  const opts = { copilotHome, state };
  const d = shepherd.deps(opts);
  const file = writeHistory(copilotHome, id, [['session.start', { sessionId: id }]]);
  const dir = path.join(state, 'send-checks');
  const save = (over = {}) => {
    const check = { session_id: id, request_id: randomUUID(), sent_at, status: 'queued', delivery_state: 'accepted',
      effective_delivery_mode: 'enqueue', hash: promptHash(text), marked: false, cursor: checkpoint(d, id), ...over };
    saveCheck(d, check);
    return check;
  };
  return { opts, file, dir, save,
    read: (options) => inspectWithReader({ ...opts, ...options }, readRetained),
    supervised: (options) => shepherd.inspectRetainedDeliveries({ ...opts, ...options }),
  };
}

test('retained history: a strict recheck finds late arrival without contacting the app or following a successor', async (t) => {
  const w = fixture();
  const app = await startFakeApp(w.opts.copilotHome);
  t.after(app.close);
  const first = w.save({ effective_delivery_mode: 'immediate', status: 'accepted' });
  const before = await w.read();
  assert.deepEqual([before.scope, before.queue, before.outstandingTotal, before.complete], ['retained-only', 'unavailable', null, false]);
  assert.equal(before.rows[0].history, 'not_observed');
  assert.equal(before.rows[0].delivery_state, 'accepted');
  w.save();
  writeHistory(w.opts.copilotHome, other, [['user.message', { content: text, requestId: first.request_id }]]);
  fs.writeFileSync(path.join(w.opts.state, 'lineage.json'), JSON.stringify({ sessions: { [other]: { predecessor: id } } }));
  const previous = JSON.parse(JSON.stringify(before));
  assert.equal((await w.read({ previous })).rows[0].history, 'not_observed');
  fs.appendFileSync(w.file, event({ content: text, requestId: first.request_id }));
  const snapshot = () => fs.readdirSync(w.opts.copilotHome, { recursive: true }).sort().map((name) => {
    const file = path.join(w.opts.copilotHome, name);
    const stat = fs.statSync(file);
    return [name, stat.ino, stat.mtimeMs, stat.isFile() ? fs.readFileSync(file, 'utf8') : null];
  });
  const original = snapshot();
  const after = await w.supervised({ previous });
  assert.deepEqual(after.rows.map((r) => [r.session_id, r.request_id, r.history, r.stamp]), [[id, first.request_id, 'received', before.rows[0].stamp]]);
  assert.equal(after.queue, 'unavailable');
  assert.deepEqual(snapshot(), original);
  assert.deepEqual([app.connections, app.received.length], [0, 0]);
  assert.doesNotMatch(JSON.stringify(after), /private task|session-state|not_sent|resend/);
});

test('an empty retained set is not an empty queue and never expands on recheck', async () => {
  const w = fixture();
  assert.equal((await w.read()).scan, 'unavailable');
  fs.mkdirSync(w.dir, { recursive: true });
  const previous = await w.read();
  assert.deepEqual([previous.rows, previous.complete, previous.outstandingTotal, previous.queue], [[], false, null, 'unavailable']);
  w.save();
  assert.deepEqual((await w.read({ previous })).rows, []);
  const full = await w.read();
  for (const bad of [null, [], {}, { ...full, rows: [] }, { ...full, rows: [...full.rows, ...full.rows] },
    { ...full, rows: [{ ...full.rows[0], session_id: '../elsewhere' }] }]) {
    const result = await w.read({ previous: bad });
    assert.deepEqual([result.scan, result.rows], ['unavailable', []]);
    assert.ok(result.reasons.includes('invalid-previous'));
  }
  assert.equal((await fixture().read({ previous: full })).scan, 'unavailable');
});

test('a clipped inventory cannot establish expiry or silently turn into a complete recheck', async () => {
  const w = fixture();
  w.save();
  const previous = await w.read();
  for (let i = 0; i < 1025; i++) fs.writeFileSync(path.join(w.dir, `bad-${i}`), '');
  const clipped = await w.read({ previous });
  assert.equal(clipped.scan === 'complete', false);
  assert.ok(clipped.reasons.includes('record-limit'));
  assert.equal(clipped.rows[0].reason, 'incomplete-inventory');
  for (let i = 0; i < 1025; i++) fs.unlinkSync(path.join(w.dir, `bad-${i}`));
  const later = await w.read({ previous: clipped });
  assert.equal(later.scan, 'partial');
  assert.ok(later.reasons.includes('prior-gap'));
});

test('missing, linked and non-regular inputs are unavailable without reading through them', async (t) => {
  const w = fixture();
  const check = w.save();
  const previous = await w.read();
  fs.renameSync(w.file, `${w.file}.old`);
  fs.appendFileSync(`${w.file}.old`, event({ content: text, requestId: check.request_id }));
  const missing = await w.read({ previous });
  assert.equal(missing.rows[0].history, 'unavailable');
  fs.symlinkSync(`${w.file}.old`, w.file);
  assert.equal((await w.read({ previous })).rows[0].history, 'unavailable');
  fs.unlinkSync(w.file);
  childProcess.execFileSync('mkfifo', [w.file]);
  const fifo = await w.supervised({ previous });
  assert.deepEqual([fifo.scan, fifo.rows[0].reason], ['partial', 'read-error']);
  t.diagnostic(`FIFO returned in ${fifo.elapsedMs.toFixed(1)} ms`);
  const record = path.join(w.dir, fs.readdirSync(w.dir)[0]);
  fs.writeFileSync(record, '{');
  assert.equal((await w.read({ previous })).rows[0].history, 'unavailable');
  fs.unlinkSync(record);
  fs.symlinkSync(`${w.file}.old`, record);
  assert.equal((await w.read({ previous })).rows[0].history, 'unavailable');
});

test('an expired, replaced, foreign or conflicting check is never silently dropped or credited', async () => {
  const w = fixture();
  const check = w.save({ message_id: 'm1' });
  const previous = await w.read();
  const [name] = fs.readdirSync(w.dir);
  const file = path.join(w.dir, name);
  const raw = fs.readFileSync(file);
  for (const change of [{ marked: true }, { message_id: 'm2' }, { hash: promptHash('other') }, { session_id: other }]) {
    fs.writeFileSync(file, JSON.stringify({ ...check, ...change }));
    const result = await w.read({ previous });
    assert.deepEqual([result.scan, result.rows[0].request_id, result.rows[0].history], ['partial', check.request_id, 'ambiguous']);
  }
  fs.writeFileSync(file, raw);
  fs.writeFileSync(path.join(w.dir, name.replace(/^\d+/, '1')), raw);
  assert.equal((await w.read({ previous })).rows[0].history, 'ambiguous');
  fs.unlinkSync(path.join(w.dir, name.replace(/^\d+/, '1')));
  const foreign = fixture();
  fs.mkdirSync(foreign.dir, { recursive: true });
  fs.writeFileSync(path.join(foreign.dir, name), raw);
  const wrong = await foreign.read();
  assert.deepEqual([wrong.scan, wrong.rows], ['partial', []]);
  fs.unlinkSync(file);
  const expired = await w.read({ previous });
  assert.deepEqual([expired.scan, expired.rows[0].reason], ['partial', 'expired-or-missing']);
});

test('history needs one exact top-level match, with no conflicting identity, content or duplicate', async () => {
  const w = fixture();
  const check = w.save({ message_id: 'message-1' });
  const exact = { content: text, requestId: check.request_id };
  const length = fs.statSync(w.file).size;
  const previous = await w.read();
  for (const [lines, expected] of [
    [event(exact, { agentId: 'worker' }), 'not_observed'],
    [event({ content: text }), 'ambiguous'],
    [event({ ...exact, message_id: 'different' }), 'ambiguous'],
    [event({ ...exact, sessionId: other }), 'ambiguous'],
    [event({ ...exact, request_id: 'different' }), 'ambiguous'],
    [event(exact, { session_id: other }), 'ambiguous'],
    [event(exact, { request_id: 'different' }), 'ambiguous'],
    [event({ ...exact, content: 'different' }), 'ambiguous'],
    [event(exact) + event(exact), 'ambiguous'],
    [event(exact) + event({ content: text }), 'ambiguous'],
    [event(exact) + '{"type":', 'unavailable'],
    [event(exact) + 'not JSON\n', 'unavailable'],
    [event({ content: text, message_id: check.message_id }), 'received'],
  ]) {
    fs.truncateSync(w.file, length);
    fs.appendFileSync(w.file, lines);
    const result = await w.read({ previous });
    assert.equal(result.rows[0].history, expected, lines);
    if (expected === 'ambiguous' || expected === 'unavailable') assert.equal(result.scan, 'partial');
  }
  fs.renameSync(w.file, `${w.file}.old`);
  fs.copyFileSync(`${w.file}.old`, w.file);
  assert.equal((await w.read({ previous })).rows[0].history, 'unavailable');
});

test('one history event cannot credit two receipts or a cursor inside a line', async () => {
  const w = fixture();
  const a = w.save({ message_id: 'shared' });
  w.save({ message_id: 'shared' });
  w.save({ cursor: { ...a.cursor, offset: a.cursor.offset + 1 } });
  fs.appendFileSync(w.file, event({ content: text, messageId: 'shared' }));
  const result = await w.read();
  assert.deepEqual(result.rows.map((r) => r.history).sort(), ['ambiguous', 'ambiguous', 'unavailable']);
});

test('a recheck accounts for a newly retained competing claim without adding it to the result', async () => {
  const w = fixture();
  const a = w.save({ message_id: 'shared' });
  const previous = await w.read();
  w.save({ message_id: 'shared' });
  fs.appendFileSync(w.file, event({ content: text, messageId: 'shared' }));
  const after = await w.read({ previous });
  assert.deepEqual(after.rows.map((r) => [r.request_id, r.history]), [[a.request_id, 'ambiguous']]);
  assert.equal(after.scan, 'partial');
});

test('an exact send marker with changed content conflicts even without app IDs', async () => {
  const w = fixture();
  const request_id = randomUUID();
  const label = `Agent <!-- shepherd-request: ${request_id} -->`;
  w.save({ request_id, marked: true, hash: promptHash(`${label}\n${text}`) });
  const previous = await w.read();
  fs.appendFileSync(w.file, event({ content: `${label}\nchanged` }));
  assert.equal((await w.read({ previous })).rows[0].history, 'ambiguous');
  fs.appendFileSync(w.file, event({ content: `${label}\n${text}` }));
  assert.equal((await w.read({ previous })).rows[0].history, 'ambiguous');
});

test('a previous arrival cannot disappear after same-inode truncation or an unreadable intermediate pass', async () => {
  const w = fixture();
  const check = w.save();
  const cursor = fs.statSync(w.file);
  fs.appendFileSync(w.file, event({ requestId: check.request_id, content: text }));
  const before = await w.read();
  assert.equal(before.rows[0].history, 'received');
  const altered = structuredClone(before);
  altered.rows[0].history = 'not_observed';
  fs.truncateSync(w.file, cursor.size);
  assert.equal(fs.statSync(w.file).ino, cursor.ino);
  const after = await w.read({ previous: before });
  assert.deepEqual([after.scan, after.rows[0].history], ['partial', 'ambiguous']);
  assert.equal((await w.read({ previous: altered })).scan, 'unavailable');
  fs.appendFileSync(w.file, '{');
  const gap = await w.read({ previous: before });
  assert.equal(gap.rows[0].history, 'unavailable');
  fs.truncateSync(w.file, cursor.size);
  for (const previous of [after, gap]) {
    const later = await w.read({ previous });
    assert.deepEqual([later.scan, later.rows[0].history, later.rows[0].previouslyReceived], ['partial', 'ambiguous', true]);
  }
});

test('only canonical Shepherd timestamps leave the reader, never extra text tolerated by Date.parse', async () => {
  const w = fixture();
  w.save({ sent_at: 'Sun, 01 Nov 2026 00:00:00 GMT (private note)' });
  w.save({ sent_at: '2026-11-01T00:00:00Z' });
  const valid = w.save();
  const result = await w.read();
  assert.equal(result.scan, 'partial');
  assert.deepEqual(result.rows.map((r) => [r.request_id, r.sent_at]), [[valid.request_id, sent_at]]);
  assert.doesNotMatch(JSON.stringify(result), /private note/);
});

test('a marked enqueue needs its exact marker and a lost acknowledgement stays unknown', async () => {
  const w = fixture();
  const request_id = randomUUID();
  const content = `Agent <!-- shepherd-request: ${request_id} -->\n${text}`;
  w.save({ request_id, hash: promptHash(content), marked: true, status: 'failed', delivery_state: 'unknown' });
  fs.appendFileSync(w.file, event({ content }));
  const result = await w.read();
  assert.deepEqual([result.rows[0].delivery_state, result.rows[0].history], ['unknown', 'received']);
});

test('limit reads before allocating: a large record, an oversized line, and a full aggregate window', async (t) => {
  const w = fixture();
  w.save();
  w.save();
  const receiptBytes = fs.readdirSync(w.dir).reduce((sum, f) => sum + fs.statSync(path.join(w.dir, f)).size, 0);
  const cursor = fs.statSync(w.file).size;
  fs.truncateSync(w.file, cursor + 100 * 1024 * 1024);
  let actual = 0;
  const read = fs.readSync;
  t.mock.method(fs, 'readSync', (...args) => {
    const n = read(...args);
    actual += n;
    return n;
  });
  const huge = await w.read();
  assert.equal(huge.bytesRead, actual);
  assert.ok(huge.bytesRead <= receiptBytes + 8 * 1024 * 1024 + 16384);
  assert.ok(huge.rows.every((r) => r.history === 'unavailable'));
  fs.truncateSync(w.file, cursor);
  const line = JSON.stringify({ type: 'tool.execution_complete', data: { result: 'x'.repeat(512 * 1024) } }) + '\n';
  for (let i = 0; i < 130; i++) fs.appendFileSync(w.file, line);
  actual = 0;
  const result = await w.read();
  assert.equal(result.scan, 'partial');
  assert.equal(result.bytesRead, 64 * 1024 * 1024);
  assert.equal(result.bytesRead, actual);
  assert.ok(result.rows.every((r) => r.reason === 'byte-limit'));
  t.diagnostic(`aggregate ${result.bytesRead} bytes, oversized line ${huge.bytesRead} bytes`);
  fs.truncateSync(w.file, cursor);
  const [name] = fs.readdirSync(w.dir);
  fs.truncateSync(path.join(w.dir, name), 128 * 1024 * 1024);
  const capped = await w.read();
  assert.equal(capped.scan, 'partial');
  assert.ok(capped.bytesRead <= receiptBytes);
  assert.equal(capped.rows.length, 1);
});

test('one bounded reader handles a saturated retained set without multiplying history reads', async (t) => {
  const w = fixture();
  const check = w.save();
  const name = fs.readdirSync(w.dir)[0];
  const raw = fs.readFileSync(path.join(w.dir, name), 'utf8');
  let records = Buffer.byteLength(raw);
  for (let i = 1; i < 1024; i++) {
    const request = randomUUID();
    const key = promptHash(JSON.stringify([path.resolve(w.opts.copilotHome), id, request]));
    fs.writeFileSync(path.join(w.dir, `${Date.parse(sent_at)}-${key}.json`), raw.replace(check.request_id, request));
    records += Buffer.byteLength(raw);
  }
  const tail = event({ content: 'x'.repeat(256 * 1024), requestId: 'unrelated' });
  fs.appendFileSync(w.file, tail);
  const result = await w.supervised();
  assert.equal(result.rows.length, 1024);
  assert.equal(result.bytesRead, records + 1 + Buffer.byteLength(tail));
  assert.ok(result.rows.every((r) => r.history === 'not_observed'));
  t.diagnostic(`1,024 records: ${result.bytesRead} bytes in ${result.elapsedMs.toFixed(1)} ms`);
});

test('a blocked reader is stopped and reaped on a wall-clock deadline; no late results escape', async (t) => {
  const w = fixture();
  w.save();
  const previous = await w.read();
  const fork = childProcess.fork;
  const reached = path.join(os.tmpdir(), randomUUID());
  const ino = fs.statSync(w.file).ino;
  let reader;
  t.mock.method(childProcess, 'fork', (module, args, options) => {
    const stall = `import fs from 'node:fs'; const read = fs.readSync; fs.readSync = (fd, ...rest) => {
      if (fs.fstatSync(fd).ino !== ${ino}) return read(fd, ...rest);
      fs.writeFileSync(${JSON.stringify(reached)}, 'reading');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    };`;
    reader = fork(module, args, { ...options, execArgv: [...options.execArgv, `--import=data:text/javascript,${encodeURIComponent(stall)}`] });
    return reader;
  });
  const start = performance.now();
  const result = await w.supervised({ previous, timeoutMs: 1000 });
  const elapsed = performance.now() - start;
  t.diagnostic(`blocked reader returned in ${elapsed.toFixed(1)} ms`);
  assert.equal(fs.readFileSync(reached, 'utf8'), 'reading');
  assert.ok(elapsed >= 900 && elapsed < 1250);
  assert.equal(result.scan, 'unavailable');
  assert.ok(result.reasons.includes('deadline'));
  assert.equal(result.rows[0].request_id, previous.rows[0].request_id);
  assert.equal(result.rows[0].history, 'unavailable');
  assert.equal(reader.connected, false);
  assert.equal(reader.signalCode, 'SIGKILL');
});

test('a delayed close cannot hold the caller or permit an overlapping replacement', async (t) => {
  const w = fixture();
  w.save();
  const previous = await w.read();
  const fork = childProcess.fork;
  let reader, closed, signal;
  const spawn = t.mock.method(childProcess, 'fork', (module, args, options) => {
    const stall = 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);';
    reader = fork(module, args, { ...options, execArgv: [...options.execArgv, `--import=data:text/javascript,${encodeURIComponent(stall)}`] });
    closed = once(reader, 'close');
    const kill = reader.kill.bind(reader);
    let teardown;
    t.after(() => {
      clearTimeout(teardown);
      if (reader.exitCode === null && reader.signalCode === null) kill('SIGKILL');
    });
    // Model a successful kill request with the actual process exit delayed past the caller's deadline.
    reader.kill = (requested) => {
      signal = requested;
      teardown = setTimeout(() => kill(requested), 700);
      return true;
    };
    return reader;
  });
  const start = performance.now();
  const first = await w.supervised({ previous, timeoutMs: 150 });
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 250);
  assert.ok(first.reasons.includes('deadline'));
  assert.ok(first.reasons.includes('cleanup-pending'));
  assert.equal(signal, 'SIGKILL');
  assert.equal(reader.signalCode, null);
  reader.emit('message', { ...previous, rows: [] });
  const blocked = await w.supervised({ previous, timeoutMs: 150 });
  assert.ok(blocked.reasons.includes('reader-busy'));
  assert.equal(spawn.mock.callCount(), 1);
  let timer;
  const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('reader did not close')), 3000); });
  try { assert.deepEqual(await Promise.race([closed, limit]), [null, 'SIGKILL']); }
  finally { clearTimeout(timer); }
  assert.equal(reader.connected, false);
  assert.equal(first.rows.length, 1);
  t.diagnostic(`delayed teardown returned in ${elapsed.toFixed(1)} ms, reader reaped in ${(performance.now() - start).toFixed(1)} ms`);
  spawn.mock.restore();
  const next = await w.supervised({ previous });
  assert.deepEqual(next.rows, previous.rows);
});
