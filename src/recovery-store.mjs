// There is no mixed-writer upgrade or downgrade. Only an empty state location can
// start this format. A directory at the old JSON path defeats blind replacement,
// but old candidate creators can act *before* writing; they must stay off.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const abruptRecoveryStateFile = (dir) => path.join(dir, 'abrupt-recovery.json');
const ledgerFile = (dir) => path.join(dir, 'recovery.sqlite');
const stat = (file) => fs.lstatSync(file, { throwIfNoEntry: false });
const authorityFormat = /^shepherd-recovery-v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const deliveryStateKey = (card, token, worker) => `${card}|${token}|${worker}`;
export const continuationProbe = (card, token, worker) => `shepherd-recovery:${card}:${token.slice(0, 12)}:${worker.slice(0, 8)}`;

function checkDelivery(entry, key) {
  if (typeof entry?.card !== 'string' || typeof entry.leaseToken !== 'string' || typeof entry.selectedWorkerId !== 'string'
    || deliveryStateKey(entry.card, entry.leaseToken, entry.selectedWorkerId) !== key
    || entry.probe !== continuationProbe(entry.card, entry.leaseToken, entry.selectedWorkerId)
    || !Number.isFinite(entry.sentAtMs)
    || !((entry.outcome === 'uncertain' && entry.deliveryState === 'unknown')
      || (entry.outcome === 'delivered' && entry.deliveryState === 'accepted')
      || (entry.outcome === 'failed' && entry.deliveryState === 'not_sent'))) {
    throw new Error('continuation delivery is incomplete or does not match the recovery');
  }
  return entry;
}

function syncDirectory(dir) {
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

export function ensureRecoveryDirectory(dir) {
  const missing = [];
  let current = path.resolve(dir);
  while (!stat(current)) {
    missing.push(current);
    const parent = path.dirname(current);
    if (current === parent) throw new Error('cannot verify recovery directory ancestry');
    current = parent;
  }
  if (!missing.length) return false;
  // A failed sync can leave a visible name. Recheck that last name on retry,
  // then make each new ancestor durable before creating anything beneath it.
  syncDirectory(path.dirname(current));
  for (const child of missing.reverse()) {
    try { fs.mkdirSync(child, { mode: 0o700 }); }
    catch (error) {
      if (error.code !== 'EEXIST' || !stat(child)?.isDirectory()) throw error;
      if (child === path.resolve(dir)) return false;
    }
    syncDirectory(path.dirname(child));
  }
  return true;
}

function initialize(db, dir, fence, marker) {
  db.exec(`
    CREATE TABLE authority (id TEXT PRIMARY KEY) STRICT;
    CREATE TABLE links (card TEXT, previous TEXT, PRIMARY KEY (card, previous)) STRICT;
    CREATE TABLE attempts (
      id TEXT PRIMARY KEY, card TEXT NOT NULL, scope TEXT NOT NULL, maximum INTEGER NOT NULL,
      charged INTEGER NOT NULL DEFAULT 1 CHECK (charged IN (0, 1)),
      record TEXT NOT NULL, deliveryKey TEXT, delivery TEXT,
      CHECK ((deliveryKey IS NULL) = (delivery IS NULL))
    ) STRICT;
    CREATE INDEX by_card ON attempts(card);
    CREATE INDEX by_delivery ON attempts(deliveryKey);
    CREATE UNIQUE INDEX single_dispatch ON attempts(deliveryKey)
      WHERE deliveryKey IS NOT NULL AND delivery ->> 'outcome' IS NOT 'failed';
  `);
  const id = `shepherd-recovery-v1:${randomUUID()}`;
  const fd = fs.openSync(marker, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, id);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  syncDirectory(fence);
  syncDirectory(dir);
  // A crash before the marker is durable leaves an unsealed ledger, even if
  // all the marker bytes are visible. Never finish another process's setup.
  db.prepare('INSERT INTO authority VALUES (?)').run(id);
}

function checkPaths(dir) {
  // A legacy creator could die after staging its first debit but before rename.
  if (stat(dir) && fs.readdirSync(dir).some((name) => /^\.abrupt-recovery\.json\.\d+\.[0-9a-f]{8}\.tmp$/i.test(name))) {
    throw new Error(`unfinished legacy recovery update in ${dir}`);
  }
  if (stat(path.join(dir, 'recovery-deliveries'))) throw new Error(`legacy delivery journal in ${dir}`);
  if (stat(`${ledgerFile(dir)}-wal`) || stat(`${ledgerFile(dir)}-shm`)) throw new Error(`unexpected recovery WAL in ${dir}`);
  const fence = stat(abruptRecoveryStateFile(dir));
  const file = stat(ledgerFile(dir));
  if (!fence && !file) {
    if (stat(`${ledgerFile(dir)}-journal`)) throw new Error(`orphaned recovery journal in ${dir}`);
    return false;
  }
  if (!fence?.isDirectory() || !file?.isFile()) throw new Error(`legacy or incomplete recovery state in ${dir}`);
  return true;
}

function checkJournalFormat(file) {
  // SQLite can create sidecars even on a read-only open. Check the on-disk
  // write/read versions (header bytes 18 and 19) before SQLite sees the file.
  const versions = Buffer.alloc(2);
  const fd = fs.openSync(file, 'r');
  try {
    if (fs.readSync(fd, versions, 0, 2, 18) !== 2 || versions[0] !== 1 || versions[1] !== 1) {
      throw new Error('unsupported recovery journal mode');
    }
  } finally { fs.closeSync(fd); }
}

function checkAttemptKeys(db) {
  // A lookup by the requested key alone cannot see a debit or an uncertain
  // send filed under a different key. Compare the indexes with the saved facts.
  const mismatch = db.prepare(`
    SELECT 1 FROM attempts WHERE card IS NOT record ->> 'card'
      OR charged IS NOT (record ->> 'outcome' IS NOT 'not-attempted')
      OR (charged = 0 AND (delivery IS NOT NULL OR record ->> 'successorId' IS NOT NULL))
      OR (delivery IS NULL AND record ->> 'authorityMode' IS NOT 'read-only-candidate')
      OR (record ->> 'authorityMode' = 'read-only-candidate' AND (
        json_type(record, '$.predecessorId') IS NOT 'text'
        OR length(trim(record ->> 'predecessorId')) = 0
        OR (json_type(record, '$.successorId') IS NOT 'text' AND json_type(record, '$.successorId') IS NOT 'null')
        OR length(trim(record ->> 'successorId')) = 0
        OR (record ->> 'outcome' = 'recovered' AND json_type(record, '$.successorId') IS NOT 'text')
      ))
      OR (delivery IS NOT NULL AND (
        record ->> 'authorityMode' IS NOT 'write-resumption'
        OR card IS NOT delivery ->> 'card'
        OR deliveryKey IS NOT (card || '|' || (delivery ->> 'leaseToken') || '|' || (delivery ->> 'selectedWorkerId'))
        OR record ->> 'leaseToken' IS NOT delivery ->> 'leaseToken'
        OR record ->> 'selectedWorkerId' IS NOT delivery ->> 'selectedWorkerId'
        OR record ->> 'deliveryState' IS NOT delivery ->> 'deliveryState'
        OR delivery ->> 'outcome' IS NOT CASE WHEN record ->> 'outcome' = 'reconciled-delivered'
          THEN 'delivered' ELSE record ->> 'outcome' END
      ))
    LIMIT 1
  `).get();
  if (mismatch) throw new Error('recovery attempt does not match its card or delivery');
}

// Only synchronous ledger work runs in a transaction. Neither the app nor the
// delivery transport is called with a transaction open. Plans never initialize.
function withLedger(dir, mode, work) {
  if (!dir) throw new Error('recovery needs a persistent state directory');
  const write = mode !== 'read' && mode !== 'inspect';
  const fence = abruptRecoveryStateFile(dir);
  const marker = path.join(fence, 'authority');
  const file = ledgerFile(dir);
  const fresh = !checkPaths(dir);
  if (fresh) {
    if (!write) return work(null);
    if (mode === 'finish') throw new Error('the recovery store disappeared during the attempt');
    // Only the process that creates the fence can seal the ledger.
    if (!ensureRecoveryDirectory(fence)) throw new Error(`recovery initialization already started in ${dir}`);
    fs.closeSync(fs.openSync(file, 'wx', 0o600));
  }
  if (!fresh) {
    if (!stat(marker)?.isFile()) throw new Error(`missing recovery authority in ${dir}`);
    if (!authorityFormat.test(fs.readFileSync(marker, 'utf8'))) throw new Error(`invalid recovery authority in ${dir}`);
    checkJournalFormat(file);
  }
  // After a process dies inside a transaction SQLite must roll it back before
  // the first read. Only apply may do that, and only for an existing store.
  const rollback = mode === 'inspect' && stat(`${file}-journal`)?.isFile();
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: !write && !rollback });
  try {
    db.exec('PRAGMA busy_timeout=5000');
    if (db.prepare('PRAGMA journal_mode').get().journal_mode !== 'delete') throw new Error('unsupported recovery journal mode');
    if (write) db.exec('PRAGMA synchronous=EXTRA; PRAGMA fullfsync=ON');
    if (fresh) initialize(db, dir, fence, marker);
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    const rows = db.prepare('SELECT CAST(id AS BLOB) AS id FROM authority').all();
    const seal = stat(marker)?.isFile() ? fs.readFileSync(marker) : null;
    if (!checkPaths(dir) || rows.length !== 1 || !seal?.equals(rows[0].id)
      || !authorityFormat.test(seal.toString())) {
      throw new Error(`missing or inconsistent recovery authority in ${dir}`);
    }
    checkAttemptKeys(db);
    const value = work(db);
    db.exec('COMMIT');
    return value;
  } finally { db.close(); }
}

// A move joins budgets permanently, in both directions. UNION counts even
// overlapping merge histories once. The preview includes proposed links only.
function budget(db, { card, previousCards, maxAttempts }) {
  const attempts = db ? db.prepare(`
    WITH RECURSIVE family(name) AS (
      SELECT value FROM json_each(?)
      UNION SELECT previous FROM links JOIN family ON card = name
      UNION SELECT card FROM links JOIN family ON previous = name
    )
    SELECT count(*) AS n FROM attempts WHERE card IN family AND charged = 1
  `).get(JSON.stringify([card, ...previousCards])).n : 0;
  return { attempts, maxAttempts, remaining: Math.max(0, maxAttempts - attempts) };
}

function prior(db, key) {
  if (!db || !key) return null;
  const row = db.prepare('SELECT id, delivery FROM attempts WHERE deliveryKey = ? ORDER BY rowid DESC LIMIT 1').get(key);
  if (!row) return null;
  const entry = checkDelivery(JSON.parse(row.delivery), key);
  return entry.outcome === 'failed' ? null : { id: row.id, entry };
}

function candidateFacts(db, scope, predecessorId) {
  const records = db && predecessorId ? db.prepare(`
    WITH RECURSIVE family(name) AS (
      SELECT value FROM json_each(?)
      UNION SELECT previous FROM links JOIN family ON card = name
      UNION SELECT card FROM links JOIN family ON previous = name
    )
    SELECT record ->> 'successorId' AS id, record ->> 'predecessorId' AS predecessorId,
      record ->> 'outcome' AS outcome FROM attempts
    WHERE card IN family
      AND record ->> 'authorityMode' = 'read-only-candidate'
      AND record ->> 'outcome' IN ('recovered', 'uncertain')
    ORDER BY rowid
  `).all(JSON.stringify([scope.card, ...scope.previousCards])) : [];
  const descendants = new Set([predecessorId]);
  let size;
  do {
    size = descendants.size;
    for (const row of records) if (descendants.has(row.predecessorId) && row.id) descendants.add(row.id);
  } while (descendants.size !== size);
  const related = records.filter((row) => descendants.has(row.predecessorId));
  const pendingIds = [...new Set(related.filter((row) => row.outcome === 'uncertain' && row.id).map((row) => row.id))];
  return {
    candidates: [...new Set(related.filter((row) => row.outcome === 'recovered' && row.id).map((row) => row.id))],
    candidateLinks: related.filter((row) => row.outcome === 'recovered' && row.id),
    pending: related.some((row) => row.outcome === 'uncertain'),
    pendingSuccessor: pendingIds.length === 1 ? pendingIds[0] : null,
  };
}

export function recoveryFacts(dir, scope, { key = null, apply, link = false, predecessorId = null }) {
  const join = apply && link && scope.previousCards.length > 0;
  return withLedger(dir, join ? 'link' : apply ? 'inspect' : 'read', (db) => {
    if (join) {
      const link = db.prepare('INSERT INTO links VALUES (?, ?) ON CONFLICT DO NOTHING');
      for (const previous of scope.previousCards) link.run(scope.card, previous);
    }
    return { budget: budget(db, scope), prior: prior(db, key), ...candidateFacts(db, scope, predecessorId) };
  });
}

export function reserveAttempt(dir, scope, record, key = null, delivery = null, retiredCandidates = []) {
  return withLedger(dir, 'reserve', (db) => {
    const existing = prior(db, key);
    const before = budget(db, scope);
    if (existing || !before.remaining) return { prior: existing, budget: before };
    if (!key) {
      const candidate = candidateFacts(db, scope, record.predecessorId);
      if (candidate.pending) return { pending: true, pendingSuccessor: candidate.pendingSuccessor, budget: before };
      const unobserved = candidate.candidates.filter((id) => !retiredCandidates.includes(id));
      if (unobserved.length) return { pending: true, pendingSuccessor: unobserved.at(-1), budget: before };
    }
    const id = randomUUID();
    db.prepare(`
      INSERT INTO attempts (id, card, scope, maximum, record, deliveryKey, delivery) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, scope.card, scope.scopeKey, scope.maxAttempts, JSON.stringify(record), key,
      key ? JSON.stringify(checkDelivery(delivery, key)) : null);
    return { id, budget: budget(db, scope) };
  });
}

export function finishAttempt(dir, scope, id, record, delivery = null) {
  return withLedger(dir, 'finish', (db) => {
    const row = db.prepare('SELECT record, deliveryKey, delivery FROM attempts WHERE id = ? AND card = ?').get(id, scope.card);
    if (!row) throw new Error('missing recovery attempt');
    if (row.deliveryKey) {
      const current = checkDelivery(JSON.parse(row.delivery), row.deliveryKey);
      // An observer may have confirmed this send while its reply was in flight.
      if (current.outcome === 'delivered') return { entry: current, budget: budget(db, scope) };
      if (current.outcome !== 'uncertain') throw new Error('this recovery attempt already ended');
      checkDelivery(delivery, row.deliveryKey);
    }
    const charged = record.outcome === 'not-attempted' ? 0 : 1;
    db.prepare('UPDATE attempts SET record = ?, delivery = ?, charged = ? WHERE id = ?')
      .run(JSON.stringify({ ...JSON.parse(row.record), ...record }), delivery ? JSON.stringify(delivery) : null, charged, id);
    return { entry: delivery, budget: budget(db, scope) };
  });
}

export function readAbruptRecoveryState(dir) {
  if (!dir) return { scopes: {} };
  const old = abruptRecoveryStateFile(dir);
  // Inspection of legacy facts remains possible. Recovery never imports or
  // mutates them, even when the old file appears to contain no attempts.
  if (stat(old)?.isFile() && !stat(ledgerFile(dir))) {
    const { scopes } = JSON.parse(fs.readFileSync(old, 'utf8'));
    if (!scopes || typeof scopes !== 'object' || Array.isArray(scopes)) throw new Error('invalid legacy recovery state');
    return { scopes };
  }
  return withLedger(dir, 'read', (db) => {
    const scopes = new Map();
    if (db) for (const row of db.prepare('SELECT * FROM attempts ORDER BY rowid').iterate()) {
      const current = scopes.get(row.scope) ?? { attempts: 0, records: [], deliveries: {} };
      const record = JSON.parse(row.record);
      if (!row.charged) continue;
      current.attempts++;
      current.maxAttempts = row.maximum;
      if (!current.lastAttemptAt || record.at > current.lastAttemptAt) current.lastAttemptAt = record.at;
      current.records.push(record);
      if (current.records.length > 25) current.records.shift();
      if (row.deliveryKey) current.deliveries[row.deliveryKey] = checkDelivery(JSON.parse(row.delivery), row.deliveryKey);
      scopes.set(row.scope, current);
    }
    return { scopes: Object.fromEntries(scopes) };
  });
}
