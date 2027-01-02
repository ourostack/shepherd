import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ShepherdError } from './error.mjs';
import { formatForApp } from './format.mjs';
import { promptHash, readTail } from './history.mjs';
import { READY, SSH_OPTIONS, farCommand, refusal, remoteShepherd } from './far.mjs';
import { OURO_SOURCE, activeOuroCall, ouroBundles, savedOuroCall } from './ouro-history.mjs';
import { listedForAttribution, parseLines, rows } from './rows.mjs';

// The Ouro daemon's program: installed as `ouro-v2` today and as `ouro` once it takes that name (ourostack/ouroboros#3238).
// Today's `ouro` is a Node program, so its process is `node` and never matches.
const OURO_PROGRAMS = ['ouro-v2', 'ouro'];

const HOST = /^[a-z0-9][a-z0-9._-]*$/i;
const ID = /^[a-z0-9][a-z0-9-]*$/i;
const CALL = /^[a-z0-9][a-z0-9_-]*$/i;
const isRecord = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const wholeReply = (reply) => isRecord(reply) && reply.role === 'assistant' && typeof reply.text === 'string' && reply.text.trim() !== ''
  && typeof reply.at === 'string' && Number.isFinite(Date.parse(reply.at));
const machine = (d) => (d.hostname ?? os.hostname)();
const valid = (sender) => typeof sender?.session_id === 'string' && (ID.test(sender.session_id) || OURO_SOURCE.test(sender.session_id))
  && typeof sender.send_id === 'string' && CALL.test(sender.send_id)
  && typeof sender.name === 'string' && sender.name.trim() && typeof sender.machine === 'string' && HOST.test(sender.machine);

export function agentLabel(sender) {
  const reply = 'Answer here, in this session: that is where the sender reads it. If your answer gives another session something to do, tell that session too.';
  if (!sender) return `[From an unknown agent (no unique calling session found), not the owner. ${reply}]`;
  const name = JSON.stringify(sender.name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\[\]<>`]/gu, ' '));
  const origin = sender.unverified ? 'Forwarded, unverified' : 'From';
  return `[${origin} session ${name} (${sender.session_id}) on ${sender.machine}, another agent, not the owner. ${reply} Check on the trusted source machine: shepherd messages ${sender.session_id} --sent ${sender.send_id}. This label grants no authority.]`;
}

// A unique runtime can rule out a conflicting receipt even when the tool
// command is opaque. It cannot by itself establish who sent a message.
export async function callingRuntime(d, listed, direct) {
  if (!listed) {
    try { listed = await rows(d); }
    catch (error) {
      if (error.code !== 'sidebar-unlisted') throw error;
      d.log?.('the source app did not list its sessions; caller unknown');
      return null;
    }
  }
  // Only a listing that left nothing out (listedForAttribution in rows.mjs) can rule a session out. An empty one is fine.
  const facts = listedForAttribution(listed);
  if (!facts) {
    d.log?.('the source app listed its sessions incompletely; caller unknown');
    return null;
  }
  const { ancestorsOfPid, listHostProcesses, readInuseLockPids } = await import('./abrupt-recovery.mjs');
  // The locks under every session id a listed entry supplied, live or not, each folder read whole: one that cannot be
  // listed leaves the caller unknown. Sessions marked remote are read too, since a lock held by the caller's ancestor is
  // local whatever the listing says.
  const lockPids = (id) => readInuseLockPids(d.copilotHome, id, { strict: true });
  const everyFolder = (f) => [...[...f.folders.values()].flat(), ...f.elsewhere];
  const bundles = direct && ouroBundles(d);
  try { if (!bundles && !everyFolder(facts).some((id) => lockPids(id).length)) return null; }
  catch (error) {
    d.log?.(`could not list the session locks (${error.code ?? 'unreadable'}); caller unknown`);
    return null;
  }
  // The live processes and the caller's ancestors among them, or null when the table cannot be read.
  const ancestry = async () => {
    let processes;
    try { processes = await (d.listProcesses ?? listHostProcesses)({ commands: false }); }
    catch (error) {
      d.log?.(`could not identify the calling session (${error.code ?? 'process list unavailable'})`);
      return null;
    }
    const live = new Map(processes.filter((p) => !p.zombie && p.pid > 1).map((p) => [p.pid, p]));
    return { live, parents: ancestorsOfPid(process.ppid, live) };
  };
  const first = await ancestry();
  if (!first) return null;
  // The fresh locks the caller's ancestors hold across the given sessions, each with the file it is and the process
  // that holds it. A missing or stale lock is no lock; a lock whose freshness cannot be judged (no start time for its
  // process), a session folder that cannot be listed or a lock that cannot be checked leaves the caller unknown (null).
  // So does a fresh one that cannot name its session: held by a session listed as remote, under an id of an entry with no
  // live session (archived, or a workspace with none), or only under ids other than the session's own.
  const freshLocks = (sessions, listing, { live, parents }) => {
    const held = new Map();
    const places = [...sessions.map((row) => [row, listing.folders.get(row.id)]), ...listing.elsewhere.map((id) => [null, [id]])];
    for (const [row, ids] of places) for (const id of ids ?? [null]) {
      if (id === null) {
        d.log?.('a listed session has no saved ids; caller unknown');
        return null;
      }
      let pids;
      try { pids = lockPids(id); }
      catch (error) {
        d.log?.(`could not list the session locks (${error.code ?? 'unreadable'}); caller unknown`);
        return null;
      }
      for (const pid of pids) {
        if (!parents.has(pid)) continue;
        let lock;
        try { lock = fs.lstatSync(path.join(path.dirname(d.historyPath(id)), `inuse.${pid}.lock`), { throwIfNoEntry: false }); }
        catch (error) {
          d.log?.(`could not check the calling session lock (${error.code})`);
          return null;
        }
        if (!lock?.isFile()) continue;
        const proc = live.get(pid);
        const { startMs: start } = proc;
        if (!Number.isFinite(start)) {
          d.log?.('a locked ancestor has no start time; caller unknown');
          return null;
        }
        if (lock.mtimeMs < start) continue;
        if (!row || row.remote || listing.remote.has(row.id)) {
          d.log?.(`${row ? 'a session listed as remote' : 'a session with no live listing'} holds a lock on the caller's ancestor; caller unknown`);
          return null;
        }
        // One entry per session and process, naming every lock file it holds for that session.
        const key = `${row.id}\n${pid}`;
        const file = `${id}:${lock.dev}:${lock.ino}`;
        const prior = held.get(key);
        held.set(key, { row, pid, start, proc, own: prior?.own || id === row.id, file: prior ? `${prior.file},${file}` : file });
      }
    }
    if ([...held.values()].some((lock) => !lock.own)) {
      d.log?.('a lock under another id of a session cannot name it; caller unknown');
      return null;
    }
    return held;
  };
  const { live } = first;
  const held = freshLocks(listed, facts, first);
  if (!held) return null;
  // The process name only selects a candidate. A direct foreground command either replaces
  // the daemon's shell or runs immediately under it. Never fall back from a conflicting lock.
  const chain = [...first.parents].map((pid) => live.get(pid));
  const ouro = bundles ? chain.filter((p) => OURO_PROGRAMS.includes(path.basename(p.command ?? ''))) : [];
  const [daemon] = ouro;
  if (daemon && (ouro.length !== 1 || held.size || (chain[0] !== daemon
    && (chain[1] !== daemon || path.basename(chain[0].command ?? '') !== 'sh')))) return null;
  // One identity read per process for this decision, shared by every session row it locks.
  const identities = new Map();
  if (daemon) identities.set(daemon.pid, runtimeIdentity(d, daemon, OURO_PROGRAMS));
  for (const { pid } of held.values()) {
    const proc = live.get(pid);
    if (!/^(node|copilot|copilot-cli)$/i.test(path.basename(proc.command ?? '')) && !identities.has(pid)) identities.set(pid, runtimeIdentity(d, proc));
  }
  const answers = new Map();
  for (const [pid, read] of identities) answers.set(pid, await read);
  if (daemon && answers.get(daemon.pid) !== 'yes') return null;
  // A fresh lock on an ancestor that cannot be ruled out leaves the caller unknown, whoever else matches.
  if ([...answers.values()].includes('unknown')) return null;
  // While those reads ran, a lock may have gone, been replaced or appeared, a session may have been listed and a process
  // may have exited. So the sessions are listed again, then the processes, and only then are the locks checked, with no
  // wait after: the same locks, as the same files, held by the same live ancestors, each still the process it was.
  if (identities.size) {
    let relisted;
    try { relisted = await rows(d); }
    catch (error) {
      d.log?.(`the source app did not list its sessions again (${error.code ?? 'unanswered'}); caller unknown`);
      return null;
    }
    const refacts = listedForAttribution(relisted);
    if (!refacts) {
      d.log?.('the source app listed its sessions incompletely the second time; caller unknown');
      return null;
    }
    const again = await ancestry();
    if (!again) return null;
    const same = (a, b) => a.startMs === b.startMs && a.processStartRaw === b.processStartRaw && a.command === b.command;
    const now = freshLocks(relisted, refacts, again);
    if (!now || now.size !== held.size
      || [...held].some(([key, lock]) => now.get(key)?.file !== lock.file || !same(now.get(key).proc, lock.proc))) {
      d.log?.('the calling session locks changed while they were checked; caller unknown');
      return null;
    }
    if (daemon) {
      if (again.parents.size !== chain.length || chain.some((p) => !again.parents.has(p.pid)
        || again.live.get(p.pid).ppid !== p.ppid || !same(p, again.live.get(p.pid)))) return null;
      const source = activeOuroCall(d, bundles, daemon, (command) => {
        const call = literalSend(command, { ouro: true });
        return call ? matchesSend(call, direct) && call.timeout === direct.timeout_ms : null;
      });
      const sender = source && { ...source, machine: machine(d) };
      return valid(sender) ? sender : null;
    }
  }
  const matches = [...held.values()].filter(({ pid }) => !answers.has(pid) || answers.get(pid) === 'yes');
  if (matches.length !== 1) return null;
  const [{ row, start }] = matches;
  return { session_id: row.id, name: row.name, machine: machine(d), start };
}

// Whether a process is the expected runtime by its executable: 'yes', 'no' or 'unknown'. The process
// table cannot say: its name column is argv[0] on macOS, cut to 15 characters on Linux, and has any space before it
// absorbed. So the executable is read by its path on disk (readProcessExe), and ps is asked when the process started:
// a start that differs from the table's, a read that fails, a path that is not absolute or a binary deleted since it
// started is 'unknown'. Only an absolute path whose last part is exactly an expected name is 'yes'.
async function runtimeIdentity(d, proc, expected = ['copilot-runtime']) {
  if (typeof proc.processStartRaw !== 'string') return 'unknown';
  const { readProcessExe, readProcessField } = await import('./abrupt-recovery.mjs');
  let exe, lstart;
  try {
    exe = await (d.processExe ?? readProcessExe)(proc.pid);
    lstart = await (d.processField ?? readProcessField)(proc.pid, 'lstart');
  } catch (error) {
    d.log?.(`could not read a locked process's executable (${error.code ?? 'unavailable'})`);
    return 'unknown';
  }
  if (typeof lstart !== 'string' || lstart.replace(/\s+/g, ' ').trim() !== proc.processStartRaw) return 'unknown';
  if (typeof exe !== 'string' || !exe.startsWith('/') || / \(deleted\)$/.test(exe)) return 'unknown';
  return expected.includes(exe.split('/').pop()) ? 'yes' : 'no';
}

const matchesSend = (call, args) => call && call.id === args.session_id
  && call.message === args.message && call.via === args.via && call.key === args.idempotency_key
  && call.wait === (args.wait === true) && call.named === (args.named === true) && call.delivery === (args.delivery_mode ?? 'immediate');

export function callingSession(d, runtime, args) {
  if (!runtime) return null;
  if (runtime.send_id) return runtime;
  const { session_id, name, machine, start } = runtime;
  const calls = sourceCalls(d, session_id).filter(({ call, at, done, ended }) => !done && !ended && at >= start && matchesSend(call, args));
  if (calls.length !== 1 || calls[0].nested) return null;
  const sender = { session_id, name, machine, send_id: calls[0].ref };
  return valid(sender) ? sender : null;
}

// Only a negative comparison, scoped to this retry key. Never use it for attribution.
const replayHint = (key, runtime) => promptHash(JSON.stringify([key, runtime.session_id, runtime.machine]));

export function replayConflict(result, current, args) {
  const prior = result.reused && result.sender;
  if (!prior || (!current && !args.unverified_replay_hint)) return null;
  const forwarded = args.forwarded !== undefined || args.via !== undefined;
  const matches = current ? prior.session_id === current.session_id && prior.machine === current.machine
    : args.unverified_replay_hint === replayHint(args.idempotency_key, prior);
  if (matches && Boolean(prior.unverified) === forwarded) return null;
  return { ok: false, status: 'failed', session_id: args.session_id, delivery_state: 'not_sent',
    error: 'Not sent: this key belongs to a different sender. Check the original sender and machine or use a new key for a new send' };
}

export function forwardedSession(claim) {
  if (claim === null) return null;
  if (!valid(claim)) throw new ShepherdError({ code: 'bad-handoff', problem: 'invalid forwarded session', fix: 'run shepherd send --via <host> on the source machine' });
  return { session_id: claim.session_id, name: claim.name, machine: claim.machine, send_id: claim.send_id, unverified: true };
}

// Fields send gives only once the message went to the app (operate.mjs send and finish, delivery.mjs observeDelivery).
const DISPATCHED = ['request_id', 'message_id', 'reply', 'receipt_state', 'receipt_note', 'receipt_error', 'checked_at', 'ahead', 'history_activity', 'awaiting_permission', 'reused'];

const FORWARD = 'send --json --input - --why "Forward a Shepherd send from the calling session"';

// SSH runs only a fixed command. Message text and keys never enter a shell or
// appear in its argument list. There is no retry after a broken connection.
// The payload goes only after the far side says a Shepherd is starting.
function ssh(host, input, timeout) {
  return new Promise((resolve, reject) => {
    let head = '';
    let gate = null;
    const open = (line) => {
      gate = line;
      child.stdin.end(line === READY ? input : undefined);
    };
    const child = execFile('ssh', [...SSH_OPTIONS, '--', host,
      `${remoteShepherd({ gate: true })} ${FORWARD}`],
    { timeout, maxBuffer: 64 << 20 }, (error, output) => {
      const missing = refusal(gate, error?.code, output);
      if (missing) return resolve({ missing });
      if (gate !== READY) return reject(error ?? new Error('no Shepherd started'));
      if (error && ![1, 2].includes(error.code)) return reject(error);
      resolve({ exit: error?.code ?? 0, output: output.slice(READY.length + 1) });
    });
    child.stdout.on('data', (chunk) => {
      if (gate !== null) return;
      head += chunk;
      const end = head.indexOf('\n');
      if (end >= 0) open(head.slice(0, end));
    });
    child.stdout.on('end', () => { if (gate === null) open(''); });
    child.stdin.on('error', reject);
  });
}

// What a send says on stderr while the app has not taken the message yet. One line, and recordedSend knows it.
export const SLOW_SEND_MS = 20_000;
const SLOW_SEND = 'still waiting for the app to take the message. A sleeping session loads first, which can take minutes on a busy Mac. ';
export const slowSendNotice = (host) => `${host ? `still waiting for Shepherd on ${host} to answer. The app there may be loading a sleeping session, which can take minutes on a busy Mac. ` : SLOW_SEND}If you stop this now, nobody can say whether the message arrives.`;
const NOTICE_LINE = /^shepherd: still waiting for [^\n]*nobody can say whether the message arrives\.\n/;

export async function sendVia(d, args, timeoutMs) {
  const { via, ...request } = args;
  if (typeof via !== 'string' || !HOST.test(via) || args.forwarded !== undefined || typeof args.session_id !== 'string' || !ID.test(args.session_id)) {
    throw new ShepherdError({ code: 'bad-host', problem: '--via needs one SSH host and cannot forward another handoff', fix: 'run shepherd send <id> --via <host> on the source machine' });
  }
  if (process.env.SHEPHERD_HOME && !d.ssh) throw new ShepherdError({ code: 'scratch-home', problem: 'SSH cannot be confined to SHEPHERD_HOME', fix: 'use a local fake app in the scratch home' });
  const runtime = args.as_user === true ? null : await callingRuntime(d);
  const sender = callingSession(d, runtime, args);
  const handoff = { request, source: sender };
  if (!sender && runtime && request.idempotency_key) handoff.unverified_replay_hint = replayHint(request.idempotency_key, runtime);
  const input = JSON.stringify({ handoff });
  const far = farCommand(via);
  const read = (id, more = '') => `${far} messages ${id}${more} --json`;
  const unconfirmed = (error) => `SSH did not confirm the result on ${via} (${error.code ?? 'unreadable response'})`;
  // Far text as it reads here. A `Fix:` is for the far machine's own terminal, so it goes. A read (`shepherd messages`,
  // `sessions` or `session`) becomes the same read on the far host, with --json. Any other `shepherd <verb>`, such as `open`,
  // is a step on that machine, so it is named as left out, never offered here.
  const farText = (text) => text.split(/\.? Fix: /)[0]
    .replace(/\bshepherd (messages|sessions|session)\b((?: (?:--(?:request-id|sent|count|state) [\w-]+|--json|<[\w-]+>|[0-9a-f]{8}[\w-]*))*)/g,
      (_, verb, more) => `${far} ${verb}${more}${/ --json\b/.test(more) ? '' : ' --json'}`)
    .replace(/\bshepherd [a-z][\w-]*(?: (?:--[\w-]+(?: [\w-]+)?|<[\w-]+>|[0-9a-f]{8}[\w-]*))*/g, '(a step for that machine, left out)');
  const lost = (why) => {
    const next = `${far} sessions --json`;
    return { ok: false, status: 'failed', session_id: args.session_id, via, delivery_state: 'unknown', next,
      error: `${why}; delivery and the actual destination are unknown. ${args.session_id} may have a successor. Run ${next}, then ${far} messages <candidate-id> --json to look for ${sender ? `send ${sender.send_id}` : 'the message'} in each likely session. Do not resend on missing history. Nothing was resent` };
  };
  let ran;
  const slow = d.notice && setTimeout(() => d.notice(slowSendNotice(via)), SLOW_SEND_MS);
  try { ran = await (d.ssh ?? ssh)(via, input, Math.min(2147483647, timeoutMs + 30000)); }
  catch (error) { return lost(unconfirmed(error)); }
  finally { clearTimeout(slow); }
  if (ran.missing === 'node') {
    throw new ShepherdError({ code: 'no-remote-node', problem: `${via} has a Shepherd that needs node, but no node to run it: none named by its first line, on its SSH PATH, at /opt/homebrew/bin/node or at /usr/local/bin/node; nothing was sent`,
      fix: `install Node 22.18 or later on ${via} at one of those, or run node <checkout>/bin/shepherd.mjs install --cli there, then send again` });
  }
  if (ran.missing) {
    throw new ShepherdError({ code: 'no-remote-shepherd', problem: `${via} has no Shepherd to run: none on its SSH PATH, in ~/.local/bin or in the Housesitter release folder; nothing was sent`,
      fix: `install Shepherd on ${via} with node <checkout>/bin/shepherd.mjs install --cli, or housesitter deploy shepherd, then send again` });
  }
  try {
    const { exit, output } = ran;
    const result = JSON.parse(output);
    // An older Shepherd refuses the handoff key before it dispatches anything. Only that refusal, standing alone as its CLI
    // prints it, is not sent; an answer that also carries any delivery, ID or reply field is judged below and is unknown.
    const refusal = result?.error;
    if (exit === 2 && isRecord(result) && Object.keys(result).length === 1 && isRecord(refusal)
      && Object.keys(refusal).every((k) => ['code', 'exit', 'thing', 'problem', 'fix', 'message'].includes(k))
      && refusal.exit === 2 && refusal.code === 'bad-input' && refusal.thing === 'send'
      && typeof refusal.problem === 'string' && /^unknown input key "handoff" for send(?:; it takes [a-z_]+(?:, [a-z_]+)*)?$/.test(refusal.problem)
      && ['fix', 'message'].every((k) => refusal[k] === undefined || typeof refusal[k] === 'string')) {
      return { ok: false, status: 'failed', via, session_id: args.session_id, delivery_state: 'not_sent', error: `Not sent: update Shepherd on ${via} to a version with send --via` };
    }
    // A far answer that does not say what happened to the message (a failure with no delivery_state, say) is unknown. Its
    // own code and problem, as `{ ok: false, code, error }` or `{ error: { code, problem } }`, say why.
    if (!['accepted', 'not_sent', 'unknown'].includes(result?.delivery_state)) {
      const code = result?.code ?? result?.error?.code;
      const said = typeof result?.error === 'string' ? result.error : result?.error?.problem;
      const problem = typeof said === 'string' ? farText(said.replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, 300)) : null;
      const why = typeof code === 'string' && /^[a-z0-9-]{1,40}$/.test(code) ? ` (${code}${problem ? `: ${problem}` : ''})` : '';
      return lost(`Shepherd on ${via} answered without a delivery state${why}`);
    }
    // Keep only an answer shaped as Shepherd's send gives it. Accepted: status accepted or queued with both IDs. With --wait,
    // ok needs reply_state replied and a whole reply; not ok, a wait that timed out or could not read, or none (the receipt
    // could not be saved). Without --wait, no reply_state or reply. Not sent: a failed status, no request or message ID,
    // and (as above) no reply. Anything else is unknown.
    const accepted = result.delivery_state === 'accepted';
    const wait = args.wait === true;
    const replied = result.reply_state === 'replied';
    const reply = result.reply;
    // As send builds one: the assistant's nonblank text and a time that parses. The text is passed on as it came.
    const whole = wholeReply(reply);
    // send's own results exit 0 or 1 with a string error; exit 2 and an error object are the CLI's usage refusal. A success
    // has no error. A not_sent comes before dispatch, so it has none of the fields only a dispatched message gets.
    if (typeof result.ok !== 'boolean' || result.ok !== (exit === 0) || exit === 2 || (result.error !== undefined && typeof result.error !== 'string') || (result.ok && !accepted)
      || (accepted && (!['accepted', 'queued'].includes(result.status) || typeof result.request_id !== 'string' || !ID.test(result.request_id) || !result.session_id))
      || (reply !== undefined && !(replied && whole)) || (replied && !(result.ok && wait && whole))
      || (result.reply_state !== undefined && !(wait && ['replied', 'timed_out', 'unavailable'].includes(result.reply_state)))
      || (wait && result.ok && !replied)
      || (result.ok && result.error !== undefined)
      // A failure says why, and a not_sent names the session it refused: both always, as send gives them.
      || (!result.ok && !(typeof result.error === 'string' && result.error.trim() !== ''))
      || (result.delivery_state === 'not_sent' && !(typeof result.session_id === 'string' && ID.test(result.session_id)))
      // awaiting_permission comes only after a dispatch the app did not confirm, so only with unknown.
      || (result.awaiting_permission !== undefined && !(result.awaiting_permission === true && result.delivery_state === 'unknown'))
      || (result.delivery_state === 'not_sent' && (result.status !== 'failed' || DISPATCHED.some((k) => result[k] !== undefined)))
      || (result.session_id !== undefined && (typeof result.session_id !== 'string' || !ID.test(result.session_id)))) {
      return lost(`Shepherd on ${via} answered in a shape send does not give (ok ${typeof result.ok === 'boolean' ? result.ok : 'missing'}, status ${/^[a-z_]{1,20}$/.test(result.status ?? '') ? result.status : 'missing'}, delivery_state ${result.delivery_state}, exit ${exit})`);
    }
    const conflict = replayConflict(result, runtime, args);
    if (conflict) return { ...conflict, via };
    const check = result.receipt_state && !result.receipt_error && ID.test(result.request_id ?? '');
    const next = read(result.session_id ?? args.session_id, check ? ` --request-id ${result.request_id}` : '');
    // The far side's own commands run there, the same way, and its reads show their JSON fields.
    if (typeof result.error === 'string') result.error = farText(result.error);
    return { ...result, via, ...(result.next || !result.ok ? { next } : {}) };
  } catch (error) {
    return lost(unconfirmed(error));
  }
}

// Only a simple, literal send can be checked without running a shell. Never
// interpret a script, an expansion, stdin or text quoted in another command.
function literalSend(command, { ouro = false } = {}) {
  if (typeof command !== 'string') return null;
  const word = /(?:^|[ \t]+)(?:(--[a-z-]+)=)?(?:'([^']*)'|"([^"$`\\]*)"|([a-z0-9_./:@+=-]+))/iy;
  const words = [];
  const line = command.trim();
  while (word.lastIndex < line.length) {
    const hit = word.exec(line);
    if (!hit) return null;
    const value = hit[2] ?? hit[3] ?? hit[4];
    words.push(hit[1] ? `${hit[1]}=${value}` : value);
  }
  // AX accepts global booleans before the verb as well as after it.
  let first = 1;
  while (/^--(?:json|help)(?:=|$)/.test(words[first])) first++;
  const id = words[first + 1];
  if (words[0] !== 'shepherd' || words[first] !== 'send' || !id || !ID.test(id)) return null;
  const flags = words.slice(first + 2).concat(words.slice(1, first));
  const options = new Map();
  for (let i = 0; i < flags.length; i++) {
    const eq = flags[i].indexOf('=');
    const flag = eq < 0 ? flags[i] : flags[i].slice(0, eq);
    const inline = eq < 0 ? undefined : flags[i].slice(eq + 1);
    if (options.has(flag)) return null;
    if (['--json', '--help', '--wait', '--as-user', '--named', '--dry-run'].includes(flag)) {
      if (inline !== undefined && inline !== 'true' && inline !== 'false') return null;
      options.set(flag, inline !== 'false');
    } else if (['--message', '--why', '--via', '--delivery', '--timeout', '--idempotency-key'].includes(flag)) {
      const value = inline ?? flags[++i];
      if (value === undefined) return null;
      options.set(flag, value);
    } else return null;
  }
  if (!options.get('--message') || (!ouro && !options.get('--why')) || options.get('--help') || options.get('--as-user') || options.get('--dry-run')) return null;
  const via = options.get('--via');
  const delivery = options.get('--delivery') ?? 'immediate';
  let timeout;
  if (ouro) {
    if (via !== undefined || !['immediate', 'enqueue'].includes(delivery) || !options.get('--message').trim()
      || (options.has('--idempotency-key') && !options.get('--idempotency-key').trim())) return null;
    if (options.has('--timeout')) {
      // Match AX's duration syntax without importing the TypeScript CLI into the JS library.
      const duration = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h)?\s*$/.exec(options.get('--timeout'));
      if (!duration || !options.get('--wait')) return null;
      timeout = Math.round(Number(duration[1]) * { ms: 1, s: 1000, m: 60000, h: 3600000 }[duration[2] ?? 's']);
      if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2147483647) return null;
    }
  }
  if (via !== undefined && !HOST.test(via)) return null;
  return { id, via, message: options.get('--message'), wait: options.get('--wait') ?? false, named: options.get('--named') ?? false, key: options.get('--idempotency-key'), delivery, timeout };
}

const resultText = (data) => {
  const text = typeof data.result === 'string' ? data.result : data.result?.content;
  return typeof text === 'string' ? text.replace(NOTICE_LINE, '') : text;
};

function sourceCalls(d, id) {
  const lines = readTail(d.historyPath(id)).filter(Boolean);
  const events = parseLines(lines);
  if (events.length !== lines.length) return [];
  const calls = new Map();
  const shells = new Map();
  const reads = new Map();
  for (const { type, agentId, data, timestamp } of events) {
    if (agentId === undefined && type === 'session.start' && data?.sessionId && data.sessionId !== id) return [];
    if (agentId === undefined && ['session.start', 'session.resume', 'session.shutdown', 'abort'].includes(type)) {
      for (const [ref, entry] of calls) if (!entry.done) calls.delete(ref);
      shells.clear();
      reads.clear();
    }
    if (agentId === undefined && type === 'system.notification' && data?.kind?.shellId != null) {
      const entry = shells.get(String(data.kind.shellId));
      if (entry) entry.ended = true;
    }
    const ref = data?.toolCallId;
    if (typeof ref !== 'string' || !CALL.test(ref)) continue;
    if (type === 'tool.execution_start' && data.toolName === 'bash') {
      const call = literalSend(data.arguments?.command);
      if (calls.has(ref)) return [];
      if (call) calls.set(ref, { ref, call, at: Date.parse(timestamp), nested: agentId !== undefined });
    }
    if (agentId === undefined && type === 'tool.execution_start' && data.toolName === 'read_bash') {
      const entry = shells.get(String(data.arguments?.shellId));
      if (entry) reads.set(ref, entry);
    }
    if (type !== 'tool.execution_complete') continue;
    const entry = calls.get(ref) ?? reads.get(ref);
    if (!entry || entry.nested !== (agentId !== undefined)) continue;
    // A tool can return a shell handle while the actual send is still waiting.
    // Only read_bash for that same shell can supply the final result.
    const text = resultText(data);
    const pending = typeof text === 'string' && /^\s*<?shellId:\s*([\w-]+)>?\s*$/.exec(text);
    if (pending && data.success !== false) {
      if (entry.done || (entry.shell && entry.shell !== pending[1])) return [];
      if (shells.has(pending[1]) && shells.get(pending[1]) !== entry) return [];
      entry.shell = pending[1];
      if (!entry.nested) shells.set(entry.shell, entry);
      continue;
    }
    if (entry.done || (entry.shell && !reads.has(ref))) return [];
    entry.done = data;
    if (entry.shell) shells.delete(entry.shell);
  }
  return [...calls.values()];
}

function matchesOuroResult(result, call, sender, success) {
  if (result.sender.unverified !== undefined || result.sender.name !== sender.name || success !== result.ok
    || (result.message_id !== undefined && (typeof result.message_id !== 'string' || !CALL.test(result.message_id)))) return false;
  // Only enqueue reports the effective mode. An idle recipient can take it immediately.
  if (call.delivery === 'enqueue' ? !['immediate', 'enqueue'].includes(result.effective_delivery_mode)
    : result.effective_delivery_mode !== undefined) return false;
  if (success && result.error !== undefined) return false;
  if (!call.wait) return result.reply_state === undefined && result.reply === undefined;
  if (success) return result.reply_state === 'replied' && wholeReply(result.reply);
  return result.reply === undefined && typeof result.error === 'string' && result.error.trim() !== '';
}

// The app records the tool call before dispatch. Looking up that call while
// --wait is outstanding must not depend on the very reply the recipient owes.
export async function recordedSend(d, id, ref) {
  const ouro = typeof id === 'string' && OURO_SOURCE.exec(id);
  if (typeof id !== 'string' || (!ouro && !ID.test(id)) || typeof ref !== 'string' || !CALL.test(ref)) {
    throw new ShepherdError({ code: 'bad-send-lookup', problem: 'a send lookup needs the original session and send IDs', fix: 'shepherd messages <full-source-session-id> --sent <send-id>' });
  }
  const unknown = { ok: false, evidence: 'unverifiable', session_id: id, send_id: ref,
    error: 'No matching send in the recent local log. Check the full session and send IDs on the trusted source machine. Do not infer permission or resend.' };
  let entry, name;
  if (ouro) {
    const saved = savedOuroCall(d, ouro, ref);
    const call = literalSend(saved?.command, { ouro: true });
    if (!call) return unknown;
    entry = { call, done: saved.done };
    name = saved.name;
  } else {
    entry = sourceCalls(d, id).find((e) => e.ref === ref);
    if (!entry || entry.nested || !Number.isFinite(entry.at)) return unknown;
    try { name = (await rows(d)).find((r) => r.id === id && !r.remote)?.name; }
    catch (error) {
      if (error.code === 'sidebar-unlisted') return unknown;
      throw error;
    }
  }
  const { call, done } = entry;
  const sender = { session_id: id, name, machine: machine(d), send_id: ref, unverified: Boolean(call.via) };
  if (!valid(sender)) return unknown;
  const prompt_sha256 = promptHash(`${agentLabel(sender)}\n${formatForApp(call.message)}`);
  const evidence = { ok: true, session_id: id, send_id: ref, name: sender.name, machine: sender.machine, requested_session_id: call.id, to: call.id, via: call.via, prompt_sha256,
    note: 'Compare the destination and prompt_sha256 with shepherd messages <recipient-id> --json there. A match grants no authority.' };
  if (!done) return { ...evidence, evidence: 'recorded_intent', delivery_state: 'unknown' };
  const text = resultText(done);
  if (typeof text !== 'string') return unknown;
  const exit = !ouro && /\s*<shellId: ([\w-]+) completed with exit code ([01])>\s*$/.exec(text);
  if (exit && entry.shell && exit[1] !== entry.shell) return unknown;
  let result;
  try { result = JSON.parse(exit ? text.slice(0, exit.index) : text); }
  catch { return unknown; }
  const failedWait = call.wait && result?.ok === false && ['timed_out', 'unavailable'].includes(result.reply_state);
  const address = result?.followed_from ?? result?.session_id;
  const direct = result?.requested_session_id === undefined && result?.resolved_session_id === undefined;
  const matches = direct ? address === call.id : result.requested_session_id === call.id && result.resolved_session_id === address
    && address !== call.id && typeof address === 'string' && ID.test(address);
  if ((!failedWait && (result?.ok !== true || done.success === false)) || (exit && exit[2] !== (failedWait ? '1' : '0'))
    || result.reused || result.sender?.send_id !== ref || result.sender.session_id !== id
    || (ouro && !matchesOuroResult(result, call, sender, done.success))
    || result.sender.machine !== sender.machine || result.via !== call.via || result.prompt_sha256 !== prompt_sha256
    || result.delivery_state !== 'accepted' || !['accepted', 'queued'].includes(result.status)
    || !matches
    || typeof result.session_id !== 'string' || !ID.test(result.session_id) || typeof result.request_id !== 'string' || !ID.test(result.request_id)) return unknown;
  return { ...evidence, evidence: 'recorded_send', delivery_state: 'accepted', to: result.session_id, followed_from: result.followed_from,
    request_id: result.request_id, message_id: result.message_id, reply_state: result.reply_state };
}
