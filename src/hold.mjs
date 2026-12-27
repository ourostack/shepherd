// A hold on this Mac, declared by whoever set it in ~/.config/shepherd/hold.json (or SHEPHERD_HOLD_CONFIG):
// { "what": "<what to leave alone>", "why": "<why>", "who": "<who lifts it>", "reading": "allowed" }. No file: no hold. It
// is read afresh each time, so writing the file starts the notice and deleting it ends it, with no restart. The size watch's
// requests lead with it, and `shepherd place` reads no session history under it unless the whole record is there and says
// "reading": "allowed". Nothing else in Shepherd is refused or switched off by it, and Shepherd never works out for itself
// that a hold is on.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const holdFile = (env = process.env, home = os.homedir()) => env.SHEPHERD_HOLD_CONFIG || path.join(home, '.config', 'shepherd', 'hold.json');

// One line, so a value cannot break up the message it leads. Links and issue numbers are kept.
function line(value) {
  if (typeof value !== 'string') return null;
  const flat = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, ' ').trim().replace(/[.\s]+$/, '');
  if (!flat) return null;
  const chars = [...flat];
  return chars.length <= 400 ? flat : `${chars.slice(0, 399).join('').trimEnd()}…`;
}

// The hold on this Mac, or null: { what, why, who, problem, reading }, each null when absent. A file that cannot be read
// still counts as a hold, with `problem` saying so: someone put it there, and a typo must not pass for "no hold". `reading`
// is "allowed" only when the file says exactly that; any other value reads as not allowed.
export function macHold(file = holdFile()) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    return { what: null, why: null, who: null, problem: `${file} could not be read (${line(e.message)})`, reading: null };
  }
  let obj;
  try { obj = JSON.parse(text); } catch { return { what: null, why: null, who: null, problem: `${file} is not valid JSON`, reading: null }; }
  const hold = { what: line(obj?.what), why: line(obj?.why), who: line(obj?.who) };
  const missing = Object.keys(hold).filter((key) => !hold[key]);
  return { ...hold, problem: missing.length ? `${file} does not say ${missing.map((key) => `"${key}"`).join(', ')}` : null, reading: obj?.reading === 'allowed' ? 'allowed' : null };
}

// Whether session histories may be read under this hold: no hold, or a whole record that says "reading": "allowed".
export const holdAllowsReading = (hold) => hold === null || (hold.problem === null && hold.reading === 'allowed');

// An automatic hand-off names the new session too. Only the old one is to be left alone.
export function holdNotice(hold, { automatic = false } = {}) {
  const parts = [
    hold.what ? `A hold is on for this Mac: ${hold.what}.` : 'A hold is on for this Mac, but its record does not say what it covers.',
    ...(hold.why ? [`Why: ${hold.why}.`] : []),
    ...(hold.who ? [`Who lifts it: ${hold.who}.`] : []),
    ...(hold.problem ? [`(${hold.problem}; find out from whoever set it.)`] : []),
    `Until it is lifted, leave ${automatic ? 'the old session and its history alone' : 'every session named below, and its history, as it is'}${hold.what ? '' : ': do not archive, delete or open it'}. A fresh session can still start and carry on the work.`,
  ];
  return `${parts.join(' ')}\n\n`;
}
