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

function scheduleAck({ done, manifest: { id, name } }) {
  if (typeof id !== 'string' || !UUID.test(id) || !name || !Array.isArray(done) || done.length < 8 ||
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
