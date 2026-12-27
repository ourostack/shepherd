// `shepherd watch --every <s>`: the resident mode the launch agent runs. Each pass runs every duty in turn (the health
// watch, then the quota balancer's tick, with apply, then the sidebar tidy, then the retire duty: hand-off retirement and the
// size watch, then the wake runners, the stuck resume, the repository trust and the GitHub inbox, each once its config enables it). Passes never overlap, and a duty
// that throws is logged while the next one still runs.
import { deps } from './sessions.mjs';
import { healthDeps, pass } from './health-watch.mjs';
import { historyHold, holdText } from './history-hold.mjs';
import { config as quotaConfig, listen as listenQuota, tick as quotaTick } from './quota.mjs';
import { sidebarConfig, tidy as sidebarTidy, unsupportedLine } from './sidebar.mjs';
import { actionLine, retireDeps, watchRetire } from './retire.mjs';
import { rows as sessionRows } from './rows.mjs';
import { runDueWakes, wakesConfig } from './wakes.mjs';
import { resumeStuck, stuckResumeConfig } from './stuck-resume.mjs';
import { trustAll, trustConfig } from './trust.mjs';
import { inboxConfig, pollInboxes } from './inbox.mjs';
import { morning as signinMorning, routeHousesitter, signinConfig, undeliveredMorning } from './signin.mjs';
import { listenPrompts } from './prompts.mjs';
import { approveStalePlans } from './plan-backstop.mjs';
import { sample as sampleResponsiveness } from './responsiveness.mjs';
import { heldExchange, startReadServer } from './serve.mjs';
import { recoverModels } from './model-fallback.mjs';
import { hasCatchUp, releaseDue } from './catch-up.mjs';
import { appReady } from './socket.mjs';

// Runs the duties every everyMs until stop() is true. The clock and the sleep are injected, so a test can run it on a fake one.
// A duty that runs past its limit (`maxMs` on the duty, else DUTY_MAX_MS) is logged and left running in the background, and the pass moves
// on, so one stuck duty cannot hold up the wake runners behind it. The next pass skips it until it settles, so it never overlaps itself.
export const DUTY_MAX_MS = 3 * 60000;
export async function runResident({ everyMs, duties, now = () => Date.now(), sleep, stop = () => false, log = () => {}, dutyMaxMs = DUTY_MAX_MS }) {
  const running = new Set();
  const timeboxed = (duty) => new Promise((resolve) => {
    const limit = duty.maxMs ?? dutyMaxMs;
    const timer = setTimeout(() => { log(`shepherd: ${duty.name} still running after ${Math.round(limit / 1000)}s; the pass moves on`); resolve(); }, limit);
    running.add(duty.name);
    Promise.resolve().then(() => duty.run()).catch((e) => log(`shepherd: ${duty.name} failed: ${e.message}`)).finally(() => { running.delete(duty.name); clearTimeout(timer); resolve(); });
  });
  while (!stop()) {
    const started = now();
    for (const duty of duties) if (!running.has(duty.name)) await timeboxed(duty);
    if (stop()) return;
    await sleep(Math.max(0, everyMs - (now() - started)));
  }
}

// A log that writes a line for each kind of trouble at most once every everyMs, and says how many it held back since, so a
// duty that fails or skips on every pass shows in the watch's log without flooding it.
export const TROUBLE_LOG_MS = 30 * 60000;
export function rateLimited(log, { everyMs = TROUBLE_LOG_MS, now = () => Date.now() } = {}) {
  const last = new Map();
  return (key, line) => {
    const t = now();
    const seen = last.get(key);
    if (seen && t - seen.at < everyMs) { seen.held += 1; return; }
    log(seen?.held ? `${line} (and ${seen.held} more like it since ${new Date(seen.at).toISOString()})` : line);
    last.set(key, { at: t, held: 0 });
  };
}

// The duties of one pass, in order. The responsiveness reading goes second, so a slow pass shows in its own numbers. The prompt tracker's connection starts on the first pass. The balancer's listener starts on the first pass that finds the balancer enabled. The
// sidebar tidy runs at most every everyMinutes (sidebar.json), and only when that config is enabled. The size watch asks
// oversized sessions to hand off and hands off the ones nobody can ask; a pass it skips (the app not serving) and a step that
// fails each log a line, at most once every TROUBLE_LOG_MS per kind. The wake runners and the stuck
// resume are off until wakes.json and stuck-resume.json say so; a runner's own cadence is checked on each pass.
export function watchDuties({ copilotHome, quiet = false, readHistory = false, historyChoices, say = () => {}, log = () => {}, makeDeps = deps, listen = listenQuota, now = () => Date.now() } = {}) {
  const health = healthDeps({ copilotHome });
  const sizeTrouble = rateLimited(log, { now });
  const warn = rateLimited(log, { now });
  let quota = null;
  let listener = null;
  let prompts = null;
  let lastTidy = -Infinity;
  const wakeDue = new Map();
  let reads = null;
  return [
    {
      // Holds one app connection and answers sessions, session and messages for the CLI over a local socket.
      name: 'read server',
      run: async () => {
        if (reads) return;
        reads = true;
        try { reads = await startReadServer(deps({ copilotHome }), { catchUp: true, canResume: () => stuckResumeConfig().enabled }); } catch (e) { reads = null; log(`shepherd: read server: ${e.message}`); }
      },
    },
    {
      name: 'automation catch-up',
      run: async () => {
        const d = makeDeps({ copilotHome });
        if (!hasCatchUp(d) || !await appReady(d)) return;
        const result = releaseDue(d);
        if (result.reason) log(`automation catch-up: ${result.reason}`);
        if (result.workspaceRestored && !quiet) say(`startup: restored ${result.restored} saved workspace preference(s)`);
        if (result.released && !quiet) say(`automation catch-up: released ${result.released} due schedule(s)`);
      },
    },
    { name: 'health watch', history: true, run: () => pass({}, health, (line) => { if (!quiet) say(line); }) },
    // Holds one observer connection open, so the questions and plans the app announces are heard for answer and plan.
    { name: 'responsiveness', run: () => sampleResponsiveness(deps({ copilotHome })) },
    { name: 'prompt tracker', run: () => { prompts ??= listenPrompts(deps({ copilotHome })); } },
    {
      name: 'plan backstop',
      history: true,
      run: async () => {
        const approved = await approveStalePlans(deps({ copilotHome }));
        if (!quiet && approved.length) say(`plan backstop: ${approved.length} plan(s) nobody answered approved for autopilot`);
      },
    },
    {
      name: 'quota balancer',
      history: true,
      run: async () => {
        const cfg = quotaConfig();
        if (!cfg.enabled) return;
        quota ??= makeDeps({ copilotHome });
        listener ??= listen(quota, { log });
        const r = await quotaTick(quota, { apply: true, cfg });
        const moved = r.done?.moved?.length ?? 0;
        const resumed = r.done?.resumed?.length ?? 0;
        if (!quiet && (moved || resumed)) say(`quota balancer: ${moved} project(s) moved, ${resumed} session(s) messaged`);
      },
    },
    {
      name: 'sidebar tidy',
      run: async () => {
        const cfg = sidebarConfig();
        if (!cfg.enabled) return;
        const t = now();
        if (t - lastTidy < cfg.everyMinutes * 60000) return;
        lastTidy = t;
        const r = await sidebarTidy(makeDeps({ copilotHome }), { homes: cfg.homes, apply: true });
        const changed = r.done.filter((d) => d.ok).length;
        if (!quiet && changed) say(`sidebar tidy: ${changed} project(s) changed`);
        for (const d of r.done.filter((x) => !x.ok)) log(`shepherd: sidebar tidy: ${d.name || d.id} was not changed: ${d.error}`);
        if (r.unsupported?.fresh) log(`shepherd: ${unsupportedLine(r.unsupported, t)}`);
      },
    },
    {
      name: 'size watch',
      history: true,
      run: async () => {
        const d = retireDeps({ copilotHome });
        if (!await appReady(d)) {
          sizeTrouble('not ready', "shepherd: size watch: skipped: the app's socket did not answer, so over-cap sessions were not checked");
          return;
        }
        const r = await watchRetire(d, { apply: true, autoHandoff: true });
        for (const err of r.errors) sizeTrouble(`error ${err.split(':')[0]}`, `shepherd: size watch: ${err}`);
        for (const e of r.size) {
          if (!e.done && e.error) sizeTrouble(`${e.what} ${e.id}`, `shepherd: size watch: ${actionLine(e)}`);
          else if (e.done && e.what !== 'flag' && !quiet) say(`size watch: ${actionLine(e)}`);
        }
      },
    },
    {
      name: 'model fallback',
      run: async () => {
        const d = makeDeps({ copilotHome });
        const exchange = heldExchange(d.copilotHome);
        try { await recoverModels({ ...d, exchange }, log, quiet); } finally { exchange.close(); }
      },
    },
    {
      name: 'wake runners',
      history: true,
      maxMs: 12 * 60000,
      run: async () => {
        const cfg = wakesConfig();
        if (!cfg.enabled || !cfg.runners.length) return;
        const states = await runDueWakes(deps({ copilotHome }), cfg.runners, wakeDue);
        let delivered = 0;
        let pickups = 0;
        for (const [name, state] of Object.entries(states)) {
          delivered += state.lastDelivered ?? 0;
          pickups += state.lastPickupsDelivered ?? 0;
          if (state.lastError) log(`shepherd: wake runner ${name}: ${state.lastError}`);
        }
        if (!quiet && delivered) say(`wake runners: ${delivered} wake(s) delivered`);
        if (!quiet && pickups) say(`wake runners: ${pickups} shared pickup(s) delivered`);
      },
    },
    {
      name: 'stuck resume',
      history: true,
      run: async () => {
        if (!stuckResumeConfig().enabled) return;
        const d = deps({ copilotHome });
        const resumed = await resumeStuck(await sessionRows(d), d);
        if (!quiet && resumed) say(`stuck resume: ${resumed} session(s) resumed`);
      },
    },
    {
      name: 'trust',
      run: async () => {
        if (!trustConfig().enabled) return;
        const r = await trustAll(deps({ copilotHome }));
        if (r.skipped) log(`shepherd: trust: ${r.skipped}`);
        for (const p of r.trusted) log(`shepherd: trust: trusted ${p.name} (${p.id})`);
      },
    },
    {
      name: 'inbox',
      run: async () => {
        const cfg = inboxConfig();
        if (!cfg.enabled) return;
        const results = await pollInboxes(deps({ copilotHome }), cfg, { apply: true });
        for (const r of results) {
          if (r.error) log(`shepherd: inbox ${r.account}: ${r.error}`);
          for (const x of r.done ?? []) log(`shepherd: inbox ${r.account}: done ${x.repo} "${x.title}" [${x.reason}] ${x.why}`);
        }
        const n = results.reduce((sum, r) => sum + (r.done?.length ?? 0), 0);
        if (!quiet && n) say(`inbox: ${n} agent-caused notification(s) marked done`);
      },
    },
    {
      name: 'morning sign-ins',
      history: true,
      run: async () => {
        const d = deps({ copilotHome });
        const cfg = signinConfig();
        if (cfg.housesitter?.enabled) {
          const hs = await routeHousesitter(d, cfg);
          for (const f of hs.failed) log(`shepherd: morning sign-ins: housesitter ${f.id}: ${f.error}`);
          if (!quiet && hs.routed.length) say(`morning sign-ins: ${hs.routed.length} item(s) routed to housesitter`);
        }
        const r = await signinMorning(d, cfg);
        const overdue = r.error ? undeliveredMorning(d, cfg) : null;
        if (r.error) log(`shepherd: morning sign-ins: ${r.error}${overdue ? ` (undelivered for ${overdue.undeliveredMinutes}m; watch --status reports broken)` : ''}`);
        if (r.personal === 'sent' && r.personalError) log(`shepherd: morning sign-ins: personal items ${r.personalError}`);
        if (r.personal === 'fallback') log(`shepherd: morning sign-ins: the personal agent was unreachable (${r.personalError}), so its items went to the session`);
        if (!quiet && r.sent) say(`morning sign-ins: ${r.count} item(s) sent${r.personal === 'sent' ? ', personal ones to the personal agent' : ' as one message'}`);
      },
    },
  ].map((duty) => !duty.history || readHistory ? duty : { ...duty, run() {
    const hold = historyHold();
    if (!hold) return duty.run();
    const choice = historyChoices?.read_anyway ?? 'restart shepherd watch --every with --read-history';
    warn(holdText(hold), `${holdText(hold)}. Skipping duties that read history. List app metadata: ${historyChoices?.alternative ?? 'shepherd sessions --json'}. If authorized: ${choice}`);
  } });
}
