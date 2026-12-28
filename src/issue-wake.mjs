import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { checkpoint, historyMatches, observeDelivery } from './delivery.mjs';
import { promptHash } from './history.mjs';
import { drainsDir, ownedLock, readJson } from './store.mjs';
import { rowMatchesId } from './rows.mjs';

// Desk's launcher runs drains.js from a release or the plugin cache. A direct poll and its ack use the same script.
// Only the configured poll may choose files to read, never the callback printed by a runner.
function pollFiles([node, script, ...args], ackScript) {
  const dir = drainsDir();
  if (!script) return { reason: 'issue-poll-missing: the poll command has no script' };
  if (path.basename(node) !== 'node') return { reason: 'issue-poll-node: the poll does not run under Node' };
  if (!ackScript?.endsWith('/mcp/scripts/drains.js')) return { reason: 'issue-ack-script: the callback does not use the Desk drain script' };
  if (!path.isAbsolute(ackScript)) return { reason: 'issue-ack-path: the callback script path is relative' };
  if (path.resolve(script) !== path.resolve(dir, 'run.mjs') && path.resolve(script) !== ackScript) {
    return { reason: 'issue-poll-script: the poll uses neither the Desk launcher nor the callback script' };
  }
  return pollArguments(args, dir);
}

// Identify the configured poll before it has printed a batch. This grants no delivery or callback authority.
export function isIssuePoll([node, script, ...args] = []) {
  if (!node || !script || path.basename(node) !== 'node') return false;
  const dir = drainsDir();
  const launcher = path.resolve(script) === path.resolve(dir, 'run.mjs');
  const direct = path.isAbsolute(script) && script.endsWith('/mcp/scripts/drains.js');
  return (launcher || direct) && !pollArguments(args, dir).reason;
}

// The one poll whose shared pickups can be delivered: Desk's stable launcher, repeating each pickup until it is saved.
export function pickupPoll([node, script, ...args] = []) {
  const dir = drainsDir();
  const launcher = path.resolve(dir, 'run.mjs');
  if (!node || path.basename(node) !== 'node' || !script || path.resolve(script) !== launcher) return { reason: `its command must run ${launcher} with node` };
  const files = pollArguments(args, dir);
  if (files.reason) return files;
  return files.receipts ? { launcher, config: files.config, state: files.state } : { reason: 'its poll needs --pickup-receipts, so Desk repeats a pickup until it is saved' };
}

function pollArguments(args, dir) {
  try {
    const { values, positionals } = parseArgs({
      args, allowPositionals: true,
      options: { config: { type: 'string' }, state: { type: 'string' }, json: { type: 'boolean' }, 'pickup-receipts': { type: 'boolean' } },
    });
    if (positionals.length !== 1) return { reason: 'issue-poll-arity: the poll needs exactly one action' };
    if (positionals[0] !== 'poll') return { reason: 'issue-poll-action: the runner is not polling issues' };
    return {
      config: path.resolve(values.config || path.join(dir, 'config.json')),
      state: path.resolve(values.state || path.join(dir, 'state.json')),
      receipts: values['pickup-receipts'] === true,
    };
  } catch { return { reason: 'issue-poll-arguments: the poll options are invalid' }; }
}

// Desk identifies the offered events but prints only the first 20 titles, each on one line.
const issueId = (repo, events) => createHash('sha1').update(JSON.stringify([repo, events])).digest('hex').slice(0, 16);
const fullId = (value) => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
const WARNING_TEXT = " may already have seen some of these: the app would not resume it to confirm delivery (history_preserved), so check each issue's latest comments and labels before acting on it.";

function issueMessage(prefix, events) {
  const shown = events.slice(0, 20).map(({ number, title, why }) => {
    const flat = title.replace(/\s+/gu, ' ').trim();
    return `#${number} ${flat.length > 120 ? `${flat.slice(0, 119)}…` : flat}${why ? ` (${why})` : ''}`;
  });
  const more = events.length > shown.length ? `, and ${events.length - shown.length} more` : '';
  return `${prefix} ${shown.join(', ')}${more}. Drain them.`;
}

// A rejection explains why an interrupted session stayed stopped. Only a verified batch gets
// a check (and a reservation), even if Desk appends a hand-off warning to its original prompt.
export function issueWakeCheck(runner, wake, remote) {
  const { id, repo, session, events, done, replaces, message } = wake;
  // Named offers also identify themselves by their events or batch ID. Owner alerts have an alert- ID and no events.
  const named = isIssuePoll(runner.command) && (events || [id, done?.[6]].some((v) => typeof v === 'string' && /^[a-f0-9]{16}$/.test(v)));
  if (!named && !replaces?.startsWith('New or changed issues in ') && !message.startsWith('New or changed issues in ')) return null;
  if (wake.role) return { reason: 'issue-role: the wake names a role instead of a direct drain' };
  if (wake.name) return { reason: 'issue-schedule: the wake names a schedule' };
  if (wake.manifest) return { reason: 'issue-manifest: the wake carries a schedule manifest' };
  if (!done) return { reason: 'issue-ack-missing: the wake has no acknowledgement callback' };
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return { reason: 'issue-repo: the repository name is invalid' };
  if (!fullId(session)) return { reason: 'issue-session: the wake needs a full session ID' };
  if (typeof id !== 'string') return { reason: 'issue-id: the batch ID must be text' };
  if (!id) return { reason: 'issue-id-empty: the batch ID is empty' };
  if (!Array.isArray(events)) return { reason: 'issue-events: the wake has no issue list' };
  if (!events.length) return { reason: 'issue-events-empty: the issue list is empty' };
  for (const event of events) {
    if (!Number.isSafeInteger(event?.number)) return { reason: 'issue-number: an issue number is not a safe integer' };
    if (event.number <= 0) return { reason: 'issue-number-range: an issue number is not positive' };
    if (typeof event.title !== 'string') return { reason: 'issue-title: an issue title is not text' };
  }
  if (replaces !== `New or changed issues in ${repo}:`) return { reason: 'issue-prefix: the replacement prefix does not match the repository' };
  if (id !== issueId(repo, events)) {
    return { reason: 'issue-digest: the batch ID does not match the issues' };
  }
  const [node, script, ...args] = done;
  const files = pollFiles(runner.command, script);
  if (files.reason) return files;
  if (path.basename(node) !== 'node') return { reason: 'issue-ack-node: the callback does not run under Node' };
  if (args.length !== 10) return { reason: 'issue-ack-arity: the callback needs ten arguments' };
  if (args[0] !== 'ack') return { reason: 'issue-ack-action: the callback action must be ack' };
  if (args[1] !== '--repo') return { reason: 'issue-ack-repo-flag: the callback expected --repo after ack' };
  if (args[3] !== '--wake') return { reason: 'issue-ack-wake-flag: the callback expected --wake after the repository' };
  if (!args[5].startsWith('--session=')) return { reason: 'issue-ack-session-flag: the callback expected --session= after the batch ID' };
  if (args[6] !== '--config') return { reason: 'issue-ack-config-flag: the callback expected --config after the session' };
  if (args[8] !== '--state') return { reason: 'issue-ack-state-flag: the callback expected --state after the configuration' };
  if (args[2] !== repo) return { reason: 'issue-ack-repo: the callback names another repository' };
  if (args[4] !== id) return { reason: 'issue-ack-batch: the callback names another batch' };
  if (args[5] !== `--session=${session}`) return { reason: 'issue-ack-session: the callback does not name the same session' };
  if (args[7] !== files.config) return { reason: 'issue-ack-config: the callback uses a different drain configuration' };
  if (args[9] !== files.state) return { reason: 'issue-ack-state: the callback uses a different drain state file' };

  // Desk keeps the original drain in config across handoffs. Bind the serving route before
  // listing, then check it against the current state at every write and acknowledgement.
  const readState = () => readJson(files.state, null)?.[repo];
  const initial = readState();
  const successor = initial?.successor?.to === session ? initial.successor : null;
  const warning = fullId(successor?.unconfirmed) ? ` Session ${successor.unconfirmed}${WARNING_TEXT}` : '';
  const legacy = issueMessage(replaces, events) + warning;
  const original = message === legacy;
  // Only the configured poll's state can attest to richer wording. Once seen, that evidence must
  // survive every check, even for a message that would also match the legacy renderer.
  let witnessed = Object.hasOwn(initial?.wakeWatch ?? {}, 'messageSha256');
  const hasSavedMessage = (state) => witnessed ||= Object.hasOwn(state?.wakeWatch ?? {}, 'messageSha256');
  const savedMessage = () => witnessed || hasSavedMessage(readState());
  function current(row, redirected = false, requested = session) {
    const states = readJson(files.state, null);
    if (!states) return 'issue-state-unavailable: the drain state is unreadable';
    const state = states[repo];
    if (!state) return 'issue-state-missing: the repository has no drain state';
    if (successor && row.wasInterrupted) return 'issue-stopped: the serving successor is interrupted';
    if (hasSavedMessage(state) || successor) {
      const watch = state.wakeWatch;
      if (!watch || !message.startsWith(`${replaces} `) || (witnessed ? watch.messageSha256 !== promptHash(message) : !original) || watch.id !== id
        || watch.offeredSession !== session || watch.session !== session
        || JSON.stringify(watch.numbers) !== JSON.stringify(events.map((event) => event.number))) {
        return 'issue-message: the saved offer does not confirm this message and destination';
      }
    } else if (!original) return 'issue-message: the prompt differs from the original issue batch';
    if (row.remote !== false) return 'issue-row-remote: the drain session is not local';
    if (!redirected && !rowMatchesId(row, session, { exactOnly: true })) return 'issue-alias-changed: the configured ID no longer names the drain session';
    const routing = remote?.refresh?.() ?? remote;
    if (routing?.configError) return 'issue-routing-unavailable: the remote routing configuration is unreadable';
    if (routing?.config?.sessions.has(session.toLowerCase())) return 'issue-route-remote: the configured ID routes to another host';
    if (routing?.config?.sessions.has(requested.toLowerCase())) return 'issue-route-remote: the requested ID routes to another host';
    if (routing?.config?.sessions.has(row.id.toLowerCase())) return 'issue-resolved-remote: the resolved session routes to another host';
    const config = readJson(files.config, null);
    if (!config) return 'issue-config-unavailable: the drain configuration is unreadable';
    const { drains } = config;
    if (!Array.isArray(drains)) return 'issue-drains-invalid: the configuration has no drain list';
    const matches = drains.filter((drain) => drain?.repo === repo);
    if (!matches.length) return 'issue-drain-missing: the repository has no configured drain';
    if (matches.length > 1) return 'issue-drain-duplicate: the repository has multiple configured drains';
    if (typeof matches[0].session !== 'string') return 'issue-drain-invalid: the configured drain has no session ID';
    const configured = matches[0].session.trim();
    if (state.targetGone?.candidate) return 'issue-target-gone: Desk is checking a missing drain target';
    if (session !== configured) {
      if (!successor || !isDeepStrictEqual(state.successor, successor) || successor.from !== matches[0].session
        || !fullId(successor.from) || !fullId(successor.predecessor) || (successor.unconfirmed !== undefined && !fullId(successor.unconfirmed))) {
        return 'issue-drain-changed: the wake does not name the configured drain or its serving successor';
      }
      if (state.targetGone || state.recoverAt || state.hold || matches[0].pickupJournal) return 'issue-drain-held: Desk has not confirmed the serving successor';
      if (warning ? !message.endsWith(warning) : message.endsWith(WARNING_TEXT)) return 'issue-message: the warning does not match the current handoff';
      if (state.claimOwner !== initial.claimOwner) return 'issue-claim-owner: the owner changed after the offer';
      if (redirected || row.id !== session || requested !== session) return 'issue-session-changed: the successor must be the exact destination';
      for (const prior of [successor.from, successor.predecessor, successor.unconfirmed]) {
        if (!prior) continue;
        if (rowMatchesId(row, prior, { exactOnly: true })) return 'issue-identity-shared: the successor also names a predecessor';
        if (routing?.config?.sessions.has(prior.toLowerCase())) return 'issue-route-remote: a predecessor routes to another host';
      }
      if (row.archived || row.state !== (row.isRunning ? 'working' : 'idle')) return 'issue-stopped: the serving successor is not ready';
    } else {
      if (state.successor?.from === configured) return 'issue-successor-from: the configured drain has a successor';
      if (successor || state.successor?.to === session) return 'issue-successor-to: the wake names a successor';
    }
    if ((witnessed || successor) && (matches[0].claimAs !== undefined || state.claimOwner !== undefined || events.some((event) => event.carryOn))) {
      if (state.hold) return 'issue-drain-held: Desk has put this drain on hold';
      const { account, claimAs } = matches[0];
      if (typeof account !== 'string' || !account.trim() || typeof claimAs !== 'string' || !/^[\w-][\w.-]*$/.test(claimAs)
        || state.claimOwner !== JSON.stringify([account.toLowerCase(), claimAs, configured])) {
        return 'issue-claim-owner: the saved claim owner does not match the configured drain';
      }
    }
    // Desk leaves unread siblings pending and excludes them from both the offer and its acknowledgement.
    const offered = Array.isArray(state.pending) && state.pending.filter((event) => event?.waitForRead !== true);
    if (JSON.stringify(offered) !== JSON.stringify(events)) return 'issue-pending-changed: the pending issues no longer match the wake';
    return null;
  }
  function check(row) {
    if (row.isRunning) return 'issue-running: the drain session started running';
    if (row.state !== 'idle') return 'issue-not-idle: the drain session is no longer idle';
    return current(row);
  }
  return { check, current, original, successor, claimOwner: initial?.claimOwner, hasSavedMessage: savedMessage, requiresProof: () => !!successor || savedMessage() };
}

const digest = (value) => promptHash(JSON.stringify(value));
const route = ({ session, row, from, code }) => [session, row?.workspaceId, row?.projectSessionId, from, code];
const destination = (target, primary) => digest([route(target), primary && route(primary)]);
const contradicts = (state) => ['received', 'queued', 'ambiguous'].includes(state);

// A malformed reoffer may omit its ID. Its events or ack can still identify an existing hold,
// but cannot grant permission to acknowledge it or start another delivery.
function claimFile(dir, wake, issue) {
  if (issue?.check) return path.join(dir, wake.id);
  const ids = [wake.id, wake.events && issueId(wake.repo, wake.events), wake.done?.[2] === 'ack' && wake.done[6]];
  for (const id of ids) {
    if (typeof id !== 'string' || !/^[a-f0-9]{16}$/.test(id)) continue;
    const file = path.join(dir, id);
    if (fs.lstatSync(file, { throwIfNoEntry: false }) || fs.lstatSync(`${file}.lock`, { throwIfNoEntry: false })) return file;
  }
  return null;
}

function verifiedData(raw) {
  const { data, checksum } = JSON.parse(raw);
  return data && checksum === digest(data) && Number.isSafeInteger(data.since) ? data : null;
}

// Keep ownership through the callback. A crashed owner leaves its exact request, never a lease
// that expires into permission to send. Plain session IDs and damaged files remain reservations.
export function reserveIssueBatch(stateDir, runner, wake, issue, app, now) {
  let marker, file, raw, record, since, original;
  const close = () => {
    if (!marker) return;
    try {
      fs.unlinkSync(marker);
      fs.rmdirSync(path.dirname(marker));
    } catch { /* Never remove a different owner's lock. */ }
  };
  try {
    const dir = path.join(stateDir, 'issue-wakes');
    file = claimFile(dir, wake, issue);
    if (!file) return null;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    marker = ownedLock(`${file}.lock`, 'issue');
    const binding = digest([app.copilotHome, runner.command, runner.delivery, runner.fallback, runner.fallbackRole,
      wake.id, wake.repo, wake.session, wake.events, wake.message, wake.replaces, wake.done, wake.fallback, wake.fallbackRole,
      ...(issue?.successor ? [issue.successor, issue.claimOwner] : [])]);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat) {
      since = stat.mtimeMs;
      if (!stat.isFile()) throw new Error();
      raw = fs.readFileSync(file, 'utf8');
      const data = verifiedData(raw);
      if (!data) throw new Error();
      since = data.since;
      if (!issue?.check || data.binding !== binding || data.trusted !== true || (data.witnessed && !issue.hasSavedMessage()) || !['unknown', 'not_sent'].includes(data.phase)
        || ![1, 2].includes(data.attempt) || !data.check?.request_id || !data.check.session_id || !data.check.hash) throw new Error();
      record = data;
    }
    if (!issue?.check) throw new Error();
    const current = () => {
      try {
        return fs.existsSync(marker) && (raw === undefined ? !fs.lstatSync(file, { throwIfNoEntry: false })
          : fs.lstatSync(file).isFile() && fs.readFileSync(file, 'utf8') === raw);
      } catch { return false; }
    };
    const save = (data) => {
      if (!current()) return false;
      const text = JSON.stringify({ data, checksum: digest(data) });
      const staged = raw === undefined ? file : `${file}.${randomUUID()}.new`;
      try {
        fs.writeFileSync(staged, text, { flag: 'wx', mode: 0o600, flush: true });
        if (staged !== file) fs.renameSync(staged, file);
        raw = text;
        record = data;
        return true;
      } catch {
        if (staged !== file) try { fs.unlinkSync(staged); } catch { /* keep the original claim */ }
        return false;
      }
    };
    const routeProblem = (target, primary) => {
      if (!target.row) return 'issue-identity-missing: the destination has no session entry';
      return issue.current(target.row, !!primary || !!target.from, target.targetKind === 'session' ? target.target : undefined)
        ?? (primary?.row ? issue.current(primary.row, !!primary.from) : null);
    };
    return {
      close, current, since, prior: record,
      get retry() { return record?.previous; },
      get fallback() { return record.fallback; },
      get trusted() { return record.trusted; },
      mismatch(target, primary) {
        if (!target.ok || !target.row || record.destination !== destination(target, primary) || record.check.session_id !== target.session) {
          return 'issue-destination-changed: the destination no longer matches the saved issue claim';
        }
        return routeProblem(target, primary);
      },
      async retryClear() {
        const observation = await observeDelivery(app, { ...record.previous, marked: false });
        return !contradicts(observation.receipt_state);
      },
      historyClear() {
        const { hits, ambiguous } = historyMatches(app, { ...record.previous, marked: false });
        return !hits && !ambiguous;
      },
      async observe() {
        const { receipt_state } = await observeDelivery(app, { ...record.check, marked: false });
        // Never let a later history rotation revive a refusal contradicted by the destination.
        if (record.phase === 'not_sent' && contradicts(receipt_state)
          && !save({ ...record, phase: 'unknown' })) return 'held';
        if (receipt_state === 'received') return 'received';
        if (record.previous && (await observeDelivery(app, { ...record.previous, marked: false }, 0)).receipt_state === 'received') return 'received';
        return record.phase === 'not_sent' && record.attempt === 1 ? 'retry' : 'held';
      },
      begin(target, message, primary) {
        if (record && (record.phase !== 'not_sent' || record.attempt !== 1)) return null;
        const trusted = !routeProblem(target, primary);
        if ((record || primary) && !trusted) return null;
        original = record;
        const requestId = randomUUID();
        const check = { session_id: target.session, request_id: requestId, hash: promptHash(message),
          cursor: checkpoint(app, target.session), sent_at: new Date(app.now()).toISOString() };
        return save({ binding, since: since ?? now, attempt: record ? 2 : 1, phase: 'unknown', check, previous: record?.check, fallback: !!primary,
          destination: destination(target, primary), trusted, witnessed: issue.hasSavedMessage() }) ? requestId : null;
      },
      finish(sent, refused) {
        if (!current()) return false;
        // The guard denied the second write. Its route must not become a prerequisite for
        // recognizing a late receipt on the original session. Keep the retry spent.
        if (sent?.notSent && original) return save({ ...original, phase: 'unknown', attempt: 2 });
        if (sent?.held && sent.notSent && record.attempt === 1) {
          // A guard stopped the operation before dispatch. No send was attempted.
          try { fs.unlinkSync(file); raw = undefined; record = undefined; return true; } catch { return false; }
        }
        if (sent?.notSent || refused) return save({ ...record, phase: 'not_sent' });
        return !sent?.message_id || save({ ...record, check: { ...record.check, message_id: sent.message_id } });
      },
      ack: () => save({ ...record, phase: 'acked' }),
    };
  } catch {
    close();
    // A live or anonymous lock prevents settlement, but should not hide the age of an old claim.
    if (!marker && file) try {
      const stat = fs.lstatSync(file);
      since = stat.mtimeMs;
      if (stat.isFile()) since = verifiedData(fs.readFileSync(file, 'utf8'))?.since ?? since;
    } catch { /* Only the file time is usable for a legacy or damaged claim. */ }
    return { held: true, since };
  }
}
