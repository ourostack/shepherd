// Private, local Desk integration. Desk supplies synchronous checks and a compare-and-swap on its own debt.
// No command, path or executable is taken from a wake.
import fs from 'node:fs';
import path from 'node:path';
import { payloadDigest, readRecord, remoteConfig, remoteWakesDir, updateRecord } from './remote-wakes.mjs';
import { legacyLanding, retirementEvidence, scheduleReceipt } from './schedule-receipt.mjs';
import { stateDir } from './sessions.mjs';
import { wakesConfig } from './wakes.mjs';

const refuse = () => { throw new Error('cannot verify one outstanding legacy landing and its untouched replacements'); };

// readRecords is a best-effort status view. Here a damaged index or another claim cannot count as absence.
export function verifyExclusiveSchedule(state, slot) {
  const { occurrence, pin } = slot;
  const confirm = scheduleReceipt(pin);
  let bound = false;
  const index = path.join(state, 'schedule-occurrences');
  if (fs.lstatSync(index, { throwIfNoEntry: false })) {
    if (!fs.lstatSync(index).isDirectory()) refuse();
    for (const entry of fs.readdirSync(index, { withFileTypes: true })) {
      // reserveFile publishes the .json link only once its temporary sibling is complete.
      if (confirm && entry.isFile() && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json\.\d+\.\d+\.[0-9a-f]+$/.test(entry.name)) continue;
      if (!entry.isFile() || !entry.name.endsWith('.json')) refuse();
      const other = JSON.parse(fs.readFileSync(path.join(index, entry.name), 'utf8'));
      if (confirm && entry.name === `${pin.manifest.id}.json` && other?.id === pin.manifest.id && other.occurrence === occurrence) {
        bound = true;
        continue;
      }
      if (!other?.occurrence || other.occurrence === occurrence || !other.id || entry.name !== `${other.id}.json` || other.id === pin.manifest.id) refuse();
    }
  }
  if (confirm && !bound) throw new Error('the original schedule receipt binding is missing');
  const ids = new Set([pin, ...slot.held].map((copy) => copy.offerId));
  const dir = remoteWakesDir(state);
  if (!fs.lstatSync(dir).isDirectory()) refuse();
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.name.endsWith('.json') || entry.name === `${payloadDigest(occurrence).slice(0, 32)}.json`) continue;
    if (!entry.isFile()) refuse();
    const raw = JSON.parse(fs.readFileSync(path.join(dir, entry.name), 'utf8'));
    const other = raw?.scheduleGuard === undefined ? raw : readRecord(state, raw.occurrence);
    if (!other?.occurrence || entry.name !== `${payloadDigest(other.occurrence).slice(0, 32)}.json` ||
        (other.version !== undefined && other.version !== 2)) refuse();
    const offers = other.version === 2 ? [other.pin, ...other.held, ...(other.scheduleRetirement?.retired ?? []), ...(other.scheduleSettlement?.retired ?? [])] : [other];
    if (offers.some((copy) => copy && (ids.has(copy.offerId) || copy.manifest?.id === pin.manifest.id || copy.occurrence === occurrence ||
        copy.manifest?.occurrence === occurrence || copy.done?.includes(pin.manifest.id) ||
        (copy.manifest?.name === pin.name && copy.manifest?.nextAt === pin.manifest.nextAt)))) refuse();
  }
}

function verify(state, slot, offer) {
  if (!slot || !legacyLanding(slot, offer)) refuse();
  if (slot.scheduleRetirement?.phase === 'retired') return;
  const runner = wakesConfig().runners.find((item) => item.name === slot.owner);
  if (runner?.delivery !== slot.pin.delivery || remoteConfig().sessions.get(slot.pin.session)?.host !== slot.pin.host) refuse();
  const now = new Date().toISOString();
  if (slot.pin.lastTriedAt > now || slot.held.some((copy) => copy.firstAt > now)) refuse();
  verifyExclusiveSchedule(state, slot);
}

export function retireLegacySchedule({ occurrence, offer, inspect, advance }) {
  if (typeof occurrence !== 'string' || !/^[0-9a-f]{16}$/.test(occurrence) || typeof offer !== 'string') refuse();
  const state = stateDir();
  const update = (change) => updateRecord(state, occurrence, (slot) => {
    verify(state, slot, offer);
    return change(slot);
  }, { retiring: true });
  // Fence every observer before advancing Desk. A lost answer at either write leaves the same retry safe.
  update((slot) => {
    if (slot.scheduleRetirement) return;
    const proof = inspect(slot.pin);
    delete slot.observation;
    slot.scheduleRetirement = { phase: 'prepared', offerId: offer, reason: 'missing-legacy-proof', proof };
    slot.scheduleRetirement.evidence = retirementEvidence(slot);
    if (!legacyLanding(slot, offer)) refuse();
    return slot;
  });
  let result;
  update((slot) => {
    const retirement = slot.scheduleRetirement;
    if (!retirement) refuse();
    const finished = retirement.phase === 'retired';
    result = advance(slot.pin, retirement.proof, finished);
    if (finished) {
      if (result.changed || result.at !== retirement.at || result.nextAt !== retirement.nextAt) refuse();
      return;
    }
    Object.assign(retirement, { phase: 'retired', at: result.at, nextAt: result.nextAt, retired: slot.held });
    slot.held = [];
    retirement.evidence = retirementEvidence(slot);
    if (!legacyLanding(slot, offer)) refuse();
    return slot;
  });
  return result;
}
