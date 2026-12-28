import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The saved session key is the file stem, including the daemon's suffix for a sanitized ID.
export const OURO_SOURCE = /^ouro:([a-zA-Z0-9_-]+):([a-zA-Z0-9_-]{1,64})$/;
const HISTORY = '.history.json';
// The foreground shell's maximum timeout. Older unfinished calls can survive a crash.
const SHELL_MS = 600_000;
const since = (d, started) => Math.max(started, d.now() - SHELL_MS);

export function ouroBundles(d) {
  if (d.ouroBundles) return d.ouroBundles;
  try {
    const home = os.homedir();
    if (process.env.SHEPHERD_HOME || d.copilotHome !== path.join(home, '.copilot') || home !== os.userInfo().homedir) return null;
    const root = path.join(home, 'AgentBundles');
    return fs.existsSync(root) ? root : null;
  } catch (error) {
    d.log?.(`could not locate local Ouro bundles (${error.code ?? 'unavailable'})`);
    return null;
  }
}

function directory(parent, name) {
  const dir = path.join(parent, name);
  if (!fs.lstatSync(dir).isDirectory()) throw new Error('not a directory');
  return dir;
}

function read(file, earliest = 0) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('not a regular record');
    if (stat.mtimeMs < earliest) return null;
    if (stat.size > 16 * 1024 * 1024) throw new Error('record too large');
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(fd)));
    const after = fs.lstatSync(file);
    if (stat.ino !== after.ino || stat.dev !== after.dev || stat.ctimeMs !== after.ctimeMs || data === null) throw new Error('unstable record');
    return { data, modified: stat.mtimeMs };
  } finally {
    fs.closeSync(fd);
  }
}

// Read only local files. Never return the control endpoint, credentials or conversation.
function descriptor(root, bundle) {
  const state = directory(directory(root, bundle), 'state');
  const { pid, agent, started_at_ms: started } = read(path.join(state, 'daemon.json')).data;
  if (!Number.isSafeInteger(pid) || pid <= 1 || !Number.isSafeInteger(started) || started <= 0
    || typeof agent !== 'string' || !agent.trim()) throw new Error('invalid daemon record');
  return { pid, name: agent, started, state };
}

function shellCalls(history) {
  if (!Array.isArray(history)) throw new Error('invalid history');
  const calls = new Map();
  for (const message of history) {
    if (!['assistant', 'user'].includes(message?.role) || !Array.isArray(message.content)) throw new Error('invalid message');
    for (const block of message.content) {
      if (typeof block?.type !== 'string') throw new Error('invalid block');
      if (block.type === 'tool_use') {
        if (message.role !== 'assistant' || typeof block.id !== 'string' || calls.has(block.id)) throw new Error('ambiguous call');
        const foreground = !message.removed && !message.proactive_outbound
          && (block.input?.background === undefined || block.input.background === false) && block.input?.wake_on === undefined;
        calls.set(block.id, { ref: block.id, shell: block.name === 'shell', command: block.input?.command, foreground, last: message === history.at(-1) });
      } else if (block.type === 'tool_result') {
        const call = calls.get(block.tool_use_id);
        if (!call) continue; // The beginning of the conversation may have been trimmed.
        if (message.role !== 'user' || call.done || message.removed) throw new Error('ambiguous result');
        call.done = block;
      }
    }
  }
  return [...calls.values()].filter((call) => call.shell);
}

export function activeOuroCall(d, root, proc, matches) {
  try {
    const bundles = [];
    for (const bundle of fs.readdirSync(directory(root, '.'))) {
      if (!bundle.endsWith('.ouro')) continue;
      let daemon;
      try { daemon = descriptor(root, bundle); }
      catch (error) {
        if (error.code === 'ENOENT') continue; // Stopped daemons remove their descriptor.
        throw error;
      }
      if (daemon.pid === proc.pid) bundles.push({ ...daemon, bundle: bundle.slice(0, -5) });
    }
    if (bundles.length !== 1) return null;
    const [{ name, started, state, bundle }] = bundles;
    if (!Number.isFinite(proc.startMs) || started < proc.startMs || started > d.now()) return null;
    const dir = directory(state, 'sessions');
    const earliest = since(d, started);
    let found = null;
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith(HISTORY)) continue;
      const history = read(path.join(dir, file), earliest);
      if (!history) continue;
      if (history.modified > d.now() + 1) return null;
      for (const call of shellCalls(history.data)) {
        if (call.done && call.foreground) continue;
        // An opaque shell (even `exec shepherd ...`) can produce exactly this process chain.
        // Only a different literal send rules an unfinished rival out.
        const match = matches(call.command);
        if (match === null && !call.done) return null;
        if (!match) continue;
        // A job can still be running after its shell call returned a handle.
        if (!call.foreground) return null;
        if (found || !call.last) return null;
        const session_id = `ouro:${bundle}:${file.slice(0, -HISTORY.length)}`;
        if (!OURO_SOURCE.test(session_id)) return null;
        found = { name, session_id, send_id: call.ref };
      }
    }
    return found;
  } catch (error) {
    d.log?.(`could not check the Ouro caller (${error.code ?? 'unreadable record'}); caller unknown`);
    return null;
  }
}

export function savedOuroCall(d, source, ref) {
  try {
    const root = ouroBundles(d);
    if (!root) return null;
    const [, bundle, session] = source;
    const { name, state, started } = descriptor(directory(root, '.'), `${bundle}.ouro`);
    const history = read(path.join(directory(state, 'sessions'), session + HISTORY));
    const call = shellCalls(history.data).find((item) => item.ref === ref);
    if (!call?.foreground || history.modified > d.now() + 1 || (!call.done && (!call.last || history.modified < since(d, started)))) return null;
    if (!call.done) return { name, command: call.command };
    const result = JSON.parse(call.done.content);
    if (result.timed_out !== false || result.cancelled !== false || result.output_truncated !== false
      || ![0, 1].includes(result.exit_code) || call.done.is_error !== (result.exit_code !== 0)
      || typeof result.stdout !== 'string') return null;
    return { name, command: call.command, done: { result: result.stdout, success: result.exit_code === 0 } };
  } catch (error) {
    d.log?.(`could not read the saved Ouro call (${error.code ?? 'unreadable record'})`);
    return null;
  }
}
