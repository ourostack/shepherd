import { createHash } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SCRIPT = '/plugins/desk/mcp/scripts/drains.js';
const RELEASE = /^(.*\/drains\/releases\/)[0-9a-f]{40}\/plugins\/desk\/mcp\/scripts\/drains\.js$/;

export const scheduleReceipt = (pin) => pin?.manifest?.receipt === 'desk-schedule-v1';
export const scheduleId = (offer) => scheduleAck(offer) ? offer.manifest.id : null;
export const OLD_SCHEDULE = 'the original schedule predates verified receipts; its wake key cannot prove delivery';
const deskAck = (done) => Array.isArray(done) && typeof done[1] === 'string' && done[1].endsWith(SCRIPT) && done[2] === 'schedule' && done[3] === 'ack';
export const oldSchedule = (pin) => !scheduleReceipt(pin) && pin?.manifest?.generation === undefined && deskAck(pin?.done) &&
  !String(pin.manifest?.id).startsWith('alert-');
export const missingScheduleProof = (wake) => !scheduleReceipt(wake) && deskAck(wake.done) &&
  wake.done.some((arg, i) => arg === '--wake' && UUID.test(wake.done[i + 1]));

// Check identities before routing. A missing occurrence must not route a second copy locally.
export function conflictingSchedules(wakes, records, bound) {
  const byId = new Map();
  const keysOf = (offer) => {
    const keys = [offer.manifest?.id ?? offer.id];
    if (Array.isArray(offer.done)) {
      for (const [i, arg] of offer.done.entries()) if (arg === '--wake') keys.push(offer.done[i + 1]);
    }
    return new Set(keys);
  };
  for (const offer of wakes) {
    for (const id of keysOf(offer)) {
      if (typeof id !== 'string' || !UUID.test(id)) continue;
      if (!byId.has(id)) byId.set(id, []);
      byId.get(id).push(offer);
    }
  }
  if (byId.size) for (const record of records) {
    for (const id of keysOf(record)) byId.get(id)?.push(record);
  }
  const conflicts = new Set(wakes.filter((wake) => missingScheduleProof(wake) || (scheduleReceipt(wake) && !wake.occurrence)));
  for (const [id, group] of byId) {
    if (group.some(scheduleReceipt)) {
      if (group.every((offer) => offer.occurrence === group[0].occurrence)) continue;
    } else if (!bound(id)) continue;
    for (const offer of group) conflicts.add(offer);
  }
  return conflicts;
}

// Only an identical poll can leave sendOwner intact. It may have finished a read-only check in the meantime.
export function sameScheduleSend(slot, claim) {
  if (!claim || slot.sendOwner !== claim.sendOwner || slot.observation === claim.observation || slot.pin.phase !== 'pending' ||
      !UUID.test(slot.observation) || !Number.isSafeInteger(slot.pin.attempts) || slot.pin.attempts < claim.pin.attempts) return false;
  const withoutCheck = ({ observation, pin: { attempts, lastTriedAt, lastError, ...pin }, ...rest }) => ({ ...rest, pin });
  return isDeepStrictEqual(withoutCheck(slot), withoutCheck(claim));
}

function scheduleAck({ done, manifest: { id, name } }, key = UUID) {
  if (typeof id !== 'string' || !key.test(id) || !name || !Array.isArray(done) || done.length < 8 ||
      !done.every((part) => typeof part === 'string' && part && !part.includes('\0'))) return false;
  const [node, script, command, action, ...args] = done;
  if ((node !== 'node' && (!path.isAbsolute(node) || path.basename(node) !== 'node')) ||
      !script.endsWith(SCRIPT) || !path.isAbsolute(script) || (script.includes('/drains/releases/') && !RELEASE.test(script)) ||
      path.normalize(script) !== script || command !== 'schedule' || action !== 'ack') return false;
  if (args.at(-1) === '--json') args.pop();
  if (args[0] === '--config' && args[1] && !args[1].startsWith('-')) args.splice(0, 2);
  if (args.at(-2) === '--state' && !args.at(-1).startsWith('-')) args.splice(-2);
  return isDeepStrictEqual(args, ['--name', name, '--wake', id]);
}

const LEGACY_KEY = /^[0-9a-f]{16}$/;
const BLOCKED = 'another offer for this occurrence may already have arrived; checking the original only';
const legacyHolds = new Set([BLOCKED, OLD_SCHEDULE, 'no current offer authorizes this receipt', 'stale offer generation; the receipt was not accepted']);
const only = (record, keys) => Object.keys(record).every((key) => keys.includes(key));
const stamp = (at) => typeof at === 'string' && Number.isFinite(Date.parse(at)) && new Date(at).toISOString() === at;
const fields = ['occurrence', 'runner', 'name', 'offerId', 'generation', 'manifest', 'session', 'host', 'delivery', 'message', 'digest', 'done',
  'firstAt', 'phase', 'attempts', 'wakeId', 'dispatched', 'lastError'];

// A follow-up is printed once. Neither a later copy nor an attempted receipt can authorize this recovery.
export function unreportedFinding(slot, offerId) {
  const pin = slot?.pin;
  if (!pin || !scheduleReceipt(pin) || !only(slot, ['version', 'occurrence', 'owner', 'claimed', 'observation', 'pin', 'held']) ||
      !only(pin, [...fields, 'landedAt', 'lastTriedAt']) || !UUID.test(slot.observation) || slot.held.length ||
      slot.claimed !== true || pin.generation !== 1 || pin.offerId !== offerId || pin.phase !== 'landed' ||
      !pin.host || !scheduleAck(pin) || !RELEASE.test(pin.done[1]) || (pin.dispatched !== undefined && pin.dispatched !== true) ||
      ![pin.firstAt, pin.landedAt, pin.lastTriedAt].every(stamp) || pin.firstAt > pin.landedAt || pin.landedAt > pin.lastTriedAt ||
      !stamp(pin.manifest.nextAt) || pin.manifest.seenAt !== pin.manifest.nextAt) return false;
  return slot.occurrence === createHash('sha1').update(JSON.stringify([pin.name, pin.manifest.nextAt])).digest('hex').slice(0, 16);
}

// A legacy producer cannot authorize a receipt. The only operation allowed here is giving up this exact debt.
// Reject unknown fields too: a newer producer may use one of them to record an attempt or a settlement.
export function legacyLanding(slot, offerId) {
  const { pin, scheduleRetirement: disposition } = slot;
  const done = disposition?.phase === 'retired';
  const copies = done ? disposition.retired : slot.held;
  if (!only(slot, ['version', 'occurrence', 'owner', 'pin', 'claimed', 'observation', 'held', 'scheduleRetirement']) ||
      slot.version !== 2 || slot.claimed !== true || !LEGACY_KEY.test(slot.occurrence) ||
      (disposition ? Object.hasOwn(slot, 'observation') : !UUID.test(slot.observation)) ||
      !Array.isArray(copies) || !copies.length || (done && slot.held.length) ||
      !pin?.manifest || !UUID.test(offerId) || pin.offerId !== offerId || !pin.host || pin.generation !== 1 ||
      !only(pin, [...fields, 'lastTriedAt', 'landedAt']) || !only(pin.manifest, ['id', 'name', 'session', 'nextAt', 'occurrence', 'seenAt', 'message', 'replaces', 'alertOnly']) ||
      !scheduleAck(pin, LEGACY_KEY) || !RELEASE.test(pin.done[1]) ||
      pin.name !== pin.manifest.name || pin.session !== pin.manifest.session || pin.message !== pin.manifest.message ||
      typeof pin.manifest.replaces !== 'string' || !pin.manifest.replaces.trim() || !pin.message.trim() ||
      (pin.manifest.alertOnly !== undefined && pin.manifest.alertOnly !== true) ||
      slot.occurrence !== pin.manifest.occurrence || !stamp(pin.manifest.nextAt) || !stamp(pin.manifest.seenAt) ||
      pin.manifest.nextAt > pin.manifest.seenAt || !['immediate', 'enqueue'].includes(pin.delivery) ||
      pin.phase !== 'landed' || !Number.isSafeInteger(pin.attempts) || pin.attempts < 1 ||
      ![pin.firstAt, pin.landedAt, pin.lastTriedAt].every(stamp) || pin.firstAt > pin.landedAt || pin.landedAt > pin.lastTriedAt ||
      (pin.dispatched !== undefined && pin.dispatched !== true) || !legacyHolds.has(pin.lastError)) return false;
  const due = createHash('sha1').update(JSON.stringify([pin.name, pin.manifest.nextAt])).digest('hex').slice(0, 16);
  if (slot.occurrence !== due) return false;
  const ids = new Set([offerId]);
  const scripts = new Set([pin.done[1]]);
  for (const [i, copy] of copies.entries()) {
    if (!only(copy, [...fields, 'blocked']) || !UUID.test(copy.offerId) || ids.has(copy.offerId) || copy.generation !== i + 2 ||
        copy.name !== pin.name || copy.session !== pin.session || copy.host !== pin.host || copy.delivery !== pin.delivery ||
        !stamp(copy.firstAt) || copy.firstAt < pin.firstAt || copy.message !== pin.message || copy.blocked !== true ||
        copy.lastError !== BLOCKED || !unattempted(copy) || JSON.stringify(pin.manifest) !== JSON.stringify(copy.manifest) ||
        !matches(pin, copy) || scripts.has(copy.done[1])) return false;
    ids.add(copy.offerId);
    scripts.add(copy.done[1]);
  }
  if (disposition === undefined) return true;
  if (!disposition || !['prepared', 'retired'].includes(disposition.phase) || disposition.offerId !== offerId ||
      disposition.reason !== 'missing-legacy-proof' || !/^[0-9a-f]{64}$/.test(disposition.proof) ||
      !only(disposition, ['phase', 'offerId', 'reason', 'proof', 'evidence', ...(done ? ['at', 'nextAt', 'retired'] : [])]) ||
      (done && (!stamp(disposition.at) || !stamp(disposition.nextAt) || disposition.at < pin.manifest.seenAt || disposition.nextAt <= disposition.at))) return false;
  return disposition.evidence === retirementEvidence(slot);
}

export function retirementEvidence({ pin, held, scheduleRetirement: { phase, offerId, reason, proof, at, nextAt, retired } }) {
  return createHash('sha256').update(JSON.stringify([phase, offerId, reason, proof, at, nextAt, pin, retired ?? held])).digest('hex');
}

// Only the pinned release SHA at argv[1] may differ.
function matches(pin, offer) {
  if (!isDeepStrictEqual(pin.manifest, offer.manifest) || !Array.isArray(offer.done)) return false;
  if (isDeepStrictEqual(pin.done, offer.done)) return true;
  const root = RELEASE.exec(pin.done[1])?.[1];
  return !!root && typeof offer.done[1] === 'string' && RELEASE.exec(offer.done[1])?.[1] === root &&
    isDeepStrictEqual(pin.done, offer.done.with(1, pin.done[1]));
}

function unattempted(offer) {
  return offer.phase === 'pending' && offer.attempts === 0 && (offer.dispatched === undefined || offer.dispatched === false) &&
    !['lastTriedAt', 'landedAt', 'ackedAt', 'journal', 'rejected', 'claimed', 'sendOwner', 'reporting'].some((field) => Object.hasOwn(offer, field));
}

export function scheduleHold(slot, batch, runner, host) {
  const { pin, held } = slot;
  if (!UUID.test(pin.offerId) || pin.manifest.generation !== undefined || slot.highest !== undefined ||
      (slot.scheduleSettlement !== undefined && pin.phase !== 'acked') ||
      slot.conflict !== undefined || slot.declined || slot.retired || slot.releasedSession || pin.rejected) {
    return 'a conflicting offer or earlier receipt prevents confirming the original schedule';
  }
  if (!scheduleAck(pin) || pin.message !== pin.manifest.message || pin.occurrence !== pin.manifest.occurrence ||
      pin.session !== pin.manifest.session || pin.name !== pin.manifest.name) {
    return 'the original schedule lacks a valid receipt ID or matching schedule callback';
  }
  if (!host || pin.host !== host || pin.runner !== runner.name || pin.delivery !== (runner.delivery ?? 'immediate')) {
    return 'the original schedule destination, runner or delivery mode changed';
  }
  if (!batch.every((offer) => matches(pin, offer))) return 'the current schedule or its callback differs from the original';
  const fresh = slot.claimed === false && !slot.sendOwner && !held.length && unattempted(pin);
  if (pin.blocked || !Number.isSafeInteger(pin.attempts) || pin.attempts < 0 || (slot.claimed !== true && !fresh) ||
      !['pending', 'landed', 'acked'].includes(pin.phase) || (pin.phase !== 'pending' && (!pin.landedAt || !pin.attempts)) ||
      (pin.phase === 'pending' && pin.landedAt) || (pin.phase !== 'acked' && pin.ackedAt)) {
    return 'the original schedule has inconsistent dispatch or landing records';
  }
  const ids = new Set([pin.offerId]);
  for (const other of held) {
    if (!UUID.test(other.offerId) || ids.has(other.offerId) || other.name !== pin.name || other.session !== pin.session || other.host !== pin.host ||
        other.done?.[1] === pin.done[1] || JSON.stringify(other.manifest) !== JSON.stringify(pin.manifest) ||
        other.delivery !== pin.delivery || other.message !== pin.message || !matches(pin, other)) {
      return 'a held schedule differs from the original offer or destination';
    }
    if (other.blocked !== true || !unattempted(other)) {
      return 'a held schedule may already have been attempted';
    }
    ids.add(other.offerId);
  }
  return null;
}
