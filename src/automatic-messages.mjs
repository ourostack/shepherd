// What Shepherd itself sent to sessions: wakes, resumes, notices and recovery's own continuations. The app stores them as the user's messages with nothing
// to tell them apart, so a digest of each is kept here. Recovery reads it, so that none passes for the person's own message.
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';

const fileOf = (state) => path.join(state, 'automatic-messages.txt');
const digest = (text) => createHash('sha256').update(String(text).trim(), 'utf8').digest('hex');
const known = (state) => {
  try { return new Set(fs.readFileSync(fileOf(state), 'utf8').split('\n')); }
  catch (error) {
    if (error.code === 'ENOENT') return new Set();
    throw error;
  }
};

// Never stops a send: a message that could not be noted still goes out.
export function noteAutomatic(state, text) {
  if (!state) return;
  try {
    if (known(state).has(digest(text))) return;
    fs.mkdirSync(state, { recursive: true });
    // A leading newline, so that a line cut short earlier can't spoil this one.
    fs.appendFileSync(fileOf(state), `\n${digest(text)}\n`, { mode: 0o600 });
  } catch (error) {
    process.emitWarning(`Shepherd could not note a message it is sending (${error.message}), so recovery may take it for the person's own`);
  }
}

// Whether Shepherd sent this text, by the notes in any of these state folders. Reads them on first use, and throws when
// they exist but can't be read.
export function automaticMessages(...states) {
  let notes = null;
  return (text) => {
    notes ??= [...new Set(states.filter(Boolean))].map(known);
    return notes.some((digests) => digests.has(digest(text)));
  };
}
