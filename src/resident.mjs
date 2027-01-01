// `shepherd watch --every <s>`: the resident mode the launch agent runs. Each pass runs every duty in turn (the health
// watch, then the quota balancer's tick, with apply, then the sidebar tidy, then the retire duty: hand-off retirement and the
// size watch, then the wake runners, the stuck resume, the repository trust and the GitHub inbox, each once its config enables it). Passes never overlap, and a duty
// that throws is logged while the next one still runs.
import { deps } from './sessions.mjs';
import { healthDeps, pass } from './health-watch.mjs';
import { config as quotaConfig, listen as listenQuota, tick as quotaTick } from './quota.mjs';
import { sidebarConfig, tidy as sidebarTidy, unsupportedLine } from './sidebar.mjs';
import { actionLine, retireDeps, watchRetire } from './retire.mjs';
import { fromSavedList, rows as sessionRows } from './rows.mjs';
import { runDueWakes, wakesConfig } from './wakes.mjs';
import { resumeStuck, stuckPlan, stuckResumeConfig } from './stuck-resume.mjs';
import { trustAll, trustConfig } from './trust.mjs';
import { inboxConfig, pollInboxes } from './inbox.mjs';
import { morning as signinMorning, routeHousesitter, signinConfig, undeliveredMorning } from './signin.mjs';
import { listenPrompts } from './prompts.mjs';
import { approveStalePlans } from './plan-backstop.mjs';
import { sample as sampleResponsiveness } from './responsiveness.mjs';
import { heldExchange, startReadServer } from './serve.mjs';
import { recoverModels } from './model-fallback.mjs';
import { tendCliMail } from './cli-mail.mjs';
import { hasCatchUp, releaseDue } from './catch-up.mjs';
import { appReady } from './socket.mjs';
import { watchBilling } from './place.mjs';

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
  try {
    while (!stop()) {
      const started = now();
      for (const duty of duties) if (!running.has(duty.name)) await timeboxed(duty);
      if (stop()) return;
      await sleep(Math.max(0, everyMs - (now() - started)));
    }
  } finally { await duties.close?.(); }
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

export function watchDeps(options) {
  const base = deps(options);
  return { ...base, exchange: heldExchange(base.copilotHome) };
}

// The duties of one pass, in order. The responsiveness reading goes second, so a slow pass shows in its own numbers. The prompt tracker's connection starts on the first pass. The balancer's listener starts on the first pass that finds the balancer enabled. The
// sidebar tidy runs at most every everyMinutes (sidebar.json), and only when that config is enabled. The size watch asks
// oversized sessions to hand off and hands off the ones nobody can ask; a pass it skips (the app not serving) and a step that
// fails each log a line, at most once every TROUBLE_LOG_MS per kind. The wake runners and the stuck
// resume are off until wakes.json and stuck-resume.json say so; a runner's own cadence is checked on each pass.
export function watchDuties({ copilotHome, quiet = false, say = () => {}, log = () => {}, makeDeps = watchDeps, listen = listenQuota, readUsage, now = () => Date.now() } = {}) {
  const d = makeDeps({ copilotHome });
  const health = healthDeps({ base: d });
  const sizeTrouble = rateLimited(log, { now });
  let listener = null;
  let prompts = null;
  let billingTimer = null;
  let lastTidy = -Infinity;
  const wakeDue = new Map();
  let reads = null;
  const duties = [
    {
      // The CLI's reads share the duties' connection.
      name: 'read server',
      run: async () => {
        if (reads) return;
        reads = startReadServer(d, { shared: d.exchange, catchUp: true, canResume: () => stuckResumeConfig().enabled });
        try { await reads; } catch (e) { reads = null; log(`shepherd: read server: ${e.message}`); }
      },
    },
    // The app announces questions and plans only once. Start listening before waiting for a bill.
    { name: 'prompt tracker', run: () => { prompts ??= listenPrompts(d); } },
    {
      name: 'cloud billing',
      run: async () => {
        if (billingTimer) return;
        const check = async () => {
          try {
            const note = await watchBilling(d, readUsage);
            if (note) log(`shepherd: cloud billing: ${note}`);
          } catch (e) { log(`shepherd: cloud billing failed: ${e.message}`); }
        };
        // A slow pass or an outstanding coordinator notice cannot postpone the next bill.
        billingTimer = setInterval(check, 30 * 60000);
        await check();
      },
    },
    {
      name: 'automation catch-up',
      run: async () => {
        if (!hasCatchUp(d) || !await appReady(d)) return;
        const result = releaseDue(d);
        if (result.reason) log(`automation catch-up: ${result.reason}`);
        if (result.workspaceRestored && !quiet) say(`startup: restored ${result.restored} saved workspace preference(s)`);
        if (result.released && !quiet) say(`automation catch-up: released ${result.released} due schedule(s)`);
      },
    },
    { name: 'health watch', run: () => pass({}, health, (line) => { if (!quiet) say(line); }) },
    { name: 'responsiveness', run: () => sampleResponsiveness(d) },
    {
      name: 'plan backstop',
      run: async () => {
        const approved = await approveStalePlans(d);
        if (!quiet && approved.length) say(`plan backstop: ${approved.length} plan(s) nobody answered approved for autopilot`);
      },
    },
    {
      name: 'quota balancer',
      run: async () => {
        const cfg = quotaConfig();
        if (!cfg.enabled) return;
        listener ??= listen(d, { log });
        const r = await quotaTick(d, { apply: true, cfg });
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
        const r = await sidebarTidy(d, { homes: cfg.homes, apply: true });
        const changed = r.done.filter((d) => d.ok).length;
        if (!quiet && changed) say(`sidebar tidy: ${changed} project(s) changed`);
        for (const d of r.done.filter((x) => !x.ok)) log(`shepherd: sidebar tidy: ${d.name || d.id} was not changed: ${d.error}`);
        if (r.unsupported?.fresh) log(`shepherd: ${unsupportedLine(r.unsupported, t)}`);
      },
    },
    {
      name: 'size watch',
      run: async () => {
        if (!await appReady(d)) {
          sizeTrouble('not ready', "shepherd: size watch: skipped: the app's socket did not answer, so over-cap sessions were not checked");
          return;
        }
        const r = await watchRetire(retireDeps({ base: d }), { apply: true, autoHandoff: true });
        for (const err of r.errors) sizeTrouble(`error ${err.split(':')[0]}`, `shepherd: size watch: ${err}`);
        for (const e of r.size) {
          if (!e.done && e.error) sizeTrouble(`${e.what} ${e.id}`, `shepherd: size watch: ${actionLine(e)}`);
          else if (e.done && e.what !== 'flag' && !quiet) say(`size watch: ${actionLine(e)}`);
        }
      },
    },
    // Command-line sessions read messages through a hook, which each one loads as it starts.
    { name: 'command-line messages', run: () => tendCliMail(d) },
    { name: 'model fallback', run: () => recoverModels(d, log, quiet) },
    {
      name: 'wake runners',
      maxMs: 12 * 60000,
      run: async () => {
        const cfg = wakesConfig();
        if (!cfg.enabled || !cfg.runners.length) return;
        const states = await runDueWakes(d, cfg.runners, wakeDue);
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
      run: async () => {
        if (!stuckResumeConfig().enabled) return;
        // The saved list is enough to look every pass. Before it sends a resume message, the app has to list the session too.
        const at = d.now();
        let listed = await sessionRows(d, at, { saved: true });
        if (fromSavedList(listed) && stuckPlan(listed, d, at).some((s) => s.resume)) listed = await sessionRows(d, at, { fresh: true });
        // Not awaited: one session that will not wake holds its send for minutes, and the next pass has others to resume.
        resumeStuck(listed, { ...d, tell: health.tell }, at)
          .then((resumed) => { if (!quiet && resumed) say(`stuck resume: ${resumed} session(s) resumed`); })
          .catch((e) => log(`shepherd: stuck resume failed: ${e.message}`));
      },
    },
    {
      name: 'trust',
      run: async () => {
        if (!trustConfig().enabled) return;
        const r = await trustAll(d);
        if (r.skipped) log(`shepherd: trust: ${r.skipped}`);
        for (const p of r.trusted) log(`shepherd: trust: trusted ${p.name} (${p.id})`);
      },
    },
    {
      name: 'inbox',
      run: async () => {
        const cfg = inboxConfig();
        if (!cfg.enabled) return;
        const results = await pollInboxes(d, cfg, { apply: true });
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
      run: async () => {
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
  ];
  duties.close = async () => {
    clearInterval(billingTimer);
    prompts?.stop();
    listener?.stop();
    d.exchange.close?.();
    await (await reads)?.close();
  };
  return duties;
}
