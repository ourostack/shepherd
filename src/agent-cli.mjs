// The agent verbs of `shepherd`, as Ouro AX commands: each takes flags, or one JSON object on stdin (`--input -`), runs one
// operation from operate.mjs and returns its result. With --json the result is one line of JSON (on a refusal too, with ok
// false); without it, a short text. Keys in the JSON input are the tool arguments the operations take (session_id,
// delivery_mode, kickoff: { prompt, mode, … }); flags are their kebab-case names, and a flag wins over the input. A message to
// a session is labelled as coming from an agent; --as-user labels it as the owner's own relayed words.
import { defineCommand } from '../lib/ouro-ui/registry/ouro/ax/ax-command.ts';
import { AxError, errorLine } from '../lib/ouro-ui/registry/ouro/ax/problem.ts';
import { outcome } from '../lib/ouro-ui/registry/ouro/ax/outcome.ts';
import { deps } from './sessions.mjs';
import { LOCAL_SENDER_NOTE, SEND_GUIDANCE, SESSION_STATES, resolveListed, runOperation } from './operate.mjs';
import { rowsWithArchivedMeta } from './rows.mjs';
import { deskSchedules, scheduleWarning } from './desk-schedules.mjs';
import { readViaWatch } from './serve.mjs';
import { parseDuration } from '../lib/ouro-ui/registry/ouro/ax/wait.ts';
import { farCommand } from './far.mjs';

const ENUM = (values) => ({ kind: 'enum', values });
const TYPES = {
  state: ENUM(SESSION_STATES), count: { kind: 'int' }, session_id: { kind: 'string' }, id: { kind: 'string' }, message: { kind: 'string' },
  delivery_mode: ENUM(['immediate', 'enqueue']), name: { kind: 'string' }, project_id: { kind: 'string' }, session_kind: ENUM(['chat', 'project']), leave_schedules: { kind: 'string' },
  workspace_type: ENUM(['worktree', 'branch']), branch_name: { kind: 'string' }, answer: { kind: 'string' }, approved: { kind: 'bool' },
  selected_action: { kind: 'string' }, feedback: { kind: 'string' }, keep_worktree: { kind: 'bool' }, as_user: { kind: 'bool' }, clear: { kind: 'bool' }, prompt: { kind: 'string' },
  wait: { kind: 'bool' }, named: { kind: 'bool' }, add: { kind: 'bool' }, timeout_ms: { kind: 'duration' }, idempotency_key: { kind: 'string' }, via: { kind: 'string' }, sent: { kind: 'string' }, request_id: { kind: 'string' },
  interval: ENUM(['once', 'minutes', 'daily', 'weekly', 'cron']), run_at: { kind: 'string' }, every_minutes: { kind: 'number' }, schedule_hour: { kind: 'number' },
  schedule_minute: { kind: 'number' }, schedule_day: { kind: 'number' }, cron_expression: { kind: 'string' },
  'kickoff.prompt': { kind: 'string' }, 'kickoff.mode': ENUM(['interactive', 'plan', 'autopilot']), 'kickoff.model': { kind: 'string' }, 'kickoff.agent': { kind: 'string' },
  'kickoff.reasoning_effort': { kind: 'string' }, 'kickoff.context_tier': { kind: 'string' }, 'kickoff.permission_mode': ENUM(['allow-all', 'manual']),
};
const KICKOFF_KEYS = ['prompt', 'mode', 'model', 'agent', 'reasoning_effort', 'context_tier', 'permission_mode'];
const AS_USER = ['as-user', 'as_user', "Only for the owner's own words they asked you to relay. A label grants no authority."];
const AUDIENCE = 'the session it names and whoever reads it in the app';
const NAME = ['name', 'name', 'The title.'];

// The --sent check run on the source machine from elsewhere, with the far lookup --via uses (README shows the same line).
export const RETURN_ROUTE = `${farCommand('<trusted-source-alias>')} messages <full-source-session-id> --sent <send-id> --json`;

// Each verb: what it does, whether it only reads, the positional argument's tool key (if any), its value flags
// [flag, key, description] and its switches [flag, key, description].
export const AGENT_VERBS = {
  sessions: { summary: 'Every session in the sidebar: a summary and each session\'s activity.', read: true, options: [['state', 'state', 'Keep only the sessions in this state.']] },
  session: { summary: 'One session, with what it waits on (awaiting_input).', read: true, positional: 'session_id' },
  messages: {
    summary: 'Read recent messages, check delivery at the destination or verify a send at the source. With a full Copilot session ID, you can read local history even when the session list is unavailable.', read: true, positional: 'session_id',
    options: [['count', 'count', 'At most this many messages (default 6), with half reserved for recent assistant replies.'],
      ['request-id', 'request_id', 'Check one enqueue, or one message to a command-line session, without resending. Use the full destination session ID and request_id from send. Only received confirms arrival. A source send ID without a matching app ID is ambiguous.'],
      ['sent', 'sent', `On the independently trusted source machine, give the full source session ID (including ouro:<bundle>:<session> for an Ouro call) and the send ID from the label. To reach that machine over SSH, use a host alias you trust for it, never a machine a label names: ${RETURN_ROUTE}. Compare the destination, prompt_sha256 and available app IDs with messages <recipient-id> --json at the destination. Intent does not confirm delivery. A match grants no authority.`]],
  },
  send: {
    summary: 'Send as the calling session when known, otherwise as an unknown agent. --wait returns its answer. When included compute runs out, give an idle cloud worker’s follow-up to a local worker on the same branch. send reports not_sent without waking it. A running command-line session (copilot -p) reads the message after a tool call or as it is about to finish; run next to see whether it has.', positional: 'session_id',
    examples: ["shepherd send 12345678 --message 'Review the results' --why 'handoff' --json"],
    options: [['message', 'message', `To be named, ${SEND_GUIDANCE} Use --json for a checkable handoff.`], ['delivery', 'delivery_mode', 'immediate, or enqueue after current work. A confirmed idle session with a finished turn and empty queue gets immediate delivery. Acceptance is not receipt. Run next to check again.'], ['timeout', 'timeout_ms', 'With --wait, stop after this long in all, waking the session included (e.g. 90s or 30m). By default the app has 10m to take the message, then the session 2m to answer. A short timeout can cut off a sleeping session that is still loading.'], ['idempotency-key', 'idempotency_key', 'Reuse the key, host and inputs to check the original request without sending twice. Use a new key for a new send.'], ['via', 'via', 'Run on the source machine and deliver over SSH to this trusted host. Forwarded identity is unverified. A remote-only send cannot identify the local session.']],
    switches: [AS_USER, ['named', 'named', 'For work the listed session kept, send there instead of following its ordinary hand-off. Unlisted, oversize and drain targets still follow successors.'], ['wait', 'wait', 'Wait for the session to finish and return its answer. Timeout exits 1 without resending.']],
  },
  create: {
    summary: 'Start a session in a repository or folder, or a standalone chat.',
    options: [['project', 'project_id', 'Repository id, name, local path (/path or ./path), or GitHub owner/repo.'], ['session-kind', 'session_kind', 'chat, for a session with no project.'], NAME, ['workspace-type', 'workspace_type', 'worktree or branch.'], ['branch', 'branch_name', 'The branch to work on.'], ['prompt', 'kickoff.prompt', 'The first prompt.'], ['mode', 'kickoff.mode', 'How the session runs its first prompt (default autopilot when there is a prompt).'], ['model', 'kickoff.model', 'The model. When create.json sets require_model, pass the caller’s model or the user’s explicit choice.'], ['agent', 'kickoff.agent', 'The agent.'], ['reasoning-effort', 'kickoff.reasoning_effort', 'The reasoning effort.'], ['context-tier', 'kickoff.context_tier', 'The context window tier (for example, default or long_context).'], ['permission-mode', 'kickoff.permission_mode', 'allow-all or manual.'], ['idempotency-key', 'idempotency_key', 'Set before starting. Repeat create with the same key and inputs after a timeout. Shepherd retries an uncertain first prompt only if the session shut down without receiving it and the queue is empty. Do not send separately.']],
    switches: [['add', 'add', 'If missing, register the directory or clone owner/repo from GitHub.com. Use only with permission. Trust stays with you in the app.'], AS_USER],
  },
  answer: { summary: 'Answer a question this watch heard the session ask.', positional: 'session_id', options: [['answer', 'answer', 'The answer.']] },
  plan: {
    summary: 'Approve or reject a plan this watch heard a session offer.', positional: 'session_id', required: ['approved'],
    options: [['approved', 'approved', 'true to approve, false to reject.'], ['action', 'selected_action', 'The option to take, when the plan offers several.'], ['feedback', 'feedback', 'What to tell the session.']], switches: [AS_USER],
  },
  archive: {
    summary: 'Archive the named session. Review any Desk schedules first.', positional: 'session_id',
    options: [['leave-schedules', 'leave_schedules', 'Archive with the reviewed confirmation. Desk stays unchanged; wakes may follow a successor or fallback, or fail.']],
    switches: [['keep-worktree', 'keep_worktree', 'Archive without deleting the worktree.']],
  },
  automation: {
    summary: 'A session\'s automations (no fields), replace one, or clear it.', positional: 'session_id',
    options: [['prompt', 'prompt', 'What the automation sends.'], ['interval', 'interval', 'once, minutes, daily, weekly or cron.'], ['run-at', 'run_at', 'When a once automation runs.'], ['every-minutes', 'every_minutes', 'The gap for a minutes automation.'], ['schedule-hour', 'schedule_hour', 'The hour for a daily or weekly automation.'], ['schedule-minute', 'schedule_minute', 'The minute.'], ['schedule-day', 'schedule_day', 'The day for a weekly automation.'], ['cron-expression', 'cron_expression', 'The expression for a cron automation.'], NAME],
    switches: [['clear', 'clear', 'Remove the session\'s automation.']],
  },
  workflows: { summary: 'The app\'s workflows.', read: true },
  'run-workflow': { summary: 'Run one workflow now.', positional: 'id' },
  open: { summary: 'Show a session in the app\'s window.', read: true, positional: 'id' },
};

const isRecord = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const setPath = (obj, key, value) => {
  const [head, tail] = key.split('.');
  if (!tail) return { ...obj, [head]: value };
  return { ...obj, [head]: { ...(isRecord(obj[head]) ? obj[head] : {}), [tail]: value } };
};

// The value of a key from a flag or from the JSON input (any JSON type): { ok, value } or { ok: false, takes }.
function coerce(key, value) {
  const t = TYPES[key];
  if (t.kind === 'duration') {
    const ms = typeof value === 'number' ? value : typeof value === 'string' ? parseDuration(value) : null;
    return Number.isSafeInteger(ms) && ms > 0 && ms <= 2147483647 ? { ok: true, value: ms } : { ok: false, takes: 'a positive duration such as 90s or 2m (at most 2147483647 ms)' };
  }
  if (t.kind === 'bool') {
    if (value === true || value === 'true') return { ok: true, value: true };
    if (value === false || value === 'false') return { ok: true, value: false };
    return { ok: false, takes: 'true or false' };
  }
  if (t.kind === 'int' || t.kind === 'number') {
    const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
    if (!Number.isFinite(n)) return { ok: false, takes: 'a number' };
    if (t.kind === 'int' && (!Number.isInteger(n) || n < 1)) return { ok: false, takes: 'a whole number, 1 or more' };
    return { ok: true, value: n };
  }
  if (t.kind === 'enum') {
    if (typeof value === 'string' && t.values.includes(value)) return { ok: true, value };
    return { ok: false, takes: t.values.join('|') };
  }
  if (typeof value === 'string') return { ok: true, value };
  return { ok: false, takes: 'text' };
}

const flagSpec = (key, description) => {
  const t = TYPES[key];
  if (key === 'request_id') return { type: 'string', placeholder: '<request-id>', description };
  if (key === 'leave_schedules') return { type: 'string', placeholder: '<confirmation>', description };
  if (key === 'via' || key === 'sent') return { type: 'string', placeholder: key === 'via' ? '<ssh-host>' : '<send-id>', description };
  if (t.kind === 'enum') return { type: 'enum', values: t.values, description };
  if (t.kind === 'bool') return { type: 'enum', values: ['true', 'false'], description };
  if (t.kind === 'int') return { type: 'number', min: 1, description };
  if (t.kind === 'number') return { type: 'number', description };
  return { type: 'string', description };
};

// The tool arguments of a verb's call: the JSON input (read from stdin by the kit) first, then the positional, then the flags.
export function toolArgs(verb, input) {
  const spec = AGENT_VERBS[verb];
  const bad = (problem) => new AxError({ code: 'bad-input', exit: 2, thing: verb, problem, fix: `shepherd ${verb} --help` });
  let args = {};
  if (input.input !== undefined) {
    let parsed;
    try { parsed = JSON.parse(input.input); } catch { throw bad('--input needs one JSON object on stdin'); }
    if (!isRecord(parsed)) throw bad('--input needs one JSON object on stdin');
    // A peer that predates handoffs must not see a dispatchable message.
    if (verb === 'send' && Object.hasOwn(parsed, 'handoff')) {
      const { handoff } = parsed;
      if (Object.keys(parsed).length !== 1 || !isRecord(handoff?.request) || !Object.hasOwn(handoff, 'source')) throw bad('invalid handoff; use --via on the source machine');
      args.forwarded = handoff.source;
      parsed = handoff.request;
      const hint = handoff.unverified_replay_hint;
      if (hint !== undefined) {
        if (handoff.source !== null || !parsed.idempotency_key || parsed.as_user || typeof hint !== 'string' || !/^[a-f0-9]{64}$/.test(hint)) throw bad('invalid retry hint; use --via on the source machine');
        args.unverified_replay_hint = hint;
      }
    }
    const allowed = new Set(['kickoff', spec.positional, ...(spec.options ?? []).map(([, k]) => k), ...(spec.switches ?? []).map(([, k]) => k)].filter(Boolean));
    // A flag's own name is taken for its key (`delivery` for delivery_mode), since that is the name an agent learned from --help.
    const alias = new Map([...(spec.options ?? []), ...(spec.switches ?? [])].flatMap(([flag, k]) => (k.includes('.') ? [] : [[flag, k], [flag.replace(/-/g, '_'), k]])));
    for (const [given, value] of Object.entries(parsed)) {
      const key = allowed.has(given) ? given : alias.get(given) ?? given;
      if (key !== given && Object.hasOwn(parsed, key)) throw bad(`"${given}" and "${key}" are the same input; give one`);
      if (!allowed.has(key)) throw bad(`unknown input key "${given}" for ${verb}; it takes ${[...allowed].filter((k) => k !== 'kickoff' || verb === 'create').join(', ')}`);
      if (key !== 'kickoff') {
        const c = coerce(key, value);
        if (!c.ok) throw bad(`${key} takes ${c.takes}`);
        args[key] = c.value;
        continue;
      }
      if (!isRecord(value) || Object.keys(value).some((k) => !KICKOFF_KEYS.includes(k))) throw bad('kickoff takes an object with prompt, mode, model, agent, reasoning_effort or permission_mode');
      for (const [k, v] of Object.entries(value)) {
        const c = coerce(`kickoff.${k}`, v);
        if (!c.ok) throw bad(`kickoff.${k} takes ${c.takes}`);
        args = setPath(args, `kickoff.${k}`, c.value);
      }
    }
  }
  if (input.id !== undefined) args[spec.positional] = input.id;
  if (verb === 'archive' && input.why !== undefined) args.why = input.why;
  for (const [flag, key] of [...(spec.options ?? []), ...(spec.switches ?? [])]) {
    if (input[flag] === undefined) continue;
    const c = coerce(key, input[flag]);
    if (!c.ok) throw bad(`--${flag} takes ${c.takes}`);
    args = setPath(args, key, c.value);
  }
  if (verb === 'messages' && args.request_id !== undefined && (args.count !== undefined || args.sent !== undefined)) throw bad('--request-id checks one delivery; omit --count and --sent');
  if (verb === 'messages' && args.sent !== undefined && args.count !== undefined) throw bad('--sent checks one request; omit --count');
  if (verb === 'messages' && args.session_id?.startsWith('ouro:') && args.sent === undefined) throw bad('an Ouro source only supports checking a send; use --sent <send-id> from the label');
  return args;
}

// The text form: one line per session or message, otherwise the result as indented JSON.
export function renderText(verb, result) {
  if (verb === 'archive' && result.desk_schedules) return result.note ?? `Not archived. ${result.error}`;
  if (result.note && result.followed_from && verb === 'send') return `${result.note}\n${JSON.stringify(result, null, 2)}`;
  if (verb === 'sessions' && result.sessions) return result.sessions.map((s) => `${s.id.slice(0, 8)}  ${s.name}  ${s.activity.status} (${s.activity.why})`).join('\n') || 'no sessions';
  if (verb === 'session' && result.id) return `${result.id.slice(0, 8)}  ${result.name}  ${result.activity.status} (${result.activity.why})`;
  if (verb === 'messages' && result.messages) {
    const text = result.messages.map((m) => `${m.role}: ${m.text}`).join('\n') || 'no messages';
    return result.unlisted ? `${result.note}\n${text}` : text;
  }
  return JSON.stringify(result, null, 2);
}

const failed = (r) => r.ok === false || r.created === false;

// The kit commands of the agent verbs. `guard` turns a library error into the kit's; `copilotHome` reads the --copilot-home flag.
export function agentCommands({ guard, copilotHome }) {
  return Object.entries(AGENT_VERBS).map(([verb, spec]) => {
    const required = spec.required ?? [];
    const flags = {
      ...Object.fromEntries((spec.options ?? []).map(([flag, key, description]) => [flag, { ...flagSpec(key, description), ...(required.includes(key) ? { required: true, unless: 'input' } : {}) }])),
      ...Object.fromEntries((spec.switches ?? []).map(([flag, , description]) => [flag, { type: 'boolean', description }])),
      input: { type: 'string', stdin: true, placeholder: '<json>', description: 'One JSON object instead of flags: the tool arguments, such as session_id, as its keys; "-" reads it from stdin. A flag wins over it.' },
    };
    return defineCommand({
      name: verb,
      summary: spec.summary,
      examples: spec.examples,
      effect: spec.read ? 'private' : 'others',
      args: spec.positional ? [{ name: 'id', source: spec.positional === 'session_id' ? 'sessions' : spec.summary.startsWith('Run') ? 'workflows' : 'sessions', description: spec.positional === 'session_id' || verb === 'open' ? 'The session: its whole Copilot session id or project-session id, or the first 8 or more characters of it.' : 'The id, as shepherd lists it.' }] : [],
      flags,
      output: verb === 'messages' ? '{ session_id, messages: [{ role, text, request_id?, message_id?, prompt_sha256? }], unlisted?, note?, … }; unlisted: true means the app did not return its session list, so Shepherd did not check for a successor and session state is unknown. Retry the same read later. --request-id: { ok, receipt_state: received|queued|not_observed|ambiguous|unavailable, sent_at?, checked_at?, ahead?, history_activity?, receipt_note?, error? }; --sent: { ok, evidence: recorded_intent|recorded_send|unverifiable, requested_session_id?, to?, followed_from?, via?, prompt_sha256?, delivery_state?, reply_state?, error? }'
        : verb === 'send' ? '{ ok, session_id, requested_session_id?, resolved_session_id?, followed_from?, note?, status, delivery_state, effective_delivery_mode?, receipt_state?, sent_at?, checked_at?, ahead?, history_activity?, receipt_note?, sender?, sender_note?, via?, request_id?, message_id?, prompt_sha256?, reply?, next?, error? }'
        : verb === 'archive' ? '{ ok, session_id, code?, error?, note?, desk_schedules?: [{ name, session, source, unnamed?, routing?, effective_session? }], unchecked?, successor_id?, leave_schedules? }'
        : '{ ok, … } as the operation answers; { ok: false, code, error } with the reason when the app refused or did not answer',
      exit: (r) => (failed(r) ? 'error' : 'ok'),
      text: (r) => renderText(verb, r),
      plan: async (input) => {
        const args = verb === 'send' || verb === 'archive' ? toolArgs(verb, input) : null;
        const id = args?.session_id ?? input.id;
        let summary;
        if (verb === 'archive' && id) {
          const config = deskSchedules();
          if (config.entries.length || config.problems.length || args.leave_schedules !== undefined) {
            const d = deps({ copilotHome: copilotHome(input) });
            const roster = await guard(verb, () => rowsWithArchivedMeta(d));
            const { row } = await guard(verb, () => resolveListed(d, id, roster, false));
            const warning = await scheduleWarning(d, row, [...roster.live, ...roster.archived], { config, keepWorktree: args.keep_worktree === true, leaveSchedules: args.leave_schedules });
            if (warning) summary = `Nothing was archived. ${warning.error}`;
          }
        }
        return outcome({
          action: verb,
          state: 'planned',
          effect: 'others',
          audience: { only: false, who: AUDIENCE },
          summary: summary ?? `Would run shepherd ${verb}${id ? ` on ${id}` : ''}${args?.via ? ` via SSH to ${args.via}` : ''}: ${spec.summary}${verb === 'create' && toolArgs(verb, input).add ? ' If missing, register the directory or clone the repository from GitHub.com.' : ''} Nothing was sent. ${AUDIENCE[0].toUpperCase()}${AUDIENCE.slice(1)} will see it.`,
        });
      },
      async run(input, ctx) {
        const args = toolArgs(verb, input);
        if (verb === 'create' && args.add && !input.why?.trim()) {
          throw new AxError({ code: 'needs-why', exit: 2, thing: verb, problem: '--add needs a nonblank --why', fix: 'use --why to say who asked to register or clone this repository' });
        }
        // Checked here, since the id may come in --input instead.
        if (spec.positional && args[spec.positional] === undefined) {
          const source = spec.positional === 'session_id' ? 'sessions' : 'workflows';
          throw new AxError({ code: 'missing-arg', exit: 2, thing: verb, problem: `needs <id> (or --input with ${spec.positional})`, fix: `shepherd ${source}, then shepherd ${verb} <id>` });
        }
        // A create naming nothing (no project, name or prompt) would make an empty chat nobody asked for, so it is refused first.
        if (verb === 'create' && !args.project_id && !args.name && !args.kickoff?.prompt && args.session_kind === undefined) {
          throw new AxError({ code: 'missing-arg', exit: 2, thing: verb, problem: 'needs --project, --name or --prompt (an empty chat is never made by default)', fix: 'shepherd sessions shows project_id; or pass --session-kind chat --name <name> for a standalone chat' });
        }
        try {
          const home = copilotHome(input);
          // An older resident would ignore the lookup and return unrelated conversation text.
          if (verb === 'messages' && (args.sent !== undefined || args.request_id !== undefined)) return await guard(verb, () => runOperation(verb, args, deps({ copilotHome: home })));
          // A resident watch answers the reads over its one held app connection; without one, the read opens its own.
          const result = await guard(verb, async () => (await readViaWatch(home, verb, args)) ?? runOperation(verb, args, { ...deps({ copilotHome: home }), notice: (text) => process.stderr.write(`shepherd: ${text}\n`) }));
          if (verb === 'archive' && result.code === 'desk-schedules' && ctx?.json) process.stderr.write(`shepherd: ${result.code}: ${result.error}\n`);
          // A JSON filter can drop sender_note. Text callers need to see the warning only once.
          if (verb === 'send' && args.via === undefined && result.sender_note === LOCAL_SENDER_NOTE) {
            const { sender_note, ...delivery } = result;
            process.stderr.write(`shepherd: ${sender_note}\n`);
            if (!ctx?.json) return delivery;
          }
          return result;
        } catch (e) {
          // A caller reads `{ ok: false, code, error }` from the last line of stdout; the error line still goes to stderr.
          if (ctx?.json && e instanceof AxError && e.exit === 1) {
            process.stderr.write(`${errorLine('shepherd', e.shape)}\n`);
            return { ok: false, code: e.shape.code, error: e.message.slice(e.shape.thing.length + 2) };
          }
          throw e;
        }
      },
    });
  });
}
