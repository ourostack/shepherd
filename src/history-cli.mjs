import { toArgv } from '../lib/ouro-ui/registry/ouro/ax/ax-command.ts';
import { outcome } from '../lib/ouro-ui/registry/ouro/ax/outcome.ts';
import { AxError, shellWord } from '../lib/ouro-ui/registry/ouro/ax/problem.ts';
import { AGENT_VERBS, toolArgs } from './agent-cli.mjs';
import { checkDelivery } from './delivery.mjs';
import { ShepherdError } from './error.mjs';
import { farCommand } from './far.mjs';
import { historyHold, holdText } from './history-hold.mjs';
import { directTarget, findSession, metadataItem } from './operate.mjs';
import { metadataRows } from './rows.mjs';
import { SERVED_VERBS } from './serve.mjs';
import { deps, localRows } from './sessions.mjs';

// Decide before the resident, local fallback, sender lookup or any side effect.
const readers = {
  status: 'Activity and history size omitted.',
  sessions: 'Activity, pending questions, approvals and inferred coordinators omitted.',
  session: 'Activity, pending questions, approvals and handoffs omitted.',
  messages: 'Messages omitted. No handoff or arrival was checked.',
  send: 'Nothing sent by this call. Sender, activity, arrival and reply checks omitted.',
  answer: 'Question check omitted. Nothing answered.',
  plan: 'Plan check omitted. No decision or feedback sent.',
  open: 'Handoff check omitted. No session opened.',
  automation: 'Handoff check omitted. Automations were neither read nor changed.',
  archive: 'Activity and handoff checks omitted. Nothing archived.',
  create: 'The first message can restore saved history. No session created.',
  watch: 'Activity checks and watch actions omitted.',
  'restore-history': 'Nothing restored.',
  quota: 'Session activity and quota plan omitted.',
  spend: 'Model and turn counts omitted.',
  place: 'Lane history report omitted.',
  retire: 'Handoff and activity checks omitted. Nothing retired or changed.',
  wakes: 'Wake routing and receipt checks omitted. No runners started.',
  'deliver-wake': 'Receipt check omitted. No wake sent.',
  stuck: 'Activity and resume plan omitted.',
  recover: 'Stop and recovery checks omitted. No recovery action taken.',
};

function readsHistory(verb, input, args) {
  switch (verb) {
    case 'create': return Boolean(args.kickoff?.prompt);
    case 'watch': return !input.status;
    case 'quota': return input.action === 'plan';
    case 'place': return input.action === 'report' || ((input.action ?? 'ask') === 'ask' && !input.local && !input['mini-only']);
    case 'wakes': return input.action === 'poll';
    case 'retire': return input.action !== 'clear-supersede';
    case 'recover': return input.action !== 'verify';
    default: return true;
  }
}

// Keep stdin off stdout. A literal <word> is data here, not AX's help placeholder.
function commandLine(words) {
  return words.map((word) => /^(?:#|<)|!/.test(word) ? `'${word.replaceAll("'", "'\\''")}'` : shellWord(word)).join(' ');
}

function alternatives(cli, cmd, input, json, direct = false) {
  const home = input['copilot-home'];
  const alternative = commandLine(['shepherd', 'sessions', ...(home === undefined ? [] : [`--copilot-home=${home}`]), '--json']);
  const again = (overrides) => {
    const fields = { ...input, ...overrides };
    if (input.input !== undefined) fields.input = '-';
    const { argv } = toArgv(cli, cmd, fields);
    // AX omits false switches. Here an explicit false can override true in the same stdin object.
    for (const [name, spec] of Object.entries(cmd.flags)) {
      if (spec.type === 'boolean' && fields[name] === false && input[name] === false) argv.push(`--${name}=false`);
    }
    const words = ['shepherd'];
    for (const word of argv) {
      const last = words.at(-1);
      if (word.startsWith('--') && last.startsWith('--') && fields[last.slice(2)] === word) words[words.length - 1] += `=${word}`;
      else words.push(word);
    }
    return commandLine([...words, ...(json ? ['--json'] : [])]);
  };
  return {
    alternative,
    ...(direct && { send_without_history: again({ wait: false, timeout: undefined, 'without-history': true }) }),
    read_anyway: again({ 'read-history': true }),
    ...(input.input !== undefined && { stdin: 'Supply the same JSON on stdin.' }),
  };
}

async function completeListing(d) {
  const { live, facts } = await metadataRows(d);
  if (!facts?.drain?.folders) throw new ShepherdError({ code: 'sidebar-incomplete',
    problem: 'the app returned an incomplete or invalid session list', fix: 'retry shepherd sessions --json when the sidebar is available' });
  return live;
}

async function withoutHistory(verb, args, d) {
  if (verb === 'status') {
    const rows = await localRows(d);
    return { ok: true, sessions: rows.map(({ id, title, mode, running }) => ({ id, title, mode, running: running == null ? null : Boolean(running) })) };
  }
  if (verb === 'sessions' || verb === 'session') {
    const live = await completeListing(d);
    if (verb === 'session') return { ok: true, ...metadataItem(findSession(live, args.session_id)) };
    const summary = { total: live.length };
    if (live.every((r) => r.isRunning !== null)) summary.running = live.filter((r) => r.isRunning).length;
    if (args.state) return { ok: false, summary, error: `Cannot apply --state ${args.state} without activity. Filtered list omitted.` };
    return { ok: true, summary, sessions: live.map(metadataItem) };
  }
  if (verb !== 'messages') return { ok: false };
  const { session_id, request_id, sent } = args;
  if (request_id !== undefined) return checkDelivery(d, session_id, request_id, { queueOnly: true });
  if (sent !== undefined) {
    const live = await completeListing(d);
    const row = live.find((r) => r.id === session_id);
    return { ok: false, session_id, send_id: sent, evidence: 'unverifiable', ...(row && metadataItem(row)),
      note: `${row ? 'The app lists this session.' : 'The app did not list this exact ID.'} Send intent and delivery are unverified. Do not resend.` };
  }
  return { ok: false, session_id, coverage: 'omitted' };
}

function heldText(result) {
  const { history_hold: h } = result;
  const rows = result.sessions ?? (result.id ? [result] : []);
  const lines = rows.map((s) => {
    const running = s.is_running ?? s.running;
    return `${s.id.slice(0, 8)}  ${s.name ?? s.title ?? '(untitled)'}  ${running == null ? 'running flag unknown' : running ? 'running' : 'not running'}${s.branch ? `  ${s.branch}` : ''}`;
  });
  if (!lines.length && result.sessions) lines.push('no sessions');
  if (result.receipt_state) lines.push([result.delivery_state, result.receipt_state, result.ahead !== undefined && `${result.ahead} ahead`].filter(Boolean).join(', '));
  return [...lines, result.receipt_note, result.note, result.error, holdText(h), h.omitted,
    `See which sessions the app marks as running: ${h.alternative}`,
    h.send_without_history && `Send directly without agent attribution, a new handoff check or a reply wait. Arrival won't be checked: ${h.send_without_history}`,
    `If authorized to read history${result.via ? ' on both hosts' : ''}: ${h.read_anyway}`, h.stdin].filter(Boolean).join('\n');
}

export function withHistoryChoice(command, getCli) {
  const verb = command.name;
  if (!Object.hasOwn(readers, verb)) return command;
  const cmd = {
    ...command,
    flags: {
      ...command.flags,
      ...(verb === 'send' && { 'without-history': { type: 'boolean', description: 'Send directly to a running local session by full ID. No new handoff lookup, agent attribution, arrival check or reply wait.' } }),
      'read-history': { type: 'boolean', description: `Read saved session history for this invocation${verb === 'send' ? ' (both hosts with --via)' : ''} even when a history hold is marked. Use only if authorized.` },
    },
    output: `${command.output} When hold.json omits permission to read: history_hold { what, reason, who, link?, omitted, alternative, read_anyway }; ok: false if the requested operation did not run.`,
    exit: (r, input) => r?.history_hold && !r.place ? (r.ok ? 'ok' : 'error') : command.exit(r, input),
    text: (r, input) => {
      if (!r?.history_hold) return command.text(r, input);
      return r.place ? `${command.text(r, input)}\n${heldText(r)}` : heldText(r);
    },
    async run(input, ctx) {
      if (input['read-history'] && input['without-history']) throw new AxError({ code: 'usage', exit: 2, thing: verb, problem: 'conflicting history choices', fix: 'choose either --read-history or --without-history' });
      if (verb === 'watch' && input.every !== undefined) {
        return command.run(input, { ...ctx, historyChoices: alternatives(getCli(), cmd, input, ctx.json) });
      }
      let hold = input['read-history'] || input['without-history'] ? null : historyHold();
      let data;
      if (!hold) {
        const result = await command.run(input, ctx);
        if (verb === 'send' && result.remote_history_hold) {
          const { remote_history_hold, ...delivery } = result;
          hold = remote_history_hold;
          data = delivery;
        } else if (SERVED_VERBS.includes(verb) && result?.history_hold) {
          hold = result.history_hold;
        } else return result;
      }
      const args = Object.hasOwn(AGENT_VERBS, verb) ? toolArgs(verb, input) : {};
      if (!readsHistory(verb, input, args)) return command.run(input, ctx);
      if (verb === 'place' && input.action !== 'report') {
        const placement = await command.run(input, ctx);
        placement.history_hold = { ...hold, omitted: 'Recent cloud starts omitted.', ...alternatives(getCli(), cmd, input, ctx.json) };
        return placement;
      }
      if (verb === 'deliver-wake') {
        const wake = await command.run(input, { ...ctx, holdReason: holdText(hold) });
        return { ...wake, ok: false, history_hold: { ...hold, omitted: readers[verb], ...alternatives(getCli(), cmd, input, ctx.json) } };
      }
      const d = deps({ copilotHome: input['copilot-home'] });
      let direct = false;
      const remote = data?.via;
      try {
        if (verb === 'send' && !remote) {
          data = { ok: false, status: 'failed', session_id: args.session_id, delivery_state: 'not_sent', error: 'No message sent by this call.' };
          if (args.via) data.via = args.via;
          if (args.via === undefined && args.forwarded === undefined && !(input.input !== undefined && args.wait)) {
            direct = Boolean(await directTarget(d, args.session_id));
          }
        } else data ??= await withoutHistory(verb, args, d);
      } catch (err) {
        if (!(err instanceof ShepherdError)) throw err;
        data = { ...data, ok: false, code: err.code, error: err.message };
      }
      const choices = alternatives(getCli(), cmd, input, ctx.json, direct);
      if (remote) choices.alternative = `${farCommand(remote)} sessions --json`;
      const omitted = verb === 'sessions' && args.state ? `${readers.sessions} The --state filter needs history.`
        : remote ? `Nothing sent. ${remote} omitted history checks.`
        : verb === 'messages' && args.sent !== undefined ? 'Source history omitted. The app listing cannot verify a send.'
        : verb === 'messages' && args.request_id !== undefined ? 'Destination history omitted. The queue cannot confirm arrival.'
        : readers[verb];
      return { ...data, history_hold: { ...hold, omitted, ...choices } };
    },
  };
  // An archive preview checks schedules through the same history-backed roster as the action.
  if (verb === 'archive') cmd.plan = (input, ctx) => {
    const hold = !input['read-history'] && historyHold();
    if (!hold) return command.plan(input, ctx);
    const history_hold = { ...hold, omitted: 'Schedule and handoff checks omitted. Nothing archived.',
      ...alternatives(getCli(), cmd, { ...input, 'dry-run': true }, ctx.json) };
    return { ...outcome({ action: verb, effect: command.effect, state: 'planned', audience: { only: false, who: 'the session and anyone who reads it in the app' },
      summary: heldText({ history_hold }) }), history_hold };
  };
  return cmd;
}
