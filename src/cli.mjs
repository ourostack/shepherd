// The `shepherd` command table, declared with Ouro AX's kit: the words and flags each command takes, its help, its --json
// and its exit codes. Each command's `run` returns the data (what --json prints, as one line); `text` is what a person
// reads. Exit codes: 0 ok, 1 the app's data could not be read, a history could not be restored, the agent could not load,
// the app refused a sidebar change, or an agent verb was refused or failed, 2 usage.
// The library (index.mjs) never imports this file: the kit is TypeScript, which Node does not run inside node_modules.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defineCli, defineCommand } from '../lib/ouro-ui/registry/ouro/ax/ax-command.ts';
import { BASE_EXIT_CODES, defineExitCodes } from '../lib/ouro-ui/registry/ouro/ax/exit-codes.ts';
import { runCli } from '../lib/ouro-ui/registry/ouro/ax/cli.ts';
import { AxError } from '../lib/ouro-ui/registry/ouro/ax/problem.ts';
import { outcome } from '../lib/ouro-ui/registry/ouro/ax/outcome.ts';
import { ShepherdError, deliverWake, readRemoteWakes, remoteWakeLines, abruptRecoveryConfig, abruptRecoveryFile, applyAbruptRecovery, deps, inboxConfig, inboxFile, inboxStatus, inspectHostRelease, pollInboxes, renderAbruptRecovery, renderInbox, planAbruptRecovery, planWakes, quotaConfig, quotaRead, quotaStatus, quotaTick, readPickups, readWakeDecisions, readWakeStates, rows, restoreHistory, runWakeRunners, runnerDeps, sidebarConfig, sidebarFile, sidebarTidy, renderSidebar, snapshot, stateDir, stuckPlan, stuckResumeConfig, stuckResumeFile, trustAll, trustConfig, trustFile, untrusted, verifyHostReleaseReceipt, wakeStatusLines, wakesConfig, wakesFile } from './index.mjs';
import { render as renderResponsiveness, status as responsivenessStatus } from './responsiveness.mjs';
import { clearAutomationSupersession, renderRetire, retireDeps, supersedeCurrentAutomation, watchRetire } from './retire.mjs';
import { coordinatorPreview, renderCoordinatorPreview, validCoordinatorId } from './retire-preview.mjs';
import { healthDeps, pass, renderWatch, watchStatus } from './health-watch.mjs';
import * as signin from './signin.mjs';
import { install, installCli, renderCliInstall } from './install.mjs';
import { blockCloud, clearCloud, cloudBlocks, cloudStatus, describeBlock, notifySpent, place, placementStatus, renderPlace, renderPlacementStatus, renderReport, report, validOwner } from './place.mjs';
import { FOLLOW_UP } from './cloud-followup.mjs';
import { renderQuota, renderReadings } from './quota.mjs';
import { remoteStatus } from './remote-wakes.mjs';
import { previewClaimLines } from './wakes.mjs';
import { renderSpend, spend } from './spend.mjs';
import { runResident, watchDuties } from './resident.mjs';
import { agentCommands } from './agent-cli.mjs';
import { session as readSession } from './operate.mjs';
import { WAIT_FLAGS, isWait, parseDuration, formatDuration, waitFor, waitText } from '../lib/ouro-ui/registry/ouro/ax/wait.ts';

const BUG = 'gh issue create -R ourostack/shepherd --title "shepherd <command>: <what happened>" --body "<the command you ran and this error line>"';

// A library error as the kit's: the same line, `shepherd: <code>: <problem>. Fix: <fix>.`; anything else gets a way on and
// the one call that files it.
export function toAxError(e) {
  if (e instanceof AxError) return e;
  if (e instanceof ShepherdError) return new AxError({ code: e.code, exit: 1, thing: e.code, problem: e.problem, fix: e.fix });
  const problem = e instanceof Error ? e.message : String(e);
  return new AxError({ code: 'error', exit: 1, thing: 'error', problem, fix: `run shepherd status again to keep working, and if it repeats file it with the evidence: ${BUG}` });
}

const guard = async (_thing, fn) => {
  try { return await fn(); } catch (e) { throw toAxError(e); }
};

const usage = (thing, problem, fix) => new AxError({ code: 'usage', exit: 2, thing, problem, fix });
const copilotHome = (input) => input['copilot-home'] ?? path.join(os.homedir(), '.copilot');
const lines = (...parts) => parts.flat().filter((l) => l !== null && l !== undefined).join('\n');

// The text of a result that is not just the data: set where the data is made, read by the command's `text`.
const shown = new WeakMap();
const failedExit = new WeakSet();
const withText = (data, text, { fail = false } = {}) => { shown.set(data, text); if (fail) failedExit.add(data); return data; };
const textOf = (r) => shown.get(r) ?? JSON.stringify(r, null, 2);

const sub = (name, values, fallback) => ({ name: 'action', description: `${values.join(', ')}${fallback ? `; ${fallback} by default` : ''}`, required: false, values });
const takes = (verb, values, got, fix) => {
  if (got !== undefined && !values.includes(got)) throw usage(verb, `it takes ${values.join(' or ')}, not "${got}"`, fix);
};

const command = (def) => defineCommand({ ...def, run: (input, ctx) => guard(def.name, () => def.run(input, ctx)) });
const WAIT_EXIT_NAMES = { satisfied: 'ok', waiting: 'ok', 'timed-out': 'waited', gone: 'error' };
const activityKey = (s) => `${s.activity?.status ?? ''}|${s.activity?.last_activity ?? ''}`;

// Waits until the session's state or last activity changes: one call instead of a polling loop.
async function waitOnSession(d, input) {
  const timeoutMs = input.timeout === undefined ? 60_000 : parseDuration(input.timeout);
  if (timeoutMs === null) throw usage('watch', `--timeout takes a duration such as 90s or 5m, not "${input.timeout}"`, `shepherd watch ${input.id} --timeout 90s`);
  const first = await readSession(d, input.id);
  const ref = { kind: 'session', id: first.id, name: first.name };
  const resume = (cursor) => ({ command: `shepherd watch ${first.id} --timeout ${formatDuration(timeoutMs)}${cursor ? ` --cursor ${JSON.stringify(cursor)}` : ''}`, why: 'wait again from where this wait ended' });
  return waitFor({
    for: `${first.name} to change`, target: ref, cursor: input.cursor ?? null, timeoutMs, intervalMs: 2000, resume,
    async read(cursor) {
      const s = await readSession(d, first.id);
      const now = activityKey(s);
      const at = s.activity?.last_activity ?? new Date().toISOString();
      const fresh = { state: 'live', asOf: new Date().toISOString() };
      if (cursor === null || cursor === now) return { events: [], cursor: now, fresh };
      return { events: [{ cursor: now, type: 'session-changed', at, by: first.name, target: ref, summary: `${s.activity?.status ?? 'unknown'}${s.activity?.why ? ` (${s.activity.why})` : ''}` }], cursor: now, fresh };
    },
    next: () => [{ command: `shepherd session ${first.id}`, why: 'read what it is doing now' }],
  });
}

const read = { effect: 'private', readOnly: true };

export const COMMANDS = [
  command({
    name: 'status', summary: 'each local session: short id, title, busy or idle and why, history size', ...read,
    output: '{ sessions: [{ id, title, mode, state, why, history_mb }] }',
    exit: () => 'ok',
    text: (r, input) => (r.sessions.length ? r.sessions.map((s) => `${s.id.slice(0, 8)}  ${s.title || '(untitled)'}  ${s.state} (${s.why})  ${s.history_mb.toFixed(1)} MB`).join('\n') : `no local sessions in ${copilotHome(input)}`),
    async run(input) {
      const d = deps({ copilotHome: copilotHome(input) });
      return { sessions: (await snapshot(d)).map((s) => ({ id: s.id, title: s.title, mode: s.mode, state: s.state, why: s.why, history_mb: Math.round((d.historySize(s.id) / 1048576) * 10) / 10 })) };
    },
  }),
  command({
    name: 'restore-history', summary: 'put back an archived session\'s compressed history', effect: 'private',
    args: [{ name: 'id', description: 'the session id', required: true }],
    output: '{ id, ok, restored, why }',
    exit: (r) => (r.ok ? 'ok' : 'error'),
    text: (r, input) => `${r.restored ? 'restored' : 'nothing to restore for'} ${input.id}${r.why ? `: ${r.why}` : ''}`,
    async run(input, ctx) {
      const r = await restoreHistory(deps({ copilotHome: copilotHome(input) }), input.id);
      if (!r.ok && !ctx.json) throw new AxError({ code: 'restore-failed', exit: 1, thing: 'restore-history', problem: r.why, fix: 'check the session id against shepherd status, then run shepherd restore-history <id> again' });
      return r;
    },
  }),
  command({
    name: 'watch', summary: 'the health watch over the resumed sessions: one pass, or --every to stay resident; --status shows it; with a session, waits until that session does something', effect: 'private',
    args: [{ name: 'id', source: 'sessions', description: 'a session to wait on: its whole id, or the first 8 or more characters; it ends when the session\'s activity or state changes, or at --timeout' }],
    flags: {
      ...WAIT_FLAGS,
      quiet: { type: 'boolean', description: 'print nothing unless something needs saying' },
      status: { type: 'boolean', description: 'what the health watch is following: healthy, waiting, asked again, broken; sessions still stopped after their resume messages, or too big to resume, each with why and the fix; latest Copilot RSS including WebKit on macOS' },
      every: { type: 'number', min: 1, placeholder: '<seconds>', description: 'stay resident: follow health, move sessions off retired models (model_fallback in create.json), check cloud bills every 30 minutes (billing in place.json), and run other configured duties' },
    },
    output: 'with a session: a wait (wait/1); --status: { watch, last_pass, counts, signin?, models?, appMemory?, sidebar?, stuck? }; a pass: { action, counts }',
    exit: () => 'ok',
    text: (r, input) => (r === null ? '' : isWait(r) ? waitText(r) : r.watch !== undefined ? renderWatch(r) : !input.quiet && r.action === 'none' ? 'health watch: nothing to follow yet' : ''),
    async run(input) {
      const home = copilotHome(input);
      if (input.id !== undefined) {
        if (input.every !== undefined || input.status) throw usage('watch', 'a session to wait on cannot be combined with --every or --status', 'shepherd watch <id> --timeout 90s');
        return waitOnSession(deps({ copilotHome: home }), input);
      }
      if (input.every !== undefined && input.status) throw usage('watch', '--every and --status cannot be used together', 'shepherd watch --status');
      if (input.status) {
        return watchStatus(stateDir());
      }
      if (input.every !== undefined) {
        if (!Number.isInteger(input.every)) throw usage('watch', '--every takes whole seconds, 1 or more', 'shepherd watch --every 60');
        const log = (line) => process.stderr.write(`${line}\n`);
        const say = (line) => process.stdout.write(`${line}\n`);
        await runResident({ everyMs: input.every * 1000, duties: watchDuties({ copilotHome: home, quiet: input.quiet === true, say, log }), sleep: (ms) => new Promise((r) => setTimeout(r, ms)), log });
        return null;
      }
      const r = await pass({}, healthDeps({ copilotHome: home }), (line) => { if (!input.quiet) process.stdout.write(`${line}\n`); });
      return { action: r.action, counts: r.counts ?? null };
    },
  }),
  command({
    name: 'quota', summary: 'each account\'s premium-request quota; plan: what a tick would do now; status: the last tick', ...read,
    args: [sub('quota', ['read', 'plan', 'status'], 'status')],
    output: 'read: the readings; plan: the tick it would run; status: the last tick, or null',
    exit: () => 'ok',
    text: (r, input) => (input.action === 'read' ? renderReadings(r) : r === null ? 'no quota tick has run yet' : renderQuota(r)),
    async run(input) {
      takes('quota', ['read', 'plan', 'status'], input.action, 'shepherd quota status');
      const id = input.action ?? 'status';
      if (id === 'status') return quotaStatus() ?? null;
      const cfg = quotaConfig();
      const d = deps({ copilotHome: copilotHome(input) });
      return id === 'read' ? quotaRead(d, cfg) : quotaTick(d, { apply: false, cfg });
    },
  }),
  command({
    name: 'spend', summary: 'which model each coordinator\'s lanes ran on over the last days and today: turns, premium weight, cheap versus Opus-class share, lanes with no explicit model', ...read,
    flags: { days: { type: 'number', min: 1, placeholder: '<days>', description: 'the window (default 7)' } },
    output: '{ window, lanes, coordinators: [{ name, lanes, week, today, flagged, noModel }], flagged, noModel, sessions }',
    exit: () => 'ok',
    text: (r) => renderSpend(r),
    async run(input) {
      return spend(deps({ copilotHome: copilotHome(input) }), { days: input.days });
    },
  }),
  command({
    name: 'sidebar', summary: 'which projects the sidebar shows (a home, or a session); plan changes nothing; apply needs sidebar.json to say "enabled": true', effect: 'private',
    args: [sub('sidebar', ['plan', 'apply'], 'plan')],
    output: '{ …the tidy, enabled }',
    exit: (r) => (r.done.some((d) => !d.ok) ? 'error' : 'ok'),
    text: (r) => textOf(r),
    async run(input) {
      takes('sidebar', ['plan', 'apply'], input.action, 'shepherd sidebar plan');
      const apply = input.action === 'apply';
      const file = sidebarFile();
      const cfg = sidebarConfig(file);
      if (apply && !cfg.enabled) throw new ShepherdError({ code: 'sidebar-off', problem: `the sidebar tidy is off: ${file} does not say "enabled": true`, fix: `set "enabled": true and "homes" in ${file}, then run shepherd sidebar apply` });
      const out = await sidebarTidy(deps({ copilotHome: copilotHome(input) }), { homes: cfg.homes, apply });
      return withText({ ...out, enabled: cfg.enabled }, renderSidebar(out, { enabled: cfg.enabled, file }));
    },
  }),
  command({
    name: 'retire', summary: 'hand-off retirement and the size watch: plan changes nothing; apply archives handed-off and finished sessions; supersede and clear-supersede manage automation hand-offs', effect: 'private',
    args: [
      sub('retire', ['plan', 'apply', 'supersede', 'clear-supersede'], 'plan'),
      { name: 'id', description: 'supersede and clear-supersede: predecessor session id', required: false },
    ],
    flags: {
      coordinator: { type: 'string', placeholder: '<session-uuid>', description: 'plan only: preview one coordinator’s direct children idle over 72 hours; never sends or archives' },
      to: { type: 'string', placeholder: '<id>', description: 'supersede: live successor session id that took over or retired the automation' },
      why: { type: 'string', placeholder: '<reason>', description: 'supersede: how the ongoing automation moved or retired' },
    },
    output: 'plan/apply: retirement and size actions, errors. Plan also reports one decision per unarchived workspace, counts by reason for all and those older than three days, chats separately, and alias evidence in report. plan --coordinator: { preview } with digest, counts, heldChildren (sessionId and one reason per direct hold), unknown activity, first-message holds by ID and cause (handoffUnverified, counts.handoffUnverifiedByCause), dependent IDs (handoffDependents), and separate workspace diagnostics. supersede: { predecessor, successor, why, at }; clear-supersede: { predecessor, cleared }',
    exit: (r) => (r.errors?.length ? 'error' : 'ok'),
    text: (r) => shown.get(r) ?? renderRetire(r),
    async run(input) {
      takes('retire', ['plan', 'apply', 'supersede', 'clear-supersede'], input.action, 'shepherd retire plan');
      const action = input.action ?? 'plan';
      if (input.coordinator !== undefined) {
        if (input.action !== 'plan' || input.id !== undefined || input.to !== undefined || input.why !== undefined || !validCoordinatorId(input.coordinator)) {
          throw usage('retire', '--coordinator needs an explicit plan and one full coordinator session UUID', 'shepherd retire plan --coordinator <session-uuid>');
        }
        const preview = await coordinatorPreview(deps({ copilotHome: copilotHome(input) }), input.coordinator);
        return withText({ preview }, renderCoordinatorPreview(preview));
      }
      if (action === 'supersede') {
        if (!input.id) throw usage('retire', 'supersede needs a predecessor session id', 'shepherd retire supersede <predecessor-id> --to <successor-id> --why "<how the automation moved or retired>"');
        if (!input.to) throw usage('retire', 'supersede needs --to <successor-id>', `shepherd retire supersede ${input.id} --to <successor-id> --why "<how the automation moved or retired>"`);
        if (!input.why?.trim()) throw usage('retire', 'supersede needs --why "<reason>"', `shepherd retire supersede ${input.id} --to ${input.to} --why "<how the automation moved or retired>"`);
        if (input.id.trim().toLowerCase() === input.to.trim().toLowerCase()) throw usage('retire', 'predecessor and successor must be different sessions', 'shepherd retire supersede <predecessor-id> --to <successor-id> --why "<how the automation moved or retired>"');
        const rec = await supersedeCurrentAutomation(deps({ copilotHome: copilotHome(input) }), { predecessor: input.id, successor: input.to, why: input.why });
        return withText(rec, `recorded automation supersession for ${rec.predecessor.slice(0, 8)} -> ${rec.successor.slice(0, 8)}: ${rec.why}`);
      }
      if (action === 'clear-supersede') {
        if (!input.id) throw usage('retire', 'clear-supersede needs a predecessor session id', 'shepherd retire clear-supersede <predecessor-id>');
        if (input.to !== undefined || input.why !== undefined) throw usage('retire', 'clear-supersede does not take --to or --why', `shepherd retire clear-supersede ${input.id}`);
        const res = clearAutomationSupersession(deps({ copilotHome: copilotHome(input) }), input.id);
        return withText(res, res.cleared ? `cleared automation supersession for ${res.predecessor.slice(0, 8)}` : `no automation supersession was recorded for ${res.predecessor.slice(0, 8)}`);
      }
      if (input.id !== undefined || input.to !== undefined || input.why !== undefined) {
        throw usage('retire', `${action} does not take a session id, --to or --why`, `shepherd retire ${action}`);
      }
      return watchRetire(retireDeps({ copilotHome: copilotHome(input) }), { apply: action === 'apply', retire: true });
    },
  }),
  command({
    name: 'wakes', summary: 'status shows local placement health, each runner’s last run, deliveries, open wakes, decisions and status lines; poll runs each command now and sends only when wakes.json says "enabled": true. When off, it previews quiet claims and can consume a one-time offer', effect: 'private',
    args: [sub('wakes', ['status', 'poll'], 'status')],
    output: '{ enabled, file, runners: [{ name, state }], decisions, remote: [held remote wakes], retirements?: [legacy schedules without delivery credit] }; status adds placement: { mini: { open, why }, laptop?: { alive, eligible, why, ageMin? } }. Failed Desk issue polls include lastErrorCode (poll-timeout or poll-failed), lastErrorAt and lastErrorAgeSeconds in state. Status --json includes full offer manifests, which may contain private data. Poll while off: { enabled, file, plans }. With deliveryBlocked: true, the runner’s error prevents delivery of all previewed wakes. Each wake can include claims [{ number, seenAt, quietSeconds, hasHandoff, url }] and an invalidClaims count. Quiet time measures the age of the status comment at observation. It never authorizes release.',
    exit: () => 'ok',
    text: (r) => textOf(r),
    async run(input, ctx) {
      takes('wakes', ['status', 'poll'], input.action, 'shepherd wakes status');
      const id = input.action ?? 'status';
      const file = wakesFile();
      const cfg = wakesConfig(file);
      const d = deps({ copilotHome: copilotHome(input) });
      const now = d.now();
      if (id === 'poll' && !cfg.enabled) {
        const plans = await planWakes(cfg.runners);
        const targetOf = (w) => {
          const base = w.role ? `role:${w.role}` : w.session ?? 'no session';
          const cut = w.cutover?.to ?? w.cutovers?.at(-1)?.to;
          return cut ? `${base} -> cutover ${cut.slice(0, 8)}` : base;
        };
        const preview = (p) => lines(
          p.error ? `wake runner ${p.name}: ${p.deliveryBlocked ? 'delivery blocked: ' : ''}${p.error}` : null,
          p.error ? p.status : [],
          !p.deliveryBlocked && (!p.error || p.wakes.length) ? `wake runner ${p.name}: would send ${p.wakes.length} wake(s)` : null,
          p.pickups?.map((x) => `wake runner ${p.name}: would start a worker for ${x.repo ?? 'an unnamed repository'}#${x.number ?? '?'}`),
          p.wakes.map((w) => lines(`  ${targetOf(w)}: ${w.message.slice(0, 80)}`, previewClaimLines(w))),
        );
        const note = plans.some((p) => p.wakes.some((w) => w.claims)) ? 'A quiet status comment does not mean the worker stopped or that you can release the claim.' : null;
        return withText({ enabled: false, file, plans }, lines(`wakes are off (${file} does not say "enabled": true): nothing was sent`, plans.map(preview), note));
      }
      const placement = id === 'status' ? await placementStatus(d) : undefined;
      const states = id === 'poll' ? await runWakeRunners(d.state, cfg.runners, runnerDeps(d, now)) : readWakeStates(d.state);
      const asOf = d.now();
      const runners = cfg.runners.map(({ name }) => {
        const state = states[name] ?? null;
        const failedAt = Date.parse(state?.lastErrorAt);
        if (!Number.isFinite(failedAt)) return { name, state };
        return { name, state: { ...state, lastErrorAgeSeconds: Math.max(0, Math.floor((asOf - failedAt) / 1000)) } };
      });
      const decisions = readWakeDecisions(d.state, { limit: 20 });
      const pickups = readPickups(d.state);
      const retirements = [];
      const records = readRemoteWakes(d.state, now, retirements);
      const remote = remoteStatus(records, id === 'status' && ctx.json);
      const retired = retirements.map(({ name, occurrence, phase, retry }) => phase === 'unreadable'
        ? `schedule occurrence ${occurrence}: unreadable retirement record; do not resend or acknowledge it`
        : `schedule ${name} occurrence ${occurrence}: landing recorded without verified receipt or delivery credit; ${phase === 'retired' ? 'retired' : `finish with ${retry}`}`);
      return withText({ enabled: cfg.enabled, file, runners, decisions, remote, placement, ...(pickups.length ? { pickups } : {}), ...(retirements.length ? { retirements } : {}) }, lines(
        !cfg.enabled ? `wakes are off: ${file} does not say "enabled": true` : null,
        !cfg.runners.length ? `no wake runners in ${file}` : null,
        placement && renderPlacementStatus(placement),
        wakeStatusLines(cfg.runners, states, asOf, decisions, pickups), remoteWakeLines(records, now), retired,
      ));
    },
  }),
  command({
    name: 'stuck', summary: 'sessions whose loop stopped, and what a stuck resume would do; the watch resumes them only when stuck-resume.json says "enabled": true', ...read,
    args: [sub('stuck', ['plan'], 'plan')],
    output: '{ enabled, file, sessions }',
    exit: () => 'ok',
    text: (r) => textOf(r),
    async run(input) {
      takes('stuck', ['plan'], input.action, 'shepherd stuck plan');
      const file = stuckResumeFile();
      const enabled = stuckResumeConfig(file).enabled;
      const d = deps({ copilotHome: copilotHome(input) });
      const sessions = stuckPlan(await rows(d), d);
      return withText({ enabled, file, sessions }, lines(!enabled ? `stuck resume is off: ${file} does not say "enabled": true` : null, !sessions.length ? 'no stuck sessions' : null, sessions.map((s) => `${s.resume ? 'would resume' : s.needs_somebody ? 'needs you' : 'would leave'}  ${s.id.slice(0, 8)}  ${s.name}  (${s.why})${s.fix ? `\n  fix: ${s.fix}` : ''}`)));
    },
  }),
  command({
    name: 'recover', summary: 'host-verified abrupt-loss release receipts, verification and armed recovery', effect: 'private',
    args: [sub('recover', ['plan', 'apply', 'release', 'verify'], 'plan')],
    flags: {
      session: { type: 'string', placeholder: '<id>', description: 'predecessor session id' },
      scope: { type: 'string', placeholder: '<name>', description: 'armed recovery scope name' },
      kind: { type: 'enum', values: ['abrupt', 'planned'], description: 'receipt kind (abrupt by default)' },
      pid: { type: 'number', min: 1, placeholder: '<pid>', description: 'recorded writer OS process id' },
      'started-at': { type: 'string', placeholder: '<iso>', description: 'recorded writer OS start time (ISO-8601 UTC or ps lstart)' },
      pgid: { type: 'number', min: 1, placeholder: '<pgid>', description: 'recorded writer OS process group id' },
      host: { type: 'string', placeholder: '<host>', description: 'writer host (local by default)' },
      remote: { type: 'boolean', description: 'mark writer as remote (fails closed as unknown)' },
      'exit-signal': { type: 'string', placeholder: '<signal>', description: 'recorded abnormal termination signal (such as SIGKILL)' },
      'exit-code': { type: 'number', placeholder: '<n>', description: 'recorded process exit code' },
      card: { type: 'string', placeholder: '<track/task>', description: 'bound card id (<track>/<task>)' },
      'lease-token': { type: 'string', placeholder: '<sha40>', description: 'bound 40-hex commit SHA lease token' },
      schedule: { type: 'string', placeholder: '<name>', description: 'optional armed schedule name' },
      checkpoint: { type: 'string', placeholder: '<path>', description: 'durable checkpoint file path' },
      effects: { type: 'string', placeholder: '<path>', description: 'external effects reconciliation JSON file path' },
      'authority-repo': { type: 'string', placeholder: '<dir>', description: 'Desk bare/local Git lease authority repo containing refs/leases/<sha256(card)>' },
      'selected-worker': { type: 'string', placeholder: '<id>', description: 'expected Desk-selected live worker session id (verified against claim.owner)' },
      authority: { type: 'string', placeholder: '<path>', description: 'rejected as proof for write-resumption; pass --authority-repo instead' },
      'authority-mode': { type: 'enum', values: ['write-resumption', 'read-only-candidate'], description: 'write-resumption (default, requires --authority-repo) or read-only-candidate' },
      receipt: { type: 'string', placeholder: '<path>', description: 'receipt JSON path (output for release; input for verify, plan or apply)' },
      'public-key': { type: 'string', placeholder: '<path>', description: 'verify: Ed25519 public.pem path (default <state>/recovery-identity/public.pem)' },
      state: { type: 'string', placeholder: '<dir>', description: 'Shepherd state folder for recovery identity, receipts and budget' },
      config: { type: 'string', placeholder: '<path>', description: 'armed recovery config file (recovery.json by default)' },
      input: { type: 'string', stdin: true, placeholder: '<json>', description: 'one JSON object with recovery inputs; flags override it' },
    },
    output: 'release: signed HostReleaseReceipt + receiptPath; verify: { ok, valid, code, receipt }; plan/apply: structured recovery decision receipt',
    exit: (r) => (failedExit.has(r) ? 'error' : 'ok'),
    text: (r) => textOf(r),
    async run(input, ctx) {
      takes('recover', ['plan', 'apply', 'release', 'verify'], input.action, 'shepherd recover plan');
      const id = input.action ?? 'plan';
      let payload = {};
      if (input.input !== undefined) {
        try { payload = JSON.parse(input.input); } catch { throw usage('recover', '--input needs one valid JSON object', 'shepherd recover --help'); }
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw usage('recover', '--input needs one JSON object', 'shepherd recover --help');
      }
      const effectiveState = input.state ?? payload.stateDir ?? payload.state ?? stateDir();
      const d = deps({ copilotHome: copilotHome(input), state: effectiveState });

      if (id === 'verify') {
        const receiptArg = input.receipt ?? payload.receiptPath ?? payload.receipt;
        if (!receiptArg) throw usage('recover', 'verify needs --receipt <path>', 'shepherd recover verify --receipt <path> --state <dir> --json');
        let publicKeyPem = payload.publicKeyPem;
        if (input['public-key']) {
          try { publicKeyPem = fs.readFileSync(path.resolve(input['public-key']), 'utf8'); } catch (error) {
            const failRes = { ok: false, valid: false, code: 'receipt-untrusted', error: `public key ${input['public-key']} could not be read (${error.message})` };
            if (!ctx.json) throw new AxError({ code: failRes.code, exit: 1, thing: 'recover', problem: failRes.error, fix: 'pass a readable Ed25519 public.pem with --public-key or --state <dir>' });
            return withText(failRes, renderAbruptRecovery(failRes), { fail: true });
          }
        }
        const res = verifyHostReleaseReceipt(receiptArg, {
          stateDir: effectiveState,
          ...(publicKeyPem !== undefined ? { publicKeyPem } : {}),
          ...(input.kind !== undefined || payload.kind !== undefined ? { expectedKind: input.kind ?? payload.kind } : {}),
          ...(input.session !== undefined || payload.sessionId !== undefined || payload.session !== undefined ? { expectedSessionId: input.session ?? payload.sessionId ?? payload.session } : {}),
          ...(input.host !== undefined || payload.host !== undefined ? { expectedHost: input.host ?? payload.host } : {}),
          ...(input.pid !== undefined || payload.pid !== undefined ? { expectedPid: input.pid ?? payload.pid } : {}),
          ...(input['started-at'] !== undefined || payload.processStartedAt !== undefined ? { expectedProcessStartedAt: input['started-at'] ?? payload.processStartedAt } : {}),
          ...(input.card !== undefined || payload.card !== undefined ? { expectedCard: input.card ?? payload.card } : {}),
          ...(input['lease-token'] !== undefined || payload.leaseToken !== undefined ? { expectedLeaseToken: input['lease-token'] ?? payload.leaseToken } : {}),
          ...(input.schedule !== undefined || payload.schedule !== undefined ? { expectedSchedule: input.schedule ?? payload.schedule } : {}),
        });
        if (!res.ok && !ctx.json) throw new AxError({ code: res.code, exit: 1, thing: 'recover', problem: res.error, fix: 'run shepherd recover release to issue a fresh signed receipt, or verify the bound card, lease token, session and host' });
        return withText(res, renderAbruptRecovery(res), { fail: !res.ok });
      }

      const mergedWriter = {
        ...(payload.writer && typeof payload.writer === 'object' ? payload.writer : {}),
        ...(input.pid !== undefined ? { pid: input.pid } : {}),
        ...(input['started-at'] !== undefined ? { processStartedAt: input['started-at'] } : {}),
        ...(input.pgid !== undefined ? { processGroup: input.pgid } : {}),
        ...(input.host !== undefined ? { host: input.host } : {}),
        ...(input.remote === true ? { remote: true } : {}),
        ...(input['exit-signal'] !== undefined ? { exitSignal: input['exit-signal'] } : {}),
        ...(input['exit-code'] !== undefined ? { exitCode: input['exit-code'] } : {}),
      };

      if (id === 'release') {
        const sessionId = input.session ?? payload.sessionId ?? payload.session;
        if (!sessionId) throw usage('recover', 'release needs --session <id>', 'shepherd recover release --session <id> --pid <pid> --started-at <iso> --json');
        const res = await inspectHostRelease(d, {
          ...payload,
          sessionId,
          kind: input.kind ?? payload.kind ?? 'abrupt',
          writer: mergedWriter,
          ...(input.remote === true ? { remote: true } : {}),
          ...(input.host !== undefined ? { host: input.host } : {}),
          ...(input.card !== undefined ? { card: input.card } : {}),
          ...(input['lease-token'] !== undefined ? { leaseToken: input['lease-token'] } : {}),
          ...(input.schedule !== undefined ? { schedule: input.schedule } : {}),
          ...(input.receipt !== undefined ? { receiptPath: input.receipt } : {}),
          stateDir: effectiveState,
          persist: true,
        });
        return withText(res, renderAbruptRecovery(res));
      }

      const cfgFile = input.config ?? abruptRecoveryFile();
      const cfg = abruptRecoveryConfig(cfgFile);
      const hasTarget = Boolean(input.session || input.scope || input.input !== undefined || input.receipt || input['authority-repo']);
      if (!hasTarget) {
        if (id === 'apply') throw usage('recover', 'apply needs --session <id>, --scope <name> or --authority-repo <dir>', 'shepherd recover plan --scope <name> --authority-repo <dir> --card <track/task> --json');
        const summary = { enabled: cfg.enabled, file: cfgFile, scopes: Object.keys(cfg.scopes), results: [] };
        return withText(summary, !cfg.enabled
          ? `abrupt recovery is off: ${cfgFile} does not say "enabled": true`
          : `armed scopes in ${cfgFile}: ${Object.keys(cfg.scopes).join(', ') || 'none'}; pass --scope <name> --authority-repo <dir> --card <track/task>`);
      }

      let publicKeyPem = payload.publicKeyPem;
      if (input['public-key']) {
        try { publicKeyPem = fs.readFileSync(path.resolve(input['public-key']), 'utf8'); } catch (error) {
          const why = `public key ${input['public-key']} could not be read (${error.message})`;
          const failRes = { ok: false, admitted: false, applied: false, decision: 'held', code: 'receipt-untrusted', why, hostRelease: 'unknown', loss: 'unknown' };
          if (!ctx.json) throw new AxError({ code: failRes.code, exit: 1, thing: 'recover', problem: why, fix: 'pass a readable Ed25519 public.pem with --public-key or --state <dir>' });
          return withText(failRes, renderAbruptRecovery(failRes), { fail: true });
        }
      }
      const opts = {
        ...payload,
        config: payload.config ?? cfg,
        stateDir: effectiveState,
        ...(input.session !== undefined ? { sessionId: input.session } : {}),
        ...(input.scope !== undefined ? { scopeName: input.scope } : {}),
        ...(input.kind !== undefined ? { kind: input.kind } : {}),
        ...(Object.keys(mergedWriter).length ? { writer: mergedWriter } : {}),
        ...(input.remote === true ? { remote: true } : {}),
        ...(input.host !== undefined ? { host: input.host } : {}),
        ...(input.card !== undefined ? { card: input.card } : {}),
        ...(input['lease-token'] !== undefined ? { leaseToken: input['lease-token'] } : {}),
        ...(input.schedule !== undefined ? { schedule: input.schedule } : {}),
        ...(input.checkpoint !== undefined ? { checkpoint: input.checkpoint } : {}),
        ...(input.effects !== undefined ? { effects: input.effects } : {}),
        ...(input['authority-repo'] !== undefined ? { authorityRepo: input['authority-repo'] } : {}),
        ...(input['selected-worker'] !== undefined ? { selectedWorkerId: input['selected-worker'] } : {}),
        ...(input.authority !== undefined ? { authority: input.authority } : {}),
        ...(input['authority-mode'] !== undefined ? { authorityMode: input['authority-mode'] } : {}),
        ...(input.receipt !== undefined ? { receipt: input.receipt } : {}),
        ...(publicKeyPem !== undefined ? { publicKeyPem } : {}),
      };
      const res = id === 'apply' ? await applyAbruptRecovery(d, opts) : await planAbruptRecovery(d, opts);
      if (id === 'apply' && !res.ok && !ctx.json) {
        throw new AxError({ code: res.code || 'recovery-held', exit: 1, thing: 'recover', problem: res.why || res.error || 'abrupt recovery was held', fix: 'inspect the hold with shepherd recover plan --json and resolve every gate before retrying' });
      }
      return withText(res, renderAbruptRecovery(res), { fail: id === 'apply' && !res.ok });
    },
  }),
  command({
    name: 'responsiveness', summary: 'is the Mac still answering: load, memory pressure, swap-ins, git and app answer times at p95, and app listings (the p95 of completed ones; each timed-out one a miss; any unavailable one not known) over the last day against the targets (app reply under 2 s, a completed session listing under 30 s, git under 1 s, pressure below critical, swap-ins under 1,000 pages a second); latest Copilot RSS including WebKit for context only; read takes a reading first', effect: 'private',
    args: [sub('responsiveness', ['status', 'read'], 'status')],
    output: '{ samples, targets, appP95Ms, listP95Ms, listsLate, lists: { completed, timedOut, unavailable, sampled }, gitP95Ms, loadP95, pressureP95, swapInsP95PerSec, swapP95Pct, ok, misses, unknowns, reading, appMemory?: { at, rssKiB, webKitKiB, estimatedKiB, unmatchedKiB } | null }',
    exit: () => 'ok',
    text: (r) => renderResponsiveness(r),
    async run(input) {
      takes('responsiveness', ['status', 'read'], input.action, 'shepherd responsiveness status');
      return responsivenessStatus(deps({ copilotHome: copilotHome(input) }), input.action === 'read');
    },
  }),
  command({
    name: 'trust', summary: 'the local repository projects the app has not trusted (plan changes nothing); apply trusts them; the watch does it when trust.json says "enabled": true', effect: 'private',
    args: [sub('trust', ['plan', 'apply'], 'plan')],
    output: '{ enabled, file, applied, projects, skipped }',
    exit: () => 'ok',
    text: (r) => textOf(r),
    async run(input) {
      takes('trust', ['plan', 'apply'], input.action, 'shepherd trust plan');
      const apply = input.action === 'apply';
      const file = trustFile();
      const enabled = trustConfig(file).enabled;
      const d = deps({ copilotHome: copilotHome(input) });
      const r = apply ? await trustAll(d) : { trusted: await untrusted(d), skipped: null };
      return withText({ enabled, file, applied: apply, projects: r.trusted, skipped: r.skipped }, lines(!enabled ? `auto-trust is off: ${file} does not say "enabled": true` : null, r.skipped, !r.trusted.length ? 'every local repository project is trusted' : null, r.trusted.map((p) => `${apply ? 'trusted' : 'would trust'}  ${p.name}  (${p.id})`)));
    },
  }),
  command({
    name: 'inbox', summary: 'the owner\'s GitHub notifications (each configured account) that agents caused: plan shows what would be marked done; poll marks them done now (only when inbox.json says "enabled": true); status shows the counts', effect: 'private',
    args: [sub('inbox', ['status', 'plan', 'poll'], 'status')],
    output: 'status: { enabled, file, accounts: { <login>: { nextAt, days } } }; plan and poll: { accounts: [{ account, listed, done, kept } | { account, error }] }',
    exit: () => 'ok',
    text: (r) => textOf(r),
    async run(input) {
      takes('inbox', ['status', 'plan', 'poll'], input.action, 'shepherd inbox plan');
      const id = input.action ?? 'status';
      const d = deps({ copilotHome: copilotHome(input) });
      const file = inboxFile();
      const cfg = inboxConfig(file);
      if (id === 'status') {
        const r = { enabled: cfg.enabled, file, ...inboxStatus(d, cfg) };
        return withText(r, lines(!cfg.enabled ? `the inbox duty is off: ${file} does not say "enabled": true` : null, !cfg.accounts.length ? `no accounts in ${file}` : null, Object.entries(r.accounts).flatMap(([acct, a]) => Object.entries(a.days).map(([day, c]) => `${acct}  ${day}  ${c.markedDone} marked done  ${c.keptNow} kept for a person  ${JSON.stringify(c.byReason)}`))));
      }
      if (id === 'poll' && !cfg.enabled) throw usage('inbox', `poll is off, because ${file} does not say "enabled": true`, `set "enabled": true in ${file}, or run shepherd inbox plan`);
      const r = await pollInboxes(d, cfg, { apply: id === 'poll', force: true });
      return withText({ accounts: r }, renderInbox(r));
    },
  }),
  command({
    name: 'place', summary: 'where to run a lane: cloud first, otherwise the mini, then the laptop, then owner-configured hosts in order. Run from the checkout. The mini and laptop need fresh health and 20 GiB free. In place.json, hosts: [{ id, heartbeat: "<absolute file path>", start: ["program", "arg"], local?: true }] reads owner-written capacity snapshots { at: "<ISO time>", available: true|false }, at most two minutes old. The owner defines room. If none qualify, offer provision.command with --work-id when configured, otherwise wait (exit 3) with why. No command is executed and no capacity reserved. A refused cloud start closes cloud automatically. cloud-status reads blocks; cloud-blocked extends a block; cloud-open clears it (all blocks without a scope). report counts where lanes ran', effect: 'private',
    args: [sub('place', ['ask', 'report', 'cloud-status', 'cloud-blocked', 'cloud-open'], 'ask')],
    flags: {
      repo: { type: 'string', placeholder: '<owner/name>', description: 'the lane\'s repository. For cloud work, place checks the owner\'s usage if configured in place.json (billing: { owner: { includedCents, reserveCents } }). See cloud.usage and cloud.note in JSON' },
      owner: { type: 'string', placeholder: '<owner>', description: 'cloud-blocked or cloud-open: change the block for all repositories billed to this owner' },
      local: { type: 'boolean', description: 'the lane needs local tools or state, so cloud is not an answer' },
      'mini-only': { type: 'boolean', description: 'the lane needs state only the mini has: recommend the mini or wait' },
      'work-id': { type: 'string', placeholder: '<stable-work-id>', description: 'ask: reuse one ID for the same work, including concurrent requests. Optional place.json provision: { command: ["program", "ensure", "{workId}"], idempotent: true, local?: true }. {workId} must be a whole argument. The owner must ensure concurrent commands with this ID return the same machine, not create duplicates. local: true asserts access to the required local tools/state; hosts need this too with --local. Placement only prints the command; an authorized caller runs it and puts the work on the returned host' },
      minutes: { type: 'number', min: 1, placeholder: '<minutes>', description: 'cloud-blocked: how long the block lasts (60 by default)' },
      spent: { type: 'boolean', description: 'cloud-blocked: close cloud until the allowance resets (00:00 UTC on the 1st) or cloud-open. A spent block warns local coordinators with cloud workers once. Messaging a finished cloud worker can restart a paid box' },
      days: { type: 'number', min: 1, placeholder: '<days>', description: 'report: how many days back (7 by default)' },
    },
    output: 'ask: { place: "cloud"|"mini"|"laptop"|"host"|"provision"|"wait", reason?: "no-eligible-host"|"billing-unavailable" (wait, exit 3), capacityReason?: "provisioning-unconfigured"|"work-id-required"|"local-capacity-unconfigured" (configured capacity only), why, host?: "<configured ID>" (host), workId?: "<stable work ID>" (provision), provision?: { command: ["program", "arg"] } (provision; argv, never executed; owner guarantees same-ID concurrent reuse), hosts?: [{ id, local, eligible, why }] (checked configured hosts), fallback?: "laptop", repo, local, miniOnly, mini?: { open, why }, laptop: { alive, eligible, why, ageMin? }, cloud: { blocked, until?, minutesLeft?, reason?: "manual"|"refused"|"spent", why?, at?, owner?, note?, usage?: [{ owner, status: "below"|"reached", usedCents, stopCents, why? (below: usedCents is the most it can be) } | { owner, status: "unavailable" } | { owner, status: "uncertain", why }] }, start?: { route: "hub", hub, command: "<shell command>" } (laptop or fallback) | { route: "command", command: ["program", "arg"] } (host; argv, never executed) }; report: { days, lanes, cloud, mini, remote, neededLocal, couldCloud, noHistory, byCoordinator, placements }; cloud-blocked: { until, repo, owner?, reason, at?, kept?, effective? (longer covering block) }; cloud-status, cloud-open: { blocks }',
    exit: (r) => (r.place === 'wait' ? 'waited' : 'ok'),
    text: (r) => textOf(r),
    async run(input) {
      takes('place', ['ask', 'report', 'cloud-status', 'cloud-blocked', 'cloud-open'], input.action, 'shepherd place --local');
      const d = deps({ copilotHome: copilotHome(input) });
      const id = input.action ?? 'ask';
      const repo = input.repo ?? null;
      const owner = input.owner;
      if (input['work-id'] !== undefined && id !== 'ask') throw usage('place', '--work-id goes with ask', 'shepherd place ask --work-id <stable-work-id>');
      if (owner !== undefined && (!validOwner(owner) || repo !== null || !['cloud-blocked', 'cloud-open'].includes(id))) throw usage('place', 'use --owner with cloud-blocked or cloud-open, without --repo', 'shepherd place cloud-status');
      if (id === 'report') { const r = await report(d, { days: input.days }); return withText(r, renderReport(r)); }
      if (input.spent === true && id !== 'cloud-blocked') throw usage('place', '--spent goes with cloud-blocked', 'shepherd place cloud-blocked --spent');
      if (id === 'cloud-status') {
        const blocks = cloudStatus(d, repo);
        return withText({ blocks }, blocks.map(describeBlock).join('\n') || `no cloud blocks recorded${repo ? ` for ${repo}` : ''}`);
      }
      if (id === 'cloud-blocked') {
        if (input.spent === true && input.minutes !== undefined) throw usage('place', 'a spent block lasts until the compute resets, so it takes --spent or --minutes, not both', 'shepherd place cloud-blocked --spent');
        const b = blockCloud(d, { repo, owner, minutes: input.minutes, spent: input.spent === true });
        const own = `${b.kept ? 'kept the existing block: ' : ''}${describeBlock(b)}`;
        if (b.reason === 'spent' || b.effective?.reason === 'spent') b.note = [FOLLOW_UP, await notifySpent(d)].filter(Boolean).join(' ');
        return withText(b, lines(own, b.effective && `  longer block in force: ${describeBlock(b.effective)}`, b.note));
      }
      if (id === 'cloud-open') {
        const before = cloudBlocks(d).length;
        const kept = clearCloud(d, { repo, owner });
        if (owner) {
          const global = cloudStatus(d).find((b) => !b.owner && !b.repo);
          const own = before > kept.length ? `cleared the block for ${owner}'s repositories` : `${owner} has no owner block`;
          return withText({ blocks: kept }, `${own}; ${global ? describeBlock(global) : `blocks left: ${kept.length}`}`);
        }
        const still = repo ? cloudStatus(d, repo) : [];
        const own = before > kept.length ? `cleared ${repo}'s own block, but` : `${repo} has no block of its own;`;
        const remaining = still.map((b) => b.owner ? `${describeBlock(b)}; shepherd place cloud-open --owner ${b.owner} clears the owner block` : describeBlock(b));
        return withText({ blocks: kept }, still.length ? `${own} ${remaining.join('\n  ')}` : `cloud is open ${repo ? `for ${repo}` : 'for every repository'}; blocks left: ${kept.length}`);
      }
      const r = await place(d, { repo, local: input.local === true, miniOnly: input['mini-only'] === true, workId: input['work-id'] });
      return withText(r, renderPlace(r));
    },
  }),
  command({
    name: 'signin', summary: 'the morning sign-in queue: an agent flow that needs the owner to sign in or approve queues one item (queue) and keeps working; preview shows the one morning message; done marks items done; withdraw takes an ask back; status reads one. An ask needs proof that the step fails without the sign-in (--evidence-command and --evidence-output, from the last day); one that is unproven, withdrawn, incomplete or expired is dropped and never sent', effect: 'private',
    args: [sub('signin', ['queue', 'list', 'preview', 'done', 'status', 'withdraw'], 'list'), { name: 'id', description: 'done and status: the item id (done also takes "all")', required: false }],
    flags: {
      what: { type: 'string', placeholder: '<what>', description: 'queue: what the owner signs in to or approves' },
      why: { type: 'string', placeholder: '<why>', description: 'queue: what is waiting on it' },
      resume: { type: 'string', placeholder: '<command>', description: 'queue: the one command that resumes the flow once it is done' },
      tool: { type: 'string', placeholder: '<tool>', description: 'queue: the tool that asked (agent by default)' },
      key: { type: 'string', placeholder: '<key>', description: 'queue: a stable key; a repeat with the same key corrects the open item in place (same id)' },
      for: { type: 'string', placeholder: '<person>', description: 'queue: whose it is, when not the owner; that item is never in the owner\'s morning batch' },
      'evidence-command': { type: 'string', placeholder: '<command>', description: 'queue: the command you ran that fails without the sign-in (required)' },
      'evidence-output': { type: 'string', placeholder: '<output>', description: 'queue: what that command printed when it failed (required)' },
      'evidence-at': { type: 'string', placeholder: '<iso time>', description: 'queue: when you ran it, at most a day ago (now when left out)' },
      expires: { type: 'string', placeholder: '<iso time>', description: 'queue: when the ask stops being worth making; after it the item is dropped' },
      note: { type: 'string', placeholder: '<note>', description: 'withdraw: why the ask is no longer needed' },
      scope: { type: 'string', placeholder: '<work|personal>', description: 'queue: work or personal, when the words alone would be read wrong; with a personal agent in signin.json, personal items go to it and work items to the session' },
    },
    output: 'queue: { id, what, why, resume, tool, evidence, scope?, expires?, housesitter?, routed?, at, doneAt }; list: { items, dropped }; withdraw: { withdrawn }; preview: { due, session, hour, items, message, personal: { to, items, message } | null, housesitter: { as, items } | null }; done: { done }; status: { ...item, state: "open" | "done" | "dropped" }',
    exit: () => 'ok',
    text: (r) => textOf(r),
    async run(input) {
      takes('signin', ['queue', 'list', 'preview', 'done', 'status', 'withdraw'], input.action, 'shepherd signin list');
      const d = deps({ copilotHome: copilotHome(input) });
      const id = input.action ?? 'list';
      const hsTag = (i) => (signin.routedToHousesitter(i)
        ? `  [routed to housesitter at ${i.housesitter.sentAt}${i.housesitter.messageId ? ` (${i.housesitter.messageId})` : ''}]`
        : i.housesitter?.status === 'failed'
          ? `  [housesitter failed: ${i.housesitter.error}; queued for morning]`
          : '');
      const show = (i) => `${i.id}  ${i.what}: ${i.why}  (resume: ${i.resume})${i.for ? `  [for ${i.for}]` : ''}${hsTag(i)}`;
      if (id === 'queue') {
        const queued = signin.queue(d, { ...input, forWhom: input.for, evidence: { command: input['evidence-command'], output: input['evidence-output'], at: input['evidence-at'] } });
        const cfg = signin.signinConfig();
        if (cfg.housesitter?.enabled && !queued.for) {
          const hs = await signin.routeHousesitter(d, cfg, undefined, { id: queued.id });
          const current = signin.status(d, queued.id);
          const item = { ...(current && !current.dropped ? current : queued), ...(queued.merged ? { merged: true } : {}), routed: current && !current.dropped && signin.routedToHousesitter(current) ? 'housesitter' : 'morning' };
          const mid = item.housesitter?.messageId ? ` (${item.housesitter.messageId})` : '';
          if (hs.routed.length) return withText(item, queued.merged
            ? `updated open item ${item.id} and routed it to housesitter${mid}. Keep working; it resumes with: ${item.resume}`
            : `routed ${item.id} to housesitter${mid}: ${item.what}. Keep working; it resumes with: ${item.resume}`);
          if (hs.failed.length) return withText(item, queued.merged
            ? `updated open item ${item.id}, queued for the morning (housesitter failed: ${hs.failed[0].error}). Keep working; it resumes with: ${item.resume}`
            : `queued ${item.id} for the morning (housesitter failed: ${hs.failed[0].error}): ${item.what}. Keep working; it resumes with: ${item.resume}`);
          if (item.routed === 'housesitter') return withText(item, `merged into open item ${item.id} (same ${item.key ? 'key' : 'tool and what'}); already routed to housesitter${mid}. It resumes with: ${item.resume}`);
          return withText(item, queued.merged
            ? `merged into open item ${item.id} (same ${item.key ? 'key' : 'tool and what'}); nothing new queued. It resumes with: ${item.resume}`
            : `queued ${item.id} for the morning: ${item.what}. Keep working; it resumes with: ${item.resume}`);
        }
        if (queued.merged) return withText(queued, `merged into open item ${queued.id} (same ${queued.key ? 'key' : 'tool and what'}); nothing new queued. It resumes with: ${queued.resume}`);
        if (queued.for) return withText(queued, `queued ${queued.id} for ${queued.for}, not the owner: it stays out of the owner's morning batch. It resumes with: ${queued.resume}`);
        return withText(queued, `queued ${queued.id} for the morning: ${queued.what}. Keep working; it resumes with: ${queued.resume}`);
      }
      if (id === 'preview') {
        const cfg = signin.signinConfig();
        const open = signin.list(d);
        const parts = signin.split(signin.forMorning(open), cfg);
        const routed = open.filter((i) => !i.for && signin.routedToHousesitter(i));
        const message = signin.batchMessage(parts.work);
        const personal = cfg.personal ? { to: cfg.personal.card, items: parts.personal, message: signin.personalMessage(parts.personal, { owner: cfg.personal.owner, now: d.now() }) } : null;
        const housesitter = cfg.housesitter || routed.length ? { as: cfg.housesitter?.as ?? signin.DEFAULT_HOUSESITTER_AS, items: routed } : null;
        const batchText = [personal?.message && `To ${cfg.personal.name} (${personal.to}):\n${personal.message}`, message && (personal ? `To the session:\n${message}` : message)].filter(Boolean).join('\n\n');
        const routedText = routed.length ? `Routed to housesitter (${routed.length}, kept out of the morning batch):\n${routed.map(show).join('\n')}` : '';
        const text = [batchText || 'nothing is queued for the morning', routedText].filter(Boolean).join('\n\n');
        return withText({ due: signin.due(d, cfg), session: cfg.session, hour: cfg.hour, items: parts.work, message, personal, housesitter }, text);
      }
      if (id === 'done' || id === 'status' || id === 'withdraw') {
        if (!input.id) throw usage('signin', `${id} needs an item id`, `shepherd signin ${id} <id>`);
        if (id === 'status') {
          const item = signin.status(d, input.id);
          if (!item) throw usage('signin', `no item ${input.id}`, 'shepherd signin list');
          if (item.dropped) return withText({ ...item, state: 'dropped' }, item.sent || item.sentAt ? `dropped (${item.sentAt ? `sent ${item.sentAt}` : 'sent'}): ${item.reason}` : `dropped, never sent: ${item.reason}`);
          const state = item.doneAt ? 'done' : 'open';
          const text = item.doneAt ? 'done' : signin.routedToHousesitter(item)
            ? `open (routed to housesitter at ${item.housesitter.sentAt}${item.housesitter.messageId ? `, message ${item.housesitter.messageId}` : ''})`
            : item.housesitter?.status === 'failed'
              ? `open (housesitter failed: ${item.housesitter.error}; queued for the morning)`
              : 'open';
          return withText({ ...item, state }, text);
        }
        if (id === 'withdraw') {
          const w = signin.withdraw(d, input.id, input.note);
          return withText({ withdrawn: w ? [w] : [] }, w ? `withdrawn ${w.id}: it will not be sent` : 'nothing open matched');
        }
        const marked = signin.done(d, input.id);
        return withText({ done: marked }, marked.length ? marked.map((i) => `done ${show(i)}`).join('\n') : 'nothing open matched');
      }
      const items = signin.list(d);
      const gone = signin.dropped(d);
      const goneText = gone.length ? `\nDropped: ${gone.map((g) => `${g.id} (${g.sentAt ? `sent ${g.sentAt}; ` : g.sent ? 'sent; ' : 'never sent; '}${g.reason})`).join('; ')}` : '';
      return withText({ items, dropped: gone }, (items.length ? items.map(show).join('\n') : 'nothing is queued for the morning') + goneText);
    },
  }),
  command({
    name: 'install', summary: 'put shepherd on PATH (--cli) or load the watch launch agent (--dry-run)', effect: 'private',
    flags: {
      cli: { type: 'boolean', description: 'install the shepherd command onto PATH (default ~/.local/bin) without the launch agent' },
      'bin-dir': { type: 'string', placeholder: '<dir>', description: 'with --cli, where to put the shepherd command (default ~/.local/bin)' },
      'dry-run': { type: 'boolean', description: 'preview what install would write and change nothing' },
    },
    output: '--cli: { ok, dry_run, path, binDir, bin, node, on_path, path_hint, text }; launch agent: { ok, label, plist, log }',
    exit: (r) => (r.ok === false ? 'error' : 'ok'),
    text: (r) => (r.path ? renderCliInstall(r) : `installed ${r.label}: ${r.plist}; logs in ${r.log}`),
    plan: async (input) => {
      if (input['bin-dir'] !== undefined && !input.cli) throw usage('install', '--bin-dir is only used with --cli', 'shepherd install --cli --bin-dir <dir>');
      if (input.cli) {
        const r = installCli({ binDir: input['bin-dir'], dry: true });
        if (!r.ok) throw new AxError({ code: r.code || 'install-cli', exit: 1, thing: 'install', problem: r.error, fix: r.code === 'exists' ? `move or remove ${r.path}, or run shepherd install --cli --bin-dir <dir>` : 'install from a Shepherd checkout or release folder, then run shepherd install --cli' });
        return r;
      }
      return outcome({ action: 'install', state: 'planned', effect: 'private', summary: (await install({ dry: true })).text });
    },
    async run(input, ctx) {
      if (input['bin-dir'] !== undefined && !input.cli) throw usage('install', '--bin-dir is only used with --cli', 'shepherd install --cli --bin-dir <dir>');
      if (input.cli) {
        const r = installCli({ binDir: input['bin-dir'], dry: false });
        if (!r.ok) throw new AxError({ code: r.code || 'install-cli', exit: 1, thing: 'install', problem: r.error, fix: r.code === 'exists' ? `move or remove ${r.path}, or run shepherd install --cli --bin-dir <dir>` : 'install from a Shepherd checkout or release folder, then run shepherd install --cli' });
        return r;
      }
      if (ctx.json) throw usage('install', 'it loads a launch agent and has no --json', 'shepherd install, shepherd install --dry-run, or shepherd install --cli --json');
      const r = await install({ dry: false });
      if (!r.ok) throw new AxError({ code: 'launchctl', exit: 1, thing: 'install', problem: `launchctl could not load ${r.label}: ${r.error || 'no reason given'}`, fix: `check ${r.plist} and run shepherd install on macOS, or run shepherd install --cli to install only the CLI` });
      return r;
    },
  }),
  command({
    name: 'deliver-wake', summary: 'deliver one wake to a session on this Mac, again after five minutes if it never arrived, and read whether it is in the session\'s log; another Mac\'s wake runner calls it over ssh', effect: 'others',
    flags: {
      input: { type: 'string', stdin: true, placeholder: '<json>', description: 'One JSON object: session_id (full), message, delivery_mode, occurrence, wake_id, payload_digest.' },
      check: { type: 'boolean', description: 'Only read the session\'s log and the delivery journal; never send.' },
    },
    output: '{ contract, state: present|absent|uncertain|mismatch|refused, session_id, occurrence, wake_id, payload_digest, dispatched?, error? }',
    exit: (r) => (r.state === 'present' || r.state === 'absent' ? 'ok' : 'error'),
    text: (r) => `${r.state}: wake ${String(r.wake_id ?? '').slice(0, 8)} for ${String(r.session_id ?? '').slice(0, 8)}${r.error ? ` (${r.error})` : ''}`,
    plan: () => outcome({ action: 'deliver-wake', state: 'planned', effect: 'others', audience: { only: false, who: 'the session it names' }, summary: 'Would deliver the wake unless the session\'s log has it or it was sent in the last five minutes. Nothing was sent. The session it names will see it.' }),
    async run(input) {
      if (input.input === undefined) throw usage('deliver-wake', 'needs --input with the wake as one JSON object', 'shepherd deliver-wake --input - --why "<why>" with the JSON on stdin');
      let parsed;
      try { parsed = JSON.parse(input.input); } catch { throw usage('deliver-wake', '--input needs one JSON object', 'shepherd deliver-wake --input - --why "<why>" with the JSON on stdin'); }
      return deliverWake(deps({ copilotHome: copilotHome(input) }), parsed, { check: input.check === true });
    },
  }),
  command({
    name: 'version', summary: 'the installed version (also --version)', ...read,
    output: '{ version }',
    exit: () => 'ok',
    text: (r) => r.version,
    run: () => ({ version: JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version }),
  }),
  ...agentCommands({ guard, copilotHome }),
];

export const cli = defineCli({
  name: 'shepherd',
  about: ['keeps the flock: the GitHub Copilot app\'s sessions, as work.', 'The agent verbs (sessions … open) take flags, or one JSON object on stdin with --input -.'],
  waitExits: WAIT_EXIT_NAMES,
  exits: defineExitCodes([...BASE_EXIT_CODES, { code: 3, name: 'waited', short: 'waited', meaning: 'waited: nothing happened before --timeout (the output has the command that resumes), or place found no eligible host' }].map((e) => (e.name === 'error' ? { ...e, meaning: 'error: the app\'s data is unreadable, a history did not restore, the agent did not load, the app refused a sidebar change, or an agent verb was refused; the message says what to do' } : e))),
  globalFlags: { 'copilot-home': { type: 'string', placeholder: '<dir>', description: 'the Copilot app\'s data folder (default ~/.copilot)' } },
  commands: COMMANDS,
});

// --json is one line of JSON, as the callers that read the last line of stdout expect; a bare newline is an empty result.
export function oneLine(stdout, json) {
  return {
    isTTY: stdout.isTTY,
    write(s) {
      if (s === '\n') return true;
      if (json) {
        try { return stdout.write(`${JSON.stringify(JSON.parse(s))}\n`); } catch { /* not JSON: as it is */ }
      }
      return stdout.write(s);
    },
  };
}

export function main(argv, io = process) {
  return runCli(cli, argv, { stdout: oneLine(io.stdout, argv.includes('--json')), stderr: io.stderr, stdin: io.stdin });
}
