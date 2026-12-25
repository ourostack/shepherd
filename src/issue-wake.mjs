import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { drainsDir, readJson } from './store.mjs';
import { rowMatchesId } from './rows.mjs';

// Desk's launcher runs drains.js from a release or the plugin cache. A direct poll and its ack use the same script.
// Only the configured poll may choose files to read, never the callback printed by a runner.
function pollFiles([node, script, ...args], ackScript) {
  const dir = drainsDir();
  if (!script || path.basename(node) !== 'node' || !ackScript?.endsWith('/mcp/scripts/drains.js') || !path.isAbsolute(ackScript)) return null;
  if (path.resolve(script) !== path.resolve(dir, 'run.mjs') && path.resolve(script) !== ackScript) return null;
  try {
    const { values, positionals } = parseArgs({
      args, allowPositionals: true,
      options: { config: { type: 'string' }, state: { type: 'string' }, json: { type: 'boolean' } },
    });
    if (positionals.length !== 1 || positionals[0] !== 'poll') return null;
    return {
      config: path.resolve(values.config || path.join(dir, 'config.json')),
      state: path.resolve(values.state || path.join(dir, 'state.json')),
    };
  } catch { return null; }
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

// The batch survives a hand-off even when Desk appends its unconfirmed-delivery warning.
// Only the original, unchanged prompt to the configured primary may lift an interruption.
export function issueWakeCheck(runner, wake, remote) {
  const { id, repo, session, events, done, replaces, message } = wake;
  if (wake.role || wake.name || wake.manifest || !done || !/^[\w.-]+\/[\w.-]+$/.test(repo) ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(session) || typeof id !== 'string' || !id ||
      !Array.isArray(events) || !events.length || !events.every((e) => Number.isSafeInteger(e?.number) && e.number > 0 && typeof e.title === 'string') ||
      replaces !== `New or changed issues in ${repo}:` ||
      id !== createHash('sha1').update(JSON.stringify([repo, events])).digest('hex').slice(0, 16)) return null;
  const [node, script, ...args] = done;
  const files = pollFiles(runner.command, script);
  if (!files || path.basename(node) !== 'node' || !isDeepStrictEqual(args, [
    'ack', '--repo', repo, '--wake', id, `--session=${session}`, '--config', files.config, '--state', files.state,
  ])) return null;

  const original = message === issueMessage(replaces, events);
  return (row) => {
    if (!original || !row || row.remote !== false || row.state !== 'idle' || row.isRunning || !rowMatchesId(row, session, { exactOnly: true })) return false;
    const routing = remote?.refresh?.() ?? remote;
    if (routing?.configError || [session, row.id].some((id) => routing?.config?.sessions.has(id.toLowerCase()))) return false;
    const drains = readJson(files.config, null)?.drains;
    if (!Array.isArray(drains)) return false;
    const matches = drains.filter((drain) => drain?.repo === repo);
    if (matches.length !== 1 || typeof matches[0].session !== 'string') return false;
    const configured = matches[0].session.trim();
    const state = readJson(files.state, null)?.[repo];
    return session === configured && state?.successor?.from !== configured && state?.successor?.to !== session &&
      !state?.targetGone?.candidate && JSON.stringify(state?.pending) === JSON.stringify(events);
  };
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
