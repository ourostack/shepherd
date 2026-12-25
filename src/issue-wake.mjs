import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { drainsDir, readJson } from './store.mjs';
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
    };
  } catch { return { reason: 'issue-poll-arguments: the poll options are invalid' }; }
}

// Desk identifies the whole pending batch but prints only the first 20 titles, each on one line.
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
  if (!replaces?.startsWith('New or changed issues in ') && !message.startsWith('New or changed issues in ')) return null;
  if (wake.role) return { reason: 'issue-role: the wake names a role instead of a direct drain' };
  if (wake.name) return { reason: 'issue-schedule: the wake names a schedule' };
  if (wake.manifest) return { reason: 'issue-manifest: the wake carries a schedule manifest' };
  if (!done) return { reason: 'issue-ack-missing: the wake has no acknowledgement callback' };
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return { reason: 'issue-repo: the repository name is invalid' };
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(session)) return { reason: 'issue-session: the wake needs a full session ID' };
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
  if (id !== createHash('sha1').update(JSON.stringify([repo, events])).digest('hex').slice(0, 16)) {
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

  const original = message === issueMessage(replaces, events);
  function check(row) {
    if (!original) return 'issue-message: the prompt differs from the original issue batch';
    if (row.remote !== false) return 'issue-row-remote: the drain session is not local';
    if (row.isRunning) return 'issue-running: the drain session started running';
    if (row.state !== 'idle') return 'issue-not-idle: the drain session is no longer idle';
    if (!rowMatchesId(row, session, { exactOnly: true })) return 'issue-alias-changed: the configured ID no longer names the drain session';
    const routing = remote?.refresh?.() ?? remote;
    if (routing?.configError) return 'issue-routing-unavailable: the remote routing configuration is unreadable';
    if (routing?.config?.sessions.has(session.toLowerCase())) return 'issue-route-remote: the configured ID routes to another host';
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
    if (session !== configured) return 'issue-drain-changed: the wake does not name the configured drain';
    const states = readJson(files.state, null);
    if (!states) return 'issue-state-unavailable: the drain state is unreadable';
    const state = states[repo];
    if (!state) return 'issue-state-missing: the repository has no drain state';
    if (state.successor?.from === configured) return 'issue-successor-from: the configured drain has a successor';
    if (state.successor?.to === session) return 'issue-successor-to: the wake names a successor';
    if (state.targetGone?.candidate) return 'issue-target-gone: Desk is checking a missing drain target';
    if (JSON.stringify(state.pending) !== JSON.stringify(events)) return 'issue-pending-changed: the pending issues no longer match the wake';
    return null;
  }
  return { check };
}

// The poll keeps offering the same batch until its ack succeeds. Claim it before any queue write,
// independently of the runner snapshot, the target's interruption flag and concurrent polls.
export function reserveIssueBatch(stateDir, id, session) {
  try {
    const dir = path.join(stateDir, 'issue-wakes');
    const file = path.join(dir, id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, session, { flag: 'wx', mode: 0o600, flush: true });
    return { release: () => {
      try { fs.unlinkSync(file); } catch { /* Keep the hold if we cannot release it. */ }
    } };
  } catch (error) {
    const reason = error.code === 'EEXIST'
      ? `this issue batch was already claimed; delivery may be unknown. Check shepherd messages ${session} before sending it again`
      : `could not reserve this issue batch (${error.code ?? 'state unavailable'})`;
    return { ok: false, held: true, error: `held: ${reason}` };
  }
}
