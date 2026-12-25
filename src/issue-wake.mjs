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

// Only the issue poll's explicit primary may use the interruption exception. A scheduled hand-off, role
// resolution or a redirect to a different session needs the ordinary stop checks.
export function issueWakeCheck(runner, wake, remote) {
  const { id, repo, session, events, done, replaces, message } = wake;
  if (wake.role || wake.name || wake.manifest || !done || !/^[\w.-]+\/[\w.-]+$/.test(repo) ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(session) || typeof id !== 'string' || !id ||
      !Array.isArray(events) || !events.length || !events.every((e) => Number.isSafeInteger(e?.number) && e.number > 0) ||
      replaces !== `New or changed issues in ${repo}:` || !message.startsWith(`${replaces} #${events[0].number} `)) return null;
  const [node, script, ...args] = done;
  const files = pollFiles(runner.command, script);
  if (!files || path.basename(node) !== 'node' || !isDeepStrictEqual(args, [
    'ack', '--repo', repo, '--wake', id, `--session=${session}`, '--config', files.config, '--state', files.state,
  ])) return null;

  return (row) => {
    if (!row || row.remote !== false || row.state !== 'idle' || row.isRunning || !rowMatchesId(row, session, { exactOnly: true })) return false;
    const routing = remote?.refresh?.() ?? remote;
    if (routing?.configError || [session, row.id].some((id) => routing?.config?.sessions.has(id.toLowerCase()))) return false;
    const drains = readJson(files.config, null)?.drains;
    if (!Array.isArray(drains)) return false;
    const matches = drains.filter((drain) => drain?.repo === repo);
    if (matches.length !== 1 || typeof matches[0].session !== 'string') return false;
    const configured = matches[0].session.trim();
    const state = readJson(files.state, null)?.[repo];
    const target = state?.successor?.from === configured ? state.successor.to : configured;
    return session === target && !state?.targetGone?.candidate && isDeepStrictEqual(state?.pending, events);
  };
}
