// The sidebar tidy: the app's sidebar shows a project when it is a home (a path listed in sidebar.json) or holds at least
// one unarchived session, local or cloud. Any other project is hidden. Showing and hiding use the app's own request on its
// socket, and nothing else is written. `shepherd watch --every` runs it at most every everyMinutes, and only when enabled.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ShepherdError } from './error.mjs';
import { readJson, statePath, writeJson } from './store.mjs';

export const SIDEBAR_DEFAULTS = { enabled: false, homes: [], everyMinutes: 30 };

export const sidebarFile = (env = process.env, home = os.homedir()) => env.SHEPHERD_SIDEBAR_CONFIG || path.join(home, '.config', 'shepherd', 'sidebar.json');

// sidebar.json: enabled, homes (absolute paths) and everyMinutes. No file, or enabled not true: the duty does nothing.
export function sidebarConfig(file = sidebarFile()) {
  let user = {};
  try { user = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    if (e.code !== 'ENOENT') throw new ShepherdError({ code: 'sidebar-config', problem: `${file} is not valid JSON (${e.message})`, fix: 'fix the file, or delete it to turn the sidebar tidy off' });
  }
  const homes = user.homes ?? SIDEBAR_DEFAULTS.homes;
  const every = user.everyMinutes ?? SIDEBAR_DEFAULTS.everyMinutes;
  if (!Array.isArray(homes) || !homes.every((h) => typeof h === 'string')) throw new ShepherdError({ code: 'sidebar-config', problem: `"homes" in ${file} is not a list of paths`, fix: 'write "homes" as a JSON list of absolute folder paths' });
  if (!Number.isInteger(every) || every < 1) throw new ShepherdError({ code: 'sidebar-config', problem: `"everyMinutes" in ${file} is not a whole number of minutes, 1 or more`, fix: 'write "everyMinutes" as 30, say' });
  return { enabled: user.enabled === true, homes, everyMinutes: every };
}

export const PROJECTS = 'SELECT id, name, main_repo_path, show_in_sidebar FROM projects';
// A session's project is its workspace's, else its side chat's workspace's, else its account pin's (as quota.mjs reads it).
export const SIDEBAR_SESSIONS = `SELECT s.id, COALESCE(w.project_id, (SELECT w2.project_id FROM workspace_side_chats sc JOIN workspaces w2 ON w2.id = sc.workspace_id WHERE sc.session_id = s.id), (SELECT project_id FROM session_account_projects WHERE session_id = s.id)) AS project_id
FROM sessions s LEFT JOIN workspaces w ON w.session_id = s.id
WHERE s.archived_at IS NULL AND (w.archived_at IS NULL)`;

const bare = (p) => String(p).replace(/\/+$/, '');
const isShown = (v) => v === true || v === 1 || v === '1';

// Pure. One entry per project: whether it should show, why, and whether that changes what the app has now.
export function sidebarPlan(projects, sessions, { homes = [] } = {}) {
  const home = new Set(homes.map(bare));
  const seen = new Set();
  const count = new Map();
  for (const s of sessions) {
    if (!s.project_id || seen.has(s.id)) continue;
    seen.add(s.id);
    count.set(s.project_id, (count.get(s.project_id) || 0) + 1);
  }
  return projects.map((p) => {
    const isHome = Boolean(p.main_repo_path) && home.has(bare(p.main_repo_path));
    const n = count.get(p.id) || 0;
    const show = isHome || n > 0;
    const was = isShown(p.show_in_sidebar);
    return { id: p.id, name: p.name, home: isHome, sessions: n, show, why: isHome ? 'a home' : n > 0 ? `${n} unarchived session(s)` : 'no sessions', was, changes: show !== was };
  });
}

const UNCONFIRMED = 'the app did not confirm the sidebar change. Fix: run shepherd sidebar to see which changes remain.';

// Asks the app to show or hide one project. Each request has its own socket, so any error on it is its own.
async function setShown(deps, projectId, show, waitMs) {
  const got = await deps.exchange([{ type: 'set_project_sidebar_visibility', project_id: projectId, show_in_sidebar: show }], {
    keep: (j) => (j.type === 'project_updated' && j.project?.id === projectId) || j.type === 'error' || j.type === 'socket_error',
    done: () => true,
    waitMs,
  });
  if (got.some((j) => j.type === 'project_updated')) return { ok: true, error: null };
  const failure = got.find((j) => j.type === 'error' || j.type === 'socket_error');
  if (failure?.type === 'error') return { ok: false, error: String(failure.message || failure.type).slice(0, 200) };
  const reason = String(failure?.message || '').split('. Fix: ')[0].slice(0, 200);
  return { ok: false, error: reason ? `${reason}; ${UNCONFIRMED}` : UNCONFIRMED };
}

// An app whose protocol has no sidebar visibility request answers it with this. Shepherd cannot read the app's version, so
// it remembers the refusal in its state folder and asks again once SIDEBAR_RECHECK_MS has passed: a newer app that takes the
// request again is tidied from that pass on.
export const SIDEBAR_UNSUPPORTED = /unknown variant .?set_project_sidebar_visibility/i;
export const SIDEBAR_RECHECK_MS = 24 * 3600000;

// The remembered refusal, { since, checkedAt, recheckAt, error }, or null. Without a state folder nothing is remembered.
export function sidebarUnsupported(d) {
  if (!d?.state) return null;
  const r = readJson(statePath(d, 'sidebarUnsupported'), null);
  return r && typeof r.recheckAt === 'string' ? r : null;
}

const recheckText = (u, now) => (now >= Date.parse(u.recheckAt) ? 'rechecks on the next tidy' : `rechecks after ${u.recheckAt.slice(0, 16).replace('T', ' ')} UTC`);
export const unsupportedLine = (u, now = Date.now()) => `sidebar tidy: this app version has no project sidebar visibility control; skipped (${recheckText(u, now)})`;

// Plans the sidebar from the app's database and, with apply, sends only the changes. Reads the database only. When the app
// says it has no such request, the pass stops sending, the refusal is remembered, and `unsupported` says so instead of one
// error per project; while it is remembered and not yet due for a recheck, apply sends nothing.
export async function tidy(deps, { homes = [], apply = false, waitMs = 8000 } = {}) {
  const projects = await deps.sql(PROJECTS);
  const sessions = await deps.sql(SIDEBAR_SESSIONS);
  const plan = sidebarPlan(projects, sessions, { homes });
  const now = deps.now ? deps.now() : Date.now();
  let unsupported = sidebarUnsupported(deps);
  const done = [];
  if (apply && !(unsupported && now < Date.parse(unsupported.recheckAt))) {
    for (const p of plan.filter((x) => x.changes)) {
      const r = await setShown(deps, p.id, p.show, waitMs);
      if (!r.ok && SIDEBAR_UNSUPPORTED.test(r.error)) {
        unsupported = { since: unsupported?.since ?? new Date(now).toISOString(), checkedAt: new Date(now).toISOString(), recheckAt: new Date(now + SIDEBAR_RECHECK_MS).toISOString(), error: r.error, fresh: true };
        if (deps.state) writeJson(statePath(deps, 'sidebarUnsupported'), { since: unsupported.since, checkedAt: unsupported.checkedAt, recheckAt: unsupported.recheckAt, error: r.error });
        break;
      }
      if (r.ok && unsupported) {
        if (deps.state) fs.rmSync(statePath(deps, 'sidebarUnsupported'), { force: true });
        unsupported = null;
      }
      done.push({ id: p.id, name: p.name, show: p.show, ...r });
    }
  }
  return { ok: done.every((d) => d.ok), applied: apply, plan, done, ...(unsupported ? { unsupported } : {}) };
}

export function renderSidebar(out, { enabled = true, file = sidebarFile(), now = Date.now() } = {}) {
  const lines = [];
  if (out.unsupported) lines.push(unsupportedLine(out.unsupported, now));
  if (!enabled) lines.push(`(the sidebar tidy is off: set "enabled": true in ${file} to let it change the sidebar)`);
  const shown = out.plan.filter((p) => p.show).length;
  lines.push(`sidebar: ${shown} shown, ${out.plan.length - shown} hidden, ${out.plan.filter((p) => p.changes).length} to change`);
  for (const p of out.plan) {
    const change = out.done.find((d) => d.id === p.id);
    const state = `${p.show ? 'show' : 'hide'}  ${p.name || p.id}  (${p.why})`;
    const failure = change?.error?.endsWith(UNCONFIRMED) ? change.error : `refused: ${change?.error}`;
    lines.push(`  ${state}${change ? (change.ok ? '  changed' : `  ${failure}`) : p.changes ? '  not applied' : ''}`);
  }
  return lines.join('\n');
}
